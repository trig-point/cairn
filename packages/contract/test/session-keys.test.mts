import assert from "node:assert/strict";
import test from "node:test";

import { MAX_INPUT_LINE_JSON_BYTES, MAX_INPUT_LINE_ROWS, inputLineRows, parseClientMessage, parseServerMessage } from "../src/index.ts";
import { parseSidecarFrame, serializeFrame } from "../src/fleet.ts";

void test("the contract accepts raw session.keys frames and their acknowledgement", () => {
  const request = {
    type: "session.keys",
    requestId: "keys-request",
    nodeId: "node-keys",
    sessionId: "session-keys",
    epoch: 3,
    data: "\x1b[B",
  } as const;
  assert.deepEqual(parseClientMessage(request), request);

  const acknowledgement = {
    type: "keys.accepted",
    requestId: request.requestId,
    nodeId: request.nodeId,
    sessionId: request.sessionId,
  } as const;
  assert.deepEqual(parseServerMessage(acknowledgement), acknowledgement);
});

const clearLineRequest = (rows: readonly string[]) => ({
  type: "session.keys", requestId: "clear", nodeId: "node-keys", sessionId: "session-keys", occurrenceId: "occurrence-keys",
  epoch: 3, data: "\x15", clearLine: { rows },
} as const);
const clearLineAnswer = (inputLine: Readonly<{ rows?: readonly string[]; tooLong?: true }>) => ({
  type: "keys.accepted", requestId: "clear", nodeId: "node-keys", sessionId: "session-keys", inputLine,
} as const);

void test("the input line rows have their own bounded field, and a long line is said rather than cut", () => {
  const rows = ["first row", "second row"];
  assert.deepEqual(parseClientMessage(clearLineRequest(rows)), clearLineRequest(rows));
  assert.deepEqual(parseServerMessage(clearLineAnswer({ rows })), clearLineAnswer({ rows }));
  assert.deepEqual(inputLineRows(rows), { rows });
  for (const long of [Array.from({ length: MAX_INPUT_LINE_ROWS + 1 }, () => "row"), ["x".repeat(MAX_INPUT_LINE_JSON_BYTES)]]) {
    assert.deepEqual(inputLineRows(long), { tooLong: true });
    assert.throws(() => parseClientMessage(clearLineRequest(long)));
    assert.throws(() => parseServerMessage(clearLineAnswer({ rows: long })));
  }
});

const uplinkClear = (rows: readonly string[]) => serializeFrame({
  type: "connector.action.request", requestId: "clear", nodeId: "node-keys", budgetMs: 5_000, fence: 3, daemonGeneration: 2,
  action: "pane.keys", payload: { paneId: "pane-a", keys: ["ctrl+u"], clearLine: { sessionId: "session-keys", rows } },
});

void test("the uplink takes the shown rows and refuses long ones without naming them", () => {
  const frame = parseSidecarFrame(uplinkClear(["first row"]));
  assert.deepEqual(frame.type === "connector.action.request" ? frame.payload : undefined,
    { paneId: "pane-a", keys: ["ctrl+u"], clearLine: { sessionId: "session-keys", rows: ["first row"] } });
  assert.throws(() => parseSidecarFrame(uplinkClear(["SECRET".repeat(MAX_INPUT_LINE_JSON_BYTES / 6 + 1)])),
    (error: Error) => !error.message.includes("SECRET"));
});
