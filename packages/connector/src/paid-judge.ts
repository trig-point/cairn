import { ReviewAdmission, verifyJudgeCredentialHandoff, type ReviewAdmissionService } from "@cairn/critic-harness";
import type { JudgeRoundBudget, JudgeTier } from "@cairn/critic-harness/judge-execution";
import { subscriptionJudgeIdentity } from "@cairn/critic-harness/judge-identity-node";
import type { LocalReviewJudgeRequest, LocalReviewJudgeTier } from "@cairn/contract/fleet";
import type { JudgeHistoryCall, ReviewJudgeRoundOptions } from "@cairn/review-store/judge-round";
import type { JudgeTerminalReceipt } from "@cairn/contract/judge-history";
import { LocalJudgeRefusal } from "./local-review-judge.ts";

type JudgeRoute = ReturnType<typeof verifyJudgeCredentialHandoff>;
type AdmitExecution = NonNullable<ReviewJudgeRoundOptions["admitExecution"]>;

/** What a paid judge round needs on this machine: the owner's verified handoff and a paid admission for its processes. */
export type PaidJudge = Readonly<{
  verify: (reference: string) => JudgeRoute;
  admit: (signal: AbortSignal, budget: JudgeRoundBudget, route: JudgeRoute) => AdmitExecution;
}>;

export function createPaidJudge(stateRoot: string, service: ReviewAdmissionService): PaidJudge {
  return {
    verify: reference => {
      try {
        return verifyJudgeCredentialHandoff(stateRoot, reference);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        throw new LocalJudgeRefusal("credential-unavailable", `Judge credential handoff could not be verified: ${reason}`, { cause: error });
      }
    },
    // Async so a round too large to plan rejects into the runner's named failure instead of throwing past it.
    admit: (signal, budget, route) => async (judgeRunId, findings, run) => {
      const window = budget.plan(findings);
      return ReviewAdmission.runPaid(service, judgeRunId, `judge-paid:${route.kind}`, window, signal, (permit, admitted) =>
        permit.supervise((gate, unverifiedDrain, supervised, executionFinished) =>
          run({ signal: AbortSignal.any([admitted, supervised]), gate, unverifiedDrain, route }).finally(executionFinished)));
    },
  };
}

/**
 * Runs one paid round for a request. A retry whose operation ID already claimed a run answers from that run and never
 * claims or spends again; a fresh round reports its tier and the data host's terminal receipt.
 */
export async function runPaidJudgeRound(request: LocalReviewJudgeRequest, callHistory: JudgeHistoryCall,
  options: ReviewJudgeRoundOptions & { callerNodeId: string; admitExecution: AdmitExecution }) {
  const { readPaidJudgeReplay, runReviewJudgeRound } = await import("@cairn/review-store/judge-round");
  const replay = await readPaidJudgeReplay(request.arguments, callHistory,
    { callerNodeId: options.callerNodeId, invocationId: request.invocationId, ...(options.environment ? { environment: options.environment } : {}) });
  if (replay !== undefined) {
    return replay.result === undefined ? undefined : { result: replay.result, ...(replay.settled ? { replayed: true as const } : {}),
      ...(replay.tier === undefined ? {} : { tier: paidJudgeTier(replay.tier) }) };
  }
  let receipt: JudgeTerminalReceipt | undefined;
  let tier: JudgeTier | undefined;
  const result = await runReviewJudgeRound(request.arguments, callHistory, { ...options, paidInvocationId: request.invocationId,
    onTier: resolved => { tier = resolved; }, onTerminalReceipt: verified => { receipt = verified; } });
  return { result, ...(receipt === undefined ? {} : { receipt }), ...(tier === undefined ? {} : { tier: paidJudgeTier(tier) }) };
}

export function paidJudgeTier(tier: JudgeTier): LocalReviewJudgeTier {
  const { model, effort, pool } = tier.identity;
  return { model, effort, pool, route: tier.route };
}

export const subscriptionJudgeTier: LocalReviewJudgeTier = Object.freeze({
  model: subscriptionJudgeIdentity.model, effort: subscriptionJudgeIdentity.effort, pool: subscriptionJudgeIdentity.pool, route: "subscription",
});
