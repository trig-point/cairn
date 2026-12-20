import assert from "node:assert/strict";
import test from "node:test";
import { parseClientMessage } from "../src/index.ts";

const sessionWrites = [
  { type: "session.input", data: "typed" },
  { type: "session.keys", data: "\u0003" },
  { type: "session.prompt", prompt: "hello" },
] as const;

void test("each session write carries an optional occurrence id and parses without one", () => {
  for (const write of sessionWrites) {
    const base = { ...write, requestId: "request", nodeId: "mac", sessionId: "session-shared", epoch: 1 };
    assert.equal((parseClientMessage({ ...base, occurrenceId: "occurrence-a" }) as { occurrenceId?: string }).occurrenceId, "occurrence-a");
    assert.equal("occurrenceId" in parseClientMessage(base), false);
    assert.throws(() => parseClientMessage({ ...base, occurrenceId: "" }), `${write.type} refuses an empty occurrence id`);
  }
});
