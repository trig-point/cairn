import type {
  CorpusDocumentMessage,
  CorpusPrefixListingMessage,
  CorpusStateMessage,
  ErrorMessage,
  ServerMessage,
} from "@cairn/contract";
import {
  createContext,
  createElement,
  useCallback,
  useContext,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import {
  CorpusListingScheduler,
  type CorpusListingOperation,
} from "./listing-scheduler.ts";
import {
  acceptCorpusDocumentPage,
  acceptCorpusPrefixPage,
  failCorpusDocumentTraversal,
  failCorpusPrefixTraversal,
  prepareCorpusResultGeneration,
  terminateCorpusResultGeneration,
  visibleCorpusResult,
  type CorpusReadSpan,
  type CorpusResultGeneration,
  type RetainedCorpusResult,
} from "./result-lifecycle.ts";

export type CorpusDocumentState =
  | { readonly kind: "pending"; readonly requestId: string }
  | { readonly kind: "document"; readonly document: CorpusDocumentMessage }
  | { readonly kind: "error"; readonly code: ErrorMessage["code"]; readonly message: string }
  | { readonly kind: "unknown"; readonly message: string };

export type CorpusStatusState =
  | { readonly kind: "pending"; readonly requestId: string }
  | { readonly kind: "state"; readonly state: CorpusStateMessage }
  | { readonly kind: "error"; readonly code: ErrorMessage["code"]; readonly message: string }
  | { readonly kind: "unknown"; readonly message: string };

interface CorpusListingEntry {
  readonly relativePath: string;
  readonly title: string;
  readonly kind: string;
  readonly modifiedAt: string;
}

export type CorpusListMessage = {
  readonly type: "corpus.list";
  readonly requestId: string;
  readonly nodeId: string;
  readonly prefix?: string | undefined;
  readonly cursor?: string | undefined;
  readonly limit: number;
};

export type CorpusPrefixesMessage = {
  readonly type: "corpus.prefixes";
  readonly requestId: string;
  readonly nodeId: string;
  readonly prefix?: string | undefined;
  readonly cursor?: string | undefined;
  readonly limit: number;
};

export type CorpusListingMessage = {
  readonly type: "corpus.listing";
  readonly requestId: string;
  readonly prefix?: string | undefined;
  readonly cursor?: string | undefined;
  readonly nextCursor?: string | null | undefined;
  readonly documents: CorpusListingEntry[];
  readonly truncated: boolean;
  readonly source: CorpusPrefixListingMessage["source"];
  readonly readAt: CorpusPrefixListingMessage["readAt"];
};

// The note is "; "-joined parts, so loading and each failure can be added or dropped on their own.
function noteWithReason(note: string | null, reason: string): string {
  if (note === null) return reason;
  return note.split("; ").includes(reason) ? note : `${note}; ${reason}`;
}

function noteWithoutLoading(note: string | null): string | null {
  const remaining = (note ?? "").split("; ").filter((part) => part.length > 0 && part !== "listing loading");
  return remaining.length === 0 ? null : remaining.join("; ");
}

function terminalListingState(
  state: Extract<CorpusListingState, { kind: "listing" }>,
  reason: string,
): CorpusListingState {
  const priorReasons = (noteWithoutLoading(state.note) ?? "")
    .split("; ")
    .filter((priorReason) => priorReason.length > 0)
    .map((priorReason) => priorReason.replace(/^listing incomplete: /u, ""));
  const reasons = [...new Set([...priorReasons, reason])];
  return {
    ...state,
    truncated: true,
    note: `listing incomplete: ${reasons.join("; ")}`,
  };
}

export type CorpusListingState =
  | { readonly kind: "pending"; readonly requestId: string }
  | {
    readonly kind: "listing";
    readonly nodeId: string;
    readonly entries: readonly CorpusListingEntry[];
    readonly truncated: boolean;
    readonly readAt: CorpusReadSpan | null;
    /** Loading and failure reasons for this listing, shown beside it; null when there are none. */
    readonly note: string | null;
    readonly phase: "pending" | "active" | "terminal";
    readonly documentCoverage: "pending" | "complete" | "unavailable";
    readonly directoryCounts: "pending" | "complete" | "unavailable";
    readonly reasons: readonly string[];
    /** Set when a re-ask failed and these are the last confirmed rows, shown with this failure. */
    readonly refreshFailed?: string;
  }
  // The deployment names no corpus: a state to show, not a listing that failed (CAI-2060).
  | { readonly kind: "no-corpus"; readonly message: string }
  | { readonly kind: "error"; readonly code: ErrorMessage["code"]; readonly message: string }
  | { readonly kind: "unknown"; readonly message: string };

type CorpusListingRequest = {
  readonly nodeId: string;
  readonly prefix: string;
  readonly depth: number;
  readonly rootRequestId: string;
  readonly kind: "documents" | "prefixes";
  readonly cursor?: string | undefined;
  readonly root: boolean;
};

type CorpusListingAggregate = {
  readonly scheduler: CorpusListingScheduler;
  rootReceived: boolean;
  generation: CorpusResultGeneration;
  prefixStarted: boolean;
};

type CorpusListingRequester = (
  nodeId: string,
  prefix?: string,
  depth?: number,
  cursor?: string,
  priority?: "initial-prefix" | "normal",
) => string | null;

type CorpusListingLifecycle = Readonly<{
  cancelUnsent: () => void;
}>;

export interface CorpusTransportContextValue {
  readonly store: CorpusStateStore;
  readonly hostNodeId?: string | undefined;
  readonly ready?: boolean;
  readonly requestStatus: (nodeId: string) => string | null;
  readonly readDocument: (nodeId: string, relativePath: string) => string | null;
  readonly cancelDocument?: ((nodeId: string, requestId: string) => void) | undefined;
  readonly requestListing?: CorpusListingRequester;
}

export class CorpusStateStore {
  readonly #documentRequests = new Map<string, { key: string; state: CorpusDocumentState }>();
  readonly #documentRequestIdsByKey = new Map<string, string>();
  readonly #statusRequests = new Map<string, { nodeId: string; state: CorpusStatusState }>();
  readonly #statusRequestIdsByNode = new Map<string, string>();
  readonly #listingRequests = new Map<string, CorpusListingRequest>();
  readonly #listingRequestIdsByNode = new Map<string, string>();
  readonly #listingStates = new Map<string, CorpusListingState>();
  readonly #listingAggregates = new Map<string, CorpusListingAggregate>();
  readonly #listingPumps = new Set<string>();
  // The last confirmed listing per host, shown while a revalidation's new listing loads.
  readonly #retainedListings = new Map<string, Extract<CorpusListingState, { kind: "listing" }>>();
  readonly #inboxAdvertisers = new Set<string>();
  // True from a dropped connection until the next one's hello discards what the old one answered.
  #answersPredateConnection = false;
  readonly #listeners = new Set<() => void>();
  #invalidations = 0;
  #clears = 0;
  #hostNodeId: string | undefined;
  #requestListing: CorpusListingRequester | undefined;
  #requestPrefixes: CorpusListingRequester | undefined;
  #listingLifecycle: CorpusListingLifecycle | undefined;

  public subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** Rises on every invalidate: kept rows and bodies stay on screen, marked stale, and are asked for again. */
  public get invalidations(): number {
    return this.#invalidations;
  }

  /** Rises on every clear: nothing kept before it may render after it. */
  public get clears(): number {
    return this.#clears;
  }

  public getDocument(nodeId: string, relativePath: string): CorpusDocumentState | undefined {
    const requestId = this.#documentRequestIdsByKey.get(documentKey(nodeId, relativePath));
    return requestId === undefined ? undefined : this.#documentRequests.get(requestId)?.state;
  }

  public getStatus(nodeId: string): CorpusStatusState | undefined {
    const requestId = this.#statusRequestIdsByNode.get(nodeId);
    return requestId === undefined ? undefined : this.#statusRequests.get(requestId)?.state;
  }

  public getListing(nodeId: string): CorpusListingState | undefined {
    const requestId = this.#listingRequestIdsByNode.get(nodeId);
    return requestId === undefined ? this.#retainedListings.get(nodeId) : this.#listingStates.get(requestId);
  }

  /** False once nothing has asked this host for a listing, even while its retained rows still show. */
  public hasListingRequest(nodeId: string): boolean {
    return this.#listingRequestIdsByNode.has(nodeId);
  }

  public configureListingRequests(
    requestListing: CorpusListingRequester,
    requestPrefixes: CorpusListingRequester,
  ): void {
    this.#requestListing = requestListing;
    this.#requestPrefixes = requestPrefixes;
  }

  public configureListingLifecycle(lifecycle: CorpusListingLifecycle): void {
    this.#listingLifecycle = lifecycle;
  }

  public prepareListing(requestId: string, nodeId: string): void {
    const previousRootRequestId = this.#listingRequestIdsByNode.get(nodeId);
    const previousState = previousRootRequestId === undefined
      ? this.#retainedListings.get(nodeId)
      : this.#listingStates.get(previousRootRequestId);
    this.#retainedListings.delete(nodeId);
    if (previousRootRequestId !== undefined) this.#deleteListingTree(previousRootRequestId);
    this.#listingRequestIdsByNode.set(nodeId, requestId);
    this.#listingStates.set(
      requestId,
      previousState?.kind === "listing"
        ? {
            ...previousState,
            truncated: true,
            note: noteWithReason(previousState.note, "listing loading"),
          }
        : { kind: "pending", requestId },
    );
    this.#publish();
  }

  public isListingGenerationCurrent(nodeId: string, rootRequestId: string): boolean {
    return this.#listingRequestIdsByNode.get(nodeId) === rootRequestId;
  }

  public getListingGeneration(nodeId: string): string | undefined {
    return this.#listingRequestIdsByNode.get(nodeId);
  }

  public isListingRequestCurrent(requestId: string): boolean {
    const request = this.#listingRequests.get(requestId);
    if (request === undefined) return false;
    const aggregate = this.#listingAggregates.get(request.rootRequestId);
    return aggregate?.scheduler.hasPending(requestId) === true;
  }

  public beginDocument(requestId: string, nodeId: string, relativePath: string): void {
    const key = documentKey(nodeId, relativePath);
    const previousRequest = this.#documentRequests.get(requestId);
    if (previousRequest !== undefined) {
      this.#documentRequestIdsByKey.delete(previousRequest.key);
    }
    const previousRequestId = this.#documentRequestIdsByKey.get(key);
    if (previousRequestId !== undefined) {
      this.#documentRequests.delete(previousRequestId);
    }
    this.#documentRequests.set(requestId, {
      key,
      state: { kind: "pending", requestId },
    });
    this.#documentRequestIdsByKey.set(key, requestId);
    this.#publish();
  }

  public beginStatus(requestId: string, nodeId: string): void {
    const previousRequest = this.#statusRequests.get(requestId);
    if (previousRequest !== undefined) {
      this.#statusRequestIdsByNode.delete(previousRequest.nodeId);
    }
    const previousRequestId = this.#statusRequestIdsByNode.get(nodeId);
    if (previousRequestId !== undefined) {
      this.#statusRequests.delete(previousRequestId);
    }
    this.#statusRequests.set(requestId, {
      nodeId,
      state: { kind: "pending", requestId },
    });
    this.#statusRequestIdsByNode.set(nodeId, requestId);
    this.#publish();
  }

  public beginListing(
    requestId: string,
    nodeId: string,
    prefix = "",
    depth = 0,
    expectedRootRequestId?: string,
    cursor?: string,
  ): boolean {
    const rootRequestId = this.#listingRequestIdsByNode.get(nodeId);
    const startsGeneration = rootRequestId === undefined || expectedRootRequestId === requestId;
    if (startsGeneration) {
      if (expectedRootRequestId !== undefined && rootRequestId !== expectedRootRequestId) return false;
      this.#retainedListings.delete(nodeId);
      if (rootRequestId !== undefined && rootRequestId !== requestId) {
        this.#deleteListingTree(rootRequestId);
      }
      this.#listingRequests.set(requestId, {
        nodeId,
        prefix,
        depth,
        rootRequestId: requestId,
        kind: "documents",
        root: true,
      });
      this.#listingRequestIdsByNode.set(nodeId, requestId);
      if (!this.#listingStates.has(requestId)) {
        this.#listingStates.set(requestId, { kind: "pending", requestId });
      }
      const scheduler = new CorpusListingScheduler();
      scheduler.register(requestId);
      const preparedState = this.#listingStates.get(requestId);
      const retained: RetainedCorpusResult | null = preparedState?.kind === "listing"
        ? {
            rows: new Map(preparedState.entries.map((entry) => [entry.relativePath, entry])),
            readAt: preparedState.readAt,
          }
        : null;
      const generation = prepareCorpusResultGeneration(requestId, nodeId, retained);
      this.#listingAggregates.set(requestId, {
        scheduler,
        rootReceived: false,
        generation,
        prefixStarted: false,
      });
      this.#publish();
      return true;
    }
    if (expectedRootRequestId !== undefined && rootRequestId !== expectedRootRequestId) return false;
    const aggregate = this.#listingAggregates.get(rootRequestId);
    if (aggregate === undefined || aggregate.scheduler.cancelled) return false;
    this.#listingRequests.set(requestId, {
      nodeId,
      prefix,
      depth,
      rootRequestId,
      kind: "documents",
      ...(cursor === undefined ? {} : { cursor }),
      root: false,
    });
    aggregate.scheduler.register(requestId);
    this.#publish();
    return true;
  }

  public beginPrefixListing(
    requestId: string,
    nodeId: string,
    prefix = "",
    depth = 0,
    expectedRootRequestId?: string,
    cursor?: string,
  ): boolean {
    const rootRequestId = this.#listingRequestIdsByNode.get(nodeId);
    if (
      rootRequestId === undefined
      || (expectedRootRequestId !== undefined && rootRequestId !== expectedRootRequestId)
    ) return false;
    const aggregate = this.#listingAggregates.get(rootRequestId);
    if (aggregate === undefined || aggregate.scheduler.cancelled) return false;
    this.#listingRequests.set(requestId, {
      nodeId,
      prefix,
      depth,
      rootRequestId,
      kind: "prefixes",
      ...(cursor === undefined ? {} : { cursor }),
      root: false,
    });
    aggregate.scheduler.register(requestId);
    this.#publish();
    return true;
  }

  public receive(message: ServerMessage | CorpusListingMessage): boolean {
    if (message.type === "corpus.document") {
      return this.#receiveDocument(message);
    }
    if (message.type === "corpus.listing") {
      return this.receiveListing(message);
    }
    if (message.type === "corpus.prefixListing") {
      return this.#receivePrefixListing(message);
    }
    if (message.type === "corpus.state") {
      return this.#receiveStatus(message);
    }
    if (message.type === "error" && message.requestId !== undefined) {
      return this.#receiveError(message.requestId, message.code, message.message);
    }
    return false;
  }

  /**
   * A machine that newly advertises the inbox means a corpus is configured now, so every answer
   * given before it may be stale; the store discards them all, as on a fresh page load (CAI-2060).
   * What this connection asked of that machine stays unless it said no corpus: asking again would
   * only repeat it.
   */
  public observeInboxAdvertiser(nodeId: string, advertises: boolean): void {
    if (!advertises) {
      this.#inboxAdvertisers.delete(nodeId);
      return;
    }
    if (this.#inboxAdvertisers.has(nodeId)) return;
    this.#inboxAdvertisers.add(nodeId);
    if (this.#answersPredateConnection || !this.#holdsOnlyCurrentAnswersFrom(nodeId)) this.invalidate();
  }

  #holdsOnlyCurrentAnswersFrom(nodeId: string): boolean {
    for (const request of this.#documentRequests.values()) {
      if (!request.key.startsWith(`${nodeId}\u0000`) || answerMayBeStale(request.state)) return false;
    }
    for (const request of this.#statusRequests.values()) {
      if (request.nodeId !== nodeId || answerMayBeStale(request.state)) return false;
    }
    for (const listedNodeId of this.#listingRequestIdsByNode.keys()) {
      if (listedNodeId !== nodeId) return false;
    }
    for (const request of this.#listingRequests.values()) {
      if (request.nodeId !== nodeId) return false;
    }
    for (const state of this.#listingStates.values()) {
      if (state.kind === "no-corpus" || state.kind === "unknown") return false;
    }
    return true;
  }

  public markConnectionLost(reason = "connection lost while reading the corpus"): void {
    // Every advertiser the next connection reports is new to it, so each one discards again.
    this.#inboxAdvertisers.clear();
    this.#answersPredateConnection = true;
    let changed = false;
    for (const [requestId, request] of this.#documentRequests) {
      if (request.state.kind !== "pending") {
        continue;
      }
      this.#documentRequests.set(requestId, {
        ...request,
        state: { kind: "unknown", message: reason },
      });
      changed = true;
    }
    for (const [requestId, request] of this.#statusRequests) {
      if (request.state.kind !== "pending") {
        continue;
      }
      this.#statusRequests.set(requestId, {
        ...request,
        state: { kind: "unknown", message: reason },
      });
      changed = true;
    }
    this.#listingLifecycle?.cancelUnsent();
    changed = this.#settleListingWork(reason) || changed;
    if (changed) {
      this.#publish();
    }
  }

  public markRequestUnknown(requestId: string, reason: string): boolean {
    const documentRequest = this.#documentRequests.get(requestId);
    if (documentRequest?.state.kind === "pending") {
      this.#documentRequests.set(requestId, {
        ...documentRequest,
        state: { kind: "unknown", message: reason },
      });
      this.#publish();
      return true;
    }
    const statusRequest = this.#statusRequests.get(requestId);
    if (statusRequest?.state.kind === "pending") {
      this.#statusRequests.set(requestId, {
        ...statusRequest,
        state: { kind: "unknown", message: reason },
      });
      this.#publish();
      return true;
    }
    const listingRequest = this.#listingRequests.get(requestId);
    const listingAggregate = listingRequest === undefined
      ? undefined
      : this.#listingAggregates.get(listingRequest.rootRequestId);
    if (
      listingRequest !== undefined
      && listingAggregate?.scheduler.hasPending(requestId) === true
    ) {
      listingAggregate.scheduler.settle(requestId);
      listingAggregate.generation = listingRequest.kind === "documents"
        ? failCorpusDocumentTraversal(listingAggregate.generation, reason)
        : failCorpusPrefixTraversal(listingAggregate.generation, reason);
      if (listingAggregate.generation.phase === "terminal") {
        listingAggregate.scheduler.cancel();
      }
      if (!this.#listingPumps.has(listingRequest.rootRequestId)) {
        this.#pumpListingQueue(listingRequest.rootRequestId);
      }
      this.#publishListing(listingRequest.rootRequestId);
      this.#publish();
      return true;
    }
    return false;
  }

  public receiveListing(message: CorpusListingMessage): boolean {
    const request = this.#listingRequests.get(message.requestId);
    if (request === undefined
      || request.kind !== "documents"
      || request.prefix !== (message.prefix ?? "")
      || request.cursor !== message.cursor) return false;
    const aggregate = this.#listingAggregates.get(request.rootRequestId);
    if (aggregate === undefined || !aggregate.scheduler.settle(message.requestId)) return false;
    aggregate.generation = acceptCorpusDocumentPage(aggregate.generation, {
      root: request.root,
      readAt: message.readAt,
      documents: message.documents,
      nextCursor: message.nextCursor ?? null,
    });
    aggregate.rootReceived = aggregate.generation.readAt !== null;
    if (aggregate.generation.documentCoverage === "pending" && message.nextCursor !== undefined && message.nextCursor !== null) {
      aggregate.scheduler.enqueue({
        kind: "documents",
        nodeId: request.nodeId,
        prefix: request.prefix,
        depth: 0,
        cursor: message.nextCursor,
        priority: "normal",
      });
    }
    if (request.root && aggregate.rootReceived && !aggregate.prefixStarted) {
      aggregate.prefixStarted = true;
      aggregate.scheduler.enqueueNext({
        kind: "prefixes",
        nodeId: request.nodeId,
        prefix: request.prefix,
        depth: 0,
        priority: "initial-prefix",
      });
    }
    this.#pumpListingQueue(request.rootRequestId);
    this.#publishListing(request.rootRequestId);
    this.#publish();
    return true;
  }

  /**
   * A connection's hello names its host. The same host again invalidates; no host, or another host,
   * clears, so nothing kept for one host renders under another.
   */
  public acknowledgeHost(nodeId: string | undefined): void {
    if (nodeId === undefined || (this.#hostNodeId !== undefined && this.#hostNodeId !== nodeId)) this.clear();
    else this.invalidate(nodeId);
    this.#hostNodeId = nodeId;
    this.#answersPredateConnection = false;
  }

  /**
   * Discards every request, pending and unknown ones included, and every answer except a listing
   * with rows, so each surface asks again as on a fresh page load. Those rows stay, marked
   * loading, until the new answer replaces them; given retainedNodeId, only that host's rows stay.
   * A reply that arrives later names a request id no map holds any more, and every receive path
   * returns false for an id it does not hold.
   */
  public invalidate(retainedNodeId?: string): void {
    const retained = new Map<string, Extract<CorpusListingState, { kind: "listing" }>>();
    const keeps = (nodeId: string): boolean => retainedNodeId === undefined || nodeId === retainedNodeId;
    for (const [nodeId, rootRequestId] of this.#listingRequestIdsByNode) {
      const state = this.#listingStates.get(rootRequestId);
      if (state?.kind === "listing" && state.entries.length > 0 && keeps(nodeId)) retained.set(nodeId, state);
    }
    for (const [nodeId, state] of this.#retainedListings) {
      if (!retained.has(nodeId) && keeps(nodeId)) retained.set(nodeId, state);
    }
    this.#discardAll();
    this.#invalidations += 1;
    for (const [nodeId, state] of retained) this.#retainedListings.set(nodeId, keptListing(state));
    this.#publish();
  }

  /** Forgets every request and answer, kept rows included, as signing out or a host change does. */
  public clear(): void {
    this.#discardAll();
    this.#clears += 1;
    this.#hostNodeId = undefined;
    this.#publish();
  }

  #discardAll(): void {
    this.#listingLifecycle?.cancelUnsent();
    for (const aggregate of this.#listingAggregates.values()) aggregate.scheduler.cancel();
    this.#retainedListings.clear();
    this.#documentRequests.clear();
    this.#documentRequestIdsByKey.clear();
    this.#statusRequests.clear();
    this.#statusRequestIdsByNode.clear();
    this.#listingRequests.clear();
    this.#listingRequestIdsByNode.clear();
    this.#listingStates.clear();
    this.#listingAggregates.clear();
    this.#listingPumps.clear();
  }

  public cancelListingWork(reason = "listing work stopped before completion"): void {
    this.#listingLifecycle?.cancelUnsent();
    if (this.#settleListingWork(reason)) this.#publish();
  }

  public replaceListingHost(nodeId: string): void {
    let changed = false;
    for (const existingNodeId of this.#retainedListings.keys()) {
      if (existingNodeId !== nodeId) this.#retainedListings.delete(existingNodeId);
    }
    for (const [existingNodeId, rootRequestId] of this.#listingRequestIdsByNode) {
      if (existingNodeId === nodeId) continue;
      this.#listingLifecycle?.cancelUnsent();
      this.#deleteListingTree(rootRequestId);
      this.#listingRequestIdsByNode.delete(existingNodeId);
      changed = true;
    }
    if (changed) this.#publish();
  }

  #receiveDocument(message: CorpusDocumentMessage): boolean {
    const request = this.#documentRequests.get(message.requestId);
    if (request === undefined || request.state.kind !== "pending") {
      return false;
    }
    if (!request.key.endsWith(`\u0000${message.relativePath}`)) {
      return false;
    }
    this.#documentRequests.set(message.requestId, {
      ...request,
      state: { kind: "document", document: message },
    });
    this.#publish();
    return true;
  }

  #receiveStatus(message: CorpusStateMessage): boolean {
    const request = this.#statusRequests.get(message.requestId);
    if (request === undefined || request.state.kind !== "pending") {
      return false;
    }
    this.#statusRequests.set(message.requestId, {
      ...request,
      state: { kind: "state", state: message },
    });
    this.#publish();
    return true;
  }

  #receiveError(
    requestId: string,
    code: ErrorMessage["code"],
    message: string,
  ): boolean {
    const documentRequest = this.#documentRequests.get(requestId);
    if (documentRequest?.state.kind === "pending") {
      this.#documentRequests.set(requestId, {
        ...documentRequest,
        state: { kind: "error", code, message },
      });
      if (code === "no-corpus") this.#markCorpusGone(nodeIdOfDocumentKey(documentRequest.key), message);
      this.#publish();
      return true;
    }
    const statusRequest = this.#statusRequests.get(requestId);
    if (statusRequest?.state.kind === "pending") {
      this.#statusRequests.set(requestId, {
        ...statusRequest,
        state: { kind: "error", code, message },
      });
      if (code === "no-corpus") this.#markCorpusGone(statusRequest.nodeId, message);
      this.#publish();
      return true;
    }
    const listingRequest = this.#listingRequests.get(requestId);
    const listingAggregate = listingRequest === undefined
      ? undefined
      : this.#listingAggregates.get(listingRequest.rootRequestId);
    if (
      listingRequest !== undefined
      && listingAggregate?.scheduler.hasPending(requestId) === true
      && code === "no-corpus"
    ) {
      return this.#settleListingAsNoCorpus(listingRequest.rootRequestId, message);
    }
    if (
      listingRequest !== undefined
      && listingAggregate?.scheduler.hasPending(requestId) === true
    ) {
      listingAggregate.scheduler.settle(requestId);
      listingAggregate.generation = listingRequest.kind === "documents"
        ? failCorpusDocumentTraversal(listingAggregate.generation, message)
        : failCorpusPrefixTraversal(listingAggregate.generation, message);
      if (listingAggregate.generation.phase === "terminal") {
        listingAggregate.scheduler.cancel();
      }
      if (!this.#listingPumps.has(listingRequest.rootRequestId)) {
        this.#pumpListingQueue(listingRequest.rootRequestId);
      }
      this.#publishListing(listingRequest.rootRequestId);
      this.#publish();
      return true;
    }
    return false;
  }

  // Any no-corpus answer means the corpus is gone, so the host's listing and kept rows go with it.
  #markCorpusGone(nodeId: string, message: string): void {
    this.#retainedListings.delete(nodeId);
    const rootRequestId = this.#listingRequestIdsByNode.get(nodeId);
    if (rootRequestId !== undefined) {
      this.#settleListingAsNoCorpus(rootRequestId, message);
      return;
    }
    const goneRequestId = `no-corpus:${nodeId}`;
    this.#listingRequestIdsByNode.set(nodeId, goneRequestId);
    this.#listingStates.set(goneRequestId, { kind: "no-corpus", message });
  }

  // Replaces the whole listing, retained rows included, since no page of a missing corpus can load.
  #settleListingAsNoCorpus(rootRequestId: string, message: string): boolean {
    this.#listingAggregates.get(rootRequestId)?.scheduler.cancel();
    this.#listingAggregates.delete(rootRequestId);
    this.#listingStates.set(rootRequestId, { kind: "no-corpus", message });
    this.#publish();
    return true;
  }

  #receivePrefixListing(message: CorpusPrefixListingMessage): boolean {
    const request = this.#listingRequests.get(message.requestId);
    if (request === undefined
      || request.kind !== "prefixes"
      || request.prefix !== message.prefix
      || request.cursor !== message.cursor) return false;
    const aggregate = this.#listingAggregates.get(request.rootRequestId);
    if (aggregate === undefined || !aggregate.scheduler.settle(message.requestId)) return false;
    aggregate.generation = acceptCorpusPrefixPage(aggregate.generation, {
      readAt: message.readAt,
      directDocumentCount: message.directDocumentCount,
      prefixes: message.prefixes,
      nextCursor: message.nextCursor,
      countsComplete: message.countsComplete,
    });
    if (aggregate.generation.directoryCounts === "pending" && message.nextCursor !== null) {
      aggregate.scheduler.enqueue({
        kind: "prefixes",
        nodeId: request.nodeId,
        prefix: request.prefix,
        depth: 0,
        cursor: message.nextCursor,
        priority: "normal",
      });
    }
    this.#pumpListingQueue(request.rootRequestId);
    this.#publishListing(request.rootRequestId);
    this.#publish();
    return true;
  }

  #pumpListingQueue(rootRequestId: string): void {
    const aggregate = this.#listingAggregates.get(rootRequestId);
    if (
      aggregate === undefined
      || this.#listingPumps.has(rootRequestId)
    ) return;
    this.#listingPumps.add(rootRequestId);
    try {
      let operation: CorpusListingOperation | undefined;
      while ((operation = aggregate.scheduler.next()) !== undefined) {
        const requester = operation.kind === "documents" ? this.#requestListing : this.#requestPrefixes;
        const unavailableReason = operation.kind === "documents"
          ? "child listing unavailable"
          : "prefix listing unavailable";
        const followupRequestId = requester?.(
          operation.nodeId,
          operation.prefix,
          operation.depth,
          operation.cursor,
          operation.priority,
        ) ?? null;
        if (followupRequestId === null) {
          aggregate.generation = operation.kind === "documents"
            ? failCorpusDocumentTraversal(aggregate.generation, unavailableReason)
            : failCorpusPrefixTraversal(aggregate.generation, unavailableReason);
        }
      }
    } finally {
      this.#listingPumps.delete(rootRequestId);
    }
  }

  #publishListing(rootRequestId: string): void {
    const aggregate = this.#listingAggregates.get(rootRequestId);
    const rootRequest = this.#listingRequests.get(rootRequestId);
    const currentState = this.#listingStates.get(rootRequestId);
    if (
      aggregate === undefined
      || rootRequest === undefined
      || (currentState?.kind !== "pending" && currentState?.kind !== "listing")
    ) return;
    const visible = visibleCorpusResult(aggregate.generation);
    if (aggregate.generation.phase === "pending" && aggregate.generation.retained === null) return;
    // A re-ask that ended before any page arrived leaves only the kept rows, which it did not confirm.
    const refreshFailed = aggregate.generation.phase === "terminal"
      && aggregate.generation.readAt === null
      && aggregate.generation.retained !== null
      ? aggregate.generation.reasons.join("; ") || "the listing could not be read again"
      : undefined;
    const listingReasons: string[] = [];
    if (aggregate.generation.phase !== "terminal") listingReasons.push("listing loading");
    if (refreshFailed !== undefined) listingReasons.push(`re-read failed: ${refreshFailed}`);
    else if (aggregate.generation.reasons.length > 0) {
      listingReasons.push(`listing incomplete: ${aggregate.generation.reasons.join("; ")}`);
    }
    const note = listingReasons.length === 0 ? null : listingReasons.join("; ");
    this.#listingStates.set(rootRequestId, {
      ...(refreshFailed === undefined ? {} : { refreshFailed }),
      kind: "listing",
      nodeId: rootRequest.nodeId,
      entries: [...visible.rows.values()].sort((leftEntry, rightEntry) => {
        if (leftEntry.relativePath < rightEntry.relativePath) return -1;
        if (leftEntry.relativePath > rightEntry.relativePath) return 1;
        return 0;
      }),
      truncated: refreshFailed !== undefined
        || aggregate.generation.phase !== "terminal"
        || aggregate.generation.documentCoverage !== "complete"
        || aggregate.generation.directoryCounts !== "complete",
      readAt: visible.readAt,
      note,
      phase: aggregate.generation.phase,
      documentCoverage: aggregate.generation.documentCoverage,
      directoryCounts: aggregate.generation.directoryCounts,
      reasons: aggregate.generation.reasons,
    });
  }

  #settleListingWork(reason: string): boolean {
    let changed = false;
    for (const rootRequestId of this.#listingRequestIdsByNode.values()) {
      const state = this.#listingStates.get(rootRequestId);
      const aggregate = this.#listingAggregates.get(rootRequestId);
      if (aggregate !== undefined) {
        const terminated = terminateCorpusResultGeneration(aggregate.generation, reason);
        if (terminated === aggregate.generation) continue;
        aggregate.generation = terminated;
        aggregate.scheduler.cancel();
        this.#publishListing(rootRequestId);
        changed = true;
        continue;
      }
      if (state?.kind === "pending") {
        this.#listingStates.set(rootRequestId, { kind: "unknown", message: reason });
        changed = true;
      } else if (
        state?.kind === "listing"
        && state.note?.includes("listing loading") === true
      ) {
        this.#listingStates.set(rootRequestId, terminalListingState(state, reason));
        changed = true;
      }
    }
    return changed;
  }

  #deleteListingTree(rootRequestId: string): void {
    this.#listingAggregates.get(rootRequestId)?.scheduler.cancel();
    for (const [requestId, request] of this.#listingRequests) {
      if (request.rootRequestId === rootRequestId) this.#listingRequests.delete(requestId);
    }
    this.#listingStates.delete(rootRequestId);
    this.#listingAggregates.delete(rootRequestId);
    this.#listingPumps.delete(rootRequestId);
  }

  #publish(): void {
    for (const listener of this.#listeners) {
      listener();
    }
  }
}

const defaultCorpusTransport: CorpusTransportContextValue = {
  store: new CorpusStateStore(),
  requestStatus: () => null,
  readDocument: () => null,
  cancelDocument: () => undefined,
};
const corpusTransportContext = createContext<CorpusTransportContextValue>(defaultCorpusTransport);

export function CorpusProvider({
  value,
  children,
}: {
  readonly value: CorpusTransportContextValue;
  readonly children: ReactNode;
}): React.JSX.Element {
  return createElement(corpusTransportContext.Provider, { value }, children);
}

export function useCorpusTransport(): CorpusTransportContextValue {
  return useContext(corpusTransportContext);
}



export function useCorpusStatus(nodeId: string | undefined): CorpusStatusState | undefined {
  const { store } = useCorpusTransport();
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getSnapshot = useCallback(
    (): CorpusStatusState | undefined => nodeId === undefined ? undefined : store.getStatus(nodeId),
    [nodeId, store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useCorpusDocument(
  nodeId: string | undefined,
  relativePath: string | undefined,
): CorpusDocumentState | undefined {
  const { store } = useCorpusTransport();
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getSnapshot = useCallback(
    (): CorpusDocumentState | undefined => nodeId === undefined || relativePath === undefined
      ? undefined
      : store.getDocument(nodeId, relativePath),
    [nodeId, relativePath, store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useCorpusListingRequested(nodeId: string | undefined): boolean {
  const { store } = useCorpusTransport();
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getSnapshot = useCallback(
    (): boolean => nodeId !== undefined && store.hasListingRequest(nodeId),
    [nodeId, store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

export function useCorpusListing(nodeId: string | undefined): CorpusListingState | undefined {
  const { store } = useCorpusTransport();
  const subscribe = useCallback((listener: () => void) => store.subscribe(listener), [store]);
  const getSnapshot = useCallback(
    (): CorpusListingState | undefined => nodeId === undefined ? undefined : store.getListing(nodeId),
    [nodeId, store],
  );
  return useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
}

function answerMayBeStale(state: CorpusDocumentState | CorpusStatusState): boolean {
  return state.kind === "unknown" || (state.kind === "error" && state.code === "no-corpus");
}

function documentKey(nodeId: string, relativePath: string): string {
  return `${nodeId}\u0000${relativePath}`;
}

// The rows as a new re-ask starts: loading, and no longer carrying an earlier re-ask's failure.
function keptListing(
  state: Extract<CorpusListingState, { kind: "listing" }>,
): Extract<CorpusListingState, { kind: "listing" }> {
  return {
    kind: "listing",
    nodeId: state.nodeId,
    entries: state.entries,
    truncated: true,
    readAt: state.readAt,
    note: noteWithReason(state.note, "listing loading"),
    phase: state.phase,
    documentCoverage: state.documentCoverage,
    directoryCounts: state.directoryCounts,
    reasons: state.reasons,
  };
}

function nodeIdOfDocumentKey(key: string): string {
  return key.slice(0, key.indexOf("\u0000"));
}
