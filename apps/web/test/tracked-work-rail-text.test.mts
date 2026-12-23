import assert from "node:assert/strict";
import test from "node:test";

import { failedReadText, noteText, notReportingText, ORCHESTRATOR_STATE_TEXT, orchestratorText, SAVE_TEXT } from "../src/features/tracked-work/railText.ts";

void test("CAI-5415: every read and note code has its own line, written out", () => {
  const issue = { connectionId: "linear", externalId: "issue-uuid-1" };
  const name = () => "CAI-1";
  assert.deepEqual((["project", "membership", "keel"] as const).map((read) => failedReadText({ read, subject: read === "keel" ? "tracked-work-items" : null, failure: "timeout" })),
    ["Project not read: timeout", "Issue list not read: timeout", "Keel tracked-work-items not read: timeout"]);
  assert.deepEqual([
    noteText({ code: "review-state-not-set", subject: issue }, name),
    noteText({ code: "keel-check-unavailable", read: "membership", reason: "stale", failure: null }, name),
    noteText({ code: "keel-check-unavailable", read: "keel", reason: "failed", failure: "keel-rejected:duplicate" }, name),
    noteText({ code: "task-without-ticket", task: "1.3" }, name),
    noteText({ code: "keel-ticket-not-member", task: "1.4", ticket: "CAI-9" }, name),
    noteText({ code: "task-state-disagrees", task: "1.2", subject: issue, checked: true }, name),
    noteText({ code: "task-state-disagrees", task: "1.2", subject: issue, checked: false }, name),
    noteText({ code: "dependency-disagrees", task: "1.2", subject: issue, blocker: "CAI-2", edgeIn: "linear" }, name),
  ], [
    "Review state not set for CAI-1", "Keel check skipped: issue list out of date", "Keel check skipped: keel not read: keel-rejected:duplicate",
    "Task 1.3 has no ticket", "Task 1.4 names CAI-9, not a project issue", "Task 1.2 is ticked but CAI-1 is not done",
    "Task 1.2 is not ticked but CAI-1 is closed", "Task 1.2: CAI-2 blocks CAI-1 only in Linear",
  ]);
});

void test("CAI-5693: each reason code has its own text, written out pair by pair", () => {
  assert.equal(notReportingText("offline"), "Offline. Start the machine or its Cairn connector.");
  assert.equal(notReportingText("never-connected"), "Never connected. Finish setup on this machine.");
  assert.equal(notReportingText("connector-too-old"), "Cairn is too old here to report lanes. Update Cairn on this machine.");
  assert.equal(notReportingText("roster-not-sent"), "Has not sent its lane list. If this lasts, update Cairn on this machine.");
  assert.equal(notReportingText("roster-stale"), "Lane list is out of date. Check the machine's connection.");
  assert.equal(notReportingText("host-not-set-up"), "This host has no connector set up.");
});

void test("CAI-5428: the rail shows a stored name with its state or machine, and the lanes' orchestrator only when none is stored", () => {
  const boss = { agentId: "a1", name: "boss", node: "mini" };
  const named = (state: "ambiguous" | "unknown" | "not-running") => orchestratorText({ orchestrator: null, namedOrchestrator: { name: "providers-orch", state } });
  assert.deepEqual([named("ambiguous"), named("unknown"), named("not-running")],
    ["providers-orch · More than one running", "providers-orch · Status unknown", "providers-orch · Not running"]);
  assert.equal(orchestratorText({ orchestrator: boss, namedOrchestrator: { name: "boss", state: "running" } }), "boss · mini");
  assert.deepEqual([orchestratorText({ orchestrator: boss }), orchestratorText({ orchestrator: null })], ["boss (from lanes) · mini", "No orchestrator"]);
});

void test("CAI-5428: the page's orchestrator state and save tables hold exactly these words", () => {
  assert.deepEqual(ORCHESTRATOR_STATE_TEXT, { ambiguous: "More than one running", unknown: "Status unknown", "not-running": "Not running" });
  assert.deepEqual(SAVE_TEXT, { refused: "Could not save", unknown: "Not known if saved" });
});
