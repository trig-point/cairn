import { subscriptionJudgeIdentities, type PinnedJudgeIdentity } from "@cairn/critic-harness/judge-identity-node";
import { createHash, randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { MAX_REVIEW_HISTORY_FRAME_BYTES, type ReviewHistoryOperation, type ReviewHistoryResult } from "@cairn/contract/fleet";
import {
  judgeClaimReply, judgePreflightReply, judgeTerminalReceipt, recordedJudgeRoundMatchesKey, subscriptionClaimReply, subscriptionPreflightReply, subscriptionTerminalReceipt,
  type JudgeChoice, type JudgeClaimDetails, type JudgeCompletionDetails, type JudgeFailureDetails,
  type SubscriptionClaimReply, type JudgeSkipDetails, type JudgeTerminalReceipt, type ReviewJudgeRoundResult, type SubscriptionTerminalReceipt,
  judgeCostFields, noJudgeSpend, paidFailureCost, unknownJudgeCost, type JudgeReportedCost,
} from "@cairn/contract/judge-history";
import { judgeRoundInput } from "@cairn/contract/review-history-tools";
import {
  executeRecordedJudgeRound, JudgeBudgetExhaustedError, JudgeRoundTooLargeError, JudgeSeatFailure, resolveJudgeTier, ReviewCapacityUnavailable, zeroJudgeCost, type SubscriptionRound, type JudgeExecutionOptions, type JudgeTier,
} from "@cairn/critic-harness/judge-execution";

export type JudgeHistoryCall = (operation: ReviewHistoryOperation, signal?: AbortSignal) => Promise<ReviewHistoryResult>;
export type ReceiptedJudgeResult = { result: ReviewJudgeRoundResult; receipt: JudgeTerminalReceipt | SubscriptionTerminalReceipt };
export type SubscriptionJudgeResult = ReceiptedJudgeResult | { result: ReviewJudgeRoundResult; receipt?: undefined };

interface SkipInvocation {
  readonly id: string;
  readonly credentialRef: string | undefined;
}

export interface ReviewJudgeRoundOptions {
  readonly createId?: () => string;
  readonly now?: () => string;
  readonly environment?: NodeJS.ProcessEnv;
  readonly execution?: JudgeExecutionOptions;
  readonly callerNodeId?: string;
  readonly skipInvocation?: SkipInvocation;
  /** A paid round names its run after this invocation, so a retry with the same ID reads that run instead of spending again. */
  readonly paidInvocationId?: string;
  readonly onSkipReceipt?: (receipt: JudgeTerminalReceipt) => void;
  /** Receives the data host's receipt for a paid round's completion or failure write. */
  readonly onTerminalReceipt?: (receipt: JudgeTerminalReceipt) => void;
  /** Receives the paid tier the round resolved, so the caller can name what judged it. */
  readonly onTier?: (tier: JudgeTier) => void;
  /** Runs a paid round's execution inside its admission once the claim gives the finding count. */
  readonly admitExecution?: (judgeRunId: string, findings: number,
    run: (execution: JudgeExecutionOptions) => Promise<Execution>) => Promise<Execution>;
  readonly signal?: AbortSignal;
  readonly waitForHistoryRetry?: (milliseconds: number, signal: AbortSignal | undefined, operation: ReviewHistoryOperation) => Promise<void>;
}
const historyRetryDelays = [500, 1_000];
const operatorSkipMessage = "operator requested validity judge skip; findings remain visible and unmodified";

interface JudgeRunFields {
  readonly judgeRunId: string;
  readonly stale: boolean;
  readonly costUsd: number;
  readonly costStatus: "known" | "unknown";
  readonly costUnavailable: string | null;
  readonly message: string;
  readonly recordedAt?: unknown;
  readonly model?: unknown;
  readonly effort?: unknown;
}

/** The store records only these statuses, and never a failed run without its code. */
type JudgeRun = JudgeRunFields & ({ readonly status: "failed"; readonly failureCode: string }
  | { readonly status: "claimed" | "completed" | "skipped"; readonly failureCode?: unknown });

function judgeRunStatus(run: Record<string, unknown>): boolean {
  return run.status === "failed" ? typeof run.failureCode === "string"
    : run.status === "claimed" || run.status === "completed" || run.status === "skipped";
}

type Reply = { readonly ok: true; readonly value: Record<string, unknown> } | { readonly ok: false; readonly code: string; readonly message: string };

type LedgerCost = Pick<JudgeRun, "costUsd" | "costStatus" | "costUnavailable">;
type ExecutionCost = Awaited<ReturnType<typeof executeRecordedJudgeRound>>["cost"];

function ledgerCost(cost: ExecutionCost) {
  return { costUsd: cost.costUsd ?? 0, costStatus: cost.costUsd === null ? "unknown" as const : "known" as const,
    costUnavailable: cost.costUnavailable };
}

/** A cost a receipt or a settled run recorded. */
function recordedCost(cost: LedgerCost): JudgeReportedCost {
  return cost.costStatus === "known" ? { status: "known", usd: cost.costUsd, unavailable: cost.costUnavailable }
    : { status: "unknown", unavailable: cost.costUnavailable };
}

function exposedCost(cost: LedgerCost) {
  return { costUnavailable: cost.costUnavailable, ...judgeCostFields(recordedCost(cost)) };
}

function failed(code: string, message: string, judgeRunId: string | null, cost: JudgeReportedCost): ReviewJudgeRoundResult {
  return { ok: false as const, status: "failed" as const, code, message, judgeRunId, ...judgeCostFields(cost) };
}

/** Until a run settles, a scored round may have spent; a skip never scores. */
function unsettledJudgeCost(skip: boolean | undefined): JudgeReportedCost {
  return skip ? noJudgeSpend : unknownJudgeCost;
}

/** A skip never scores; a scored round's failure reports only what its receipt proves. */
function unsettledFailureCost(scored: boolean, code: string, receipt?: "claim-reply"): JudgeReportedCost {
  return scored ? paidFailureCost(code, receipt) : noJudgeSpend;
}

const unrecordedCost: JudgeReportedCost = { status: "unknown", unavailable: "Judge cost was not recorded" };

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function judgeReply(result: ReviewHistoryResult): Reply {
  switch (result.outcome) {
    case "judge-result": {
      const value = result.result;
      if (!record(value)) return { ok: false, code: "HISTORY_INVALID_REPLY", message: "The review data host sent an invalid judge reply" };
      if (value.ok === true) return { ok: true, value };
      return { ok: false, code: value.ok === false && typeof value.code === "string" ? value.code : "HISTORY_INVALID_REPLY",
        message: typeof value.message === "string" ? value.message : "The review data host refused the judge operation" };
    }
    case "denied": return { ok: false, code: "HISTORY_DENIED", message: `The review data host denied the request: ${result.reason}` };
    case "unavailable": return { ok: false, code: "HISTORY_UNAVAILABLE", message: `Review history is unavailable: ${result.reason}` };
    case "delivery-unconfirmed": return { ok: false, code: "HISTORY_UNCONFIRMED", message: "The review data host did not confirm the request" };
    case "tool-result": return { ok: false, code: "HISTORY_INVALID_REPLY", message: "The review data host sent an invalid judge reply" };
  }
}

function judgeRuns(value: Record<string, unknown>): JudgeRun[] | undefined {
  const runs = value.runs;
  if (!Array.isArray(runs)) return undefined;
  const valid = runs.every((run) => record(run) && typeof run.judgeRunId === "string" && judgeRunStatus(run) &&
    typeof run.stale === "boolean" && typeof run.costUsd === "number" && (run.costStatus === "known" || run.costStatus === "unknown") &&
    (run.costUnavailable === null || typeof run.costUnavailable === "string") && typeof run.message === "string");
  return valid ? runs as JudgeRun[] : undefined;
}

async function readJudgeRuns(callHistory: JudgeHistoryCall, roundKey: string) {
  const reply = judgeReply(await callHistory({ name: "judge.runs", arguments: { roundKey } }));
  if (!reply.ok) return reply;
  const runs = judgeRuns(reply.value);
  return runs === undefined
    ? { ok: false as const, code: "HISTORY_INVALID_REPLY", message: "The review data host sent invalid judge runs" }
    : { ok: true as const, runs };
}

async function routingCounts(callHistory: JudgeHistoryCall, roundKey: string) {
  try {
    const reply = judgeReply(await callHistory({ name: "judge.routing-counts", arguments: { roundKey } }));
    if (!reply.ok) return reply;
    const { published, queued, suppressRecommended } = reply.value;
    const count = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
    if (count(published) && count(queued) && count(suppressRecommended)) {
      return { ok: true as const, published, queued, suppressRecommended };
    }
    return { ok: false as const, code: "HISTORY_INVALID_REPLY", message: "The review data host sent invalid routing counts" };
  } catch {
    return { ok: false as const, code: "HISTORY_UNAVAILABLE", message: "Review history routing counts are unavailable" };
  }
}

function activeJudgeRun(runs: JudgeRun[]): JudgeRun | undefined {
  return runs.find((run) => run.status === "completed") ??
    runs.find((run) => run.status === "claimed" && !run.stale);
}

async function existingResult(callHistory: JudgeHistoryCall, roundKey: string, run: JudgeRun): Promise<ReviewJudgeRoundResult> {
  const result = { ok: true as const, status: "noop" as const, judgeRunId: run.judgeRunId, ...exposedCost(run), message: run.message };
  // A claimed run has not settled what it spends.
  if (run.status === "claimed") return { ...result, ...judgeCostFields(unobservedCost), runStatus: "claimed" };
  const counts = await routingCounts(callHistory, roundKey);
  if (!counts.ok) return failed(counts.code === "HISTORY_INVALID_REPLY" ? counts.code : "persistence_failed",
    counts.message, run.judgeRunId, recordedCost(run));
  return { ...result, runStatus: "completed", published: counts.published, queued: counts.queued, suppressRecommended: counts.suppressRecommended };
}

type TerminalOperation = Extract<ReviewHistoryOperation, { name: "judge.complete" | "judge.fail" | "judge.skip" }>;
type JudgeWrite = TerminalOperation | Extract<ReviewHistoryOperation, { name: "judge.claim" }>;
type JudgePreflight = Extract<ReviewHistoryOperation, { name: "judge.preflight" }>;
type JudgeRead = Extract<ReviewHistoryOperation, { name: "judge.runs" | "judge.routing-counts" }>;
type RetryableHistoryOperation = JudgeWrite | JudgePreflight | JudgeRead;
type HistoryRetryOptions = Pick<ReviewJudgeRoundOptions, "signal" | "waitForHistoryRetry">;
type TerminalResult =
  | { readonly ok: true; readonly receipt: JudgeTerminalReceipt }
  | { readonly ok: false; readonly code: string; readonly message: string; readonly tooLarge?: true };

function retryableRefusal(operation: RetryableHistoryOperation, result: ReviewHistoryResult, code: string): boolean {
  return (result.outcome === "unavailable" && result.reason === "data-host-unavailable") ||
    (operation.name === "judge.preflight" && code === "STORE_BUSY") ||
    (operation.name === "judge.runs" && code === "STORE_ERROR");
}

function skipLeaseRefused(operation: RetryableHistoryOperation, code: string): boolean {
  return operation.name === "judge.skip" && code === "JUDGE_LEASE_NOT_HELD";
}

async function retryHistoryOperation<Receipt>(
  callHistory: JudgeHistoryCall, operation: RetryableHistoryOperation, decode: (value: Record<string, unknown>) => Receipt | undefined,
  options: HistoryRetryOptions,
) {
  if (options.signal?.aborted) {
    return {
      kind: "refused" as const,
      result: { outcome: "unavailable", reason: "data-host-unavailable" } as const,
      reply: { ok: false as const, code: "JUDGE_CANCELLED", message: "The judge operation was cancelled before sending" },
    };
  }
  let uncertain = false;
  let refusal: { result: ReviewHistoryResult; reply: Extract<Reply, { ok: false }> } | undefined;
  const wait = async (milliseconds: number) => {
    try {
      if (options.waitForHistoryRetry !== undefined) await options.waitForHistoryRetry(milliseconds, options.signal, operation);
      else await delay(milliseconds, undefined, { signal: options.signal });
    } catch (error) {
      if (!options.signal?.aborted) throw error;
    }
  };
  for (let attempt = 0; !options.signal?.aborted; attempt++) {
    // A transport error can follow a commit, so each retry must carry the original request.
    let result: ReviewHistoryResult;
    try { result = await callHistory(operation, options.signal); }
    catch { result = { outcome: "delivery-unconfirmed" }; }
    const reply = judgeReply(result);
    if (reply.ok) {
      const receipt = decode(reply.value);
      if (receipt !== undefined) return { kind: "receipt" as const, receipt };
      uncertain = true;
    } else if (result.outcome === "delivery-unconfirmed" || reply.code === "HISTORY_INVALID_REPLY") {
      uncertain = true;
    } else {
      refusal = { result, reply };
      if (!retryableRefusal(operation, result, reply.code)) break;
    }
    const retryDelay = historyRetryDelays[attempt];
    if (retryDelay === undefined || options.signal?.aborted) break;
    await wait(retryDelay);
  }
  // A lease refusal proves the writer found no receipt for this skip.
  if (refusal !== undefined && (!uncertain || skipLeaseRefused(operation, refusal.reply.code))) {
    return { kind: "refused" as const, ...refusal };
  }
  return { kind: "unconfirmed" as const };
}

async function sendTerminal(run: GrantedRound, operation: TerminalOperation,
  status: JudgeTerminalReceipt["status"], expectedCount?: number): Promise<TerminalResult> {
  const tooLarge = { ok: false, code: "persistence_failed", message: "Judge completion exceeds the history request limit", tooLarge: true } as const;
  if (Buffer.byteLength(JSON.stringify(operation)) > MAX_REVIEW_HISTORY_FRAME_BYTES) return tooLarge;
  const result = await retryHistoryOperation(run.callHistory, operation, value => {
    const receipt = judgeTerminalReceipt.safeParse(value);
    if (receipt.success && receipt.data.operationId === operation.operationId && receipt.data.roundKey === run.roundKey &&
        receipt.data.judgeRunId === operation.arguments.judgeRunId && receipt.data.status === status &&
        (receipt.data.status !== "completed" || (receipt.data.judgments === expectedCount && receipt.data.routings === expectedCount))) {
      return receipt.data;
    }
    return undefined;
  }, run.retryOptions);
  if (result.kind === "receipt") return { ok: true, receipt: result.receipt };
  if (result.kind === "refused") {
    if (result.result.outcome === "unavailable" && result.result.reason === "request-too-large") return tooLarge;
    if (skipLeaseRefused(operation, result.reply.code)) {
      return { ok: false, code: result.reply.code, message: "Judge claim is no longer held. Retry with a new request ID." };
    }
    return { ok: false, code: "persistence_failed", message: result.reply.message };
  }
  return { ok: false, code: "JUDGE_TERMINAL_IN_DOUBT", message: "The judge transition may have been recorded" };
}

interface GrantedRound {
  readonly callHistory: JudgeHistoryCall;
  readonly roundKey: string;
  readonly judgeRunId: string;
  readonly claimOperationId: string;
  readonly createId: () => string;
  readonly now: () => string;
  readonly retryOptions: HistoryRetryOptions & Pick<ReviewJudgeRoundOptions, "onSkipReceipt" | "onTerminalReceipt">;
}

function transition(run: GrantedRound, name: TerminalOperation["name"],
  details: JudgeCompletionDetails | JudgeFailureDetails | JudgeSkipDetails): TerminalOperation {
  return { name, operationId: run.createId(), arguments: { judgeRunId: run.judgeRunId, details: { ...details } } };
}

async function finishFailed(run: GrantedRound, code: JudgeFailureDetails["code"], message: string, cost: ExecutionCost) {
  const details: JudgeFailureDetails = { roundKey: run.roundKey, claimOperationId: run.claimOperationId,
    updatedAt: run.now(), code, message: message.slice(0, 1024), ...ledgerCost(cost) };
  const result = await sendTerminal(run, transition(run, "judge.fail", details), "failed");
  if (result.ok) run.retryOptions.onTerminalReceipt?.(result.receipt);
  return result.ok ? failed(code, message, run.judgeRunId, recordedCost(details)) : failed(result.code, result.message, run.judgeRunId, unrecordedCost);
}

type Execution = Awaited<ReturnType<typeof executeRecordedJudgeRound>>;

function completionDetails(run: Pick<GrantedRound, "roundKey" | "claimOperationId" | "judgeRunId" | "now">,
  { decision, cost }: Extract<Execution, { ok: true }>): JudgeCompletionDetails {
  return {
    roundKey: run.roundKey, claimOperationId: run.claimOperationId, updatedAt: run.now(), judgeVersion: decision.judgeVersion, ...ledgerCost(cost),
    routingProvenance: { actor: "cairn-review-loop", operation: "review_judge_round", judgeRunId: run.judgeRunId },
    judgments: decision.judgments.map(judgment => ({ ...judgment, roundKey: run.roundKey, evidenceIds: [...judgment.evidenceIds] })),
    recommendations: [...decision.recommendations],
  };
}

async function finishGranted(run: GrantedRound, execution: Execution): Promise<ReviewJudgeRoundResult> {
  if (!execution.ok) return finishFailed(run, execution.code, execution.message, execution.cost);
  const details = completionDetails(run, execution);
  const result = await sendTerminal(run, transition(run, "judge.complete", details), "completed", details.judgments.length);
  if (!result.ok) {
    if (result.tooLarge) return finishFailed(run, "persistence_failed", result.message, execution.cost);
    return failed(result.code, result.message, run.judgeRunId, unrecordedCost);
  }
  if (result.receipt.status !== "completed") throw new Error("Expected a completed judge receipt");
  run.retryOptions.onTerminalReceipt?.(result.receipt);
  const { published, queued, suppressRecommended } = result.receipt;
  return { ok: true as const, status: "completed" as const, judgeRunId: run.judgeRunId,
    ...exposedCost(details), judgments: result.receipt.judgments, routings: result.receipt.routings,
    published, queued, suppressRecommended };
}

async function finishSkipped(run: GrantedRound, operationId = run.createId(), updatedAt = run.now()): Promise<ReviewJudgeRoundResult> {
  const details: JudgeSkipDetails = { roundKey: run.roundKey, claimOperationId: run.claimOperationId,
    updatedAt, message: operatorSkipMessage, ...ledgerCost(zeroJudgeCost) };
  const operation = { name: "judge.skip", operationId, arguments: { judgeRunId: run.judgeRunId, details } } satisfies TerminalOperation;
  const result = await sendTerminal(run, operation, "skipped");
  // A skip never scores.
  if (!result.ok) return failed(result.code, result.message, run.judgeRunId, noJudgeSpend);
  run.retryOptions.onSkipReceipt?.(result.receipt);
  return { ok: false as const, status: "skipped" as const, reason: "operator_requested" as const, message: operatorSkipMessage,
    judgeRunId: run.judgeRunId, costUsd: 0 as const, costStatus: "known" as const };
}

function deriveJudgeId(callerNodeId: string, invocationId: string) {
  const scope = ["review-judge-skip:v1", callerNodeId, invocationId];
  return (purpose: string, ...payload: (string | null)[]) =>
    createHash("sha256").update(JSON.stringify([...scope, purpose, ...payload])).digest("hex");
}

function skipInvocationIds(callerNodeId: string, invocation: SkipInvocation, repoRoot: string) {
  const deriveId = deriveJudgeId(callerNodeId, invocation.id);
  return {
    judgeRunId: deriveId("run", repoRoot, invocation.credentialRef ?? null),
    claimOperationId: deriveId("judge.claim"),
    skipOperationId: deriveId("judge.skip"),
  };
}

function paidInvocationIds(callerNodeId: string, invocationId: string, repoRoot: string) {
  const deriveId = deriveJudgeId(callerNodeId, invocationId);
  return { judgeRunId: deriveId("paid-run", repoRoot), claimOperationId: deriveId("paid-claim") };
}

function recordedSkipTime(recorded: JudgeRun | undefined): string | undefined {
  const recordedAt = recorded?.recordedAt;
  return typeof recordedAt === "string" && recordedAt.length > 0 ? recordedAt : undefined;
}

async function finishReplayableSkip(run: GrantedRound, operationId: string, previous: JudgeRun | undefined) {
  // The writer stamps the transition and checks the original payload even after the lease is gone.
  let recordedAt = recordedSkipTime(previous);
  if (recordedAt === undefined) {
    const read = { name: "judge.runs", arguments: { roundKey: run.roundKey } } satisfies JudgeRead;
    const result = await retryHistoryOperation(run.callHistory, read, value =>
      recordedSkipTime(judgeRuns(value)?.find(({ judgeRunId }) => judgeRunId === run.judgeRunId)), run.retryOptions);
    if (result.kind !== "receipt") {
      return failed("JUDGE_PREFLIGHT_UNCONFIRMED", "The review data host did not return the recorded skip claim", run.judgeRunId, noJudgeSpend);
    }
    recordedAt = result.receipt;
  }
  return finishSkipped(run, operationId, recordedAt);
}

function prepareClaim(skip: boolean | undefined, environment: NodeJS.ProcessEnv): { details: JudgeClaimDetails; tier?: JudgeTier } {
  if (skip) return { details: { skip: true, model: "operator-skip", effort: "none" } };
  try {
    const tier = resolveJudgeTier(environment);
    return { tier, details: { skip: false, model: tier.identity.model, effort: tier.identity.effort } };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return { details: { skip: false, preflightFailure: { code: "registry_missing", message } } };
  }
}

async function verifyLease(run: GrantedRound, callerNodeId: string | undefined): Promise<boolean> {
  if (callerNodeId === undefined) return false;
  const { roundKey, judgeRunId, claimOperationId } = run;
  const operation = { name: "judge.preflight", arguments: { roundKey, judgeRunId, claimOperationId } } satisfies JudgePreflight;
  const result = await retryHistoryOperation(run.callHistory, operation, value => {
    const lease = judgePreflightReply.safeParse(value);
    return lease.success && lease.data.callerNodeId === callerNodeId && lease.data.roundKey === roundKey &&
      lease.data.judgeRunId === judgeRunId && lease.data.claimOperationId === claimOperationId;
  }, run.retryOptions);
  return result.kind === "receipt" && result.receipt;
}

/** Runs one recorded judge round using the execution node checkout and the injected history port. */
export async function runReviewJudgeRound(
  rawInput: unknown, callHistory: JudgeHistoryCall, options: ReviewJudgeRoundOptions = {},
): Promise<ReviewJudgeRoundResult> {
  const parsed = judgeRoundInput.safeParse(rawInput);
  if (!parsed.success) return failed("BAD_INPUT", parsed.error.message, null, unsettledFailureCost(options.paidInvocationId !== undefined, "BAD_INPUT"));
  const { roundKey, repoRoot, skip } = parsed.data;
  const unsettledCost = unsettledJudgeCost(skip);

  const runsReply = await readJudgeRuns(callHistory, roundKey);
  if (!runsReply.ok) return failed(runsReply.code, runsReply.message, null, unsettledCost);
  const { runs } = runsReply;
  const skipIds = skip && options.skipInvocation !== undefined && options.callerNodeId !== undefined
    ? skipInvocationIds(options.callerNodeId, options.skipInvocation, repoRoot) : undefined;
  const ids = skipIds ?? (!skip && options.paidInvocationId !== undefined && options.callerNodeId !== undefined
    ? paidInvocationIds(options.callerNodeId, options.paidInvocationId, repoRoot) : undefined);
  const previous = ids === undefined ? undefined : runs.find((run) => run.judgeRunId === ids.judgeRunId);
  if (previous !== undefined && !skip) {
    const replay = await replayPaidRun(callHistory, roundKey, previous);
    return replay.result ?? failed("JUDGE_CLAIM_IN_DOUBT", "The judge claim may have been recorded; retry later to read its state",
      previous.judgeRunId, unknownJudgeCost);
  }
  if (previous === undefined) {
    const active = activeJudgeRun(runs);
    if (active !== undefined) return existingResult(callHistory, roundKey, active);
  }

  const createId = options.createId ?? randomUUID;
  const now = options.now ?? (() => new Date().toISOString());
  const judgeRunId = ids?.judgeRunId ?? createId();
  const operationId = ids?.claimOperationId ?? createId();
  const environment = { ...(options.environment ?? process.env) };
  const { details, tier } = prepareClaim(skip, environment);
  const claim = { name: "judge.claim", operationId, arguments: { roundKey, judgeRunId, details } } satisfies JudgeWrite;
  const reply = await retryHistoryOperation(callHistory, claim, value => {
    const parsedGrant = judgeClaimReply.safeParse(value);
    if (!parsedGrant.success || parsedGrant.data.operationId !== operationId) return undefined;
    const grant = parsedGrant.data;
    if (grant.status === "noop") return grant.roundKey === roundKey ? grant : undefined;
    return grant.judgeRunId === judgeRunId && grant.round.roundKey === roundKey && recordedJudgeRoundMatchesKey(grant.round) ? grant : undefined;
  }, options);
  if (reply.kind === "refused") {
    const { code, message } = reply.reply;
    return failed(code, message, null, unsettledFailureCost(!skip, code, "claim-reply"));
  }
  const claimInDoubt = () => failed("JUDGE_CLAIM_IN_DOUBT", "The judge claim may have been recorded; retry later to read its state",
    judgeRunId, unsettledCost);
  if (reply.kind === "unconfirmed") return claimInDoubt();
  const grant = reply.receipt;
  if (grant.status === "noop") return existingResult(callHistory, roundKey, grant.run);
  const run = { callHistory, roundKey, judgeRunId, claimOperationId: operationId, createId, now, retryOptions: options };
  if (skipIds !== undefined) return finishReplayableSkip(run, skipIds.skipOperationId, previous);
  if (!await verifyLease(run, options.callerNodeId)) {
    return failed("JUDGE_PREFLIGHT_UNCONFIRMED", "The review data host did not verify the judge lease", judgeRunId, unsettledCost);
  }
  if (skip) return finishSkipped(run);
  if (!tier) return claimInDoubt();
  options.onTier?.(tier);
  const execute = (execution: JudgeExecutionOptions | undefined) =>
    executeRecordedJudgeRound(grant.round, repoRoot, tier, environment, now, execution);
  const execution = options.admitExecution === undefined ? await execute(options.execution)
    : await options.admitExecution(judgeRunId, grant.round.findings.length, execute).catch(admissionFailure);
  return finishGranted(run, execution);
}

/**
 * What a paid invocation's own run says on a retry. Only a completed run, or a failure that kept its code, is settled;
 * a failure without a code has no result, so the caller reports it as in doubt rather than inventing one.
 */
export type PaidJudgeReplay = Readonly<{ settled: boolean; result?: ReviewJudgeRoundResult; tier?: Readonly<{ model: string; effort: string }> }>;

const unobservedCost: JudgeReportedCost = { status: "unknown", unavailable: "Original judge cost was never observed" };

/** Only what the run recorded: the pool and route are not stored, and today's settings may name another payer. */
function recordedTier({ model, effort }: JudgeRun): Pick<PaidJudgeReplay, "tier"> {
  return typeof model === "string" && typeof effort === "string" ? { tier: { model, effort } } : {};
}

async function replayPaidRun(callHistory: JudgeHistoryCall, roundKey: string, run: JudgeRun): Promise<PaidJudgeReplay> {
  if (run.status === "claimed") {
    return { settled: false, result: run.stale
      ? failed("JUDGE_RUN_STALE", "This operation ID's judge run stopped without settling. Retry with a new operation ID to start a new spend.",
        run.judgeRunId, unobservedCost)
      : await existingResult(callHistory, roundKey, run) };
  }
  if (run.status === "failed") {
    return { settled: true, result: failed(run.failureCode, run.message, run.judgeRunId, recordedCost(run)), ...recordedTier(run) };
  }
  if (run.status !== "completed") return { settled: false };
  const result = await existingResult(callHistory, roundKey, run);
  return result.status === "noop" ? { settled: true, result, ...recordedTier(run) } : { settled: false, result };
}

/** Reads the run this paid invocation already claimed; undefined when it claimed none, so a fresh round may run. */
export async function readPaidJudgeReplay(rawInput: unknown, callHistory: JudgeHistoryCall,
  options: Readonly<{ callerNodeId: string; invocationId: string }>): Promise<PaidJudgeReplay | undefined> {
  const parsed = judgeRoundInput.safeParse(rawInput);
  if (!parsed.success || parsed.data.skip === true) return undefined;
  const { roundKey, repoRoot } = parsed.data;
  const runs = await readJudgeRuns(callHistory, roundKey);
  if (!runs.ok) return { settled: false, result: failed(runs.code, runs.message, null, unknownJudgeCost) };
  const { judgeRunId } = paidInvocationIds(options.callerNodeId, options.invocationId, repoRoot);
  const run = runs.runs.find(candidate => candidate.judgeRunId === judgeRunId);
  return run === undefined ? undefined : replayPaidRun(callHistory, roundKey, run);
}

/** A refused or failed admission is a named failure; only a round too large to plan is known to have spent nothing. */
function admissionFailure(error: unknown): Execution {
  const message = error instanceof Error ? error.message : String(error);
  return error instanceof JudgeRoundTooLargeError
    ? { ok: false, code: "budget_exhausted", message, cost: zeroJudgeCost }
    : { ok: false, code: "transport_failed", message, cost: { costUsd: null, ratedCostUsd: 0, costUnavailable: "Judge admission failed" } };
}

export type SubscriptionJudgeAdmission = {
  /** The account the judge's setting names; the seat checks the login against it before the claim. */
  account?: string;
  /** The judge this seat scores as. */
  identity: PinnedJudgeIdentity;
  withSeat<Result>(judgeRunId: string, count: number,
    work: (execute: SubscriptionRound, signal: AbortSignal, phase?: (name: string) => void) => Promise<Result>): Promise<Result>;
};

/** A machine with several judges; `choose` takes one by the room each has, or throws when none has enough. */
export type SubscriptionJudgeChoice = {
  judges: readonly SubscriptionJudgeAdmission[];
  choose(): Promise<Readonly<{ judge: SubscriptionJudgeAdmission; choice: JudgeChoice }>>;
};

type SubscriptionOptions = HistoryRetryOptions & {
  callerNodeId: string; invocationId: string; admission?: SubscriptionJudgeAdmission | SubscriptionJudgeChoice;
  /** For a machine with no judge: throws once the receipts show that nothing was claimed. */
  refuseUnclaimed?: () => never;
  /** Whether the original run's reservation has ended. Without it no run is settled. */
  settled?: (judgeRunId: string) => Promise<boolean>;
  /** The judge of the run this invocation claimed; never called when the answer is another caller's run. */
  onJudge?: (identity: PinnedJudgeIdentity) => void;
};
type SubscriptionOwner = { roundKey: string; judgeRunId: string; claimOperationId: string };

/** A new claim must name the seat that will score; a recovered one may name any pinned judge. */
function matchesSubscriptionClaim(claim: SubscriptionClaimReply, owner: SubscriptionOwner,
  seat?: PinnedJudgeIdentity): boolean {
  return claim.operationId === owner.claimOperationId && (claim.status === "noop" ? claim.roundKey === owner.roundKey
    : claim.judgeRunId === owner.judgeRunId && claim.round.roundKey === owner.roundKey &&
      claim.identity.judgeVersion === (seat ?? subscriptionJudgeIdentities[claim.identity.role]).judgeVersion &&
      recordedJudgeRoundMatchesKey(claim.round));
}

function completedSubscription(receipt: Extract<SubscriptionTerminalReceipt, { status: "completed" }>,
  cost: Pick<JudgeRun, "costUsd" | "costStatus" | "costUnavailable">): ReceiptedJudgeResult {
  const { judgments, routings, published, queued, suppressRecommended, judgeRunId } = receipt;
  return { receipt, result: { ok: true, status: "completed", judgeRunId, ...exposedCost(cost), judgments, routings,
    published, queued, suppressRecommended } };
}

function seatFailureCode(error: unknown): JudgeSeatFailure["code"] {
  if (error instanceof JudgeSeatFailure) return error.code;
  return error instanceof JudgeBudgetExhaustedError || (error instanceof Error && error.name === "TimeoutError")
    ? "budget_exhausted" : "transport_failed";
}

/** Nothing was claimed or written, so the refusal is the whole outcome. A plain error can quote a path. */
function refusedBeforeClaim(error: unknown, named: (message: string) => string): SubscriptionJudgeResult {
  if (error instanceof JudgeRoundTooLargeError || error instanceof JudgeBudgetExhaustedError || error instanceof ReviewCapacityUnavailable) {
    error.message = named(error.message);
    throw error;
  }
  const code = seatFailureCode(error);
  if (code === "budget_exhausted") throw new JudgeBudgetExhaustedError(named(error instanceof Error ? error.message : code));
  const message = error instanceof JudgeSeatFailure ? error.message : "Subscription judge seat unavailable";
  return { result: failed(code, named(message), null, noJudgeSpend) };
}

const reservationEnded = async (options: SubscriptionOptions, judgeRunId: string): Promise<boolean> =>
  await options.settled?.(judgeRunId).catch(() => false) ?? false;

/** The judge a round already has: its completed or live run decides, and no usage is read for it. */
function recordedJudge(choosing: SubscriptionJudgeChoice, runs: JudgeRun[]): SubscriptionJudgeAdmission | undefined {
  const run = activeJudgeRun(runs);
  if (run === undefined) return undefined;
  const same = choosing.judges.find(judge => judge.identity.model === run.model);
  // A completed round only reads its result back, so any judge serves.
  return same ?? (run.status === "completed" ? choosing.judges[0] : undefined);
}

/** The judge known before any choice is made: none when this machine has several and the round has no run to go on with. */
async function judgeBeforeChoice(callHistory: JudgeHistoryCall, options: SubscriptionOptions,
  configured: SubscriptionJudgeAdmission | SubscriptionJudgeChoice, roundKey: string) {
  if (!("choose" in configured)) return { judge: configured };
  const read = { name: "judge.runs", arguments: { roundKey } } satisfies JudgeRead;
  const runs = await retryHistoryOperation(callHistory, read, judgeRuns, options);
  return runs.kind === "receipt" ? { judge: recordedJudge(configured, runs.receipt) } : undefined;
}

/** Every failure after a choice says which judge was chosen. */
function namingJudge(choice: JudgeChoice | undefined, judge: SubscriptionJudgeAdmission | undefined, message: string): string {
  if (choice === undefined || judge === undefined) return message;
  return `${judge.identity.role === "JUDGE_CODEX" ? "Codex" : "Claude"} judge: ${message}`;
}

async function scoreFreshSubscription(callHistory: JudgeHistoryCall, options: SubscriptionOptions,
  configured: SubscriptionJudgeAdmission | SubscriptionJudgeChoice, ids: SubscriptionIds, repoRoot: string): Promise<SubscriptionJudgeResult | undefined> {
  const { roundKey, judgeRunId, claimOperationId, completeOperationId, failOperationId } = ids;
  const owner = { roundKey, judgeRunId, claimOperationId };
  const readiness = await retryHistoryOperation(callHistory, { name: "judge.preflight",
    arguments: { subscription: 1, check: "readiness", roundKey } }, value => {
    const parsed = subscriptionPreflightReply.safeParse(value);
    return parsed.success && parsed.data.status === "ready" && parsed.data.roundKey === roundKey ? parsed.data : undefined;
  }, options);
  if (readiness.kind !== "receipt") return;
  const now = () => new Date().toISOString();
  let claimSent = false;
  let claimed = false;
  let execution: Execution | Extract<SubscriptionClaimReply, { status: "noop" }> | undefined;
  const known = await judgeBeforeChoice(callHistory, options, configured, roundKey);
  if (known === undefined) return;
  let admission = known.judge;
  let choice: JudgeChoice | undefined;
  const named = (message: string) => namingJudge(choice, admission, message);
  try {
    if (admission === undefined) {
      const chosen = await (configured as SubscriptionJudgeChoice).choose();
      ({ judge: admission, choice } = chosen);
    }
    const judge = admission;
    execution = await judge.withSeat(judgeRunId, readiness.receipt.findingCount, async (execute, signal, phase) => {
      phase?.("claim");
      const operation = { name: "judge.claim", operationId: claimOperationId,
        arguments: { roundKey, judgeRunId, details: { subscription: 1, skip: false,
          ...(judge.account !== undefined && { account: judge.account }),
          ...(judge.identity.role !== "JUDGE_SONNET" && { judge: judge.identity.role }),
          ...(choice !== undefined && { choice }) } } } satisfies JudgeWrite;
      claimSent = true;
      const claim = await retryHistoryOperation(callHistory, operation, value => {
        const parsed = subscriptionClaimReply.safeParse(value);
        return parsed.success && matchesSubscriptionClaim(parsed.data, owner, judge.identity) ? parsed.data : undefined;
      }, { ...options, signal });
      if (claim.kind !== "receipt") return;
      if (claim.receipt.status === "noop") return claim.receipt;
      claimed = true;
      phase?.("grant");
      const live = await retryHistoryOperation(callHistory, { name: "judge.preflight",
        arguments: { subscription: 1, check: "grant", ...owner } }, value => {
        const parsed = subscriptionPreflightReply.safeParse(value);
        if (!parsed.success || parsed.data.status !== "live" || parsed.data.callerNodeId !== options.callerNodeId ||
          parsed.data.roundKey !== roundKey || parsed.data.judgeRunId !== judgeRunId || parsed.data.claimOperationId !== claimOperationId ||
          JSON.stringify(parsed.data.grant) !== JSON.stringify(claim.receipt)) return;
        return parsed.data;
      }, { ...options, signal });
      signal.throwIfAborted();
      if (live.kind !== "receipt") throw new Error("Judge lease could not be verified");
      return execute(live.receipt.grant.round, repoRoot, now);
    });
  } catch (error) {
    if (!claimSent) return refusedBeforeClaim(error, named);
    // A claim sent without a receipt may be stored, so the outcome stays in doubt.
    if (!claimed || !await reservationEnded(options, judgeRunId)) return;
    execution = {
      ok: false, code: seatFailureCode(error),
      message: error instanceof Error && error.message.trim() ? error.message : "Subscription judge could not run",
      cost: { costUsd: null, ratedCostUsd: 0, costUnavailable: "Subscription seat" },
    };
  }
  if (execution === undefined || admission === undefined) return;
  if ("status" in execution) return { result: await existingResult(callHistory, roundKey, execution.run) };
  if (!execution.ok) execution = { ...execution, message: named(execution.message) };
  const common = { roundKey, claimOperationId, updatedAt: now(), subscription: 1 as const, ...ledgerCost(execution.cost) };
  const operation: TerminalOperation = execution.ok
    ? { name: "judge.complete", operationId: completeOperationId, arguments: { judgeRunId,
      details: { ...completionDetails({ ...owner, now }, execution), ...common } } }
    : { name: "judge.fail", operationId: failOperationId, arguments: { judgeRunId,
      details: { ...common, code: execution.code, message: execution.message.slice(0, 1024) } } };
  const written = await retryHistoryOperation(callHistory, operation, value => {
    const parsed = subscriptionTerminalReceipt.safeParse(value);
    if (!parsed.success) return;
    const receipt = parsed.data;
    if (receipt.operationId !== operation.operationId || receipt.judgeRunId !== judgeRunId || receipt.roundKey !== roundKey) return;
    if (execution.ok) return receipt.status === "completed" && receipt.judgments === execution.decision.judgments.length ? receipt : undefined;
    return receipt.status === "failed" ? receipt : undefined;
  }, { ...options, waitForHistoryRetry: () => Promise.resolve() });
  const receipt = written.kind === "receipt" ? written.receipt : (await readSubscriptionReceipts(callHistory, ids, options))?.terminal;
  if (receipt == null || receipt.operationId !== operation.operationId) return;
  options.onJudge?.(admission.identity);
  return receipt.status === "completed" ? completedSubscription(receipt, common)
    : execution.ok ? undefined : { receipt, result: failed(execution.code, execution.message.slice(0, 1024), judgeRunId, recordedCost(common)) };
}

type SubscriptionIds = SubscriptionOwner & { completeOperationId: string; failOperationId: string };

/** Reads the claim and terminal receipts stored under this invocation's own operation IDs. */
async function readSubscriptionReceipts(callHistory: JudgeHistoryCall, ids: SubscriptionIds, options: SubscriptionOptions) {
  const { roundKey, judgeRunId, claimOperationId, completeOperationId, failOperationId } = ids;
  const result = await retryHistoryOperation(callHistory, { name: "judge.preflight",
    arguments: { subscription: 1, check: "receipts", roundKey, judgeRunId, claimOperationId, completeOperationId, failOperationId } }, value => {
    const parsed = subscriptionPreflightReply.safeParse(value);
    if (!parsed.success || parsed.data.status !== "receipts") return;
    const reply = parsed.data;
    if (reply.callerNodeId !== options.callerNodeId || reply.roundKey !== roundKey || reply.judgeRunId !== judgeRunId ||
        reply.claimOperationId !== claimOperationId) return;
    const { claim, terminal } = reply;
    if (claim !== null && !matchesSubscriptionClaim(claim, ids)) return;
    if (claim?.status !== "claimed") return terminal === null ? reply : undefined;
    if (terminal !== null && (terminal.judgeRunId !== judgeRunId || terminal.roundKey !== roundKey ||
        terminal.operationId !== (terminal.status === "completed" ? completeOperationId : failOperationId) ||
        terminal.status === "completed" && terminal.judgments !== claim.round.findings.length)) return;
    return reply;
  }, options);
  return result.kind === "receipt" ? result.receipt : undefined;
}

export async function recoverSubscriptionJudgeRound(
  { roundKey, repoRoot }: { roundKey: string; repoRoot: string }, callHistory: JudgeHistoryCall,
  options: SubscriptionOptions,
): Promise<SubscriptionJudgeResult | undefined> {
  const { callerNodeId, invocationId } = options;
  const deriveId = deriveJudgeId(callerNodeId, invocationId);
  const judgeRunId = deriveId("subscription-run", roundKey, repoRoot);
  const claimOperationId = deriveId("judge.claim");
  const completeOperationId = deriveId("subscription-complete"), failOperationId = deriveId("subscription-fail");
  const ids = { roundKey, judgeRunId, claimOperationId, completeOperationId, failOperationId };
  const readReceipts = () => readSubscriptionReceipts(callHistory, ids, options);
  const original = await readReceipts();
  if (original?.claim === null && original.terminal === null) {
    if (options.admission !== undefined) return scoreFreshSubscription(callHistory, options, options.admission, ids, repoRoot);
    options.refuseUnclaimed?.();
  }
  if (original?.claim?.status === "noop") {
    const current = await readJudgeRuns(callHistory, roundKey);
    if (!current.ok) return;
    const active = activeJudgeRun(current.runs);
    return active === undefined ? undefined : { result: await existingResult(callHistory, roundKey, active) };
  }
  if (original?.claim?.status !== "claimed") return;
  if (original.terminal === null) {
    if (!await reservationEnded(options, judgeRunId)) return;
    // The writer stamps settlement time, so the request can keep a stable retry payload.
    await callHistory({ name: "judge.fail", operationId: failOperationId, arguments: { judgeRunId, details: {
      roundKey, claimOperationId, subscription: 1, settledOrphan: true, updatedAt: new Date(0).toISOString(),
      costUsd: 0, costStatus: "unknown", costUnavailable: "Original judge cost was never observed",
      code: "transport_failed", message: "Original judge execution ended before settlement",
    } } });
  }
  const receipt = original.terminal ?? (await readReceipts())?.terminal;
  if (receipt == null) return;
  const runs = await readJudgeRuns(callHistory, roundKey);
  const stored = runs.ok && runs.runs.find(run => run.judgeRunId === judgeRunId && run.status === receipt.status);
  if (!stored) return;
  options.onJudge?.(subscriptionJudgeIdentities[original.claim.identity.role]);
  if (receipt.status === "failed") {
    return stored.status === "failed" ? { receipt, result: failed(stored.failureCode, stored.message, judgeRunId, recordedCost(stored)) } : undefined;
  }
  return completedSubscription(receipt, stored);
}
