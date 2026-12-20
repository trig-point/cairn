import assert from "node:assert/strict";
import test from "node:test";

import {
  agentStateSchema,
} from "../src/index.ts";
import { parseRawFeedEvent } from "../src/fleet/feed-frames.ts";

function listWith(fields: Record<string, unknown>): unknown {
  return {
    event: "agent.list",
    agents: [{ terminal_id: "term-1", agent_status: "done", agent: "claude", pane_id: "w1:p1", workspace_id: "w1", ...fields }],
  };
}

void test("a raw snapshot carries a Claude session status reading, and absent stays absent", () => {
  for (const reading of ["busy", "shell", "idle", "waiting", "unread"]) {
    const event = parseRawFeedEvent(listWith({ claude_session_status: reading }));
    assert.equal(event.event === "agent.list" ? event.agents[0]?.claude_session_status : "not a list", reading);
  }
  const without = parseRawFeedEvent(listWith({}));
  assert.equal(without.event === "agent.list" ? "claude_session_status" in (without.agents[0] ?? {}) : true, false);
  for (const malformed of ["dreaming", "", 1, null, true]) {
    assert.throws(() => parseRawFeedEvent(listWith({ claude_session_status: malformed })), /claude_session_status/u);
  }
});

const STATE = {
  type: "agent.state", agentId: "term-1", name: "lane-1", sessionId: "session-1", paneId: "w1:p1",
  parentAgentId: null, questionId: null, occurrenceId: "occurrence-1",
} as const;

void test("agent.state carries background on running and the background-unread reason", () => {
  assert.equal(agentStateSchema.parse({ ...STATE, state: "running", background: true }).background, true);
  assert.equal(agentStateSchema.parse({ ...STATE, state: "running" }).background, undefined);
  assert.equal(agentStateSchema.safeParse({ ...STATE, state: "running", background: "yes" }).success, false);
  assert.equal(
    agentStateSchema.parse({ ...STATE, state: "unknown", unknownReason: "background-unread" }).unknownReason,
    "background-unread",
  );
});
