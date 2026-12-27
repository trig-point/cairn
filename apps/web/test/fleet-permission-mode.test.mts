import assert from "node:assert/strict";
import test from "node:test";
import type { AgentStateMessage } from "@cairn/contract";
import { mapAgentStateMessage } from "../src/shared/fleet/liveMapper.ts";
import { CLAUDE_MODE_LABELS, permissionLabel } from "../src/shared/fleet/permissionMode.ts";

const message: AgentStateMessage = {
  type: "agent.state", nodeId: "mac", agentId: "terminal", name: "lane", sessionId: "session", paneId: "pane",
  parentAgentId: null, questionId: null, occurrenceId: "occurrence", state: "waiting", agentKind: "claude", permissionMode: "bypass",
};

void test("the Claude labels contain every live mode and nothing else", () => {
  assert.deepEqual(CLAUDE_MODE_LABELS, { bypass: "Bypass", default: null, plan: "Plan", "accept-edits": "Accept edits", auto: "Auto", "dont-ask": "Don't ask" });
});

void test("a live mode wins over a bypass launch", () => {
  assert.equal(permissionLabel(mapAgentStateMessage({...message,livePermissionMode:"bypass"}, "live")), "Bypass");
  assert.equal(permissionLabel(mapAgentStateMessage({...message,livePermissionMode:"default"}, "live")), null);
});

void test("a bypass launch keeps its mark until a live mode arrives", () => {
  for (const agentKind of ["claude", "codex", "gemini"] as const) {
    assert.equal(permissionLabel(mapAgentStateMessage({ ...message, agentKind }, "live")), "Bypass", agentKind);
  }
});

void test("a row with no launch mode and no live mode has no mark", () => {
  const unmarked = { ...message };
  delete unmarked.permissionMode;
  for (const agentKind of ["claude", "codex", "gemini"] as const) {
    assert.equal(permissionLabel(mapAgentStateMessage({ ...unmarked, agentKind }, "live")), null, agentKind);
  }
});
