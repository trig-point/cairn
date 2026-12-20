export type MonotonicClock = () => number;

export type ReobserveBudgetOptions = Readonly<{
  maxReobserves: number;
  windowMs: number;
  clock?: MonotonicClock;
}>;

export type ReobserveVerdict =
  | Readonly<{ kind: "granted"; remaining: number }>
  | Readonly<{ kind: "exhausted"; maxReobserves: number; windowMs: number }>;

/**
 * Bounds how often one session may re-observe. Without it a pane that overflows on every baseline
 * re-observes forever at the daemon's expense, which reads as a working session and is not one.
 */
export class ReobserveBudget {
  private readonly maxReobserves: number;
  private readonly windowMs: number;
  private readonly clock: MonotonicClock;
  private readonly grantedAt: number[] = [];

  public constructor(options: ReobserveBudgetOptions) {
    if (!Number.isSafeInteger(options.maxReobserves) || options.maxReobserves < 1) {
      throw new RangeError(`maxReobserves must be a positive integer, got ${options.maxReobserves}`);
    }
    if (!Number.isSafeInteger(options.windowMs) || options.windowMs < 1) {
      throw new RangeError(`windowMs must be a positive integer, got ${options.windowMs}`);
    }
    this.maxReobserves = options.maxReobserves;
    this.windowMs = options.windowMs;
    this.clock = options.clock ?? (() => Date.now());
  }

  public request(): ReobserveVerdict {
    const now = this.clock();
    this.forget(now);
    if (this.grantedAt.length >= this.maxReobserves) {
      return { kind: "exhausted", maxReobserves: this.maxReobserves, windowMs: this.windowMs };
    }
    this.grantedAt.push(now);
    return { kind: "granted", remaining: this.maxReobserves - this.grantedAt.length };
  }

  public get grantsInWindow(): number {
    this.forget(this.clock());
    return this.grantedAt.length;
  }

  private forget(now: number): void {
    const windowStart = now - this.windowMs;
    while (this.grantedAt.length > 0 && this.grantedAt[0]! <= windowStart) {
      this.grantedAt.shift();
    }
  }
}
