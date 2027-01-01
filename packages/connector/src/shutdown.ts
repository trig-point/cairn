import type { RelayClock } from "@cairn/model-relay";

// Ten seconds fits the old process's exit wait (restart.ts:1014), leaves five for replacement startup (config-values.ts:30), and stays below launchd's 20 s ExitTimeOut.
export const SHUTDOWN_HARD_MS = 10_000;
// Key work drains from stop entry; its awaited stage gets at most seven seconds and ends at the cleanup reserve.
export const SHUTDOWN_KEY_DRAIN_MS = 7_000;
const shutdownClock: RelayClock = {
  now: () => performance.now(),
  setTimeout: (callback, milliseconds) => setTimeout(callback, milliseconds),
  clearTimeout: (timer) => clearTimeout(timer as NodeJS.Timeout),
};
export type ShutdownStep = "relay close" | "connector stop" | "operation store close" | "gateway stop" | "codex stop" | "corpus reader" | "agent profile" | "harness stop" | "reset" | "key drain" | "move drain" | "lock release" | "yo adapter stop" | "review listener close" | "review judge drain";

export class ShutdownBudget {
  public readonly pending: Set<ShutdownStep>;
  public readonly failures: unknown[] = [];
  private readonly counts: Map<ShutdownStep, number>;
  private readonly parent: ShutdownBudget | undefined;
  private deadline: number | undefined;
  public readonly clock: RelayClock;
  private readonly diagnostic: (error: unknown) => void;
  public constructor(clock: RelayClock = shutdownClock, diagnostic: (error: unknown) => void = () => undefined, parent?: ShutdownBudget) {
    this.clock = clock;
    this.diagnostic = diagnostic;
    this.parent = parent;
    this.pending = parent?.pending ?? new Set();
    this.counts = parent?.counts ?? new Map<ShutdownStep, number>();
  }

  public scope(): ShutdownBudget { return new ShutdownBudget(this.clock, (error) => this.fail(error), this); }

  public start(): number {
    this.deadline ??= this.parent?.start() ?? this.clock.now() + SHUTDOWN_HARD_MS;
    return this.deadline;
  }

  public fail(error: unknown): void {
    if (this.failures.includes(error)) return;
    this.failures.push(error);
    try { this.diagnostic(error); } catch (failure) { this.failures.push(failure); }
  }

  public attempt(work: () => void): void {
    try { work(); } catch (error) { this.fail(error); }
  }

  public async run(step: ShutdownStep, work: () => void | Promise<void>, cap: number, reserve = 0): Promise<boolean> {
    this.pending.add(step);
    this.counts.set(step, (this.counts.get(step) ?? 0) + 1);
    const finished = () => {
      const count = this.counts.get(step)! - 1;
      this.counts.set(step, count);
      if (count === 0) this.pending.delete(step);
    };
    const milliseconds = Math.max(0, Math.min(cap, this.start() - reserve - this.clock.now()));
    let timer: unknown;
    let timedOut = false;
    const expired = new Promise<boolean>((resolve) => {
      timer = this.clock.setTimeout(() => { timedOut = true; this.fail(new Error(`${step} timed out`)); resolve(false); }, milliseconds);
    });
    const settled = Promise.resolve().then(work).then(() => {
      finished();
      return true;
    }, (error: unknown) => {
      finished();
      if (!timedOut) this.fail(error);
      return false;
    });
    try { return await Promise.race([settled, expired]); }
    finally { this.clock.clearTimeout(timer); }
  }
}
