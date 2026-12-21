import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import {
  PROTOCOL_VERSION_MAX,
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
  type ConnectorActionRequestFrame,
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

function compositionConfig(
  daemonSocketUrl: string,
  statePath: string,
  credentialPath: string,
): CairnConfig {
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
    daemon: {
      baseUrl: "http://127.0.0.1:4000",
      stateFeedUrl: daemonSocketUrl,
      nodeId: LOCAL_NODE_ID,
    },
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
    feed: {
      heartbeatSilenceMilliseconds: 2_000,
      heartbeatIntervalMilliseconds: 1_000,
    },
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

async function nextBrowserMessage(
  socket: WebSocket,
  predicate: (message: ServerMessage) => boolean,
  operationName: string,
): Promise<ServerMessage> {
  return await withTestDeadline(
    new Promise<ServerMessage>((resolveMessage) => {
      const handleMessage = (rawData: RawData): void => {
        const message = JSON.parse(rawDataText(rawData)) as ServerMessage;
        if (!predicate(message)) {
          return;
        }
        socket.off("message", handleMessage);
        resolveMessage(message);
      };
      socket.on("message", handleMessage);
    }),
    operationName,
    COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
  );
}

// Skips every other frame, such as feed state and lease broadcasts.
async function nextReplyTo(socket: WebSocket, requestId: string): Promise<ServerMessage> {
  return await nextBrowserMessage(
    socket,
    (message) => "requestId" in message && message.requestId === requestId,
    `browser reply to ${requestId}`,
  );
}

async function nextSidecarFrame(socket: WebSocket, operationName: string) {
  return await withTestDeadline(
    new Promise<ReturnType<typeof parseSidecarFrame>>((resolveFrame) => {
      socket.once("message", (rawData) => {
        resolveFrame(parseSidecarFrame(rawDataText(rawData)));
      });
    }),
    operationName,
    COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
  );
}

async function openBrowserSocket(
  port: number,
  protocolVersions: Readonly<{ min: number; max: number }> = { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
): Promise<WebSocket> {
  const url = new URL(SIDECAR_WEBSOCKET_PATH, `ws://127.0.0.1:${port}`);
  const socket = new WebSocket(url.toString(), [SIDECAR_AUTH_SUBPROTOCOL], {
    origin: ALLOWED_ORIGIN,
  });
  await withTestDeadline(
    new Promise<void>((resolveOpen, rejectOpen) => {
      socket.once("open", resolveOpen);
      socket.once("error", rejectOpen);
    }),
    "pane recent browser socket open",
    COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
  );
  await runClientHello(socket, {
    requestId: "pane-recent-browser-hello",
    protocolVersions,
    capabilities: [],
    timeoutMilliseconds: 2_000,
  });
  return socket;
}

type RecentWorld = Readonly<{
  browser: WebSocket;
  sidecarPort: number;
  connector: WebSocket;
  /** Every frame the sidecar sent the connector after the leg was admitted. */
  connectorFrames: ReturnType<typeof parseSidecarFrame>[];
}>;

const LISTED_PANE_ID = "w1:p1";

/**
 * A composed sidecar with an admitted, fence-acknowledged remote leg that advertises pane.read and
 * lists one agent in LISTED_PANE_ID, and a browser that has claimed no lease on anything.
 */
async function withRecentWorld(run: (world: RecentWorld) => Promise<void>): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-pane-recent-"));
  const daemonSocketAddress = socketFixtureAddress(process.platform);
  const statePath = join(temporaryDirectory, "state", "fleet-revocation.json");
  const credentialPath = join(temporaryDirectory, "remote-credential.json");
  await writeFile(credentialPath, JSON.stringify({ nodeId: REMOTE_NODE_ID, secret: REMOTE_SECRET }));
  const feedServer = new CompositionFeedServer(daemonSocketAddress.socketPath);
  await feedServer.ready();
  let sidecar: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  let browser: WebSocket | undefined;
  let connector: WebSocket | undefined;
  try {
    sidecar = await composeSidecar(
      compositionConfig(daemonSocketAddress.socketUrl, statePath, credentialPath),
    );
    await feedServer.waitForRequest(["agent", "list"].join("."));
    browser = await openBrowserSocket(sidecar.address.port);
    const uplink = sidecar.connectorUplink;
    assert.ok(uplink);
    connector = await openUplinkSocket(
      () => undefined,
      uplink.address().port,
      machineSubprotocols(REMOTE_SECRET),
    );
    connector.send(serializeFrame({
      type: "connector.hello",
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
      daemonProtocolVersion: 20,
      capabilities: ["pane.read"],
    }));
    assert.equal((await nextSidecarFrame(connector, "pane recent hello ack")).type, "connector.hello.ack");
    connector.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    const fenceFrame = await nextSidecarFrame(connector, "pane recent fence");
    if (fenceFrame.type !== "connector.fence") {
      throw new Error(`expected connector.fence, received ${fenceFrame.type}`);
    }
    connector.send(serializeFrame({
      type: "connector.fence.ack",
      fence: fenceFrame.fence,
      legId: "pane-recent-leg",
      daemonGeneration: 1,
    }));
    const connectorFrames: ReturnType<typeof parseSidecarFrame>[] = [];
    connector.on("message", (rawData: RawData) => {
      connectorFrames.push(parseSidecarFrame(rawDataText(rawData)));
    });
    const listedPromise = nextBrowserMessage(
      browser,
      (message) => message.type === "agent.state" && message.paneId === LISTED_PANE_ID,
      "the listed agent in the browser feed",
    );
    browser.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "pane-recent-feed" }));
    connector.send(serializeFrame({
      type: "connector.feed",
      event: {
        event: "agent.list",
        agents: [{
          terminal_id: "pane-recent-terminal",
          agent_status: "working",
          agent: "codex",
          name: "pane-recent-agent",
          agent_session: { source: "herdr:codex", agent: "codex", kind: "id", value: "pane-recent-session" },
          pane_id: LISTED_PANE_ID,
          workspace_id: "pane-recent-workspace",
        }],
      },
    }));
    await listedPromise;
    await run({ browser, sidecarPort: sidecar.address.port, connector, connectorFrames });
  } finally {
    if (browser !== undefined) {
      await closeWebSocket(browser);
    }
    if (connector !== undefined) {
      await closeWebSocket(connector);
    }
    await sidecar?.close();
    await feedServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
}

async function requestRecent(
  world: RecentWorld,
  requestId: string,
): Promise<ConnectorActionRequestFrame> {
  const actionPromise = nextSidecarFrame(world.connector, `${requestId} action request`);
  world.browser.send(JSON.stringify({
    type: "pane.recent.read",
    requestId,
    nodeId: REMOTE_NODE_ID,
    paneId: LISTED_PANE_ID,
  }));
  const action = await actionPromise;
  if (action.type !== "connector.action.request") {
    throw new Error(`expected connector.action.request, received ${action.type}`);
  }
  return action;
}

const thousandRows = Array.from({ length: 1_000 }, (_unused, index) => `row ${String(3_054 + index)}`)
  .join("\r\n");

void test("pane.recent.read asks the pane's machine for 1,000 recent rows and returns them with the daemon's truncated flag, holding no lease", async () => {
  await withRecentWorld(async (world) => {
    const action = await requestRecent(world, "recent-truncated");
    assert.equal(action.nodeId, REMOTE_NODE_ID);
    assert.equal(action.action, "pane.read");
    assert.deepEqual(action.payload, { paneId: "w1:p1", source: "recent", lines: 1_000 });
    const replyPromise = nextReplyTo(world.browser, "recent-truncated");
    world.connector.send(serializeFrame({
      type: "connector.action.reply",
      requestId: action.requestId,
      action: "pane.read",
      outcome: "ok",
      result: { text: thousandRows, truncated: true },
    }));
    assert.deepEqual(await replyPromise, {
      type: "pane.recent",
      requestId: "recent-truncated",
      nodeId: REMOTE_NODE_ID,
      paneId: "w1:p1",
      text: thousandRows,
      truncated: true,
    });

    const shortAction = await requestRecent(world, "recent-complete");
    const shortReplyPromise = nextReplyTo(world.browser, "recent-complete");
    world.connector.send(serializeFrame({
      type: "connector.action.reply",
      requestId: shortAction.requestId,
      action: "pane.read",
      outcome: "ok",
      result: { text: "row 1\r\nrow 2", truncated: false },
    }));
    const shortReply = await shortReplyPromise;
    assert.equal(shortReply.type, "pane.recent");
    assert.equal("truncated" in shortReply && shortReply.truncated, false);
  });
});

void test("a connector refusal of pane.recent.read reaches the browser as a typed error naming the reason, never as empty rows", async () => {
  await withRecentWorld(async (world) => {
    const missingAction = await requestRecent(world, "recent-missing-pane");
    const missingReplyPromise = nextReplyTo(world.browser, "recent-missing-pane");
    world.connector.send(serializeFrame({
      type: "connector.action.reply",
      requestId: missingAction.requestId,
      action: "pane.read",
      outcome: "refused",
      reason: { code: "not-found" },
    }));
    assert.deepEqual(await missingReplyPromise, {
      type: "error",
      requestId: "recent-missing-pane",
      code: "not-found",
      message: "Recent rows of pane w1:p1 on node node-remote cannot be read: the pane was not found",
    });

    const refusedAction = await requestRecent(world, "recent-daemon-refused");
    const refusedReplyPromise = nextReplyTo(world.browser, "recent-daemon-refused");
    world.connector.send(serializeFrame({
      type: "connector.action.reply",
      requestId: refusedAction.requestId,
      action: "pane.read",
      outcome: "refused",
      reason: { code: "daemon-refused" },
    }));
    assert.deepEqual(await refusedReplyPromise, {
      type: "error",
      requestId: "recent-daemon-refused",
      code: "internal",
      message: "Recent rows of pane w1:p1 on node node-remote were refused by the machine: daemon-refused",
    });
  });
});

void test("pane.recent.read for a pane the feed does not list on that machine is refused before any connector dispatch", async () => {
  await withRecentWorld(async (world) => {
    const replyPromise = nextReplyTo(world.browser, "recent-unlisted-pane");
    world.browser.send(JSON.stringify({
      type: "pane.recent.read",
      requestId: "recent-unlisted-pane",
      nodeId: REMOTE_NODE_ID,
      paneId: "w9:p9",
    }));
    assert.deepEqual(await replyPromise, {
      type: "error",
      requestId: "recent-unlisted-pane",
      code: "not-found",
      message: "Recent rows of pane w9:p9 on node node-remote cannot be read: no agent in that pane is listed on that machine",
    });
    assert.deepEqual(
      world.connectorFrames.filter((frame) => frame.type === "connector.action.request"),
      [],
    );
  });
});
