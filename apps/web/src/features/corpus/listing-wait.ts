import type { CorpusListingState } from "./state.ts";

/**
 * How long the corpus route holds navigation for the first listing page. Past this the page
 * mounts and its own "Loading documents" panel, which names failures, takes over the wait.
 */
export const CORPUS_LISTING_WAIT_BOUND_MS = 500;
/** Above the wait bound, so the router's full-page pending screen never replaces the page for the corpus. */
export const CORPUS_ROUTE_PENDING_MS = 2_000;

export type CorpusListingWaitOutcome = "listing" | "no-corpus" | "error" | "not-ready" | "no-host" | "bound";

export type CorpusListingWaitTransport = Readonly<{
  store: Readonly<{
    getListing: (nodeId: string) => CorpusListingState | undefined;
    hasListingRequest: (nodeId: string) => boolean;
    isListingGenerationCurrent: (nodeId: string, rootRequestId: string) => boolean;
    subscribe: (listener: () => void) => () => void;
  }>;
  hostNodeId?: string | undefined;
  ready?: boolean;
  requestStatus: (nodeId: string) => unknown;
  requestListing?: ((nodeId: string) => string | null) | undefined;
}>;

export type CorpusListingWaitClock = Readonly<{
  setTimeout: (callback: () => void, delayMilliseconds: number) => unknown;
  clearTimeout: (handle: unknown) => void;
}>;

const browserClock: CorpusListingWaitClock = {
  setTimeout: (callback, delayMilliseconds) => globalThis.setTimeout(callback, delayMilliseconds),
  clearTimeout: (handle) => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
};

// One entry per store: for each node, the root listing request the latest loader run sent and no page has claimed.
const loaderAsks = new WeakMap<object, Map<string, string>>();

function recordLoaderAsk(store: object, nodeId: string, rootRequestId: string): void {
  const asks = loaderAsks.get(store) ?? new Map<string, string>();
  loaderAsks.set(store, asks);
  asks.set(nodeId, rootRequestId);
}

// Without a node, an earlier run's marker could name any node, so all of them go.
function forgetLoaderAsk(store: object, nodeId: string | undefined): void {
  if (nodeId === undefined) loaderAsks.delete(store);
  else loaderAsks.get(store)?.delete(nodeId);
}

/**
 * True when the corpus route's loader sent this node's root listing on the current visit, no page
 * has claimed it yet, and the store still holds that request as the node's live listing. The
 * first caller claims it, so the page asks whenever the loader's request is gone or never existed.
 */
export function claimLoaderAsk(
  store: Pick<CorpusListingWaitTransport["store"], "isListingGenerationCurrent">,
  nodeId: string,
): boolean {
  const asks = loaderAsks.get(store);
  const rootRequestId = asks?.get(nodeId);
  if (rootRequestId === undefined) return false;
  asks?.delete(nodeId);
  return store.isListingGenerationCurrent(nodeId, rootRequestId);
}

function settledOutcome(listing: CorpusListingState | undefined): CorpusListingWaitOutcome | undefined {
  if (listing === undefined || listing.kind === "pending") return undefined;
  if (listing.kind === "listing") return "listing";
  if (listing.kind === "no-corpus") return "no-corpus";
  return "error";
}

/**
 * Asks for the corpus listing when nothing has, then resolves on the first listing page, an
 * error, no corpus, a transport that is not ready, or the bound, whichever comes first. It
 * never rejects, so the route always renders.
 */
export function awaitCorpusListing(
  transport: CorpusListingWaitTransport | undefined,
  requestedNodeId: string | undefined,
  clock: CorpusListingWaitClock = browserClock,
  boundMilliseconds: number = CORPUS_LISTING_WAIT_BOUND_MS,
): Promise<CorpusListingWaitOutcome> {
  const nodeId = requestedNodeId ?? transport?.hostNodeId;
  if (transport !== undefined) forgetLoaderAsk(transport.store, nodeId);
  if (transport?.ready !== true) return Promise.resolve("not-ready");
  if (nodeId === undefined) return Promise.resolve("no-host");
  const { store } = transport;
  if (!store.hasListingRequest(nodeId)) {
    transport.requestStatus(nodeId);
    const rootRequestId = transport.requestListing?.(nodeId);
    if (typeof rootRequestId === "string") recordLoaderAsk(store, nodeId, rootRequestId);
  }
  const alreadySettled = settledOutcome(store.getListing(nodeId));
  if (alreadySettled !== undefined) return Promise.resolve(alreadySettled);
  return new Promise((resolvePromise) => {
    let unsubscribe: () => void = () => undefined;
    const finish = (outcome: CorpusListingWaitOutcome): void => {
      unsubscribe();
      clock.clearTimeout(boundTimer);
      resolvePromise(outcome);
    };
    const boundTimer = clock.setTimeout(() => finish("bound"), boundMilliseconds);
    unsubscribe = store.subscribe(() => {
      const outcome = settledOutcome(store.getListing(nodeId));
      if (outcome !== undefined) finish(outcome);
    });
  });
}
