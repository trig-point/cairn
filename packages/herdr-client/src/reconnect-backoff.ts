export type FeedReconnectBackoffOptions = Readonly<{
  initialDelayMs: number;
  maxDelayMs: number;
}>;

export class FeedReconnectBackoff {
  private readonly initialDelayMs: number;
  private readonly maxDelayMs: number;
  private attemptCount = 0;

  public constructor(options: FeedReconnectBackoffOptions) {
    if (!Number.isSafeInteger(options.initialDelayMs) || options.initialDelayMs < 1) {
      throw new RangeError(`initialDelayMs must be a positive integer, got ${options.initialDelayMs}`);
    }
    if (!Number.isSafeInteger(options.maxDelayMs) || options.maxDelayMs < 1) {
      throw new RangeError(`maxDelayMs must be a positive integer, got ${options.maxDelayMs}`);
    }
    this.initialDelayMs = Math.min(options.initialDelayMs, options.maxDelayMs);
    this.maxDelayMs = options.maxDelayMs;
  }

  public get attempts(): number {
    return this.attemptCount;
  }

  public peekNextDelayMs(): number {
    return Math.min(this.initialDelayMs * 2 ** this.attemptCount, this.maxDelayMs);
  }

  public nextDelayMs(): number {
    const delayMs = this.peekNextDelayMs();
    this.attemptCount += 1;
    return delayMs;
  }

  public reset(): void {
    this.attemptCount = 0;
  }
}
