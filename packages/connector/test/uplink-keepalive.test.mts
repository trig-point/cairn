import { defaultReviewModelSettings, REVIEW_MODEL_SETTINGS_CACHE_PREFIX } from "@cairn/contract";
import { readReviewModelSettings } from "../src/model-settings-reader.ts";
import { authorizedReviewCapacity } from "../src/uplink/review-capacity-worker.ts";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import threads, { Worker, type WorkerOptions } from "node:worker_threads";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { EventEmitter, once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server as TcpServer, Socket } from "node:net";
import type { AddressInfo } from "node:net";
import type { Duplex } from "node:stream";
import test from "node:test";
import {
  LANE_UPLINK_PATH, CONNECTOR_CLOSE_REVOKED_CODE, CONNECTOR_PROTOCOL_VERSION, decodeSocketText, parseConnectorFrame, serializeFrame,
  FLEET_REFUSAL_HEADER, FLEET_REFUSAL_REVOKED,
  type AgentProfileResult, type ConnectorHelloAckFrame, type MachineCredential,
} from "@cairn/contract/fleet";
import type { MachineSlashCommands } from "@cairn/contract";
import { resolveFleetStatePath } from "@cairn/contract/config";
import { buildMemberInstallConfig } from "@cairn/contract/install-config";
import { provisionReviewAdmission, ReviewAdmission, reviewPanelProfile } from "@cairn/critic-harness";
import { WebSocket, WebSocketServer } from "ws";
import { ConnectorLockCompromisedError, ConnectorRevokedError, FleetConnector, type FleetConnectorOptions } from "../src/connector.ts";
import { readVerifiedAgentProfile } from "../src/agent-profile-store.ts";
import { SlashCommandReader } from "../src/slash-commands.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { AdmissionReviewCapacityPublisher } from "../src/uplink/review-capacity-publisher.ts";
import { DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS, keepaliveSocketFactory, webSocketUplink } from "../src/uplink/socket.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSockets } from "./support/fake-socket.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { waitUntil } from "./support/settle.mts";
import { closePeer, edgeShapedPeer } from "./support/edge-shaped-peer.mts";

const LOOPBACK_HOST = "127.0.0.1";
const CREDENTIAL: MachineCredential = {
  nodeId: "keepalive-node",
  secret: "keepalive-node-secret-value",
};

void test("a Gemini heartbeat sends the catalog discovered after hello", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async () => {
  const peer = await edgeShapedPeer();
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  let catalog: readonly string[] | undefined;
  let refreshes = 0;
  const connector = connectorForRealUplink(peer.url, diagnostics, {
    keepaliveTimer: timer,
    launchModels: () => { refreshes++; return {}; },
    readLaunchModels: () => catalog === undefined ? {} : { gemini: catalog },
  });
  const frames = () => peer.received.map((frame) => parseConnectorFrame(frame));
  try {
    connector.start();
    const socket = await peer.awaitConnection();
    assert.ok(await waitUntil(() => frames().some((frame) => frame.type === "connector.hello"), CONNECTOR_TEST_HANG_CEILING_MS));
    const hello = frames().find((frame) => frame.type === "connector.hello");
    assert.equal(hello?.launchModels?.gemini, undefined);
    socket.send(serializeFrame({
      type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0,
      geminiKind: true,
    }));
    assert.ok(await waitUntil(() => diagnostics.includes(`connector admitted as node ${CREDENTIAL.nodeId}`), CONNECTOR_TEST_HANG_CEILING_MS));
    catalog = ["gemini-4-helium-high"];
    for (const count of [1, 2, 3]) {
      timer.runDelay(20);
      assert.ok(await waitUntil(() => frames().filter((frame) => frame.type === "connector.heartbeat").length === count, CONNECTOR_TEST_HANG_CEILING_MS));
    }
    assert.equal(refreshes, 1);
    const heartbeat = frames().find((frame) => frame.type === "connector.heartbeat");
    assert.deepEqual(heartbeat?.launchModels?.gemini, catalog);
  } finally {
    await connector.stop();
    await closePeer(peer);
  }
});

void test("a heartbeat withdraws a previously reported Muse catalog on the same leg", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async () => {
  const peer = await edgeShapedPeer();
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  let muse: readonly string[] | undefined = ["muse-wonder"];
  const connector = connectorForRealUplink(peer.url, diagnostics, {
    keepaliveTimer: timer,
    launchModels: () => muse === undefined ? {} : { muse },
    readLaunchModels: () => muse === undefined ? {} : { muse },
  });
  const frames = () => peer.received.map(frame => parseConnectorFrame(frame));
  try {
    connector.start();
    const socket = await peer.awaitConnection();
    const hello = () => frames().find(frame => frame.type === "connector.hello");
    assert.ok(await waitUntil(() => hello() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS));
    assert.deepEqual(hello()?.launchModels?.muse, ["muse-wonder"]);
    socket.send(serializeFrame({
      type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0,
    }));
    assert.ok(await waitUntil(() => diagnostics.includes(`connector admitted as node ${CREDENTIAL.nodeId}`), CONNECTOR_TEST_HANG_CEILING_MS));
    muse = undefined;
    timer.runDelay(20);
    const heartbeat = () => frames().find(frame => frame.type === "connector.heartbeat");
    assert.ok(await waitUntil(() => heartbeat() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS));
    assert.equal(heartbeat()?.museCatalogWithdrawn, true);
    assert.equal(heartbeat()?.launchModels?.muse, undefined);
  } finally {
    await connector.stop();
    await closePeer(peer);
  }
});

void test("a connector without a late catalog reader keeps its hello Muse catalog", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async () => {
  const peer = await edgeShapedPeer();
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  const muse = ["muse-wonder"];
  const connector = connectorForRealUplink(peer.url, diagnostics, {
    keepaliveTimer: timer,
    launchModels: () => ({ muse }),
  });
  const frames = () => peer.received.map(frame => parseConnectorFrame(frame));
  try {
    connector.start();
    const socket = await peer.awaitConnection();
    const hello = () => frames().find(frame => frame.type === "connector.hello");
    assert.ok(await waitUntil(() => hello() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS));
    assert.deepEqual(hello()?.launchModels?.muse, ["muse-wonder"]);
    socket.send(serializeFrame({
      type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0,
    }));
    assert.ok(await waitUntil(() => diagnostics.includes(`connector admitted as node ${CREDENTIAL.nodeId}`), CONNECTOR_TEST_HANG_CEILING_MS));
    timer.runDelay(20);
    const heartbeat = () => frames().find(frame => frame.type === "connector.heartbeat");
    assert.ok(await waitUntil(() => heartbeat() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS));
    assert.equal(heartbeat()?.museCatalogWithdrawn, undefined);
    assert.equal(heartbeat()?.launchModels?.muse, undefined);
  } finally {
    await connector.stop();
    await closePeer(peer);
  }
});

void test("a settled empty Muse probe sends withdrawal on a fresh connection", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async () => {
  const peer = await edgeShapedPeer();
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  const connector = connectorForRealUplink(peer.url, diagnostics, {
    keepaliveTimer: timer,
    launchModels: () => ({}),
    readLaunchModels: () => ({}),
    museCatalogRead: () => true,
  });
  const frames = () => peer.received.map(frame => parseConnectorFrame(frame));
  try {
    connector.start();
    const socket = await peer.awaitConnection();
    const hello = () => frames().find(frame => frame.type === "connector.hello");
    assert.ok(await waitUntil(() => hello() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS));
    assert.equal(hello()?.launchModels?.muse, undefined);
    socket.send(serializeFrame({
      type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0,
    }));
    assert.ok(await waitUntil(() => diagnostics.includes(`connector admitted as node ${CREDENTIAL.nodeId}`), CONNECTOR_TEST_HANG_CEILING_MS));
    timer.runDelay(20);
    const heartbeat = () => frames().find(frame => frame.type === "connector.heartbeat");
    assert.ok(await waitUntil(() => heartbeat() !== undefined, CONNECTOR_TEST_HANG_CEILING_MS));
    assert.equal(heartbeat()?.museCatalogWithdrawn, true);
    assert.equal(heartbeat()?.launchModels?.muse, undefined);
  } finally {
    await connector.stop();
    await closePeer(peer);
  }
});

void test("the first heartbeat delivers Gemini slash commands to a listener holding the hello revision", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async (context) => {
  const root = mkdtempSync(join(tmpdir(), "slash-heartbeat-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const skill = join(root, ".agents", "skills", "standup");
  mkdirSync(skill, { recursive: true });
  writeFileSync(join(skill, "SKILL.md"), "---\ndescription: Daily standup\n---\n");
  const slashCommands = new SlashCommandReader({
    homeDirectory: root, claudeHome: join(root, ".claude"), codexHome: join(root, ".codex"),
    onDiagnostic: () => undefined,
  });
  await slashCommands.refresh();

  const peer = await edgeShapedPeer();
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  const connector = connectorForRealUplink(peer.url, diagnostics, { keepaliveTimer: timer, slashCommands });
  const until = (condition: () => boolean) => waitUntil(condition, CONNECTOR_TEST_HANG_CEILING_MS);
  let delivered: MachineSlashCommands | undefined;
  const listener = (report: MachineSlashCommands | undefined) => {
    if (report !== undefined && report.revision !== delivered?.revision) delivered = report;
  };
  const frames = () => peer.received.map((frame) => parseConnectorFrame(frame));
  try {
    connector.start();
    const socket = await peer.awaitConnection();
    assert.ok(await until(() => frames().some((frame) => frame.type === "connector.hello")));
    const hello = frames().find((frame) => frame.type === "connector.hello")!;
    assert.ok(hello.slashCommands);
    listener(hello.slashCommands);
    assert.equal(delivered?.gemini, undefined);

    socket.send(serializeFrame({
      type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0,
      geminiKind: true,
    }));
    assert.ok(await until(() => diagnostics.includes(`connector admitted as node ${CREDENTIAL.nodeId}`)));
    timer.runNext();
    assert.ok(await until(() => frames().some((frame) => frame.type === "connector.heartbeat")));
    const heartbeat = frames().find((frame) => frame.type === "connector.heartbeat")!;
    listener(heartbeat.slashCommands);
    assert.deepEqual(delivered?.gemini, [{ name: "/standup", description: "Daily standup" }]);
  } finally {
    await connector.stop();
    await closePeer(peer);
  }
});

async function listen(server: TcpServer): Promise<number> {
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, LOOPBACK_HOST, () => {
      server.off("error", reject);
      resolve();
    });
  });
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: TcpServer): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.close((error) => {
      if (error === undefined) {
        resolve();
        return;
      }
      reject(error);
    });
  });
}

async function openSocket(url: string, autoPong = true): Promise<WebSocket> {
  const socket = new WebSocket(url, { autoPong });
  await new Promise<void>((resolve, reject) => {
    socket.once("open", resolve);
    socket.once("error", reject);
  });
  return socket;
}

type IdleClosingProxy = Readonly<{
  server: TcpServer;
  /** Drops every connection that has carried no traffic since the previous call. */
  dropIdleConnections: () => void;
}>;

/**
 * A real TCP proxy standing in for an edge that hangs up on quiet connections.
 *
 * The drop is a call rather than a timer because the wall-clock version measured the runner: a
 * loaded machine whose WebSocket upgrade outlasted the window had its dial killed mid-handshake,
 * which surfaced as ECONNRESET from the HTTP client instead of the assertion under test.
 */
function idleClosingProxy(targetPort: number): IdleClosingProxy {
  const quietConnections = new Set<() => void>();
  const busyConnections = new Set<() => void>();
  const server = createServer((clientSocket) => {
    const targetSocket = new Socket();
    clientSocket.on("error", () => undefined);
    targetSocket.on("error", () => undefined);
    const drop = (): void => {
      clientSocket.destroy();
      targetSocket.destroy();
    };
    const noteTraffic = (): void => {
      quietConnections.delete(drop);
      busyConnections.add(drop);
    };
    // Registered quiet immediately: a connection that never speaks is completely idle,
    // and leaving it out of both sets made it the one connection a sweep could never drop.
    quietConnections.add(drop);
    clientSocket.on("data", noteTraffic);
    targetSocket.on("data", noteTraffic);
    clientSocket.on("close", () => {
      quietConnections.delete(drop);
      busyConnections.delete(drop);
    });
    clientSocket.pipe(targetSocket);
    targetSocket.pipe(clientSocket);
    targetSocket.connect(targetPort, LOOPBACK_HOST);
  });
  return {
    server,
    dropIdleConnections: () => {
      for (const drop of quietConnections) {
        drop();
      }
      quietConnections.clear();
      for (const drop of busyConnections) {
        quietConnections.add(drop);
      }
      busyConnections.clear();
    },
  };
}

function connectorForRealUplink(
  uplinkUrl: string,
  diagnostics: string[],
  options: Partial<FleetConnectorOptions> = {},
): FleetConnector {
  return new FleetConnector({
    uplinkUrl,
    credential: CREDENTIAL,
    daemon: {
      clientSocketPath: "/unused",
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
    feedSource: { nodeId: CREDENTIAL.nodeId, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 5,
    reconnectMaxDelayMs: 5,
    keepaliveIntervalMs: 20,
    keepaliveTimeoutMs: 10,
    onDiagnostic: (message) => diagnostics.push(message),
    observationFactory: fakeObservations().factory,
    ...options,
  });
}

void test("a plain heartbeat acknowledgement and a wrong nonce cannot enable review publication", async () => {
  const peer = await edgeShapedPeer();
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  let samples = 0;
  let admissions = 0;
  const receipts: unknown[] = [];
  const connector = connectorForRealUplink(peer.url, diagnostics, { keepaliveTimer: timer,
    feedSource: { nodeId: CREDENTIAL.nodeId, subscribe: (_listener, lifecycle) => { lifecycle?.open(1); return () => undefined; } },
    reviewCapacity: { sample: () => ({ activity: { revision: samples++, observation: null } }),
      acknowledge: receipt => receipts.push(receipt), admit: () => { admissions++; } } });
  const frames = () => peer.received.map(parseText => parseConnectorFrame(parseText));
  const until = (condition: () => boolean) => waitUntil(condition, CONNECTOR_TEST_HANG_CEILING_MS);
  try {
    connector.start();
    const socket = await peer.awaitConnection();
    assert.equal(await until(() => frames().some(frame => frame.type === "connector.hello")), true);
    const helloAck = serializeFrame({ type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0 });
    socket.send(helloAck);
    assert.equal(await until(() => frames().some(frame => frame.type === "connector.feed.status")), true);
    assert.equal(await until(() => diagnostics.includes(`connector admitted as node ${CREDENTIAL.nodeId}`)), true);
    socket.send(helloAck);
    assert.ok(await until(() => diagnostics.filter(line => line === `connector admitted as node ${CREDENTIAL.nodeId}`).length === 2));
    assert.equal(admissions, 1);
    for (const index of [1, 2, 3]) {
      timer.runDelay(20);
      const beats = () => frames().filter(frame => frame.type === "connector.heartbeat");
      assert.equal(await until(() => beats().length === index), true);
      const beat = beats().at(-1)!;
      assert.equal(beat.reviewCapacityProbe, true);
      assert.equal(beat.reviewCapacity, undefined);
      if (index === 1) {
        socket.send(serializeFrame({ type: "connector.heartbeat.ack", nonce: "wrong", reviewCapacitySupported: true }));
        assert.equal(await until(() => diagnostics.some(line => line.includes("earlier nonce"))), true);
      }
      peer.echo(beat.nonce);
      assert.equal(await until(() => timer.countDelay(10) === 0), true);
    }
    assert.equal(samples, 0);
    assert.deepEqual(receipts, []);
  } finally {
    await connector.stop();
    await closePeer(peer);
  }
});

void test("FleetConnector's default socket factory keeps the real uplink alive and reconnects after a missed pong", async () => {
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0, autoPong: false });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const serverPort = (server.address() as AddressInfo).port;
  const diagnostics: string[] = [];
  let connectionCount = 0;
  let pingCount = 0;
  server.on("connection", (socket) => {
    connectionCount += 1;
    socket.on("ping", () => {
      pingCount += 1;
    });
  });
  const connector = connectorForRealUplink(
    `ws://${LOOPBACK_HOST}:${String(serverPort)}`,
    diagnostics,
  );

  try {
    connector.start();
    assert.equal(
      await waitUntil(
        () => diagnostics.includes("uplink keepalive: no pong within 10 ms"),
        2_000,
      ),
      true,
      "the production wrapper diagnosed the missed pong",
    );
    assert.ok(pingCount >= 1, "the real server observed a keepalive ping");
    assert.equal(
      await waitUntil(() => connectionCount >= 2, 2_000),
      true,
      "the terminated leg entered the existing reconnect path",
    );
  } finally {
    await connector.stop();
    for (const client of server.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test("an idle edge drops the base socket and ping traffic keeps the wrapped socket open", async () => {
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const serverPort = (server.address() as AddressInfo).port;
  let observedPings = 0;
  server.on("connection", (socket) => {
    socket.on("ping", () => {
      observedPings += 1;
    });
  });
  const proxy = idleClosingProxy(serverPort);
  const proxyPort = await listen(proxy.server);
  const url = `ws://${LOOPBACK_HOST}:${proxyPort}`;
  const timer = new ManualTimer();

  try {
    const baseSocket = await openSocket(url);
    // The handshake counts as traffic, so the first sweep only marks the connection quiet.
    proxy.dropIdleConnections();
    proxy.dropIdleConnections();
    assert.equal(
      await waitUntil(() => baseSocket.readyState === WebSocket.CLOSED, 5_000),
      true,
      "the edge hangs up on a connection that has carried nothing",
    );

    const keptSocket = await openSocket(url);
    webSocketUplink(keptSocket, {
      keepaliveIntervalMilliseconds: 25,
      keepaliveTimeoutMilliseconds: 10,
      onDiagnostic: () => undefined,
      timer,
    });
    proxy.dropIdleConnections();
    const pingsBefore = observedPings;
    timer.runDelay(25);
    assert.equal(
      await waitUntil(() => observedPings > pingsBefore, 5_000),
      true,
      "the ping reached the far side through the proxy",
    );

    proxy.dropIdleConnections();
    assert.equal(keptSocket.readyState, WebSocket.OPEN, "ping traffic kept the edge active");
    keptSocket.terminate();
  } finally {
    for (const client of server.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await closeServer(proxy.server);
  }
});

void test("a peer that never answers pongs is terminated with the keepalive diagnostic", async () => {
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0, autoPong: false });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const serverPort = (server.address() as AddressInfo).port;
  const socket = await openSocket(`ws://${LOOPBACK_HOST}:${serverPort}`);
  const diagnostics: string[] = [];
  const timer = new ManualTimer();
  webSocketUplink(socket, {
    keepaliveIntervalMilliseconds: 20,
    keepaliveTimeoutMilliseconds: 10,
    onDiagnostic: (message) => diagnostics.push(message),
    timer,
  });

  try {
    const closed = once(socket, "close");
    timer.runNext();
    timer.runNext();
    await closed;
    assert.deepEqual(diagnostics, ["uplink keepalive: no pong within 10 ms"]);
  } finally {
    socket.terminate();
    for (const client of server.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test("a stale pong cannot clear the deadline for the next ping", async () => {
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0, autoPong: false });
  const pingPayloads: Buffer[] = [];
  let serverSocket: WebSocket | undefined;
  server.on("connection", (socket) => {
    serverSocket = socket;
    socket.on("ping", (payload: Buffer) => pingPayloads.push(payload));
  });
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const serverPort = (server.address() as AddressInfo).port;
  const socket = await openSocket(`ws://${LOOPBACK_HOST}:${String(serverPort)}`);
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  webSocketUplink(socket, {
    keepaliveIntervalMilliseconds: 20,
    keepaliveTimeoutMilliseconds: 10,
    onDiagnostic: (message) => diagnostics.push(message),
    timer,
  });

  try {
    timer.runDelay(20);
    timer.runDelay(20);
    assert.equal(await waitUntil(() => pingPayloads.length === 2, 1_000), true);
    serverSocket?.pong(pingPayloads[0]);
    assert.equal(
      await waitUntil(
        () => diagnostics.includes("uplink keepalive: ignored pong for an earlier ping"),
        1_000,
      ),
      true,
    );
    assert.equal(timer.countDelay(10), 1, "the next ping retained its deadline");
    const closed = once(socket, "close");
    timer.runDelay(10);
    await closed;
    assert.equal(
      diagnostics.includes("uplink keepalive: no pong within 10 ms"),
      true,
    );
  } finally {
    socket.terminate();
    for (const client of server.clients) {
      client.terminate();
    }
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

void test("profile discovery catches up after reconnect and on heartbeat acknowledgements", async (context) => {
  const root = mkdtempSync(join(tmpdir(), "cairn-profile-uplink-"));
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
  await once(server, "listening");
  const reconnect = new ManualTimer();
  const keepalive = new ManualTimer();
  const connector = connectorForRealUplink(`ws://${LOOPBACK_HOST}:${(server.address() as AddressInfo).port}`, [], {
    agentProfileStateRoot: root, nodeLock: { path: join(root, "node.lock"), release: () => Promise.resolve() },
    reconnectDelayTimer: reconnect, keepaliveTimer: keepalive,
    feedSource: { nodeId: CREDENTIAL.nodeId, subscribe: (_listener, hooks) => { hooks?.open(1); return () => undefined; } },
  });
  context.after(async () => {
    await connector.stop();
    for (const client of server.clients) client.terminate();
    await new Promise<void>((resolve) => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  let revision = "a";
  const staged = Promise.withResolvers<void>();
  const wrongLinks: string[] = [];
  let requestedStageFile = false;
  server.on("connection", (socket) => socket.on("message", (data) => {
    const frame = parseConnectorFrame(decodeSocketText(data));
    if (frame.type === "connector.hello") socket.send(serializeFrame({
      type: "connector.hello.ack", nodeId: CREDENTIAL.nodeId, protocolVersion: CONNECTOR_PROTOCOL_VERSION, fence: 0,
    }));
    if (frame.type === "connector.heartbeat") socket.send(serializeFrame({ type: "connector.heartbeat.ack", nonce: frame.nonce }));
    if (frame.type !== "connector.agent-profile.request") return;
    const identity = { hostId: "host", epoch: "11111111-1111-4111-8111-111111111111", revision: revision.repeat(64) };
    const entry = { path: "AGENTS.md", sha256: createHash("sha256").update(revision).digest("hex") };
    if (frame.request.operation === "file" && frame.request.identity.revision !== identity.revision) {
      wrongLinks.push(frame.request.identity.revision);
    }
    if (revision === "b" && frame.request.operation === "file") requestedStageFile = true;
    else if (revision === "b" && requestedStageFile) { staged.resolve(); return; }
    const result: AgentProfileResult = frame.request.operation === "file"
      ? { outcome: "file", identity, entry, content: revision }
      : { outcome: "desired", identity, manifest: { version: 1, entries: [entry] } };
    socket.send(serializeFrame({ type: "connector.agent-profile.reply", requestId: frame.requestId, operation: frame.request.operation, result }));
  }));
  const read = () => readVerifiedAgentProfile(root, CREDENTIAL.nodeId);
  const installed = () => {
    const result = read();
    return result.status === "verified" && result.profile.files[0]?.content === revision;
  };
  connector.start();
  assert.ok(await waitUntil(installed, CONNECTOR_TEST_HANG_CEILING_MS), "startup read the selected profile");
  revision = "b";
  keepalive.runDelay(20);
  assert.ok(await waitUntil(() => requestedStageFile, CONNECTOR_TEST_HANG_CEILING_MS), "heartbeat fetched the new publication");
  await staged.promise;
  [...server.clients][0]!.terminate();
  assert.ok(await waitUntil(() => reconnect.countDelay(5) === 1, CONNECTOR_TEST_HANG_CEILING_MS));
  revision = "c";
  reconnect.runDelay(5);
  assert.ok(await waitUntil(installed, CONNECTOR_TEST_HANG_CEILING_MS), "reconnect read the missed publication");
  assert.deepEqual(wrongLinks, []);
  [...server.clients][0]!.close(CONNECTOR_CLOSE_REVOKED_CODE, "revoked");
  assert.ok(await waitUntil(() => read().status === "revoked", CONNECTOR_TEST_HANG_CEILING_MS));
});


void test("review capacity refreshes within the heartbeat budget and drops retired workers", context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const workers: Array<EventEmitter & { postMessage(): void; terminate(): Promise<number>; unref(): void }> = [];
  const createWorker = () => {
    const worker = Object.assign(new EventEmitter(), { postMessage() {}, terminate: () => Promise.resolve(0), unref() {} });
    workers.push(worker);
    return worker;
  };
  const service = { directory: "/unused", uid: 1, nodeId: CREDENTIAL.nodeId };
  const diagnostics: string[] = [];
  let now = 0;
  const measurement = { workloadVersion: "workload", rosterVersion: "roster", maxConcurrentPanels: 2,
    minStartSpacingMs: 100, measuredAt: 1, expiresAt: 20_000, evidenceRef: "a".repeat(64) };
  const publisher = new AdmissionReviewCapacityPublisher(service, 28_000, message => diagnostics.push(message), createWorker, () => now);
  context.after(() => publisher.close());
  const current = () => publisher.sample().activity;
  const zero = { activePanelCount: 0, observedAt: 64 };
  publisher.admit("other-node");
  assert.equal(workers.length, 0);
  assert.equal(current()?.observation, null);
  publisher.admit(CREDENTIAL.nodeId);
  assert.equal(current()?.observation, null);
  workers[0]!.emit("message", { activity: zero, calibration: measurement });
  assert.deepEqual(publisher.sample().calibration?.measurement, measurement);
  now = 999;
  assert.deepEqual(current()?.observation, zero);
  now = 1_000;
  assert.equal(current()?.observation, null);
  assert.equal(publisher.sample().calibration, undefined);
  context.mock.timers.tick(500);
  now = 1_500;
  context.mock.timers.tick(500);
  assert.equal(current()?.observation, null);
  context.mock.timers.tick(500);
  assert.equal(workers.length, 2);
  const oldRevision = current()!.revision;
  publisher.admit(CREDENTIAL.nodeId);
  workers[1]!.emit("message", { activity: zero, calibration: null });
  assert.deepEqual(current(), { revision: oldRevision + 1, observation: null });
  workers[2]!.emit("message", { activity: zero, calibration: null });
  assert.deepEqual(current()?.observation, zero);
  publisher.close();
  assert.equal(current()?.observation, null);
  const tooSlow = new AdmissionReviewCapacityPublisher(service, 29_000, message => diagnostics.push(message), createWorker);
  context.after(() => tooSlow.close());
  tooSlow.admit(CREDENTIAL.nodeId);
  workers[3]?.emit("message", { activity: zero, calibration: measurement });
  const slowSample = tooSlow.sample();
  assert.equal(slowSample.activity?.observation, null);
  assert.deepEqual(slowSample.calibration?.measurement, measurement);
  assert.deepEqual(diagnostics, ["Review capacity authority node mismatch", "Review capacity refresh unavailable",
    "Review capacity heartbeat exceeds the freshness budget"]);
});

void test("gateway heartbeat probes only after the current gateway acknowledgement", async context => {
  const peer = await edgeShapedPeer();
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  let now = 0;
  context.mock.method(performance, "now", () => now);
  const probes: string[][] = [];
  const geminiPending = Promise.withResolvers<{ gemini: { reachable: boolean; ageMs: number } }>();
  const connector = connectorForRealUplink(peer.url, diagnostics, { keepaliveTimer: timer,
    gatewayHealthRoutes: () => ["claude", "codex", "gemini"], sampleGatewayHealth: (routes, publish) => {
      probes.push([...routes]);
      const reading = { claude: { reachable: true, ageMs: 0 }, codex: { reachable: true, ageMs: 0 } };
      if (!routes.includes("gemini")) return Promise.resolve(reading);
      publish(reading);
      return geminiPending.promise;
    } });
  const frames = () => peer.received.map(frame => parseConnectorFrame(frame)).filter(frame => frame.type === "connector.heartbeat");
  const until = (condition: () => boolean) => waitUntil(condition, CONNECTOR_TEST_HANG_CEILING_MS);
  try {
    connector.start();
    const socket = await peer.awaitConnection();
    assert.ok(await until(() => peer.received.some(frame => parseConnectorFrame(frame).type === "connector.hello")));
    const hello = peer.received.map(frame => parseConnectorFrame(frame)).find(frame => frame.type === "connector.hello");
    assert.equal(hello?.type === "connector.hello" && hello.geminiKind, true);
    const ack = (modelGateway: NonNullable<ConnectorHelloAckFrame["modelGateway"]>) => socket.send(serializeFrame({
      type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0, modelGateway,
    }));
    const gateway = { mode: "gateway" as const, gatewayNodeId: "gateway-node", relayUrl: "wss://localhost" };
    const steps: readonly {
      gateway?: NonNullable<ConnectorHelloAckFrame["modelGateway"]>;
      now?: number;
      routes?: string[];
      probes: string[][];
      gemini?: { reachable: boolean; ageMs: number };
      pending?: boolean;
    }[] = [
      { probes: [] },
      { gateway: { mode: "own-logins" }, probes: [] },
      { gateway, routes: ["claude", "codex"], probes: [["claude", "codex"]] },
      { routes: ["claude", "codex"], probes: [["claude", "codex"]] },
      { gateway: { ...gateway, balancers: ["claude", "codex", "gemini"] }, now: 15_000, routes: ["claude", "codex", "gemini"], probes: [["claude", "codex"], ["claude", "codex", "gemini"]] },
      { routes: ["claude", "codex", "gemini"], probes: [["claude", "codex"], ["claude", "codex", "gemini"]], pending: true },
      { routes: ["claude", "codex", "gemini"], probes: [["claude", "codex"], ["claude", "codex", "gemini"]], gemini: { reachable: true, ageMs: 0 } },
    ];
    let acknowledgments = 0;
    for (const [index, step] of steps.entries()) {
      if (step.gateway !== undefined) {
        ack(step.gateway);
        acknowledgments += 1;
        assert.ok(await until(() => diagnostics.filter(message => message.startsWith("connector admitted")).length === acknowledgments));
      }
      now = step.now ?? now;
      timer.runDelay(20);
      assert.ok(await until(() => frames().length === index + 1));
      peer.echo(frames()[index]!.nonce);
      assert.ok(await until(() => timer.countDelay(10) === 0));
      assert.deepEqual(probes, step.probes);
      const health = frames()[index]?.gatewayHealth;
      assert.deepEqual(health?.routes, step.routes);
      assert.deepEqual(health?.gemini, step.gemini);
      if (step.pending === true) {
        assert.equal(health?.claude?.reachable, true);
        assert.equal(health?.codex?.reachable, true);
        geminiPending.resolve({ gemini: { reachable: true, ageMs: 0 } });
        await new Promise<void>(resolve => setImmediate(resolve));
      }
    }
  } finally {
    await connector.stop();
    await closePeer(peer);
  }
});

void test("a model or effort change invalidates capacity measured with the default roster", { skip: process.platform === "win32" }, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-capacity-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const environment = { HOME: root, XDG_STATE_HOME: join(root, "state"), XDG_CONFIG_HOME: root };
  context.mock.property(process, "env", { ...process.env, ...environment });
  const directory = join(root, "admission");
  const uid = process.geteuid?.();
  assert.ok(uid !== undefined);
  const nodeId = "capacity-fixture";
  const uplinkUrl = "ws://127.0.0.1:9/connector";
  const profile = { seatIds: ["qwen3.8-gw"], gatewayUrl: "http://127.0.0.1:9/v1" };
  const service = { directory, uid, nodeId, profile };
  const { workloadVersion, rosterVersion } = reviewPanelProfile(profile);
  const evidence = Buffer.from("fixture approval");
  const hash = (input: string | Buffer) => createHash("sha256").update(input).digest("hex");
  const measurement = { workloadVersion, rosterVersion, maxConcurrentPanels: 2, minStartSpacingMs: 10,
    measuredAt: Date.now(), expiresAt: Date.now() + 60_000, evidenceRef: hash(evidence) };
  await provisionReviewAdmission(nodeId, directory);
  const admission = await ReviewAdmission.open(directory);
  try { admission.activateCalibration(service, { nodeId, profile, measurement, measurementDigest: hash(JSON.stringify(measurement)) }, evidence); }
  finally { admission.close(); }
  writeFileSync(join(directory, "publication.json"), JSON.stringify({ version: 1, ...service }), { mode: 0o600 });
  const state = dirname(resolveFleetStatePath(undefined, environment));
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const config = buildMemberInstallConfig({ nodeId, uplinkUrl, environment, repositoryRoot: root, nodeProgram: process.execPath, connectorLabel: "fixture" });
  assert.equal((await authorizedReviewCapacity(service)).calibration, null, "no configuration");
  mkdirSync(join(root, "cairn"), { mode: 0o700 });
  writeFileSync(join(root, "cairn", "config.json"), JSON.stringify(config), { mode: 0o600 });
  assert.equal((await authorizedReviewCapacity(service)).calibration, null, "no cached settings");
  const cache = join(state, `${REVIEW_MODEL_SETTINGS_CACHE_PREFIX}${hash(JSON.stringify(new URL(LANE_UPLINK_PATH, uplinkUrl).href))}.json`);
  const defaults = defaultReviewModelSettings();
  const readAt = new Date().toISOString();
  const save = (document: typeof defaults) => writeFileSync(cache, JSON.stringify({ status: "saved-copy", copy: {
    status: "fresh", revision: "a".repeat(64), readAt, savedAt: readAt, previous: null, savedBy: "fixture", document,
  } }), { mode: 0o600 });
  writeFileSync(cache, JSON.stringify({ status: "saved-copy", copy: { status: "not-set", revision: "unset", readAt, previous: null } }), { mode: 0o600 });
  assert.deepEqual((await authorizedReviewCapacity(service)).calibration, measurement, "confirmed unset");
  writeFileSync(cache, "{invalid", { mode: 0o600 });
  assert.equal((await authorizedReviewCapacity(service)).calibration, null, "invalid saved copy");
  save(defaults);
  assert.deepEqual((await authorizedReviewCapacity(service)).calibration, measurement);
  // The worker has its own fixture home. The runner preload would replace it.
  const WorkerThread = Worker;
  context.mock.property(threads, "Worker", class extends WorkerThread {
    constructor(file: string | URL, options?: WorkerOptions) {
      super(file, { ...options, execArgv: ["--experimental-strip-types"] });
    }
  });
  syncBuiltinESMExports();
  const publisher = new AdmissionReviewCapacityPublisher(service, 1_000, message => context.diagnostic(message));
  context.after(() => { publisher.close(); context.mock.restoreAll(); syncBuiltinESMExports(); });
  publisher.admit(nodeId);
  let published: ReturnType<typeof publisher.sample> | undefined;
  assert.ok(await waitUntil(() => {
    const sample = publisher.sample();
    if (sample.activity?.observation?.activePanelCount !== 0) return false;
    published = sample;
    return true;
  }, CONNECTOR_TEST_HANG_CEILING_MS));
  assert.deepEqual(published?.calibration?.measurement, measurement, "worker reads XDG_STATE_HOME");
  publisher.close();

  const changes = {
    "full effort": { full: defaults.full.map(row => row.provider === "codex" ? { ...row, effort: "high" } : row) },
    "fast effort": { fast: defaults.fast.map(row => row.provider === "codex" ? { ...row, effort: "high" } : row) },
    "model only": { full: defaults.full.map(row => row.model === "gpt-6.2-sol" ? { ...row, model: "gpt-6.1-sol" } : row) },
  };
  for (const [label, change] of Object.entries(changes)) {
    save({ ...defaults, ...change });
    const capacity = await authorizedReviewCapacity(service);
    assert.equal(capacity.calibration, null, label);
    assert.equal(capacity.activity?.activePanelCount, 0, label);
  }
});


void test("a silent settings host distinguishes a missing saved copy from an invalid one", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async context => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "cairn-review-copy-")));
  const environment = { HOME: root, USERPROFILE: root, XDG_CONFIG_HOME: root, XDG_STATE_HOME: root };
  const server = new WebSocketServer({ host: LOOPBACK_HOST, port: 0 });
  context.after(async () => {
    for (const client of server.clients) client.terminate();
    await new Promise<void>(resolve => server.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
  });
  server.on("connection", socket => socket.close(1000, "no settings answer"));
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  const uplinkUrl = `ws://${LOOPBACK_HOST}:${address.port}`;
  const config = buildMemberInstallConfig({ nodeId: CREDENTIAL.nodeId, uplinkUrl, environment, repositoryRoot: root,
    nodeProgram: process.execPath, connectorLabel: "fixture" });
  assert.ok(config.connector);
  mkdirSync(dirname(config.connector.uplink.credentialPath), { recursive: true, mode: 0o700 });
  writeFileSync(config.connector.uplink.credentialPath, JSON.stringify(CREDENTIAL), { mode: 0o600 });
  mkdirSync(join(root, "cairn"), { recursive: true, mode: 0o700 });
  writeFileSync(join(root, "cairn", "config.json"), JSON.stringify(config), { mode: 0o600 });
  const missing = await readReviewModelSettings(environment, () => undefined);
  assert.equal(missing.status, "unreadable");
  assert.match(missing.error, /no saved copy yet/u);
  const state = dirname(resolveFleetStatePath(undefined, environment));
  mkdirSync(state, { recursive: true, mode: 0o700 });
  const hash = createHash("sha256").update(JSON.stringify(new URL(LANE_UPLINK_PATH, uplinkUrl).href)).digest("hex");
  writeFileSync(join(state, `${REVIEW_MODEL_SETTINGS_CACHE_PREFIX}${hash}.json`), "{invalid", { mode: 0o600 });
  const invalid = await readReviewModelSettings(environment, () => undefined);
  assert.equal(invalid.status, "unreadable");
  assert.match(invalid.error, /saved copy is invalid/u);
});

type UpgradeAction = "hold" | "upgrade" | "revoke";

const waitFor = (condition: () => boolean) => waitUntil(condition, CONNECTOR_TEST_HANG_CEILING_MS);

async function scriptedUpgradeServer(actions: readonly UpgradeAction[], openStream = false) {
  const wss = new WebSocketServer({ noServer: true });
  const server = createHttpServer();
  const heldSockets: Duplex[] = [];
  const received: string[] = [];
  let attempts = 0;
  server.on("upgrade", (request, socket, head) => {
    const action = actions[attempts++] ?? "hold";
    if (action === "hold") {
      socket.on("error", () => undefined);
      heldSockets.push(socket);
      return;
    }
    if (action === "revoke") {
      socket.write(`HTTP/1.1 403 Forbidden\r\n${FLEET_REFUSAL_HEADER}: ${FLEET_REFUSAL_REVOKED}\r\nConnection: close\r\n\r\n`);
      socket.destroy();
      return;
    }
    wss.handleUpgrade(request, socket, head, (upgraded) => wss.emit("connection", upgraded, request));
  });
  wss.on("connection", (socket) => {
    socket.on("message", (data) => {
      const text = decodeSocketText(data);
      received.push(text);
      if (parseConnectorFrame(text).type !== "connector.hello") return;
      socket.send(serializeFrame({
        type: "connector.hello.ack", protocolVersion: CONNECTOR_PROTOCOL_VERSION, nodeId: CREDENTIAL.nodeId, fence: 0,
      }));
      if (openStream) {
        socket.send(serializeFrame({
          type: "connector.observe.open", observationId: "pane-stream", sessionId: "pane-stream", paneId: "pane-stream",
        }));
      }
    });
  });
  const port = await listen(server);
  return {
    url: `ws://${LOOPBACK_HOST}:${String(port)}`,
    heldSockets,
    received,
    clients: wss.clients,
    close: async () => {
      for (const held of heldSockets) held.destroy();
      for (const client of wss.clients) client.terminate();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await closeServer(server);
    },
  };
}

void test("a silent uplink dial times out at 60 s, ignores a late upgrade, and succeeds on the next try", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  assert.equal(DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS, 60_000);
  const peer = await scriptedUpgradeServer(["hold", "upgrade"]);
  const dialTimer = new ManualTimer();
  const reconnectTimer = new ManualTimer();
  const diagnostics: string[] = [];
  const connector = connectorForRealUplink(peer.url, diagnostics, {
    keepaliveTimer: dialTimer, reconnectDelayTimer: reconnectTimer,
  });
  context.after(() => peer.close());
  context.after(() => connector.stop());
  connector.start();
  assert.ok(await waitFor(() => peer.heldSockets.length === 1));
  assert.equal(dialTimer.countDelay(DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS), 1);

  dialTimer.runDelay(DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS);
  assert.ok(await waitFor(() => reconnectTimer.countDelay(5) === 1));
  assert.ok(diagnostics.includes("uplink dial: did not open within 60000 ms"));

  // Write a late 101 onto the first socket after the dial deadline aborted it.
  if (peer.heldSockets[0] !== undefined && !peer.heldSockets[0].destroyed) {
    peer.heldSockets[0].write("HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n");
  }
  reconnectTimer.runDelay(5);
  assert.ok(await waitFor(() => diagnostics.includes(`connector admitted as node ${CREDENTIAL.nodeId}`)));
  assert.equal(dialTimer.countDelay(DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS), 0);
  assert.equal(peer.received.filter((text) => parseConnectorFrame(text).type === "connector.hello").length, 1);
  assert.equal(peer.clients.size, 1);
});

void test("a terminal stream does not inherit the 60 s control dial deadline", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const peer = await scriptedUpgradeServer(["upgrade", "hold"], true);
  const socketTimer = new ManualTimer();
  const sessionTimer = new ManualTimer();
  const connector = connectorForRealUplink(peer.url, [], {
    keepaliveTimer: socketTimer,
    dialDeadlineTimer: sessionTimer,
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
      dialTimeoutMs: 120_000,
    },
  });
  context.after(() => peer.close());
  context.after(() => connector.stop());
  connector.start();
  assert.ok(await waitFor(() => peer.heldSockets.length === 1));
  assert.equal(socketTimer.countDelay(DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS), 0);
  assert.equal(sessionTimer.countDelay(120_000), 1);

  sessionTimer.runDelay(120_000);
  assert.ok(await waitFor(() => peer.received.some((text) => {
    const frame = parseConnectorFrame(text);
    return frame.type === "connector.observation.failed" && frame.reason === "Pane stream took too long to open";
  })));
});

void test("a stalled TLS handshake times out on the socket dial deadline", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  let accepted: Socket | undefined;
  const server = createServer((peer) => {
    peer.on("error", () => undefined);
    accepted = peer;
  });
  const timer = new ManualTimer();
  const diagnostics: string[] = [];
  const closed = Promise.withResolvers<void>();
  const socket = keepaliveSocketFactory({
    keepaliveIntervalMilliseconds: 20, keepaliveTimeoutMilliseconds: 10,
    onDiagnostic: (message) => diagnostics.push(message), timer,
  })(`wss://${LOOPBACK_HOST}:${String(await listen(server))}/connector`, []);
  socket.onError(() => undefined);
  socket.onClose(() => closed.resolve());
  context.after(async () => {
    socket.terminate();
    accepted?.destroy();
    await closeServer(server);
  });
  assert.ok(await waitFor(() => accepted !== undefined));
  timer.runDelay(DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS);
  await closed.promise;
  assert.ok(diagnostics.includes("uplink dial: did not open within 60000 ms"));
});

void test("a late open on an ended control dial closes itself without sending a second hello", async () => {
  const sockets = fakeSockets();
  const reconnectTimer = new ManualTimer();
  const connector = connectorForRealUplink("ws://127.0.0.1:1/connector", [], {
    socketFactory: sockets.factory, reconnectDelayTimer: reconnectTimer,
  });
  try {
    connector.start();
    const first = sockets.control();
    first.remoteClose("code 1006", 1006);
    reconnectTimer.runDelay(5);
    sockets.latest().open();
    first.open();
    assert.deepEqual(first.sent, []);
    assert.equal(first.isOpen(), false);
    assert.equal(sockets.latest().sent.length, 1);
  } finally {
    await connector.stop();
  }
});

void test("stop, revocation, and lock compromise during a dial end at once with no timer left", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async (context) => {
  const peer = await scriptedUpgradeServer(["hold", "revoke", "hold"]);
  context.after(() => peer.close());
  const dialOne = () => {
    const dialTimer = new ManualTimer();
    const reconnectTimer = new ManualTimer();
    const terminals: Error[] = [];
    const connector = connectorForRealUplink(peer.url, [], {
      keepaliveTimer: dialTimer, reconnectDelayTimer: reconnectTimer, onRevoked: (error) => terminals.push(error),
    });
    context.after(() => connector.stop());
    connector.start();
    return { connector, dialTimer, reconnectTimer, terminals };
  };
  const assertClear = (run: ReturnType<typeof dialOne>) => {
    assert.equal(run.dialTimer.countDelay(DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS), 0);
    assert.equal(run.reconnectTimer.countDelay(5), 0);
  };
  const stopping = dialOne();
  assert.ok(await waitFor(() => peer.heldSockets.length === 1));
  await stopping.connector.stop();
  assertClear(stopping);
  const revoked = dialOne();
  assert.ok(await waitFor(() => revoked.terminals.length === 1));
  assert.ok(revoked.terminals[0] instanceof ConnectorRevokedError);
  assertClear(revoked);
  const locked = dialOne();
  assert.ok(await waitFor(() => peer.heldSockets.length === 2));
  locked.connector.lockCompromised("another process took the node lock");
  await locked.connector.stop();
  assert.ok(locked.terminals[0] instanceof ConnectorLockCompromisedError);
  assertClear(locked);
});
