import assert from "node:assert/strict";
import test from "node:test";
import { BoundedFrameQueue, ReobserveBudget } from "../src/index.ts";
import { recordingSink } from "./support/fake-observation.mts";

function frameOf(sequence: number, byteLength: number) {
  return {
    observationEpoch: 1,
    sequence,
    full: false,
    geometry: { width: 120, height: 40 },
    bytes: Buffer.alloc(byteLength),
  };
}

void test("a session that crosses the frame bound overflows instead of queueing on", () => {
  const sink = recordingSink();
  const queue = new BoundedFrameQueue({ maxPendingFrames: 3, maxPendingBytes: 4096, sink });
  sink.buffered = 1;
  for (let index = 1; index <= 3; index += 1) {
    queue.offer(frameOf(index, 8));
  }
  const crossing = queue.offer(frameOf(4, 8));
  assert.equal(crossing.kind, "overflow");
  assert.equal(crossing.kind === "overflow" ? crossing.bound : undefined, "frames");
  assert.equal(sink.frames.length, 3, "the crossing frame is never written");
});

void test("a session under the byte bound keeps delivering and over it overflows", () => {
  const sink = recordingSink();
  const maxPendingBytes = 1000;
  // Headroom is read from the transport payload, so the fixture cannot drift from what is charged.
  const payloadBytes = Buffer.byteLength(sink.serialize(frameOf(1, 100)), "utf8");
  const queue = new BoundedFrameQueue({ maxPendingFrames: 100, maxPendingBytes, sink });
  sink.buffered = maxPendingBytes - payloadBytes;
  assert.equal(queue.offer(frameOf(1, 100)).kind, "delivered");
  sink.buffered = maxPendingBytes - payloadBytes + 1;
  const crossing = queue.offer(frameOf(2, 100));
  assert.equal(crossing.kind, "overflow");
  assert.equal(crossing.kind === "overflow" ? crossing.bound : undefined, "bytes");
});

void test("a drained transport clears the pending depth so a quiet session never overflows", () => {
  const sink = recordingSink();
  const queue = new BoundedFrameQueue({ maxPendingFrames: 2, maxPendingBytes: 4096, sink });
  for (let index = 1; index <= 50; index += 1) {
    assert.equal(queue.offer(frameOf(index, 8)).kind, "delivered", `frame ${index}`);
  }
  assert.equal(queue.pendingFrames, 0);
});

void test("the re-observe budget grants inside the window and refuses past it", () => {
  let now = 1_000;
  const budget = new ReobserveBudget({ maxReobserves: 2, windowMs: 500, clock: () => now });
  assert.equal(budget.request().kind, "granted");
  assert.equal(budget.request().kind, "granted");
  assert.equal(budget.request().kind, "exhausted");
  now += 501;
  assert.equal(budget.request().kind, "granted", "the window has rolled past both grants");
});
