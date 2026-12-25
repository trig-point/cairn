import assert from "node:assert/strict";
import { test } from "node:test";
import type { ApproachCheck } from "@cairn/contract/tracked-work";
import { decodeRequirementsEntries, encodeRequirementsEntries, requirementsIn, requirementsOfTickets, withRequirementReads } from "../src/tracked-work-ticket-requirements.ts";

const AT = "2026-12-05T12:00:00.000Z";
const check: ApproachCheck = { runId: "run-2", result: "approved-with-requirements", approved: 2, asked: 2, at: AT,
  requirements: [{ seatId: "codex", count: 3 }, { seatId: "opus", count: 1 }] };
const HEAD = "## Approach requirements, run run-2\n";
const ALL = `${HEAD}- codex 1\n- codex 2\n- codex 3\n- opus 1`;
const EVERY = ["codex 1", "codex 2", "codex 3", "opus 1"];
const inTicket = { outcome: "in-ticket", headingRun: "run-2", uncounted: [] };
const notInTicket = (missing: string[], headingRun: string | null = "run-2", emptyList = false) => ({ outcome: "not-in-ticket", headingRun, emptyList, missing, uncounted: [] });

void test("a ticket holds its requirements only when each one is listed under the heading of the last check", () => {
  const rows: [string, string | null, object][] = [
    ["every number, in any order, case and markup, with more text", "Intro\n\n### **Approach requirements, run run-2**\n\n* [x] **Opus 1**: keep it small\n1. `Codex 3` (tests)\n* codex 2,\n  codex 1", inTicket],
    ["one missing", `${HEAD}- codex 1\n- codex 3\n- opus 1`, notInTicket(["codex 2"])],
    ["several in one entry", `${HEAD}- codex 1, codex 2, codex 3: the rest is prose, opus 1\n- opus 1`, inTicket],
    ["a number only in the prose", `${HEAD}- codex 1, codex 2 (like codex 3)\n- opus 1`, notInTicket(["codex 3"])],
    ["a longer number and a longer name", `${HEAD}- codex 10\n- codex-mini 1\n- codex 2\n- codex 3\n- opus 1`, notInTicket(["codex 1"])],
    ["a number that runs on", `${HEAD}- codex 1x\n- codex 2: fine\n- codex 3.\n- opus 1.5`, notInTicket(["codex 1", "opus 1"])],
    ["an older run", ALL.replace("run-2", "run-1"), { outcome: "older-run", headingRun: "run-1", uncounted: [] }],
    ["an older section above the current one", `${ALL.replace("run-2", "run-1")}\n${ALL}`, inTicket],
    ["only the first section of the run", `${HEAD}- codex 1\n${ALL}`, notInTicket(["codex 2", "codex 3", "opus 1"])],
    ["no heading", "- codex 1\n- codex 2\n- codex 3\n- opus 1", notInTicket(EVERY, null)],
    ["an empty list", `${HEAD}\ncodex 1, codex 2, codex 3, opus 1`, notInTicket(EVERY, "run-2", true)],
    ["bare numbers after a comma", `${HEAD}- codex 1, 2, 3\n- opus 1`, inTicket],
    ["a bare number belongs to the seat before it", `${HEAD}- opus 1, 2\n- codex 1, 3`, notInTicket(["codex 2"])],
    ["entries wrapped in marks", `${HEAD}- _codex 1_\n- **codex 2**\n- *codex 3*: fine\n- __opus 1__`, inTicket],
    ["a heading wrapped in marks and ending in a colon", `## _Approach requirements, run run-2:_\n${ALL.slice(HEAD.length)}`, inTicket],
    ["a heading in a code fence", `\`\`\`\`md\n\`\`\`\n${ALL}\n\`\`\`\``, notInTicket(EVERY, null)],
    ["a list in a code fence", `${HEAD}~~~\n${ALL.slice(HEAD.length)}\n~~~`, notInTicket(EVERY, "run-2", true)],
    ["a list after the next heading", `${HEAD}## Notes\n${ALL.slice(HEAD.length)}`, notInTicket(EVERY, "run-2", true)],
    ["a list under a deeper heading", `${HEAD}### Seats\n${ALL.slice(HEAD.length)}`, inTicket],
    ["a null description", null, notInTicket(EVERY, null)],
  ];
  assert.deepEqual(rows.map(([name, description]) => [name, requirementsIn(description, check)]), rows.map(([name, , verdict]) => [name, verdict]));
});

void test("a seat without a count needs one entry that names it, and the answer says which seats had none", () => {
  const uncounted: ApproachCheck = { ...check, requirements: [{ seatId: "codex", count: "not-numbered" }, { seatId: "opus", count: "not-recorded" }] };
  const said = [{ seatId: "codex", count: "not-numbered" }, { seatId: "opus", count: "not-recorded" }];
  assert.deepEqual([requirementsIn(`${HEAD}- Codex: add a test\n- opus 4`, uncounted), requirementsIn(`${HEAD}- codex`, uncounted)],
    [{ outcome: "in-ticket", headingRun: "run-2", uncounted: said }, { outcome: "not-in-ticket", headingRun: "run-2", emptyList: false, missing: ["opus"], uncounted: said }]);
  const { requirements, ...unrecorded } = check;
  void requirements;
  assert.deepEqual(requirementsIn(ALL, unrecorded), { outcome: "not-read", reason: "seats-not-recorded" });
});

void test("a run ID keeps every character and length the contract allows", () => {
  const runs = ["2026_a.b__c-d_", "r".repeat(128)];
  assert.deepEqual(runs.map((runId) => requirementsIn(ALL.replace("run-2", `${runId}:`), { ...check, runId }).outcome), ["in-ticket", "in-ticket"]);
});

void test("after a change that could not be read, the earlier answer is beside the failure and not handed out as current", () => {
  const tickets = [{ issueId: "kept", updatedAt: AT, check }];
  const read = (before: Parameters<typeof withRequirementReads>[0], answer: Parameters<typeof withRequirementReads>[2], at: string) => withRequirementReads(before, tickets, answer, at);
  const first = read(new Map(), new Map([["kept", { kind: "answered", found: true, description: ALL }]]), AT);
  const failed = read(first, new Map([["kept", { kind: "failed", reason: "timeout" }]]), "2026-12-05T12:05:00.000Z");
  const asked = (updatedAt: string) => requirementsOfTickets(failed, [{ issueId: "kept", updatedAt, checkRun: "run-2" }], Date.parse(AT) + 6 * 60_000, 0).get("kept");
  assert.deepEqual([asked(AT), asked("2026-12-05T12:01:00.000Z")], [inTicket, { outcome: "not-read", reason: "timeout", earlier: { readAt: AT, verdict: inTicket } }]);
  const aged = requirementsOfTickets(failed, [{ issueId: "kept", updatedAt: AT, checkRun: "run-2" }], Date.parse(AT) + 31 * 60_000, 0).get("kept");
  assert.deepEqual(aged, { outcome: "not-read", reason: "timeout", earlier: { readAt: AT, verdict: inTicket } });
});

void test("a stored answer counts only while it is for the last check and young enough", () => {
  const tickets = ["kept", "gone", "failed"].map((issueId) => ({ issueId, updatedAt: AT, check }));
  const entries = decodeRequirementsEntries(encodeRequirementsEntries(withRequirementReads(new Map(), tickets, new Map([
    ["kept", { kind: "answered", found: true, description: ALL }], ["gone", { kind: "answered", found: false, description: null }], ["failed", { kind: "failed", reason: "timeout" }],
  ]), AT)));
  const asked = (checkRun: string, minutes: number) => [...requirementsOfTickets(entries, ["kept", "gone", "failed", "new"].map((issueId) => ({ issueId, updatedAt: AT, checkRun })), Date.parse(AT) + minutes * 60_000, 0)]
    .map(([, verdict]) => verdict.outcome === "not-read" ? verdict.reason : verdict.outcome);
  assert.deepEqual([asked("run-2", 30), asked("run-2", 31), asked("run-3", 0)],
    [["in-ticket", "not-found", "timeout", "never-read"], ["too-old", "too-old", "timeout", "never-read"], ["another-check", "another-check", "timeout", "never-read"]]);
  assert.doesNotMatch(encodeRequirementsEntries(entries), /codex/u);
});
