/** Closed list of host work sections so no prompt text, person name, key, or query value can enter a record. */
export type StallSection = "board-pass" | "agent-list" | "agent-db-read" | "backup" | "review-store-read" | "tracked-work-page";
type RecordedStallSection = StallSection | "unnamed";
type StallCause = "busy" | "low processor use";

export const UNNAMED_SECTION = "unnamed";
/** The length counts from the start of the poll, so a standstill up to one interval shorter than the threshold is recorded too; one interval is the accuracy. */
export const EVENT_LOOP_LAG_THRESHOLD_MS = 2_000;
const EVENT_LOOP_WATCH_INTERVAL_MS = 100;
export const EVENT_LOOP_RATE_LIMIT_MS = 60_000;
const EVENT_LOOP_BUSY_CPU_RATIO = 0.25;

export type EventLoopClock = Readonly<{
  now(): number;
  setTimeout(callback: () => void, delayMilliseconds: number): unknown;
  clearTimeout(timer: unknown): void;
}>;

export type EventLoopLagRecord = Readonly<{
  event: "event-loop-lag";
  startedAt: string;
  startedAtMs: number;
  durationMs: number;
  cpuMs: number;
  cause: StallCause;
  section: RecordedStallSection;
  suppressedCount: number;
}>;

export type StallSectionTracker = Readonly<{
  run<TResult>(section: StallSection, work: () => TResult): TResult;
  activeSection(): StallSection | undefined;
  takeLongest(minimumMs: number): StallSection | undefined;
}>;

type SectionFrame = { section: StallSection; enteredAt: number; childMs: number };

/** Tracks active nested sections and the longest self-time section since the previous lag check. */
export function createStallSectionTracker(now: () => number = () => performance.now()): StallSectionTracker {
  const stack: SectionFrame[] = [];
  let longestSection: StallSection | undefined;
  let longestSelfMs = 0;

  return {
    run<TResult>(section: StallSection, work: () => TResult): TResult {
      const frame: SectionFrame = { section, enteredAt: now(), childMs: 0 };
      stack.push(frame);
      try {
        return work();
      } finally {
        stack.pop();
        const elapsedMs = Math.max(0, now() - frame.enteredAt);
        const selfMs = Math.max(0, elapsedMs - frame.childMs);
        const parent = stack.at(-1);
        if (parent !== undefined) parent.childMs += elapsedMs;
        if (selfMs > longestSelfMs) { longestSection = frame.section; longestSelfMs = selfMs; }
      }
    },
    activeSection: () => stack.at(-1)?.section,
    takeLongest(minimumMs: number): StallSection | undefined {
      const chosen = longestSelfMs >= minimumMs ? longestSection : undefined;
      longestSection = undefined;
      longestSelfMs = 0;
      return chosen;
    },
  };
}

let sectionNow: () => number = () => performance.now();
const defaultSections = createStallSectionTracker(() => sectionNow());

/** Replaces the default section tracker's monotonic clock and returns a restore function. */
export function setDefaultStallSectionClock(now: () => number): () => void {
  const previous = sectionNow;
  sectionNow = now;
  return () => { sectionNow = previous; };
}

/** Marks synchronous host work so an event-loop standstill attributes the delay to this section. */
export function withStallSection<TResult>(section: StallSection, work: () => TResult): TResult {
  return defaultSections.run(section, work);
}

const systemClock: EventLoopClock = {
  now: () => performance.now(),
  setTimeout: (callback, delayMilliseconds) => {
    const timer = setTimeout(callback, delayMilliseconds);
    timer.unref();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

export type EventLoopLagReading = Readonly<{ lagMs: number; elapsedMs?: number; cpuMs?: number }>;

export type EventLoopWatcherOptions = Readonly<{
  clock?: EventLoopClock;
  wallNow?: () => number;
  cpuUsage?: (previousValue?: NodeJS.CpuUsage) => NodeJS.CpuUsage;
  sections?: StallSectionTracker;
  thresholdMs?: number;
  intervalMs?: number;
  rateLimitMs?: number;
  busyCpuRatio?: number;
  onRecord?: (record: EventLoopLagRecord) => void;
  onRecordError?: (error: unknown) => void;
}>;

/**
 * Watches the host event loop using the timer-drift pattern from model-relay's follower (CAI-4851).
 * Emits at most one record per rate-limit window and counts standstills suppressed in between.
 */
export class EventLoopWatcher {
  readonly #clock: EventLoopClock;
  readonly #wallNow: () => number;
  readonly #cpuUsage: (previousValue?: NodeJS.CpuUsage) => NodeJS.CpuUsage;
  readonly #sections: StallSectionTracker;
  readonly #thresholdMs: number;
  readonly #intervalMs: number;
  readonly #rateLimitMs: number;
  readonly #busyCpuRatio: number;
  readonly #onRecord: ((record: EventLoopLagRecord) => void) | undefined;
  readonly #onRecordError: ((error: unknown) => void) | undefined;

  #timer: unknown;
  #stopped = true;
  #lastEmittedAt: number | undefined;
  #lastCpu: NodeJS.CpuUsage | undefined;
  #suppressedCount = 0;

  public constructor(options: EventLoopWatcherOptions = {}) {
    this.#clock = options.clock ?? systemClock;
    this.#wallNow = options.wallNow ?? Date.now;
    this.#cpuUsage = options.cpuUsage ?? ((previousValue) => process.cpuUsage(previousValue));
    this.#sections = options.sections ?? defaultSections;
    this.#thresholdMs = options.thresholdMs ?? EVENT_LOOP_LAG_THRESHOLD_MS;
    this.#intervalMs = options.intervalMs ?? EVENT_LOOP_WATCH_INTERVAL_MS;
    this.#rateLimitMs = options.rateLimitMs ?? EVENT_LOOP_RATE_LIMIT_MS;
    this.#busyCpuRatio = options.busyCpuRatio ?? EVENT_LOOP_BUSY_CPU_RATIO;
    this.#onRecord = options.onRecord;
    this.#onRecordError = options.onRecordError;
  }

  public get suppressedCount(): number { return this.#suppressedCount; }

  public start(): void {
    if (!this.#stopped) return;
    this.#stopped = false;
    this.#lastCpu = this.#cpuUsage();
    this.#schedule();
  }

  public stop(): void {
    this.#stopped = true;
    if (this.#timer !== undefined) { this.#clock.clearTimeout(this.#timer); this.#timer = undefined; }
  }

  /** Evaluates one lag reading directly so tests can drive the watcher without waiting on real timers. */
  public check(reading: EventLoopLagReading): EventLoopLagRecord | undefined {
    const elapsedMs = reading.elapsedMs ?? reading.lagMs;
    const durationMs = Math.round(elapsedMs);
    const cpuMs = reading.cpuMs ?? (() => {
      const delta = this.#cpuUsage(this.#lastCpu);
      this.#lastCpu = this.#cpuUsage();
      return (delta.user + delta.system) / 1_000;
    })();
    // Always drain the window's longest section so a fast section cannot leak into a later stall.
    const longestSection = this.#sections.takeLongest(elapsedMs / 2);
    if (elapsedMs < this.#thresholdMs) return undefined;

    const now = this.#clock.now();
    if (this.#lastEmittedAt !== undefined && now - this.#lastEmittedAt < this.#rateLimitMs) {
      this.#suppressedCount += 1;
      return undefined;
    }

    const section: RecordedStallSection = this.#sections.activeSection() ?? longestSection ?? UNNAMED_SECTION;
    const cpuRatio = elapsedMs > 0 ? cpuMs / elapsedMs : 0;
    // Low processor use can mean waiting for a disk or a suspended process.
    const cause: StallCause = cpuRatio >= this.#busyCpuRatio ? "busy" : "low processor use";
    const startedAtMs = Math.max(0, Math.round(this.#wallNow() - elapsedMs));
    const record: EventLoopLagRecord = {
      event: "event-loop-lag", startedAt: new Date(startedAtMs).toISOString(), startedAtMs,
      durationMs, cpuMs: Math.round(cpuMs), cause, section, suppressedCount: this.#suppressedCount,
    };
    this.#suppressedCount = 0;
    this.#lastEmittedAt = now;
    try {
      this.#onRecord?.(record);
    } catch (error: unknown) {
      this.#onRecordError?.(error);
    }
    return record;
  }

  #schedule(): void {
    if (this.#stopped) return;
    const startedAt = this.#clock.now();
    const dueAt = startedAt + this.#intervalMs;
    const startCpu = this.#cpuUsage();
    this.#timer = this.#clock.setTimeout(() => {
      if (this.#stopped) return;
      this.#timer = undefined;
      try {
        const now = this.#clock.now();
        const cpuDelta = this.#cpuUsage(startCpu);
        this.check({ lagMs: now - dueAt, elapsedMs: now - startedAt, cpuMs: (cpuDelta.user + cpuDelta.system) / 1_000 });
      } finally {
        this.#schedule();
      }
    }, this.#intervalMs);
  }
}
