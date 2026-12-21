import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import {
  PROTOCOL_VERSION_MIN,
  SIDECAR_AUTH_SUBPROTOCOL,
  SIDECAR_WEBSOCKET_PATH,
  type AgentFeedStatusMessage,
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
import {
  closeWebSocket,
  COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
  withTestDeadline,
} from "./helpers.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";

beforeEach(context => useTemporaryStateHome(context));

const ALLOWED_ORIGIN = "https://127.0.0.1";
const LOCAL_NODE_ID = "node-compose";
const REMOTE_NODE_ID = "node-remote";
const REMOTE_SECRET = "node-remote-secret-value";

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

/** Every remote feed status a browser received, in order, with a way to wait for the next match. */
type StatusLog = Readonly<{
  statuses: AgentFeedStatusMessage[];
  waitFor: (predicate: (status: AgentFeedStatusMessage) => boolean, operationName: string) => Promise<AgentFeedStatusMessage>;
}>;

function recordRemoteStatuses(socket: WebSocket, nodeId = REMOTE_NODE_ID): StatusLog {
  const statuses: AgentFeedStatusMessage[] = [];
  const waiters: Array<() => void> = [];
  socket.on("message", (rawData: RawData) => {
    const message = JSON.parse(rawDataText(rawData)) as ServerMessage;
    if (message.type === "agent.feed.status" && message.nodeId === nodeId) {
      statuses.push(message);
      for (const wake of waiters.splice(0)) wake();
    }
  });
  return {
    statuses,
    waitFor: async (predicate, operationName) => await withTestDeadline(
      new Promise<AgentFeedStatusMessage>((resolveStatus) => {
        const check = (): void => {
          const found = statuses.find(predicate);
          if (found === undefined) {
            waiters.push(check);
          } else {
            resolveStatus(found);
          }
        };
        check();
      }),
      operationName,
      COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
    ),
  };
}

async function openSubscribedBrowser(port: number, maxVersion: number, nodeId?: string): Promise<Readonly<{ socket: WebSocket; log: StatusLog }>> {
  const url = new URL(SIDECAR_WEBSOCKET_PATH, `ws://127.0.0.1:${port}`);
  const socket = new WebSocket(url.toString(), [SIDECAR_AUTH_SUBPROTOCOL], { origin: ALLOWED_ORIGIN });
  await withTestDeadline(
    new Promise<void>((resolveOpen, rejectOpen) => {
      socket.once("open", resolveOpen);
      socket.once("error", rejectOpen);
    }),
    `browser ${String(maxVersion)} socket open`,
    COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
  );
  await runClientHello(socket, {
    requestId: `launch-route-hello-${String(maxVersion)}`,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: maxVersion },
    capabilities: [],
    timeoutMilliseconds: 2_000,
  });
  const log = recordRemoteStatuses(socket, nodeId);
  socket.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: `launch-route-feed-${String(maxVersion)}` }));
  return { socket, log };
}

type LaunchWorld = Readonly<{
  sidecarPort: number;
  /** Sends a heartbeat and resolves once the sidecar echoes it, confirming receipt. */
  heartbeat: (nonce: string, fields: Record<string, unknown>) => Promise<void>;
  replace: () => Promise<void>;
  open: (maxVersion: number, nodeId?: string) => Promise<StatusLog>;
  disconnect: () => Promise<void>;
}>;

const ROUTES_AT_HELLO = { claude: { route: "none" }, codex: { route: "configured", label: "codex-lb" } };
const KEY_AT_HELLO = { anthropicApiKey: { status: "present" }, observedAgeMilliseconds: 1_000 };

async function withLaunchWorld(run: (world: LaunchWorld) => Promise<void>, canonicalNodeId?: string): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-launch-route-"));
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
    const config = compositionConfig(daemonSocketAddress.socketUrl, statePath, credentialPath);
    sidecar = await composeSidecar(canonicalNodeId === undefined ? config : { ...config, corpus: { ...config.corpus, canonicalNodeId } });
    await feedServer.waitForRequest(["agent", "list"].join("."));
    const uplink = sidecar.connectorUplink;
    assert.ok(uplink);
    let connectorSocket = await openUplinkSocket(() => undefined, uplink.address().port, machineSubprotocols(REMOTE_SECRET));
    connector = connectorSocket;
    const connectorFrames: ReturnType<typeof parseSidecarFrame>[] = [];
    const frameWaiters: Array<() => void> = [];
    const recordFrame = (rawData: RawData): void => {
      connectorFrames.push(parseSidecarFrame(rawDataText(rawData)));
      for (const wake of frameWaiters.splice(0)) wake();
    };
    connectorSocket.on("message", recordFrame);
    const nextFrame = async (
      predicate: (frame: ReturnType<typeof parseSidecarFrame>) => boolean,
      operationName: string,
    ): Promise<ReturnType<typeof parseSidecarFrame>> => await withTestDeadline(
      new Promise((resolveFrame) => {
        const check = (): void => {
          const found = connectorFrames.find(predicate);
          if (found === undefined) frameWaiters.push(check);
          else resolveFrame(found);
        };
        check();
      }),
      operationName,
      COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
    );
    const hello = {
      type: "connector.hello",
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
      daemonProtocolVersion: 20,
      capabilities: [],
      launchRoutes: ROUTES_AT_HELLO,
      launchEnvironment: KEY_AT_HELLO,
    };
    connectorSocket.send(serializeFrame(hello as never));
    await nextFrame((frame) => frame.type === "connector.hello.ack", "the hello acknowledgement");
    connectorSocket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    const fenceFrame = await nextFrame((frame) => frame.type === "connector.fence", "the fence");
    if (fenceFrame.type !== "connector.fence") {
      throw new Error(`expected connector.fence, received ${fenceFrame.type}`);
    }
    connectorSocket.send(serializeFrame({
      type: "connector.fence.ack",
      fence: fenceFrame.fence,
      legId: "launch-route-leg",
      daemonGeneration: 1,
    }));
    const sidecarPort = sidecar.address.port;
    await run({
      sidecarPort,
      disconnect: () => closeWebSocket(connectorSocket),
      replace: async () => {
        connectorFrames.length = 0;
        connectorSocket = await openUplinkSocket(() => undefined, uplink.address().port, machineSubprotocols(REMOTE_SECRET));
        connector = connectorSocket; connectorSocket.on("message", recordFrame);
        connectorSocket.send(serializeFrame(hello as never));
        await nextFrame((frame) => frame.type === "connector.hello.ack", "replacement hello");
        connectorSocket.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
        await nextFrame((frame) => frame.type === "connector.fence", "replacement promoted");
        for (const browser of browsers) {
          const pong = once(browser, "pong"); browser.ping(); await pong;
        }
      },
      heartbeat: async (nonce, fields) => {
        connectorSocket.send(serializeFrame({
          type: "connector.heartbeat",
          nonce,
          sentAtMilliseconds: 1,
          ...fields,
        } as never));
        await nextFrame(
          (frame) => frame.type === "connector.heartbeat.ack" && frame.nonce === nonce,
          `the echo of heartbeat ${nonce}`,
        );
        for (const browser of browsers) { const pong = once(browser, "pong"); browser.ping(); await pong; }
      },
      open: async (maxVersion, nodeId) => {
        const browser = await openSubscribedBrowser(sidecarPort, maxVersion, nodeId);
        browsers.push(browser.socket);
        return browser.log;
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

void test("a browser receives the machine's route and key baseline", async () => {
  await withLaunchWorld(async (world) => {
    const current = await world.open(PROTOCOL_VERSION_MIN);
    const currentStatus = await current.waitFor((status) => status.status === "feed-available", "the current browser's status");
    assert.deepEqual(currentStatus.launchRoutes, ROUTES_AT_HELLO);
    assert.deepEqual(currentStatus.launchEnvironment, KEY_AT_HELLO);
  });
});

void test("canonical reader health reaches the browser and clears when its control leg closes", async () => {
  await withLaunchWorld(async (world) => {
    const browser = await world.open(PROTOCOL_VERSION_MIN);
    for (const corpusHelper of [null, {}, { state: "unknown", exitsInWindow: -1 }]) await world.heartbeat("invalid-reader", { corpusHelper });
    for (const [nonce, state] of [["reader-start", "restarting"], ["reader-failed", "failing"], ["reader-ready", "ready"]] as const) {
      const reading = { state, exitsInWindow: state === "failing" ? 3 : 0 };
      await world.heartbeat(nonce, { corpusHelper: reading });
      const status = await browser.waitFor((message) => message.corpusHelper?.state === state, nonce);
      assert.deepEqual(status.corpusHelper, reading);
    }
    await world.replace();
    assert.equal(browser.statuses.at(-1)?.corpusHelper, undefined);
    await world.heartbeat("replacement-ready", { corpusHelper: { state: "ready", exitsInWindow: 0 } });
    assert.deepEqual(browser.statuses.at(-1)?.corpusHelper, { state: "ready", exitsInWindow: 0 });
    await world.disconnect();
    const gone = await browser.waitFor((message) => message.status === "feed-unavailable", "reader control disconnected");
    assert.equal(gone.corpusHelper, null);
  }, REMOTE_NODE_ID);
});

void test("a member feed names a lost corpus host and clears it when the host reconnects", async () => {
  await withLaunchWorld(async (world) => {
    const browser = await world.open(PROTOCOL_VERSION_MIN, LOCAL_NODE_ID);
    await browser.waitFor((status) => status.status === "feed-available", "member baseline");
    await world.disconnect();
    assert.deepEqual((await browser.waitFor((status) => status.corpusHost != null, "host lost")).corpusHost, { nodeId: REMOTE_NODE_ID, state: "host-unreachable" });
    browser.statuses.length = 0;
    await world.replace();
    assert.equal((await browser.waitFor((status) => status.corpusHost === null, "host recovered")).corpusHost, null);
  }, REMOTE_NODE_ID);
});
