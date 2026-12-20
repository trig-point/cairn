export type BackoffOptions = Readonly<{
  initialDelayMs: number;
  maxDelayMs: number;
}>;

/**
 * Doubling delay with a ceiling. Bounded rather than unlimited because a connector that gives up
 * is invisible: the machine simply stops appearing, which the sidecar cannot tell from a quiet one.
 */
export class BoundedBackoff {
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private attemptCount = 0;

  public constructor(options: BackoffOptions) {
    if (!Number.isSafeInteger(options.initialDelayMs) || options.initialDelayMs < 1) {
      throw new RangeError(`initialDelayMs must be a positive integer, got ${options.initialDelayMs}`);
    }
    if (!Number.isSafeInteger(options.maxDelayMs) || options.maxDelayMs < options.initialDelayMs) {
      throw new RangeError(`maxDelayMs must be an integer of at least initialDelayMs, got ${options.maxDelayMs}`);
    }
    this.initialDelayMs = options.initialDelayMs;
    this.maxDelayMs = options.maxDelayMs;
  }

  public get attempts(): number {
    return this.attemptCount;
  }

  public nextDelayMs(): number {
    const doubling = this.initialDelayMs * 2 ** this.attemptCount;
    this.attemptCount += 1;
    return Math.min(doubling, this.maxDelayMs);
  }

  public reset(): void {
    this.attemptCount = 0;
  }
}
