import assert from "node:assert/strict";
import test from "node:test";

import {
  directorAgentStopToolInputSchema,
  occurrenceIdFromLeaseKey,
  occurrenceLeaseKey,
  parseClientMessage,
} from "../src/index.ts";

const kill = {
  type: "agent.kill",
  requestId: "stop-1",
  nodeId: "office-mac",
  sessionId: "session-1",
  agentId: "term_1",
  occurrenceId: "occurrence-1",
  paneId: "pane-1",
  epoch: 2,
} as const;

void test("a stop parses with the flag, with it false, and without it", () => {
  assert.deepEqual(parseClientMessage({ ...kill, takeover: true }), { ...kill, takeover: true });
  assert.deepEqual(parseClientMessage({ ...kill, takeover: false }), { ...kill, takeover: false });
  assert.deepEqual(parseClientMessage(kill), kill);
});

void test("a crew stop marker carries only the literal crew scope", () => {
  const request = { ...kill, callerPaneId: "director-pane", callerScope: "crew" };
  assert.deepEqual(parseClientMessage(request), request);
  for (const callerScope of [true, "", "orchestrator", null]) assert.throws(() => parseClientMessage({ ...kill, callerScope }));
});

void test("director_agent_stop accepts valid names and machine IDs for a CLI fallback", () => {
  const valid = { agent: "crew-a", machine: "Mac-1.example", withLanesLeft: true };
  assert.deepEqual(directorAgentStopToolInputSchema.parse(valid), valid);
  assert.deepEqual(directorAgentStopToolInputSchema.parse({ agent: "crew-a" }), { agent: "crew-a" });
  for (const fields of [{ agent: "" }, { agent: "--help" }, { agent: "agent\n" }, { machine: "" }, { machine: " " },
    { machine: "--help" }, { machine: "mac;other" }, { machine: "mac\n" }, { withLanesLeft: "true" }]) {
    assert.equal(directorAgentStopToolInputSchema.safeParse({ ...valid, ...fields }).success, false, JSON.stringify(fields));
  }
});

void test("sessionless agents use the occurrence lease key on their own machine", () => {
  const key = occurrenceLeaseKey("office-mac", "launch-a");
  assert.deepEqual(key, { nodeId: "office-mac", sessionId: "occurrence/launch-a" });
  assert.equal(occurrenceIdFromLeaseKey(key), "launch-a");
  assert.equal(occurrenceIdFromLeaseKey({ ...key, sessionId: "session-a" }), undefined);
});

void test("the director stop input refuses a misspelled machine field", () => {
  assert.equal(directorAgentStopToolInputSchema.safeParse({ agent: "crew-a", node: "office-mac" }).success, false);
});

void test("a director stop carries the caller pane and the optional running-lane override", () => {
  const request = { ...kill, callerPaneId: "director-pane", withLanesLeft: true };
  assert.deepEqual(parseClientMessage(request), request);
  assert.throws(() => parseClientMessage({ ...request, callerPaneId: "" }));
  assert.throws(() => parseClientMessage({ ...request, withLanesLeft: "true" }));
});
