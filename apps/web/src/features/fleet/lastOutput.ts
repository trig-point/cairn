import type { TranscriptReadMessage } from "@cairn/contract";
import {
  TRANSCRIPT_READ_DEADLINE_MS,
  chatAvailability,
  type ChatClock,
  type ChatTranscriptTransport,
  type TranscriptReadOutcome,
} from "../chat/index.ts";
import type { AgentRow, MachineFeed } from "../../shared/fleet/model.ts";

/** How often a visible working row, or one whose last read failed, reads again. */
export const LAST_OUTPUT_REFRESH_MS = 30_000;
/** The sidecar refuses a second read of one session from one connection within this interval. */
export const LAST_OUTPUT_READ_FLOOR_MS = 500;
/** Items per transcript page; a turn of tool calls can push the last agent message back a page or two. */
const LAST_OUTPUT_PAGE_LIMIT = 20;
export const LAST_OUTPUT_MAX_PAGES = 3;
const LAST_OUTPUT_MAX_READS_IN_FLIGHT = 4;
const MAX_TOO_SOON_RETRIES = 3;
/** Sessions remembered once nothing shows them; the least recently shown are dropped first. */
const DEFAULT_MAX_ENTRIES = 256;
/** Finished feed states kept per session beyond the ones on screen. */
const DEFAULT_KEPT_READ_STATES = 8;

export const OUTPUT_UNAVAILABLE_TEXT = "Output unavailable";

/** What a row shows under its name: the agent's own line, nothing yet, or a failed read. */
export type LastOutputReading =
  | { readonly kind: "line"; readonly text: string }
  | { readonly kind: "none" }
  | { readonly kind: "unavailable" };

export type LastOutputRow = Pick<
  AgentRow,
  "machine" | "sessionId" | "agentKind" | "assignment" | "liveness" | "changedAt" | "isParentStub"
>;

/** The transcript one row's line comes from; `key` names it across rows and renders. */
export interface LastOutputTarget {
  readonly key: string;
  readonly nodeId: string;
  readonly sessionId: string;
  readonly vendor: TranscriptReadMessage["vendor"];
}

type PageItems = Extract<TranscriptReadOutcome, { kind: "page" }>["items"];

/** A question or a block is the operator's to answer; the status word already says which. */
function waitsOnOperator(row: Pick<AgentRow, "assignment">): boolean {
  return row.assignment === "question" || row.assignment === "blocked";
}

/**
 * The transcript to read for this row, or null when the row shows no line: a parent stub, an
 * agent with no session yet, an agent waiting on the operator, or one whose chat is unavailable
 * (a feed that is not live, a connector without transcript reads, an unreported harness).
 */
export function lastOutputTarget(row: LastOutputRow, machineFeed: MachineFeed | undefined): LastOutputTarget | null {
  if (row.isParentStub === true || row.sessionId === null || waitsOnOperator(row)) {
    return null;
  }
  const availability = chatAvailability(row, machineFeed);
  if (availability.kind !== "available") {
    return null;
  }
  return {
    key: `${row.machine}\u0000${row.sessionId}`,
    nodeId: row.machine,
    sessionId: row.sessionId,
    vendor: availability.vendor,
  };
}

/** Changes exactly when the feed reports a new state for the agent. */
export function lastOutputRefreshKey(row: LastOutputRow): string {
  return [row.assignment, row.liveness, row.changedAt ?? ""].join("\u0000");
}

const fenceLine = /^(?:`{3,}|~{3,})/u;

/** What a page says about the agent's last line. */
export type PageLine =
  | { readonly kind: "line"; readonly text: string }
  /** The newest agent message was clipped to a prefix, so its last line is not in the page. */
  | { readonly kind: "clipped" }
  /** The newest agent message has no line worth showing: blank, or only code fences. */
  | { readonly kind: "blank" }
  | { readonly kind: "absent" };

/**
 * The last non-blank line of the newest agent message in a page read backward. Such a page runs
 * newest first, so the first agent message found is the newest, and the answer comes from it alone.
 */
export function lastAgentLine(items: PageItems): PageLine {
  for (const item of items) {
    if (item.kind !== "agent" || item.abandoned) {
      continue;
    }
    if (item.clip.clipped) {
      return { kind: "clipped" };
    }
    const lines = item.text.split(/\r?\n/u);
    for (let lineIndex = lines.length - 1; lineIndex >= 0; lineIndex -= 1) {
      const line = (lines[lineIndex] ?? "").replace(/\s+/gu, " ").trim();
      if (line.length > 0 && !fenceLine.test(line)) {
        return { kind: "line", text: line };
      }
    }
    return { kind: "blank" };
  }
  return { kind: "absent" };
}

/** Whether the page is in a background tab, where rows make no reads. */
export interface PageVisibility {
  readonly hidden: () => boolean;
  /** Calls the listener whenever `hidden` may have changed; the returned function stops it. */
  readonly subscribe: (listener: () => void) => () => void;
}

const alwaysVisible: PageVisibility = { hidden: () => false, subscribe: () => () => undefined };

interface Watcher {
  readonly refreshKey: string;
  readonly working: boolean;
  readonly canRead: () => boolean;
}

/** One read of a transcript, which may span several pages. */
interface ReadProgress {
  canRead: () => boolean;
  pageNumber: number;
  cursor: string | undefined;
  tooSoonRetries: number;
  /** The feed states on screen when the read began; the read covers them once it settles. */
  readonly keys: readonly string[];
  /** Whether a request is out and unanswered, as opposed to waiting for the read floor. */
  requestPending: boolean;
  /** Cancels the pending deadline, or the wait for the read floor. */
  cancelWait: (() => void) | null;
}

interface Entry {
  readonly target: LastOutputTarget;
  readonly watchers: Map<number, Watcher>;
  /** Feed states settled reads have covered, oldest first; a watcher under any other state is due a read. */
  readonly readKeys: Set<string>;
  lastReadAtMs: number | null;
  lastRequestAtMs: number | null;
  failed: boolean;
  queued: boolean;
  read: ReadProgress | null;
  cancelTimer: (() => void) | null;
  reading: LastOutputReading | undefined;
}

/** How a read ended: stopped with nothing displaying it, or settled, where a null reading keeps the shown one. */
type ReadEnd =
  | { readonly kind: "stopped" }
  | { readonly kind: "settled"; readonly reading: LastOutputReading | null; readonly retry: boolean };

export interface LastOutputStoreOptions {
  readonly transport: Pick<ChatTranscriptTransport, "readTranscript" | "store">;
  readonly clock: ChatClock;
  readonly visibility?: PageVisibility;
  readonly maxEntries?: number;
  readonly keptReadStates?: number;
}

/**
 * Reads each visible agent's last line from its transcript. A row reads when it comes into view
 * with a feed state it has not read under, and again every LAST_OUTPUT_REFRESH_MS while it stays
 * visible and working, or if its last read failed. Unwatched rows and background tabs make no reads.
 */
export class LastOutputStore {
  readonly #transport: LastOutputStoreOptions["transport"];
  readonly #clock: ChatClock;
  readonly #visibility: PageVisibility;
  readonly #maxEntries: number;
  readonly #keptReadStates: number;
  readonly #entries = new Map<string, Entry>();
  readonly #queue: string[] = [];
  readonly #listeners = new Set<() => void>();
  #readsInFlight = 0;
  #nextWatcherId = 0;

  public constructor(options: LastOutputStoreOptions) {
    this.#transport = options.transport;
    this.#clock = options.clock;
    this.#visibility = options.visibility ?? alwaysVisible;
    this.#maxEntries = options.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.#keptReadStates = options.keptReadStates ?? DEFAULT_KEPT_READ_STATES;
    this.#visibility.subscribe(() => {
      for (const entry of this.#entries.values()) this.#evaluate(entry);
      this.#pump();
    });
  }

  public readonly subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  public reading(key: string): LastOutputReading | undefined {
    return this.#entries.get(key)?.reading;
  }

  /** Reads started but not yet completed. */
  public get readsInFlight(): number {
    return this.#readsInFlight;
  }

  /** Marks the row's transcript as on screen under this feed state; the returned function unregisters it. */
  public watch(target: LastOutputTarget, refreshKey: string, working: boolean, canRead: () => boolean = () => true): () => void {
    const entry = this.#entryFor(target);
    this.#nextWatcherId += 1;
    const watcherId = this.#nextWatcherId;
    entry.watchers.set(watcherId, { refreshKey, working, canRead });
    this.#evaluate(entry);
    this.#pump();
    return () => {
      const watcher = entry.watchers.get(watcherId);
      if (watcher === undefined || !entry.watchers.delete(watcherId)) return;
      if (entry.watchers.size === 0 && entry.read !== null) entry.read.canRead = watcher.canRead;
      this.#evaluate(entry);
      this.#prune();
    };
  }

  #entryFor(target: LastOutputTarget): Entry {
    const existing = this.#entries.get(target.key);
    if (existing !== undefined) {
      // Most recently shown last, so pruning drops the sessions shown longest ago.
      this.#entries.delete(target.key);
      this.#entries.set(target.key, existing);
      return existing;
    }
    const entry: Entry = {
      target,
      watchers: new Map(),
      readKeys: new Set(),
      lastReadAtMs: null,
      lastRequestAtMs: null,
      failed: false,
      queued: false,
      read: null,
      cancelTimer: null,
      reading: undefined,
    };
    this.#entries.set(target.key, entry);
    return entry;
  }

  #prune(): void {
    for (const [key, entry] of this.#entries) {
      if (this.#entries.size <= this.#maxEntries) {
        return;
      }
      // An entry read inside the floor keeps its request time, so a quick re-show still waits it out.
      const insideFloor = entry.lastRequestAtMs !== null && this.#clock.now() - entry.lastRequestAtMs < LAST_OUTPUT_READ_FLOOR_MS;
      if (entry.watchers.size === 0 && entry.read === null && !entry.queued && !insideFloor) {
        entry.cancelTimer?.();
        this.#entries.delete(key);
      }
    }
  }

  /** When the entry next needs a read: now (0 or less from now), a later time, or never (null). */
  #readDueInMs(entry: Entry): number | null {
    const watchers = [...entry.watchers.values()];
    if (entry.lastReadAtMs === null || watchers.some((watcher) => !entry.readKeys.has(watcher.refreshKey))) {
      return 0;
    }
    if (!entry.failed && !watchers.some((watcher) => watcher.working)) {
      return null;
    }
    return entry.lastReadAtMs + LAST_OUTPUT_REFRESH_MS - this.#clock.now();
  }

  #evaluate(entry: Entry): void {
    entry.cancelTimer?.();
    entry.cancelTimer = null;
    if (!this.#canRead(entry) || entry.queued || entry.read !== null || this.#visibility.hidden()) {
      return;
    }
    const dueInMs = this.#readDueInMs(entry);
    if (dueInMs === null) {
      return;
    }
    if (dueInMs <= 0) {
      this.#enqueue(entry);
      return;
    }
    entry.cancelTimer = this.#clock.schedule(() => {
      entry.cancelTimer = null;
      this.#evaluate(entry);
      this.#pump();
    }, dueInMs);
  }

  #enqueue(entry: Entry): void {
    entry.queued = true;
    this.#queue.push(entry.target.key);
  }

  #pump(): void {
    while (!this.#visibility.hidden() && this.#readsInFlight < LAST_OUTPUT_MAX_READS_IN_FLIGHT && this.#queue.length > 0) {
      const key = this.#queue.shift();
      const entry = key === undefined ? undefined : this.#entries.get(key);
      if (entry === undefined) {
        continue;
      }
      entry.queued = false;
      // A row scrolled away, or whose need passed while it waited in the queue, is not read.
      const dueInMs = !this.#canRead(entry) ? null : this.#readDueInMs(entry);
      if (dueInMs === null || dueInMs > 0) {
        this.#evaluate(entry);
        continue;
      }
      this.#readsInFlight += 1;
      entry.lastReadAtMs = this.#clock.now();
      const permissions = [...entry.watchers.values()].map((watcher) => watcher.canRead);
      entry.read = {
        canRead: () => permissions.some((canRead) => canRead()),
        pageNumber: 1,
        cursor: undefined,
        tooSoonRetries: 0,
        keys: [...entry.watchers.values()].map((watcher) => watcher.refreshKey),
        requestPending: false,
        cancelWait: null,
      };
      this.#requestPage(entry, entry.read);
    }
  }

  #requestPage(entry: Entry, progress: ReadProgress): void {
    if (!this.#readAllowed(entry, progress) || this.#visibility.hidden()) {
      this.#finish(entry, progress, { kind: "stopped" });
      return;
    }
    const now = this.#clock.now();
    const floorEndsAtMs = entry.lastRequestAtMs === null ? now : entry.lastRequestAtMs + LAST_OUTPUT_READ_FLOOR_MS;
    if (now < floorEndsAtMs) {
      progress.cancelWait = this.#clock.schedule(() => {
        progress.cancelWait = null;
        this.#requestPage(entry, progress);
      }, floorEndsAtMs - now);
      return;
    }
    entry.lastRequestAtMs = now;
    progress.requestPending = true;
    let settled = false;
    const onSettle = (outcome: TranscriptReadOutcome): void => {
      if (settled) {
        return;
      }
      settled = true;
      progress.requestPending = false;
      progress.cancelWait?.();
      progress.cancelWait = null;
      if (!this.#readAllowed(entry, progress)) { this.#finish(entry, progress, { kind: "stopped" }); return; }
      this.#settlePage(entry, progress, outcome);
    };
    const requestId = this.#transport.readTranscript({
      nodeId: entry.target.nodeId,
      sessionId: entry.target.sessionId,
      vendor: entry.target.vendor,
      direction: "before",
      limit: LAST_OUTPUT_PAGE_LIMIT,
      ...(progress.cursor === undefined ? {} : { cursor: progress.cursor }),
    }, onSettle);
    if (requestId === null) {
      onSettle({ kind: "not-sent", reason: "the transcript read was not begun" });
      return;
    }
    if (!settled) {
      progress.cancelWait = this.#clock.schedule(() => {
        progress.cancelWait = null;
        this.#transport.store.abandon(requestId);
        onSettle({ kind: "no-answer", reason: "the machine did not answer in time" });
      }, TRANSCRIPT_READ_DEADLINE_MS);
    }
  }

  #canRead(entry: Entry): boolean {
    return [...entry.watchers.values()].some((watcher) => watcher.canRead());
  }

  #readAllowed(entry: Entry, progress: ReadProgress): boolean {
    return entry.watchers.size === 0 ? progress.canRead() : this.#canRead(entry);
  }

  #settlePage(entry: Entry, progress: ReadProgress, outcome: TranscriptReadOutcome): void {
    if (outcome.kind === "refused" && outcome.code === "too-soon") {
      if (progress.tooSoonRetries < MAX_TOO_SOON_RETRIES) {
        progress.tooSoonRetries += 1;
        this.#requestPage(entry, progress);
        return;
      }
      // Another reader of the session keeps winning the floor; the transcript is still readable.
      this.#finish(entry, progress, { kind: "settled", reading: null, retry: true });
      return;
    }
    if (outcome.kind !== "page") {
      this.#finish(entry, progress, { kind: "settled", reading: { kind: "unavailable" }, retry: true });
      return;
    }
    const found = lastAgentLine(outcome.items);
    if (found.kind === "absent" && !outcome.reachedEnd) {
      if (progress.pageNumber < LAST_OUTPUT_MAX_PAGES) {
        progress.pageNumber += 1;
        progress.cursor = outcome.cursor;
        progress.tooSoonRetries = 0;
        this.#requestPage(entry, progress);
        return;
      }
      // The page cap does not prove the transcript lacks an agent message, so the shown reading stays.
      this.#finish(entry, progress, { kind: "settled", reading: null, retry: false });
      return;
    }
    if (found.kind === "line") {
      this.#finish(entry, progress, { kind: "settled", reading: { kind: "line", text: found.text }, retry: false });
    } else if (found.kind === "clipped") {
      this.#finish(entry, progress, { kind: "settled", reading: { kind: "unavailable" }, retry: false });
    } else {
      this.#finish(entry, progress, { kind: "settled", reading: { kind: "none" }, retry: false });
    }
  }

  /** Ends the read and frees its slot. A stopped read covers no feed state, so it runs again when shown. */
  #finish(entry: Entry, progress: ReadProgress, end: ReadEnd): void {
    progress.cancelWait?.();
    entry.read = null;
    this.#readsInFlight -= 1;
    if (end.kind === "settled") {
      this.#cover(entry, progress.keys);
      entry.failed = end.retry;
      if (end.reading !== null) {
        entry.reading = end.reading;
        for (const listener of this.#listeners) listener();
      }
    }
    this.#evaluate(entry);
    this.#pump();
    this.#prune();
  }

  /** Records the feed states a read covered, keeping those on screen and a few recent others. */
  #cover(entry: Entry, keys: readonly string[]): void {
    for (const key of keys) {
      entry.readKeys.delete(key);
      entry.readKeys.add(key);
    }
    const onScreen = new Set([...entry.watchers.values()].map((watcher) => watcher.refreshKey));
    const others = [...entry.readKeys].filter((key) => !onScreen.has(key));
    for (const key of others.slice(0, Math.max(0, others.length - this.#keptReadStates))) {
      entry.readKeys.delete(key);
    }
  }
}
