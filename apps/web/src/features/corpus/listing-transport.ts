import type { ServerMessage } from "@cairn/contract";
import type { CorpusListingMessage } from "./state.ts";

const CORPUS_LISTING_TRANSPORT_LIMIT = 4;

type CorpusListingTransportKind = "documents" | "prefixes";

export type CorpusListingTransportIntent = Readonly<{
  requestId: string;
  generationId: string;
  kind: CorpusListingTransportKind;
  prefix: string;
  cursor?: string | undefined;
  payload: string;
  prepare?: () => void;
  register: () => boolean;
  isCurrent: () => boolean;
  markSendFailed: (reason: string) => void;
}>;

type CorpusListingTransportOperation = {
  readonly intent: CorpusListingTransportIntent;
  readonly epoch: number;
  state: "reserved" | "sending" | "sent";
};

function matchesOperation(
  operation: CorpusListingTransportOperation,
  message: ServerMessage | CorpusListingMessage,
): boolean {
  if (!("requestId" in message) || message.requestId !== operation.intent.requestId) return false;
  if (message.type === "error") return true;
  if (operation.intent.kind === "documents") {
    return message.type === "corpus.listing"
      && (message.prefix ?? "") === operation.intent.prefix
      && message.cursor === operation.intent.cursor;
  }
  return message.type === "corpus.prefixListing"
    && message.prefix === operation.intent.prefix
    && message.cursor === operation.intent.cursor;
}

export class CorpusListingTransportCoordinator {
  readonly #operations = new Map<string, CorpusListingTransportOperation>();
  readonly #queuedChildren: CorpusListingTransportIntent[] = [];
  readonly #send: (payload: string) => boolean;
  #active = true;
  #draining = false;
  #drainRequested = false;
  #epoch = 1;
  #queuedRoot: CorpusListingTransportIntent | undefined;

  public constructor(send: (payload: string) => boolean) {
    this.#send = send;
  }

  public replaceRoot(intent: CorpusListingTransportIntent): string | null {
    if (!this.#active) return null;
    this.cancelUnsent();
    this.#queuedRoot = intent;
    intent.prepare?.();
    if (this.#queuedRoot !== intent || !intent.isCurrent()) return intent.requestId;
    this.#requestDrain();
    return intent.requestId;
  }

  public enqueue(intent: CorpusListingTransportIntent): string | null {
    if (!this.#active || !intent.isCurrent()) return null;
    this.#queuedChildren.push(intent);
    this.#requestDrain();
    return intent.requestId;
  }

  public enqueueNext(intent: CorpusListingTransportIntent): string | null {
    if (!this.#active || !intent.isCurrent()) return null;
    this.#queuedChildren.unshift(intent);
    this.#requestDrain();
    return intent.requestId;
  }

  public receive(
    message: ServerMessage | CorpusListingMessage,
    deferDrain = false,
  ): boolean {
    if (!("requestId" in message) || message.requestId === undefined) return false;
    const operation = this.#operations.get(message.requestId);
    if (
      operation === undefined
      || operation.epoch !== this.#epoch
      || !matchesOperation(operation, message)
    ) return false;
    this.#operations.delete(message.requestId);
    if (!deferDrain) this.#requestDrain();
    return true;
  }

  public flush(): void {
    this.#requestDrain();
  }

  public cancelUnsent(): void {
    this.#queuedRoot = undefined;
    this.#queuedChildren.length = 0;
    for (const [requestId, operation] of this.#operations) {
      if (operation.state === "reserved") this.#operations.delete(requestId);
    }
  }

  public closeEpoch(): void {
    this.#active = false;
    this.#queuedRoot = undefined;
    this.#queuedChildren.length = 0;
    this.#operations.clear();
    this.#epoch += 1;
  }

  public openEpoch(): void {
    if (this.#active) return;
    this.#active = true;
  }

  public get outstandingCount(): number {
    return this.#operations.size;
  }

  #requestDrain(): void {
    this.#drainRequested = true;
    if (this.#draining) return;
    this.#draining = true;
    try {
      while (this.#drainRequested) {
        this.#drainRequested = false;
        while (this.#active && this.#operations.size < CORPUS_LISTING_TRANSPORT_LIMIT) {
          const intent = this.#takeNextIntent();
          if (intent === undefined) break;
          if (!intent.isCurrent()) continue;
          this.#admit(intent);
        }
      }
    } finally {
      this.#draining = false;
    }
  }

  #takeNextIntent(): CorpusListingTransportIntent | undefined {
    if (this.#queuedRoot !== undefined) {
      const intent = this.#queuedRoot;
      this.#queuedRoot = undefined;
      return intent;
    }
    return this.#queuedChildren.shift();
  }

  #admit(intent: CorpusListingTransportIntent): void {
    const operation: CorpusListingTransportOperation = {
      intent,
      epoch: this.#epoch,
      state: "reserved",
    };
    this.#operations.set(intent.requestId, operation);
    const registered = intent.register();
    if (
      this.#operations.get(intent.requestId) !== operation
      || !registered
      || !this.#active
      || operation.epoch !== this.#epoch
      || !intent.isCurrent()
    ) {
      this.#operations.delete(intent.requestId);
      return;
    }

    operation.state = "sending";
    let sent: boolean;
    try {
      sent = this.#send(intent.payload);
    } catch {
      if (this.#operations.get(intent.requestId) !== operation) return;
      this.#operations.delete(intent.requestId);
      intent.markSendFailed("socket send failed");
      this.#drainRequested = true;
      return;
    }
    if (this.#operations.get(intent.requestId) !== operation) return;
    if (!sent) {
      this.#operations.delete(intent.requestId);
      intent.markSendFailed("socket was not ready");
      this.#drainRequested = true;
      return;
    }
    operation.state = "sent";
  }
}
