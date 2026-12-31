import { MAY_MERGE_RULE_VERSION, type MayMergeAnswer, type PullVerification, type ReadinessChecks } from "@cairn/contract";
import type { MergeReview } from "@cairn/contract/review-history-tools";
import { DIGEST_ALGORITHM, digestRef, VERIFICATION_PAYLOAD_TYPE, type VerificationPayload, type VerificationSubject } from "@cairn/readiness";
import type { PullDesignDecisionReader } from "./design-decision-pull.ts";
import { passingReceipt, type PrSizeReading } from "./may-merge.ts";
import type { ObserveCheckRuns } from "./readiness-checks.ts";
import type { VerificationPacketsStore } from "./verification-packets-store.ts";

type Decisions = Awaited<ReturnType<PullDesignDecisionReader>>;
type Subject = VerificationSubject & Required<Pick<VerificationSubject, "pullNumber" | "targetBranch">>;
type HostFacts = NonNullable<VerificationPayload["hostFacts"]>;
type Step = Extract<PullVerification, { kind: "recorded" }>["packets"][number]["stepKind"];
export type CheckRuns = ReadonlyMap<string, Parameters<ObserveCheckRuns>[1]>;
export const requiredCheckKey = ({ name, app }: { name: string; app: number | null }) => JSON.stringify([name, app]);
const hash = (value: unknown) => digestRef(Buffer.from(JSON.stringify(value)));
const HARNESS_DIGEST = hash(["readiness-ledger", MAY_MERGE_RULE_VERSION, VERIFICATION_PAYLOAD_TYPE]);
const sorted = (values: readonly string[]) => [...new Set(values)].sort();

export type PullPacketInput = Readonly<{
  subject: Subject; observedAt: string;
  review?: MergeReview | undefined; need: NonNullable<MayMergeAnswer["reviewNeed"]>;
  size: PrSizeReading; checks?: ReadinessChecks | undefined; runs?: CheckRuns | undefined;
  excludedChecks: readonly string[];
  decisions: Decisions | undefined;
}>;

function reviewStep(review: MergeReview | undefined, { creditedBasis, required, achieved }: PullPacketInput["need"]) {
  const proof = creditedBasis === undefined ? review?.proof : review?.basisProof;
  const basis = creditedBasis === undefined ? undefined : review && passingReceipt(review);
  const covered = new Set(proof?.files.filter(({ readers }) => readers.length > 0).map(({ path }) => path));
  const matches = review?.mergeBase !== undefined && proof !== undefined && proof.runs.length > 0 &&
    (creditedBasis === undefined
      ? proof.reviewed === review.head && proof.mergeBase === review.mergeBase && review.headFiles?.every(path => covered.has(path) || proof.excludedPaths.includes(path)) === true
      : basis?.reviewed === proof.reviewed && basis.reviewed === creditedBasis && basis.basisMergeBase === proof.mergeBase);
  const result = creditedBasis === undefined ? review?.headCount.result : matches ? "passed" : undefined;
  const sufficient = required === "none" || achieved === "full" || required === "quick" && achieved === "quick";
  const outcome = result === "held" ? "fail" : result === "passed" && matches ? sufficient ? "pass" : "fail" : "inconclusive";
  const facts: HostFacts | undefined = proof === undefined ? undefined : { kind: "review_round", reviewed: proof.reviewed,
    mergeBase: proof.mergeBase, countVersion: proof.version, result: result ?? "unverified",
    runs: [...proof.runs].sort((left, right) => left.machine.localeCompare(right.machine, "en") || left.runId.localeCompare(right.runId, "en")),
    files: [...proof.files].sort((left, right) => left.path.localeCompare(right.path, "en")).map(({ path, readers }) => ({ path, readers: sorted(readers) })) };
  const published = proof?.aidbReview;
  return { proof, facts, outcome, evidence: published?.status === "published"
    ? [{ label: "aidb-review", digest: `${DIGEST_ALGORITHM}:${published.sha256}` }] : [] } as const;
}

export function recordPullVerification(store: Pick<VerificationPacketsStore, "append"> | undefined, input: PullPacketInput,
  diagnostics: (error: unknown) => void): PullVerification {
  if (store === undefined) return { kind: "storage-unreadable" };
  const { subject, observedAt, need, size, checks, decisions } = input;
  const { repository, pullNumber, headSha, baseTip, targetBranch } = subject;
  const review = input.review;
  const scopedReview = review?.repository.toLowerCase() === repository.toLowerCase() && review.number === pullNumber &&
    review.head === headSha && review.baseTip === baseTip && review.targetBranch === targetBranch ? review : undefined;
  const reviewRead = reviewStep(scopedReview, need);
  const risk = scopedReview?.risk;
  const panel = need.required;
  const receipt = scopedReview?.repair.result === "fail" ? scopedReview.repair.receipt : scopedReview && passingReceipt(scopedReview);
  const repairResult = receipt?.result ?? (scopedReview?.repair.result === "not-needed" && reviewRead.outcome === "pass" ? "not-needed" : "unverified");
  const checkFacts = checks && "checks" in checks ? checks.checks.map(check => ({
    name: check.name, ...(check.app === null ? {} : { app: check.app }), answer: check.answer,
    runs: [...input.runs?.get(requiredCheckKey(check)) ?? []].sort((left, right) => left.id - right.id),
  })).sort((left, right) => left.name.localeCompare(right.name, "en") || (left.app ?? 0) - (right.app ?? 0)) : [];
  const rejectedCheck = checkFacts.some(({ answer, runs }) => answer === "failed" &&
    (runs.length === 0 || runs.some(({ conclusion }) => conclusion === "FAILURE" || conclusion === "STARTUP_FAILURE")));
  const checked = checks !== undefined && "conflictUnknown" in checks && checks.conflictUnknown === true
    ? false : checks?.answer === "passed" || checks?.answer === "nothing-required";
  const exclusions = sorted(decisions?.designDecisionExcludedFiles ?? []);
  const blocked = decisions?.reasons.some(({ kind }) => kind === "design-decision") === true;
  const decisionComplete = decisions?.verificationHash !== undefined && decisions.decisionsHash !== undefined && decisions.reasons.length === 0 &&
    !decisions.designDecisionAdvisories?.length && exclusions.length === 0;
  const scope = (name: string, version: string, assumptions: string, notProven: string): VerificationPayload["scope"] => ({
    tools: [{ name, version }], excludedChecks: [], excludedPaths: [], assumptions: [assumptions], notProven: [notProven],
  });
  const packet = (stepKind: Step, claim: string, outcome: VerificationPayload["outcome"], target: string,
    stepScope: VerificationPayload["scope"], hostFacts: HostFacts | undefined,
    evidenceDigests: VerificationPayload["evidenceDigests"] = [],
    gap: VerificationPayload["inconclusiveReasons"][number] = "evidence-missing"): VerificationPayload & { stepKind: Step } => ({
    payloadType: VERIFICATION_PAYLOAD_TYPE, stepKind, stepKey: stepKind, claim, outcome, subject,
    inconclusiveReasons: outcome === "inconclusive" ? [gap] : [], ruleVersion: MAY_MERGE_RULE_VERSION, harnessDigest: HARNESS_DIGEST,
    scope: stepScope, replay: { kind: "host-lookup", target, id: `${repository}#${pullNumber}@${headSha}:${baseTip}` },
    evidenceDigests, ...(hostFacts === undefined ? {} : { hostFacts }),
  });
  const serviceVersion = reviewRead.proof?.reviewServiceVersion;
  const packets = [
    packet("review_round", "Stored reviewers covered the review subject", reviewRead.outcome, "review-history",
      { ...scope("review-history", String(reviewRead.proof?.version ?? "unknown"), "Counts stored reviewer votes", "Reviewer findings may be incomplete"),
        panelTier: panel, excludedPaths: sorted(reviewRead.proof?.excludedPaths ?? []),
        ...(serviceVersion === undefined ? {} : { reviewServiceVersion: serviceVersion }) },
      reviewRead.facts, reviewRead.evidence),
    packet("test_step", "GitHub required checks were satisfied", checks?.answer === "conflict" || rejectedCheck ? "fail" : checked ? "pass" : "inconclusive",
      "github-required-checks", { ...scope("github-checks", "graphql-v4", "Uses the observed rules and latest matching check runs", "Does not establish which tests ran"),
        excludedChecks: sorted(input.excludedChecks) }, { kind: "test_step", result: checks?.answer ?? "not-read", checks: checkFacts }, [],
      checkFacts.some(({ runs }) => runs.some(({ conclusion }) => conclusion === "TIMED_OUT")) ? "timeout"
        : checks?.answer === "skipped" ? "skipped-required" : "evidence-missing"),
    packet("risk_check", "Risk and pull request size were evaluated", scopedReview?.mergeBase === undefined || risk?.state !== "answered" || risk.level === undefined || size.kind !== "read" ? "inconclusive"
      : size.lines > size.limit ? "fail" : "pass", "risk-and-pr-size",
      { ...scope("readiness", String(MAY_MERGE_RULE_VERSION), "Uses the host risk reading and the base-tip size limit", "Does not certify change safety"),
        panelTier: panel, ...(risk?.level === undefined ? {} : { riskLevel: risk.level }) },
      { kind: "risk_check", risk: risk?.state ?? "not-read", panel, ...(size.kind === "read" && { lines: size.lines, limit: size.limit }) }),
    packet("repair_check", "Stored repair check answers the pinned review findings",
      repairResult === "pass" || repairResult === "not-needed" ? "pass" : repairResult === "fail" ? "fail" : "inconclusive", "review-repair",
      scope("review-history", serviceVersion ?? "unknown", "Binds the receipt to its reviewed commit and current patch", "Covers only findings in the receipt"),
      { kind: "repair_check", result: repairResult, ...(receipt && { reviewed: receipt.reviewed, machine: receipt.machine, receivedAt: receipt.receivedAt }) },
      receipt ? [{ label: "repair-receipt", digest: hash(receipt) }] : [], "unverified-receipt"),
    packet("design_decision_check", "Read operator decisions against the pinned change", blocked ? "fail" : decisionComplete ? "pass" : "inconclusive",
      "design-decision-compliance", { ...scope("design-decision-compliance", "v4", "Uses the active decision set and eligible model readings",
        "Excluded files and uncertain decisions have no compliance proof"), excludedPaths: exclusions },
      { kind: "design_decision_check", result: decisions === undefined ? "skipped" : blocked ? "blocking" : decisionComplete ? "compliant" : "incomplete",
        ...(decisions?.decisionsHash !== undefined && { decisionsHash: decisions.decisionsHash }) },
      decisions?.verificationHash === undefined ? [] : [{ label: "decision-reading", digest: `${DIGEST_ALGORITHM}:${decisions.verificationHash}` }]),
  ];
  const summaries: Extract<PullVerification, { kind: "recorded" }>["packets"][number][] = [];
  try {
    for (const payload of packets) {
      const reading = store.append(payload, { producerKind: "host", producerId: "readiness", invocationId: hash(payload) }, observedAt, true);
      if (!reading.accepted) return { kind: reading.nonEvidence.failureClass === "storage-unreadable" ? "storage-unreadable" : "evidence-unavailable" };
      summaries.push({ stepKind: payload.stepKind, packetDigest: reading.packetDigest, outcome: reading.payload.outcome });
    }
    return { kind: "recorded", packets: summaries };
  } catch (error) {
    diagnostics(error);
    return { kind: error instanceof TypeError ? "evidence-unavailable" : "storage-unreadable" };
  }
}
