import { hashKey, QueryClient, QueryObserver, type Query } from "@tanstack/react-query";
import { useEffect } from "react";
import type { TranscriptReadMessage } from "@cairn/contract";

import type { AgentRow, MachineFeed } from "../../shared/fleet/model.ts";
import { chatAvailability } from "./availability.ts";
import { createChatSessionController, type ChatClock, type ChatSessionController } from "./controller.ts";
import { ChatEchoStore } from "./echo.ts";
import type { ChatTranscriptTransport } from "./transport.ts";

/** How often an orchestrator's transcript is refreshed while nobody is viewing it. */
export const ORCHESTRATOR_BACKGROUND_REFRESH_MS = 30_000;

/** TanStack's browser default, stated so a transcript expires the same way wherever the cache runs. */
const CHAT_TRANSCRIPT_GC_TIME_MS = 5 * 60 * 1_000;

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
  /** Machines whose feed is live and serves transcripts; only their transcripts can be judged gone. */
  readonly liveNodes: ReadonlySet<string>;
  readonly panes: readonly { nodeId: string; paneId: string }[];
  /** Every session the live machines list, orchestrators included. */
  readonly sessions: readonly ChatTranscriptKey[];
  /** The sessions the rail shows as orchestrators. */
  readonly orchestrators: readonly ChatTranscriptKey[];
}

type ListedAgent = Pick<AgentRow, "agentKind" | "machine" | "sessionId" | "paneId">;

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
  return {
    // A socket flap keeps feeds live but withdraws their capabilities; only a machine still serving
    // transcripts can show that a session has gone.
    liveNodes: new Set(feeds
      .filter((feed) => feed.feed === "live" && feed.actionCapabilities?.includes(TRANSCRIPT_READ_CAPABILITY) === true)
      .map((feed) => feed.machine)),
    sessions: keysOf(agents),
    panes: agents.map((agent) => ({ nodeId: agent.machine, paneId: agent.paneId })),
    orchestrators: keysOf(orchestrators),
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
  /** Holds that keep it read at the shown interval, whether a chat shows it or not. */
  followers: number;
  /** Ends the observer that keeps an orchestrator's transcript from ever being collected. */
  unpin: (() => void) | null;
  echoUnpin: (() => void) | null;
}

export interface ChatTranscriptHold {
  readonly controller: ChatSessionController;
  /** The chat stopped showing the transcript; the cache keeps it for its garbage-collection time. */
  readonly release: () => void;
}

export interface ChatTranscriptCacheOptions {
  readonly transport: Pick<ChatTranscriptTransport, "readTranscript" | "store">;
  readonly clock: ChatClock;
  readonly intervalMs: number;
  readonly visibility?: PageVisibility;
  readonly queryClient?: QueryClient;
  readonly backgroundRefreshMs?: number;
}

/**
 * Each chat transcript lives in a TanStack Query cache entry keyed by machine, vendor and provider
 * session. An orchestrator's entry is pinned by an observer, so it is never collected, and refreshes in
 * the background; other entries are read when opened and collected after the default gcTime.
 */
export class ChatTranscriptCache {
  public readonly queryClient: QueryClient;
  public readonly echoes = new ChatEchoStore(() => this.#syncEchoPins());
  readonly #transport: ChatTranscriptCacheOptions["transport"];
  readonly #clock: ChatClock;
  readonly #visibility: PageVisibility;
  readonly #backgroundRefreshMs: number;
  readonly #entries = new Map<string, CachedTranscript>();
  readonly #stopWatching: () => void;
  #intervalMs: number;

  public constructor(options: ChatTranscriptCacheOptions) {
    this.queryClient = options.queryClient ?? new QueryClient();
    this.#transport = options.transport;
    this.#clock = options.clock;
    this.#visibility = options.visibility ?? alwaysVisible;
    this.#backgroundRefreshMs = options.backgroundRefreshMs ?? ORCHESTRATOR_BACKGROUND_REFRESH_MS;
    this.#intervalMs = options.intervalMs;
    const stopCacheEvents = this.queryClient.getQueryCache().subscribe((event) => {
      if (event.type === "removed") {
        this.#forget(event.query);
      }
    });
    const stopVisibility = this.#visibility.subscribe(() => {
      for (const entry of this.#entries.values()) this.#applyBackground(entry);
    });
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
    const entry = this.#entries.get(keyId(key)) ?? this.#create(key);
    entry.viewers += 1;
    const unsubscribe = this.#observe(entry);
    let released = false;
    return {
      controller: entry.controller,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        entry.viewers -= 1;
        unsubscribe();
        if (!entry.listed && entry.viewers === 0) {
          this.#drop(entry);
        }
      },
    };
  }

  /** A hold that also keeps the transcript read; a shown chat shares the same reader. */
  public follow(key: ChatTranscriptKey): ChatTranscriptHold {
    const hold = this.hold(key);
    const entry = this.#entries.get(keyId(key))!;
    entry.followers += 1;
    this.#applyBackground(entry);
    let released = false;
    return {
      controller: hold.controller,
      release: () => {
        if (released) return;
        released = true;
        entry.followers -= 1;
        this.#applyBackground(entry);
        hold.release();
      },
    };
  }

  /** Applies what the fleet lists: prefetch new orchestrators, drop transcripts whose session has gone. */
  public sync(listing: ChatTranscriptListing): void {
    this.echoes.syncPanes(listing.liveNodes, listing.panes);
    const listed = new Set([...listing.sessions, ...listing.orchestrators].map(keyId));
    const orchestratorIds = new Set(listing.orchestrators.map(keyId));
    for (const [id, entry] of this.#entries) {
      if (listed.has(id)) {
        entry.listed = true;
      } else if (listing.liveNodes.has(entry.key.nodeId)) {
        this.remove(entry.key);
        continue;
      }
      if (!orchestratorIds.has(id)) {
        this.#unpin(entry);
      }
    }
    for (const key of listing.orchestrators) {
      if (listing.liveNodes.has(key.nodeId)) {
        this.#pin(this.#entries.get(keyId(key)) ?? this.#create(key));
      }
    }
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
    const controller = createChatSessionController({
      nodeId: key.nodeId,
      sessionId: key.sessionId,
      vendor: key.vendor,
      readTranscript: this.#transport.readTranscript,
      abandonRead: (requestId) => this.#transport.store.abandon(requestId),
      clock: this.#clock,
      intervalMs: this.#intervalMs,
    });
    const query: TranscriptQuery = this.queryClient.getQueryCache().build(
      this.queryClient,
      this.queryClient.defaultQueryOptions({ queryKey: chatTranscriptQueryKey(key), gcTime: CHAT_TRANSCRIPT_GC_TIME_MS }),
    );
    const entry: CachedTranscript = { key, controller, query, listed: true, viewers: 0, followers: 0, unpin: null, echoUnpin: null };
    query.setData(entry, { manual: true });
    this.#entries.set(keyId(key), entry);
    this.#syncEchoPins();
    return entry;
  }

  #pin(entry: CachedTranscript): void {
    entry.unpin ??= this.#observe(entry);
    this.#applyBackground(entry);
  }

  /** With its pin gone and nobody viewing it, TanStack collects the entry after its gcTime. */
  #unpin(entry: CachedTranscript): void {
    entry.unpin?.();
    entry.unpin = null;
    this.#applyBackground(entry);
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

  #applyBackground(entry: CachedTranscript): void {
    const following = entry.listed && entry.unpin !== null && !this.#visibility.hidden();
    const pinnedMs = following ? this.#backgroundRefreshMs : null;
    entry.controller.setBackgroundIntervalMs(entry.followers > 0 ? this.#intervalMs : pinnedMs);
  }

  #drop(entry: CachedTranscript): void {
    this.queryClient.getQueryCache().remove(entry.query);
  }

  // A pending echo must survive longer than the transcript's idle collection window.
  #syncEchoPins(): void {
    for (const entry of this.#entries.values()) {
      if (this.echoes.hasPending(entry.key)) {
        entry.echoUnpin ??= this.#observe(entry);
      } else {
        entry.echoUnpin?.();
        entry.echoUnpin = null;
      }
    }
  }

  /** The entry's own query left TanStack's cache, by collection or by drop. */
  #forget(query: unknown): void {
    for (const [id, entry] of this.#entries) {
      if (entry.query !== query) {
        continue;
      }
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
