import assert from "node:assert/strict";
import { once } from "node:events";
import { test } from "node:test";
import fc from "fast-check";
import { openRelayStream } from "../src/clients.ts";
import { MAX_DATA_MESSAGE_BYTES } from "../src/protocol.ts";
import {
  closed, echo, exchange, FLEET_NODE, HANG_CEILING_MILLISECONDS, startBalancer, startHarness, startPool, untilIdlePool, secretOf,
} from "./support.mts";

const options = { timeout: HANG_CEILING_MILLISECONDS };

void test("bytes out equal bytes in for random payloads, empty and non-UTF-8 included", options, async () => {
  const harness = await startHarness();
  const balancer = await startBalancer(echo);
  const pool = startPool(harness, balancer.port, 4);
  try {
    await untilIdlePool(harness.relay, 4);
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.uint8Array({ minLength: 0, maxLength: 4 }),
          fc.uint8Array({ minLength: 1, maxLength: 3 * MAX_DATA_MESSAGE_BYTES + 17 }),
          fc.constant(Uint8Array.from([0xff, 0xfe, 0xc3, 0x28, 0x00, 0xed, 0xa0, 0x80])),
        ),
        async (payload) => {
          const sent = Buffer.from(payload);
          const received = await exchange(harness, sent);
          assert.equal(Buffer.compare(received, sent), 0);
        },
      ),
      { numRuns: 25 },
    );
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("a fragmented message and an empty message both arrive as their exact bytes", options, async () => {
  const harness = await startHarness();
  const received: Buffer[] = [];
  const balancer = await startBalancer((socket) => {
    socket.on("data", (bytes: Buffer) => received.push(bytes));
  });
  const pool = startPool(harness, balancer.port, 1);
  try {
    await untilIdlePool(harness.relay, 1);
    const opened = await openRelayStream({ baseUrl: harness.baseUrl, secret: secretOf(FLEET_NODE), balancer: "codex" });
    assert.equal(opened.kind, "open");
    if (opened.kind !== "open") return;
    const socket = opened.stream.socket;
    socket.send(Buffer.alloc(0), { binary: true });
    socket.send(Buffer.from([0x01, 0x02]), { binary: true, fin: false });
    socket.send(Buffer.from([0x80, 0xff]), { binary: true, fin: true });
    while (Buffer.concat(received).byteLength < 4) await new Promise((resolve) => setImmediate(resolve));
    assert.deepEqual([...Buffer.concat(received)], [0x01, 0x02, 0x80, 0xff]);
    opened.stream.abort();
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("a data message over the size limit closes both legs", options, async () => {
  const harness = await startHarness();
  let upstreamClosed!: () => void;
  const upstreamGone = new Promise<void>((resolve) => {
    upstreamClosed = resolve;
  });
  const balancer = await startBalancer((socket) => socket.on("close", () => upstreamClosed()));
  const pool = startPool(harness, balancer.port, 1);
  try {
    await untilIdlePool(harness.relay, 1);
    const opened = await openRelayStream({ baseUrl: harness.baseUrl, secret: secretOf(FLEET_NODE), balancer: "claude" });
    if (opened.kind !== "open") throw new Error("stream refused");
    const closing = closed(opened.stream.socket);
    opened.stream.socket.send(Buffer.alloc(MAX_DATA_MESSAGE_BYTES + 1), { binary: true });
    assert.equal((await closing).code, 1009);
    await upstreamGone;
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("a control frame that is unknown or oversized closes the stream as a protocol violation", options, async () => {
  const harness = await startHarness();
  const balancer = await startBalancer(echo);
  const pool = startPool(harness, balancer.port, 2);
  try {
    for (const frame of [JSON.stringify({ type: "open", balancer: "claude" }), JSON.stringify({ type: "end", pad: "x".repeat(2_000) })]) {
      await untilIdlePool(harness.relay, 2);
      const opened = await openRelayStream({ baseUrl: harness.baseUrl, secret: secretOf(FLEET_NODE), balancer: "claude" });
      if (opened.kind !== "open") throw new Error("stream refused");
      const closing = closed(opened.stream.socket);
      opened.stream.socket.send(frame);
      assert.deepEqual(await closing, { code: 4002, reason: "protocol" });
    }
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("a client that half-closes still receives the whole reply", options, async () => {
  const harness = await startHarness();
  const balancer = await startBalancer((socket) => {
    socket.allowHalfOpen = true;
    const request: Buffer[] = [];
    socket.on("data", (bytes: Buffer) => request.push(bytes));
    socket.on("end", () => socket.end(Buffer.concat([Buffer.from("reply:"), ...request])));
  });
  const pool = startPool(harness, balancer.port, 1);
  try {
    await untilIdlePool(harness.relay, 1);
    const reply = await exchange(harness, Buffer.from("question"));
    assert.equal(reply.toString("utf8"), "reply:question");
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});

void test("an aborted client stream closes the balancer connection, and a reset balancer connection closes the client", options, async () => {
  const harness = await startHarness();
  const upstreams: import("node:net").Socket[] = [];
  const balancer = await startBalancer((socket) => upstreams.push(socket));
  const pool = startPool(harness, balancer.port, 2);
  try {
    await untilIdlePool(harness.relay, 2);
    const first = await openRelayStream({ baseUrl: harness.baseUrl, secret: secretOf(FLEET_NODE), balancer: "claude" });
    if (first.kind !== "open") throw new Error("stream refused");
    while (upstreams.length < 1) await new Promise((resolve) => setImmediate(resolve));
    const upstreamClosed = once(upstreams[0]!, "close");
    first.stream.abort();
    await upstreamClosed;

    await untilIdlePool(harness.relay, 2);
    const second = await openRelayStream({ baseUrl: harness.baseUrl, secret: secretOf(FLEET_NODE), balancer: "claude" });
    if (second.kind !== "open") throw new Error("stream refused");
    while (upstreams.length < 2) await new Promise((resolve) => setImmediate(resolve));
    const clientClosed = closed(second.stream.socket);
    upstreams[1]!.resetAndDestroy();
    assert.equal((await clientClosed).code, 4001);
  } finally {
    pool.stop();
    await harness.close();
    await balancer.close();
  }
});
