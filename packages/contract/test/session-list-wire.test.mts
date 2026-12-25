import assert from "node:assert/strict";
import test from "node:test";
import {
  parseConnectorFrame,
  parseSidecarFrame,
  serializeFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
} from "../src/fleet.ts";
import { agentSessionsListSchema, agentSessionsListedSchema } from "../src/index.ts";

const listRequest: ConnectorActionRequestFrame = {
  type: "connector.action.request",
  requestId: "sessions-1",
  nodeId: "node-a",
  budgetMs: 5_000,
  fence: 3,
  daemonGeneration: 2,
  action: "agent.sessions.list",
  payload: { kind: "codex", workingDirectory: "/srv/work/project" },
};

const listResult = {
  entries: [{ sessionId: "thread-1", title: "Review the gate", lastActiveAt: "2026-10-06T05:35:37.000Z" }],
  olderCount: 34,
  complete: true,
  unreadable: 0,
};

const listReply: ConnectorActionReplyFrame = {
  type: "connector.action.reply",
  requestId: "sessions-1",
  action: "agent.sessions.list",
  outcome: "ok",
  result: listResult,
};

void test("an agent.sessions.list request and reply round-trip through the parsers", () => {
  assert.deepEqual(parseSidecarFrame(serializeFrame(listRequest)), listRequest);
  assert.deepEqual(parseConnectorFrame(serializeFrame(listReply)), listReply);
});

void test("a question by session ID and its answer cross the uplink", () => {
  const request = { ...listRequest, payload: { kind: "claude", workingDirectory: "/p", sessionId: "2186538d-088b-422f-986e-e12c20b01aaf" } };
  assert.deepEqual(parseSidecarFrame(JSON.stringify(request)), request);
  const reply = { ...listReply, result: { entries: [], olderCount: 0, complete: false, unreadable: 0, conversation: "saved-twice" } };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(reply)), reply);
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...reply, result: { ...reply.result, conversation: "gone" } })));
  assert.throws(() => parseSidecarFrame(JSON.stringify({ ...request, payload: { ...request.payload, kind: "codex" } })), /only for claude/u);
});

void test("the browser pair carries the same list fields and refuses an unknown kind", () => {
  const request = { type: "agent.sessions.list", requestId: "r1", nodeId: "node-a", kind: "claude", workingDirectory: "/p" };
  assert.deepEqual(agentSessionsListSchema.parse(request), request);
  assert.throws(() => agentSessionsListSchema.parse({ ...request, kind: "shell" }));
  const listed = {
    type: "agent.sessions.listed", requestId: "r1", nodeId: "node-a", kind: "claude", workingDirectory: "/p", ...listResult,
  };
  assert.deepEqual(agentSessionsListedSchema.parse(listed), listed);
  assert.throws(() => agentSessionsListedSchema.parse({ ...listed, olderCount: -1 }));
});

void test("Claude profile status crosses both wires and omission stays unknown", () => {
  const result = { ...listResult, entries: [
    { ...listResult.entries[0]!, profileStatus: "pinned" },
    { ...listResult.entries[0]!, profileStatus: "unpinned" },
    { ...listResult.entries[0]!, profileStatus: "unavailable" },
    listResult.entries[0]!,
  ] };
  const reply = { ...listReply, result };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(reply)), reply);
  const browser = { type: "agent.sessions.listed", requestId: "r1", nodeId: "node-a", kind: "claude", workingDirectory: "/p", ...result };
  assert.deepEqual(agentSessionsListedSchema.parse(browser), browser);
  const invalid = { ...result, entries: [{ ...result.entries[0], profileStatus: "unknown" }] };
  assert.throws(() => parseConnectorFrame(JSON.stringify({ ...reply, result: invalid })));
  assert.throws(() => agentSessionsListedSchema.parse({ ...browser, ...invalid }));
});
