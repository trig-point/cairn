import assert from "node:assert/strict";
import test from "node:test";

import { claudeQueue } from "../src/transcript/claude/waiting.ts";

const queued = (operation: string, content?: string): string =>
  JSON.stringify({ type: "queue-operation", operation, timestamp: "2026-12-27T09:55:00.000Z", sessionId: "session", ...(content === undefined ? {} : { content }) });
const own = (id: string): string => `[cairn-sender: operator id=${id}]\nWait for me`;
const FIRST = "a".repeat(32);
const SECOND = "b".repeat(32);

void test("only an operator's own send counts as theirs among what waits", () => {
  const foreign = [
    "[cairn-sender: lane name=other machine=other id=544c4d9ae01eac9f]\nfrom another agent",
    "typed in the terminal",
    `${own(FIRST)}\n${own(SECOND)}`,
  ];
  const record = [queued("enqueue", own(FIRST)), ...foreign.map((content) => queued("enqueue", content)), '{"type":"queue-operation", cut'].join("\n");
  assert.deepEqual(claudeQueue(record).waiting.map((entry) => entry.sendId), [FIRST, undefined, undefined, undefined, undefined]);
});

void test("what Claude took out of its queue no longer waits", () => {
  const record = [
    queued("enqueue", "<task-notification>\n<task-id>b87</task-id>"), queued("enqueue", "typed first"), queued("enqueue", own(FIRST)), queued("enqueue", own(SECOND)),
    queued("dequeue"), queued("enqueue", "<task-notification>\n<task-id>b88</task-id>"), queued("remove", own(SECOND)), queued("dequeue"),
  ];
  assert.deepEqual(claudeQueue(record.join("\n")).waiting.map((entry) => entry.sendId), [FIRST]);
  const taken = claudeQueue([...record, queued("popAll", own(FIRST))].join("\n"));
  assert.deepEqual(taken, { waiting: [], popped: [{ sendId: FIRST, at: Date.parse("2026-12-27T09:55:00.000Z") }], taken: [SECOND] });
});

void test("a send Claude recorded as a paste with a picture is still the operator's", () => {
  const pasted = (before: string) => `${before}<pasted_content id="1d26">\n${own(FIRST)}\n\nAttached image:\n</pasted_content id="1d26">`;
  const record = [queued("enqueue", pasted("[Image #1] \n\n")), queued("enqueue", pasted("typed ahead of it\n"))].join("\n");
  assert.deepEqual(claudeQueue(record).waiting.map((entry) => entry.sendId), [FIRST, undefined]);
});

void test("what an earlier Claude process queued is not waiting, so a dequeue takes this process's entry", () => {
  const at = (timestamp: string, operation: string, content?: string): string =>
    queued(operation, content).replace("2026-12-27T09:55:00.000Z", timestamp);
  const record = [
    at("2026-12-27T08:00:00.000Z", "enqueue", "left over from before the restart"),
    at("2026-12-27T09:55:00.000Z", "enqueue", own(FIRST)), at("2026-12-27T09:55:00.000Z", "enqueue", own(SECOND)),
    at("2026-12-27T09:56:00.000Z", "dequeue"),
  ].join("\n");
  assert.deepEqual(claudeQueue(record, Date.parse("2026-12-27T09:00:00.000Z")).waiting.map((entry) => entry.sendId), [SECOND]);
});
