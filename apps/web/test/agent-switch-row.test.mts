import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSwitch } from "@cairn/contract";

import { isOpenSwitch, restartCosts, runsOnRow, showsSwitch, switchReading, switchTooltip } from "../src/features/fleet/switchWords.ts";

const saved = (rest: Partial<AgentSwitch>): AgentSwitch => ({ id: "switch-1", permissionMode: "bypass", state: "waiting", ...rest });

void test("each state of a saved switch has its one line, or none once it is done or cancelled", () => {
  const lines: readonly (readonly [Partial<AgentSwitch>, string | undefined, boolean])[] = [
    [{}, "Switching to bypass", true],
    [{ state: "starting", permissionMode: "default" }, "Switching to default", true],
    [{ state: "stopped", reason: "start-unconfirmed" }, "Start not confirmed", true],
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
    assert.equal(switchReading(saved(rest))?.line, line, JSON.stringify(rest));
    assert.equal(isOpenSwitch(saved(rest)), open, JSON.stringify(rest));
  }
  assert.equal(switchReading(saved({ state: "stopped", reason: "start-unconfirmed" }), { paneGone: true })?.line, "Did not come back: pane gone");
});

void test("only a Claude agent's open question is named before a switch", () => {
  assert.deepEqual(restartCosts({ agentKind: "claude", assignment: "working" }), ["Background commands will stop."]);
  assert.deepEqual(restartCosts({ agentKind: "claude", assignment: "question" }), ["The open question will be declined"]);
  assert.deepEqual(restartCosts({ agentKind: "claude", assignment: "blocked" }), ["The open question will be declined"]);
  assert.deepEqual(restartCosts({ agentKind: "claude", assignment: "waiting" }), []);
  assert.deepEqual(restartCosts({ agentKind: "gemini", assignment: "blocked" }), []);
});

void test("a detail of the machine that is not a known one stays off the line and goes to the tooltip", () => {
  const unknown = saved({ state: "stopped", reason: "start-refused", detail: "EACCES at /srv/x" });
  assert.equal(switchReading(unknown)?.line, "Did not come back: start refused");
  assert.equal(switchTooltip(unknown), "EACCES at /srv/x");
  assert.equal(switchTooltip(saved({ state: "stopped", reason: "start-refused", detail: "Pane busy" })), undefined);
});

void test("a running agent never reads as not come back, and is offered no Start", () => {
  const rows: readonly (readonly [Partial<AgentSwitch>, boolean, string])[] = [
    [{ state: "stopped", reason: "mode-unread" }, false, "Running, mode unread"],
    [{ state: "stopped", reason: "start-unconfirmed" }, true, "Running, not switched"],
    [{ state: "stopped", reason: "start-refused", detail: "Pane busy" }, true, "Running, not switched"],
  ];
  for (const [rest, running, line] of rows) {
    assert.deepEqual(switchReading(saved(rest), { running }), { line, start: false }, JSON.stringify(rest));
  }
  const agentSwitch = saved({ state: "stopped", reason: "start-unconfirmed" });
  assert.deepEqual(["s1", null].map((sessionId) => showsSwitch({ sessionId, agentSwitch })), [true, false]);
});

void test("the row of an agent away for its stopped switch offers Start", () => {
  assert.equal(switchReading(saved({ state: "stopped" }), { running: runsOnRow({ away: true }) })?.start, true);
});
