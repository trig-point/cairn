import { hashKey, QueryClient, QueryObserver, type Query } from "@tanstack/react-query";
import { useEffect } from "react";
import type { TranscriptReadMessage } from "@cairn/contract";

import { machineRosterComplete } from "../../shared/fleet/derive.ts";
import { machineRevoked, type AgentRow, type FleetSnapshot, type MachineFeed } from "../../shared/fleet/model.ts";
import { chatAvailability } from "./availability.ts";
import { createChatSessionController, type ChatClock, type ChatSessionController } from "./controller.ts";
import { ChatEchoStore } from "./echo.ts";
import type { ChatTranscriptTransport } from "./transport.ts";

/** How often an orchestrator's transcript is refreshed while nobody is viewing it. */
export const ORCHESTRATOR_BACKGROUND_REFRESH_MS = 30_000;
/** Idle unobserved lane transcripts kept in TanStack's cache; oldest are dropped past this. */
const MAX_CACHED_IDLE_TRANSCRIPTS = 32;

/** Cached transcripts stay in memory until the idle bound is reached or the agent leaves. */
const CHAT_TRANSCRIPT_GC_TIME_MS = Number.POSITIVE_INFINITY;

const TRANSCRIPT_QUERY_ROOT = "chat-transcript";
const TRANSCRIPT_READ_CAPABILITY = "transcript.read";

export interface ChatTranscriptKey {
  readonly nodeId: string;
  readonly vendor: TranscriptReadMessage["vendor"];
  /** The provider session: a /clear starts a new one, and with it a new cache entry. */
  readonly sessionId: string;
}

export function chatTranscriptQueryKey(key: ChatTranscriptKey): readonly [string, string, string, string] {
  return [TRANSCRIPT_QUERY_ROOT, key.nodeId, key.vendor, key.sessionId];
}

function keyId(key: ChatTranscriptKey): string {
  return hashKey(chatTranscriptQueryKey(key));
}

/** What the fleet lists right now, so the cache knows what to prefetch and what has gone. */
export interface ChatTranscriptListing {
  /** Machines whose feed is live and serves transcripts; only they may prefetch orchestrators. */
  readonly liveNodes: ReadonlySet<string>;
  /** Machines still registered in Cairn; absent ones drop their pins and cached chats. */
  readonly knownNodes?: ReadonlySet<string>;
  /** Live transcript-serving machines with a complete roster; only their entries may be judged gone. */
  readonly completeNodes?: ReadonlySet<string>;
  readonly panes: readonly { nodeId: string; paneId: string }[];
  /** Every session the live machines list, orchestrators included. */
  readonly sessions: readonly ChatTranscriptKey[];
  /** The sessions the rail shows as orchestrators. */
  readonly orchestrators: readonly ChatTranscriptKey[];
  /** `machine\0paneId` for listed rows currently carrying no session ID. */
  readonly sessionlessPanes?: ReadonlySet<string>;
  /** Maps cached session key id to its `machine\0paneId`, so a sessionless row is not judged gone. */
  readonly panesBySession?: ReadonlyMap<string, string>;
}

type ListedAgent = Pick<AgentRow, "agentKind" | "machine" | "sessionId" | "paneId" | "rosterPending">;

function paneKeyOf(nodeId: string, paneId: string): string {
  return `${nodeId}\u0000${paneId}`;
}

function transcriptKeyOf(agent: ListedAgent, feeds: readonly MachineFeed[]): ChatTranscriptKey | null {
  const availability = chatAvailability(agent, feeds.find((feed) => feed.machine === agent.machine));
  if (availability.kind !== "available" || availability.sessionId === null) {
    return null;
  }
  return { nodeId: agent.machine, vendor: availability.vendor, sessionId: availability.sessionId };
}

/** The listing for `ChatTranscriptCache.sync`, given the agents the rail labels orchestrators. */
export function chatTranscriptListing(
  agents: readonly ListedAgent[],
  feeds: readonly MachineFeed[],
  orchestrators: readonly ListedAgent[],
): ChatTranscriptListing {
  const keysOf = (rows: readonly ListedAgent[]): ChatTranscriptKey[] =>
    rows.flatMap((row) => transcriptKeyOf(row, feeds) ?? []);
  // A socket flap keeps feeds live but withdraws their capabilities; a reconnect also marks rows
  // pending or rosterComplete false. Only a complete live roster proves a session has gone.
  const knownNodes = new Set(feeds.filter((feed) => !machineRevoked(feed)).map((feed) => feed.machine));
  const liveNodes = new Set(feeds
    .filter((feed) => feed.feed === "live" && feed.actionCapabilities?.includes(TRANSCRIPT_READ_CAPABILITY) === true)
    .map((feed) => feed.machine));
  const roster = { agents, feeds } as FleetSnapshot;
  const completeNodes = new Set(feeds
    .filter((feed) => liveNodes.has(feed.machine) && machineRosterComplete(roster, feed.machine))
    .map((feed) => feed.machine));
  const sessionlessPanes = new Set(agents
    .filter((agent) => agent.sessionId === null)
    .map((agent) => paneKeyOf(agent.machine, agent.paneId)));
  const panesBySession = new Map<string, string>();
  for (const agent of agents) {
    const key = transcriptKeyOf(agent, feeds);
    if (key !== null) panesBySession.set(keyId(key), paneKeyOf(agent.machine, agent.paneId));
  }
  return {
    liveNodes,
    knownNodes,
    completeNodes,
    sessions: keysOf(agents),
    panes: agents.map((agent) => ({ nodeId: agent.machine, paneId: agent.paneId })),
    orchestrators: keysOf(orchestrators),
    sessionlessPanes,
    panesBySession,
  };
}

export interface PageVisibility {
  readonly hidden: () => boolean;
  readonly subscribe: (listener: () => void) => () => void;
}

const alwaysVisible: PageVisibility = { hidden: () => false, subscribe: () => () => undefined };

type TranscriptQueryKey = ReturnType<typeof chatTranscriptQueryKey>;
type TranscriptQuery = Query<unknown, Error, unknown, TranscriptQueryKey>;

/**
 * A transcript as the cache holds it: one controller and one TanStack query for the entry's whole
 * life. The query's observers decide when TanStack may collect it, never a replacement query.
 */
interface CachedTranscript {
  readonly key: ChatTranscriptKey;
  readonly controller: ChatSessionController;
  readonly query: TranscriptQuery;
  /** False once the fleet no longer lists the session; a chat still showing it keeps it until it closes. */
  listed: boolean;
  viewers: number;
  /** Ends the observer that keeps an orchestrator's transcript from ever being collected. */
  unpin: (() => void) | null;
  echoUnpin: (() => void) | null;
  paneKey: string | undefined;
  opening: boolean;
}

interface ChatTranscriptHold {
  readonly controller: ChatSessionController;
  /** The chat stopped showing the transcript; the cache keeps it until the idle bound or removal. */
  readonly release: () => void;
}

export interface ChatTranscriptCacheOptions {
  readonly transport: Pick<ChatTranscriptTransport, "readTranscript" | "store">;
  readonly clock: ChatClock;
  readonly intervalMs: number;
  readonly visibility?: PageVisibility;
  readonly queryClient?: QueryClient;
  readonly backgroundRefreshMs?: number;
  readonly maxCachedIdle?: number;
}

/**
 * Each chat transcript lives in a TanStack Query cache entry keyed by machine, vendor and provider
 * session. An orchestrator's entry is pinned by an observer and refreshes in the background; lane
 * entries stay cached until evicted by the idle bound or removed on a complete roster without them.
 */
export class ChatTranscriptCache {
  public readonly queryClient: QueryClient;
  public readonly echoes = new ChatEchoStore(() => this.#syncEchoPins());
  readonly #transport: ChatTranscriptCacheOptions["transport"];
  readonly #clock: ChatClock;
  readonly #visibility: PageVisibility;
  readonly #backgroundRefreshMs: number;
  readonly #maxCachedIdle: number;
  readonly #entries = new Map<string, CachedTranscript>();
  #liveNodes = new Set<string>();
  readonly #stopWatching: () => void;
  #intervalMs: number;

  public constructor(options: ChatTranscriptCacheOptions) {
    this.queryClient = options.queryClient ?? new QueryClient();
    this.#transport = options.transport;
    this.#clock = options.clock;
    this.#visibility = options.visibility ?? alwaysVisible;
    this.#backgroundRefreshMs = options.backgroundRefreshMs ?? ORCHESTRATOR_BACKGROUND_REFRESH_MS;
    this.#maxCachedIdle = options.maxCachedIdle ?? MAX_CACHED_IDLE_TRANSCRIPTS;
    this.#intervalMs = options.intervalMs;
    const stopCacheEvents = this.queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "removed") {
        this.#forget(event.query);
      }
    });
    const stopVisibility = this.#visibility.subscribe(() => this.#syncBackground());
    this.#stopWatching = () => {
      stopCacheEvents();
      stopVisibility();
    };
  }

  /** The operator's chat refresh setting, which a shown transcript polls at. */
  public setIntervalMs(intervalMs: number): void {
    this.#intervalMs = intervalMs;
    for (const entry of this.#entries.values()) entry.controller.setIntervalMs(intervalMs);
  }

  /** A chat shows the transcript: it is kept while shown, created and read if it was not cached. */
  public hold(key: ChatTranscriptKey): ChatTranscriptHold {
    const id = keyId(key);
    const entry = this.#entries.get(id) ?? this.#create(key);
    this.#touch(id, entry);
    entry.viewers += 1;
    const unsubscribe = this.#observe(entry);
    this.#prune();
    this.#syncBackground();
    let released = false;
    return {
      controller: entry.controller,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        entry.viewers -= 1;
        this.#touch(id, entry);
        unsubscribe();
        if (!entry.listed && entry.viewers === 0) {
          this.#drop(entry);
        } else {
          this.#prune();
        }
        this.#syncBackground();
      },
    };
  }

  /** Applies what the fleet lists: prefetch new orchestrators, drop transcripts proven gone. */
  public sync(listing: ChatTranscriptListing): void {
    this.echoes.syncPanes(listing.liveNodes, listing.panes);
    this.#liveNodes = new Set(listing.liveNodes);
    const completeNodes = listing.completeNodes ?? new Set<string>();
    const listed = new Set([...listing.sessions, ...listing.orchestrators].map(keyId));
    const orchestratorIds = new Set(listing.orchestrators.map(keyId));
    for (const [id, entry] of this.#entries) {
      if (listing.knownNodes !== undefined && !listing.knownNodes.has(entry.key.nodeId)) {
        this.remove(entry.key);
        continue;
      }
      if (listed.has(id)) {
        entry.listed = true;
        entry.paneKey = listing.panesBySession?.get(id) ?? entry.paneKey;
        if (!orchestratorIds.has(id)) this.#unpin(entry);
      } else if (completeNodes.has(entry.key.nodeId)) {
        // Still listed without a session: keep cached, but stop pinning and count in the idle bound.
        if (entry.paneKey !== undefined && listing.sessionlessPanes?.has(entry.paneKey) === true) this.#unpin(entry);
        else this.remove(entry.key);
      }
    }
    for (const key of listing.orchestrators) {
      if (listing.liveNodes.has(key.nodeId)) {
        const entry = this.#entries.get(keyId(key)) ?? this.#create(key);
        entry.paneKey = listing.panesBySession?.get(keyId(key)) ?? entry.paneKey;
        this.#pin(entry);
      }
    }
    this.#syncBackground();
  }

  /** Drops a transcript: its agent was killed, closed or cleared. A chat still showing it keeps it until it closes. */
  public remove(key: ChatTranscriptKey): void {
    const entry = this.#entries.get(keyId(key));
    if (entry === undefined) {
      this.echoes.removeSession(key);
      return;
    }
    entry.listed = false;
    this.#unpin(entry);
    if (entry.viewers === 0) {
      this.#drop(entry);
    }
  }

  public dispose(): void {
    this.echoes.clear();
    this.#stopWatching();
    for (const entry of [...this.#entries.values()]) {
      entry.controller.dispose();
      this.queryClient.getQueryCache().remove(entry.query);
    }
    this.#entries.clear();
  }

  #create(key: ChatTranscriptKey): CachedTranscript {
    const id = keyId(key);
    const entryRef: { current: CachedTranscript | undefined } = { current: undefined };
    const controller = createChatSessionController({
      nodeId: key.nodeId,
      sessionId: key.sessionId,
      vendor: key.vendor,
      readTranscript: this.#transport.readTranscript,
      abandonRead: (requestId, ignoreLatePage) => this.#transport.store.abandon(requestId, ignoreLatePage),
      clock: this.#clock,
      intervalMs: this.#intervalMs,
      onOpeningChange: (opening) => {
        if (entryRef.current === undefined) return;
        entryRef.current.opening = opening;
        this.#syncBackground();
      },
    });
    const query: TranscriptQuery = this.queryClient.getQueryCache().build(
      this.queryClient,
      this.queryClient.defaultQueryOptions({ queryKey: chatTranscriptQueryKey(key), gcTime: CHAT_TRANSCRIPT_GC_TIME_MS }),
    );
    const entry: CachedTranscript = { key, controller, query, listed: true, viewers: 0, unpin: null, echoUnpin: null, paneKey: undefined, opening: false };
    entryRef.current = entry;
    query.setData(entry, { manual: true });
    this.#entries.set(id, entry);
    this.#syncEchoPins();
    return entry;
  }

  #touch(id: string, entry: CachedTranscript): void {
    if (!this.#entries.has(id)) return;
    this.#entries.delete(id);
    this.#entries.set(id, entry);
  }

  #hasOpeningViewer(): boolean {
    return [...this.#entries.values()].some((entry) => entry.opening);
  }

  #syncBackground(): void {
    const defer = this.#hasOpeningViewer();
    for (const entry of this.#entries.values()) this.#applyBackground(entry, defer);
  }

  #prune(): void {
    const idle = [...this.#entries.values()].filter((entry) => entry.query.getObserversCount() === 0);
    for (const entry of idle.slice(0, Math.max(0, idle.length - this.#maxCachedIdle))) {
      this.#drop(entry);
    }
  }

  #pin(entry: CachedTranscript): void {
    entry.unpin ??= this.#observe(entry);
    this.#applyBackground(entry, this.#hasOpeningViewer());
  }

  /** With its pin gone and nobody viewing it, TanStack keeps it until the idle bound or removal. */
  #unpin(entry: CachedTranscript): void {
    if (entry.unpin === null) return;
    entry.unpin();
    entry.unpin = null;
    this.#touch(keyId(entry.key), entry);
    this.#applyBackground(entry, this.#hasOpeningViewer());
    this.#prune();
  }

  /** TanStack never collects a query while an observer is subscribed to it. */
  #observe(entry: CachedTranscript): () => void {
    const observer = new QueryObserver<unknown, Error, unknown, unknown, TranscriptQueryKey>(this.queryClient, {
      queryKey: chatTranscriptQueryKey(entry.key),
      enabled: false,
      // An observer's options reach the query; a larger gcTime here would outlive the pin.
      gcTime: CHAT_TRANSCRIPT_GC_TIME_MS,
    });
    return observer.subscribe(() => undefined);
  }

  #applyBackground(entry: CachedTranscript, defer = this.#hasOpeningViewer()): void {
    const following = entry.listed && entry.unpin !== null && this.#liveNodes.has(entry.key.nodeId)
      && !this.#visibility.hidden() && (entry.controller.isActive() || !defer);
    const pinnedMs = following ? this.#backgroundRefreshMs : null;
    entry.controller.setBackgroundIntervalMs(pinnedMs);
  }

  #drop(entry: CachedTranscript): void {
    this.queryClient.getQueryCache().remove(entry.query);
  }

  // A pending echo must survive eviction while the receipt is still awaited.
  #syncEchoPins(): void {
    let unpinned = false;
    for (const entry of this.#entries.values()) {
      if (this.echoes.hasPending(entry.key)) {
        entry.echoUnpin ??= this.#observe(entry);
      } else if (entry.echoUnpin !== null) {
        entry.echoUnpin();
        entry.echoUnpin = null;
        unpinned = true;
      }
    }
    if (unpinned) this.#prune();
  }

  /** The entry's own query left TanStack's cache, by collection or by drop. */
  #forget(query: unknown): void {
    for (const [id, entry] of this.#entries) {
      if (entry.query !== query) {
        continue;
      }
      entry.opening = false;
      entry.controller.dispose();
      this.#entries.delete(id);
      entry.echoUnpin?.();
      this.echoes.removeSession(entry.key);
      return;
    }
  }
}

const documentVisibility: PageVisibility = {
  hidden: () => typeof document !== "undefined" && document.hidden,
  subscribe: (listener) => {
    if (typeof document === "undefined") {
      return () => undefined;
    }
    document.addEventListener("visibilitychange", listener);
    return () => document.removeEventListener("visibilitychange", listener);
  },
};

// One cache per page connection, so a transcript read on one agent page is still there on the next.
const cachesByTransport = new Map<ChatTranscriptCacheOptions["transport"], ChatTranscriptCache>();

export function chatTranscriptCacheFor(
  transport: ChatTranscriptCacheOptions["transport"],
  clock: ChatClock,
  intervalMs: number,
): ChatTranscriptCache {
  let cache = cachesByTransport.get(transport);
  if (cache === undefined) {
    cache = new ChatTranscriptCache({ transport, clock, intervalMs, visibility: documentVisibility });
    cachesByTransport.set(transport, cache);
  }
  return cache;
}

/** Sign-out: every cached transcript and its refresh loop ends, and the next page connection starts empty. */
export function resetChatTranscriptCaches(): void {
  for (const cache of cachesByTransport.values()) cache.dispose();
  cachesByTransport.clear();
}

export function useChatTranscriptCache(
  transport: ChatTranscriptCacheOptions["transport"],
  clock: ChatClock,
  intervalMs: number,
): ChatTranscriptCache {
  const cache = chatTranscriptCacheFor(transport, clock, intervalMs);
  useEffect(() => {
    cache.setIntervalMs(intervalMs);
  }, [cache, intervalMs]);
  return cache;
}
