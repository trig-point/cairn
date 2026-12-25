import { z } from "zod";

const unicode = z.string().regex(/^[^\p{Surrogate}]*$/u).refine((value) => !value.includes("\0"));
const id = unicode.min(1).max(128).refine((value) => value.trim() !== "");
const roundKey = unicode.min(1);
const count = z.number().int().nonnegative();
const roundIdentity = z.tuple([z.string(), z.string(), z.string()]);
const cost = {
  costUsd: z.number().nonnegative(),
  costStatus: z.enum(["known", "unknown"]),
  costUnavailable: z.string().nullable(),
};
const routingCounts = { published: count, queued: count, suppressRecommended: count };

const recordedRound = z.strictObject({
  roundKey,
  targetRef: z.string(),
  findings: z.array(z.strictObject({
    id: z.string().min(1),
    summary: z.string(),
    severity: z.enum(["high", "medium", "low"]),
    locations: z.array(z.string()),
  })),
});

const claimed = z.object({ ok: z.literal(true), status: z.literal("claimed"), operationId: id, judgeRunId: id, round: recordedRound });
const claimNoop = z.object({ ok: z.literal(true), status: z.literal("noop"), operationId: id, roundKey, run: z.strictObject({
  judgeRunId: id, status: z.enum(["claimed", "completed"]), stale: z.literal(false), message: z.string(), ...cost,
}) });
const legacyReceipt = z.custom<unknown>(value => !(value && typeof value === "object" && "subscription" in value));
const subscription = { subscription: z.literal(1) };
export const judgeClaimReply = legacyReceipt.pipe(z.discriminatedUnion("status", [claimed, claimNoop]));

const terminalSuccess = { operationId: id, judgeRunId: id, roundKey };
const completed = z.object({
  ok: z.literal(true), status: z.literal("completed"), ...terminalSuccess, judgments: count, routings: count, ...routingCounts,
});
function matchingCounts(receipt: z.infer<typeof completed>): boolean {
  return receipt.judgments === receipt.routings &&
    receipt.published + receipt.queued + receipt.suppressRecommended === receipt.routings;
}
const failed = z.object({ ok: z.literal(true), status: z.literal("failed"), ...terminalSuccess });
export const judgeTerminalReceipt = legacyReceipt.pipe(z.discriminatedUnion("status", [
  completed.refine(matchingCounts),
  z.object({ ok: z.literal(true), status: z.enum(["failed", "skipped"]), ...terminalSuccess }),
]));

const judgeVersions = { judgeVersion: id, rulesetVersion: z.literal("validity-rules:v2") };
const subscriptionIdentity = z.discriminatedUnion("role", [
  z.strictObject({ role: z.literal("JUDGE_SONNET"), model: z.enum(["claude-sonnet-5-5", "claude-sonnet-5-6"]),
    effort: z.literal("high"), pool: z.literal("claude-cap"), ...judgeVersions }),
  z.strictObject({ role: z.literal("JUDGE_CODEX"), model: z.literal("gpt-6.2-sol"),
    effort: z.literal("high"), pool: z.literal("codex-cap"), ...judgeVersions }),
]);
const subscriptionGrant = z.strictObject({ ...claimed.shape, ...subscription, identity: subscriptionIdentity });
export const subscriptionClaimReply = z.discriminatedUnion("status", [
  subscriptionGrant,
  z.strictObject({ ...claimNoop.shape, ...subscription }),
]);
export const subscriptionTerminalReceipt = z.discriminatedUnion("status", [
  z.strictObject({ ...completed.shape, ...subscription }).refine(matchingCounts),
  z.strictObject({ ...failed.shape, ...subscription }),
]);
export type SubscriptionClaimReply = z.infer<typeof subscriptionClaimReply>;
export type SubscriptionTerminalReceipt = z.infer<typeof subscriptionTerminalReceipt>;

export type JudgeRecordedRound = z.infer<typeof recordedRound>;
export type JudgeClaimReply = z.infer<typeof judgeClaimReply>;
export type JudgeTerminalReceipt = z.infer<typeof judgeTerminalReceipt>;

export function recordedJudgeRoundMatchesKey(round: JudgeRecordedRound): boolean {
  try {
    const identity = roundIdentity.safeParse(JSON.parse(round.roundKey));
    return identity.success && identity.data[2] === round.targetRef;
  } catch {
    return false;
  }
}
const label = unicode.min(1).max(256);
const legacyClaimDetails = z.union([
  z.strictObject({ skip: z.literal(true), model: z.literal("operator-skip"), effort: z.literal("none") }),
  z.strictObject({ skip: z.literal(false), model: label, effort: label }),
  z.strictObject({ skip: z.literal(false), preflightFailure: z.strictObject({ code: z.literal("registry_missing"), message: z.string() }) }),
]);
export type JudgeClaimDetails = z.infer<typeof legacyClaimDetails>;

export const judgeGrantTooLarge = "JUDGE_GRANT_TOO_LARGE";

export type JudgeExecutionFailureCode =
  | "revision_unavailable" | "evidence_failed" | "budget_exhausted" | "transport_failed" | "invalid_scorer_output";

const owner = { roundKey, judgeRunId: id, claimOperationId: id };
export const judgeOwner = z.strictObject(owner);
export const judgePreflightReply = z.strictObject({ ok: z.literal(true), status: z.literal("live"), callerNodeId: id, ...owner });
const subscriptionPreflight = z.discriminatedUnion("check", [
  z.strictObject({ ...subscription, check: z.literal("readiness"), roundKey }),
  z.strictObject({ ...subscription, check: z.literal("grant"), ...owner }),
  z.strictObject({ ...subscription, check: z.literal("receipts"), ...owner, completeOperationId: id, failOperationId: id })
    .refine(({ claimOperationId, completeOperationId, failOperationId }) =>
      new Set([claimOperationId, completeOperationId, failOperationId]).size === 3),
]);
export const judgePreflightInput = z.union([judgeOwner, subscriptionPreflight]);
const subscriptionBound = { ok: z.literal(true), ...subscription, callerNodeId: id, ...owner };
export const subscriptionPreflightReply = z.discriminatedUnion("status", [
  z.strictObject({ ok: z.literal(true), ...subscription, status: z.literal("ready"), roundKey, findingCount: count }),
  z.strictObject({ ...subscriptionBound, status: z.literal("live"), grant: subscriptionGrant }),
  z.strictObject({ ...subscriptionBound, status: z.literal("receipts"),
    claim: subscriptionClaimReply.nullable(), terminal: subscriptionTerminalReceipt.nullable() }),
]);
export type SubscriptionPreflight = z.infer<typeof subscriptionPreflight>;
const transition = { roundKey, claimOperationId: id, updatedAt: z.string(), ...cost };
const terminalMessage = z.string().min(1).max(1024).refine((value) => value.trim() !== "");
const route = z.enum(["publish", "queue"]);
const findingVersion = { findingId: z.string().min(1), judgeVersion: label, rulesetVersion: label };
const completion = z.strictObject({ ...transition, judgeVersion: label,
  routingProvenance: z.strictObject({ actor: z.literal("cairn-review-loop"), operation: z.literal("review_judge_round"), judgeRunId: id }),
  judgments: z.array(z.strictObject({ ...findingVersion, roundKey, reasoning: z.string(), confidence: z.number().min(0).max(1),
    rank: count, route, reason: z.string(), evidenceIds: z.array(id), recordedAt: z.string() })),
  recommendations: z.array(z.strictObject({ ...findingVersion, recommendedRoute: route })),
});
const failure = z.strictObject({ ...transition, code: z.enum([
  "revision_unavailable", "evidence_failed", "budget_exhausted", "transport_failed", "invalid_scorer_output", "persistence_failed",
]), message: terminalMessage });
const skip = z.strictObject({ ...transition, message: terminalMessage });
const room = z.int().min(0).max(100).nullable();
/** What each provider had left when this machine picked the round's judge; null where nothing could be measured. */
const judgeChoice = z.strictObject({ claude: room, codex: room });
export type JudgeChoice = z.infer<typeof judgeChoice>;

const claimArguments = z.strictObject({ roundKey, judgeRunId: id, details: z.union([legacyClaimDetails, z.strictObject({ skip: z.literal(false), ...subscription, account: label.optional(),
  /** Absent means the Sonnet judge, so its claim keeps the digest it has always had. */
  judge: z.literal("JUDGE_CODEX").optional(), choice: judgeChoice.optional() })]) });

export const judgeWriteRequest = z.discriminatedUnion("name", [
  z.strictObject({ name: z.literal("judge.claim"), operationId: id, arguments: claimArguments }),
  z.strictObject({ name: z.literal("judge.complete"), operationId: id, arguments: z.strictObject({ judgeRunId: id, details: z.union([completion, completion.extend(subscription)]) }) }),
  z.strictObject({ name: z.literal("judge.fail"), operationId: id, arguments: z.strictObject({ judgeRunId: id, details: z.union([failure, failure.extend({ ...subscription, settledOrphan: z.literal(true).optional() })]) }) }),
  z.strictObject({ name: z.literal("judge.skip"), operationId: id, arguments: z.strictObject({ judgeRunId: id, details: skip }) }),
]);

export type JudgeWriteRequest = z.infer<typeof judgeWriteRequest>;
export type JudgeOwner = z.infer<typeof judgeOwner>;
export type JudgePreflightReply = z.infer<typeof judgePreflightReply>;
export type JudgeFailureDetails = z.infer<typeof failure>;
export type JudgeSkipDetails = z.infer<typeof skip>;
export type JudgeCompletionDetails = z.infer<typeof completion>;

const publicCost = { ...cost, costUsd: cost.costUsd.nullable(), costUnavailable: cost.costUnavailable.optional() };
const publicRunId = z.string();
const noop = { ok: z.literal(true), status: z.literal("noop"), judgeRunId: publicRunId, message: z.string(), ...publicCost };

/**
 * The cost a judge result reports. It is known only when a receipt or a settled run recorded it, or when nothing was
 * claimed so nothing could be spent; anything that may have run after a claim without settling is unknown.
 */
export type JudgeReportedCost =
  | { readonly status: "known"; readonly usd: number; readonly unavailable?: string | null }
  | { readonly status: "unknown"; readonly unavailable?: string | null };

/** Nothing was claimed, so nothing was spent. */
export const noJudgeSpend: JudgeReportedCost = Object.freeze({ status: "known", usd: 0 });
export const unknownJudgeCost: JudgeReportedCost = Object.freeze({ status: "unknown" });

/**
 * Claim refusals the data host returns only after its operation ledger found no claim under the operation ID. A paid
 * claim's operation ID comes from the caller and invocation ID, not the round, so the invocation claimed no run anywhere.
 */
const claimRefusalsAfterLedger: ReadonlySet<string> = new Set(["registry_missing", "JUDGE_ROUND_NOT_FOUND", judgeGrantTooLarge]);

/**
 * The cost of a paid failure that no settled run or terminal receipt recorded. An earlier request under the same
 * operation ID may have spent, so the cost is unknown unless the receipt is the data host's reply to this claim with
 * a code from claimRefusalsAfterLedger; that proves 0. A refusal code added later is unknown until it is listed.
 */
export function paidFailureCost(code: string, receipt: "claim-reply" | undefined): JudgeReportedCost {
  return receipt === "claim-reply" && claimRefusalsAfterLedger.has(code) ? noJudgeSpend : unknownJudgeCost;
}

/** The result fields for a reported cost; an unknown cost has no amount. */
export function judgeCostFields(cost: JudgeReportedCost) {
  return { costUsd: cost.status === "known" ? cost.usd : null, costStatus: cost.status,
    ...(cost.unavailable === undefined ? {} : { costUnavailable: cost.unavailable }) };
}

export const reviewJudgeRoundResult = z.union([
  z.strictObject({ ok: z.literal(true), status: z.literal("completed"), judgeRunId: publicRunId, judgments: count, routings: count,
    ...publicCost, ...routingCounts, runStatus: z.never().optional() }),
  z.strictObject({ ...noop, runStatus: z.literal("claimed") }),
  z.strictObject({ ...noop, ...routingCounts, runStatus: z.literal("completed") }),
  z.strictObject({ ok: z.literal(false), status: z.literal("skipped"), judgeRunId: publicRunId, reason: z.literal("operator_requested"),
    message: z.string(), costUsd: z.literal(0), costStatus: z.literal("known"), runStatus: z.never().optional() }),
  z.strictObject({ ok: z.literal(false), status: z.literal("failed"), judgeRunId: publicRunId.nullable(), code: z.string(),
    message: z.string(), ...publicCost }),
]);

export type ReviewJudgeRoundResult = z.infer<typeof reviewJudgeRoundResult>;
