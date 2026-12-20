import type {
  CorpusDiscardedMessage,
  CorpusInboxListingMessage,
  CorpusPromotedMessage,
  ServerMessage,
} from "@cairn/contract";
import { createContext, createElement, useContext, useSyncExternalStore, type ReactNode } from "react";

export type CorpusInboxEntry = CorpusInboxListingMessage["entries"][number];
export type CorpusSecretScan = NonNullable<Extract<ServerMessage, { type: "error" }>["secretScan"]>;

type ErrorMessage = Extract<ServerMessage, { type: "error" }>;

export type CorpusInboxRefusal = Readonly<{
  code: ErrorMessage["code"];
  message: string;
  corpusInboxRefusal?: ErrorMessage["corpusInboxRefusal"];
  secretScan?: CorpusSecretScan;
}>;

/** What the plane has shown about this connection: only an operator session is answered with a listing. */
export type CorpusInboxSession = "unknown" | "operator" | "token";

export type CorpusInboxListingState =
  | { readonly kind: "idle" }
  | { readonly kind: "pending" }
  | { readonly kind: "listed" }
  | { readonly kind: "refused"; readonly refusal: CorpusInboxRefusal }
  | { readonly kind: "unknown"; readonly message: string };

export type CorpusInboxActionOutcome =
  | { readonly kind: "promoted"; readonly reply: CorpusPromotedMessage }
  | { readonly kind: "discarded"; readonly reply: CorpusDiscardedMessage }
  | { readonly kind: "refused"; readonly refusal: CorpusInboxRefusal }
  | { readonly kind: "unknown"; readonly message: string };

export type CorpusInboxSnapshot = Readonly<{
  session: CorpusInboxSession;
  listing: CorpusInboxListingState;
  entries: readonly CorpusInboxEntry[];
}>;

type PendingAction = Readonly<{
  kind: "promote" | "discard";
  stagedRelativePath: string;
  settle: (outcome: CorpusInboxActionOutcome) => void;
}>;

const OPERATOR_SESSION_REQUIRED = "operator-session-required";

function refusalOf(message: ErrorMessage): CorpusInboxRefusal {
  return {
    code: message.code,
    message: message.message,
    ...(message.corpusInboxRefusal === undefined || message.corpusInboxRefusal === null
      ? {}
      : { corpusInboxRefusal: message.corpusInboxRefusal }),
    ...(message.secretScan === undefined || message.secretScan === null
      ? {}
      : { secretScan: message.secretScan }),
  };
}

export class CorpusInboxStore {
  readonly #listeners = new Set<() => void>();
  readonly #actions = new Map<string, PendingAction>();
  #listingRequestId: string | undefined;
  #listingNodeId: string | undefined;
  #entriesNodeId: string | undefined;
  #snapshot: CorpusInboxSnapshot = { session: "unknown", listing: { kind: "idle" }, entries: [] };

  public subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  };

  public getSnapshot = (): CorpusInboxSnapshot => this.#snapshot;

  /** A listing for another machine drops the rows first, so no row outlives the machine it came from. */
  public beginListing(requestId: string, nodeId: string): void {
    this.#listingRequestId = requestId;
    this.#listingNodeId = nodeId;
    this.#update({
      listing: { kind: "pending" },
      ...(nodeId === this.#entriesNodeId ? {} : { entries: [] }),
    });
  }

  /** Settles when the reply arrives, or as unknown when the request is lost; it never rejects. */
  public beginAction(
    requestId: string,
    kind: PendingAction["kind"],
    stagedRelativePath: string,
  ): Promise<CorpusInboxActionOutcome> {
    return new Promise((settle) => {
      this.#actions.set(requestId, { kind, stagedRelativePath, settle });
    });
  }

  public receive(message: ServerMessage): boolean {
    if (!("requestId" in message) || message.requestId === undefined) return false;
    if (message.requestId === this.#listingRequestId) {
      return this.#receiveListing(message);
    }
    const action = this.#actions.get(message.requestId);
    if (action === undefined) return false;
    if (message.type === "error") {
      this.#settle(message.requestId, { kind: "refused", refusal: refusalOf(message) });
      if (message.code === OPERATOR_SESSION_REQUIRED) this.#update({ session: "token", entries: [] });
      return true;
    }
    if (action.kind === "promote" && message.type === "corpus.promoted") {
      this.#removeEntry(action.stagedRelativePath);
      this.#settle(message.requestId, { kind: "promoted", reply: message });
      return true;
    }
    if (action.kind === "discard" && message.type === "corpus.discarded") {
      this.#removeEntry(action.stagedRelativePath);
      this.#settle(message.requestId, { kind: "discarded", reply: message });
      return true;
    }
    return false;
  }

  public markRequestUnknown(requestId: string, reason: string): void {
    if (requestId === this.#listingRequestId && this.#snapshot.listing.kind === "pending") {
      this.#listingRequestId = undefined;
      this.#update({ listing: { kind: "unknown", message: reason } });
    }
    this.#settle(requestId, { kind: "unknown", message: reason });
  }

  /** The next connection may be a different session, so the session is asked again rather than remembered. */
  public markConnectionLost(reason = "connection lost while the inbox request was in flight"): void {
    if (this.#listingRequestId !== undefined) this.markRequestUnknown(this.#listingRequestId, reason);
    for (const requestId of [...this.#actions.keys()]) this.#settle(requestId, { kind: "unknown", message: reason });
    this.#update({ session: "unknown" });
  }

  #receiveListing(message: ServerMessage): boolean {
    if (message.type === "corpus.inbox.listing") {
      this.#listingRequestId = undefined;
      this.#entriesNodeId = this.#listingNodeId;
      this.#update({ session: "operator", listing: { kind: "listed" }, entries: message.entries });
      return true;
    }
    if (message.type === "error") {
      this.#listingRequestId = undefined;
      const refusal = refusalOf(message);
      this.#update({
        ...(message.code === OPERATOR_SESSION_REQUIRED ? { session: "token" as const, entries: [] } : {}),
        listing: { kind: "refused", refusal },
      });
      return true;
    }
    return false;
  }

  #removeEntry(stagedRelativePath: string): void {
    this.#update({ entries: this.#snapshot.entries.filter((entry) => entry.stagedRelativePath !== stagedRelativePath) });
  }

  #settle(requestId: string, outcome: CorpusInboxActionOutcome): void {
    const action = this.#actions.get(requestId);
    if (action === undefined) return;
    this.#actions.delete(requestId);
    action.settle(outcome);
  }

  #update(change: Partial<CorpusInboxSnapshot>): void {
    this.#snapshot = { ...this.#snapshot, ...change };
    for (const listener of this.#listeners) listener();
  }
}

export type CorpusPromoteOptions = Readonly<{
  allowWipe?: boolean;
}>;

export type CorpusInboxTransport = Readonly<{
  store: CorpusInboxStore;
  ready: boolean;
  requestInbox: (nodeId: string) => string | null;
  promote: (nodeId: string, stagedRelativePath: string, options: CorpusPromoteOptions) => Promise<CorpusInboxActionOutcome>;
  discard: (nodeId: string, stagedRelativePath: string) => Promise<CorpusInboxActionOutcome>;
}>;

/** A transport with no plane behind it: nothing is ready and every action settles unknown. */
export function createOfflineInboxTransport(): CorpusInboxTransport {
  const offline = (): Promise<CorpusInboxActionOutcome> =>
    Promise.resolve({ kind: "unknown", message: "not connected to the plane" });
  return { store: new CorpusInboxStore(), ready: false, requestInbox: () => null, promote: offline, discard: offline };
}

const CorpusInboxContext = createContext<CorpusInboxTransport>(createOfflineInboxTransport());

export function CorpusInboxProvider({
  value,
  children,
}: {
  value: CorpusInboxTransport;
  children: ReactNode;
}): React.JSX.Element {
  return createElement(CorpusInboxContext.Provider, { value }, children);
}

export function useCorpusInboxTransport(): CorpusInboxTransport {
  return useContext(CorpusInboxContext);
}

export function useCorpusInbox(): CorpusInboxSnapshot {
  const { store } = useCorpusInboxTransport();
  return useSyncExternalStore(store.subscribe, store.getSnapshot, store.getSnapshot);
}
