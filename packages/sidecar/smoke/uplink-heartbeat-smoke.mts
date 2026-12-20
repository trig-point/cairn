#!/usr/bin/env node
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { FleetConnector } from "@cairn/connector";
import { configSchema } from "@cairn/contract/config";
import { decodeSocketText, type MachineCredential } from "@cairn/contract/fleet";
import { WebSocket, WebSocketServer } from "ws";
import { composeSidecar } from "../src/compose.ts";
import { CompositionFeedServer } from "../test/composition-daemon-server.mts";
import { fakeObservations, scriptedFeedSource } from "../test/connector-uplink-harness.mts";

const LOOPBACK_HOST = "127.0.0.1";
const KEEPALIVE_INTERVAL_MS = 1_000;
const KEEPALIVE_TIMEOUT_MS = 500;
// What the connector's own two values bound, plus a beat of slack for a loaded runner.
const DETECTION_BOUND_MS = 2 * KEEPALIVE_INTERVAL_MS + KEEPALIVE_TIMEOUT_MS;
// Long enough to cover two whole beats, so a held socket here is the real sidecar answering.
const PRE_CUT_HOLD_MS = 3 * KEEPALIVE_INTERVAL_MS;
const credential: MachineCredential = {
  nodeId: "heartbeat-smoke-node",
  secret: "heartbeat-smoke-secret-value",
};

type Edge = Readonly<{
  server: WebSocketServer;
  port: number;
  /**
   * Cuts the origin leg and stops forwarding while holding the client leg open, which is the shape
   * CAI-1873 observed: the client socket stays ESTABLISHED and its pings keep being answered.
   */
  cutOriginLeg: () => void;
  originLegsOpened: () => number;
}>;

/**
 * A WebSocket-terminating proxy, which is what Cloudflare is: two connections, not one. It answers
 * the client's protocol pings itself, so a pong here says nothing about the origin.
 */
async function webSocketEdge(originPort: number): Promise<Edge> {
  const server = new WebSocketServer({
    host: LOOPBACK_HOST,
    port: 0,
    autoPong: true,
    handleProtocols: (protocols) => [...protocols][0] ?? false,
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  // Tracked per connection rather than per edge: after the cut the connector dials again, and that
  // fresh pair has to carry frames or the reconnect it is meant to prove cannot finish.
  type EdgeConnection = { origin: WebSocket; forwarding: boolean };
  let currentConnection: EdgeConnection | undefined;
  let originLegsOpened = 0;
  server.on("connection", (clientSocket, request) => {
    const subprotocols = (request.headers["sec-websocket-protocol"] ?? "")
      .split(",")
      .map((protocol) => protocol.trim())
      .filter((protocol) => protocol.length > 0);
    const origin = new WebSocket(
      `ws://${LOOPBACK_HOST}:${String(originPort)}/connector`,
      subprotocols,
    );
    const connection: EdgeConnection = { origin, forwarding: true };
    currentConnection = connection;
    origin.on("open", () => {
      originLegsOpened += 1;
    });
    origin.on("error", () => undefined);
    clientSocket.on("error", () => undefined);
    const pending: string[] = [];
    clientSocket.on("message", (data) => {
      if (!connection.forwarding) {
        return;
      }
      const text = decodeSocketText(data);
      if (origin.readyState === WebSocket.OPEN) {
        origin.send(text);
        return;
      }
      pending.push(text);
    });
    origin.on("open", () => {
      for (const text of pending.splice(0)) {
        origin.send(text);
      }
    });
    origin.on("message", (data) => {
      if (connection.forwarding && clientSocket.readyState === WebSocket.OPEN) {
        clientSocket.send(decodeSocketText(data));
      }
    });
  });
  return {
    server,
    port: (server.address() as { port: number }).port,
    cutOriginLeg: () => {
      if (currentConnection === undefined) {
        throw new Error("the edge has no connection to cut");
      }
      currentConnection.forwarding = false;
      currentConnection.origin.terminate();
    },
    originLegsOpened: () => originLegsOpened,
  };
}

async function waitFor(
  condition: () => boolean,
  what: string,
  budgetMs = 20_000,
): Promise<number> {
  const startedAt = Date.now();
  while (Date.now() - startedAt < budgetMs) {
    if (condition()) {
      return Date.now() - startedAt;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${what} did not happen within ${String(budgetMs)} ms`);
}

const temporaryDirectory = await mkdtemp(join(tmpdir(), "cairn-hb-"));
const daemonSocketPath = join(temporaryDirectory, "daemon.sock");
const credentialPath = join(temporaryDirectory, "credentials", "machine.json");
const fleetStatePath = join(temporaryDirectory, "state", "fleet.json");
await mkdir(dirname(credentialPath), { recursive: true });
await mkdir(dirname(fleetStatePath), { recursive: true });
await writeFile(credentialPath, JSON.stringify(credential), "utf8");
const daemon = new CompositionFeedServer(daemonSocketPath);
await daemon.ready();
const config = configSchema.parse({
  sidecar: {
    bindHost: LOOPBACK_HOST,
    port: 0,
    helloTimeoutMilliseconds: 5_000,
    allowedOrigins: ["https://127.0.0.1"],
    authToken: null,
    fleet: {
      machines: [{ nodeId: credential.nodeId, credentialPath }],
      uplink: { bindHost: LOOPBACK_HOST, port: 0 },
      statePath: fleetStatePath,
    },
  },
  daemon: {
    baseUrl: "http://127.0.0.1:4000",
    stateFeedUrl: `unix://${daemonSocketPath}`,
    nodeId: "heartbeat-sidecar",
  },
  lease: { ttlMilliseconds: 30_000 },
  attach: {
    maxQueueBytes: 262_144,
    stalledSendTimeoutMilliseconds: 15_000,
    maxFrameRingBytes: 524_288,
    rebaselineTimeoutMilliseconds: 5_000,
  },
  input: {
    daemonCallDeadlineMilliseconds: 2_000,
    maxReplyFrameBytes: 1_048_576,
    deliveryTimeoutMilliseconds: 30_000,
    pollIntervalMilliseconds: 250,
    observationLines: 40,
  },
  spawn: {
    startTimeoutMilliseconds: 60_000,
    readinessTimeoutMilliseconds: 30_000,
    daemonCallTimeoutMilliseconds: 10_000,
  },
  kill: { deadlineMilliseconds: 10_000, daemonCallTimeoutMilliseconds: 5_000 },
  feed: {
    heartbeatSilenceMilliseconds: 15_000,
    heartbeatIntervalMilliseconds: 5_000,
  },
  paths: { sessionRoot: "/sessions", corpusRoot: "/corpus" },
  tunnel: { name: "heartbeat-smoke" },
});

const sidecar = await composeSidecar(config);
const uplink = sidecar.connectorUplink;
if (uplink === undefined) {
  throw new Error("the composed sidecar did not start its connector uplink");
}
const edge = await webSocketEdge(uplink.address().port);
const world = fakeObservations();
const feed = scriptedFeedSource(credential.nodeId);
const diagnostics: string[] = [];
const connector = new FleetConnector({
  uplinkUrl: `ws://${LOOPBACK_HOST}:${String(edge.port)}/connector`,
  credential,
  daemon: {
    clientSocketPath: join(temporaryDirectory, "unused.sock"),
    protocolVersion: 20,
    forkCommit: "8504e5cf",
    helloTimeoutMs: 1_000,
    maxFrameBytes: 4_194_304,
  },
  session: {
    defaultGeometry: { width: 120, height: 40 },
    maxPendingFrames: 8,
    maxPendingBytes: 65_536,
    reobserveBudget: 4,
    reobserveWindowMs: 60_000,
    baselineTimeoutMs: 1_000,
  },
  feedSource: feed.source,
  reconnectInitialDelayMs: 100,
  reconnectMaxDelayMs: 500,
  keepaliveIntervalMs: KEEPALIVE_INTERVAL_MS,
  keepaliveTimeoutMs: KEEPALIVE_TIMEOUT_MS,
  onDiagnostic: (message) => {
    diagnostics.push(message);
    process.stderr.write(`${new Date().toISOString()} ${message}\n`);
  },
  observationFactory: world.factory,
});

const admissions = (): number =>
  diagnostics.filter((message) => message.startsWith("connector admitted as node")).length;

try {
  connector.start();
  await waitFor(() => admissions() === 1, "the first admission");
  assert.equal(edge.originLegsOpened(), 1);

  // The control: the sidecar answers the heartbeat through the edge. Without it, the termination
  // below could just as well be a heartbeat nothing was ever going to answer.
  await new Promise<void>((resolve) => setTimeout(resolve, PRE_CUT_HOLD_MS));
  assert.equal(admissions(), 1, "an answered heartbeat held the leg for three whole beats");
  assert.deepEqual(
    diagnostics.filter((message) => message.includes("no heartbeat echo within")),
    [],
    "nothing timed out while the origin leg was alive",
  );

  edge.cutOriginLeg();
  const cutAt = Date.now();
  const detectedAfterMs = await waitFor(
    () => diagnostics.some((message) => message.includes("no heartbeat echo within")),
    "the connector noticing the dead origin leg",
  );
  const reconnectedAfterMs = await waitFor(() => admissions() === 2, "the reconnect");
  assert.ok(
    detectedAfterMs < DETECTION_BOUND_MS,
    `detection took ${String(detectedAfterMs)} ms, past the ${String(DETECTION_BOUND_MS)} ms bound`,
  );
  assert.ok(edge.originLegsOpened() >= 2, "the reconnect opened a fresh origin leg");
  process.stdout.write(`${JSON.stringify({
    cutAt: new Date(cutAt).toISOString(),
    detectedAfterMs,
    reconnectedAfterMs,
    keepaliveIntervalMs: KEEPALIVE_INTERVAL_MS,
    keepaliveTimeoutMs: KEEPALIVE_TIMEOUT_MS,
    originLegsOpened: edge.originLegsOpened(),
  })}\n`);
} finally {
  void connector.stop();
  for (const client of edge.server.clients) {
    client.terminate();
  }
  await new Promise<void>((resolve) => edge.server.close(() => resolve()));
  await sidecar.close();
  await daemon.close();
  await rm(temporaryDirectory, { recursive: true, force: true });
}
