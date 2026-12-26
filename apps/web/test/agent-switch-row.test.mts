import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSwitch } from "@cairn/contract";

import { isOpenSwitch, restartCosts, switchLine, switchTooltip } from "../src/features/fleet/switchWords.ts";

const saved = (rest: Partial<AgentSwitch>): AgentSwitch => ({ id: "switch-1", permissionMode: "bypass", state: "waiting", ...rest });

void test("each state of a saved switch has its one line, or none once it is done or cancelled", () => {
  const lines: readonly (readonly [Partial<AgentSwitch>, string | undefined, boolean])[] = [
    [{}, "Switching to bypass", true],
    [{ state: "starting", permissionMode: "default" }, "Switching to default", true],
    [{ state: "stopped", reason: "start-unconfirmed" }, "Did not come back: start not confirmed", true],
    [{ state: "stopped", reason: "start-refused", detail: "Pane busy" }, "Did not come back: terminal busy", true],
    [{ state: "stopped", reason: "start-refused", detail: "Prompt not proved" }, "Did not come back: terminal not ready", true],
    [{ state: "stopped", reason: "no-home-pane" }, "Did not come back: pane gone", true],
    [{ state: "stopped" }, "Did not come back", true],
    [{ state: "closed", reason: "not-stopped" }, "Not switched: the agent did not stop", false],
    [{ state: "closed", reason: "conversation-changed" }, "Conversation changed", false],
    [{ state: "closed", reason: "other-mode" }, "Not switched: running in another mode", false],
    [{ state: "closed", reason: "cancelled" }, undefined, false],
    [{ state: "switched" }, undefined, false],
  ];
  for (const [rest, line, open] of lines) {
    assert.equal(switchLine(saved(rest)), line, JSON.stringify(rest));
    assert.equal(isOpenSwitch(saved(rest)), open, JSON.stringify(rest));
  }
  assert.equal(switchLine(saved({ state: "stopped", reason: "start-unconfirmed" }), true), "Did not come back: pane gone");
});

void test("only a Claude agent's background commands and open question are named before a switch", () => {
  assert.deepEqual(restartCosts({ agentKind: "claude", background: true, assignment: "working" }), ["Background commands will stop"]);
  assert.deepEqual(restartCosts({ agentKind: "claude", assignment: "question" }), ["The open question will be declined"]);
  assert.deepEqual(restartCosts({ agentKind: "claude", assignment: "blocked" }), ["The open question will be declined"]);
  assert.deepEqual(restartCosts({ agentKind: "claude", assignment: "waiting" }), []);
  assert.deepEqual(restartCosts({ agentKind: "gemini", background: true, assignment: "blocked" }), []);
});

void test("a detail of the machine that is not a known one stays off the line and goes to the tooltip", () => {
  const unknown = saved({ state: "stopped", reason: "start-refused", detail: "EACCES at /srv/x" });
  assert.equal(switchLine(unknown), "Did not come back: start refused");
  assert.equal(switchTooltip(unknown), "EACCES at /srv/x");
  assert.equal(switchTooltip(saved({ state: "stopped", reason: "start-refused", detail: "Pane busy" })), undefined);
});
