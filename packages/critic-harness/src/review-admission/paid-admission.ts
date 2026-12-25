import { runSeatCli, type CliSeatCapture, type CliSeatCommand, type SeatLaunchRecord, type SeatProcessGate, type SeatProcessWindow, type SignedInReviewResult } from "../seat-cli-process.ts";

export type PaidReviewWindow = SeatProcessWindow;
export type PaidReviewPermit = Readonly<{
  launch(options: CliSeatCommand, capture: CliSeatCapture): Promise<SignedInReviewResult>;
  supervise<Result>(work: (gate: SeatProcessGate, retain: () => void, signal: AbortSignal,
    executionFinished: () => void) => Promise<Result>): Promise<Result>;
}>;

const paidDeadlineError = () => new DOMException("Paid review deadline expired", "TimeoutError");

export function checkPaidReviewTime(window: PaidReviewWindow, signal: AbortSignal): number {
  signal.throwIfAborted();
  const { executeUntil, drainUntil } = window;
  const now = window.now();
  signal.throwIfAborted();
  if (!Number.isFinite(executeUntil) || !Number.isFinite(drainUntil) || !Number.isFinite(now) ||
    executeUntil >= drainUntil || now >= executeUntil) throw paidDeadlineError();
  return executeUntil - now;
}

export async function withPaidReviewPermit<TResult>(window: PaidReviewWindow, cancellation: AbortSignal,
  gate: <TResult>(start: (record: SeatLaunchRecord) => TResult, abandoned: AbortSignal) => Promise<Awaited<TResult>>,
  finish: () => Promise<void>,
  work: (permit: PaidReviewPermit, signal: AbortSignal) => Promise<TResult>): Promise<TResult> {
  const stop = new AbortController();
  const signal = AbortSignal.any([cancellation, stop.signal]);
  let cleanupStarted = false;
  function armDeadline(deadline: number, expire = () => stop.abort(paidDeadlineError())) {
    if (window.schedule) return window.schedule(deadline, expire);
    const timer = setTimeout(expire, Math.min(2_147_483_647, Math.max(0, Math.ceil(deadline - window.now()))));
    return () => clearTimeout(timer);
  }
  let cancelDeadline = armDeadline(window.executeUntil);
  const pending = new Set<Promise<void>>();
  let drained = true;
  function track<Result>(work: Promise<Result>): Promise<Result> {
    const tracked = work.then(() => undefined, () => undefined);
    pending.add(tracked);
    void tracked.then(() => pending.delete(tracked));
    return work;
  }
  // A program that will not end cannot hold the judge past this: its late result is dropped.
  async function waitForPrograms() {
    let overdue = () => {};
    const deadline = new Promise<void>(resolve => { overdue = resolve; });
    const cancel = armDeadline(window.drainDeadline?.() ?? window.drainUntil, () => { drained = false; overdue(); });
    try { await Promise.race([Promise.all(pending), deadline]); }
    finally { cancel(); }
  }
  const permit: PaidReviewPermit = {
    supervise(work) {
      checkPaidReviewTime(window, signal);
      const guarded: SeatProcessGate = start => {
        checkPaidReviewTime(window, signal);
        return gate(start, signal);
      };
      return track(Promise.resolve().then(() => work(guarded, () => { drained = false; }, signal, () => {
        checkPaidReviewTime(window, signal);
        cleanupStarted = true;
        cancelDeadline();
        cancelDeadline = armDeadline(window.drainUntil);
      })));
    },
    async launch(options, capture) {
      checkPaidReviewTime(window, signal);
      let entered = false;
      const launched = runSeatCli(options, signal, capture, start => gate(record => {
        entered = true;
        return start(record);
      }, signal), () => checkPaidReviewTime(window, signal), window);
      return track(launched.then(result => {
        drained &&= result.canRemoveScratch;
        return result;
      }, (error: unknown) => {
        drained &&= !entered;
        throw error;
      }));
    },
  };
  const cancelled = Promise.withResolvers<never>();
  const abort = () => cancelled.reject(signal.reason);
  async function execute() {
    checkPaidReviewTime(window, signal);
    signal.addEventListener("abort", abort, { once: true });
    const result = await Promise.race([cancelled.promise, Promise.resolve().then(() => {
      checkPaidReviewTime(window, signal);
      return work(permit, signal);
    })]);
    signal.throwIfAborted();
    const now = window.now();
    if (!Number.isFinite(now) || now >= (cleanupStarted ? window.drainUntil : window.executeUntil)) throw paidDeadlineError();
    return result;
  }
  let workError: unknown;
  return execute().catch((error: unknown) => { workError = error; throw error; }).finally(async () => {
    cancelDeadline();
    signal.removeEventListener("abort", abort);
    stop.abort();
    await waitForPrograms();
    try { await finish(); }
    catch (error) {
      if (workError === undefined) throw new Error("Paid review drain unverified", { cause: error });
      throw new AggregateError([workError, error], "Paid review drain unverified", { cause: error });
    }
    if (!drained) throw new Error("Paid review drain unverified", { cause: workError });
  });
}
