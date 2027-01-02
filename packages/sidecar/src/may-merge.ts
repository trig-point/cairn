import {
  MAY_MERGE_RULE_VERSION, READINESS_CHECK_NAMES, pullRequestReasonText,
  type JudgedCheck, type MayMergeAnswer, type ReadinessChecks, type VerdictScope,
} from "@cairn/contract";
import { mergeReasonsLeft, type CoveringLift } from "@cairn/contract/lifted-stops";
import { isOpenAndSerious, requiredReviewLevel, type MergeReview } from "@cairn/contract/review-history-tools";

type Fact<Value> = { kind: "read"; value: Value; readAt: string } | { kind: "not-read"; reason: string };
type Reason = MayMergeAnswer["reasons"][number];
type Finding = MergeReview["findings"][number];
type Required = readonly Pick<JudgedCheck, "name" | "app">[];
export type PrSizeReading = { kind: "read"; lines: number; limit: number } | { kind: "not-read"; reason: string };
type Input = Readonly<{
  headReadAt: string;
  required: Fact<Required>;
  checks: Fact<ReadinessChecks>;
  review: Fact<MergeReview>;
  prSize: PrSizeReading;
  ownCheckAppId?: number | null;
  /** Active or historical lifts for this pull request, target branch and commit. */
  lifts?: readonly CoveringLift[];
  designDecision?: readonly Reason[];
}>;

export { MAY_MERGE_RULE_VERSION } from "@cairn/contract";
const note = "Watching only.";
const bounded = (values: readonly string[], maxItems: number, maxChars = 512) =>
  [...new Set(values.filter((v) => v.length > 0))].slice(0, maxItems).map((v) => v.slice(0, maxChars));

export function readinessWait(missing: string, factsAt: string): MayMergeAnswer {
  return { answer: "waits", reasons: [{ kind: "readiness", missing, owner: "orchestrator" }],
    ruleVersion: MAY_MERGE_RULE_VERSION, factsAt, watchingOnly: true, note, declaredWrong: [], declinedHolds: [],
    reviewNeed: { status: "could-not-decide", required: "full", reasons: ["Readiness has not been checked"] },
    scope: { riskLevel: { state: "unavailable" }, panelTier: { state: "unavailable" }, roundsRun: { state: "unavailable" },
      reviewServiceVersion: { state: "unavailable" }, tools: [{ name: "readiness-ledger", version: String(MAY_MERGE_RULE_VERSION) }],
      excludedChecks: [], excludedPaths: [], assumptions: ["Readiness evaluation has not completed"], notProven: [missing.slice(0, 512)] },
    packets: [] };
}
const ownCheck = ({ name, app }: Pick<JudgedCheck, "name" | "app">, ownApp: Input["ownCheckAppId"]) =>
  ownApp != null && app === ownApp && READINESS_CHECK_NAMES.some((ownName) => ownName === name);
const includesResult = (result: JudgedCheck, required: Required[number]) =>
  result.name === required.name && (required.app === null || result.app === required.app);

const checkMessage: Readonly<Record<JudgedCheck["answer"], string>> = {
  failed: "failed", "not-read": "could not be read", timed_out: "timed out", cancelled: "was cancelled",
  stale: "is stale", action_required: "requires action", running: "is still running",
  missing: "has no result on this commit", "from-queue": "comes from the merge queue",
  skipped: "was skipped", neutral: "reported neutral", passed: "passed",
};

const mergeableUnknown = "GitHub is still determining whether the pull request can merge";

function checkReason(check: JudgedCheck): Reason {
  const { name, answer, reason } = check;
  const detail = reason === "mergeable-unknown" ? mergeableUnknown
    : `${name} ${checkMessage[answer]}${reason === undefined ? "" : ` (${pullRequestReasonText(reason)})`}`;
  const owner = answer === "failed" || answer === "missing" || answer === "skipped" || answer === "neutral"
    || answer === "timed_out" || answer === "cancelled" || answer === "stale" || answer === "action_required"
    ? "pull-request-agent" : "github-ci";
  return { kind: "required-check", missing: detail, owner, check: { ...check } };
}

function checkReasons({ required, checks, ownCheckAppId }: Input): Reason[] {
  const reasons: Reason[] = [];
  const hasConflict = checks.kind === "read" && checks.value.answer === "conflict";
  if (hasConflict) reasons.push({ kind: "conflict", missing: "Resolve the merge conflict", owner: "pull-request-agent" });
  if (required.kind === "not-read") {
    reasons.push({ kind: "required-checks-not-read", missing: `Could not read branch rules (${pullRequestReasonText(required.reason)})`, owner: "github-ci" });
    return reasons;
  }
  const unread = (cause: string): Reason => ({ kind: "checks-not-read", missing: `Could not read required checks (${pullRequestReasonText(cause)})`, owner: "github-ci" });
  if (checks.kind === "not-read") return [...reasons, unread(checks.reason)];
  const value = checks.value;
  if (value.answer === "list-not-read") return [...reasons, unread(value.reason)];
  if (value.answer === "conflict" && value.listNotRead !== undefined) reasons.push(unread(value.listNotRead));
  if ("conflictUnknown" in value && value.conflictUnknown === true) {
    reasons.push({ kind: "mergeable-unknown", missing: mergeableUnknown, owner: "github-ci" });
  }
  if ("mergeCommitIncomplete" in value && value.mergeCommitIncomplete === true) {
    reasons.push({ kind: "checks-not-read", missing: "Could not read all merge commit checks", owner: "github-ci" });
  }
  if ("inQueue" in value && value.inQueue) {
    reasons.push({ kind: "in-merge-queue", missing: "GitHub is processing the pull request in the merge queue", owner: "github-ci" });
  }
  if (hasConflict && (!("checks" in value) || value.checks === undefined)) return reasons;
  const judged = "checks" in value && value.checks !== undefined ? value.checks : [];
  reasons.push(...judged.filter((check) => check.answer !== "passed" && !ownCheck(check, ownCheckAppId)).map(checkReason));
  for (const check of required.value.filter((check) => !ownCheck(check, ownCheckAppId) && !judged.some((result) => includesResult(result, check)))) {
    reasons.push({ kind: "checks-not-read", missing: `${check.name} has no reading`, owner: "github-ci", check: { ...check, answer: "not-read" } });
  }
  return reasons;
}

const sameFinding = (left: Pick<Finding, "commit" | "round" | "id">, right: Pick<Finding, "commit" | "round" | "id">) =>
  left.commit === right.commit && left.round === right.round && left.id === right.id;
const findingDetails = ({ commit, round, id, summary, critical, touches, ticket, ground }: Finding) =>
  ({ commit, round, id, summary, critical, touches, ticket, ground });
const runKey = ({ machine, runId, commit }: NonNullable<Reason["unrecordedRuns"]>[number]) => JSON.stringify([commit, machine, runId]);

function reviewDetails({ head, headCount, newerRuns, basis, repair, number, targetBranch }: MergeReview) {
  const ownRuns = headCount.unrecordedRuns.map((run) => ({ ...run, commit: head }));
  const unrecordedRuns = [...new Map([...ownRuns, ...newerRuns.map(({ machine, runId, commit }) => ({ machine, runId, commit }))]
    .map((run) => [runKey(run), run])).values()];
  const receipt = "receipt" in repair ? repair.receipt : undefined;
  return {
    reviewed: basis?.reviewed ?? (headCount.result === "not-recorded" ? undefined : head),
    openHolds: headCount.openHolds.map((hold) => ({ ...hold, commit: head })),
    unrecordedRuns,
    repair: { result: repair.result, pr: number, head, targetBranch,
      reviewDigest: basis?.reviewDigest ?? receipt?.reviewDigest, cause: "cause" in repair ? repair.cause : undefined },
  };
}

type ReviewState = NonNullable<Reason["reviewState"]>;

function reviewProblem(review: MergeReview, unrecorded: number): Readonly<{ state: ReviewState; missing: string }> | undefined {
  const { result, missing } = review.headCount;
  if (result === "held") return { state: "held", missing: "The head review is held" };
  if (unrecorded > 0 || result === "findings-not-recorded") return { state: "findings-not-recorded", missing: "Record the review findings" };
  if (result === "not-recorded" && review.basis === null) return { state: "not-recorded", missing: "There is no stored passing review" };
  if (result === "not-read") return { state: "not-read", missing: "Could not read the head review" };
  if (review.mergeBase === undefined && result === "passed") return { state: "not-read", missing: "Could not verify the review merge base" };
  if (result === "no-result") return { state: "no-result", missing: `The head review has no result${missing.length === 0 ? "" : ` (${missing.join(", ")})`}` };
  return undefined;
}

function reviewReasons(fact: Input["review"]): Reason[] {
  if (fact.kind === "not-read") return [{ kind: "review", missing: `Could not read the review store (${fact.reason})`, owner: "orchestrator" }];
  const review = fact.value;
  const { repair } = review;
  const details = reviewDetails(review);
  const problem = reviewProblem(review, details.unrecordedRuns.length);
  const serious = review.findings.filter((finding) => finding.declaredWrong === undefined && isOpenAndSerious(finding));
  const receipt = passingReceipt(review);
  const unanswered = serious.filter((finding) => !receipt?.findings.some((covered) => sameFinding(covered, finding)));
  // Never hide an unread repair check behind a liftable review or serious-findings stop.
  const unreadRepair: Reason[] = repair.result === "not-read"
    ? [{ kind: "repair-check", missing: `Could not read the repair check (${repair.cause})`, owner: "orchestrator", ...details, findings: [] }]
    : [];
  if (problem !== undefined) {
    return [{
      kind: "review", reviewState: problem.state, missing: problem.missing, owner: "pull-request-agent",
      ...details, findings: unanswered.map(findingDetails),
    }, ...unreadRepair];
  }
  if (unanswered.length > 0) {
    return [{
      kind: "serious-findings", missing: "Answer the open serious findings", owner: "pull-request-agent",
      ...details, findings: unanswered.map(findingDetails),
    }, ...unreadRepair];
  }
  if (receipt !== undefined || (repair.result === "not-needed" && review.headCount.result === "passed")) return [];
  const missing = repair.result === "fail" ? "The repair check failed"
    : repair.result === "not-read" ? `Could not read the repair check (${repair.cause})` : "A passing repair check is needed for this head";
  const covered = "receipt" in repair ? repair.receipt?.findings : undefined;
  const findings = review.findings.filter((finding) => finding.declaredWrong === undefined &&
    (covered === undefined || covered.some((item) => sameFinding(item, finding))));
  return [{ kind: "repair-check", missing, owner: repair.result === "not-read" ? "orchestrator" : "pull-request-agent",
    ...details, findings: findings.map(findingDetails) }];
}

export function passingReceipt({ repository, number, head, targetBranch, mergeBase, basis, repair }: MergeReview) {
  if (repair.result !== "pass" || mergeBase === undefined) return undefined;
  const { receipt } = repair;
  return receipt.repository.toLowerCase() === repository.toLowerCase() && receipt.pr === number && receipt.head === head && receipt.targetBranch === targetBranch
    && receipt.headDiff?.mergeBase === mergeBase
    && receipt.reviewed === basis?.reviewed && receipt.reviewDigest === basis.reviewDigest ? receipt : undefined;
}

type ReviewNeed = NonNullable<MayMergeAnswer["reviewNeed"]>;

function reviewNeed(review: MergeReview | undefined): ReviewNeed {
  const risk = review?.risk;
  const status = risk?.state ?? "could-not-decide";
  const unverified = review === undefined ? "the review store was not read"
    : review.mergeBase === undefined ? "the review target could not be verified" : undefined;
  const { required, reason } = requiredReviewLevel(status === "answered" ? risk : undefined, unverified ??
    (status === "calculating" ? "the review service is calculating" : undefined));
  const head = review?.mergeBase === undefined ? undefined : review.headCount;
  const basis = review?.basis;
  const receipt = review === undefined ? undefined : passingReceipt(review);
  const useBasis = basis?.size !== undefined && receipt !== undefined
    && review?.newerRuns.length === 0
    && !review?.findings.some((finding) => finding.declaredWrong === undefined && isOpenAndSerious(finding)
      && !receipt.findings.some((covered) => sameFinding(finding, covered)))
    && (head?.result === "not-recorded" || head?.result === "passed" && (head.size === undefined || basis.size === "full" && head.size !== "full"));
  const achieved = useBasis ? basis.size : head?.size;
  return { status, required, reasons: [reason, ...risk?.reasons ?? []], ...(achieved && { achieved }),
    ...(useBasis && basis.reviewed !== review.head && { creditedBasis: basis.reviewed }) };
}

function sizeReasons(need: ReviewNeed, review: MergeReview | undefined): Reason[] {
  const { required, achieved } = need;
  if (review === undefined || required === "none") return [];
  const enough = achieved === "full" || achieved === "quick" && required === "quick";
  if (enough) return [];
  const fullMissing = need.creditedBasis === undefined ? review.headCount.fullMissing : review.basis?.fullMissing;
  const deficits = required === "full" ? fullMissing ?? [] : review.headCount.missing;
  const shortfall = review.mergeBase === undefined ? undefined : {
    repository: review.repository, pr: review.number, head: review.head, targetBranch: review.targetBranch,
    mergeBase: review.mergeBase, required, achieved: achieved ?? null, deficits: [...deficits],
  };
  return [{ kind: "review-size", missing: `Needs ${required} review${achieved && achieved !== "neither" ? `, has ${achieved}` : ""}`,
    owner: "pull-request-agent", ...(shortfall && { shortfall }) }];
}

function reviewStopsForText(stops: readonly Reason[]): Reason[] {
  return stops.flatMap((stop): Reason[] => {
    if (stop.kind === "serious-findings" || stop.kind === "repair-check" && stop.repair?.result === "not-read") return [stop];
    if (stop.kind !== "review" || !stop.findings?.length) return [];
    return [{ ...stop, kind: "serious-findings", missing: "Answer the open serious findings" }];
  });
}

const scopeOr = <Value>(value: Value | undefined, inapplicable: boolean): { state: "observed"; value: Value } | { state: "unavailable" | "inapplicable" } =>
  value !== undefined ? { state: "observed", value } : { state: inapplicable ? "inapplicable" : "unavailable" };

function buildScope(input: Input, stored: MergeReview | undefined, need: ReviewNeed): VerdictScope {
  const proof = need.creditedBasis === undefined ? stored?.proof : stored?.basisProof;
  const serviceVersion = proof?.reviewServiceVersion;
  const noReview = need.required === "none";
  const riskLevel = scopeOr(stored?.risk?.state === "answered" ? stored.risk.level : undefined, false);
  const panelTier = scopeOr(noReview || need.status !== "answered" ? undefined : need.required, noReview);
  const rounds = stored?.round != null ? stored.round.number
    : stored?.headCount.result === "not-recorded" && stored.basis === null ? 0 : undefined;
  const roundsRun = scopeOr(rounds, noReview && stored?.round == null);
  const reviewServiceVersion = scopeOr(serviceVersion?.slice(0, 128), noReview && serviceVersion === undefined);
  const excludedChecks = bounded(input.required.kind === "read"
    ? input.required.value.filter((check) => ownCheck(check, input.ownCheckAppId)).map((check) => check.name).sort() : [], 64, 256);
  const excludedPaths = bounded([...(proof?.excludedPaths ?? [])].sort(), 128);
  const tools: VerdictScope["tools"] = [
    { name: "readiness-ledger", version: String(MAY_MERGE_RULE_VERSION) },
    ...(serviceVersion === undefined ? [] : [{ name: "review-service", version: serviceVersion.slice(0, 128) }]),
    ...(input.checks.kind === "read" ? [{ name: "github-checks", version: "graphql-v4" }] : []),
  ];
  const notProven = bounded([
    ...(excludedPaths.length > 0 ? ["Excluded paths were not reviewed"] : []),
    ...(excludedChecks.length > 0 ? ["Ledger's own checks were excluded"] : []),
  ], 64);
  return { riskLevel, panelTier, roundsRun, reviewServiceVersion, tools, excludedChecks, excludedPaths,
    assumptions: ["Judges observed GitHub rules, checks, and stored review records"], notProven };
}

export function evaluateMayMerge(input: Input) {
  const stored = input.review.kind === "read" ? input.review.value : undefined;
  const need = reviewNeed(stored);
  const reviewStops = [...reviewReasons(input.review), ...sizeReasons(need, stored)];
  const rawReasons = [...checkReasons(input), ...need.required === "none" ? reviewStopsForText(reviewStops) : reviewStops, ...input.designDecision ?? []];
  const size = input.prSize;
  if (size.kind === "not-read") {
    rawReasons.push({ kind: "pr-size-not-read", owner: "orchestrator", missing: `Could not verify pull request size (${size.reason})` });
  } else if (size.lines > size.limit) {
    const { lines, limit } = size;
    rawReasons.push({ kind: "pr-size", owner: "pull-request-agent", prSize: { lines, limit },
      missing: `Pull request has ${lines} changed lines, exceeding the ${limit}-line ceiling` });
  }
  const reasons = input.lifts === undefined || input.lifts.length === 0 ? rawReasons : mergeReasonsLeft(rawReasons, input.lifts).left;
  const bareConflict = input.checks.kind === "read" && input.checks.value.answer === "conflict" && input.checks.value.checks === undefined;
  const reads = [input.headReadAt, ...[input.review, input.checks, ...bareConflict ? [] : [input.required]]
    .flatMap((fact) => fact.kind === "read" ? [fact.readAt] : [])];
  const factsAt = reads.reduce((oldest, at) => Date.parse(at) < Date.parse(oldest) ? at : oldest);
  const declaredWrong = stored?.findings.flatMap((finding) =>
    finding.declaredWrong === undefined ? [] : [{ ...findingDetails(finding), ...finding.declaredWrong }]) ?? [];
  return {
    rawReasons,
    designDecision: reasons.some(({ kind }) => kind === "design-decision") ? "blocking" as const
      : reasons.some(({ kind }) => kind === "design-decision-not-read") ? "not-read" as const : "none" as const,
    answer: {
      answer: reasons.length === 0 ? "may-merge" : "waits", reasons, ruleVersion: MAY_MERGE_RULE_VERSION, factsAt, watchingOnly: true,
      note, declaredWrong, declinedHolds: stored?.declinedHolds ?? [], reviewNeed: need,
      scope: buildScope(input, stored, need), packets: [],
    } satisfies MayMergeAnswer,
  };
}

export function mayMerge(input: Input): MayMergeAnswer {
  return evaluateMayMerge(input).answer;
}
