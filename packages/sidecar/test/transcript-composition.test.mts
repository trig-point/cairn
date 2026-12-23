import assert from "node:assert/strict";
import { existsSync } from "node:fs";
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
  waitForTestCondition,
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
    "transcript browser socket open",
    COMPOSE_TEST_HANG_CEILING_MILLISECONDS,
  );
  await runClientHello(socket, {
    requestId: "transcript-browser-hello",
    protocolVersions,
    capabilities: [],
    timeoutMilliseconds: 2_000,
  });
  return socket;
}

type TranscriptWorld = Readonly<{
  browser: WebSocket;
  sidecarPort: number;
  statePath: string;
  connector: WebSocket;
  /** Every frame the sidecar sent the connector after the leg was admitted. */
  connectorFrames: ReturnType<typeof parseSidecarFrame>[];
}>;

const LISTED_PANE_ID = "w1:p1";
const LISTED_SESSION = "5b1c2d3e-0000-4000-8000-00000000abcd";

/**
 * A composed sidecar with an admitted, fence-acknowledged remote leg advertising the given
 * capabilities and listing one Claude agent in LISTED_PANE_ID, and a browser holding no lease.
 */
async function withTranscriptWorld(
  capabilities: readonly string[],
  run: (world: TranscriptWorld) => Promise<void>,
): Promise<void> {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-transcript-"));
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
      capabilities: [...capabilities],
    }));
    assert.equal((await nextSidecarFrame(connector, "transcript hello ack")).type, "connector.hello.ack");
    connector.send(serializeFrame({ type: "connector.feed.status", status: "feed-available" }));
    const fenceFrame = await nextSidecarFrame(connector, "transcript fence");
    if (fenceFrame.type !== "connector.fence") {
      throw new Error(`expected connector.fence, received ${fenceFrame.type}`);
    }
    connector.send(serializeFrame({
      type: "connector.fence.ack",
      fence: fenceFrame.fence,
      legId: "transcript-leg",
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
    browser.send(JSON.stringify({ type: "agent.feed.subscribe", requestId: "transcript-feed" }));
    connector.send(serializeFrame({
      type: "connector.feed",
      event: {
        event: "agent.list",
        agents: [{
          terminal_id: "transcript-terminal",
          agent_status: "working",
          agent: "claude",
          name: "transcript-agent",
          agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: LISTED_SESSION },
          pane_id: LISTED_PANE_ID,
          workspace_id: "transcript-workspace",
        }],
      },
    }));
    await listedPromise;
    await run({ browser, sidecarPort: sidecar.address.port, statePath, connector, connectorFrames });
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

function sendRead(browser: WebSocket, requestId: string, sessionId = LISTED_SESSION): void {
  browser.send(JSON.stringify({
    type: "transcript.read",
    requestId,
    nodeId: REMOTE_NODE_ID,
    sessionId,
    vendor: "claude",
    direction: "before",
    limit: 50,
  }));
}

async function readReachingConnector(
  world: TranscriptWorld,
  browser: WebSocket,
  requestId: string,
): Promise<ConnectorActionRequestFrame> {
  const actionPromise = nextSidecarFrame(world.connector, `${requestId} action request`);
  sendRead(browser, requestId);
  const action = await actionPromise;
  if (action.type !== "connector.action.request") {
    throw new Error(`expected connector.action.request, received ${action.type}`);
  }
  return action;
}

function transcriptRequests(world: TranscriptWorld): ReturnType<typeof parseSidecarFrame>[] {
  return world.connectorFrames.filter(
    (frame) => frame.type === "connector.action.request" && frame.action === "transcript.read",
  );
}

void test("a transcript read for a session the machine's feed does not list is refused and nothing reaches the connector", async () => {
  await withTranscriptWorld(["pane.read", "transcript.read"], async (world) => {
    const replyPromise = nextReplyTo(world.browser, "transcript-unlisted");
    sendRead(world.browser, "transcript-unlisted", "some-other-session");
    const reply = await replyPromise;
    assert.equal(reply.type, "error");
    assert.equal(reply.type === "error" && reply.code, "not-found");
    assert.deepEqual(transcriptRequests(world), []);
  });
});

void test("a departed pane's last session stays readable through the composed feed", async () => {
  await withTranscriptWorld(["pane.read", "transcript.read"], async (world) => {
    const gonePromise = nextBrowserMessage(
      world.browser,
      (message) => message.type === "agent.gone" && message.sessionId === LISTED_SESSION,
      "the agent's departure in the browser feed",
    );
    world.connector.send(serializeFrame({
      type: "connector.feed",
      event: { event: "pane.closed", data: { pane_id: LISTED_PANE_ID, workspace_id: "transcript-workspace" } },
    }));
    await gonePromise;
    const action = await readReachingConnector(world, world.browser, "transcript-departed");
    assert.equal(action.action, "transcript.read");
  });
});

void test("a machine that does not advertise transcript.read is answered not-implemented and nothing reaches the connector", async () => {
  await withTranscriptWorld(["pane.read"], async (world) => {
    const replyPromise = nextReplyTo(world.browser, "transcript-unadvertised");
    sendRead(world.browser, "transcript-unadvertised");
    const reply = await replyPromise;
    assert.equal(reply.type === "error" && reply.code, "not-implemented");
    assert.deepEqual(transcriptRequests(world), []);
  });
});

void test("the folder for sent images is made when the host starts, before any prompt", async () => {
  await withTranscriptWorld(["pane.read"], async ({ statePath }) => {
    await waitForTestCondition(() => existsSync(`${statePath}.sent-images`), "the sent images folder");
  });
});

const CHUNK = { text: "1\n2\n3\n", nextOffset: 6, totalBytes: 3_893, last: false } as const;

function sendItemRead(browser: WebSocket, requestId: string, sessionId = LISTED_SESSION): void {
  browser.send(JSON.stringify({
    type: "transcript.item.read",
    requestId,
    nodeId: REMOTE_NODE_ID,
    sessionId,
    vendor: "claude",
    itemId: "tool-1",
    offset: 0,
  }));
}


// An item read that slips past a gate is answered, so a missing gate fails on the reply rather than hanging.

void test("an item read for a listed session reaches the agent's connector as transcript.item.read, and its chunk reaches the browser", async () => {
  await withTranscriptWorld(["pane.read", "transcript.read", "transcript.item.read"], async (world) => {
    const actionPromise = nextSidecarFrame(world.connector, "item read action request");
    sendItemRead(world.browser, "item-listed");
    const action = await actionPromise;
    assert.ok(action.type === "connector.action.request" && action.action === "transcript.item.read");
    assert.deepEqual(action.payload, { sessionId: LISTED_SESSION, vendor: "claude", itemId: "tool-1", offset: 0 });
    const replyPromise = nextReplyTo(world.browser, "item-listed");
    world.connector.send(serializeFrame({
      type: "connector.action.reply",
      requestId: action.requestId,
      action: "transcript.item.read",
      outcome: "ok",
      result: CHUNK,
    }));
    assert.deepEqual(await replyPromise, {
      type: "transcript.item.chunk",
      requestId: "item-listed",
      nodeId: REMOTE_NODE_ID,
      sessionId: LISTED_SESSION,
      itemId: "tool-1",
      ...CHUNK,
    });
  });
});
