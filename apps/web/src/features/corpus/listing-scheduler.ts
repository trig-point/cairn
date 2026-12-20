export type CorpusListingOperation = Readonly<{
  kind: "documents" | "prefixes";
  nodeId: string;
  prefix: string;
  depth: number;
  cursor?: string | undefined;
  priority?: "initial-prefix" | "normal" | undefined;
}>;

export class CorpusListingScheduler {
  readonly #pendingRequestIds = new Set<string>();
  readonly #queuedOperations: CorpusListingOperation[] = [];
  #cancelled = false;

  public enqueue(operation: CorpusListingOperation): boolean {
    if (this.#cancelled) return false;
    this.#queuedOperations.push(operation);
    return true;
  }

  public enqueueNext(operation: CorpusListingOperation): boolean {
    if (this.#cancelled) return false;
    this.#queuedOperations.unshift(operation);
    return true;
  }

  public register(requestId: string): boolean {
    if (this.#cancelled) return false;
    this.#pendingRequestIds.add(requestId);
    return true;
  }

  public settle(requestId: string): boolean {
    return this.#pendingRequestIds.delete(requestId);
  }

  public next(): CorpusListingOperation | undefined {
    if (this.#cancelled) return undefined;
    return this.#queuedOperations.shift();
  }

  public cancel(): void {
    this.#cancelled = true;
    this.#pendingRequestIds.clear();
    this.#queuedOperations.length = 0;
  }

  public get cancelled(): boolean {
    return this.#cancelled;
  }

  public get loading(): boolean {
    return this.#pendingRequestIds.size > 0 || this.#queuedOperations.length > 0;
  }

  public get pendingCount(): number {
    return this.#pendingRequestIds.size;
  }

  public hasPending(requestId: string): boolean {
    return this.#pendingRequestIds.has(requestId);
  }
}
