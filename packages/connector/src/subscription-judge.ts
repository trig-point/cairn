import { USAGE_REQUEST_DEADLINE_MS } from "@cairn/contract";
import type { UsageProviderState, UsageSnapshot } from "@cairn/contract/fleet";
import { ReviewAdmission, type ReviewAdmissionService } from "@cairn/critic-harness";
import {
  codexJudgeIdentity, JudgePhaseTimer, JudgeSeatFailure, nativeJudgeIdentity, withQualifiedCodexJudge, withQualifiedPooledJudge, withQualifiedSubscriptionJudge,
  type JudgeRoundBudget, type NativeCodexLauncher, type NativeJudgeLauncher, type PlannedSeatWindow, type PooledJudgeLauncher,
  type SubscriptionRound,
} from "@cairn/critic-harness/judge-execution";
import { CLAUDE_ROUTE_STOPPED, CODEX_ROUTE_STOPPED, type ReviewClaudeRoute, type ReviewCodexRoute,
  type ReviewClaudeRouteOptions } from "./model-gateway/launch-route.ts";
import type { SubscriptionJudgeAdmission, SubscriptionJudgeChoice } from "@cairn/review-store/judge-round";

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

/** A provider with less than this left, in percent, does not start a round. */
export const judgeRoomFloor = 10;

/** The most any measurable account has left, or null when none can be measured. */
function providerRoom(state: UsageProviderState): number | null {
  if (state.status !== "fresh") return null;
  // Codex accounts can report a week and no five-hour window.
  const rooms = state.accounts.flatMap(({ accountState, fiveHour, weekly }) =>
    accountState === "active" && weekly.status === "available" && !weekly.stale &&
    (fiveHour.status === "unavailable" || !fiveHour.stale)
      ? [100 - Math.max(fiveHour.status === "available" ? Math.round(fiveHour.percentUsed) : 0, Math.round(weekly.percentUsed))] : []);
  return rooms.length === 0 ? null : Math.max(...rooms);
}

type SubscriptionAdmit = (signal: AbortSignal, budget: JudgeRoundBudget) => SubscriptionJudgeAdmission;
export type SubscriptionScorer = ((signal: AbortSignal, budget: JudgeRoundBudget) => SubscriptionJudgeAdmission | SubscriptionJudgeChoice) &
  Readonly<{ account: string | undefined }>;
export type ReadJudgeUsage = (signal: AbortSignal) => Promise<UsageSnapshot>;
type ChoosingJudgeOptions = Readonly<{
  schedule?: (milliseconds: number, callback: () => void) => () => void;
  diagnostic?: (line: string) => void;
}>;

const scheduleTimer = (milliseconds: number, callback: () => void) => {
  const timer = setTimeout(callback, milliseconds);
  return () => { clearTimeout(timer); };
};

async function readRooms(readUsage: ReadJudgeUsage, signal: AbortSignal,
  { schedule = scheduleTimer, diagnostic = writeDiagnostic }: ChoosingJudgeOptions) {
  const late = new AbortController();
  const cancel = schedule(USAGE_REQUEST_DEADLINE_MS, () => late.abort());
  try {
    const { providers } = await readUsage(AbortSignal.any([signal, late.signal]));
    signal.throwIfAborted();
    return { claude: providerRoom(providers.claude), codex: providerRoom(providers.codex) };
  } catch (error) {
    if (signal.aborted) throw error;
    // Fixed words only: the cause can name an address or a credential file.
    diagnostic("Review judge choice: account usage could not be read");
    return { claude: null, codex: null };
  } finally { cancel(); }
}

/** Both gateway judges are set: each new round takes the one whose best account has more room; a tie goes to Claude. */
export function createChoosingJudge(claude: SubscriptionAdmit, codex: SubscriptionAdmit, readUsage: ReadJudgeUsage,
  options: ChoosingJudgeOptions = {}): SubscriptionScorer {
  const scorer = (signal: AbortSignal, budget: JudgeRoundBudget): SubscriptionJudgeChoice => {
    const claudeJudge = claude(signal, budget), codexJudge = codex(signal, budget);
    return {
      judges: [claudeJudge, codexJudge],
      choose: async () => {
        const choice = await readRooms(readUsage, signal, options);
        const [claudeRoom, codexRoom] = [choice.claude ?? -1, choice.codex ?? -1];
        if (Math.max(claudeRoom, codexRoom) >= judgeRoomFloor) {
          return { judge: codexRoom > claudeRoom ? codexJudge : claudeJudge, choice };
        }
        const shown = (room: number | null) => room === null ? "unknown" : `${room}%`;
        throw new JudgeSeatFailure("transport_failed", choice.claude === null && choice.codex === null
          ? "Account usage could not be read"
          : `No review judge has room: Claude ${shown(choice.claude)}, Codex ${shown(choice.codex)}`);
      },
    };
  };
  return Object.assign(scorer, { account: undefined });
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
    withSeat: (id, count, run) => {
      const window = budget.plan(count, true);
      const timer = new JudgePhaseTimer(window.now, `Subscription judge ${id}, ${count} findings`, diagnostic);
      const onPhase = (phase: string) => timer.enter(phase);
      onPhase("paid reserve");
      return seat({ judgeRunId: id, count, window, signal, onPhase }, async (execute, admitted) => {
        const result = await run(execute, admitted, onPhase);
        // No result means the claim got no receipt; that phase stays open and closes as failed.
        // A returned failure (ok: false) fails the phase that produced it; seat cleanup is reported on its own.
        if (result !== undefined) timer.enter("seat cleanup", reportsFailure(result) ? "failed" : "ok");
        return result;
      // The last write follows, whether or not the seat ever got as far as a score.
      }).finally(() => window.endStart()).then(result => {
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
