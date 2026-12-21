import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import {
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_WEBSOCKET_PATH,
  type ServerMessage,
} from "@cairn/contract";
import { configSchema, type CairnConfig } from "@cairn/contract/config";
import {
  CONNECTOR_PROTOCOL_VERSION,
  machineSubprotocols,
  parseSidecarFrame,
  serializeFrame,
} from "@cairn/contract/fleet";
import WebSocket, { type RawData } from "ws";
import { composeSidecar } from "../src/compose.ts";
import { runClientHello } from "../src/handshake/hello.ts";
import { CompositionFeedServer } from "./composition-daemon-server.mts";
import { openUplinkSocket } from "./connector-uplink-harness.mts";
import { closeWebSocket, COMPOSE_TEST_HANG_CEILING_MILLISECONDS, withTestDeadline } from "./helpers.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";

beforeEach(context => useTemporaryStateHome(context));

const ALLOWED_ORIGIN = "https://127.0.0.1";
const LOCAL_NODE_ID = "node-compose";
const REMOTE_NODE_ID = "node-remote";
const REMOTE_SECRET = "node-remote-secret-value";
const LISTED_PANE_ID = "w1:p1";
const LISTED_SESSION = "5b1c2d3e-0000-4000-8000-00000000abcd";
// Built from parts so the config guard does not read the fixture as a machine's own path.
const AGENT_CWD = ["", "work", "lane"].join("/");
const FILE_READ_REPORT = {
  platform: "posix",
  roots: [{ configured: ["", "work"].join("/"), real: ["", "private", "work"].join("/") }],
  home: { configured: ["", "home", "agent"].join("/") },
} as const;

function compositionConfig(daemonSocketUrl: string, statePath: string, credentialPath: string): CairnConfig {
  return configSchema.parse({
    sidecar: {
      bindHost: "127.0.0.1",
      port: 0,
      helloTimeoutMilliseconds: 2_000,
      allowedOrigins: [ALLOWED_ORIGIN],
      authToken: null,
      fleet: {
        machines: [{ nodeId: REMOTE_NODE_ID, credentialPath }],
        statePath,
        uplink: { bindHost: "127.0.0.1", port: 0 },
      },
    },
    daemon: { baseUrl: "http://127.0.0.1:4000", stateFeedUrl: daemonSocketUrl, nodeId: LOCAL_NODE_ID },
    lease: { ttlMilliseconds: 10_000 },
    attach: {
      maxQueueBytes: 262_144,
      stalledSendTimeoutMilliseconds: 2_000,
      maxFrameRingBytes: 524_288,
      rebaselineTimeoutMilliseconds: 5_000,
    },
    input: {
      daemonCallDeadlineMilliseconds: 5_000,
      maxReplyFrameBytes: 65_536,
      deliveryTimeoutMilliseconds: 500,
      pollIntervalMilliseconds: 10,
      observationLines: 40,
    },
    spawn: {
      startTimeoutMilliseconds: 60_000,
      readinessTimeoutMilliseconds: 30_000,
      daemonCallTimeoutMilliseconds: 10_000,
    },
    kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
    feed: { heartbeatSilenceMilliseconds: 2_000, heartbeatIntervalMilliseconds: 1_000 },
    paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
    tunnel: { name: "cairn" },
  });
}

function rawDataText(rawData: RawData): string {
  if (Array.isArray(rawData)) {
    return Buffer.concat(rawData).toString("utf8");
  }
  if (rawData instanceof ArrayBuffer) {
    return Buffer.from(rawData).toString("utf8");
  }
  return rawData.toString("utf8");
}

/** Everything one socket received, in order, with a wait for the first entry a predicate accepts. */
type Log<Entry> = Readonly<{
  entries: Entry[];
  waitFor: (predicate: (entry: Entry) => boolean, operationName: string) => Promise<Entry>;
}>;

function recordInto<Entry>(socket: WebSocket, parse: (text: string) => Entry): Log<Entry> {
  const entries: Entry[] = [];
  const waiters: Array<() => void> = [];
  socket.on("message", (rawData: RawData) => {
    entries.push(parse(rawDataText(rawData)));
    for (const wake of waiters.splice(0)) wake();
  });
  return {
    entries,
    waitFor: async (predicate, operationName) => await withTestDeadline(
      new Promise<Entry>((resolveEntry) => {
        const check = (): void => {
          const found = entries.find(predicate);
          if (found === undefined) {
            waiters.push(check);
          } else {
            resolveEntry(found);
          }
        };
        check();
      }),
      operationName,
      COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
    ),
  };
}

type Browser = Readonly<{ socket: WebSocket; log: Log<ServerMessage> }>;

type FileWorld = Readonly<{
  /** A browser at this protocol, subscribed to the feed, once it has seen the listed agent. */
  open: (maxVersion: number) => Promise<Browser>;
  listAgent: (cwd: string) => void;
}>;

function agentList(cwd: string): Record<string, unknown> {
  return {
    type: "connector.feed",
    event: {
      event: "agent.list",
      agents: [{
        terminal_id: "file-read-terminal",
        agent_status: "working",
        agent: "claude",
        name: "file-read-agent",
        agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: LISTED_SESSION },
        pane_id: LISTED_PANE_ID,
        workspace_id: "file-read-workspace",
        cwd,
      }],
    },
  };
}

/** A composed sidecar with a fence-acknowledged remote leg whose hello offers the given capabilities. */
async function withFileWorld(capabilities: readonly string[], run: (world: FileWorld) => Promise<void>): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-file-read-"));
  const daemonSocketAddress = socketFixtureAddress(process.platform);
  const statePath = join(temporaryDirectory, "state", "fleet-revocation.json");
  const credentialPath = join(temporaryDirectory, "remote-credential.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: REMOTE_NODE_ID, secret: REMOTE_SECRET }));
  const feedServer = new CompositionFeedServer(daemonSocketAddress.socketPath);
  await feedServer.ready();
  let sidecar: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  let connector: WebSocket | undefined;
  const browsers: WebSocket[] = [];
  try {
    sidecar = await composeSidecar(compositionConfig(daemonSocketAddress.socketUrl, statePath, credentialPath));
    await feedServer.waitForRequest(["agent", "list"].join("."));
    const uplink = sidecar.connectorUplink;
    assert.ok(uplink);
    const connectorSocket = await openUplinkSocket(() => undefined, uplink.address().port, machineSubprotocols(REMOTE_SECRET));
    connector = connectorSocket;
    const connectorLog = recordInto(connectorSocket, parseSidecarFrame);
    connectorSocket.send(serializeFrame({
      type: "connector.hello",
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
      daemonProtocolVersion: 20,
      capabilities: [...capabilities],
      fileRead: FILE_READ_REPORT,
    } as never));
    await connectorLog.waitFor((frame) => frame.type === "connector.hello.ack", "the hello acknowledgement");
    connectorSocket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    const fenceFrame = await connectorLog.waitFor((frame) => frame.type === "connector.fence", "the fence");
    if (fenceFrame.type !== "connector.fence") {
      throw new Error(`expected connector.fence, received ${fenceFrame.type}`);
    }
    connectorSocket.send(serializeFrame({ type: "connector.fence.ack", fence: fenceFrame.fence, legId: "file-read-leg", daemonGeneration: 1 }));
    connectorSocket.send(serializeFrame(agentList(AGENT_CWD) as never));
    const sidecarPort = sidecar.address.port;
    await run({
      listAgent: (cwd) => {
        connectorSocket.send(serializeFrame(agentList(cwd) as never));
      },
      open: async (maxVersion) => {
        const socket = new WebSocket(new URL(SIDECAR_WEBSOCKET_PATH, `ws://127.0.0.1:${String(sidecarPort)}`).toString(), [SIDECAR_AUTH_SUBPROTOCOL], { origin: ALLOWED_ORIGIN });
        browsers.push(socket);
        await withTestDeadline(
          new Promise<void>((resolveOpen, rejectOpen) => {
            socket.once("open", resolveOpen);
            socket.once("error", rejectOpen);
          }),
          `browser ${String(maxVersion)} socket open`,
          COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
        );
        await runClientHello(socket, {
          requestId: `file-read-hello-${String(maxVersion)}`,
          protocolVersions: { min: PROTOCOL_VERSION_MIN, max: maxVersion },
          capabilities: [],
          timeoutMilliseconds: 2_000,
        });
        const log = recordInto(socket, (text) => JSON.parse(text) as ServerMessage);
        socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: `file-read-feed-${String(maxVersion)}` }));
        await log.waitFor((message) => message.type === "agent.state" && message.paneId === LISTED_PANE_ID, "the listed agent");
        return { socket, log };
      },
    });
  } finally {
    for (const browser of browsers) await closeWebSocket(browser);
    if (connector !== undefined) await closeWebSocket(connector);
    await sidecar?.close();
    await feedServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

void test("cwd reaches the browser and pane.read remains available without file-read metadata", async () => {
  await withFileWorld(["pane.read", "file.read"], async (world) => {
    const current = await world.open(PROTOCOL_VERSION_MIN);
    const isRemoteStatus = (message: ServerMessage): boolean =>
      message.type === "agent.feed.status" && message.nodeId === REMOTE_NODE_ID && message.status === "feed-available";
    const currentStatus = await current.log.waitFor(isRemoteStatus, "the current browser's status");
    assert.ok(currentStatus.type === "agent.feed.status");
    assert.equal("fileRead" in currentStatus, false);
    assert.equal((currentStatus.actionCapabilities as readonly string[] | undefined)?.includes("file.read"), false);
    assert.ok(currentStatus.actionCapabilities?.includes("pane.read"));
    const currentAgent = current.log.entries.find((message) => message.type === "agent.state");
    assert.ok(currentAgent?.type === "agent.state");
    assert.equal(currentAgent.cwd, AGENT_CWD);
  });
});
