/**
 * The indexing, following and paging every reader of an append-only JSONL conversation file shares.
 * A vendor supplies where the file is and what each record means.
 */
import {
  changedBetween, clipOf, countDrop, describeDrops, evictIdleSessions, firstIndexAtOrAfter, itemIdFor, itemRoom,
  makeCursorCodec, outputSliceOf, pageAfter, pageBefore, parseTimeBound, RecordChain, rereadIndexedRecord, SentIdCounts, SessionLocks, touchLruSession,
  type ClippedText, type Position,
} from "./indexed-paging.ts";
import { JsonlFileReaderError, type JsonlRawRecord, type ReadJsonlAfterResult, type ReadJsonlBackwardsResult } from "./jsonl-file-reader.ts";
import { MAX_TRANSCRIPT_REPLY_FRAME_BYTES } from "@cairn/contract/config";
import type { SentId } from "@cairn/contract";
import type { MaskedItem, MaskedText, OpenMask, TextMask } from "./mask.ts";
import {
  TranscriptReadRefusal, type TranscriptReader, type TranscriptReaderPage, type TranscriptReadRequest,
  type TranscriptItemOutput, type TranscriptItemReadRequest,
} from "./registry.ts";

const DEFAULT_SESSIONS = 8;
const DEFAULT_IDLE_MS = 10 * 60_000;
const DEFAULT_RECORD_PAGE_LIMIT = 20_000;
const BUILD_ATTEMPTS = 3;
const NO_TEXT = "" as MaskedText;

export type ParsedJsonlRecord = Readonly<{
  startOffset: number; digest: string; recordedAt: string | null; drops: readonly string[]; sentIdProblems: readonly string[];
}>;
export type IndexedToolCall = Readonly<{ toolName: MaskedText; inputSummary: MaskedText }>;
export type IndexedItem = {
  readonly itemId: string; readonly position: Position; readonly kind: "you" | "agent" | "tool" | "divider";
  readonly recordedAt: string | null; readonly toolName: MaskedText; readonly inputSummary: MaskedText;
  text: ClippedText | null;
  sentIds: readonly SentId[];
  /** Where a tool call's result record starts, once it is there. */
  resultOffset: number | undefined;
  failed?: true;
  changedAt: number;
};

export abstract class JsonlSessionIndex<TRecord extends ParsedJsonlRecord> {
  public readonly items: IndexedItem[] = [];
  public readonly drops = new Map<string, number>();
  public readonly sentIdCounts = new SentIdCounts();
  private readonly records = new RecordChain();
  private readonly itemsById = new Map<string, IndexedItem>();

  public get endOffset(): number { return this.records.endOffset; }
  public get end(): Position { return this.records.end; }
  public isBoundary(offset: number): boolean { return this.records.isBoundary(offset); }
  public checkAt(offset: number): string | undefined { return this.records.checkAt(offset); }
  public recordEndAt(offset: number): number | undefined { return this.records.recordEndAt(offset); }
  public isIndexedRecord(offset: number, raw: string): boolean { return this.records.isIndexedRecord(offset, raw); }
  public itemById(itemId: string): IndexedItem | undefined { return this.itemsById.get(itemId); }
  public firstIndexAtOrAfter(position: Position): number { return firstIndexAtOrAfter(this.items, position); }
  public changedBetween(from: Position, before: number, watermark: number): number[] { return changedBetween(this.items, from, before, watermark); }

  public apply(record: TRecord, nextOffset: number): void {
    this.records.append(record.startOffset, record.digest, nextOffset);
    for (const kind of record.drops) countDrop(this.drops, kind);
    this.sentIdCounts.add(record.sentIdProblems);
    this.applyBody(record);
  }

  protected abstract applyBody(record: TRecord): void;

  protected setResult(record: TRecord, item: IndexedItem | undefined, text: ClippedText, failed = false): void {
    if (item === undefined || item.resultOffset !== undefined) {
      countDrop(this.drops, item === undefined ? "orphan-tool-result" : "duplicate-tool-result");
      return;
    }
    item.text = text;
    if (failed) item.failed = true;
    item.resultOffset = record.startOffset;
    item.changedAt = record.startOffset;
  }

  protected addItem(
    record: TRecord, sub: number, kind: IndexedItem["kind"], key: string, text: ClippedText | null, call?: IndexedToolCall,
  ): IndexedItem | undefined {
    const itemId = itemIdFor(key);
    if (this.itemsById.has(itemId)) { countDrop(this.drops, `duplicate-${kind}`); return undefined; }
    const item: IndexedItem = {
      itemId, position: { offset: record.startOffset, sub }, kind, recordedAt: record.recordedAt,
      toolName: call?.toolName ?? NO_TEXT, inputSummary: call?.inputSummary ?? NO_TEXT, text, sentIds: [],
      resultOffset: undefined, changedAt: record.startOffset,
    };
    this.itemsById.set(itemId, item);
    this.items.push(item);
    return item;
  }
}

type FollowCursor = ReadJsonlAfterResult["cursor"];
export type JsonlSessionState<TIndex> = { index: TIndex; device: string; inode: string; followCursor: FollowCursor; lastReadAt: number; heldBytes: number };

export type JsonlTranscriptReaderOptions = Readonly<{
  inlineClipBytes: number; onDiagnostic: (message: string) => void; openMask: OpenMask;
  maxSessions?: number; idleMilliseconds?: number; replyFrameBytes?: number; recordPageLimit?: number;
  now?: () => number;
}>;

export abstract class JsonlTranscriptReader<TRecord extends ParsedJsonlRecord, TIndex extends JsonlSessionIndex<TRecord>> implements TranscriptReader {
  private readonly shared: JsonlTranscriptReaderOptions;
  private readonly label: string;
  private readonly codec: ReturnType<typeof makeCursorCodec>;
  private readonly sessions = new Map<string, JsonlSessionState<TIndex>>();
  private readonly locks = new SessionLocks();

  protected constructor(options: JsonlTranscriptReaderOptions, vendor: Readonly<{ label: string; cursorPrefix: string }>) {
    this.shared = options;
    this.label = vendor.label;
    this.codec = makeCursorCodec(vendor.cursorPrefix, vendor.label);
  }

  protected abstract createIndex(): TIndex;
  protected abstract parse(record: JsonlRawRecord, mask: TextMask, boundMs?: number): TRecord;
  protected abstract readBackwards(sessionId: string, cursor: ReadJsonlBackwardsResult["beforeCursor"] | undefined, limit: number): Promise<ReadJsonlBackwardsResult>;
  protected abstract readAfter(sessionId: string, cursor: FollowCursor): Promise<ReadJsonlAfterResult>;
  /** The whole masked text of one item's result, found through the line that was indexed for it. */
  protected abstract fullResultOf(raw: string, itemId: string, mask: TextMask, sessionId: string): Promise<MaskedText>;

  public async read(request: TranscriptReadRequest): Promise<TranscriptReaderPage> {
    const cursor = this.codec.decode(request.cursor);
    const boundMs = parseTimeBound(request.recordedAtOrBefore);
    return await this.locks.run(request.sessionId, async () => {
      evictIdleSessions(this.sessions, this.now(), this.shared.idleMilliseconds ?? DEFAULT_IDLE_MS);
      const state = boundMs === undefined
        ? await this.refresh(request.sessionId, this.shared.openMask())
        : await this.build(request.sessionId, this.shared.openMask(), boundMs);
      request.signal.throwIfAborted();
      if (state === undefined) {
        if (request.requireExisting) throw new TranscriptReadRefusal("not-found", `no ${this.label} session file was found`);
        if (cursor?.kind === "position") throw new TranscriptReadRefusal("cursor-stale", `the ${this.label} session file is gone`);
        return { entries: [], cursor: this.codec.emptyCursor, reachedEnd: true };
      }
      if (request.direction === "before") {
        const older = pageBefore(state, cursor, request.limit, this.codec, toTranscriptItem);
        return cursor?.kind === "position" ? older : { ...older, ...await this.newestPart?.(request.sessionId, state) };
      }
      const room = itemRoom(this.shared.replyFrameBytes ?? MAX_TRANSCRIPT_REPLY_FRAME_BYTES, request.envelopeBytes);
      const { page, skipped } = pageAfter(state, cursor, request.limit, room, this.codec, toTranscriptItem);
      if (skipped > 0) this.shared.onDiagnostic(`${this.name()} transcript ${request.sessionId}: skipped ${skipped} repeated item(s) too large for the reply frame beside the anchor`);
      return { ...page, ...await this.newestPart?.(request.sessionId, state) };
    });
  }

  /** What a vendor says beside the newest entries. */
  protected newestPart?(sessionId: string, state: JsonlSessionState<TIndex>): Promise<Partial<TranscriptReaderPage>>;

  public async readItem(request: TranscriptItemReadRequest): Promise<TranscriptItemOutput> {
    return await this.withSession(request.sessionId, async (state, mask) => {
      request.signal.throwIfAborted();
      const item = state?.index.itemById(request.itemId);
      if (state === undefined || item === undefined) {
        throw new TranscriptReadRefusal("not-found", `the ${this.label} session holds no item with that id`);
      }
      if (item.kind !== "tool" || item.resultOffset === undefined) {
        throw new TranscriptReadRefusal("output-unavailable", "the item is not a tool call with a recorded result");
      }
      const raw = await rereadIndexedRecord(
        state.index,
        item.resultOffset,
        (end) => this.readBackwards(request.sessionId, {
          sessionId: request.sessionId, device: state.device, inode: state.inode, offset: end, direction: "before",
        }, 1),
        this.label,
        refusalFor,
      );
      request.signal.throwIfAborted();
      return outputSliceOf(await this.fullResultOf(raw, item.itemId, mask, request.sessionId), request.offset, request.maxBytes);
    });
  }

  public droppedKinds(sessionId: string): ReadonlyMap<string, number> | undefined {
    return this.sessions.get(sessionId)?.index.drops;
  }

  /** Runs a task on the session's caught-up index, one at a time per session. */
  protected async withSession<Result>(
    sessionId: string,
    task: (state: JsonlSessionState<TIndex> | undefined, mask: TextMask) => Promise<Result>,
  ): Promise<Result> {
    return await this.locks.run(sessionId, async () => {
      evictIdleSessions(this.sessions, this.now(), this.shared.idleMilliseconds ?? DEFAULT_IDLE_MS);
      const mask = this.shared.openMask();
      return await task(await this.refresh(sessionId, mask), mask);
    });
  }

  private name(): string { return this.label.toLowerCase(); }

  private now(): number { return this.shared.now?.() ?? Date.now(); }

  private async refresh(sessionId: string, mask: TextMask): Promise<JsonlSessionState<TIndex> | undefined> {
    const held = this.sessions.get(sessionId);
    const state = held === undefined ? await this.build(sessionId, mask) : await this.follow(sessionId, held, mask);
    touchLruSession(this.sessions, sessionId, state, this.now(), this.shared.maxSessions ?? DEFAULT_SESSIONS);
    return state;
  }

  private async build(sessionId: string, mask: TextMask, boundMs?: number): Promise<JsonlSessionState<TIndex> | undefined> {
    for (let attempt = 1; ; attempt += 1) {
      try { return await this.buildOnce(sessionId, mask, boundMs); } catch (error: unknown) {
        if (error instanceof JsonlFileReaderError && error.code === "cursor-stale" && attempt < BUILD_ATTEMPTS) continue;
        throw refusalFor(error);
      }
    }
  }

  private async buildOnce(sessionId: string, mask: TextMask, boundMs?: number): Promise<JsonlSessionState<TIndex> | undefined> {
    const parsed: TRecord[] = [];
    let followCursor: FollowCursor | undefined;
    let heldBytes = 0;
    let beforeCursor: ReadJsonlBackwardsResult["beforeCursor"] | undefined;
    for (;;) {
      let page;
      try {
        page = await this.readBackwards(sessionId, beforeCursor, this.shared.recordPageLimit ?? DEFAULT_RECORD_PAGE_LIMIT);
      } catch (error: unknown) {
        if (followCursor === undefined && error instanceof JsonlFileReaderError && error.code === "not-found") return undefined;
        throw error;
      }
      if (followCursor === undefined) heldBytes = page.heldBytes;
      followCursor ??= page.followCursor;
      parsed.push(...page.records.map((record) => this.parse(record, mask, boundMs)));
      if (page.reachedStart) break;
      beforeCursor = page.beforeCursor;
    }
    const index = this.createIndex();
    applyAll(index, parsed.reverse(), followCursor.offset);
    this.shared.onDiagnostic(`${this.name()} transcript ${sessionId}: indexed ${index.items.length} items; ${describeDrops(index.drops)}`);
    index.sentIdCounts.report(this.shared.onDiagnostic, `${this.name()} transcript ${sessionId}`);
    return { index, device: followCursor.device, inode: followCursor.inode, followCursor, lastReadAt: this.now(), heldBytes };
  }

  private async follow(sessionId: string, state: JsonlSessionState<TIndex>, mask: TextMask): Promise<JsonlSessionState<TIndex> | undefined> {
    let result: ReadJsonlAfterResult;
    try {
      result = await this.readAfter(sessionId, state.followCursor);
    } catch (error: unknown) {
      if (error instanceof JsonlFileReaderError && (error.code === "cursor-stale" || error.code === "not-found")) {
        return await this.build(sessionId, mask);
      }
      throw refusalFor(error);
    }
    const kindsBefore = new Set(state.index.drops.keys());
    applyAll(state.index, result.records.map((record) => this.parse(record, mask)), result.cursor.offset);
    state.followCursor = result.cursor;
    state.heldBytes = result.heldBytes;
    const newKinds = new Map([...state.index.drops].filter(([kind]) => !kindsBefore.has(kind)));
    if (newKinds.size > 0) this.shared.onDiagnostic(`${this.name()} transcript ${sessionId}: new dropped kinds; ${describeDrops(newKinds)}`);
    state.index.sentIdCounts.report(this.shared.onDiagnostic, `${this.name()} transcript ${sessionId}`);
    return state;
  }
}

function applyAll<TRecord extends ParsedJsonlRecord>(index: JsonlSessionIndex<TRecord>, records: readonly TRecord[], endOffset: number): void {
  records.forEach((record, i) => index.apply(record, records[i + 1]?.startOffset ?? endOffset));
}

function refusalFor(error: unknown): unknown {
  if (error instanceof JsonlFileReaderError) {
    return error.code === "cursor-stale" || error.code === "reader-unavailable"
      ? new TranscriptReadRefusal(error.code, error.message)
      : new Error(error.message);
  }
  return error;
}

function toTranscriptItem(item: IndexedItem): MaskedItem {
  const base = { itemId: item.itemId, recordedAt: item.recordedAt, revision: 0 };
  if (item.kind === "divider") return { ...base, kind: "divider", reason: "compaction" };
  if (item.kind === "tool") {
    return {
      ...base, revision: item.resultOffset === undefined ? 0 : 1, kind: "tool", toolName: item.toolName,
      inputSummary: item.inputSummary, text: item.text?.text ?? null, clip: clipOf(item.text), abandoned: false,
      ...(item.failed === true ? { failed: item.failed } : {}),
    };
  }
  return {
    ...base, kind: item.kind, text: item.text?.text ?? NO_TEXT, clip: clipOf(item.text), abandoned: false,
    ...(item.sentIds.length === 0 ? {} : { sentIds: item.sentIds }),
  };
}
