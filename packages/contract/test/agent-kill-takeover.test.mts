import assert from "node:assert/strict";
import test from "node:test";

import {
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

void test("a director stop carries the caller pane and the optional running-lane override", () => {
  const request = { ...kill, callerPaneId: "director-pane", withLanesLeft: true };
  assert.deepEqual(parseClientMessage(request), request);
  assert.throws(() => parseClientMessage({ ...request, callerPaneId: "" }));
  assert.throws(() => parseClientMessage({ ...request, withLanesLeft: "true" }));
});
