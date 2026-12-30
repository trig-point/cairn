import assert from "node:assert/strict";
import test from "node:test";
import {
  CONNECTOR_PROTOCOL_VERSION,
  parseConnectorFrame,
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

void test("a required idle empty composer names its Claude session and the reply keeps the transcript mark", () => {
  const prompt = { paneId: "w1:p1", text: "/mcp reconnect cairn-corpus", requireIdleEmpty: { claudeSessionId: "session" } };
  assert.deepEqual(parsedPayload(prompt), prompt);
  for (const value of [true, {}, { claudeSessionId: "" }]) assert.throws(() => parsedPayload({ ...prompt, requireIdleEmpty: value }), JSON.stringify(value));
  const reply = parseConnectorFrame(JSON.stringify({ type: "connector.action.reply", requestId: "typed", action: "agent.prompt",
    outcome: "ok", result: { accepted: true, transcriptMark: 7 } }));
  assert.deepEqual(reply.type === "connector.action.reply" && reply.outcome === "ok" ? reply.result : reply, { accepted: true, transcriptMark: 7 });
});

void test("a required failed turn names its session and turn through the parse", () => {
  const prompt = { paneId: "w1:p1", text: "continue", requireFailedTurn: { sessionId: "session", turnId: "turn" } };
  assert.deepEqual(parsedPayload(prompt), prompt);
  for (const value of [true, { sessionId: "session" }, { turnId: "turn" }]) {
    assert.throws(() => parsedPayload({ ...prompt, requireFailedTurn: value }), JSON.stringify(value));
  }
});

void test("the strict input-line guard survives the wire and requires true", () => {
  const prompt = { paneId: "w1:p1", text: "notice", requireEmptyInputLine: true };
  assert.deepEqual(parsedPayload(prompt), prompt);
  assert.throws(() => parsedPayload({ ...prompt, requireEmptyInputLine: false }));
  const hello = { type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, daemonProtocolVersion: 20, forkCommit: "8504e5cf" };
  for (const flags of [{}, { strictInputLine: true }]) {
    const frame = parseConnectorFrame(JSON.stringify({ ...hello, ...flags }));
    assert.equal(frame.type === "connector.hello" && frame.strictInputLine, flags.strictInputLine);
  }
});
