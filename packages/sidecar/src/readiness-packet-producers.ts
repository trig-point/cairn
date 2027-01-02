import { isInconclusiveCheckAnswer, MAY_MERGE_RULE_VERSION, type MayMergeAnswer, type PullVerification, type ReadinessChecks } from "@cairn/contract";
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
  subject: Subject; observedAt: string; checkObservedAt?: string;
  review?: MergeReview | undefined; need: NonNullable<MayMergeAnswer["reviewNeed"]>;
  size: PrSizeReading; checks?: ReadinessChecks | undefined; runs?: CheckRuns | undefined;
  excludedChecks: readonly string[];
  omitChecks?: boolean;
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

function reviewForSubject(review: MergeReview | undefined, { repository, pullNumber, headSha, baseTip, targetBranch }: Subject) {
  return review?.repository.toLowerCase() === repository.toLowerCase() && review.number === pullNumber &&
    review.head === headSha && review.baseTip === baseTip && review.targetBranch === targetBranch ? review : undefined;
}

function checksForPacket(checks: ReadinessChecks | undefined, runs: CheckRuns | undefined) {
  if (!checks || !("checks" in checks) || checks.checks === undefined) return [];
  return checks.checks.map(check => ({
    name: check.name, ...(check.app === null ? {} : { app: check.app }), answer: check.answer,
    runs: [...runs?.get(requiredCheckKey(check)) ?? []].sort((left, right) => left.id - right.id),
  })).sort((left, right) => left.name.localeCompare(right.name, "en") || (left.app ?? 0) - (right.app ?? 0));
}

function checkOutcome(checks: ReadinessChecks | undefined, facts: ReturnType<typeof checksForPacket>): VerificationPayload["outcome"] {
  if (checks && "checks" in checks && checks.checks !== undefined && checks.checks.some(check => check.answer === "failed" &&
    (check.checkRun === undefined || facts.some(fact => fact.name === check.name && fact.runs.some(({ id, conclusion }) =>
      id === check.checkRun && (conclusion === "FAILURE" || conclusion === "STARTUP_FAILURE")))))) return "fail";
  if (checks?.answer === "conflict") {
    return checks.listNotRead !== undefined || checks.mergeCommitIncomplete === true
      || checks.checks?.some(check => isInconclusiveCheckAnswer(check.answer)) ? "inconclusive" : "fail";
  }
  if (checks !== undefined && "conflictUnknown" in checks && checks.conflictUnknown === true) return "inconclusive";
  return checks?.answer === "passed" || checks?.answer === "nothing-required" ? "pass" : "inconclusive";
}

function decisionOutcome(decisions: Decisions | undefined, exclusions: readonly string[]): VerificationPayload["outcome"] {
  if (decisions?.reasons.some(({ kind }) => kind === "design-decision")) return "fail";
  return decisions?.verificationHash !== undefined && decisions.decisionsHash !== undefined && decisions.reasons.length === 0 &&
    !decisions.designDecisionAdvisories?.length && exclusions.length === 0 ? "pass" : "inconclusive";
}

function riskOutcome(review: MergeReview | undefined, size: PrSizeReading): VerificationPayload["outcome"] {
  if (review?.mergeBase === undefined || review.risk?.state !== "answered" || review.risk.level === undefined || size.kind !== "read") return "inconclusive";
  return size.lines > size.limit ? "fail" : "pass";
}

function repairEvidence(review: MergeReview | undefined, reviewed: boolean) {
  const receipt = review?.repair.result === "fail" ? review.repair.receipt : review && passingReceipt(review);
  const result = receipt?.result ?? (review?.repair.result === "not-needed" && reviewed ? "not-needed" : "unverified");
  const outcome = result === "pass" || result === "not-needed" ? "pass" : result === "fail" ? "fail" : "inconclusive";
  return { receipt, result, outcome } as const;
}

function pullPackets(input: PullPacketInput) {
  const { subject, need, size, checks, decisions } = input;
  const { repository, pullNumber, headSha, baseTip } = subject;
  const scopedReview = reviewForSubject(input.review, subject);
  const reviewRead = reviewStep(scopedReview, need);
  const risk = scopedReview?.risk;
  const panel = need.required;
  const { receipt, result: repairResult, outcome: repairOutcome } = repairEvidence(scopedReview, reviewRead.outcome === "pass");
  const checkFacts = checksForPacket(checks, input.runs);
  const exclusions = sorted(decisions?.designDecisionExcludedFiles ?? []);
  const decision = decisionOutcome(decisions, exclusions);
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
  return [
    packet("review_round", "Stored reviewers covered the review subject", reviewRead.outcome, "review-history",
      { ...scope("review-history", String(reviewRead.proof?.version ?? "unknown"), "Counts stored reviewer votes", "Reviewer findings may be incomplete"),
        panelTier: panel, excludedPaths: sorted(reviewRead.proof?.excludedPaths ?? []),
        ...(serviceVersion === undefined ? {} : { reviewServiceVersion: serviceVersion }) },
      reviewRead.facts, reviewRead.evidence),
    ...input.omitChecks ? [] : [packet("test_step", "GitHub required checks were satisfied", checkOutcome(checks, checkFacts),
      "github-required-checks", { ...scope("github-checks", "graphql-v4", "Uses the observed rules and latest matching check runs", "Does not establish which tests ran"),
        excludedChecks: sorted(input.excludedChecks) }, { kind: "test_step", result: checks?.answer ?? "not-read", checks: checkFacts }, [],
      checks?.answer === "timed_out" || checkFacts.some(({ runs }) => runs.some(({ conclusion }) => conclusion === "TIMED_OUT")) ? "timeout"
        : checks?.answer === "skipped" || checks?.answer === "neutral" ? "skipped-required" : "evidence-missing")],
    packet("risk_check", "Risk and pull request size were evaluated", riskOutcome(scopedReview, size), "risk-and-pr-size",
      { ...scope("readiness", String(MAY_MERGE_RULE_VERSION), "Uses the host risk reading and the base-tip size limit", "Does not certify change safety"),
        panelTier: panel, ...(risk?.level === undefined ? {} : { riskLevel: risk.level }) },
      { kind: "risk_check", risk: risk?.state ?? "not-read", panel, ...(size.kind === "read" && { lines: size.lines, limit: size.limit }) }),
    packet("repair_check", "Stored repair check answers the pinned review findings", repairOutcome, "review-repair",
      scope("review-history", serviceVersion ?? "unknown", "Binds the receipt to its reviewed commit and current patch", "Covers only findings in the receipt"),
      { kind: "repair_check", result: repairResult, ...(receipt && { reviewed: receipt.reviewed, machine: receipt.machine, receivedAt: receipt.receivedAt }) },
      receipt ? [{ label: "repair-receipt", digest: hash(receipt) }] : [], "unverified-receipt"),
    packet("design_decision_check", "Read operator decisions against the pinned change", decision,
      "design-decision-compliance", { ...scope("design-decision-compliance", "v4", "Uses the active decision set and eligible model readings",
        "Excluded files and uncertain decisions have no compliance proof"), excludedPaths: exclusions },
      { kind: "design_decision_check", result: decisions === undefined ? "skipped" : decision === "fail" ? "blocking" : decision === "pass" ? "compliant" : "incomplete",
        ...(decisions?.decisionsHash !== undefined && { decisionsHash: decisions.decisionsHash }) },
      decisions?.verificationHash === undefined ? [] : [{ label: "decision-reading", digest: `${DIGEST_ALGORITHM}:${decisions.verificationHash}` }]),
  ];
}

export function recordPullVerification(store: Pick<VerificationPacketsStore, "append"> | undefined, input: PullPacketInput,
  diagnostics: (error: unknown) => void): PullVerification {
  if (store === undefined) return { kind: "storage-unreadable" };
  const summaries: Extract<PullVerification, { kind: "recorded" }>["packets"][number][] = [];
  try {
    for (const payload of pullPackets(input)) {
      const observedAt = payload.stepKind === "test_step" ? input.checkObservedAt ?? input.observedAt : input.observedAt;
      const append = (step: VerificationPayload) => store.append(step, { producerKind: "host", producerId: "readiness", invocationId: hash(step) }, observedAt, true);
      let reading;
      try { reading = append(payload); } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        diagnostics(error);
        const safe = { ...payload };
        delete safe.hostFacts;
        reading = append({ ...safe, outcome: "inconclusive", inconclusiveReasons: ["non-evidence"], evidenceDigests: [],
          scope: { tools: [], excludedPaths: [], excludedChecks: [], assumptions: [], notProven: ["Step evidence failed packet validation"] } });
      }
      if (!reading.accepted) return { kind: reading.nonEvidence.failureClass === "storage-unreadable" ? "storage-unreadable" : "evidence-unavailable" };
      summaries.push({ stepKind: payload.stepKind, packetDigest: reading.packetDigest, outcome: reading.payload.outcome, observedAt: reading.statement.observedAt });
    }
    return { kind: "recorded", packets: summaries, ...(input.omitChecks && { checkAppUnknown: true }) };
  } catch (error) {
    diagnostics(error);
    return { kind: error instanceof TypeError ? "evidence-unavailable" : "storage-unreadable" };
  }
}
