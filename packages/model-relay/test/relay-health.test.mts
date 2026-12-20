import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { WebSocket } from "ws";
import { openRelayStream } from "../src/clients.ts";
import { MAX_DATA_MESSAGE_BYTES } from "../src/protocol.ts";
import { DEFAULT_RELAY_TIMINGS, type RelayLogEntry } from "../src/relay.ts";
import {
   closed, echo, FLEET_NODE, HANG_CEILING_MILLISECONDS, rawPoolSocket, readyPoolSocket, recordFrames, startBalancer, startHarness, startPool, step, stepWithAnswers, until, untilIdlePool, secretOf,
} from "./support.mts";

const options = { timeout: HANG_CEILING_MILLISECONDS };

void test("a stream silent for 150 s stays open while both peers answer heartbeats, and its reply still arrives", options, async () => {
  const harness = await startHarness();
  const balancer = await startBalancer(echo);
  const pool = startPool(harness, balancer.port, 1);
  try {
    await untilIdlePool(harness.relay, 1);
    const received: Buffer[] = [];
    const opened = await openRelayStream({
      baseUrl: harness.baseUrl, secret: secretOf(FLEET_NODE), balancer: "claude",
      onData: (bytes) => received.push(bytes),
    });
    if (opened.kind !== "open") throw new Error("stream refused");
    await stepWithAnswers(harness, 150_000);
    assert.equal(harness.relay.counts().pairedStreams, 1);
    assert.equal(harness.relay.counts().idlePool, 1);
    opened.stream.send(Buffer.from("after the silence"));
    await until(() => Buffer.concat(received).toString("utf8") === "after the silence");
    opened.stream.abort();
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("an idle pool socket whose peer answers pings but not heartbeats is marked down", options, async () => {
  const harness = await startHarness();
  const socket = await rawPoolSocket(harness);
  const frames = recordFrames(socket);
  try {
    await untilIdlePool(harness.relay, 1);
    const down = closed(socket);
    await step(harness, 20_000);
    await until(() => frames.some((frame) => frame.type === "heartbeat"));
    await until(() => harness.relay.counts().awaitingHeartbeat === 1);
    assert.equal(harness.relay.counts().idlePool, 1);
    await step(harness, 10_000);
    assert.deepEqual(await down, { code: 4005, reason: "heartbeat-missed" });
    assert.equal(harness.relay.counts().poolLegs, 0);
  } finally {
    await harness.close();
  }
});

void test("a slow reader pauses the sending leg at the high-water mark and every byte still arrives", options, async () => {
  const harness = await startHarness();
  const written: Buffer[] = [];
  let stopWriting = false;
  // Writes until told to stop, so the relay must pause however much the kernel buffers on this host.
  const balancer = await startBalancer((socket) => {
    const pump = (): void => {
      while (!stopWriting) {
        const chunk = Buffer.alloc(64 * 1024, written.length % 251);
        written.push(chunk);
        if (!socket.write(chunk)) {
          socket.once("drain", pump);
          return;
        }
      }
      socket.end();
    };
    pump();
  });
  const pool = startPool(harness, balancer.port, 1);
  try {
    await untilIdlePool(harness.relay, 1);
    const received: Buffer[] = [];
    let ended = false;
    const opened = await openRelayStream({
      baseUrl: harness.baseUrl, secret: secretOf(FLEET_NODE), balancer: "codex",
      onData: (bytes) => received.push(Buffer.from(bytes)),
      onEnd: () => {
        ended = true;
      },
    });
    if (opened.kind !== "open") throw new Error("stream refused");
    opened.stream.pause();
    await until(() => harness.relay.counts().pausedLegs === 1);
    stopWriting = true;
    opened.stream.resume();
    await until(() => ended);
    assert.ok(written.length > 4, "the balancer wrote past the high-water mark");
    assert.equal(Buffer.compare(Buffer.concat(received), Buffer.concat(written)), 0);
    assert.equal(harness.relay.counts().pausedLegs, 0);
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("a leg paused for a stalled peer is excused its heartbeat, and the stalled peer is the one closed for silence", options, async ({ signal }) => {
  const harness = await startHarness();
  let pool: WebSocket | undefined;
  let stream: Readonly<{ abort(): void }> | undefined;
  try {
    pool = await readyPoolSocket(harness);
    assert.equal(harness.relay.counts().idlePool, 1);
    const opened = await openRelayStream({ baseUrl: harness.baseUrl, secret: secretOf(FLEET_NODE), balancer: "codex", onData: () => undefined });
    if (opened.kind !== "open") throw new Error("stream refused");
    stream = opened.stream;
    opened.stream.pause();
    const { heartbeatIntervalMilliseconds, heartbeatTimeoutMilliseconds } = DEFAULT_RELAY_TIMINGS;
    await step(harness, heartbeatIntervalMilliseconds + heartbeatTimeoutMilliseconds - 1);
    assert.equal(harness.relay.counts().awaitingHeartbeat, 2);
    const chunk = Buffer.alloc(MAX_DATA_MESSAGE_BYTES);
    while (harness.relay.counts().pausedLegs === 0) {
      assert.equal(pool.readyState, pool.OPEN);
      if (pool.bufferedAmount < chunk.length) pool.send(chunk);
      await setImmediate(undefined, { signal });
    }
    // A socket write callback can clear the pause if the test yields before the deadline.
    harness.clock.advance(1);
    const closes = (): RelayLogEntry[] => harness.logs.filter((entry) => entry.event === "leg-closed");
    while (closes().length < 2) await setImmediate(undefined, { signal });
    assert.deepEqual(closes().map((entry) => [entry.role, entry.reason]), [["stream", "heartbeat-missed"], ["pool", "peer-closed"]]);
  } finally {
    stream?.abort();
    pool?.terminate();
    const closing = harness.close();
    // Shutdown arms the grace timer that releases a paused pool socket.
    harness.clock.advance(DEFAULT_RELAY_TIMINGS.closeGraceMilliseconds);
    await closing;
  }
});
