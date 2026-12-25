import { JudgeSeatFailure, judgeSeatFailureFor } from "./judge-seat-supervisor.ts";
import { nativeJudgeIdentity, withNativePooledSeat, withNativeSubscriptionSeat, withSubscriptionFixture,
  type NativeJudgeLauncher, type PooledJudgeLauncher } from "./judge-subscription-seat.ts";
import { codexJudgeIdentity, withNativeCodexSeat, type NativeCodexLauncher } from "./judge-codex-seat.ts";
import type { ClaudeGatewayRoute, CodexGatewayRoute } from "./seat-cli-profile.ts";
import type { PaidReviewPermit } from "./review-admission/paid-admission.ts";
import { isAbsolute } from "node:path";
import type { JudgeExecutionFailureCode, JudgeRecordedRound } from "@cairn/contract/judge-history";
import { type JudgeTier } from "./judge-config.ts";
import { collectEvidence, validateEvidenceBatch, type EvidenceAnchor, type EvidenceRequest } from "./judge-evidence.ts";
import { fullEvidenceRevision, withEvidenceCheckout } from "./judge-evidence-checkout.ts";
import { JudgeBudgetExhaustedError, openJudgeScorer, type JudgeRoundCost, type JudgeScorerOptions } from "./judge-scorer.ts";
import {
  collectEvidenceRecords, EvidenceFailedError, InvalidScorerOutputError, judgeFindings, judgeVersionFor,
  planSubscriptionFindings, type JudgeFinding, type JudgeRoundDecision,
} from "./validity-judge.ts";

export { resolveJudgeTier } from "./judge-config.ts";
export { JudgeBudgetExhaustedError } from "./judge-scorer.ts";
export { JudgeSeatFailure, ReviewCapacityUnavailable } from "./judge-seat-supervisor.ts";
export {
  JudgeRoundBudget, JudgeRoundTooLargeError, skipJudgeShares, subscriptionJudgeShares,
  type JudgeClock, type JudgeRoundShares, type PlannedSeatWindow,
} from "./judge-round-budget.ts";
export type { JudgeTier } from "./judge-config.ts";

export interface JudgeExecutionOptions extends Pick<EvidenceRequest, "signal" | "gate" | "unverifiedDrain"> {
  readonly checkout?: typeof withEvidenceCheckout;
  readonly openTransport?: JudgeScorerOptions["openTransport"];
  readonly route?: JudgeScorerOptions["route"];
  readonly deadline?: JudgeScorerOptions["deadline"];
}

export const zeroJudgeCost: JudgeRoundCost = { costUsd: 0, ratedCostUsd: 0, costUnavailable: null };

type ExecutionResult =
  | { readonly ok: true; readonly decision: ReturnType<typeof completionDecision>; readonly cost: JudgeRoundCost }
  | { readonly ok: false; readonly code: JudgeExecutionFailureCode; readonly message: string; readonly cost: JudgeRoundCost };

function completionDecision(decision: JudgeRoundDecision) {
  return { ...decision, judgments: decision.judgments.map(judgment => ({
    findingId: judgment.findingId, judgeVersion: judgment.judgeVersion, rulesetVersion: judgment.rulesetVersion,
    reasoning: judgment.reasoning, confidence: judgment.confidence, rank: judgment.rank,
    route: judgment.route, reason: judgment.reason, evidenceIds: judgment.evidenceIds, recordedAt: judgment.recordedAt,
  })) };
}

function locationAnchor(location: string): EvidenceAnchor {
  const locationMatch = /^([^:\n]+?)(?::([1-9]\d*))?(?::([1-9]\d*))?$/u.exec(location.trim());
  if (!locationMatch?.[1]) throw new EvidenceFailedError(`Invalid recorded location '${location}'`);
  const [, file, lineText] = locationMatch;
  const line = lineText === undefined ? undefined : Number(lineText);
  if (line !== undefined && !Number.isSafeInteger(line)) throw new EvidenceFailedError(`Invalid recorded line '${location}'`);
  return { file, ...(line === undefined ? {} : { line }) };
}

const messageFor = (error: unknown) => error instanceof Error ? error.message : String(error);

/** Times each phase of one subscription round to tell a slow phase apart from a budget that was too short. */
export class JudgePhaseTimer {
  private readonly now: () => number;
  private readonly label: string;
  private readonly report: (line: string) => void;
  private readonly roundStart: number;
  private phase: { name: string; start: number } | undefined;

  constructor(now: () => number, label: string, report: (line: string) => void) {
    this.now = now;
    this.label = label;
    this.report = report;
    this.roundStart = now();
  }

  /** Ends the running phase with this outcome and starts the named one. */
  enter(name: string, previous: "ok" | "failed" = "ok"): void {
    this.endPhase(previous);
    this.phase = { name, start: this.now() };
  }

  close(outcome: "ok" | "failed", phaseOutcome = outcome): void {
    this.endPhase(phaseOutcome);
    this.report(`${this.label}: seat part of round ${outcome} in ${Math.round(this.now() - this.roundStart)} ms`);
  }

  /** Names the phase a budget failure cut off, keeping the error's class and code. */
  explain(error: unknown): unknown {
    const where = this.phase === undefined ? "" : ` during ${this.phase.name} after ${Math.round(this.now() - this.phase.start)} ms`;
    const detail = `budget_exhausted${where} (${Math.round(this.now() - this.roundStart)} ms into the round; ${this.label})`;
    if (error instanceof JudgeSeatFailure && error.code === "budget_exhausted") return new JudgeSeatFailure(error.code, detail);
    if (error instanceof DOMException && error.name === "TimeoutError") return new DOMException(detail, error.name);
    return error instanceof JudgeBudgetExhaustedError ? new JudgeBudgetExhaustedError(detail) : error;
  }

  private endPhase(outcome: "ok" | "failed"): void {
    if (this.phase === undefined) return;
    this.report(`${this.label}: ${this.phase.name} ${outcome} in ${Math.round(this.now() - this.phase.start)} ms`);
    this.phase = undefined;
  }
}

export async function executeRecordedJudgeRound(
  round: JudgeRecordedRound, repoRoot: string, tier: JudgeTier, environment: NodeJS.ProcessEnv,
  now: () => string, options: JudgeExecutionOptions | undefined,
): Promise<ExecutionResult> {
  const revision = round.targetRef.slice(round.targetRef.lastIndexOf("@") + 1);
  const failure = (code: JudgeExecutionFailureCode, message: string, cost = zeroJudgeCost): ExecutionResult =>
    ({ ok: false, code, message: message.trim() ? message : code, cost });
  if (process.platform === "win32") return failure("transport_failed", "Judge execution is unavailable on Windows");
  if (!isAbsolute(repoRoot) || !fullEvidenceRevision.test(revision)) {
    return failure("revision_unavailable", "Expected an absolute checkout and full recorded commit ID");
  }
  if (!options) return failure("transport_failed", "Judge process supervision is unavailable");
  const { signal, gate, unverifiedDrain } = options;
  const evidence = await prepareEvidence(round, repoRoot, revision, options);
  if (!evidence.ok) return failure(evidence.code, evidence.message);
  const prepared = evidence.records;

  if (round.findings.length === 0) {
    return { ok: true, decision: { judgeVersion: judgeVersionFor(tier.identity), judgments: [], recommendations: [] }, cost: zeroJudgeCost };
  }
  let scorer;
  try {
    const findings: JudgeFinding[] = round.findings.map(finding =>
      ({ ...finding, reviewRevision: revision, claimPolarity: "other" }));
    scorer = openJudgeScorer(tier, { environment, signal, gate, unverifiedDrain, route: options.route, deadline: options.deadline,
      ...(options.openTransport ? { openTransport: options.openTransport } : {}) });
    const decision = await judgeFindings(findings, prepared, scorer.scorer, tier.identity, now);
    signal.throwIfAborted();
    return { ok: true, decision: completionDecision(decision), cost: scorer.readCost() };
  } catch (error) {
    const code = error instanceof EvidenceFailedError ? "evidence_failed"
      : error instanceof JudgeBudgetExhaustedError ? "budget_exhausted"
      : error instanceof InvalidScorerOutputError ? "invalid_scorer_output" : "transport_failed";
    return failure(code, messageFor(error), scorer?.readCost());
  }
}

async function prepareEvidence(round: JudgeRecordedRound, repoRoot: string, revision: string, options: JudgeExecutionOptions, supervise?: Parameters<typeof withEvidenceCheckout>[6], makeScratch?: Parameters<typeof withEvidenceCheckout>[7]) {
  const { signal, gate, unverifiedDrain, checkout = withEvidenceCheckout } = options;
  let verified = false;
  try {
    const records = await checkout(repoRoot, revision, signal, gate, unverifiedDrain, async context => {
      await context.verify();
      verified = true;
      const findings = round.findings.map(finding => ({ id: finding.id, anchors: finding.locations.map(locationAnchor) }));
      validateEvidenceBatch(findings);
      if (findings.length === 0) return [];
      return collectEvidenceRecords(await collectEvidence(findings, revision, context));
    }, supervise, makeScratch);
    return { ok: true, records } as const;
  } catch (error) {
    return { ok: false, code: verified ? "evidence_failed" : "revision_unavailable", message: messageFor(error) } as const;
  }
}

const subscriptionCost: JudgeRoundCost = Object.freeze({ costUsd: null, ratedCostUsd: 0, costUnavailable: "Subscription seat" });

type FixtureWork = Parameters<typeof withSubscriptionFixture>[0];
type NativeWork = Omit<Parameters<typeof withNativeSubscriptionSeat>[0], "gate" | "unverifiedDrain" | "executionFinished">;
export type SubscriptionRound = (round: JudgeRecordedRound, repoRoot: string, now: () => string) => Promise<ExecutionResult>;

export type { NativeJudgeLauncher, PooledJudgeLauncher, ClaudeGatewayRoute };
export { codexJudgeIdentity, nativeJudgeIdentity, type CodexGatewayRoute, type NativeCodexLauncher };

type OpenedSeat<Result> = (work: Parameters<typeof withNativeSubscriptionSeat>[0],
  score: Parameters<typeof withNativeSubscriptionSeat<Result>>[3]) => Promise<Result>;

function withPermittedSeat<Result>(permit: PaidReviewPermit, work: NativeWork, judgeVersion: string, findingCount: number,
  open: OpenedSeat<Result>, run: (execute: SubscriptionRound) => Promise<Result>): Promise<Result> {
  if (process.platform === "win32") return Promise.reject(new JudgeSeatFailure("transport_failed", "Judge execution is unavailable on Windows"));
  return permit.supervise((gate, unverifiedDrain, signal, executionFinished) =>
    open({ ...work, gate, unverifiedDrain, executionFinished, signal: AbortSignal.any([work.signal, signal]) },
      (...seat) => run((round, repoRoot, now) => round.findings.length === findingCount
        ? scoreSubscriptionRound(round, repoRoot, now,
          { gate, unverifiedDrain, judgeVersion, ...(work.onPhase ? { onPhase: work.onPhase } : {}) }, ...seat)
        : Promise.resolve(subscriptionFailure("evidence_failed", "Judge finding count changed after preflight")))));
}

export function withQualifiedSubscriptionJudge<Result>(permit: PaidReviewPermit, work: NativeWork,
  launcher: NativeJudgeLauncher, findingCount: number, run: (execute: SubscriptionRound) => Promise<Result>): Promise<Result> {
  return withPermittedSeat(permit, work, nativeJudgeIdentity.judgeVersion, findingCount,
    (permitted, score) => withNativeSubscriptionSeat(permitted, launcher, findingCount, score), run);
}

export function withQualifiedPooledJudge<Result>(permit: PaidReviewPermit, work: NativeWork, launcher: PooledJudgeLauncher,
  route: ClaudeGatewayRoute, findingCount: number, run: (execute: SubscriptionRound) => Promise<Result>,
  seat = withNativePooledSeat<Result>): Promise<Result> {
  return withPermittedSeat(permit, work, nativeJudgeIdentity.judgeVersion, findingCount,
    (permitted, score) => seat(permitted, launcher, route, findingCount, score), run);
}

export function withQualifiedCodexJudge<Result>(permit: PaidReviewPermit, work: NativeWork, launcher: NativeCodexLauncher,
  gateway: CodexGatewayRoute, findingCount: number, diagnostic: (line: string) => void,
  run: (execute: SubscriptionRound) => Promise<Result>, seat = withNativeCodexSeat<Result>): Promise<Result> {
  return withPermittedSeat(permit, work, codexJudgeIdentity.judgeVersion, findingCount,
    (permitted, score) => seat(permitted, launcher, gateway, findingCount, diagnostic, score), run);
}

const subscriptionFailure = (code: JudgeExecutionFailureCode, message: string): ExecutionResult =>
  ({ ok: false, code, message, cost: subscriptionCost });

async function scoreSubscriptionRound(round: JudgeRecordedRound, repoRoot: string, now: () => string,
  work: Pick<FixtureWork, "gate" | "unverifiedDrain" | "onPhase"> & { judgeVersion: string }, ...seat: Parameters<Parameters<typeof withSubscriptionFixture>[2]>): Promise<ExecutionResult> {
  const revision = round.targetRef.slice(round.targetRef.lastIndexOf("@") + 1);
  if (!isAbsolute(repoRoot) || !fullEvidenceRevision.test(revision)) {
    return subscriptionFailure("revision_unavailable", "Expected an absolute checkout and full recorded commit ID");
  }
  const [score, signal, supervise, checkScore, makeScratch] = seat;
  work.onPhase?.("evidence");
  const evidence = await prepareEvidence(round, repoRoot, revision, { ...work, signal }, supervise, makeScratch);
  if (!evidence.ok) throw new JudgeSeatFailure(evidence.code, evidence.message);
  const plan = planSubscriptionFindings(round.findings.map(finding =>
    ({ ...finding, reviewRevision: revision, claimPolarity: "other" })), evidence.records, work.judgeVersion);
  checkScore(plan.scores);
  let scored = 0;
  const decision = await plan.execute(async prompt => {
    work.onPhase?.(`score ${++scored} of ${plan.scores}`);
    return { content: await score(prompt) };
  }, now);
  checkScore(0);
  return { ok: true, decision: completionDecision(decision), cost: subscriptionCost };
}

export async function executeSubscriptionJudgeRound(round: JudgeRecordedRound, repoRoot: string,
  now: () => string, work?: FixtureWork): Promise<ExecutionResult> {
  if (process.platform === "win32") return subscriptionFailure("transport_failed", "Judge execution is unavailable on Windows");
  if (work?.fixture?.kind !== "controlled-fixture") return subscriptionFailure("transport_failed", "Subscription judge isolation is unqualified");
  const revision = round.targetRef.slice(round.targetRef.lastIndexOf("@") + 1);
  if (!isAbsolute(repoRoot) || !fullEvidenceRevision.test(revision)) {
    return subscriptionFailure("revision_unavailable", "Expected an absolute checkout and full recorded commit ID");
  }
  try {
    return await withSubscriptionFixture(work, round.findings.length, (...seat) =>
      scoreSubscriptionRound(round, repoRoot, now, { ...work, judgeVersion: nativeJudgeIdentity.judgeVersion }, ...seat));
  } catch (error) {
    const outcome = error instanceof JudgeSeatFailure ? error : judgeSeatFailureFor(error, work);
    return subscriptionFailure(outcome.code, outcome.message);
  }
}
