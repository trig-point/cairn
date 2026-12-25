import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import { WebSocket } from "ws";
import { configSchema } from "@cairn/contract/config";
import {
  encodeControlFrame, MODEL_RELAY_REVIEW_POOL_PATH, MODEL_RELAY_REVIEW_STREAM_PATH, parseReviewControlFrame,
} from "../src/protocol.ts";
import { DEFAULT_RELAY_TIMINGS, type ReviewRelaySettings } from "../src/relay.ts";
import {
  closed, FLEET_NODE, GATEWAY_NODE, HANG_CEILING_MILLISECONDS, OTHER_NODE, rawSocket, readyPoolSocket, recordFrames, snapshotOf, startHarness,
  step, until, secretOf, type Harness,
} from "./support.mts";

const options = { timeout: HANG_CEILING_MILLISECONDS };
const PROVIDER = OTHER_NODE;
const CLIENT = FLEET_NODE;
const REVIEW: ReviewRelaySettings = {
  providerNodeId: PROVIDER, clientNodeIds: [CLIENT], idleTarget: 8, maxPoolSockets: 16, maxPairedStreams: 8, maxStreamsPerClient: 8, maxPendingHandshakes: 8,
};

type Outcome = Readonly<{ kind: "open"; socket: WebSocket }> | Readonly<{ kind: "refused"; status: number; reason: string }>;

/** Reads the relay's answer to an upgrade: an open socket, or the refusal status and reason word it sent. */
async function connect(harness: Harness, path: string, node: string | undefined, secret = node === undefined ? undefined : secretOf(node)): Promise<Outcome> {
  const socket = rawSocket(harness, path, secret);
  return new Promise((resolve) => {
    socket.once("open", () => resolve({ kind: "open", socket }));
    socket.once("unexpected-response", (_request, response) => {
      resolve({ kind: "refused", status: response.statusCode ?? 0, reason: String(response.headers["x-cairn-relay-refusal"]) });
      response.resume();
    });
  });
}

/** The provider's idle leg, answering every open with ready in place of the Mac connector reaching its review target. */
function providerLeg(harness: Harness): Promise<WebSocket> {
  return readyPoolSocket(harness, PROVIDER, MODEL_RELAY_REVIEW_POOL_PATH, parseReviewControlFrame);
}

async function untilReviewIdle(harness: Harness, count: number): Promise<void> {
  await until(() => harness.relay.reviewCounts()?.idlePool === count);
}

async function untilPaired(harness: Harness, count: number): Promise<void> {
  await until(() => harness.relay.reviewCounts()?.pairedStreams === count);
}

/** The same snapshot with every credential kept at generation 1, so only the named revocation changes standing. */
function keepingGeneration(generation: number, nodes: readonly string[], revoked: readonly string[]) {
  const snapshot = snapshotOf(generation, nodes, revoked);
  return { ...snapshot, admitted: snapshot.admitted.map((row) => ({ ...row, credentialGeneration: 1 })) };
}

const MODEL_IDLE = { idlePool: 0, poolLegs: 0, pendingStreams: 0, pairedStreams: 0, pausedLegs: 0, awaitingHeartbeat: 0 };

void test("review admission refuses a missing, unknown, revoked, wrong-node and query-carrying request", options, async () => {
  const harness = await startHarness({ review: REVIEW }, snapshotOf(1, [CLIENT, PROVIDER], [secretOf(GATEWAY_NODE)]));
  try {
    assert.deepEqual(await connect(harness, MODEL_RELAY_REVIEW_POOL_PATH, undefined), { kind: "refused", status: 403, reason: "denied" });
    assert.deepEqual(await connect(harness, MODEL_RELAY_REVIEW_POOL_PATH, PROVIDER, "not-a-known-secret"), { kind: "refused", status: 403, reason: "denied" });
    assert.deepEqual(await connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, GATEWAY_NODE), { kind: "refused", status: 403, reason: "revoked" });
    assert.deepEqual(await connect(harness, MODEL_RELAY_REVIEW_POOL_PATH, CLIENT), { kind: "refused", status: 403, reason: "not-gateway" });
    assert.deepEqual(await connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, PROVIDER), { kind: "refused", status: 403, reason: "denied" });
    assert.deepEqual(await connect(harness, `${MODEL_RELAY_REVIEW_STREAM_PATH}?balancer=claude`, CLIENT), { kind: "refused", status: 400, reason: "bad-request" });
    assert.deepEqual(await connect(harness, `${MODEL_RELAY_REVIEW_POOL_PATH}?x=1`, PROVIDER), { kind: "refused", status: 400, reason: "bad-request" });
    assert.deepEqual(harness.relay.reviewCounts()?.poolLegs, 0);
  } finally {
    await harness.close();
  }
});

void test("a review stream pairs with one provider leg through an open that names nothing, and model counters stay at zero", options, async () => {
  const harness = await startHarness({ review: REVIEW });
  const provider = await providerLeg(harness);
  const opens: string[] = [];
  provider.on("message", (data: Buffer, isBinary: boolean) => {
    if (!isBinary) opens.push(data.toString("utf8"));
  });
  try {
    await untilReviewIdle(harness, 1);
    const stream = await connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT);
    if (stream.kind !== "open") throw new Error(`stream refused: ${stream.reason}`);
    assert.deepEqual(opens.filter((text) => text.includes("open")), ['{"type":"open"}']);
    const echoed = once(stream.socket, "message");
    const received = once(provider, "message");
    stream.socket.send(Buffer.from("client-bytes"));
    assert.equal(((await received) as [Buffer])[0].toString("utf8"), "client-bytes");
    provider.send(Buffer.from("provider-bytes"));
    assert.equal(((await echoed) as [Buffer])[0].toString("utf8"), "provider-bytes");
    assert.deepEqual(harness.relay.reviewCounts(), { ...MODEL_IDLE, poolLegs: 1, pairedStreams: 1, awaitingHeartbeat: 0 });
    assert.deepEqual(harness.relay.counts(), MODEL_IDLE);
    assert.equal(harness.logs.filter((entry) => entry.route === "review").length > 0, true);
    assert.equal(JSON.stringify(harness.logs).includes(secretOf(CLIENT)), false);
  } finally {
    provider.terminate();
    await harness.close();
  }
});

void test("five seats fit the eight prewarmed legs, and overload fails at once without touching the model pool", options, async () => {
  const harness = await startHarness({ review: REVIEW });
  const legs = await Promise.all(Array.from({ length: 8 }, () => providerLeg(harness)));
  try {
    await untilReviewIdle(harness, 8);
    const burst = await Promise.all(Array.from({ length: 5 }, () => connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT)));
    assert.deepEqual(burst.map((outcome) => outcome.kind), Array(5).fill("open"));
    assert.equal(harness.relay.reviewCounts()?.idlePool, 3);
    const rest = await Promise.all(Array.from({ length: 3 }, () => connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT)));
    assert.deepEqual(rest.map((outcome) => outcome.kind), Array(3).fill("open"));
    assert.deepEqual(await connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT), { kind: "refused", status: 503, reason: "machine-cap" });
    assert.deepEqual(harness.relay.counts(), MODEL_IDLE);
  } finally {
    for (const leg of legs) leg.terminate();
    await harness.close();
  }
});

void test("an absent provider refuses at once as gateway-offline and a pool that stays used up as pool-empty", options, async () => {
  const harness = await startHarness({ review: REVIEW });
  try {
    assert.deepEqual(await connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT), { kind: "refused", status: 503, reason: "gateway-offline" });
    const provider = await providerLeg(harness);
    await untilReviewIdle(harness, 1);
    assert.equal((await connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT)).kind, "open");
    const starved = connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT);
    await until(() => harness.relay.reviewCounts()?.pendingStreams === 1);
    await step(harness, DEFAULT_RELAY_TIMINGS.poolWaitMilliseconds);
    assert.deepEqual(await starved, { kind: "refused", status: 503, reason: "pool-empty" });
    provider.terminate();
  } finally {
    await harness.close();
  }
});

void test("five reviewers on each of five machines all pair under the default limits, waiting for the pool to refill", options, async () => {
  const review = configSchema.shape.modelRelay.unwrap().parse({
    bindHost: "127.0.0.1", port: 1, gatewayNodeId: GATEWAY_NODE, review: { providerNodeId: PROVIDER, clientNodeIds: [CLIENT, GATEWAY_NODE] },
  }).review!;
  const harness = await startHarness({ review });
  const legs: WebSocket[] = [];
  const refills: Promise<unknown>[] = [];
  // Listens from the start: a relay with a stream waiting sends its open before `open` resolves here.
  const refill = (): Promise<unknown> => {
    const leg = rawSocket(harness, MODEL_RELAY_REVIEW_POOL_PATH, secretOf(PROVIDER));
    legs.push(leg);
    leg.on("message", (data: Buffer) => {
      if (parseReviewControlFrame(data.toString("utf8"))?.type !== "open") return;
      leg.send(encodeControlFrame({ type: "ready" }));
      refills.push(refill());
    });
    return once(leg, "open");
  };
  try {
    await Promise.all(Array.from({ length: review.idleTarget }, refill));
    await untilReviewIdle(harness, review.idleTarget);
    // Two client identities carry the 25, so neither passes its own limit.
    const burst = await Promise.all(Array.from({ length: 25 }, (_unused, index) =>
      connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, index < 13 ? CLIENT : GATEWAY_NODE)));
    assert.deepEqual(burst.map((outcome) => (outcome.kind === "open" ? "open" : outcome.reason)), Array(25).fill("open"));
    await Promise.all(refills);
  } finally {
    for (const leg of legs) leg.terminate();
    await harness.close();
  }
});

/** Ends the sockets a test still holds and steps the close grace, so teardown never waits on a socket with unsent data. */
async function finish(harness: Harness, ...sockets: (WebSocket | undefined)[]): Promise<void> {
  for (const socket of sockets) socket?.terminate();
  harness.clock.advance(500);
  await harness.close();
}

/** Stands in for a peer's heartbeat responder: it records heartbeats and acknowledges only the nonces a test names. */
function heartbeatLog(socket: WebSocket): Readonly<{ nonces: string[]; ack(index: number): Promise<void>; ackNonce(nonce: string): Promise<void> }> {
  const frames = recordFrames(socket, parseReviewControlFrame);
  const log = {
    get nonces() {
      return frames.flatMap((frame) => (frame.type === "heartbeat" ? [frame.nonce] : []));
    },
    // The pong returns only after the relay has handled the acknowledgement sent before the ping.
    ackNonce: async (nonce: string) => {
      socket.send(encodeControlFrame({ type: "heartbeat-ack", nonce }));
      socket.ping();
      await once(socket, "pong");
    },
    ack: async (index: number) => log.ackNonce(log.nonces[index] ?? ""),
  };
  return log;
}

void test("a review peer silent after its last answer is closed 60 s later and its client fails within 65 s", options, async () => {
  const harness = await startHarness({ review: REVIEW });
  const provider = await providerLeg(harness);
  let streamSocket: WebSocket | undefined;
  try {
    await untilReviewIdle(harness, 1);
    const stream = await connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT);
    if (stream.kind !== "open") throw new Error("stream refused");
    streamSocket = stream.socket;
    const providerLog = heartbeatLog(provider);
    const clientLog = heartbeatLog(stream.socket);
    const providerClosed = closed(provider);
    const clientClosed = closed(stream.socket);
    await step(harness, 20_000);
    await until(() => providerLog.nonces.length === 1 && clientLog.nonces.length === 1);
    await providerLog.ack(0);
    await clientLog.ack(0);
    await step(harness, 20_000);
    await until(() => providerLog.nonces.length === 2 && clientLog.nonces.length === 2);
    await providerLog.ack(1);
    await clientLog.ack(1);
    const lastAnswerAt = harness.clock.now();
    for (const index of [2, 3]) {
      await step(harness, 20_000);
      await until(() => clientLog.nonces.length === index + 1);
      await clientLog.ack(index);
    }
    await step(harness, 19_999);
    assert.equal(harness.relay.reviewCounts()?.poolLegs, 1);
    await step(harness, 1);
    assert.deepEqual(await providerClosed, { code: 4005, reason: "heartbeat-missed" });
    assert.equal((await clientClosed).code, 4001);
    assert.equal(harness.clock.now() - lastAnswerAt, 60_000);
  } finally {
    await finish(harness, provider, streamSocket);
  }
});

void test("a provider leg held back for its client is closed by its own deadline though it keeps acknowledging", options, async () => {
  const harness = await startHarness({ review: REVIEW });
  const provider = await providerLeg(harness);
  let client: WebSocket | undefined;
  try {
    await untilReviewIdle(harness, 1);
    // The client leg is created 1 s later, so only the provider's own deadline can fire at 60 s.
    await step(harness, 1_000);
    const stream = await connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT);
    if (stream.kind !== "open") throw new Error("stream refused");
    client = stream.socket;
    client.pause();
    const log = heartbeatLog(provider);
    const chunk = Buffer.alloc(64 * 1024);
    for (let sent = 0; sent < 1024; sent += 1) provider.send(chunk);
    await until(() => (harness.relay.reviewCounts()?.pausedLegs ?? 0) > 0);
    for (const tick of [1, 2]) {
      await step(harness, tick === 1 ? 19_000 : 20_000);
      await until(() => log.nonces.length === tick);
      provider.send(encodeControlFrame({ type: "heartbeat-ack", nonce: String(tick) }));
    }
    await step(harness, 19_999);
    assert.equal(harness.relay.reviewCounts()?.poolLegs, 1);
    await step(harness, 1);
    assert.deepEqual(harness.relay.reviewCounts(), { ...MODEL_IDLE });
    const reasons = harness.logs.flatMap((entry) => (entry.route === "review" && entry.event === "leg-closed" ? [`${String(entry.role)}:${String(entry.reason)}`] : []));
    assert.deepEqual(reasons.sort(), ["pool:heartbeat-missed", "stream:peer-closed"]);
  } finally {
    await finish(harness, provider, client);
  }
});

void test("revoking the client closes its review stream and its provider leg survives; revoking the provider closes the idle legs", options, async () => {
  const harness = await startHarness({ review: REVIEW });
  const provider = await providerLeg(harness);
  const spare = await providerLeg(harness);
  try {
    await untilReviewIdle(harness, 2);
    const stream = await connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT);
    if (stream.kind !== "open") throw new Error("stream refused");
    const streamClosed = closed(stream.socket);
    harness.document.commit(keepingGeneration(2, [GATEWAY_NODE, PROVIDER], [secretOf(CLIENT)]));
    await step(harness, 1_000);
    assert.deepEqual(await streamClosed, { code: 4003, reason: "revoked" });
    assert.deepEqual(await connect(harness, MODEL_RELAY_REVIEW_STREAM_PATH, CLIENT), { kind: "refused", status: 403, reason: "revoked" });
    await untilPaired(harness, 0);
    const spareClosed = closed(spare);
    harness.document.commit(keepingGeneration(3, [GATEWAY_NODE, CLIENT], [secretOf(PROVIDER)]));
    await step(harness, 1_000);
    assert.deepEqual(await spareClosed, { code: 4003, reason: "revoked" });
    assert.equal(harness.relay.reviewCounts()?.poolLegs, 0);
  } finally {
    provider.terminate();
    await harness.close();
  }
});
