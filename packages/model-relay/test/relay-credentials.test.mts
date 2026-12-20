import assert from "node:assert/strict";
import { test } from "node:test";
import { openRelayStream } from "../src/clients.ts";
import {
  closed, echo, FLEET_NODE, GATEWAY_NODE, HANG_CEILING_MILLISECONDS, OTHER_NODE, rawPoolSocket, snapshotOf,
  startBalancer, startHarness, startPool, until, untilIdlePool, secretOf,
} from "./support.mts";

const options = { timeout: HANG_CEILING_MILLISECONDS };

async function openStream(baseUrl: string, node: string, balancer = "claude") {
  return openRelayStream({ baseUrl, secret: secretOf(node), balancer });
}

void test("an unknown credential is denied and a revoked one is told so", options, async () => {
  const harness = await startHarness({}, snapshotOf(1, [GATEWAY_NODE], [secretOf(OTHER_NODE)]));
  try {
    assert.deepEqual(await openStream(harness.baseUrl, FLEET_NODE), { kind: "refused", status: 403, reason: "denied" });
    assert.deepEqual(await openStream(harness.baseUrl, OTHER_NODE), { kind: "refused", status: 403, reason: "revoked" });
  } finally {
    await harness.close();
  }
});

void test("revoking a machine closes both legs of its live stream within 5 s and refuses its next stream", options, async () => {
  const harness = await startHarness();
  const upstreams: import("node:net").Socket[] = [];
  const balancer = await startBalancer((socket) => upstreams.push(socket));
  const pool = startPool(harness, balancer.port, 2);
  try {
    await untilIdlePool(harness.relay, 2);
    const opened = await openStream(harness.baseUrl, FLEET_NODE);
    if (opened.kind !== "open") throw new Error("stream refused");
    await until(() => upstreams.length === 1);
    const clientClosed = closed(opened.stream.socket);
    let upstreamClosed = false;
    upstreams[0]!.on("close", () => {
      upstreamClosed = true;
    });
    harness.document.commit(snapshotOf(2, [GATEWAY_NODE, OTHER_NODE], [secretOf(FLEET_NODE)]));
    const committedAt = harness.clock.now();
    let closedAt: number | undefined;
    void clientClosed.then(() => {
      closedAt ??= harness.clock.now();
    });
    while (closedAt === undefined && harness.clock.now() - committedAt <= 5_000) {
      harness.clock.advance(250);
      await new Promise((resolve) => setImmediate(resolve));
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.deepEqual(await clientClosed, { code: 4003, reason: "revoked" });
    assert.ok(closedAt !== undefined && closedAt - committedAt <= 5_000, `closed ${String(closedAt)} after commit ${String(committedAt)}`);
    await until(() => upstreamClosed);
    assert.deepEqual(await openStream(harness.baseUrl, FLEET_NODE), { kind: "refused", status: 403, reason: "revoked" });
    const other = await openStream(harness.baseUrl, OTHER_NODE);
    assert.equal(other.kind, "open");
    if (other.kind === "open") other.stream.abort();
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("state that cannot be refreshed closes live streams and idle pool sockets, and refuses new ones", options, async () => {
  const harness = await startHarness();
  const balancer = await startBalancer(echo);
  const poolSocket = await rawPoolSocket(harness);
  try {
    await untilIdlePool(harness.relay, 1);
    const idleClosed = closed(poolSocket);
    harness.document.stalled = true;
    harness.clock.advance(3_000);
    assert.equal(harness.relay.counts().idlePool, 1);
    harness.clock.advance(1_000);
    assert.deepEqual(await idleClosed, { code: 4004, reason: "state-stale" });
    assert.deepEqual(await openStream(harness.baseUrl, FLEET_NODE), { kind: "refused", status: 503, reason: "state-stale" });
    harness.document.stalled = false;
    harness.clock.advance(2_000);
    await until(() => harness.follower.admit(secretOf(FLEET_NODE)).kind === "admitted");
    assert.deepEqual(await openStream(harness.baseUrl, FLEET_NODE), { kind: "refused", status: 503, reason: "gateway-offline" });
  } finally {
    await harness.close();
    await balancer.close();
  }
});

void test("only the gateway machine may hold pool sockets", options, async () => {
  const harness = await startHarness();
  const refusals: string[] = [];
  const { GatewayPool } = await import("../src/clients.ts");
  const impostor = new GatewayPool({
    baseUrl: harness.baseUrl, secret: secretOf(FLEET_NODE), balancers: {}, target: 1, clock: harness.clock,
    onRefusal: (refusal) => refusals.push(refusal.reason),
  });
  impostor.start();
  try {
    await until(() => refusals.length === 1);
    assert.deepEqual(refusals, ["not-gateway"]);
    assert.equal(harness.relay.counts().poolLegs, 0);
  } finally {
    impostor.stop();
    await harness.close();
  }
});
