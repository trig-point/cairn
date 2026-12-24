import { ReviewAdmission, type ReviewAdmissionService } from "@cairn/critic-harness";
import {
  codexJudgeIdentity, JudgePhaseTimer, JudgeSeatFailure, nativeJudgeIdentity, withQualifiedCodexJudge, withQualifiedPooledJudge, withQualifiedSubscriptionJudge,
  type JudgeRoundBudget, type NativeCodexLauncher, type NativeJudgeLauncher, type PlannedSeatWindow, type PooledJudgeLauncher,
  type SubscriptionRound,
} from "@cairn/critic-harness/judge-execution";
import { CLAUDE_ROUTE_STOPPED, CODEX_ROUTE_STOPPED, type ReviewClaudeRoute, type ReviewCodexRoute,
  type ReviewClaudeRouteOptions } from "./model-gateway/launch-route.ts";
import type { SubscriptionJudgeAdmission } from "@cairn/review-store/judge-round";

type SubscriptionSeatRequest = Readonly<{
  judgeRunId: string; count: number; window: PlannedSeatWindow; signal: AbortSignal; onPhase: (phase: string) => void;
}>;
/** Holds the paid permit and the qualified seat for one planned round, then runs the round's work inside it. */
type SubscriptionSeat = <Result>(request: SubscriptionSeatRequest,
  run: (execute: SubscriptionRound, admitted: AbortSignal) => Promise<Result>) => Promise<Result>;
type SubscriptionJudgeOptions = Readonly<{ seat?: SubscriptionSeat; diagnostic?: (line: string) => void }>;

/** Both Sonnet seats draw on this one admission limit. */
const sonnetAdmission = "judge-sonnet:claude-cap";

function paidSeat(launcher: NativeJudgeLauncher, service: ReviewAdmissionService): SubscriptionSeat {
  return ({ judgeRunId, count, window, signal, onPhase }, run) =>
    ReviewAdmission.runPaid(service, judgeRunId, sonnetAdmission, window, signal,
      (permit, admitted) => withQualifiedSubscriptionJudge(permit, { ...window, signal: admitted, onPhase },
        launcher, count, execute => run(execute, admitted)));
}

export const judgeRouteLimitMs = 10_000;
type JudgeRouteOptions = Pick<ReviewClaudeRouteOptions, "signal" | "timeoutMs">;
export type OpenCodexJudgeRoute = (options: JudgeRouteOptions) => Promise<ReviewCodexRoute>;
export type OpenClaudeJudgeRoute = (options: JudgeRouteOptions) => Promise<ReviewClaudeRoute>;
const stoppedReason = { Codex: CODEX_ROUTE_STOPPED, Claude: CLAUDE_ROUTE_STOPPED } as const;

/**
 * Holds a gateway route for one round. It closes after the work, and so after the seat's children have ended,
 * and also when the route finishes binding after the round was stopped.
 * A child whose end could not be confirmed does not close it: the round has failed, and nobody can end that process.
 */
export async function withJudgeRoute<Opened extends Readonly<{ release: () => void }>, Result>(gateway: keyof typeof stoppedReason,
  open: (options: JudgeRouteOptions) => Promise<Opened | Readonly<{ refusal: string }>>,
  window: Pick<PlannedSeatWindow, "now" | "schedule">, signal: AbortSignal, work: (opened: Opened) => Promise<Result>): Promise<Result> {
  const late = new AbortController();
  const cancel = window.schedule(window.now() + judgeRouteLimitMs, () => late.abort());
  let opened: Opened | Readonly<{ refusal: string }>;
  // The opener's own probe limit is set past this one, so a silent gateway is reported as too slow.
  try { opened = await open({ signal: AbortSignal.any([signal, late.signal]), timeoutMs: judgeRouteLimitMs * 2 }); }
  finally { cancel(); }
  const stopped = () => new JudgeSeatFailure("transport_failed", signal.aborted ? stoppedReason[gateway]
    : `The ${gateway} gateway did not answer in time`);
  if ("refusal" in opened) {
    if (signal.aborted || late.signal.aborted) throw stopped();
    throw new JudgeSeatFailure("transport_failed", opened.refusal);
  }
  try {
    if (signal.aborted || late.signal.aborted) throw stopped();
    return await work(opened);
  } finally { opened.release(); }
}

function claudeSeat(launcher: PooledJudgeLauncher, service: ReviewAdmissionService, open: OpenClaudeJudgeRoute): SubscriptionSeat {
  return ({ judgeRunId, count, window, signal, onPhase }, run) =>
    ReviewAdmission.runPaid(service, judgeRunId, sonnetAdmission, window, signal, (permit, admitted) => {
      onPhase("gateway route");
      return withJudgeRoute("Claude", open, window, admitted, ({ env }) => {
        onPhase("seat checks");
        return withQualifiedPooledJudge(permit,
          { ...window, signal: admitted, onPhase }, launcher, { env }, count, execute => run(execute, admitted));
      });
    });
}

function codexSeat(launcher: NativeCodexLauncher, service: ReviewAdmissionService, open: OpenCodexJudgeRoute,
  diagnostic: (line: string) => void): SubscriptionSeat {
  return ({ judgeRunId, count, window, signal, onPhase }, run) =>
    ReviewAdmission.runPaid(service, judgeRunId, "judge-codex:codex-cap", window, signal, (permit, admitted) => {
      onPhase("gateway route");
      return withJudgeRoute("Codex", open, window, admitted, ({ route }) => {
        onPhase("seat checks");
        return withQualifiedCodexJudge(permit,
          { ...window, signal: admitted, onPhase }, launcher, route, count, diagnostic, execute => run(execute, admitted));
      });
    });
}

const writeDiagnostic = (line: string) => { process.stderr.write(`${line}\n`); };
const reportsFailure = (result: unknown) => typeof result === "object" && result !== null && "ok" in result && result.ok === false;

export function createSubscriptionJudge(launcher: NativeJudgeLauncher, service: ReviewAdmissionService,
  options: SubscriptionJudgeOptions = {}) {
  const { seat = paidSeat(launcher, service), diagnostic = writeDiagnostic } = options;
  return judgeOn(nativeJudgeIdentity, launcher.account, seat, service, diagnostic);
}

export function createClaudeJudge(launcher: PooledJudgeLauncher, service: ReviewAdmissionService, open: OpenClaudeJudgeRoute,
  options: SubscriptionJudgeOptions = {}) {
  const { seat = claudeSeat(launcher, service, open), diagnostic = writeDiagnostic } = options;
  // The gateway picks the account, so this judge names none.
  return judgeOn(nativeJudgeIdentity, undefined, seat, service, diagnostic);
}

export function createCodexJudge(launcher: NativeCodexLauncher, service: ReviewAdmissionService, open: OpenCodexJudgeRoute,
  options: SubscriptionJudgeOptions = {}) {
  const { diagnostic = writeDiagnostic, seat = codexSeat(launcher, service, open, diagnostic) } = options;
  // The gateway picks the account, so this judge names none.
  return judgeOn(codexJudgeIdentity, undefined, seat, service, diagnostic);
}

function judgeOn(identity: SubscriptionJudgeAdmission["identity"], account: string | undefined, seat: SubscriptionSeat,
  service: ReviewAdmissionService, diagnostic: (line: string) => void) {
  const admit = (signal: AbortSignal, budget: JudgeRoundBudget): SubscriptionJudgeAdmission => ({
    ...(account !== undefined && { account }),
    identity,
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
