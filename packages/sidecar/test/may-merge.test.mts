import assert from "node:assert/strict";
import test from "node:test";
import { MAY_MERGE_RULE_VERSION, type JudgedCheck, type ReadinessChecks } from "@cairn/contract";
import { mergeStopReasonsOf, type CoveringLift, type MergeReason } from "@cairn/contract/lifted-stops";
import type { MergeReview } from "@cairn/contract/review-history-tools";
import { mayMerge } from "../src/may-merge.ts";

const at = "2026-12-29T20:00:00.000Z";
const earlier = "2026-12-29T19:00:00.000Z";
const head = "b".repeat(40);
const reviewed = "a".repeat(40);
const read = <Value>(value: Value, readAt = at) => ({ kind: "read" as const, value, readAt });
const unread = { kind: "not-read", reason: "unavailable" } as const;
const address = { repository: "owner/repo", number: 1, head, targetBranch: "main", mergeBase: "c".repeat(40) };
const count: MergeReview["headCount"] = { result: "passed", size: "full", missing: [], openHolds: [], unrecordedRuns: [], reviewers: [] };
const passed: MergeReview = { ...address, headCount: count, repair: { result: "not-needed" }, basis: { reviewed: head },
  round: null, findings: [], newerRuns: [], declinedHolds: [] };
const finding = { commit: reviewed, round: "round-1", id: "finding", summary: "Verify the response", severity: "high" as const,
  foundBy: "codex", places: ["reader.ts:14"], critical: false, touches: ["security" as const], ticket: "CAI-7" };
const run = { machine: "host", runId: "r1" };
const receipt = { pr: 1, head, targetBranch: "main", reviewed, reviewDigest: "digest", result: "pass" as const,
  repository: address.repository, authors: ["person"], moved: [], askedModel: "gpt-6.2-sol", text: "REPAIR: PASS", machine: "host", receivedAt: at,
  headDiff: { mergeBase: address.mergeBase, files: ["reader.ts"] },
  findings: [{ name: "F1", commit: finding.commit, round: finding.round, id: finding.id }] };
const absent: MergeReview["headCount"] = { result: "not-recorded", missing: [], openHolds: [], unrecordedRuns: [], reviewers: [] };
const repaired: MergeReview = { ...passed, headCount: absent, findings: [finding],
  basis: { reviewed, reviewDigest: "digest", size: "full" }, repair: { result: "pass", receipt } };
const base = { headReadAt: at, required: read([]), checks: read<ReadinessChecks>({ answer: "nothing-required" }), review: read(passed),
  prSize: { kind: "read" as const, lines: 0, limit: 600 } };
const kinds = (answer: ReturnType<typeof mayMerge>) => answer.reasons.map(({ kind }) => kind);

void test("harmless text keeps serious findings and unread repair stops", () => {
  const risk = { state: "answered", level: "none", reasons: ["harmless-text"] } as const;
  for (const [repair, expected] of [[{ result: "not-checked", cause: "missing" }, "serious-findings"],
    [{ result: "not-read", cause: "offline" }, "repair-check"]] as const) {
    const answer = mayMerge({ ...base, review: read({ ...repaired, risk: { ...risk, reasons: [...risk.reasons] }, repair }) });
    assert.equal(answer.answer, "waits");
    assert.ok(kinds(answer).includes(expected));
  }
  const covered = { ...repaired, risk: { ...risk, reasons: [...risk.reasons] },
    headCount: { ...absent, result: "findings-not-recorded" as const } };
  assert.equal(mayMerge({ ...base, review: read(covered) }).answer, "may-merge");
  const basis = { ...repaired.basis!, size: "quick" as const, fullMissing: ["reader still needed"] };
  const basisAnswer = mayMerge({ ...base, review: read({ ...repaired, basis }) });
  assert.equal(basisAnswer.answer, "may-merge");
  assert.equal(basisAnswer.reviewNeed?.note, "Needs full review, has quick");
});

void test("review-size describes a shortfall only when review evidence is available and undersized", () => {
  const fullWithUnrecorded = { ...passed, headCount: { ...count, result: "findings-not-recorded" as const } };
  assert.deepEqual(kinds(mayMerge({ ...base, review: read(fullWithUnrecorded) })), ["review"]);
  assert.deepEqual(kinds(mayMerge({ ...base, review: unread })), ["review"]);
});

void test("readiness requires a verified merge base to credit a review or clear a serious finding", () => {
  const unverified = { ...repaired };
  delete unverified.mergeBase;
  const missing = mayMerge({ ...base, review: read(unverified) });
  assert.equal(missing.reviewNeed?.achieved, undefined);
  assert.ok(kinds(missing).includes("serious-findings"));
  const legacyReceipt: Extract<MergeReview["repair"], { result: "pass" | "fail" }>["receipt"] = { ...receipt };
  delete legacyReceipt.headDiff;
  const legacyBasis = { ...repaired, repair: { result: "pass" as const, receipt: legacyReceipt } };
  const legacy = mayMerge({ ...base, review: read(legacyBasis) });
  assert.ok(kinds(legacy).includes("serious-findings"));
  const own = { ...passed };
  delete own.mergeBase;
  const answer = mayMerge({ ...base, review: read(own) });
  assert.deepEqual([answer.answer, answer.reviewNeed?.achieved], ["waits", undefined]);
});

void test("readiness compares required and achieved review without waiving other stops", () => {
  const evaluate = (level: "none" | "quick" | "full" | undefined, size: MergeReview["headCount"]["size"], held = false) =>
    mayMerge({ ...base, review: read({
      ...passed, headCount: { ...count, ...(size === undefined ? {} : { size }), result: held ? "held" : "passed" },
      ...(level === undefined ? {} : { risk: { state: "answered", level, reasons: level === "none" ? ["harmless-text"] : [] } }),
    }) });
  for (const [level, size, expectedNote] of [
    ["none", "neither", undefined], ["none", "full", undefined],
    ["quick", "neither", "Needs quick review"], ["quick", "quick", undefined], ["quick", "full", undefined],
    ["full", "quick", "Needs full review, has quick"], ["full", "full", undefined], [undefined, "quick", "Needs full review, has quick"],
  ] as const) {
    const answer = evaluate(level, size);
    assert.deepEqual([answer.answer, answer.ruleVersion, answer.watchingOnly, answer.reviewNeed?.required, answer.reviewNeed?.achieved, answer.reviewNeed?.note],
      ["may-merge", MAY_MERGE_RULE_VERSION, true, level ?? "full", size, expectedNote]);
  }
  const held = evaluate("full", "quick", true);
  assert.deepEqual(kinds(held), ["review"]);
  assert.equal(held.reviewNeed?.note, "Needs full review, has quick");
  const quickHead = { ...passed, headCount: { ...count, size: "quick" as const } };
  const withBasis = mayMerge({ ...base, review: read({ ...repaired, headCount: quickHead.headCount }) });
  assert.deepEqual([withBasis.answer, withBasis.reviewNeed?.achieved, withBasis.reviewNeed?.creditedBasis], ["may-merge", "full", reviewed]);
  const withObjection = mayMerge({ ...base, review: read({ ...repaired, headCount: quickHead.headCount,
    findings: [...repaired.findings, { ...finding, commit: head, id: "new-objection" }] }) });
  assert.equal(withObjection.reviewNeed?.creditedBasis, undefined);
  assert.deepEqual(kinds(withObjection), ["serious-findings"]);
  const text = { ...passed, headCount: { ...count, result: "held" as const }, risk: { state: "answered" as const, level: "none" as const, reasons: ["harmless-text"] } };
  assert.deepEqual(kinds(mayMerge({ ...base, review: read(text), checks: read({ answer: "nothing-required", inQueue: true }) })), ["in-merge-queue"]);
  const pending = mayMerge({ ...base, review: read({ ...text, risk: { state: "calculating", reasons: [] } }) });
  assert.equal(pending.reviewNeed?.status, "calculating");
  assert.equal(pending.reviewNeed?.required, "full");
});

void test("pre-round risk ask reports shortfall or missing ask as a note and ignores a later different answer", () => {
  const quickDone = { ...passed, headCount: { ...count, size: "quick" as const },
    risk: { state: "answered" as const, level: "full" as const, reasons: ["score-full"] } };
  const quickAsked = mayMerge({ ...base, review: read({ ...quickDone,
    roundRisk: { state: "answered", level: "quick", reasons: ["production-file"], commit: head, answeredAt: earlier, scoreVersion: 1, rulesVersion: 2 } }) });
  assert.deepEqual([quickAsked.answer, quickAsked.reasons, quickAsked.reviewNeed?.required, quickAsked.reviewNeed?.askedAt, quickAsked.reviewNeed?.achieved, quickAsked.reviewNeed?.note],
    ["may-merge", [], "quick", earlier, "quick", undefined]);
  const fullAsked = mayMerge({ ...base, review: read({ ...quickDone,
    roundRisk: { state: "answered", level: "full", reasons: ["auth-place"], commit: head, answeredAt: earlier, scoreVersion: 1, rulesVersion: 2 } }) });
  assert.deepEqual([fullAsked.answer, fullAsked.reasons, fullAsked.reviewNeed?.required, fullAsked.reviewNeed?.askedAt, fullAsked.reviewNeed?.note],
    ["may-merge", [], "full", earlier, "Needs full review, has quick"]);
  const nobodyAsked = mayMerge({ ...base, review: read({ ...quickDone,
    roundRisk: { state: "no-answer", cause: "nobody asked before the round", commit: head, askedAt: earlier } }) });
  assert.deepEqual([nobodyAsked.answer, nobodyAsked.reasons, nobodyAsked.reviewNeed?.status, nobodyAsked.reviewNeed?.note],
    ["may-merge", [], "no-answer", "nobody asked before the round"]);
  const legacyRound = mayMerge({ ...base, review: read({ ...quickDone, roundRisk: { state: "unknown", commit: head } }) });
  assert.deepEqual([legacyRound.answer, legacyRound.reasons, legacyRound.reviewNeed?.status, legacyRound.reviewNeed?.note],
    ["may-merge", [], "unknown", "not known what was asked"]);
});

void test("every other merge stop still blocks when review size no longer does", () => {
  const shortReview: MergeReview = { ...passed, headCount: { ...count, size: "quick" as const },
    risk: { state: "answered", level: "full", reasons: ["score-full"] },
    roundRisk: { state: "answered", level: "full", reasons: ["auth-place"], commit: head, answeredAt: earlier, scoreVersion: 1, rulesVersion: 2 } };
  const clear = mayMerge({ ...base, review: read(shortReview) });
  assert.deepEqual([clear.answer, clear.reasons, clear.reviewNeed?.note], ["may-merge", [], "Needs full review, has quick"]);
  const check = { name: "ci-result", app: 17, answer: "failed" as const, checkRun: 94 };
  const table: readonly (readonly [string, Parameters<typeof mayMerge>[0], string])[] = [
    ["conflict", { ...base, review: read(shortReview), checks: read({ answer: "conflict" }) }, "conflict"],
    ["mergeable-unknown", { ...base, review: read(shortReview), checks: read({ answer: "nothing-required", conflictUnknown: true }) }, "mergeable-unknown"],
    ["required-checks-not-read", { ...base, review: read(shortReview), required: unread }, "required-checks-not-read"],
    ["checks-not-read", { ...base, review: read(shortReview), checks: unread }, "checks-not-read"],
    ["in-merge-queue", { ...base, review: read(shortReview), checks: read({ answer: "nothing-required", inQueue: true }) }, "in-merge-queue"],
    ["required-check", { ...base, review: read(shortReview), required: read([check]), checks: read({ answer: "failed", checks: [check] }) }, "required-check"],
    ["review", { ...base, review: read({ ...shortReview, headCount: { ...shortReview.headCount, result: "held" } }) }, "review"],
    ["serious-findings", { ...base, review: read({ ...shortReview, findings: [finding] }) }, "serious-findings"],
    ["repair-check", { ...base, review: read({ ...shortReview, repair: { result: "fail", receipt: { ...receipt, result: "fail" } } }) }, "repair-check"],
    ["pr-size", { ...base, review: read(shortReview), prSize: { kind: "read", lines: 601, limit: 600 } }, "pr-size"],
    ["pr-size-not-read", { ...base, review: read(shortReview), prSize: unread }, "pr-size-not-read"],
    ["design-decision", { ...base, review: read(shortReview), designDecision: [{ kind: "design-decision", missing: "Conflicts", owner: "pull-request-agent" }] }, "design-decision"],
    ["design-decision-not-read", { ...base, review: read(shortReview), designDecision: [{ kind: "design-decision-not-read", missing: "Unread", owner: "orchestrator", cause: "offline" }] }, "design-decision-not-read"],
  ];
  for (const [label, input, expectedKind] of table) {
    const verdict = mayMerge(input);
    assert.equal(verdict.answer, "waits", label);
    assert.ok(kinds(verdict).includes(expectedKind), label);
    assert.ok(!kinds(verdict).includes("review-size"), label);
  }
});

void test("The merge answer gives one review reason in priority order alongside distinct check reasons", () => {
  const check = { name: "ci-result", app: 17, answer: "failed" as const, checkRun: 94 };
  const input = { ...base, required: read([check]), checks: read<ReadinessChecks>({ answer: "failed", checks: [check] }) };
  const failed = { result: "fail", receipt: { ...receipt, result: "fail" } } as const;
  const answer = (review: Partial<MergeReview>) => mayMerge({ ...input, review: read({ ...repaired, repair: failed, ...review }) });
  const held = answer({ headCount: { ...count, result: "held", openHolds: [{ ...run, reviewer: "codex" }] },
    newerRuns: [{ ...run, commit: head, at }] });
  assert.deepEqual(kinds(held), ["required-check", "review"]);
  assert.deepEqual(held.reasons[0]?.check, check);
  assert.deepEqual(held.reasons[1]?.openHolds, [{ ...run, reviewer: "codex", commit: head }]);
  assert.deepEqual(held.reasons[1]?.unrecordedRuns, [{ ...run, commit: head }]);
  assert.equal(held.reasons[1]?.findings?.length, 1);
  assert.match(held.reasons[1].missing, /held/u);
  assert.deepEqual(kinds(answer({ newerRuns: [{ ...run, commit: head, at }] })), ["required-check", "review"]);
  assert.deepEqual(kinds(answer({})), ["required-check", "serious-findings"]);
  assert.equal(answer({}).reasons[1]?.findings?.[0]?.ticket, "CAI-7");
  assert.deepEqual(kinds(answer({ findings: [] })), ["required-check", "repair-check"]);
  assert.equal(answer({ findings: [] }).reasons[1]?.repair?.result, "fail");
  for (const repair of [{ result: "not-checked", cause: "missing" }, { result: "not-read", cause: "offline" }] as const) {
    assert.equal(answer({ findings: [], repair }).reasons[1]?.repair?.result, repair.result);
  }
  assert.deepEqual(kinds(answer({ headCount: { ...count, result: "not-recorded", size: "neither" }, basis: null })), ["required-check", "review"]);
  assert.deepEqual(kinds(mayMerge({ ...base, review: unread })), ["review"]);
});

void test("A serious finding needs a refutation or coverage on this pull request, head, branch and review digest", () => {
  const answer = (value: MergeReview) => mayMerge({ ...base, review: read(value, earlier) });
  assert.equal(answer(repaired).answer, "may-merge");
  assert.equal(answer(repaired).factsAt, earlier);
  assert.equal(answer(repaired).watchingOnly, true);
  for (const wrong of [{ head: reviewed }, { targetBranch: "release" }, { pr: 2 }, { reviewed: head }, { reviewDigest: "old" }, { findings: [] }]) {
    assert.equal(kinds(answer({ ...repaired, repair: { result: "pass", receipt: { ...receipt, ...wrong } } }))[0], "serious-findings");
  }
  const declaredWrong = { by: "review-agent", reason: "The response is already verified" };
  const refuted = answer({ ...passed, findings: [{ ...finding, declaredWrong }], declinedHolds: [{ ...run, commit: head, reviewer: "codex",
    reason: "old", recordedBy: "operator" }] });
  assert.equal(refuted.answer, "may-merge");
  assert.deepEqual(refuted.declaredWrong.map(({ by, reason }) => ({ by, reason })), [declaredWrong]);
  assert.equal(refuted.declinedHolds[0]?.recordedBy, "operator");
});

void test("The merge answer attributes a declined HOLD to the reviewed commit", () => {
  const hold = { ...run, commit: reviewed, reviewer: "codex", reason: "old", recordedBy: "operator" };
  const answer = mayMerge({ ...base, review: read({ ...repaired, declinedHolds: [hold] }) });
  assert.equal(answer.answer, "may-merge");
  assert.deepEqual(answer.declinedHolds, [hold]);
});

void test("Merge readiness distinguishes branch rules, every required check result, the queue and conflict", () => {
  const check = { name: "ci-result", app: 17, checkRun: 94 };
  assert.equal(mayMerge(base).answer, "may-merge");
  assert.deepEqual(kinds(mayMerge({ ...base, required: unread })), ["required-checks-not-read"]);
  assert.deepEqual(kinds(mayMerge({ ...base, checks: unread })), ["checks-not-read"]);
  assert.deepEqual(kinds(mayMerge({ ...base, required: read([check]) })), ["checks-not-read"]);
  assert.deepEqual(kinds(mayMerge({ ...base, checks: read({ answer: "nothing-required", inQueue: true }) })), ["in-merge-queue"]);
  const conflict = mayMerge({ ...base, required: read([check], earlier), checks: read({ answer: "conflict" }) });
  assert.deepEqual(kinds(conflict), ["conflict"]);
  assert.equal(conflict.factsAt, at);
  const checks = (answer: JudgedCheck["answer"], reason?: string) => read<ReadinessChecks>({ answer, checks: [{ ...check, answer, reason }] });
  for (const status of ["failed", "not-read", "running", "missing", "from-queue", "skipped", "neutral"] as const) {
    const verdict = mayMerge({ ...base, required: read([check]), checks: checks(status) });
    assert.deepEqual(kinds(verdict), ["required-check"], status);
    assert.equal(verdict.reasons[0]?.check?.answer, status);
  }
  assert.match(mayMerge({ ...base, required: read([check]), checks: checks("running", "mergeable-unknown") }).reasons[0]!.missing, /determining/u);
  assert.deepEqual(kinds(mayMerge({ ...base, required: read([check]), checks: checks("passed") })), []);
  const own = { ...check, name: "Harborwall readiness", answer: "running" as const };
  const input = { ...base, required: read([own]), checks: read<ReadinessChecks>({ answer: "running", checks: [own] }) };
  assert.equal(mayMerge({ ...input, ownCheckAppId: 17 }).answer, "may-merge");
  assert.equal(mayMerge({ ...input, ownCheckAppId: 18 }).answer, "waits");
  const unknownApp = { ...own, app: null };
  assert.equal(mayMerge({ ...input, required: read([unknownApp]), ownCheckAppId: 17,
    checks: read({ answer: "running", checks: [unknownApp] }) }).answer, "waits");
});

void test("Unknown mergeability waits when GitHub requires no checks", () => {
  const answer = mayMerge({ ...base, checks: read({ answer: "nothing-required", conflictUnknown: true }) });
  assert.equal(answer.answer, "waits");
  assert.deepEqual(answer.reasons, [{ kind: "mergeable-unknown", missing: "GitHub is still determining whether the pull request can merge", owner: "github-ci" }]);
});

void test("Active lifts clear each liftable merge reason and return to waits on identity change or take-back, never lifting conflict or queue", () => {
  const liftOf = (id: string, reasons: readonly MergeReason[], takenBack?: object): CoveringLift => ({
    id, by: "operator", reasons: reasons.flatMap((reason) => mergeStopReasonsOf(reason)), ...takenBack && { takenBack },
  });

  const failed101 = { name: "ci-result", app: 17, answer: "failed" as const, checkRun: 101, workflowRun: 500 };
  const failed102 = { name: "ci-result", app: 17, answer: "failed" as const, checkRun: 102, workflowRun: 501 };
  const missing = { name: "ci-result", app: 17, answer: "missing" as const };
  const checkInput = (check: JudgedCheck) => ({ ...base, required: read([check]), checks: read<ReadinessChecks>({ answer: check.answer, checks: [check] }) });
  const checkLift = liftOf("l-check", mayMerge(checkInput(failed101)).reasons);
  assert.equal(mayMerge({ ...checkInput(failed101), lifts: [checkLift] }).answer, "may-merge");
  assert.equal(mayMerge({ ...checkInput(failed102), lifts: [checkLift] }).answer, "waits");
  assert.equal(mayMerge({ ...checkInput(failed101), lifts: [{ ...checkLift, takenBack: { at, by: "operator" } }] }).answer, "waits");
  const missingLift = liftOf("l-missing", mayMerge(checkInput(missing)).reasons);
  assert.equal(mayMerge({ ...checkInput(missing), lifts: [missingLift] }).answer, "may-merge");
  assert.equal(mayMerge({ ...checkInput(failed101), lifts: [missingLift] }).answer, "waits");

  const heldReview = (extra: Partial<MergeReview> = {}) => ({
    ...base,
    review: read({ ...passed, headCount: { ...count, result: "held" as const, openHolds: [{ ...run, reviewer: "codex" }] }, ...extra }),
  });
  const reviewLift = liftOf("l-review", mayMerge(heldReview()).reasons);
  assert.equal(mayMerge({ ...heldReview(), lifts: [reviewLift] }).answer, "may-merge");
  assert.equal(mayMerge({ ...heldReview({ newerRuns: [{ machine: "host", runId: "r2", commit: head, at }] }), lifts: [reviewLift] }).answer, "waits");
  // A new critical finding on a held review invalidates the prior held-review lift.
  assert.equal(mayMerge({ ...heldReview({ findings: [{ ...finding, critical: true }] }), lifts: [reviewLift] }).answer, "waits");
  // An unread repair check beside a review hold stays waiting even when the review hold is lifted.
  const unreadWithReviewHold = mayMerge({ ...heldReview({ repair: { result: "not-read", cause: "offline" } }), lifts: [reviewLift] });
  assert.equal(unreadWithReviewHold.answer, "waits");
  assert.deepEqual(kinds(unreadWithReviewHold), ["repair-check"]);

  // Lifting no-result on the head does not cover held (0 openHolds) or findings-not-recorded on the same head.
  const reviewStateInput = (result: MergeReview["headCount"]["result"]) => ({
    ...base, review: read({ ...passed, headCount: { ...count, result } }),
  });
  const noResultLift = liftOf("l-no-result", mayMerge(reviewStateInput("no-result")).reasons);
  assert.equal(mayMerge({ ...reviewStateInput("no-result"), lifts: [noResultLift] }).answer, "may-merge");
  assert.equal(mayMerge({ ...reviewStateInput("held"), lifts: [noResultLift] }).answer, "waits");
  assert.equal(mayMerge({ ...reviewStateInput("findings-not-recorded"), lifts: [noResultLift] }).answer, "waits");

  const seriousInput = (findings: MergeReview["findings"], repair: MergeReview["repair"] = { result: "not-checked" as const, cause: "missing" }) => ({
    ...base, review: read({ ...repaired, repair, findings }),
  });
  const findingLift = liftOf("l-finding", mayMerge(seriousInput([finding])).reasons);
  assert.equal(mayMerge({ ...seriousInput([finding]), lifts: [findingLift] }).answer, "may-merge");
  assert.equal(mayMerge({ ...seriousInput([{ ...finding, critical: true }]), lifts: [findingLift] }).answer, "waits");
  const secondFinding = { ...finding, id: "finding-2" };
  assert.deepEqual(mayMerge({ ...seriousInput([finding, secondFinding]), lifts: [findingLift] }).reasons[0]?.findings?.map(({ id }) => id), ["finding-2"]);
  // An unread repair check never hides behind open serious findings when those findings are lifted.
  const unreadWithFindings = mayMerge({ ...seriousInput([finding], { result: "not-read", cause: "offline" }), lifts: [findingLift] });
  assert.equal(unreadWithFindings.answer, "waits");
  assert.deepEqual(kinds(unreadWithFindings), ["repair-check"]);

  const repairInput = (repair: MergeReview["repair"], basisDigest = "digest") => ({
    ...base, review: read({ ...repaired, basis: { reviewed, reviewDigest: basisDigest }, findings: [], repair }),
  });
  const repairLift = liftOf("l-repair", mayMerge(repairInput({ result: "not-checked", cause: "missing" })).reasons);
  assert.equal(mayMerge({ ...repairInput({ result: "not-checked", cause: "missing" }), lifts: [repairLift] }).answer, "may-merge");
  assert.equal(mayMerge({ ...repairInput({ result: "not-checked", cause: "stale" }), lifts: [repairLift] }).answer, "waits");
  assert.equal(mayMerge({ ...repairInput({ result: "fail", receipt: { ...receipt, result: "fail" } }), lifts: [repairLift] }).answer, "waits");
  // A changed basis reviewDigest invalidates a stale repair-check lift even when an older receipt carries the old digest.
  const staleReceiptFail = { result: "fail" as const, receipt: { ...receipt, result: "fail" as const, reviewDigest: "digest" } };
  const staleFailLift = liftOf("l-stale-fail", mayMerge(repairInput(staleReceiptFail, "digest")).reasons);
  assert.equal(mayMerge({ ...repairInput(staleReceiptFail, "digest"), lifts: [staleFailLift] }).answer, "may-merge");
  assert.equal(mayMerge({ ...repairInput(staleReceiptFail, "digest-2"), lifts: [staleFailLift] }).answer, "waits");
  const unreadRepair = mayMerge(repairInput({ result: "not-read", cause: "offline" }));
  assert.deepEqual(liftOf("l-unread-repair", unreadRepair.reasons).reasons, []);

  // Lifting a failed required check never hides unknown mergeability or an incomplete test merge commit.
  const unknownWithFailed = {
    ...base,
    required: read([failed101]),
    checks: read<ReadinessChecks>({ answer: "failed", checks: [failed101], conflictUnknown: true }),
  };
  const afterCheckLift = mayMerge({ ...unknownWithFailed, lifts: [checkLift] });
  assert.equal(afterCheckLift.answer, "waits");
  assert.deepEqual(kinds(afterCheckLift), ["mergeable-unknown"]);

  const incompleteWithFailed = {
    ...base,
    required: read([failed101]),
    checks: read<ReadinessChecks>({ answer: "failed", checks: [failed101], mergeCommitIncomplete: true }),
  };
  const afterIncompleteLift = mayMerge({ ...incompleteWithFailed, lifts: [checkLift] });
  assert.equal(afterIncompleteLift.answer, "waits");
  assert.deepEqual(kinds(afterIncompleteLift), ["checks-not-read"]);

  // Unread required checks, conflicts, queue, and unknown mergeability are unliftable.
  const unreadCheck = { name: "ci-result", app: 17, answer: "not-read" as const, reason: "http-403" };
  assert.deepEqual(liftOf("l-unread-check", mayMerge(checkInput(unreadCheck)).reasons).reasons, []);
  for (const unliftableChecks of [
    read<ReadinessChecks>({ answer: "conflict" }),
    read<ReadinessChecks>({ answer: "nothing-required", inQueue: true }),
    read<ReadinessChecks>({ answer: "nothing-required", conflictUnknown: true }),
  ]) {
    const initial = mayMerge({ ...base, checks: unliftableChecks });
    const attempted = liftOf("l-none", initial.reasons);
    assert.deepEqual(attempted.reasons, []);
    assert.equal(mayMerge({ ...base, checks: unliftableChecks, lifts: [attempted] }).answer, "waits");
  }
});
