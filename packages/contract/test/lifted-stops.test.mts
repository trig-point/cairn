import assert from "node:assert/strict";
import { test } from "node:test";
import {
  liftRequestSchema, liftedStopsSchema, mergeReasonsLeft, mergeStopReasonsOf, pullRequestStopsSchema, reasonsLeft,
  stopReasonKey, stopReasonOf, stopSubjectKey, type CoveringLift, type MergeReason, type MergeStopSubject, type StartReason,
} from "../src/lifted-stops.ts";
import { parseSpawnRelayReply } from "../src/fleet/spawn-relay.ts";

const blocker = (issueId: string, ticket = "CAI-1"): StartReason => ({ kind: "blocker", connectionId: "c", issueId, ticket, holds: true });
const lift = (id: string, reasons: readonly StartReason[], takenBack?: object): CoveringLift =>
  ({ id, by: "operator", reasons: reasons.map((reason) => ({ reason: stopReasonOf(reason)! })), ...takenBack && { takenBack } });

void test("a lift covers exactly the shown reason, whatever key or text shows it now", () => {
  const a = blocker("A");
  const { left, lifted } = reasonsLeft([blocker("A", "OLD-9"), blocker("B")], [lift("1", [a])]);
  assert.deepEqual(left, [blocker("B")]);
  assert.deepEqual(lifted.map(({ lift: { id } }) => id), ["1"]);
});

void test("other words or another line is another reason", () => {
  const wait = (words: string): StartReason => ({ kind: "wait", where: "description", words, holds: true });
  assert.equal(reasonsLeft([wait("the release")], [lift("1", [wait("a release")])]).left.length, 1);
  const line = (text: string) => stopReasonKey({ kind: "design-decision", decisionId: "d", line: text });
  assert.equal(line("use  one\nfile"), line("use one file"));
  assert.notEqual(line("use one file"), line("use two files"));
});

void test("A lifted, then B, then A taken back: A holds again and B doesn't", () => {
  const [a, b] = [blocker("A"), blocker("B")];
  assert.deepEqual(reasonsLeft([a, b], [lift("1", [a], { at: "later" }), lift("2", [b])]).left, [a]);
});

void test("a blocker known only by its key is never matched", () => {
  const unnamed: StartReason = { kind: "blocker", connectionId: "c", ticket: "CAI-1", holds: true };
  assert.equal(stopReasonOf(unnamed), undefined);
  assert.equal(reasonsLeft([unnamed], [lift("1", [blocker("A", "CAI-1")])]).left.length, 1);
});

void test("liftedStopsSchema carries startStops state, liftsState and per-row refused, and relay replies accept optional ticket", () => {
  for (const state of ["on", "off", "not-read"] as const) {
    const parsed = liftedStopsSchema.parse({
      starts: "read",
      liftsState: state === "not-read" ? "not-read" : "read",
      startStops: state === "on" ? { state, by: "operator@cairn.invalid", at: "2026-12-29T10:00:00.000Z" } : { state, by: null, at: null },
      waiting: [{ ticket: "CAI-1", outcome: "not-sent", reasons: ["Blocked by CAI-2"], liftedSince: false, refused: state === "on", workBegan: state === "off" }],
      lifts: [],
    });
    assert.equal(parsed.startStops.state, state);
    assert.equal(parsed.waiting[0]?.refused, state === "on");
    assert.equal(parsed.waiting[0]?.workBegan, state === "off");
  }
  assert.equal(liftedStopsSchema.safeParse({ starts: "read", waiting: [], lifts: [] }).success, false);
  const relayRefusal = parseSpawnRelayReply(JSON.stringify({
    relay: 1, outcome: "refused", code: "ticket-waits", ticket: "CAI-1", message: "CAI-1 can't start yet (not dispatched)",
  }));
  assert.deepEqual(relayRefusal, {
    relay: 1, outcome: "refused", code: "ticket-waits", ticket: "CAI-1", message: "CAI-1 can't start yet (not dispatched)",
  });
});

void test("merge stop identities distinguish check reruns, missing-to-failed checks, review holds, finding marks, receipt causes and unliftable reasons", () => {
  const head = "a".repeat(40);
  const otherHead = "b".repeat(40);
  const mergeLift = (id: string, reasons: readonly MergeReason[], takenBack?: object): CoveringLift => ({
    id, by: "operator", reasons: reasons.flatMap((reason) => mergeStopReasonsOf(reason)), ...takenBack && { takenBack },
  });

  const failedRun101: MergeReason = {
    kind: "required-check", missing: "ci-result failed", owner: "pull-request-agent",
    check: { name: "ci-result", app: 17, answer: "failed", checkRun: 101, workflowRun: 500 },
  };
  const failedRun102: MergeReason = {
    ...failedRun101, check: { name: "ci-result", app: 17, answer: "failed", checkRun: 102, workflowRun: 501 },
  };
  const missingCheck: MergeReason = {
    kind: "required-check", missing: "ci-result has no result on this commit", owner: "pull-request-agent",
    check: { name: "ci-result", app: 17, answer: "missing" },
  };
  assert.equal(mergeReasonsLeft([failedRun101], [mergeLift("c1", [failedRun101])]).left.length, 0);
  assert.equal(mergeReasonsLeft([failedRun102], [mergeLift("c1", [failedRun101])]).left.length, 1);
  assert.equal(mergeReasonsLeft([failedRun101], [mergeLift("c2", [missingCheck])]).left.length, 1);

  const holdA = { commit: head, machine: "m1", runId: "r1", reviewer: "codex" };
  const holdB = { commit: head, machine: "m1", runId: "r2", reviewer: "claude" };
  const reviewHold: MergeReason = {
    kind: "review", reviewState: "held", missing: "The head review is held", owner: "pull-request-agent",
    reviewed: head, openHolds: [holdA, holdB], unrecordedRuns: [],
  };
  const reviewReordered: MergeReason = { ...reviewHold, openHolds: [holdB, holdA] };
  const reviewWithUnrecorded: MergeReason = { ...reviewHold, unrecordedRuns: [{ commit: head, machine: "m1", runId: "r3" }] };
  assert.equal(mergeReasonsLeft([reviewReordered], [mergeLift("r1", [reviewHold])]).left.length, 0);
  assert.equal(mergeReasonsLeft([reviewWithUnrecorded], [mergeLift("r1", [reviewHold])]).left.length, 1);

  const reviewNoResult: MergeReason = {
    kind: "review", reviewState: "no-result", missing: "The head review has no result", owner: "pull-request-agent",
    reviewed: head, openHolds: [], unrecordedRuns: [],
  };
  const reviewHeldNoHolds: MergeReason = { ...reviewNoResult, reviewState: "held", missing: "The head review is held" };
  const reviewHeldWithCritical: MergeReason = {
    ...reviewHeldNoHolds,
    findings: [{ commit: head, round: "round-1", id: "f-crit", summary: "Critical flaw", critical: true, touches: ["security" as const] }],
  };
  const reviewUnrecordedFlag: MergeReason = { ...reviewNoResult, reviewState: "findings-not-recorded", missing: "Record the review findings" };
  assert.equal(mergeReasonsLeft([reviewHeldNoHolds], [mergeLift("r-no-res", [reviewNoResult])]).left.length, 1);
  assert.equal(mergeReasonsLeft([reviewHeldWithCritical], [mergeLift("r-held", [reviewHeldNoHolds])]).left.length, 1);
  assert.equal(mergeReasonsLeft([reviewUnrecordedFlag], [mergeLift("r-no-res", [reviewNoResult])]).left.length, 1);

  const findingOne = { commit: head, round: "round-1", id: "f1", summary: "Fix auth", critical: false, touches: ["security" as const] };
  const findingTwo = { commit: head, round: "round-1", id: "f2", summary: "Fix lock", critical: true, touches: ["concurrency" as const] };
  const findingsReason: MergeReason = {
    kind: "serious-findings", missing: "Answer the open serious findings", owner: "pull-request-agent", findings: [findingOne, findingTwo],
  };
  const partial = mergeReasonsLeft([findingsReason], [mergeLift("f1", [{ ...findingsReason, findings: [findingOne] }])]);
  assert.deepEqual(partial.left[0]?.findings?.map(({ id }) => id), ["f2"]);
  const upgraded: MergeReason = { ...findingsReason, findings: [{ ...findingOne, critical: true }] };
  assert.equal(mergeReasonsLeft([upgraded], [mergeLift("f1", [{ ...findingsReason, findings: [findingOne] }])]).left.length, 1);

  const repairMissing: MergeReason = {
    kind: "repair-check", missing: "A passing repair check is needed for this head", owner: "pull-request-agent",
    repair: { result: "not-checked", cause: "missing", pr: 7, head, targetBranch: "main", reviewDigest: "d1" },
  };
  const repairStale: MergeReason = { ...repairMissing, repair: { ...repairMissing.repair!, cause: "stale" } };
  assert.equal(mergeReasonsLeft([repairMissing], [mergeLift("p1", [repairMissing])]).left.length, 0);
  assert.equal(mergeReasonsLeft([repairStale], [mergeLift("p1", [repairMissing])]).left.length, 1);

  for (const unliftable of [
    { kind: "conflict", missing: "Resolve the merge conflict", owner: "pull-request-agent" },
    { kind: "mergeable-unknown", missing: "GitHub is still determining whether the pull request can merge", owner: "github-ci" },
    { kind: "in-merge-queue", missing: "GitHub is processing the pull request in the merge queue", owner: "github-ci" },
    { kind: "required-checks-not-read", missing: "Could not read branch rules", owner: "github-ci" },
    { kind: "checks-not-read", missing: "Could not read required checks", owner: "github-ci" },
    { kind: "pr-size-not-read", missing: "Could not verify pull request size", owner: "orchestrator" },
    { kind: "required-check", missing: "ci-result could not be read", owner: "github-ci", check: { name: "ci-result", app: 17, answer: "not-read", reason: "http-403" } },
    { kind: "review", missing: "Could not read the review store (offline)", owner: "orchestrator" },
    { kind: "review", reviewState: "not-read", missing: "Could not read the head review", owner: "pull-request-agent", reviewed: head, openHolds: [], unrecordedRuns: [] },
    { kind: "repair-check", missing: "Could not read the repair check (offline)", owner: "orchestrator", repair: { result: "not-read", cause: "offline", pr: 7, head, targetBranch: "main", reviewDigest: "d1" } },
    { kind: "required-check", missing: "GitHub is still determining", owner: "github-ci", check: { name: "ci-result", app: 17, answer: "running", reason: "mergeable-unknown" } },
  ] satisfies MergeReason[]) {
    assert.deepEqual(mergeStopReasonsOf(unliftable), [], unliftable.kind);
  }

  const subject = (overrides: Partial<MergeStopSubject> = {}): MergeStopSubject => ({
    kind: "merge", repository: "Trig-Point/Cairn", number: 7, targetBranch: "main", commit: head, ...overrides,
  });
  assert.equal(stopSubjectKey(subject()), stopSubjectKey(subject({ repository: "trig-point/cairn" })));
  assert.notEqual(stopSubjectKey(subject()), stopSubjectKey(subject({ commit: otherHead })));
  assert.notEqual(stopSubjectKey(subject()), stopSubjectKey(subject({ targetBranch: "release" })));
  assert.notEqual(stopSubjectKey(subject()), stopSubjectKey(subject({ number: 8 })));

  assert.equal(liftRequestSchema.safeParse({ subject: subject(), digest: "d", why: "approved" }).success, true);
  assert.equal(liftRequestSchema.safeParse({ subject: subject(), digest: "d", why: "   " }).success, false);
  assert.equal(pullRequestStopsSchema.safeParse({
    repository: "trig-point/cairn", number: 7, subject: subject({ repository: "trig-point/cairn" }), digest: "d",
    holds: [{ text: "ci-result failed", liftable: true }], unread: [], lifted: [],
  }).success, true);
});
