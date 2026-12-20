import assert from "node:assert/strict";
import test from "node:test";
import {
  advanceActionStage,
  parseServerMessage,
  type ActionStage,
} from "../src/index.ts";

// Written out by hand rather than read from ACTION_STAGES, so a reordered or missing stage goes red.
const stageOrder: readonly ActionStage[] = ["sent", "delivered", "started"];

void test("advancing a stage keeps the later of the two, so no report moves an action back", () => {
  for (const [currentIndex, current] of stageOrder.entries()) {
    for (const [observedIndex, observed] of stageOrder.entries()) {
      const expected = stageOrder[Math.max(currentIndex, observedIndex)];
      assert.equal(advanceActionStage(current, observed), expected, `${current} then ${observed}`);
    }
  }
});

const deliveredFrame = {
  type: "agent.spawn.delivered",
  requestId: "request-1",
  nodeId: "node-1",
  name: "lane-1",
  paneId: "w1:p1",
} as const;

const pendingFrame = {
  type: "agent.spawn.pending",
  requestId: "request-1",
  nodeId: "node-1",
  name: "lane-1",
  paneId: "w1:p1",
  waitedMs: 180_000,
} as const;

void test("a delivered frame and a pending frame parse, and each field they carry is required", () => {
  for (const frame of [deliveredFrame, pendingFrame]) {
    assert.deepEqual(parseServerMessage(frame), frame);
    for (const fieldName of Object.keys(frame)) {
      if (fieldName === "type") {
        continue;
      }
      const withoutField = Object.fromEntries(
        Object.entries(frame).filter(([key]) => key !== fieldName),
      );
      assert.throws(
        () => parseServerMessage(withoutField),
        Error,
        `${frame.type} without ${fieldName}`,
      );
    }
  }
});
