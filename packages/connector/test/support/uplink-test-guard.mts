export class UplinkTestGuard {
  private readonly failed = Promise.withResolvers<Error>();
  private failure: Error | undefined;
  private readonly signal: AbortSignal;

  public constructor(signal: AbortSignal) {
    this.signal = signal;
  }

  public readonly onDiagnostic = (message: string, error?: unknown): void => {
    if (this.failure !== undefined) return;
    if (!(message.startsWith("connector uplink to ") && message.endsWith(" failed"))
      && !message.startsWith("connector uplink closed (")) return;
    const detail = error instanceof Error ? `${error.name}: ${error.message}` : JSON.stringify(error);
    this.failure = new Error(error === undefined ? message : `${message}: ${detail}`, { cause: error });
    this.failed.resolve(this.failure);
  };

  public async waitFor<TValue>(operation: Promise<TValue>): Promise<TValue> {
    if (this.failure !== undefined) throw this.failure;
    // Store failures as values until a wait exists, avoiding an unhandled rejection between waits.
    return await Promise.race([operation, this.failed.promise.then((error) => { throw error; })]);
  }

  public async until(condition: () => boolean): Promise<void> {
    for (;;) {
      this.signal.throwIfAborted();
      if (this.failure !== undefined) throw this.failure;
      if (condition()) return;
      await new Promise<void>((resolveTurn) => setImmediate(resolveTurn));
    }
  }
}
