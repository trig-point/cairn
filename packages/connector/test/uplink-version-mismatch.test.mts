import assert from "node:assert/strict";
import test from "node:test";
import { once } from "node:events"; import { WebSocketServer } from "ws";
import {
  CONNECTOR_PROTOCOL_VERSION,
  parseConnectorFrame,
  readConnectorHelloVersion,
  serializeFrame,
  versionMismatchCloseReason,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { FleetConnector, keepaliveSocketFactory, type FleetConnectorOptions } from "../src/index.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSockets, type FakeSocketWorld } from "./support/fake-socket.mts";
import { ManualTimer } from "./support/manual-timer.mts"; import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const BUILD = "0123456789abcdef0123456789abcdef01234567";
const CLOSE_PROTOCOL_VIOLATION = 1002;

/** Reconnects fire only when the test says so, so no assertion waits on a clock. */
function steppedTimer(): Readonly<{ timer: NonNullable<FleetConnectorOptions["reconnectDelayTimer"]>; fire: () => void }> {
  const pending: Array<() => void> = [];
  return {
    timer: {
      setTimeout: (callback) => pending.push(callback),
      clearTimeout: () => undefined,
    },
    fire: () => pending.shift()?.(),
  };
}

function connectorOn(
  world: FakeSocketWorld,
  diagnostics: string[],
  extra: Partial<FleetConnectorOptions> = {},
): FleetConnector {
  return new FleetConnector({
    uplinkUrl: "ws://127.0.0.1:1/connector",
    credential: CREDENTIAL,
    daemon: {
      clientSocketPath: "/unused", protocolVersion: 20, forkCommit: "8504e5cf", helloTimeoutMs: 1_000, maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8, maxPendingBytes: 65_536, reobserveBudget: 4, reobserveWindowMs: 60_000, baselineTimeoutMs: 1_000,
    },
    feedSource: { nodeId: CREDENTIAL.nodeId, subscribe: () => () => undefined },
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    onDiagnostic: (message) => diagnostics.push(message),
    socketFactory: world.factory,
    observationFactory: fakeObservations().factory,
    ...extra,
  });
}

function sentHelloBuild(world: FakeSocketWorld): string | undefined {
  const hello = parseConnectorFrame(world.latest().sent[0] ?? "");
  return hello.type === "connector.hello" ? hello.build : undefined;
}

void test("the hello carries the connector's release build", () => {
  const world = fakeSockets();
  const connector = connectorOn(world, [], { releaseBuild: BUILD });
  try {
    connector.start();
    world.control().open();
    assert.equal(sentHelloBuild(world), BUILD);
  } finally {
    void connector.stop();
  }
});

void test("the hello carries the connector's own operating system beside its capabilities", () => {
  const world = fakeSockets();
  const connector = connectorOn(world, []);
  try {
    connector.start();
    world.control().open();
    const hello = JSON.parse(world.latest().sent[0] ?? "{}") as { os?: unknown };
    assert.equal(hello.os, process.platform);
  } finally {
    void connector.stop();
  }
});

void test("a member with Git start refusal causes is refused at hello by a protocol-57 host", async () => {
  const world = fakeSockets();
  const diagnostics: string[] = [];
  const connector = connectorOn(world, diagnostics, { releaseBuild: BUILD, reconnectDelayTimer: steppedTimer().timer });
  const hostVersion = 57;
  try {
    connector.start();
    const socket = world.control();
    socket.open();
    const hello = readConnectorHelloVersion(socket.sent[0] ?? "");
    assert.ok(hello);
    if (hello.protocolVersion > hostVersion) {
      socket.remoteClose(versionMismatchCloseReason(hello.protocolVersion, hostVersion), CLOSE_PROTOCOL_VIOLATION);
    } else {
      socket.receive(serializeFrame({
        type: "connector.hello.ack", protocolVersion: hostVersion, nodeId: CREDENTIAL.nodeId, fence: 0,
      }));
    }
    assert.ok(diagnostics.some((line) => line.endsWith("so it refused this hello")), diagnostics.join("\n"));
  } finally {
    await connector.stop();
  }
});

const TRANSCRIPT_PREDECESSOR = 10;

void test("a pre-ack protocol close gives the corpus relay a typed version mismatch", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await once(server, "listening"); const address = server.address(); assert.ok(address && typeof address !== "string");
  server.on("connection", socket => socket.once("message", () => socket.close(1002, "connector protocol version 49 is not 48")));
  const reconnect = Promise.withResolvers<void>(), timer = new ManualTimer();
  const connector = connectorOn(fakeSockets(), [], { uplinkUrl: `ws://127.0.0.1:${address.port}/connector`, socketFactory: keepaliveSocketFactory({ onDiagnostic: () => undefined, keepaliveIntervalMilliseconds: 2000, keepaliveTimeoutMilliseconds: 1000 }),
    reconnectDelayTimer: { setTimeout: () => reconnect.resolve(), clearTimeout: () => undefined },
    corpusRelay: { readinessWaitMs: 1000, replyTimeoutMs: 1000, timer } });
  try {
    connector.start(); await reconnect.promise;
    const reply = connector.relayCorpusWrite({ relay: 1, operationId: "test:mismatch", canonicalNodeId: "host",
      payload: { kind: "write", relativePath: "test.md", content: "# Test\n" } });
    timer.runDelay(1000);
    assert.partialDeepStrictEqual(await reply, { sent: false, result: { outcome: "error", code: "version-mismatch" } });
  } finally { await connector.stop(); await new Promise<void>(resolve => server.close(() => resolve())); }
});

void test("a protocol close followed by HTTP 503 keeps the connector retrying", async () => {
  const world = fakeSockets(), reconnect = steppedTimer();
  const connector = connectorOn(world, [], { reconnectDelayTimer: reconnect.timer });
  try {
    connector.start();
    world.control().open();
    world.control().remoteClose("protocol failure", CLOSE_PROTOCOL_VIOLATION);
    reconnect.fire(); assert.equal(world.sockets.length, 2);
    world.latest().refuse({ statusCode: 503, refusal: undefined });
    reconnect.fire();
    assert.equal(world.sockets.length, 3);
    world.latest().open(); assert.partialDeepStrictEqual(parseConnectorFrame(world.latest().sent[0] ?? ""), { type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION });
  } finally { await connector.stop(); }
});

void test("a new connector refuses a hello acknowledgement on protocol version 10 (CAI-2173)", () => {
  const world = fakeSockets();
  const diagnostics: string[] = [];
  const connector = connectorOn(world, diagnostics, { reconnectDelayTimer: steppedTimer().timer });
  try {
    connector.start();
    world.control().open();
    world.control().receive(serializeFrame({
      type: "connector.hello.ack",
      protocolVersion: TRANSCRIPT_PREDECESSOR,
      nodeId: CREDENTIAL.nodeId,
      fence: 0,
    }));
    assert.ok(diagnostics.includes(`sidecar answered on connector protocol version 10, not ${CONNECTOR_PROTOCOL_VERSION}`), diagnostics.join("\n"));
    assert.equal(diagnostics.some((line) => line.startsWith("connector admitted")), false);
  } finally {
    void connector.stop();
  }
});

for (const protocolVersion of [28]) void test(`the spawn connector refuses a protocol-${protocolVersion} hello acknowledgement`, () => {
  const world = fakeSockets();
  const diagnostics: string[] = [];
  const connector = connectorOn(world, diagnostics, { reconnectDelayTimer: steppedTimer().timer });
  try {
    connector.start();
    world.control().open();
    world.control().receive(serializeFrame({
      type: "connector.hello.ack", protocolVersion, nodeId: CREDENTIAL.nodeId, fence: 0,
    }));
    assert.ok(diagnostics.includes(`sidecar answered on connector protocol version ${protocolVersion}, not ${CONNECTOR_PROTOCOL_VERSION}`), diagnostics.join("\n"));
    assert.equal(diagnostics.some(line => line.startsWith("connector admitted")), false);
  } finally {
    void connector.stop();
  }
});
