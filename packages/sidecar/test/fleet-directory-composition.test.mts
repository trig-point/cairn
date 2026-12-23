import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { beforeEach } from "node:test";
import {
  PROTOCOL_VERSION_MAX,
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
import { closeWebSocket, withTestDeadline } from "./helpers.mts";
import { socketFixtureAddress } from "../../../test-support/socket-address.mts";
import { useTemporaryStateHome } from "./private-file-fixtures.mts";

beforeEach(context => useTemporaryStateHome(context));

// These connectors send no harness report, so every compared field reads unknown, not reported (CAI-2440).
const notReported = { state: "unknown", reason: "not-reported" } as const;
const notReportedHarness = {
  report: null,
  freshness: "current",
  drift: { cairn: notReported, claudeConfig: notReported, claudeCode: notReported, codex: notReported },
} as const;


const ALLOWED_ORIGIN = "https://127.0.0.1";
const LOCAL_NODE_ID = "node-compose";
const REMOTE_NODE_ID = "node-remote";
const REMOTE_SECRET = "node-remote-secret-value";
const REMOTE_ACTION_CAPABILITIES = [
  "workspace.create",
  "agent.start",
  "pane.occupancy",
  "pane.readiness",
  "pane.close",
  "directory.list",
  "directory.resolve",
] as const;
const REMOTE_READ_CAPABILITIES = [
  "pane.occupancy",
  "pane.readiness",
  "directory.list",
  "directory.resolve",
] as const;
function compositionConfig(
  daemonSocketUrl: string,
  statePath: string,
  credentialPath: string,
  spawnRoot?: string,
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
      daemonCallDeadlineMilliseconds: 200,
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
    paths: {
      sessionRoot: "/sessions",
      ...(spawnRoot === undefined ? {} : { spawnRoot }),
      corpusRoot: "/corpus",
    },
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
  operationName: string,
): Promise<ServerMessage> {
  return await withTestDeadline(
    new Promise<ServerMessage>((resolveMessage) => {
      socket.once("message", (rawData) => {
        resolveMessage(JSON.parse(rawDataText(rawData)) as ServerMessage);
      });
    }),
    operationName,
    2_000,
  );
}

async function nextAvailableFeedStatus(
  socket: WebSocket,
  nodeId: string,
  operationName: string,
): Promise<AgentFeedStatusMessage> {
  return await withTestDeadline(
    new Promise<AgentFeedStatusMessage>((resolveMessage) => {
      const handleMessage = (rawData: RawData): void => {
        const message = JSON.parse(rawDataText(rawData)) as ServerMessage;
        if (
          message.type !== "agent.feed.status"
          || message.nodeId !== nodeId
          || message.status !== "feed-available"
        ) {
          return;
        }
        socket.off("message", handleMessage);
        resolveMessage(message);
      };
      socket.on("message", handleMessage);
    }),
    operationName,
    2_000,
  );
}

async function nextSidecarFrame(
  socket: WebSocket,
  operationName: string,
) {
  return await withTestDeadline(
    new Promise<ReturnType<typeof parseSidecarFrame>>((resolveFrame) => {
      socket.once("message", (rawData) => {
        resolveFrame(parseSidecarFrame(rawDataText(rawData)));
      });
    }),
    operationName,
    2_000,
  );
}

async function openBrowserSocket(port: number): Promise<WebSocket> {
  const url = new URL(SIDECAR_WEBSOCKET_PATH, `ws://127.0.0.1:${port}`);
  const socket = new WebSocket(url.toString(), [SIDECAR_AUTH_SUBPROTOCOL], {
    origin: ALLOWED_ORIGIN,
  });
  await withTestDeadline(
    new Promise<void>((resolveOpen, rejectOpen) => {
      socket.once("open", resolveOpen);
      socket.once("error", rejectOpen);
    }),
    "composition browser socket open",
    2_000,
  );
  await runClientHello(socket, {
    requestId: "directory-composition-browser-hello",
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [],
    timeoutMilliseconds: 2_000,
  });
  return socket;
}

void test("composeSidecar routes remote directory.list through the uplink and refuses the local node without a connector", async () => {
  const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-directory-composition-"));
  const daemonSocketAddress = socketFixtureAddress(process.platform);
  const daemonSocketPath = daemonSocketAddress.socketPath;
  const statePath = join(temporaryDirectory, "state", "fleet-revocation.json");
  const credentialPath = join(temporaryDirectory, "remote-credential.json");
  const spawnRoot = join(temporaryDirectory, "spawn-root");
  await mkdir(join(spawnRoot, "local-child"), { recursive: true });
  await writeFile(credentialPath, JSON.stringify({ nodeId: REMOTE_NODE_ID, secret: REMOTE_SECRET }));
  const feedServer = new CompositionFeedServer(daemonSocketPath);
  await feedServer.ready();
  let sidecar: Awaited<ReturnType<typeof composeSidecar>> | undefined;
  let browserSocket: WebSocket | undefined;
  let remoteSocket: WebSocket | undefined;
  try {
    sidecar = await composeSidecar(
      compositionConfig(daemonSocketAddress.socketUrl, statePath, credentialPath, spawnRoot),
    );
    await feedServer.waitForRequest(["agent", "list"].join("."));
    browserSocket = await openBrowserSocket(sidecar.address.port);
    const localAvailableStatus = nextAvailableFeedStatus(
      browserSocket,
      LOCAL_NODE_ID,
      "local capability feed status",
    );
    const remoteAvailableStatus = nextAvailableFeedStatus(
      browserSocket,
      REMOTE_NODE_ID,
      "remote capability feed status",
    );
    browserSocket.send(JSON.stringify({
      type: "agent.feed.subscribe",
      requestId: "directory-composition-feed",
    }));
    const uplink = sidecar.connectorUplink;
    assert.ok(uplink);
    remoteSocket = await openUplinkSocket(
      () => undefined,
      uplink.address().port,
      machineSubprotocols(REMOTE_SECRET),
    );
    remoteSocket.send(serializeFrame({
      type: "connector.hello",
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      forkCommit: "8504e5cf4fd5cc0cbe7558fd730be42f6fab3dc8",
      daemonProtocolVersion: 20,
      capabilities: REMOTE_ACTION_CAPABILITIES,
    }));
    const helloAck = await nextSidecarFrame(remoteSocket, "directory composition hello ack");
    assert.equal(helloAck.type, "connector.hello.ack");

    remoteSocket.send(serializeFrame({
      type: "connector.feed.status",
      status: "feed-available",
    }));
    const fenceFrame = await nextSidecarFrame(remoteSocket, "directory composition fence");
    assert.equal(fenceFrame.type, "connector.fence");
    if (fenceFrame.type !== "connector.fence") {
      throw new Error("directory composition did not raise a fence for the admitted leg");
    }
    assert.deepEqual(await remoteAvailableStatus, {
      type: "agent.feed.status",
      nodeId: REMOTE_NODE_ID,
      status: "feed-available",
      rosterComplete: false,
      actionCapabilities: [...REMOTE_READ_CAPABILITIES],
      harness: notReportedHarness,
    });
    // The local list races the page's subscribe, so only the flag's presence is fixed here.
    const { rosterComplete: localRosterComplete, ...localStatus } = await localAvailableStatus;
    assert.equal(typeof localRosterComplete, "boolean");
    assert.deepEqual(localStatus, {
      type: "agent.feed.status",
      nodeId: LOCAL_NODE_ID,
      status: "feed-available",
      actionCapabilities: [],
      harness: notReportedHarness,
    });
    const acknowledgedStatusPromise = nextAvailableFeedStatus(
      browserSocket,
      REMOTE_NODE_ID,
      "remote acknowledged capability feed status",
    );
    remoteSocket.send(serializeFrame({
      type: "connector.fence.ack",
      fence: fenceFrame.fence,
      legId: "directory-composition-leg",
      daemonGeneration: 1,
    }));
    assert.deepEqual(await acknowledgedStatusPromise, {
      type: "agent.feed.status",
      nodeId: REMOTE_NODE_ID,
      status: "feed-available",
      rosterComplete: false,
      actionCapabilities: [...REMOTE_ACTION_CAPABILITIES],
      harness: notReportedHarness,
    });

    browserSocket.send(JSON.stringify({
      type: "directory.list",
      requestId: "directory-composition-local",
      nodeId: LOCAL_NODE_ID,
      relativePath: "",
    }));
    const localResponse = await nextBrowserMessage(browserSocket, "local directory composition response");
    assert.deepEqual(localResponse, {
      type: "error",
      requestId: "directory-composition-local",
      code: "machine-not-connected",
      message: "Node node-compose is not a connected machine",
    });

    const remoteActionPromise = nextSidecarFrame(remoteSocket, "remote directory action request");
    browserSocket.send(JSON.stringify({
      type: "directory.list",
      requestId: "directory-composition-remote",
      nodeId: REMOTE_NODE_ID,
      relativePath: "projects",
    }));
    const remoteAction = await remoteActionPromise;
    assert.equal(remoteAction.type, "connector.action.request");
    if (remoteAction.type !== "connector.action.request") {
      throw new Error("remote directory composition did not dispatch an action");
    }
    assert.equal(remoteAction.action, "directory.list");
    assert.equal(remoteAction.nodeId, REMOTE_NODE_ID);
    assert.deepEqual(remoteAction.payload, { relativePath: "projects" });
    // The listing is bounded by the 10 s daemon call timeout, never by the 60 s spawn start timeout.
    assert.ok(
      remoteAction.budgetMs > 0 && remoteAction.budgetMs <= 10_000,
      `directory.list budget ${String(remoteAction.budgetMs)} ms`,
    );
    remoteSocket.send(serializeFrame({
      type: "connector.action.reply",
      requestId: remoteAction.requestId,
      action: "directory.list",
      outcome: "ok",
      result: {
        relativePath: "projects",
        absolutePath: "/remote/spawn-root/projects",
        directories: [{ name: "remote-child", relativePath: "remote-child" }],
        truncated: true,
      },
    }));
    const remoteResponse = await nextBrowserMessage(
      browserSocket,
      "remote directory composition response",
    );
    assert.deepEqual(remoteResponse, {
      type: "directory.listing",
      requestId: "directory-composition-remote",
      nodeId: REMOTE_NODE_ID,
      relativePath: "projects",
      displayName: "projects",
      directories: [{ name: "remote-child", relativePath: "remote-child" }],
      truncated: true,
    });
  } finally {
    if (browserSocket !== undefined) {
      await closeWebSocket(browserSocket);
    }
    if (remoteSocket !== undefined) {
      await closeWebSocket(remoteSocket);
    }
    await sidecar?.close();
    await feedServer.close();
    await rm(temporaryDirectory, { force: true, recursive: true });
  }
});
