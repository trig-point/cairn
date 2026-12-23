import assert from "node:assert/strict";
import test from "node:test";
import { parseServerMessage } from "../src/index.ts";

const deliveredFrame = {
  type: "prompt.delivered",
  requestId: "request-1",
  sessionId: "session-1",
  epoch: 3,
} as const;

const pendingFrame = {
  type: "prompt.pending",
  requestId: "request-1",
  sessionId: "session-1",
  epoch: 3,
  waitedMs: 8_000,
} as const;

const startedFrame = {
  type: "prompt.accepted",
  requestId: "request-1",
  sessionId: "session-1",
  epoch: 3,
  startedBy: "working",
} as const;

void test("the delivered, pending and started prompt frames parse, and each field they carry is required", () => {
  for (const frame of [deliveredFrame, pendingFrame, startedFrame]) {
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

void test("a pending prompt frame keeps its composer flag", () => {
  for (const promptInComposer of [true, false]) {
    const frame = { ...pendingFrame, promptInComposer };
    assert.deepEqual(parseServerMessage(frame), frame);
  }
});
