import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { WebSocket } from "ws";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { GatewayPool, openRelayStream } from "../src/clients.ts";
import { MODEL_RELAY_POOL_PATH } from "../src/protocol.ts";
import {
  closed, echo, FLEET_NODE, GATEWAY_NODE, HANG_CEILING_MILLISECONDS, OTHER_NODE, rawPoolSocket, rawSocket, readyPoolSocket, recordFrames, startBalancer, startHarness, startPool, step, until, untilIdlePool, type Harness, secretOf,
} from "./support.mts";

const options = { timeout: HANG_CEILING_MILLISECONDS };
/** The relay's default wait for an idle pooled socket, written out rather than read from the relay. */
const POOL_WAIT_MILLISECONDS = 2_000;
const OPTED_IN_POOL_PATH = "/model-relay/v1/pool?connectionIds=1";

function idsOf(open: ReturnType<typeof recordFrames>[number] | undefined): Readonly<{ streamId: string; balancerConnectionId: string }> {
  assert.ok(open?.type === "open" && "streamId" in open && typeof open.streamId === "string" && typeof open.balancerConnectionId === "string");
  return { streamId: open.streamId, balancerConnectionId: open.balancerConnectionId };
}

async function nextBinary(socket: WebSocket): Promise<string> {
  for (;;) {
    const [data, isBinary] = (await once(socket, "message")) as [Buffer, boolean];
    if (isBinary) return data.toString();
  }
}

function openStream(harness: Harness, node = FLEET_NODE, balancer = "claude") {
  return openRelayStream({ baseUrl: harness.baseUrl, secret: secretOf(node), balancer });
}

void test("one idle socket serves exactly one of two simultaneous streams, and the other waits out the bound before pool-empty", options, async () => {
  const harness = await startHarness();
  try {
    assert.deepEqual(await openStream(harness), { kind: "refused", status: 503, reason: "gateway-offline" });
    await step(harness, 750);
    await readyPoolSocket(harness);
    let settled = 0;
    const opening = [openStream(harness), openStream(harness, OTHER_NODE)].map((outcome) => outcome.finally(() => {
      settled += 1;
    }));
    await until(() => (settled === 1 && harness.relay.counts().pendingStreams === 1) || settled === 2);
    assert.equal(settled, 1, "the stream with no idle socket is held, not refused at once");
    await step(harness, POOL_WAIT_MILLISECONDS - 1);
    assert.equal(harness.relay.counts().pendingStreams, 1);
    await step(harness, 1);
    const outcomes = await Promise.all(opening);
    const kinds = outcomes.map((outcome) => (outcome.kind === "open" ? "open" : outcome.reason)).sort();
    assert.deepEqual(kinds, ["open", "pool-empty"]);
    const refusal = harness.logs.find((entry) => entry.event === "stream-refused" && entry.reason === "pool-empty");
    assert.deepEqual([refusal?.poolDepth, refusal?.refillLatencyMs, refusal?.waiterAgeMs], [0, 750, POOL_WAIT_MILLISECONDS]);
    const paired = harness.logs.filter((entry) => entry.event === "stream-paired");
    assert.deepEqual(paired.map((entry) => [entry.balancer, "streamId" in entry, "balancerConnectionId" in entry]), [["claude", false, false]]);
    for (const outcome of outcomes) if (outcome.kind === "open") outcome.stream.abort();
  } finally {
    await harness.close();
  }
});

void test("two concurrent model streams expose distinct stream and balancer connection IDs", options, async () => {
  const harness = await startHarness();
  try {
    const pools = await Promise.all([0, 1].map(async () => {
      const socket = await rawPoolSocket(harness, GATEWAY_NODE, true, OPTED_IN_POOL_PATH);
      return { socket, frames: recordFrames(socket) };
    }));
    const unpaired = new Map([openStream(harness), openStream(harness)].map((request, index) => [index, request.then((result) => ({ index, result }))]));
    await until(() => pools.every(({ frames }) => frames.some((frame) => frame.type === "open")));
    const connections = pools.map(({ socket, frames }) => ({ socket, ...idsOf(frames.find((frame) => frame.type === "open")) }));
    assert.equal(new Set(connections.map(({ streamId }) => streamId)).size, 2);
    assert.equal(new Set(connections.map(({ balancerConnectionId }) => balancerConnectionId)).size, 2);
    assert.equal(harness.relay.counts().pendingStreams, 2);
    // One ready at a time, so the request that opens and the newest record both belong to that socket.
    for (const { socket, streamId, balancerConnectionId } of connections.toReversed()) {
      socket.send(JSON.stringify({ type: "ready", streamId, balancerConnectionId }));
      const { index, result } = await Promise.race(unpaired.values());
      unpaired.delete(index);
      assert.equal(result.kind, "open");
      const paired = harness.logs.filter((entry) => entry.event === "stream-paired");
      assert.deepEqual(paired.map((entry) => [entry.streamId, entry.balancerConnectionId]).at(-1), [streamId, balancerConnectionId]);
      const arriving = nextBinary(socket);
      if (result.kind === "open") result.stream.send(Buffer.from(`request-${index}`));
      assert.equal(await arriving, `request-${index}`);
    }
  } finally {
    await harness.close();
  }
});

void test("a ready that does not echo its open's IDs closes the leg as protocol and costs the stream its one retry", options, async () => {
  const harness = await startHarness();
  try {
    const pools = await Promise.all([0, 1].map(async () => {
      const socket = await rawPoolSocket(harness, GATEWAY_NODE, true, OPTED_IN_POOL_PATH);
      return { socket, frames: recordFrames(socket) };
    }));
    await untilIdlePool(harness.relay, 2);
    const refusing = openStream(harness);
    const opens: { streamId: string; balancerConnectionId: string }[] = [];
    // Untagged first, then the right connection ID under another stream's ID.
    for (const wrongEcho of [(): object => ({ type: "ready" }), (open: (typeof opens)[number]): object => ({ ...open, type: "ready", streamId: randomUUID() })]) {
      const hasOpen = ({ frames }: (typeof pools)[number]): boolean => frames.some((frame) => frame.type === "open");
      await until(() => pools.some(hasOpen));
      const { socket, frames } = pools.splice(pools.findIndex(hasOpen), 1)[0] ?? assert.fail("no open arrived");
      const open = idsOf(frames.find((frame) => frame.type === "open"));
      opens.push(open);
      const closing = closed(socket);
      socket.send(JSON.stringify(wrongEcho(open)));
      assert.deepEqual(await Promise.race([closing, refusing.then(async (outcome) => (outcome.kind === "open" ? { paired: true } : await closing))]), { code: 4002, reason: "protocol" });
    }
    assert.equal(opens[0]?.streamId, opens[1]?.streamId);
    assert.notEqual(opens[0]?.balancerConnectionId, opens[1]?.balancerConnectionId);
    assert.deepEqual(await refusing, { kind: "refused", status: 504, reason: "gateway-timeout" });
    assert.equal(harness.logs.some((entry) => entry.event === "stream-paired"), false);
  } finally {
    await harness.close();
  }
});

const MISMATCHED_READIES = [
  {
    name: "a ready naming another balancer connection",
    firstPoolPath: OPTED_IN_POOL_PATH,
    answer: (open: ReturnType<typeof recordFrames>[number] | undefined): object => ({ ...idsOf(open), type: "ready", balancerConnectionId: randomUUID() }),
  },
  {
    name: "a tagged ready from a pool that never opted in",
    firstPoolPath: undefined,
    answer: (): object => ({ type: "ready", streamId: randomUUID(), balancerConnectionId: randomUUID() }),
  },
] as const;

for (const { name, firstPoolPath, answer } of MISMATCHED_READIES) {
  void test(`${name} closes the leg as protocol, and the stream retries once on the next connection`, options, async () => {
    const harness = await startHarness();
    try {
      const first = await rawPoolSocket(harness, GATEWAY_NODE, true, firstPoolPath);
      const firstFrames = recordFrames(first);
      await untilIdlePool(harness.relay, 1);
      const second = await rawPoolSocket(harness, GATEWAY_NODE, true, OPTED_IN_POOL_PATH);
      const secondFrames = recordFrames(second);
      await untilIdlePool(harness.relay, 2);
      const opening = openStream(harness);
      await until(() => firstFrames.some((frame) => frame.type === "open"));
      const firstOpen = firstFrames.find((frame) => frame.type === "open");
      if (firstPoolPath === undefined) assert.deepEqual(firstOpen, { type: "open", balancer: "claude" });
      const firstClosed = closed(first);
      first.send(JSON.stringify(answer(firstOpen)));
      const pairedEarly = opening.then((outcome) => ({ pairedOnFirst: outcome.kind }));
      assert.deepEqual(await Promise.race([firstClosed, pairedEarly]), { code: 4002, reason: "protocol" });
      await until(() => secondFrames.some((frame) => frame.type === "open"));
      const retried = idsOf(secondFrames.find((frame) => frame.type === "open"));
      if (firstPoolPath !== undefined) {
        assert.equal(retried.streamId, idsOf(firstOpen).streamId);
        assert.notEqual(retried.balancerConnectionId, idsOf(firstOpen).balancerConnectionId);
      }
      second.send(JSON.stringify({ type: "ready", ...retried }));
      const opened = await opening;
      assert.equal(opened.kind, "open");
      const paired = harness.logs.filter((entry) => entry.event === "stream-paired");
      assert.deepEqual(paired.map((entry) => ({ streamId: entry.streamId, balancerConnectionId: entry.balancerConnectionId })), [retried]);
      if (opened.kind === "open") opened.stream.abort();
    } finally {
      await harness.close();
    }
  });
}

void test("a pool that asks for connection IDs among other parameters gets untagged frames, and its pool-open line says the IDs were ignored", options, async () => {
  const harness = await startHarness();
  try {
    const plain = await rawPoolSocket(harness);
    await untilIdlePool(harness.relay, 1);
    const crowded = await rawPoolSocket(harness, GATEWAY_NODE, true, `${OPTED_IN_POOL_PATH}&trace=1`);
    const crowdedFrames = recordFrames(crowded);
    await untilIdlePool(harness.relay, 2);
    plain.terminate();
    await untilIdlePool(harness.relay, 1);
    const opening = openStream(harness);
    await until(() => crowdedFrames.some((frame) => frame.type === "open"));
    assert.deepEqual(crowdedFrames.find((frame) => frame.type === "open"), { type: "open", balancer: "claude" });
    crowded.send(JSON.stringify({ type: "ready" }));
    assert.equal((await opening).kind, "open");
    const poolOpens = harness.logs.filter((entry) => entry.event === "pool-open");
    assert.deepEqual(poolOpens.map((entry) => entry.reason), [undefined, "connection-ids-ignored"]);
  } finally {
    await harness.close();
  }
});

void test("a stale pooled socket costs one retry on the next socket, and two stale ones refuse the stream", options, async () => {
  const harness = await startHarness();
  const silent = await rawPoolSocket(harness);
  const silentFrames = recordFrames(silent);
  const answering = await readyPoolSocket(harness);
  try {
    await untilIdlePool(harness.relay, 2);
    const silentClosed = closed(silent);
    const opening = openStream(harness);
    await until(() => silentFrames.some((frame) => frame.type === "open"));
    await step(harness, 4_000);
    const opened = await opening;
    assert.equal(opened.kind, "open");
    assert.equal((await silentClosed).code, 4001);
    const refusing = openStream(harness);
    await until(() => harness.relay.counts().pendingStreams === 1);
    await step(harness, 750);
    const firstFrames = recordFrames(rawSocket(harness, MODEL_RELAY_POOL_PATH, secretOf(GATEWAY_NODE)));
    await until(() => firstFrames.some((frame) => frame.type === "open"));
    await step(harness, 4_000);
    await step(harness, 250);
    const secondFrames = recordFrames(rawSocket(harness, MODEL_RELAY_POOL_PATH, secretOf(GATEWAY_NODE)));
    await until(() => secondFrames.some((frame) => frame.type === "open"));
    await step(harness, 4_000);
    assert.deepEqual(await refusing, { kind: "refused", status: 504, reason: "gateway-timeout" });
    assert.equal(harness.logs.findLast((entry) => entry.reason === "gateway-timeout")?.waiterAgeMs, 1_000);
  } finally {
    answering.terminate();
    await harness.close();
  }
});

void test("a stream names a configured balancer id, never anything else", options, async () => {
  const harness = await startHarness({ balancers: ["claude"] });
  const balancer = await startBalancer(echo);
  const pool = startPool(harness, balancer.port, 1);
  try {
    await untilIdlePool(harness.relay, 1);
    for (const name of ["codex", "gemini", "anthropic", "127.0.0.1:22", ""]) {
      assert.deepEqual(await openStream(harness, FLEET_NODE, name), { kind: "refused", status: 400, reason: "unknown-balancer" });
    }
    const doubled = new WebSocket(new URL("/model-relay/v1/stream?balancer=claude&balancer=claude", harness.baseUrl), [...machineSubprotocols(secretOf(FLEET_NODE))]);
    doubled.on("error", () => undefined);
    const [, response] = (await once(doubled, "unexpected-response")) as [unknown, IncomingMessage];
    assert.equal(response.statusCode, 400);
    assert.equal(response.headers["x-cairn-relay-refusal"], "bad-request");
    assert.equal(harness.relay.counts().idlePool, 1);
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("Gemini opens only through a configured gateway pool endpoint", options, async () => {
  const harness = await startHarness({ balancers: ["claude", "gemini"] });
  const balancer = await startBalancer(echo);
  const balancers: ConstructorParameters<typeof GatewayPool>[0]["balancers"] & {
    gemini?: { host: string; port: number };
  } = {};
  const pool = new GatewayPool({ baseUrl: harness.baseUrl, secret: secretOf(GATEWAY_NODE), target: 1, clock: harness.clock, balancers });
  pool.start();
  try {
    await untilIdlePool(harness.relay, 1);
    assert.deepEqual(await openStream(harness, FLEET_NODE, "gemini"), { kind: "refused", status: 400, reason: "unknown-balancer" });
    balancers.gemini = { host: "127.0.0.1", port: balancer.port };
    await untilIdlePool(harness.relay, 1);
    const outcome = await openStream(harness, FLEET_NODE, "gemini");
    assert.equal(outcome.kind, "open");
    if (outcome.kind === "open") outcome.stream.abort();
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("the gateway side refuses a balancer outside its own map, and a down balancer refuses the stream", options, async () => {
  const harness = await startHarness();
  const balancer = await startBalancer(echo);
  const downPort = (await startBalancer(echo).then(async (spare) => {
    await spare.close();
    return spare.port;
  }));
  const pool = new GatewayPool({
    baseUrl: harness.baseUrl, secret: secretOf(GATEWAY_NODE), target: 2, clock: harness.clock,
    balancers: { claude: { host: "127.0.0.1", port: downPort } },
  });
  pool.start();
  try {
    await untilIdlePool(harness.relay, 2);
    assert.deepEqual(await openStream(harness, FLEET_NODE, "codex"), { kind: "refused", status: 502, reason: "balancer-unreachable" });
    await untilIdlePool(harness.relay, 2);
    assert.deepEqual(await openStream(harness, FLEET_NODE, "claude"), { kind: "refused", status: 502, reason: "balancer-unreachable" });
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("per-machine, global and pool caps refuse at once at the cap", options, async () => {
  const harness = await startHarness({ maxStreamsPerMachine: 1, maxStreams: 2, maxPoolSockets: 3, poolTarget: 3 });
  const balancer = await startBalancer(echo);
  const pool = startPool(harness, balancer.port, 3);
  try {
    await untilIdlePool(harness.relay, 3);
    const extraPool = await openRelayStream({ baseUrl: harness.baseUrl, secret: secretOf(FLEET_NODE), balancer: "claude" });
    assert.equal(extraPool.kind, "open");
    assert.deepEqual(await openStream(harness), { kind: "refused", status: 503, reason: "machine-cap" });
    await untilIdlePool(harness.relay, 3);
    const second = await openStream(harness, OTHER_NODE);
    assert.equal(second.kind, "open");
    await untilIdlePool(harness.relay, 3);
    assert.deepEqual(await openStream(harness, GATEWAY_NODE), { kind: "refused", status: 503, reason: "global-cap" });
    const refusals: string[] = [];
    const surplus = new GatewayPool({
      baseUrl: harness.baseUrl, secret: secretOf(GATEWAY_NODE), balancers: {}, target: 1, clock: harness.clock,
      onRefusal: (refusal) => refusals.push(refusal.reason),
    });
    surplus.start();
    await until(() => refusals.length === 1);
    surplus.stop();
    assert.deepEqual(refusals, ["pool-cap"]);
    for (const outcome of [extraPool, second]) if (outcome.kind === "open") outcome.stream.abort();
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});
