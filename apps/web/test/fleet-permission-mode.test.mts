import assert from "node:assert/strict";
import test from "node:test";
import type { AgentStateMessage } from "@cairn/contract";
import { mapAgentStateMessage } from "../src/shared/fleet/liveMapper.ts";
import { CLAUDE_MODE_LABELS, livePermissionLabel } from "../src/shared/fleet/permissionMode.ts";

const message: AgentStateMessage = {
  type: "agent.state", nodeId: "mac", agentId: "terminal", name: "lane", sessionId: "session", paneId: "pane",
  parentAgentId: null, questionId: null, occurrenceId: "occurrence", state: "waiting", agentKind: "claude", permissionMode: "bypass",
};

void test("the Claude labels contain every live mode and nothing else", () => {
  assert.deepEqual(CLAUDE_MODE_LABELS, { bypass: "Bypass", default: null, plan: "Plan", "accept-edits": "Accept edits", auto: "Auto", "dont-ask": "Don't ask" });
});

void test("a bypass launch loses its badge when live mode becomes default or unreadable", () => {
  assert.equal(livePermissionLabel(mapAgentStateMessage({...message,livePermissionMode:"bypass"}, "live")), "Bypass");
  assert.equal(livePermissionLabel(mapAgentStateMessage({...message,livePermissionMode:"default"}, "live")), null);
  assert.equal(livePermissionLabel(mapAgentStateMessage(message, "live")), null);
});
