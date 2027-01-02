import { createHash } from "node:crypto";

import { findSentIds } from "@cairn/contract";
import { DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES, MAX_TRANSCRIPT_REPLY_FRAME_BYTES } from "@cairn/contract/config";
import { Deadline, type MonotonicClock } from "@cairn/herdr-client";
import { serializeFrame, type TranscriptItem } from "@cairn/contract/fleet";

import { CAIRN_CODEX_SESSION_LINE } from "../../codex-thread.ts";
import { codexSkillPrompt } from "../../slash-commands.ts";
import { boundedLine, outputSliceOf, parseTimeBound, SentIdCounts, sentIdProblems } from "../indexed-paging.ts";
import { maskedJson, type MaskedItem, type MaskedText, type OpenMask, type TextMask } from "../mask.ts";
import {
  fitTranscriptPage,
  TranscriptReadRefusal,
  type TranscriptItemOutput,
  type TranscriptItemReadRequest,
  type TranscriptReader,
  type TranscriptReaderPage,
  type TranscriptReadRequest,
} from "../registry.ts";
import { CodexAppServerError, isRecord, type CodexTranscriptServer } from "./app-server.ts";

/** How codex 0.159.0 answers thread/items/list for a thread with no rollout written yet. */
const CODEX_NOT_SUPPORTED_YET_CODE = -32601;
const CODEX_THREAD_NOT_LOADED_CODE = -32600;
/** The largest cursor this reader mints, in bytes; a vendor cursor longer than its cap is refused. */
const MAX_CODEX_TRANSCRIPT_CURSOR_BYTES = 3_072;
const ESTIMATE_CURSOR = "c".repeat(MAX_CODEX_TRANSCRIPT_CURSOR_BYTES);
/** Vendor cursors measured 144 and 145 bytes on codex 0.159.0. */
const MAX_VENDOR_CURSOR_BYTES = 1_024;
/** The most items one thread/items/list call asks for, the wire's own page ceiling. */
const VENDOR_PAGE_LIMIT = 200;
/**
 * A follow that has not found its anchor within this many of the newest items is stale, and an item
 * read finds nothing older than this.
 */
const MAX_FOLLOW_SCAN_ITEMS = 1_000;
/** A backward walk through items it does not show stops here and hands back a cursor to go on. */
const MAX_WALK_VENDOR_CALLS = 6;
/** Each read's own ceiling; the action's abort signal usually ends it first. */
const CODEX_TRANSCRIPT_READ_CAP_MS = 15_000;
const MAX_INPUT_SUMMARY_CHARACTERS = 240;
const MAX_DIAGNOSED_SESSIONS = 256;
/** Unfinished tool items a follow keeps reading again, newest kept; each id is 35 bytes. */
const MAX_PENDING_ITEMS = 8;
/** The sidecar mints request ids with randomUUID (36 characters); pricing 64 leaves room. */
const ESTIMATE_REQUEST_ID = "0".repeat(64);

const THREAD_ID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const ITEM_ID_SHAPE = /^cx-[A-Za-z0-9_-]{32}$/u;
const BASE64URL_SHAPE = /^[A-Za-z0-9_-]+$/u;
const VENDOR_KIND_SHAPE = /^[A-Za-z][A-Za-z0-9]{0,39}$/u;
const FAILED_STATUSES: ReadonlySet<string> = new Set(["failed", "declined"]);
const TERMINAL_STATUSES: ReadonlySet<string> = new Set(["completed", ...FAILED_STATUSES]);

export type CodexTranscriptReaderOptions = Readonly<{
  server: CodexTranscriptServer;
  /** Whether any pane herdr lists on this machine names the thread; a rejection means unknown. */
  threadListed: (threadId: string, bound: ListingBound) => Promise<boolean>;
  codexSkills?: ((threadId: string) => Promise<readonly string[]> | readonly string[]) | undefined;
  onDiagnostic: (message: string) => void;
  openMask: OpenMask;
  /** The executor's clip and frame limits, so repeats never push the anchor out of a reply. */
  inlineClipBytes?: number;
  replyFrameBytes?: number;
  now?: () => number;
}>;

/** The read's own cancellation and what is left of its deadline, for the pane listing it makes. */
export type ListingBound = Readonly<{ signal: AbortSignal; remainingMs: () => number }>;

/** A vendor page (null for the newest) and how many of its items come before this position. */
type VendorPosition = Readonly<{ from: string | null; skip: number }>;

/**
 * Where a backward walk resumes. A count into the newest page would move as the thread grows, so
 * a position there names the item to continue below instead.
 */
type OlderPosition = Readonly<{ from: string; skip: number }> | Readonly<{ olderThan: string }>;

/**
 * `older` resumes the backward walk; null once the walk reached the start.
 * `anchor` is the newest item a follow has shown, null while none was. `pending` holds tool items
 * shown before they finished, which each follow reads again until their final state is sent.
 */
type CodexCursor = Readonly<{
  thread: string;
  older: OlderPosition | null;
  anchor: string | null;
  pending: readonly string[];
}>;

type RawEntry = Readonly<{
  itemId: string;
  kind: string;
  item: Record<string, unknown>;
  startedAtMs: unknown;
  completedAtMs: unknown;
  /** The entry mapped and masked, once however often a read asks. */
  mapped: () => MappedEntry;
  /** Where this entry sits: the vendor cursor its page was read from and its index there. */
  position: VendorPosition;
}>;

type TranscriptReadResultShape = Parameters<Parameters<typeof fitTranscriptPage>[1]["frameBytes"]>[0];

type VendorPage = Readonly<{ entries: readonly RawEntry[]; nextCursor: string | null }>;

type ReadContext = Readonly<{ mask: TextMask; threadId: string; skills: readonly string[]; signal: AbortSignal; deadline: number; boundMs?: number }>;

type LocatedItem = Readonly<{ page: VendorPage; from: string | null; index: number }>;

type FollowWindow = Readonly<{
  /** Unfinished items older than the anchor, read again so their final state replaces them. */
  resend: readonly RawEntry[];
  /** The anchor (when it leads) and every newer item, oldest first. */
  window: readonly RawEntry[];
  anchorLeads: boolean;
  sourceExhausted: boolean;
}>;

/**
 * The Codex transcript reader (task 13.5): `thread/items/list` through the connector's one app
 * server, never `thread/read` with turns. The forward cursor is null at the newest item, so a
 * follow re-reads the newest items from its anchor and the consumer updates them by item id.
 */
export class CodexTranscriptReader implements TranscriptReader {
  readonly #options: CodexTranscriptReaderOptions;
  readonly #now: () => number;
  readonly #reportedDrops = new Map<string, string>();
  /** Per thread, its counts and the items already in them, because every poll maps the newest items again. */
  readonly #sentIdProblems = new Map<string, Readonly<{ counts: SentIdCounts; counted: Set<string> }>>();

  public constructor(options: CodexTranscriptReaderOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
  }

  public async read(request: TranscriptReadRequest): Promise<TranscriptReaderPage> {
    if (!THREAD_ID_SHAPE.test(request.sessionId)) {
      throw new Error("the codex session id is not a thread id");
    }
    const threadId = request.sessionId.toLowerCase();
    const cursor = request.cursor === undefined ? undefined : decodeCursor(request.cursor, threadId);
    const deadline = this.#now() + CODEX_TRANSCRIPT_READ_CAP_MS;
    let skills: readonly string[] = [];
    if (this.#options.codexSkills !== undefined) {
      try {
        skills = await this.#options.codexSkills(threadId);
      } catch (error: unknown) {
        this.#options.onDiagnostic(`codex skill lookup failed: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    const boundMs = parseTimeBound(request.recordedAtOrBefore);
    const context: ReadContext = {
      mask: this.#options.openMask(),
      threadId,
      skills,
      signal: request.signal,
      deadline,
      ...(boundMs === undefined ? {} : { boundMs }),
    };
    try {
      if (cursor === undefined) {
        return await this.#newest(context, request.direction, request.limit);
      }
      return request.direction === "before"
        ? await this.#before(context, cursor, request.limit, request.requireExisting === true)
        : await this.#after(context, cursor, request.limit);
    } catch (error: unknown) {
      if (isNotSupportedYet(error)) {
        return request.requireExisting ? await this.#missingOrUnavailable(context) : await this.#notSupportedYet(context);
      }
      throw refusalFor(error);
    }
  }

  /** A finished tool item's full output, found among the newest MAX_FOLLOW_SCAN_ITEMS items. */
  public async readItem(request: TranscriptItemReadRequest): Promise<TranscriptItemOutput> {
    if (!THREAD_ID_SHAPE.test(request.sessionId)) {
      throw new Error("the codex session id is not a thread id");
    }
    const threadId = request.sessionId.toLowerCase();
    const context: ReadContext = {
      mask: this.#options.openMask(),
      threadId,
      skills: [],
      signal: request.signal,
      deadline: this.#now() + CODEX_TRANSCRIPT_READ_CAP_MS,
    };
    let located;
    try {
      located = isItemId(request.itemId) ? await this.#find(context, request.itemId) : undefined;
    } catch (error: unknown) {
      if (!isNotSupportedYet(error)) {
        throw refusalFor(error);
      }
      await this.#notSupportedYet(context);
    }
    const entry = located?.page.entries[located.index];
    if (entry === undefined) {
      throw new TranscriptReadRefusal("not-found", "no item with that id is among the codex thread's newest items");
    }
    const { item } = entry.mapped();
    // An output with every part present is the chat row's own text, so the row's masked text is the whole of it.
    if (item?.kind !== "tool" || item.text === null || recordedOutput(entry.kind, entry.item, true) === undefined) {
      throw new TranscriptReadRefusal("output-unavailable", "the item is not a finished tool call with a recorded output");
    }
    return outputSliceOf(item.text, request.offset, request.maxBytes);
  }

  async #newest(context: ReadContext, direction: TranscriptReadRequest["direction"], limit: number): Promise<TranscriptReaderPage> {
    const walked = await this.#walkBack(context, { from: null, skip: 0 }, limit);
    const ascending = [...walked.entries].reverse();
    if (direction === "after") {
      const follow = { resend: [], window: ascending, anchorLeads: false, sourceExhausted: true };
      return this.#forwardPage(context.threadId, follow, walked.older, limit, { anchor: null, pending: [] });
    }
    const shown = ascending.map((entry) => entry.mapped().item).filter((item) => item !== undefined);
    return this.#backwardPage(context.threadId, walked, {
      anchor: shown.at(-1)?.itemId ?? null,
      pending: newestPending(shown.filter(isUnfinished).map((item) => item.itemId)),
    });
  }

  async #before(context: ReadContext, cursor: CodexCursor, limit: number, requireExisting: boolean): Promise<TranscriptReaderPage> {
    if (cursor.older === null) {
      if (requireExisting) await this.#listPage(context, null, "desc", 1);
      return { entries: [], cursor: encodeCursor(cursor), reachedEnd: true };
    }
    return this.#backwardPage(context.threadId, await this.#walkBack(context, cursor.older, limit), cursor);
  }

  async #after(context: ReadContext, cursor: CodexCursor, limit: number): Promise<TranscriptReaderPage> {
    const anchor = cursor.anchor;
    if (anchor === null) {
      const fromStart = await this.#listPage(context, null, "asc", VENDOR_PAGE_LIMIT);
      const follow = { resend: [], window: fromStart.entries, anchorLeads: false, sourceExhausted: fromStart.nextCursor === null };
      return this.#forwardPage(context.threadId, follow, cursor.older, limit, cursor);
    }
    const scanned = await this.#scanBackTo(context, anchor, cursor.pending);
    const ascending = [...scanned].reverse();
    const anchorAt = ascending.findIndex((entry) => entry.itemId === anchor);
    const pending = new Set(cursor.pending);
    const follow = {
      resend: ascending.slice(0, anchorAt).filter((entry) => pending.has(entry.itemId)),
      window: ascending.slice(anchorAt),
      anchorLeads: true,
      sourceExhausted: true,
    };
    // A pending item the capped scan did not reach never will, so carrying it only repeats the scan.
    const reached = new Set(scanned.map((entry) => entry.itemId));
    const reachable = { anchor, pending: cursor.pending.filter((itemId) => reached.has(itemId)) };
    return this.#forwardPage(context.threadId, follow, cursor.older, limit, reachable);
  }

  /** Newest first until the anchor and every pending item are found, or the scan cap is reached. */
  async #scanBackTo(context: ReadContext, anchor: string, pending: readonly string[]): Promise<readonly RawEntry[]> {
    const scanned: RawEntry[] = [];
    const missing = new Set(pending);
    let anchorFound = false;
    let from: string | null = null;
    for (;;) {
      const page = await this.#listPage(context, from, "desc", VENDOR_PAGE_LIMIT);
      for (const entry of page.entries) {
        scanned.push(entry);
        anchorFound ||= entry.itemId === anchor;
        missing.delete(entry.itemId);
        if (anchorFound && missing.size === 0) {
          return scanned;
        }
      }
      if (page.nextCursor === null || scanned.length >= MAX_FOLLOW_SCAN_ITEMS) {
        if (!anchorFound) {
          throw new TranscriptReadRefusal("cursor-stale", "the codex item this cursor follows from is not among the newest items");
        }
        return scanned;
      }
      from = page.nextCursor;
    }
  }

  /** Reads newest first from `start`, skipping what it already delivered, until `limit` mapped items. */
  async #walkBack(
    context: ReadContext,
    start: VendorPosition | OlderPosition,
    limit: number,
  ): Promise<Readonly<{ entries: readonly RawEntry[]; older: OlderPosition | null }>> {
    const collected: RawEntry[] = [];
    let mapped = 0;
    const resolved = await this.#resolveStart(context, start);
    let { from, skip } = resolved;
    let prefetched = resolved.page;
    const bound = context.boundMs, within = (entry: RawEntry): boolean => bound === undefined || withinCodexBound(entry, bound);
    const hitCap = (calls: number): boolean => calls >= MAX_WALK_VENDOR_CALLS && (bound === undefined || collected.length > 0);
    const pageLimit = (): number => bound === undefined ? Math.min(VENDOR_PAGE_LIMIT, skip + limit - mapped) : VENDOR_PAGE_LIMIT;
    for (let calls = 1; ; calls += 1) {
      const page = prefetched ?? await this.#listPage(context, from, "desc", pageLimit());
      prefetched = undefined;
      const fresh = page.entries.slice(skip);
      for (const [index, entry] of fresh.entries()) {
        if (!within(entry)) continue;
        collected.push(entry);
        if (entry.mapped().item !== undefined) {
          mapped += 1;
        }
        if (mapped >= limit) {
          const consumed = skip + index + 1;
          const older = consumed < page.entries.length || page.nextCursor !== null
            ? nextPosition(entry, consumed, page)
            : null;
          return { entries: collected, older };
        }
      }
      if (page.nextCursor === null) {
        return { entries: collected, older: null };
      }
      if (hitCap(calls)) {
        return { entries: collected, older: { from: page.nextCursor, skip: 0 } };
      }
      from = page.nextCursor;
      skip = 0;
    }
  }

  async #resolveStart(
    context: ReadContext,
    start: VendorPosition | OlderPosition,
  ): Promise<Readonly<{ from: string | null; skip: number; page?: VendorPage }>> {
    if (!("olderThan" in start)) {
      return start;
    }
    const located = await this.#locate(context, start.olderThan);
    return { from: located.from, skip: located.index + 1, page: located.page };
  }

  async #locate(context: ReadContext, itemId: string): Promise<LocatedItem> {
    const located = await this.#find(context, itemId);
    if (located === undefined) {
      throw new TranscriptReadRefusal("cursor-stale", "the codex item this cursor pages back from is not among the newest items");
    }
    return located;
  }

  /** The newest-first page holding an item, found by scanning from the newest within the follow cap. */
  async #find(context: ReadContext, itemId: string): Promise<LocatedItem | undefined> {
    let from: string | null = null;
    let scanned = 0;
    for (;;) {
      const page = await this.#listPage(context, from, "desc", VENDOR_PAGE_LIMIT);
      const index = page.entries.findIndex((entry) => entry.itemId === itemId);
      if (index >= 0) {
        return { page, from, index };
      }
      scanned += page.entries.length;
      if (page.nextCursor === null || scanned >= MAX_FOLLOW_SCAN_ITEMS) {
        return undefined;
      }
      from = page.nextCursor;
    }
  }

  #backwardPage(
    threadId: string,
    walked: Readonly<{ entries: readonly RawEntry[]; older: OlderPosition | null }>,
    follow: Readonly<{ anchor: string | null; pending: readonly string[] }>,
  ): TranscriptReaderPage {
    const entries = this.#mapEntries(threadId, walked.entries, (entry) => encodeCursor({
      thread: threadId,
      older: positionAfter(entry),
      anchor: follow.anchor,
      pending: follow.pending,
    }));
    return {
      entries,
      cursor: encodeCursor({ thread: threadId, older: walked.older, anchor: follow.anchor, pending: follow.pending }),
      reachedEnd: walked.older === null,
    };
  }

  // Oldest first, up to `limit` mapped items: repeats, then the anchor that ends them, then new items.
  // When room is short, repeats are dropped before the anchor and the anchor before new items.
  #forwardPage(
    threadId: string,
    follow: FollowWindow,
    older: OlderPosition | null,
    limit: number,
    previous: Readonly<{ anchor: string | null; pending: readonly string[] }>,
  ): TranscriptReaderPage {
    const anchorEntry = follow.anchorLeads ? follow.window[0] : undefined;
    const fresh = follow.anchorLeads ? follow.window.slice(1) : follow.window;
    const firstNew = fresh.find((entry) => entry.mapped().item !== undefined);
    const anchorShown = anchorEntry !== undefined && anchorEntry.mapped().item !== undefined;
    const keepAnchor = anchorShown && (firstNew === undefined || (limit >= 2 && this.#fitsOneFrame([anchorEntry, firstNew])));
    const repeatSlots = !keepAnchor ? 0 : Math.max(0, limit - (firstNew === undefined ? 1 : 2));
    const tail = firstNew === undefined ? [anchorEntry] : [anchorEntry, firstNew];
    const resent = keepAnchor ? this.#repeatsThatFit(follow.resend.slice(0, repeatSlots), tail.filter((entry) => entry !== undefined)) : [];
    const progress = keepAnchor || anchorEntry === undefined ? follow.window : fresh;
    let consumed = 0;
    let mapped = 0;
    while (consumed < progress.length && mapped < limit - resent.length) {
      if ((progress[consumed] as RawEntry).mapped().item !== undefined) {
        mapped += 1;
      }
      consumed += 1;
    }
    const delivered = [...resent, ...progress.slice(0, consumed)];
    const followAfter = (count: number): Readonly<{ anchor: string | null; pending: readonly string[] }> => {
      const sent = delivered.slice(0, count);
      const shown = sent.map((entry) => entry.mapped().item).filter((item) => item !== undefined);
      const shownProgress = shown.slice(Math.min(count, resent.length));
      const finished = new Set(shown.filter((item) => !isUnfinished(item)).map((item) => item.itemId));
      // An unshown item anchors only a follow that has never shown one, so no overlap is lost.
      return {
        anchor: shownProgress.at(-1)?.itemId ?? previous.anchor ?? sent.slice(resent.length).at(-1)?.itemId ?? null,
        pending: newestPending([
          ...previous.pending.filter((itemId) => !finished.has(itemId)),
          ...shown.filter(isUnfinished).map((item) => item.itemId),
        ]),
      };
    };
    const entries = this.#mapEntries(threadId, delivered, (_entry, index) => encodeCursor({
      thread: threadId,
      older,
      ...followAfter(index + 1),
    }));
    return {
      entries,
      cursor: encodeCursor({ thread: threadId, older, ...followAfter(delivered.length) }),
      reachedEnd: follow.sourceExhausted && consumed === progress.length,
    };
  }

  /** The leading repeats that fit one reply frame ahead of the items that must follow them. */
  #repeatsThatFit(repeats: readonly RawEntry[], after: readonly RawEntry[]): readonly RawEntry[] {
    for (let count = repeats.length; count > 0; count -= 1) {
      if (this.#fitsOneFrame([...repeats.slice(0, count), ...after])) {
        return repeats.slice(0, count);
      }
    }
    return [];
  }

  /**
   * Whether the executor would send all of these items in one reply, priced with every cursor at
   * this reader's stated maximum and a request id longer than the sidecar's.
   */
  #fitsOneFrame(raw: readonly RawEntry[]): boolean {
    const items = raw.map((entry) => entry.mapped().item).filter((item) => item !== undefined);
    const fitted = fitTranscriptPage({
      entries: items.map((item) => ({ item, resumeCursor: ESTIMATE_CURSOR })),
      cursor: ESTIMATE_CURSOR,
      reachedEnd: false,
    }, {
      inlineClipBytes: this.#options.inlineClipBytes ?? DEFAULT_TRANSCRIPT_INLINE_CLIP_BYTES,
      replyFrameBytes: this.#options.replyFrameBytes ?? MAX_TRANSCRIPT_REPLY_FRAME_BYTES,
      frameBytes: (result: TranscriptReadResultShape) => Buffer.byteLength(serializeFrame({
        type: "connector.action.reply",
        requestId: ESTIMATE_REQUEST_ID,
        action: "transcript.read",
        outcome: "ok",
        result,
        executionDurationMs: Number.MAX_SAFE_INTEGER,
      }), "utf8"),
    });
    return fitted.kind === "fits" && fitted.result.items.length === items.length;
  }

  #mapEntries(
    threadId: string,
    raw: readonly RawEntry[],
    resumeCursor: (entry: RawEntry, index: number) => string,
  ): TranscriptReaderPage["entries"] {
    const entries: Array<TranscriptReaderPage["entries"][number]> = [];
    const dropped = new Map<string, number>();
    for (const [index, entry] of raw.entries()) {
      const mapped = entry.mapped();
      this.#countSentIds(threadId, entry);
      if (mapped.item !== undefined) {
        entries.push({ item: mapped.item, resumeCursor: resumeCursor(entry, index) });
      } else if (mapped.unknownKind !== undefined) {
        dropped.set(mapped.unknownKind, (dropped.get(mapped.unknownKind) ?? 0) + 1);
      }
    }
    this.#reportDrops(threadId, dropped);
    this.#sentIdProblems.get(threadId)?.counts.report(this.#options.onDiagnostic, `codex transcript ${threadId}`);
    return entries;
  }

  #countSentIds(threadId: string, entry: RawEntry): void {
    if (entry.kind !== "userMessage") return;
    // The record names no version, so the count carries this reader's own; a dropped one is the bare session line.
    const problems = sentIdProblems(findSentIds(userText(entry.item.content)), true, "codex, version of the reader", this.#options.server.codexVersion);
    const held = this.#sentIdProblems.get(threadId) ?? { counts: new SentIdCounts(), counted: new Set<string>() };
    if (problems.length === 0 || held.counted.has(entry.itemId)) return;
    held.counted.add(entry.itemId);
    held.counts.add(problems);
    this.#sentIdProblems.set(threadId, held);
    const oldest = this.#sentIdProblems.keys().next().value;
    if (this.#sentIdProblems.size > MAX_DIAGNOSED_SESSIONS && oldest !== undefined) this.#sentIdProblems.delete(oldest);
  }

  /** One line per session whenever the set of unmapped kinds it holds changes, not on every poll. */
  #reportDrops(threadId: string, dropped: ReadonlyMap<string, number>): void {
    if (dropped.size === 0) {
      return;
    }
    const summary = [...dropped.entries()].sort().map(([kind, count]) => `${kind} ${String(count)}`).join(", ");
    if (this.#reportedDrops.get(threadId) === summary) {
      return;
    }
    this.#reportedDrops.delete(threadId);
    this.#reportedDrops.set(threadId, summary);
    if (this.#reportedDrops.size > MAX_DIAGNOSED_SESSIONS) {
      const oldest = this.#reportedDrops.keys().next().value;
      if (oldest !== undefined) {
        this.#reportedDrops.delete(oldest);
      }
    }
    this.#options.onDiagnostic(`codex transcript read dropped item kinds it does not map: ${summary}`);
  }

  async #listPage(
    context: ReadContext,
    from: string | null,
    sortDirection: "asc" | "desc",
    limit: number,
  ): Promise<VendorPage> {
    const result = await this.#options.server.call({
      method: "thread/items/list",
      params: {
        threadId: context.threadId,
        limit,
        sortDirection,
        ...(from === null ? {} : { cursor: from }),
      },
      remainingMs: () => context.deadline - this.#now(),
      signal: context.signal,
    });
    return parseVendorPage(result, from, context.mask, context.skills);
  }

  async #missingOrUnavailable(context: ReadContext): Promise<never> {
    try {
      await this.#options.server.call({ method: "thread/read", params: { threadId: context.threadId, includeTurns: false }, remainingMs: () => context.deadline - this.#now(), signal: context.signal });
    } catch (error: unknown) {
      if (error instanceof CodexAppServerError && error.reason === "rpc-error" && error.rpcCode === CODEX_THREAD_NOT_LOADED_CODE) throw new TranscriptReadRefusal("not-found", "codex holds no thread with that id");
      if (error instanceof CodexAppServerError && error.reason === "cancelled") throw error;
    }
    throw new TranscriptReadRefusal("reader-unavailable", "codex app-server cannot list items for this thread");
  }

  async #notSupportedYet(context: ReadContext): Promise<TranscriptReaderPage> {
    let listed: boolean;
    try {
      listed = await this.#options.threadListed(context.threadId, {
        signal: context.signal,
        remainingMs: () => context.deadline - this.#now(),
      });
    } catch {
      throw new TranscriptReadRefusal("reader-unavailable", "could not tell whether a pane lists this codex thread");
    }
    if (listed) {
      throw new TranscriptReadRefusal(
        "reader-version-unsupported",
        "codex app-server cannot list the items of a thread a pane lists",
      );
    }
    return {
      entries: [],
      cursor: encodeCursor({ thread: context.threadId, older: null, anchor: null, pending: [] }),
      reachedEnd: true,
    };
  }
}

/**
 * `threadListed` over herdr's agent.list: the daemon call gets the read's remaining budget as its
 * deadline, and the read stops waiting as soon as it is aborted.
 */
export function threadListedThroughDaemon(
  listAgents: (deadline: Deadline) => Promise<Readonly<Record<string, unknown>>>,
  clock: MonotonicClock,
): (threadId: string, bound: ListingBound) => Promise<boolean> {
  return async (threadId, bound) => {
    if (bound.signal.aborted) {
      throw new Error("the read was aborted before the pane listing");
    }
    let onAbort: (() => void) | undefined;
    const aborted = new Promise<never>((_resolve, reject) => {
      onAbort = () => reject(new Error("the read was aborted during the pane listing"));
      bound.signal.addEventListener("abort", onAbort, { once: true });
    });
    try {
      const listing = await Promise.race([listAgents(Deadline.after(Math.max(0, bound.remainingMs()), clock)), aborted]);
      return agentListNamesThread(listing, threadId);
    } finally {
      if (onAbort !== undefined) {
        bound.signal.removeEventListener("abort", onAbort);
      }
    }
  };
}

/** Whether herdr's agent.list result names the thread as some pane's session. */
export function agentListNamesThread(result: Readonly<Record<string, unknown>>, threadId: string): boolean {
  if (!Array.isArray(result.agents)) {
    throw new Error("agent.list agents was not an array");
  }
  const wanted = threadId.toLowerCase();
  return result.agents.some((agent: unknown) => {
    const session = isRecord(agent) ? agent.agent_session : undefined;
    const value = isRecord(session) ? session.value : undefined;
    return typeof value === "string" && value.trim().toLowerCase() === wanted;
  });
}

type MappedEntry = Readonly<{ item?: MaskedItem; unknownKind?: string }>;

/** One vendor entry as a transcript item, or nothing; an unknown kind is named so it can be counted. */
function mapCodexEntry(entry: Omit<RawEntry, "mapped">, mask: TextMask, skills: readonly string[]): MappedEntry {
  const { item } = entry;
  const base = {
    itemId: entry.itemId,
    recordedAt: isoTime(entry.startedAtMs) ?? isoTime(entry.completedAtMs),
  };
  switch (entry.kind) {
    case "userMessage": {
      const text = mask(codexSkillPrompt(userText(item.content), skills, "display"));
      if (text.trim() === CAIRN_CODEX_SESSION_LINE) {
        return {};
      }
      const { ids } = findSentIds(text);
      return {
        item: {
          ...base, revision: 0, kind: "you", text, clip: { clipped: false }, abandoned: false,
          ...(ids.length === 0 ? {} : { sentIds: ids }),
        },
      };
    }
    case "agentMessage":
      return {
        item: { ...base, revision: 0, kind: "agent", text: mask(stringOr(item.text, "")), clip: { clipped: false }, abandoned: false },
      };
    case "contextCompaction":
      return { item: { ...base, revision: 0, kind: "divider", reason: "compaction" } };
    case "reasoning":
      return {};
    default: {
      const tool = toolRow(entry.kind, item, mask);
      if (tool === undefined) {
        return { unknownKind: VENDOR_KIND_SHAPE.test(entry.kind) ? entry.kind : "unnamed" };
      }
      const finished = tool.status === undefined || TERMINAL_STATUSES.has(tool.status);
      return {
        item: {
          ...base,
          revision: finished ? 1 : 0,
          kind: "tool",
          toolName: mask(tool.name.length > 0 ? tool.name : entry.kind),
          inputSummary: boundedLine(tool.summary, MAX_INPUT_SUMMARY_CHARACTERS),
          text: finished ? mask(recordedOutput(entry.kind, item, false) ?? "") : null,
          clip: { clipped: false },
          abandoned: false,
          ...(tool.status !== undefined && FAILED_STATUSES.has(tool.status) ? { failed: true as const } : {}),
        },
      };
    }
  }
}

type ToolRow = Readonly<{ name: string; summary: MaskedText; status: string | undefined }>;

function toolRow(kind: string, item: Record<string, unknown>, mask: TextMask): ToolRow | undefined {
  const status = typeof item.status === "string" ? item.status : undefined;
  switch (kind) {
    case "commandExecution": {
      const actions = Array.isArray(item.commandActions)
        ? item.commandActions.map((action: unknown) => (isRecord(action) ? action.command : undefined))
        : [];
      const parsed = actions.every((command) => typeof command === "string") && actions.length > 0;
      return {
        name: "shell",
        summary: mask(parsed ? actions.join("; ") : stringOr(item.command, "")),
        status,
      };
    }
    case "fileChange": {
      const changes = Array.isArray(item.changes) ? item.changes.filter(isRecord) : [];
      return {
        name: "apply_patch",
        summary: mask(changes.map((change) => `${changeKind(change.kind)} ${stringOr(change.path, "")}`).join(", ")),
        status,
      };
    }
    case "mcpToolCall":
      return {
        name: `${stringOr(item.server, "")}.${stringOr(item.tool, "")}`,
        summary: argumentsText(item.arguments, mask),
        status,
      };
    case "dynamicToolCall":
      return {
        name: typeof item.namespace === "string" ? `${item.namespace}.${stringOr(item.tool, "")}` : stringOr(item.tool, ""),
        summary: argumentsText(item.arguments, mask),
        status,
      };
    case "collabAgentToolCall":
      return { name: stringOr(item.tool, ""), summary: mask(stringOr(item.prompt, "")), status };
    case "functionCallOutput":
      return { name: stringOr(item.name, ""), summary: mask(""), status: undefined };
    case "webSearch":
      return { name: "web_search", summary: mask(stringOr(item.query, "")), status: undefined };
    case "imageView":
      return { name: "view_image", summary: mask(stringOr(item.path, "")), status: undefined };
    default:
      return undefined;
  }
}

/**
 * A tool item's output, or undefined when it records none: the chat shows that as empty, a full read
 * refuses it. With `whole`, an output missing any part is also undefined; the chat row reads without it.
 */
function recordedOutput(kind: string, item: Record<string, unknown>, whole: boolean): string | undefined {
  switch (kind) {
    case "commandExecution":
      return typeof item.aggregatedOutput === "string" ? item.aggregatedOutput : undefined;
    case "fileChange":
      return recordedDiffs(item.changes, whole);
    case "mcpToolCall":
      if (isRecord(item.error)) {
        return typeof item.error.message === "string" ? item.error.message : undefined;
      }
      return recordedContent(isRecord(item.result) ? item.result.content : undefined, whole);
    case "dynamicToolCall":
      return recordedContent(item.contentItems, whole);
    case "functionCallOutput":
      return typeof item.output === "string" ? item.output : recordedContent(item.output, whole);
    default:
      return undefined;
  }
}

function userText(content: unknown): string {
  if (!Array.isArray(content)) {
    return "";
  }
  return content
    .filter(isRecord)
    .map((part) => (part.type === "text" || part.type === "input_text" ? stringOr(part.text, "") : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

function changeKind(kind: unknown): string {
  return isRecord(kind) && typeof kind.type === "string" ? kind.type : "change";
}

function contentText(items: unknown): string {
  if (!Array.isArray(items)) {
    return "";
  }
  return items
    .filter(isRecord)
    .map((part) => (typeof part.text === "string" ? part.text : ""))
    .filter((text) => text.length > 0)
    .join("\n");
}

// A full read serves an output only when every part of it is present and well typed, so a part the
// vendor dropped is never read as a complete, shorter output; the chat row keeps its own rendering.
function recordedContent(items: unknown, whole: boolean): string | undefined {
  return Array.isArray(items) && (!whole || items.every(isWellFormedPart)) ? contentText(items) : undefined;
}

/** A text part carries its text; a typed part of another kind, such as an image, shows as nothing. */
function isWellFormedPart(part: unknown): boolean {
  return isRecord(part) && (typeof part.text === "string" || (typeof part.type === "string" && part.type !== "text"));
}

function recordedDiffs(changes: unknown, whole: boolean): string | undefined {
  if (!Array.isArray(changes) || (whole && !changes.every((change) => isRecord(change) && typeof change.diff === "string"))) {
    return undefined;
  }
  return changes.filter(isRecord).map((change) => stringOr(change.diff, "")).join("\n");
}

function argumentsText(value: unknown, mask: TextMask): MaskedText {
  return value === undefined || value === null || typeof value === "string" ? mask(value ?? "") : maskedJson(value, mask);
}

function stringOr(value: unknown, fallback: string): string {
  return typeof value === "string" ? value : fallback;
}

// toISOString always gives 24 bytes for years 0000 to 9999; anything else has no time.
function isoTime(milliseconds: unknown): string | null {
  if (typeof milliseconds !== "number" || !Number.isFinite(milliseconds) || milliseconds < 0 || milliseconds > 253_402_300_799_999) {
    return null;
  }
  return new Date(milliseconds).toISOString();
}

function withinCodexBound(entry: Pick<RawEntry, "startedAtMs" | "completedAtMs">, boundMs: number): boolean {
  const valid = (value: unknown) => typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 253_402_300_799_999 ? value : undefined;
  const started = valid(entry.startedAtMs), completed = valid(entry.completedAtMs), latest = completed ?? started;
  return (entry.startedAtMs == null || started !== undefined) && (entry.completedAtMs == null || completed !== undefined)
    && latest !== undefined && (started === undefined || started <= boundMs) && latest <= boundMs;
}

/** A bounded id built from the vendor's, so an item keeps its id on every page and every poll. */
function codexItemId(vendorId: string): string {
  return `cx-${createHash("sha256").update(vendorId, "utf8").digest("base64url").slice(0, 32)}`;
}

function parseVendorPage(result: unknown, from: string | null, mask: TextMask, skills: readonly string[]): VendorPage {
  if (!isRecord(result) || !Array.isArray(result.data)) {
    throw new Error("codex thread/items/list reply had no data list");
  }
  const nextCursor = result.nextCursor;
  if (nextCursor !== null && nextCursor !== undefined && typeof nextCursor !== "string") {
    throw new Error("codex thread/items/list reply had a cursor that is not text");
  }
  if (typeof nextCursor === "string" && Buffer.byteLength(nextCursor, "utf8") > MAX_VENDOR_CURSOR_BYTES) {
    throw new Error(`codex thread/items/list returned a cursor longer than ${String(MAX_VENDOR_CURSOR_BYTES)} bytes`);
  }
  const entries = result.data.map((value: unknown, index): RawEntry => {
    const item = isRecord(value) ? value.item : undefined;
    if (!isRecord(value) || !isRecord(item) || typeof item.type !== "string" || typeof item.id !== "string" || item.id.length === 0) {
      throw new Error("codex thread/items/list reply held an entry without an item type and id");
    }
    let mapped: MappedEntry | undefined;
    const entry: RawEntry = {
      itemId: codexItemId(item.id),
      kind: item.type,
      item,
      startedAtMs: value.startedAtMs,
      completedAtMs: value.completedAtMs,
      position: { from, skip: index },
      mapped: () => mapped ??= mapCodexEntry(entry, mask, skills),
    };
    return entry;
  });
  const next = typeof nextCursor === "string" && nextCursor.length > 0 ? nextCursor : null;
  if (entries.length === 0 && next !== null) {
    throw new Error("codex thread/items/list returned no items but a cursor to continue from");
  }
  return { entries, nextCursor: next };
}

function nextPosition(lastConsumed: RawEntry, consumed: number, page: VendorPage): OlderPosition {
  return consumed >= page.entries.length && page.nextCursor !== null
    ? { from: page.nextCursor, skip: 0 }
    : positionAfter(lastConsumed);
}

function positionAfter(entry: RawEntry): OlderPosition {
  const { from, skip } = entry.position;
  return from === null ? { olderThan: entry.itemId } : { from, skip: skip + 1 };
}

function isNotSupportedYet(error: unknown): boolean {
  return error instanceof CodexAppServerError && error.reason === "rpc-error" && error.rpcCode === CODEX_NOT_SUPPORTED_YET_CODE;
}

/** The supervisor's typed failures as the chat's refusal codes; its messages carry no vendor text. */
function refusalFor(error: unknown): unknown {
  if (!(error instanceof CodexAppServerError)) {
    return error;
  }
  switch (error.reason) {
    case "unsupported-version":
      return new TranscriptReadRefusal("reader-version-unsupported", error.message);
    case "cancelled":
      return error;
    default:
      return new TranscriptReadRefusal("reader-unavailable", error.message);
  }
}

function isUnfinished(item: TranscriptItem): boolean {
  return item.kind === "tool" && item.revision === 0;
}

/** The newest few, in thread order; an older one still running past the cap stays as last shown. */
function newestPending(itemIds: readonly string[]): readonly string[] {
  return [...new Set(itemIds)].slice(-MAX_PENDING_ITEMS);
}

// The vendor cursor is base64url inside the payload so its bytes cannot grow under JSON escaping.
function encodeCursor(cursor: CodexCursor): string {
  const older = cursor.older === null
    ? null
    : "olderThan" in cursor.older
      ? { i: cursor.older.olderThan }
      : { f: Buffer.from(cursor.older.from, "utf8").toString("base64url"), k: cursor.older.skip };
  const payload = { v: 1, t: cursor.thread, o: older, a: cursor.anchor, p: cursor.pending };
  const encoded = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  if (encoded.length > MAX_CODEX_TRANSCRIPT_CURSOR_BYTES) {
    throw new Error(`a codex transcript cursor would exceed ${String(MAX_CODEX_TRANSCRIPT_CURSOR_BYTES)} bytes`);
  }
  return encoded;
}

function decodeCursor(text: string, threadId: string): CodexCursor {
  const stale = new TranscriptReadRefusal("cursor-stale", "the cursor is not a codex cursor for this thread");
  if (text.length === 0 || text.length > MAX_CODEX_TRANSCRIPT_CURSOR_BYTES || !BASE64URL_SHAPE.test(text)) {
    throw stale;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(text, "base64url").toString("utf8"));
  } catch {
    throw stale;
  }
  if (!isRecord(parsed) || parsed.v !== 1 || parsed.t !== threadId) {
    throw stale;
  }
  const { a: anchor, p: pending, o: older } = parsed;
  if (anchor !== null && !isItemId(anchor)) {
    throw stale;
  }
  if (!Array.isArray(pending) || pending.length > MAX_PENDING_ITEMS || !pending.every(isItemId)) {
    throw stale;
  }
  if (older === null) {
    return { thread: threadId, older: null, anchor, pending };
  }
  if (isRecord(older) && "i" in older) {
    if (!isItemId(older.i)) {
      throw stale;
    }
    return { thread: threadId, older: { olderThan: older.i }, anchor, pending };
  }
  if (
    !isRecord(older)
    || typeof older.f !== "string"
    || older.f.length === 0
    || !BASE64URL_SHAPE.test(older.f)
    || typeof older.k !== "number"
    || !Number.isInteger(older.k)
    || older.k < 0
    || older.k > VENDOR_PAGE_LIMIT
  ) {
    throw stale;
  }
  const from = Buffer.from(older.f, "base64url").toString("utf8");
  if (Buffer.byteLength(from, "utf8") > MAX_VENDOR_CURSOR_BYTES) {
    throw stale;
  }
  return { thread: threadId, older: { from, skip: older.k }, anchor, pending };
}

function isItemId(value: unknown): value is string {
  return typeof value === "string" && ITEM_ID_SHAPE.test(value);
}
