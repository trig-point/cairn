import assert from "node:assert/strict";
import test from "node:test";
import type { AgentSwitch } from "@cairn/contract";

import { isOpenSwitch, restartCosts, runsOnRow, showsCodexSpeed, showsSwitch, switchReading, switchTooltip } from "../src/features/fleet/switchWords.ts";

const saved = (rest: Partial<AgentSwitch>): AgentSwitch => ({ id: "switch-1", permissionMode: "bypass", state: "waiting", ...rest });

void test("each state of a saved switch has its one line, or none once it is done or cancelled", () => {
  const lines: readonly (readonly [Partial<AgentSwitch>, string | undefined, boolean])[] = [
    [{}, "Switching to bypass", true],
    [{ state: "starting", permissionMode: "default" }, "Switching to default", true],
    [{ state: "stopped", reason: "start-unconfirmed" }, "Start not confirmed", true],
    [{ state: "stopped", reason: "start-refused", detail: "Pane busy" }, "Did not come back: terminal busy", true],
    [{ state: "stopped", reason: "start-refused", detail: "Prompt not proved" }, "Did not come back: terminal not ready, start it in a new pane", true],
    [{ state: "stopped", reason: "no-home-pane" }, "Did not come back: pane gone", true],
    [{ state: "stopped" }, "Did not come back", true],
    [{ state: "closed", reason: "not-stopped" }, "Not switched: the agent did not stop", false],
    [{ state: "closed", reason: "conversation-changed" }, "Conversation changed", false],
    [{ state: "closed", reason: "other-mode" }, "Not switched: running in another mode", false],
    [{ state: "closed", reason: "start-refused", detail: "Codex started at another speed", codexSpeed: "priority" },
      "Not restarted: Codex started at another speed", false],
    [{ state: "closed", reason: "cancelled" }, undefined, false],
    [{ state: "switched" }, undefined, false],
  ];
  for (const [rest, line, open] of lines) {
    assert.equal(switchReading(saved(rest))?.line, line, JSON.stringify(rest));
    assert.equal(isOpenSwitch(saved(rest)), open, JSON.stringify(rest));
  }
  assert.equal(switchReading(saved({ state: "stopped", reason: "start-unconfirmed" }), { paneGone: true })?.line, "Did not come back: pane gone");
});

// Test contract corrected because: every Claude can have background work, also one whose turn has ended.
void test("every Claude switch says that background work stops, and an open question is named too", () => {
  const work = "Background commands and scheduled tasks will stop.";
  for (const [assignment, costs] of [["working", [work]], ["waiting", [work]], ["question", [work, "The open question will be declined"]],
    ["blocked", [work, "The open question will be declined"]]] as const) {
    assert.deepEqual(restartCosts({ agentKind: "claude", assignment }), costs, assignment);
  }
  assert.deepEqual(restartCosts({ agentKind: "gemini", assignment: "blocked" }), ["Background commands and scheduled tasks will stop."]);
  assert.deepEqual(restartCosts({ agentKind: "codex", assignment: "blocked" }), [work]);
});

void test("a waiting switch says where Claude is asking about its background work", () => {
  assert.equal(switchReading(saved({ state: "waiting", detail: "Claude asks about background work" }))?.line, "Claude is asking in the terminal");
});

void test("the Codex speed control stays visible during its saved switch without a live tier", () => {
  const agent = { agentKind: "codex" } as const;
  assert.equal(showsCodexSpeed(agent), false);
  assert.equal(showsCodexSpeed({ ...agent, agentSwitch: saved({ state: "starting", codexSpeed: "priority" }) }), true);
  assert.equal(showsCodexSpeed({ ...agent, agentSwitch: saved({ state: "closed", codexSpeed: "priority" }) }), false);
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

void test("a switch that waits for another Gemini agent says so", () => {
  for (const state of ["waiting", "starting"] as const) {
    assert.equal(switchReading(saved({ state, detail: "Another Gemini agent runs here" }))?.line, "Another Gemini agent runs here");
  }
});

void test("a restart for the role reads as a restart, not as a switch of permissions", () => {
  assert.equal(switchReading(saved({ state: "waiting", forRole: true }))?.line, "Restarting");
  assert.equal(switchReading(saved({ state: "closed", reason: "not-stopped", forRole: true }))?.line, "Not restarted: the agent did not stop");
  assert.equal(switchReading(saved({ state: "stopped", forRole: true }), { running: true })?.line, "Running, not restarted");
});

void test("a model switch names its model instead of a permission mode", () => {
  const launch = { to: { model: "gemini-4-neon", effort: "high" as const }, from: { model: "gemini-3.8-flash", effort: null } };
  assert.equal(switchReading(saved({ state: "waiting", launch }))?.line, "Switching to gemini-4-neon");
  assert.equal(switchReading(saved({ state: "starting", launch: { ...launch, next: "from" } }))?.line, "Switching to gemini-3.8-flash");
  assert.equal(switchReading(saved({ state: "closed", reason: "other-model", launch }))?.line, "Not switched: running another model");
  assert.deepEqual(switchReading(saved({ state: "stopped", launch }), { running: false }), { line: "Did not come back", start: true });
});
