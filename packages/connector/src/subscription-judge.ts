import { ReviewAdmission, type ReviewAdmissionService } from "@cairn/critic-harness";
import {
  JudgePhaseTimer, nativeJudgeIdentity, withQualifiedSubscriptionJudge,
  type JudgeRoundBudget, type NativeJudgeLauncher, type PlannedSeatWindow, type SubscriptionRound,
} from "@cairn/critic-harness/judge-execution";
import type { SubscriptionJudgeAdmission } from "@cairn/review-store/judge-round";

type SubscriptionSeatRequest = Readonly<{
  judgeRunId: string; count: number; window: PlannedSeatWindow; signal: AbortSignal; onPhase: (phase: string) => void;
}>;
/** Holds the paid permit and the qualified seat for one planned round, then runs the round's work inside it. */
type SubscriptionSeat = <Result>(request: SubscriptionSeatRequest,
  run: (execute: SubscriptionRound, admitted: AbortSignal) => Promise<Result>) => Promise<Result>;
type SubscriptionJudgeOptions = Readonly<{ seat?: SubscriptionSeat; diagnostic?: (line: string) => void }>;

function paidSeat(launcher: NativeJudgeLauncher, service: ReviewAdmissionService): SubscriptionSeat {
  return ({ judgeRunId, count, window, signal, onPhase }, run) =>
    ReviewAdmission.runPaid(service, judgeRunId, "judge-sonnet:claude-cap", window, signal,
      (permit, admitted) => withQualifiedSubscriptionJudge(permit, { ...window, signal: admitted, onPhase },
        launcher, count, execute => run(execute, admitted)));
}

const writeDiagnostic = (line: string) => { process.stderr.write(`${line}\n`); };
const reportsFailure = (result: unknown) => typeof result === "object" && result !== null && "ok" in result && result.ok === false;

export function createSubscriptionJudge(launcher: NativeJudgeLauncher, service: ReviewAdmissionService,
  options: SubscriptionJudgeOptions = {}) {
  const { seat = paidSeat(launcher, service), diagnostic = writeDiagnostic } = options;
  const { account } = launcher;
  const admit = (signal: AbortSignal, budget: JudgeRoundBudget): SubscriptionJudgeAdmission => ({
    ...(account !== undefined && { account }),
    identity: nativeJudgeIdentity,
    settled: id => ReviewAdmission.paidReservationSettled(service, id),
    withSeat: (id, count, run) => {
      const window = budget.plan(count);
      const timer = new JudgePhaseTimer(window.now, `Subscription judge ${id}, ${count} findings`, diagnostic);
      const onPhase = (phase: string) => timer.enter(phase);
      onPhase("paid reserve");
      return seat({ judgeRunId: id, count, window, signal, onPhase }, async (execute, admitted) => {
        const result = await run(execute, admitted, onPhase);
        // No result means the claim got no receipt; that phase stays open and closes as failed.
        // A returned failure (ok: false) fails the phase that produced it; seat cleanup is reported on its own.
        if (result !== undefined) timer.enter("seat cleanup", reportsFailure(result) ? "failed" : "ok");
        return result;
      }).then(result => {
        if (result === undefined) timer.close("failed");
        else timer.close(reportsFailure(result) ? "failed" : "ok", "ok");
        return result;
      },
        (error: unknown) => {
          const explained = timer.explain(error);
          timer.close("failed");
          throw explained;
        });
    },
  });
  // The connector reads the setting before any admission exists, to refuse a paid round.
  return Object.assign(admit, { account });
}
