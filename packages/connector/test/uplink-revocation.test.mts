import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import test from "node:test";
import { WebSocket } from "ws";
import {
  CONNECTOR_CLOSE_REVOKED_CODE,
  CONNECTOR_CLOSE_REVOKED_REASON,
  CONNECTOR_PROTOCOL_VERSION,
  FLEET_REFUSAL_HEADER,
  FLEET_REFUSAL_REVOKED,
  SELF_REVOKE_DEADLINE_MS,
  SELF_REVOKE_RECEIPT_HEADER,
  SELF_REVOKE_REQUEST_HEADER,
  parseConnectorFrame,
  serializeFrame,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { ConnectorRevokedError, FleetConnector } from "../src/connector.ts";
import { keepaliveSocketFactory, webSocketUplink, type UplinkSocketFactory } from "../src/uplink/socket.ts";
import { fakeObservations } from "./support/fake-observation.mts";
import { fakeSockets } from "./support/fake-socket.mts";
import { ManualTimer } from "./support/manual-timer.mts";
import { settle, waitUntil } from "./support/settle.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const CREDENTIAL: MachineCredential = { nodeId: "node-a", secret: "node-a-secret-value-here" };
const CLOSE_NORMAL = 1000;

type ConnectorWorld = Readonly<{
  connector: FleetConnector;
  diagnostics: string[];
  terminals: ConnectorRevokedError[];
}>;

function connectorWith(
  socketFactory: UplinkSocketFactory | undefined,
  uplinkUrl = "ws://127.0.0.1:1/connector",
  timer?: ManualTimer,
  delay = 5,
): ConnectorWorld {
  const diagnostics: string[] = [];
  const terminals: ConnectorRevokedError[] = [];
  const connector = new FleetConnector({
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
    reconnectInitialDelayMs: delay, reconnectMaxDelayMs: delay,
    ...(timer === undefined ? {} : { reconnectDelayTimer: timer }),
    onDiagnostic: (message) => diagnostics.push(message),
    ...(socketFactory === undefined ? {} : { socketFactory }),
    observationFactory: fakeObservations().factory,
    onRevoked: (error) => terminals.push(error),
  });
  return { connector, diagnostics, terminals };
}

/** An HTTP server that answers every upgrade with one refusal, which is what ws hands up. */
async function refusingServer(response: string, onRevokeRequest?: (request: string | string[] | undefined) => void): Promise<Readonly<{ server: Server; port: number }>> {
  const server = createServer((_request, serverResponse) => {
    serverResponse.writeHead(404).end();
  });
  server.on("upgrade", (request, socket) => {
    onRevokeRequest?.(request.headers[SELF_REVOKE_REQUEST_HEADER]);
    const rejected = socket as unknown as { write(text: string): void; destroy(): void };
    rejected.write(response);
    rejected.destroy();
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      server.off("error", reject);
      resolve();
    });
  });
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("the refusing server is not listening on a network address");
  }
  return { server, port: address.port };
}

async function closeServer(server: Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve());
  });
}

void test("a real HTTP 503 on the session dial reports failure on the surviving control link", {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
}, async () => {
  const { server, port } = await refusingServer("HTTP/1.1 503 Unavailable\r\nConnection: close\r\n\r\n");
  const sockets = fakeSockets();
  let dialCount = 0;
  const world = connectorWith((url, subprotocols) => ++dialCount === 1
    ? sockets.factory(url, subprotocols)
    : webSocketUplink(new WebSocket(url, [...subprotocols])), `ws://127.0.0.1:${port}/connector`);
  try {
    world.connector.start();
    const control = sockets.control();
    control.open();
    control.receive(serializeFrame({
      type: "connector.observe.open", observationId: "refused", sessionId: "refused", paneId: "refused",
    }));
    assert.equal(await waitUntil(() => control.sent.some((text) => text.includes("connector.observation.failed")),
      CONNECTOR_TEST_HANG_CEILING_MS), true, "the real upgrade refusal reached control");
    const failure = control.sent.map((text) => parseConnectorFrame(text))
      .find((frame) => frame.type === "connector.observation.failed");
    assert.ok(failure !== undefined);
    assert.match(failure.reason, /HTTP 503/u);
    assert.match(world.diagnostics.join("\n"), /HTTP 503/u);
    assert.equal(world.connector.openSessionCount, 0);
  } finally {
    await world.connector.stop();
    await closeServer(server);
  }
});

function startControl(world: ConnectorWorld, sockets: ReturnType<typeof fakeSockets>) {
  world.connector.start();
  const control = sockets.control();
  control.open();
  control.receive(serializeFrame({
    type: "connector.hello.ack", nodeId: CREDENTIAL.nodeId, protocolVersion: CONNECTOR_PROTOCOL_VERSION, fence: 1,
  }));
  return control;
}

async function reconnectForReceipt(receiptRequestId: string) {
  const receipt = encodeURIComponent(serializeFrame({
    type: "connector.revoke.self.reply", requestId: receiptRequestId, result: { kind: "committed", generation: 14 },
  }));
  const handshake = Promise.withResolvers<string | string[] | undefined>();
  const { server, port } = await refusingServer(
    `HTTP/1.1 403 Forbidden\r\n${FLEET_REFUSAL_HEADER}: ${FLEET_REFUSAL_REVOKED}\r\n${SELF_REVOKE_RECEIPT_HEADER}: ${receipt}\r\nConnection: close\r\n\r\n`,
    handshake.resolve,
  );
  const sockets = fakeSockets();
  const reconnect = keepaliveSocketFactory({
    keepaliveIntervalMilliseconds: 2_000, keepaliveTimeoutMilliseconds: 1_000, onDiagnostic() {},
  });
  let first = true;
  const world = connectorWith((url, subprotocols, requestId) => {
    if (!first) return reconnect(url, subprotocols, requestId);
    first = false;
    return sockets.factory(url, subprotocols);
  }, `ws://127.0.0.1:${port}/connector`);
  try {
    const control = startControl(world, sockets);
    const answer = world.connector.revokeSelf({ requestId: "pending", deadline: Date.now() + SELF_REVOKE_DEADLINE_MS });
    assert.ok(control.sent.some((text) => parseConnectorFrame(text).type === "connector.revoke.self"));
    control.remoteClose(CONNECTOR_CLOSE_REVOKED_REASON, CONNECTOR_CLOSE_REVOKED_CODE);
    const result = await answer;
    assert.equal(world.terminals.length, 1);
    assert.equal(await handshake.promise, encodeURIComponent(JSON.stringify("pending")));
    return result;
  } finally {
    await world.connector.stop();
    await closeServer(server);
  }
}

void test("a matching reconnect receipt confirms a pending self-revoke", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  assert.deepEqual(await reconnectForReceipt("pending"), {
    type: "connector.revoke.self.reply", requestId: "pending", result: { kind: "committed", generation: 14 }, source: "host",
  });
});

void test("a reconnect receipt for the wrong request leaves a self-revoke unconfirmed", { timeout: CONNECTOR_TEST_HANG_CEILING_MS }, async () => {
  assert.deepEqual((await reconnectForReceipt("other")).result, { kind: "unconfirmed" });
});

void test("session revocation during a control dial allows the next dial to recover the receipt", async (context) => {
  const sockets = fakeSockets();
  const timer = new ManualTimer();
  let now = 100;
  const budgetMs = 1_000;
  context.mock.method(Date, "now", () => now);
  const world = connectorWith(sockets.factory, undefined, timer, SELF_REVOKE_DEADLINE_MS);
  try {
    const control = startControl(world, sockets);
    sockets.setNextHazard("ignores-close");
    control.receive(serializeFrame({ type: "connector.observe.open", observationId: "one", sessionId: "one", paneId: "one" }));
    await settle(1);
    assert.equal(sockets.sockets.length, 2);
    const session = sockets.latest();
    const answer = world.connector.revokeSelf({ requestId: "pending", deadline: now + budgetMs });
    now += budgetMs / 2;
    control.remoteClose("control link lost", CLOSE_NORMAL);
    assert.equal(timer.countDelay(budgetMs / 4), 1, "the dial leaves time for the receipt before expiry");
    timer.runNext();
    const replacement = sockets.latest();
    session.remoteClose(CONNECTOR_CLOSE_REVOKED_REASON, CONNECTOR_CLOSE_REVOKED_CODE);
    now += budgetMs;
    replacement.open();
    assert.equal(world.connector.terminalOutcome, undefined, "the already-started dial must not settle the revoke");
    await settle(1);
    assert.equal(timer.countDelay(budgetMs / 2), 1, "reconnect before the capped host receipt expires");
    now += budgetMs / 2;
    timer.runNext();
    sockets.latest().refuse({ statusCode: 403, refusal: FLEET_REFUSAL_REVOKED, revokeReceipt: {
      type: "connector.revoke.self.reply", requestId: "pending", result: { kind: "committed", generation: 14 },
    } });
    assert.deepEqual((await answer).result, { kind: "committed", generation: 14 });
  } finally { await world.connector.stop(); }
});

void test("a 4403 close stops the connector dialling instead of backing off", async () => {
  const sockets = fakeSockets();
  const world = connectorWith(sockets.factory);
  try {
    world.connector.start();
    sockets.control().open();

    sockets.control().remoteClose(CONNECTOR_CLOSE_REVOKED_REASON, CONNECTOR_CLOSE_REVOKED_CODE);
    await settle();

    // Waited past the backoff delay rather than only through the microtasks: at this baseline the
    // connector reconnects on a timer, so a check that cannot see the timer cannot see the defect.
    assert.equal(
      await waitUntil(() => sockets.sockets.length > 1, 60),
      false,
      "no reconnect was dialled after the revoked close",
    );
    assert.equal(world.terminals.length, 1);
    assert.ok(world.terminals[0] instanceof ConnectorRevokedError);
    assert.match(world.connector.terminalOutcome?.message ?? "", /revoked/u);
  } finally {
    await world.connector.stop();
  }
});

void test("an ordinary close still backs off and dials again", async () => {
  const sockets = fakeSockets();
  const timer = new ManualTimer();
  const world = connectorWith(sockets.factory, undefined, timer);
  try {
    world.connector.start();
    sockets.control().open();
    sockets.control().remoteClose("the sidecar restarted", CLOSE_NORMAL);
    timer.runDelay(5);
    assert.ok(sockets.sockets.length > 1, "a close that is not a revocation is retried");
    assert.deepEqual(world.terminals, []);
    assert.equal(world.connector.terminalOutcome, undefined);
  } finally {
    await world.connector.stop();
  }
});

void test("a refused dial carrying the revoked header stops the connector dialling", async () => {
  const sockets = fakeSockets();
  const timer = new ManualTimer();
  const world = connectorWith(sockets.factory, undefined, timer);
  try {
    world.connector.start();
    sockets.control().refuse({ statusCode: 403, refusal: FLEET_REFUSAL_REVOKED });
    assert.equal(timer.countDelay(5), 0, "the refusal ended the dialling");
    assert.equal(world.terminals.length, 1);
    assert.match(world.terminals[0]?.message ?? "", /revoked/u);
  } finally {
    await world.connector.stop();
  }
});

void test("a refused dial with no refusal header keeps backing off", async () => {
  const sockets = fakeSockets();
  const timer = new ManualTimer();
  const world = connectorWith(sockets.factory, undefined, timer);
  try {
    world.connector.start();
    sockets.control().refuse({ statusCode: 403, refusal: undefined });
    timer.runDelay(5);
    assert.ok(sockets.sockets.length > 1, "a bare refusal is a dial to retry, not a revocation");
    assert.deepEqual(world.terminals, []);
  } finally {
    await world.connector.stop();
  }
});

void test("a session leg closed as revoked stops the connector as its control leg would", async () => {
  const sockets = fakeSockets();
  const world = connectorWith(sockets.factory);
  try {
    world.connector.start();
    sockets.control().open();
    sockets.control().receive(
      serializeFrame({
        type: "connector.observe.open",
        observationId: "one",
        sessionId: "one",
        paneId: "one",
      }),
    );
    await settle(1);
    const sessionLeg = sockets.latest();
    assert.notEqual(sessionLeg, sockets.control(), "the session dialled a socket of its own");

    sessionLeg.remoteClose(CONNECTOR_CLOSE_REVOKED_REASON, CONNECTOR_CLOSE_REVOKED_CODE);
    await settle();

    assert.equal(world.terminals.length, 1);
    assert.equal(world.connector.openSessionCount, 0);
    assert.equal(sockets.control().sent.filter((text) =>
      parseConnectorFrame(text).type === "connector.observation.failed").length, 0);
  } finally {
    await world.connector.stop();
  }
});

void test("a real ws server refusing the upgrade with the revoked header stops the dialling", async () => {
  const { server, port } = await refusingServer(
    `HTTP/1.1 403 Forbidden\r\n${FLEET_REFUSAL_HEADER}: ${FLEET_REFUSAL_REVOKED}\r\nConnection: close\r\n\r\n`,
  );
  const world = connectorWith(undefined, `ws://127.0.0.1:${port}/connector`);
  try {
    world.connector.start();
    assert.equal(
      await waitUntil(() => world.terminals.length === 1, 5_000),
      true,
      "the connector reads the refusal header off a real refused upgrade",
    );
    assert.match(world.terminals[0]?.message ?? "", /revoked/u);
    assert.match(world.diagnostics.join("\n"), /403/u);
  } finally {
    await world.connector.stop();
    await closeServer(server);
  }
});

void test("a real ws server refusing without the header leaves the connector retrying", async () => {
  const { server, port } = await refusingServer(
    "HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n",
  );
  const world = connectorWith(undefined, `ws://127.0.0.1:${port}/connector`);
  try {
    world.connector.start();
    assert.equal(
      await waitUntil(
        () => world.diagnostics.filter((line) => line.includes("reconnecting in")).length >= 2,
        5_000,
      ),
      true,
      "the connector keeps retrying a refusal that names no reason",
    );
    assert.deepEqual(world.terminals, []);
  } finally {
    await world.connector.stop();
    await closeServer(server);
  }
});
