import assert from "node:assert/strict";
import test from "node:test";
import { ZodError } from "zod";
import { isValidAgentName, parseClientMessage, parseServerMessage } from "../src/index.ts";
import { UplinkWireError, parseConnectorFrame, parseSidecarFrame, serializeFrame } from "../src/fleet.ts";

void test("the browser rename request and its result round-trip through the wire schemas", () => {
  const request = {
    type: "agent.rename",
    requestId: "rename-1",
    nodeId: "office-mac",
    agentId: "term_1",
    occurrenceId: "occurrence-1",
    epoch: 3,
    name: "web-lane",
  } as const;
  assert.deepEqual(parseClientMessage(request), request);
  for (const outcome of ["renamed", "invalid-name", "name-taken", "agent-starting", "unsupported"] as const) {
    const result = {
      type: "agent.rename.result",
      requestId: "rename-1",
      nodeId: "office-mac",
      agentId: "term_1",
      occurrenceId: "occurrence-1",
      outcome,
      name: "web-lane",
      feedDueMs: 30_000,
    } as const;
    assert.deepEqual(parseServerMessage(result), result);
  }
  const renamed = {
    type: "agent.rename.result",
    requestId: "rename-1",
    nodeId: "office-mac",
    agentId: "term_1",
    occurrenceId: "occurrence-1",
    outcome: "renamed",
    name: "web-lane",
    feedDueMs: 30_000,
  } as const;
  assert.deepEqual(parseServerMessage(renamed), renamed);
  assert.throws(() => parseServerMessage({ ...renamed, feedDueMs: undefined }), ZodError);
  assert.throws(() => parseServerMessage({ ...renamed, feedDueMs: 0 }), ZodError);
  assert.throws(() => parseClientMessage({ ...request, epoch: 0 }), ZodError);
});

void test("the uplink rename request and reply round-trip", () => {
  const request = {
    type: "connector.action.request",
    requestId: "rename-1",
    nodeId: "office-mac",
    budgetMs: 5_000,
    fence: 2,
    daemonGeneration: 7,
    action: "agent.rename",
    payload: { paneId: "w1:p1", name: "web-lane", occupant: { terminalId: "term_1", sessionId: null } },
  } as const;
  assert.deepEqual(parseSidecarFrame(serializeFrame(request)), request);
  const reply = {
    type: "connector.action.reply",
    requestId: "rename-1",
    action: "agent.rename",
    outcome: "ok",
    result: { name: "web-lane" },
  } as const;
  assert.deepEqual(parseConnectorFrame(serializeFrame(reply)), reply);
  assert.throws(
    () => parseSidecarFrame(serializeFrame({ ...request, payload: { paneId: "w1:p1" } } as never)),
    UplinkWireError,
  );
  const withoutOccupant = { ...request, payload: { paneId: "w1:p1", name: "web-lane" } } as const;
  assert.deepEqual(
    parseSidecarFrame(serializeFrame(withoutOccupant as never)),
    withoutOccupant,
    "a rename without an occupant parses, so the connector can refuse it with a reply",
  );
  assert.throws(
    () => parseSidecarFrame(serializeFrame({ ...request, payload: { ...request.payload, occupant: { sessionId: null } } } as never)),
    UplinkWireError,
    "an occupant without a terminal id is malformed",
  );
});

void test("the agent name rule matches herdr's", () => {
  for (const name of ["a", "web-lane", "cai2352_scratch", `a${"b".repeat(31)}`]) {
    assert.equal(isValidAgentName(name), true, name);
  }
  for (const name of ["", "Web", "9lives", "-lead", "has space", "naïve", `a${"b".repeat(32)}`]) {
    assert.equal(isValidAgentName(name), false, name);
  }
});

void test("parent assignment validates qualified set and explicit reset and rejects incomplete selections", () => {
  const request = { type: "agent.parent.set", requestId: "set-1", nodeId: "child-node", agentId: "term-1", occurrenceId: "run-1", epoch: 1, parentAgentId: "term-2", parentNodeId: "parent-node" } as const;
  assert.deepEqual(parseClientMessage(request), request);
  assert.deepEqual(parseClientMessage({ ...request, parentAgentId: null, parentNodeId: null }), { ...request, parentAgentId: null, parentNodeId: null });
  for (const invalid of [{ parentAgentId: null }, { parentNodeId: null }, { parentNodeId: undefined }, { parentAgentId: "" }, { epoch: 0 }]) {
    assert.throws(() => parseClientMessage({ ...request, ...invalid }));
  }
  const reply = { type: "agent.parent.set.result", requestId: "set-1", nodeId: "child-node", agentId: "term-1", occurrenceId: "run-1", outcome: "updated", feedDueMs: 30000 };
  assert.deepEqual(parseServerMessage(reply), reply);
});
