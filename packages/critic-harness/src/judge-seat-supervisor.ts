import { mkdtempSync, realpathSync, renameSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { SeatOutcome } from "@cairn/contract/review-panel";
import type { JudgeExecutionFailureCode } from "@cairn/contract/judge-history";
import { JudgeBudgetExhaustedError } from "./judge-scorer.ts";
import { runSeatCli, type CliSeatCapture, type CliSeatCommand, type SeatProcessGate, type SeatProcessWindow } from "./seat-cli-process.ts";
import { InvalidScorerOutputError } from "./validity-judge.ts";

interface JudgeSeatWindow extends SeatProcessWindow {
  readonly signal: AbortSignal;
  /** Deadline for the next launch when this many remain; later launches keep their reserve. */
  readonly launchUntil: (launchesLeft: number) => number;
  readonly schedule: NonNullable<SeatProcessWindow["schedule"]>;
  readonly gate: SeatProcessGate;
  readonly unverifiedDrain: (path?: string) => void;
  readonly executionFinished?: () => void;
  readonly scratchCleanupFailed?: (path: string) => void;
}

export class JudgeSeatFailure extends Error {
  readonly code: JudgeExecutionFailureCode;

  constructor(code: JudgeExecutionFailureCode, message: string) {
    super(message.trim() ? message : code);
    this.code = code;
  }
}

/** Another run holds the machine's review slots: a seat failure that a later retry can clear. */
export class ReviewCapacityUnavailable extends JudgeSeatFailure {
  constructor() {
    super("transport_failed", "Review capacity unavailable");
  }
}

function launchCutoff(work: JudgeSeatWindow, launches: number): number {
  return launches > 0 ? Math.min(work.executeUntil, work.launchUntil(launches)) : work.executeUntil;
}

function hasSubscriptionTime(work: JudgeSeatWindow, launches: number): boolean {
  const cutoff = launchCutoff(work, launches);
  return !work.signal.aborted && Number.isSafeInteger(launches) && launches >= 0 && Number.isFinite(cutoff) &&
    Number.isFinite(work.drainUntil) && work.drainUntil > work.executeUntil && work.now() < cutoff;
}

export function requireSubscriptionTime(work: JudgeSeatWindow, launches: number): void {
  if (!hasSubscriptionTime(work, launches)) throw new JudgeBudgetExhaustedError();
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error("Subscription judge operation stopped", { cause: error });
}

function untilAbort<Result>(promise: Promise<Result>, signal: AbortSignal): Promise<Result> {
  return new Promise((resolve, reject) => {
    const abort = () => { signal.removeEventListener("abort", abort); reject(asError(signal.reason)); };
    signal.addEventListener("abort", abort, { once: true });
    if (signal.aborted) abort();
    const detach = () => signal.removeEventListener("abort", abort);
    void promise.then(value => { detach(); resolve(value); }, error => { detach(); reject(asError(error)); });
  });
}

function gateFailure(error: unknown): Error {
  return error instanceof Error && ["AbortError", "TimeoutError"].includes(error.name)
    ? new JudgeBudgetExhaustedError() : asError(error);
}

const precedence = ["budget_exhausted", "transport_failed", "invalid_scorer_output",
  "evidence_failed", "revision_unavailable"] as const;

export function classifyJudgeSeatFailures(failures: ReadonlyMap<JudgeExecutionFailureCode, JudgeSeatFailure>): JudgeSeatFailure | undefined {
  for (const code of precedence) {
    const failure = failures.get(code);
    if (failure) return failure;
  }
  return undefined;
}

export function judgeSeatFailureFor(error: unknown, work: JudgeSeatWindow, launches = 0): JudgeSeatFailure {
  if (!hasSubscriptionTime(work, launches) || error instanceof JudgeBudgetExhaustedError) {
    return new JudgeSeatFailure("budget_exhausted", "budget_exhausted");
  }
  if (error instanceof JudgeSeatFailure) return error;
  if (error instanceof InvalidScorerOutputError) return new JudgeSeatFailure("invalid_scorer_output", error.message);
  return new JudgeSeatFailure("transport_failed", "Subscription judge seat unavailable");
}

export function superviseJudgeSeat(work: JudgeSeatWindow, remainingLaunches: () => number) {
  const controller = new AbortController();
  const budget = new JudgeBudgetExhaustedError();
  const signal = AbortSignal.any([work.signal, controller.signal]);
  const generation = Symbol();
  let active: symbol | undefined = generation;
  const scratch = new Set<string>();
  const children = new Set<Promise<unknown>>();
  const failures = new Map<JudgeExecutionFailureCode, JudgeSeatFailure>();
  let unverified = false;
  let executing = true;
  const cancel = work.schedule(work.executeUntil, () => { note(budget); controller.abort(budget); });

  function note(error: unknown, cleaningScratch = false): JudgeSeatFailure {
    const failure = cleaningScratch && !(error instanceof JudgeBudgetExhaustedError)
      ? new JudgeSeatFailure("transport_failed", "Subscription judge scratch cleanup failed")
      : judgeSeatFailureFor(error, work, remainingLaunches());
    if (!failures.has(failure.code)) failures.set(failure.code, failure);
    return failure;
  }

  const drainDeadline = () => work.drainDeadline?.() ?? work.drainUntil;

  function authorize(token: symbol, action: "execute" | "cleanup", cutoff = work.executeUntil,
    cancellation = signal, launches = 0): void {
    if (token !== active || work.now() >= (action === "cleanup" ? drainDeadline() : cutoff)) throw budget;
    if (action === "execute") {
      if (cancellation.aborted) throw asError(cancellation.reason);
      if (!executing) throw budget;
      requireSubscriptionTime(work, launches);
    }
  }

  async function admitted(options: CliSeatCommand, capture: CliSeatCapture, launches: number,
    role: "preparation" | "seat", cancellation: AbortSignal, qualify?: () => void): Promise<SeatOutcome> {
    authorize(generation, "execute", work.executeUntil, cancellation, launches);
    const cutoff = launchCutoff(work, launches);
    const local = new AbortController();
    const childSignal = AbortSignal.any([signal, cancellation, local.signal]);
    const stop = work.schedule(cutoff, () => local.abort(budget));
    const permit = Promise.withResolvers<Parameters<Parameters<SeatProcessGate>[0]>[0]>();
    const lifetime = Promise.withResolvers<void>();
    const check = (reserved = 0) => authorize(generation, "execute", cutoff, childSignal, reserved);
    let accepting = true;
    let supplied = false;
    const admission = Promise.resolve().then(() => work.gate(record => {
      if (!accepting || supplied || childSignal.aborted) {
        if (record.paid) record(0, null);
        else record(undefined);
        return;
      }
      supplied = true;
      permit.resolve(record);
      return lifetime.promise;
    }, role)).then(() => {
      if (!supplied) throw new Error("Admission completed without a permit");
    }).catch(error => {
      const failure = gateFailure(error);
      if (accepting) controller.abort(note(failure));
      throw failure;
    });
    void admission.catch(() => {});
    try {
      const record = await untilAbort(permit.promise, childSignal);
      let recorded = false;
      let handedOff = false;
      try {
        check(launches);
        const window = { ...work, executeUntil: cutoff };
        handedOff = true;
        const result = await runSeatCli(options, childSignal, capture, undefined,
          () => { check(launches); qualify?.(); check(launches); }, window, true, record.paid ? record : Object.assign((pid: number | undefined, holder?: string | null) => {
            recorded = true;
            record(pid, holder);
          }, { ended: record.ended }));
        if (!result.canRemoveScratch) { unverified = true; note(budget); controller.abort(budget); }
        lifetime.resolve();
        check();
        await untilAbort(admission, childSignal);
        check();
        if (result.outcome.status === "harness_error") throw new JudgeSeatFailure("transport_failed", result.outcome.reason);
        return result.outcome;
      } finally {
        if (record.paid) {
          if (!handedOff) record(0, null);
        } else if (!recorded) record(undefined);
      }
    } catch (error) {
      const failure = note(error);
      if (failure.code === "budget_exhausted") controller.abort(failure);
      throw failure;
    } finally {
      accepting = false;
      lifetime.resolve();
      stop();
    }
  }

  function run(...args: Parameters<typeof admitted>) {
    const child = admitted(...args);
    children.add(child);
    const settled = () => children.delete(child);
    void child.then(settled, settled);
    return child;
  }

  function makeScratch(prefix: string): string {
    authorize(generation, "execute");
    const path = mkdtempSync(join(realpathSync(tmpdir()), prefix));
    scratch.add(path);
    return path;
  }

  function scratchFailure(error: unknown, path: string): void {
    note(error, true);
    if (unverified) work.unverifiedDrain(path);
    else work.scratchCleanupFailed?.(path);
  }

  function retire(path: string): string | undefined {
    let retained = path;
    try {
      if (unverified) throw budget;
      authorize(generation, "cleanup");
      const retired = path + ".retired";
      renameSync(path, retired);
      retained = retired;
      authorize(generation, "cleanup");
      return retired;
    } catch (error) {
      scratchFailure(error, retained);
      return undefined;
    }
  }

  async function finish<Result>(execute: () => Promise<Result>): Promise<Result> {
    let decision: { value: Result } | undefined;
    try {
      decision = { value: await untilAbort(Promise.resolve().then(execute), signal) };
      authorize(generation, "execute");
      work.executionFinished?.();
    } catch (error) {
      note(error);
      controller.abort(error);
    }
    executing = false;
    cancel();
    try {
      await Promise.allSettled(children);
      if (scratch.size === 0) {
        try { authorize(generation, "cleanup"); }
        catch (error) { note(error); }
      }
      const retired = [...scratch].flatMap(path => retire(path) ?? []);
      if (retired.length > 0) {
        const cleanup = new AbortController();
        const stopCleanup = work.schedule(drainDeadline(), () => cleanup.abort(budget));
        try {
          await Promise.all(retired.map(async path => {
            try { await untilAbort(rm(path, { recursive: true }), cleanup.signal); }
            catch (error) { scratchFailure(error, path); }
          }));
          authorize(generation, "cleanup");
        } catch (error) { note(error); }
        finally { stopCleanup(); }
      }
      const failure = classifyJudgeSeatFailures(failures);
      if (failure) throw failure;
      if (!decision) throw new JudgeSeatFailure("transport_failed", "Subscription judge decision missing");
      return decision.value;
    } finally {
      active = undefined;
    }
  }

  return { signal, run, makeScratch, finish, checkScore: (launches: number) => authorize(generation, "execute", work.executeUntil, signal, launches) };
}
