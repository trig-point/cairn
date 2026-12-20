/** Every deadline in the relay runs on this, so tests step time instead of waiting on it. */
export type RelayClock = Readonly<{
  /** Monotonic milliseconds, so a wall-clock step cannot stretch or shrink a deadline. */
  now(): number;
  setTimeout(callback: () => void, delayMilliseconds: number): unknown;
  clearTimeout(timer: unknown): void;
}>;

export const systemClock: RelayClock = {
  now: () => performance.now(),
  setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};
