import type { ReviewHistoryOperation } from "@cairn/contract/fleet";
import { JudgeBudgetExhaustedError } from "./judge-scorer.ts";

export type JudgeClock = Readonly<{
  now(): number;
  setTimeout(callback: () => void, delayMilliseconds: number): unknown;
  clearTimeout(timer: unknown): void;
}>;

/** Named shares of one judge round's cap, in the order spent. */
export type JudgeRoundShares = Readonly<{
  /** Claim, lease check, both seat probes and the evidence checkout. */
  qualificationMs: number;
  /** Reserved per finding; a score may use time an earlier score left unspent. */
  scoreMs: number;
  /** Seat process drain and scratch removal. */
  cleanupMs: number;
  /** The terminal write and its retries under one operation ID. */
  settlementMs: number;
  /** Exact receipt and run reads after settlement. */
  readbackMs: number;
  /** A cancel frame for a request the deadline cut off. */
  cancellationMs: number;
  /** Building and delivering the reply to the local caller. */
  replyMs: number;
}>;

export const subscriptionJudgeShares: JudgeRoundShares = Object.freeze({
  qualificationMs: 15_000, scoreMs: 20_000, cleanupMs: 3_000, settlementMs: 2_000,
  readbackMs: 2_000, cancellationMs: 1_000, replyMs: 1_000,
});

export const skipJudgeShares: JudgeRoundShares = Object.freeze({
  qualificationMs: 0, scoreMs: 0, cleanupMs: 0, settlementMs: 0, readbackMs: 0, cancellationMs: 1_000, replyMs: 0,
});

/** The seat's view of a planned round; deadlines are local monotonic timestamps. */
export type PlannedSeatWindow = Readonly<{
  now: () => number;
  executeUntil: number;
  drainUntil: number;
  drainDeadline: () => number;
  launchUntil: (launchesLeft: number) => number;
  endStart: () => void;
  schedule: (deadline: number, callback: () => void) => () => void;
}>;

type Armed = { deadline: number; callback: () => void; handle: unknown };

/** The round needs more than the ceiling at any start time, so it is refused before anything is claimed. */
export class JudgeRoundTooLargeError extends Error {
  override readonly name = "JudgeRoundTooLargeError";
}

/**
 * One round's time, split into named phases and shortened as a whole when the connector stops.
 * The end starts at the ceiling; `plan` pulls it in to what the finding count needs, never below the floor. A round whose
 * start may use spare time is pulled in when that start is over.
 */
export class JudgeRoundBudget {
  private readonly clock: JudgeClock;
  private readonly shares: JudgeRoundShares;
  private readonly ceilingMs: number;
  private readonly ceilingEnd: number;
  private readonly floorEnd: number;
  private end: number;
  private stopAt = Infinity;
  private qualifyUntil: number | undefined;
  private readonly armed = new Set<Armed>();

  constructor(clock: JudgeClock, capMs: number, shares: JudgeRoundShares, floorMs = capMs) {
    this.clock = clock;
    this.shares = shares;
    this.ceilingMs = capMs;
    const start = clock.now();
    this.floorEnd = start + Math.min(floorMs, capMs);
    this.ceilingEnd = start + capMs;
    this.end = this.ceilingEnd;
  }

  private bound(deadline: number): number { return Math.min(deadline, this.stopAt); }
  private beforeEnd(...shares: (keyof JudgeRoundShares)[]): number { return this.beforeOf(this.end, ...shares); }
  private beforeOf(end: number, ...shares: (keyof JudgeRoundShares)[]): number {
    return this.bound(shares.reduce((deadline, share) => deadline - this.shares[share], end));
  }
  get replyUntil(): number { return this.beforeEnd(); }
  get cancelUntil(): number { return this.beforeEnd("replyMs"); }
  get readbackUntil(): number { return this.beforeEnd("replyMs", "cancellationMs"); }
  get settleUntil(): number { return this.beforeEnd("replyMs", "cancellationMs", "readbackMs"); }
  get cleanupUntil(): number { return this.beforeEnd("replyMs", "cancellationMs", "readbackMs", "settlementMs"); }
  get executeUntil(): number { return this.bound(this.end - this.executeReserveMs()); }

  /** The latest moment a history request of this kind may still be outstanding; before `plan`, counted from the floor. */
  historyUntil(operation: ReviewHistoryOperation): number {
    const end = this.qualifyUntil === undefined ? this.floorEnd : this.end;
    const settleUntil = this.beforeOf(end, "replyMs", "cancellationMs", "readbackMs");
    const readbackUntil = this.beforeOf(end, "replyMs", "cancellationMs");
    const admitUntil = this.qualifyUntil === undefined
      ? this.bound(end - this.executeReserveMs() - this.shares.qualificationMs)
      : this.bound(Math.min(this.qualifyUntil, end - this.executeReserveMs()));
    switch (operation.name) {
      case "judge.complete": case "judge.fail": case "judge.skip": return settleUntil;
      case "judge.runs": case "judge.routing-counts": return readbackUntil;
      case "judge.preflight":
        return "check" in operation.arguments && operation.arguments.check === "receipts" ? readbackUntil : admitUntil;
      default: return admitUntil;
    }
  }

  private executeReserveMs(): number {
    const { replyMs, cancellationMs, readbackMs, settlementMs, cleanupMs } = this.shares;
    return replyMs + cancellationMs + readbackMs + settlementMs + cleanupMs;
  }

  /** What the round needs to wind down once stopped: seat drain and one cancel. */
  get stopDrainMs(): number { return this.shares.cleanupMs + this.shares.cancellationMs; }

  /** Aborts when a cancel sent now must give up: after its own share, and never past the cancel phase. */
  cancelSignal(): AbortSignal {
    const controller = new AbortController();
    this.schedule(Math.min(this.clock.now() + this.shares.cancellationMs, this.cancelUntil), () => controller.abort());
    return controller.signal;
  }

  /** A retry pause for a history request, cut short at that request's phase deadline or when the signal aborts. */
  historyRetry(operation: ReviewHistoryOperation, milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return Promise.resolve();
    return new Promise(resolve => {
      const done = () => { stop(); signal?.removeEventListener("abort", done); resolve(); };
      const stop = this.schedule(Math.min(this.clock.now() + milliseconds, this.historyUntil(operation)), done);
      signal?.addEventListener("abort", done, { once: true });
    });
  }

  /** Reserves the round's phases for this many findings, or refuses before anything is claimed. */
  plan(findings: number, startUsesSpare = false): PlannedSeatWindow {
    if (this.qualifyUntil !== undefined || !Number.isSafeInteger(findings) || findings < 0) throw new JudgeBudgetExhaustedError();
    const { qualificationMs, scoreMs } = this.shares;
    const needMs = qualificationMs + findings * scoreMs + this.executeReserveMs();
    if (needMs > this.ceilingMs) throw new JudgeRoundTooLargeError(`A round of ${findings} findings needs ${needMs} ms, over the ${this.ceilingMs} ms ceiling`);
    const planNow = this.clock.now();
    if (planNow + needMs > this.bound(this.ceilingEnd)) throw new JudgeBudgetExhaustedError();
    if (!startUsesSpare) this.end = Math.min(this.ceilingEnd, Math.max(this.floorEnd, planNow + needMs));
    // More launches than findings are still the start.
    const launchUntil = (launchesLeft: number) => this.bound(launchesLeft > findings && this.qualifyUntil !== undefined
      ? this.qualifyUntil : this.end - this.executeReserveMs() - Math.max(0, Math.min(launchesLeft - 1, findings)) * scoreMs);
    this.qualifyUntil = startUsesSpare ? launchUntil(findings + 1) : planNow + qualificationMs;
    this.rearmPast(this.end);
    const executeUntil = () => this.executeUntil;
    const drainUntil = () => this.cleanupUntil;
    return {
      now: () => this.clock.now(),
      // Admission reads these again after the start, which may have pulled the end in.
      get executeUntil() { return executeUntil(); },
      get drainUntil() { return drainUntil(); },
      drainDeadline: () => this.cleanupUntil,
      launchUntil,
      endStart: () => { if (startUsesSpare) this.keepForScores(findings, planNow + needMs); },
      schedule: (deadline, callback) => this.schedule(deadline, callback),
    };
  }

  /** Spare time was the start's: after it the round ends as planned, or later if its scores still need that. */
  private keepForScores(findings: number, plannedEnd: number): void {
    const needMs = findings * this.shares.scoreMs + this.executeReserveMs();
    const executeWas = this.executeUntil;
    this.end = Math.min(this.end, Math.max(this.floorEnd, plannedEnd, this.clock.now() + needMs));
    // Only clamping to the new end would let the execute timer eat the cleanup and answer time.
    for (const armed of [...this.armed]) {
      this.clock.clearTimeout(armed.handle);
      if (armed.deadline === executeWas) armed.deadline = this.executeUntil;
      this.arm(armed);
    }
  }

  schedule(deadline: number, callback: () => void): () => void {
    const armed: Armed = { deadline, callback, handle: undefined };
    this.arm(armed);
    return () => {
      this.armed.delete(armed);
      this.clock.clearTimeout(armed.handle);
    };
  }

  private arm(armed: Armed): void {
    this.armed.add(armed);
    armed.handle = this.clock.setTimeout(() => {
      this.armed.delete(armed);
      armed.callback();
    }, Math.max(0, Math.min(this.bound(armed.deadline), this.end) - this.clock.now()));
  }

  private rearmPast(limit: number): void {
    for (const armed of [...this.armed]) {
      if (armed.deadline <= limit) continue;
      this.clock.clearTimeout(armed.handle);
      this.armed.delete(armed);
      this.arm(armed);
    }
  }

  /** Pulls every phase and every armed timer in to the shutdown deadline. */
  shorten(remainingMs: number): void {
    this.stopAt = Math.min(this.stopAt, this.clock.now() + Math.max(0, remainingMs));
    this.rearmPast(this.stopAt);
  }
}
