import assert from "node:assert/strict";
import test from "node:test";
import {
  parseSidecarFrame,
  serializeFrame,
  type ConnectorActionRequestFrame,
} from "../src/fleet.ts";

function promptRequest(payload: Readonly<Record<string, unknown>>): string {
  return serializeFrame({
    type: "connector.action.request",
    requestId: "prompt-1",
    nodeId: "node-a",
    budgetMs: 5_000,
    fence: 3,
    daemonGeneration: 2,
    action: "agent.prompt",
    payload,
  } as ConnectorActionRequestFrame);
}

function parsedPayload(payload: Readonly<Record<string, unknown>>): unknown {
  const frame = parseSidecarFrame(promptRequest(payload));
  return frame.type === "connector.action.request" ? frame.payload : undefined;
}

void test("composerGuard true survives the parse; absent stays absent", () => {
  const first = { paneId: "w1:p1", text: "REPORT", composerGuard: true, firstClaudeBrief: { sessionId: "session", terminalId: "terminal" } };
  assert.deepEqual(parsedPayload(first), first);
  assert.throws(() => parsedPayload({ ...first, firstClaudeBrief: { sessionId: "session" } }));
  assert.deepEqual(parsedPayload({ paneId: "w1:p1", text: "REPORT", composerGuard: true }), { paneId: "w1:p1", text: "REPORT", composerGuard: true });
  assert.deepEqual(parsedPayload({ paneId: "w1:p1", text: "REPORT" }), { paneId: "w1:p1", text: "REPORT" });
});

void test("a composerGuard that is present but not true is refused at parse", () => {
  for (const value of [false, "true", 1, null]) {
    assert.throws(() => parsedPayload({ paneId: "w1:p1", text: "REPORT", composerGuard: value }), String(value));
  }
});
