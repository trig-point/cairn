/**
 * Shared indexing, chained-digest cursor verification, paging, and clipping helpers for
 * file-backed JSONL transcript readers.
 */
import { createHash } from "node:crypto";
import type { findSentIds } from "@cairn/contract";
import { isHarnessVersion, type TranscriptClip } from "@cairn/contract/fleet";
import { JsonlFileReaderError, type JsonlRawRecord } from "./jsonl-file-reader.ts";
import { maskedJson, type MaskedBytes, type MaskedItem, type MaskedText, type TextMask } from "./mask.ts";
import { TranscriptReadRefusal, type TranscriptItemOutput, type TranscriptReaderPage } from "./registry.ts";

/**
 * The largest cursor minted: a 2-char prefix, 20-digit device and inode, six 16-digit positions and
 * watermarks, and a 32-digit check, with their separators, total 179 bytes.
 */
const MAX_INDEXED_CURSOR_BYTES = 192;
// Room in a reply frame for everything but the items, used only when the caller does not measure its envelope.
const FRAME_RESERVE_BYTES = 4_096;
// The commas and brackets between items, beyond each item's own bytes.
const ITEM_JOIN_SLACK_BYTES = 64;
const ITEM_ID_HASH_CHARACTERS = 32;
const INPUT_SUMMARY_CHARACTERS = 200;
// 128 bits of the preceding record's SHA-256, carried by a cursor.
export const CHECK_HEX_CHARACTERS = 32;
export const EMPTY_CHECK = "0".repeat(CHECK_HEX_CHARACTERS);
const MAX_DROP_KINDS = 64;
const KIND_NAME_PATTERN = /^[A-Za-z0-9_-]{1,40}$/u;
const CHECK_BYTES = CHECK_HEX_CHARACTERS / 2;
const CHECKS_PER_SLAB = 4_096;

export type ClippedText = Readonly<{ text: MaskedText; totalBytes: number }>;

export type Position = Readonly<{ offset: number; sub: number }>;

/**
 * A repeat pass in progress: the changed items before the anchor not yet re-sent start at `next`, and
 * once they are all sent the watermark becomes `watermark`, the file end when the pass began.
 */
type RepeatPass = Readonly<{ next: Position; watermark: number }>;

type DecodedCursor =
  | Readonly<{ kind: "empty" }>
  | Readonly<{
    kind: "position";
    device: string;
    inode: string;
    from: Position;
    watermark: number;
    check: string;
    pass: RepeatPass | undefined;
  }>;

type PagedItem = Readonly<{
  position: Position;
  changedAt: number;
}>;

interface IndexedTranscriptView<TItem extends PagedItem> {
  readonly items: readonly TItem[];
  readonly endOffset: number;
  readonly end: Position;
  readonly complete?: boolean;
  isBoundary(offset: number): boolean;
  checkAt(offset: number): string | undefined;
  firstIndexAtOrAfter(position: Position): number;
  changedBetween(from: Position, before: number, watermark: number): number[];
}

type PagedSessionState<TItem extends PagedItem> = Readonly<{
  index: IndexedTranscriptView<TItem>;
  device: string;
  inode: string;
}>;

/** Each record's chained check, 16 bytes per record in fixed slabs rather than a string each. */
class CheckStore {
  private readonly slabs: Uint8Array[] = [];
  private count = 0;

  public push(check: string): void {
    const slabIndex = Math.floor(this.count / CHECKS_PER_SLAB);
    this.slabs[slabIndex] ??= new Uint8Array(CHECKS_PER_SLAB * CHECK_BYTES);
    this.slabs[slabIndex].set(Buffer.from(check, "hex"), (this.count % CHECKS_PER_SLAB) * CHECK_BYTES);
    this.count += 1;
  }

  public at(index: number): string {
    const slab = this.slabs[Math.floor(index / CHECKS_PER_SLAB)] as Uint8Array;
    const start = (index % CHECKS_PER_SLAB) * CHECK_BYTES;
    return Buffer.from(slab.subarray(start, start + CHECK_BYTES)).toString("hex");
  }
}

/**
 * Tracks record byte offsets and each record's 128-bit SHA-256 prefix, so rewriting a record
 * invalidates cursors and inline item re-reads while tail-only indexes mint identical cursors.
 */
export class RecordChain {
  public endOffset: number;
  public readonly baseOffset: number;
  private readonly baseCheck: string;
  private readonly recordStarts: number[] = [];
  private lastCheck: string;
  private readonly checksAfter = new CheckStore();

  public constructor(baseOffset = 0, baseCheck = EMPTY_CHECK) {
    this.baseOffset = baseOffset;
    this.endOffset = baseOffset;
    this.baseCheck = baseCheck;
    this.lastCheck = baseCheck;
  }

  public append(startOffset: number, digest: string, nextOffset: number): void {
    this.recordStarts.push(startOffset);
    this.lastCheck = digest.slice(0, CHECK_HEX_CHARACTERS);
    this.checksAfter.push(this.lastCheck);
    this.endOffset = nextOffset;
  }

  public get end(): Position {
    return { offset: this.endOffset, sub: 0 };
  }

  public isBoundary(offset: number): boolean {
    return offset === this.endOffset
      || offset === this.baseOffset
      || (offset > this.baseOffset && offset < this.endOffset && this.recordIndexAt(offset) !== -1);
  }

  public checkAt(offset: number): string | undefined {
    if (offset === this.endOffset) {
      return this.lastCheck;
    }
    if (offset === this.baseOffset) return this.baseCheck;
    const recordIndex = this.recordIndexAt(offset);
    if (recordIndex === -1) {
      return undefined;
    }
    return recordIndex === 0 ? this.baseCheck : this.checksAfter.at(recordIndex - 1);
  }

  public recordEndAt(offset: number): number | undefined {
    const recordIndex = this.recordIndexAt(offset);
    return recordIndex === -1 ? undefined : this.recordStarts[recordIndex + 1] ?? this.endOffset;
  }

  public isIndexedRecord(offset: number, raw: string): boolean {
    const end = this.recordEndAt(offset);
    return end !== undefined && createHash("sha256").update(raw).digest("hex").slice(0, CHECK_HEX_CHARACTERS) === this.checkAt(end);
  }

  private recordIndexAt(offset: number): number {
    let low = 0;
    let high = this.recordStarts.length - 1;
    while (low <= high) {
      const middle = (low + high) >>> 1;
      const start = this.recordStarts[middle] as number;
      if (start === offset) {
        return middle;
      }
      if (start < offset) {
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    return -1;
  }
}

export function firstIndexAtOrAfter(items: readonly PagedItem[], position: Position): number {
  let low = 0;
  let high = items.length;
  while (low < high) {
    const middle = (low + high) >>> 1;
    if (comparePositions((items[middle] as PagedItem).position, position) < 0) {
      low = middle + 1;
    } else {
      high = middle;
    }
  }
  return low;
}

export function changedBetween(
  items: readonly PagedItem[],
  from: Position,
  before: number,
  watermark: number,
): number[] {
  const changed: number[] = [];
  for (let itemIndex = firstIndexAtOrAfter(items, from); itemIndex < before; itemIndex += 1) {
    if ((items[itemIndex] as PagedItem).changedAt >= watermark) {
      changed.push(itemIndex);
    }
  }
  return changed;
}

export function countDrop(drops: Map<string, number>, kind: string): void {
  const counted = drops.has(kind) || drops.size < MAX_DROP_KINDS ? kind : "other";
  drops.set(counted, (drops.get(counted) ?? 0) + 1);
}

/** What is wrong with the sender IDs of one prompt record, each labelled with the agent program that wrote it. */
export function sentIdProblems(found: ReturnType<typeof findSentIds>, shown: boolean, program: string, version: unknown): string[] {
  const readable = found.ids.length > 0;
  const label = `${program} ${isHarnessVersion(version) ? version : "unknown"}`;
  return [
    ...(found.unreadable === 0 ? [] : [`${readable ? "unreadable-beside-readable" : "no-readable-id"} (${label})`]),
    ...(shown || !readable ? [] : [`dropped-with-readable-id (${label})`]),
  ];
}

/** One session's count of prompt records per sender ID problem, reported again whenever one rises. */
export class SentIdCounts {
  private readonly counts = new Map<string, number>();
  private risen = false;

  public add(problems: readonly string[]): void {
    for (const problem of problems) countDrop(this.counts, problem);
    this.risen ||= problems.length > 0;
  }

  public report(onDiagnostic: (message: string) => void, session: string): void {
    if (!this.risen) return;
    this.risen = false;
    onDiagnostic(`${session}: prompt records with a sender ID problem: ${sortedCounts(this.counts)}`);
  }
}

type CursorCodec = Readonly<{
  emptyCursor: string;
  encode: <TItem extends PagedItem>(state: PagedSessionState<TItem>, from: Position, watermark: number, pass?: RepeatPass) => string;
  decode: (cursor: string | undefined) => DecodedCursor | undefined;
  startOf: <TItem extends PagedItem>(state: PagedSessionState<TItem>, cursor: DecodedCursor) => CursorStart;
}>;

type CursorStart = Readonly<{ from: Position; watermark: number; pass: RepeatPass | undefined }>;

export function makeCursorCodec(prefix: string, vendorLabel: string): CursorCodec {
  const emptyCursor = `${prefix}.none`;
  const pattern = new RegExp(
    `^${prefix}\\.(\\d{1,20})\\.(\\d{1,20})\\.(\\d{1,16})\\.(\\d{1,16})\\.(\\d{1,16})\\.([0-9a-f]{32})(?:\\.(\\d{1,16})\\.(\\d{1,16})\\.(\\d{1,16}))?$`,
    "u",
  );
  return {
    emptyCursor,
    encode(state, from, watermark, pass) {
      const check = state.index.checkAt(from.offset) ?? EMPTY_CHECK;
      const base = `${prefix}.${state.device}.${state.inode}.${from.offset}.${from.sub}.${watermark}.${check}`;
      return pass === undefined ? base : `${base}.${pass.next.offset}.${pass.next.sub}.${pass.watermark}`;
    },
    decode(cursor) {
      if (cursor === undefined) {
        return undefined;
      }
      if (cursor === emptyCursor) {
        return { kind: "empty" };
      }
      const [, device, inode, offset, sub, watermark, check, passOffset, passSub, passWatermark] = pattern.exec(cursor) ?? [];
      const numbers = [offset, sub, watermark].map(Number);
      const passNumbers = passOffset === undefined ? [] : [passOffset, passSub, passWatermark].map(Number);
      if (device === undefined || inode === undefined || check === undefined || ![...numbers, ...passNumbers].every(Number.isSafeInteger)) {
        throw new TranscriptReadRefusal("cursor-stale", `the cursor is not one the ${vendorLabel} reader minted`);
      }
      const [fromOffset, fromSub, fromWatermark] = numbers as [number, number, number];
      const [nextOffset, nextSub, nextWatermark] = passNumbers as [number, number, number];
      return {
        kind: "position",
        device,
        inode,
        from: { offset: fromOffset, sub: fromSub },
        watermark: fromWatermark,
        check,
        pass: passNumbers.length === 0 ? undefined : { next: { offset: nextOffset, sub: nextSub }, watermark: nextWatermark },
      };
    },
    startOf(state, cursor) {
      if (cursor.kind === "empty") {
        return { from: { offset: 0, sub: 0 }, watermark: 0, pass: undefined };
      }
      const index = state.index;
      const pass = cursor.pass;
      if (
        cursor.device !== state.device
        || cursor.inode !== state.inode
        || !index.isBoundary(cursor.from.offset)
        || !index.isBoundary(cursor.watermark)
        || index.checkAt(cursor.from.offset) !== cursor.check
        || (pass !== undefined && (!index.isBoundary(pass.next.offset) || !index.isBoundary(pass.watermark)))
      ) {
        throw new TranscriptReadRefusal("cursor-stale", `the ${vendorLabel} session file changed under the cursor`);
      }
      return { from: cursor.from, watermark: cursor.watermark, pass };
    },
  };
}

/** Bytes of a reply frame left for items: the measured envelope and the widest cursor when known. */
export function itemRoom(replyFrameBytes: number, envelopeBytes: number | undefined): number {
  return envelopeBytes === undefined
    ? replyFrameBytes - FRAME_RESERVE_BYTES
    : replyFrameBytes - envelopeBytes - MAX_INDEXED_CURSOR_BYTES - ITEM_JOIN_SLACK_BYTES;
}

export function pageBefore<TItem extends PagedItem>(
  state: PagedSessionState<TItem>,
  cursor: DecodedCursor | undefined,
  limit: number,
  codec: CursorCodec,
  toItem: (item: TItem) => MaskedItem,
): TranscriptReaderPage {
  const index = state.index;
  const from = cursor === undefined ? index.end : codec.startOf(state, cursor).from;
  const watermark = index.endOffset;
  const below = index.firstIndexAtOrAfter(from);
  const entries: Array<TranscriptReaderPage["entries"][number]> = [];
  for (let itemIndex = below - 1; itemIndex >= 0 && entries.length < limit; itemIndex -= 1) {
    const item = index.items[itemIndex] as TItem;
    entries.push({ item: toItem(item), resumeCursor: codec.encode(state, item.position, watermark) });
  }
  const last = entries.length === 0 ? undefined : index.items[below - entries.length];
  return {
    entries,
    cursor: codec.encode(state, last?.position ?? from, watermark),
    reachedEnd: below - entries.length === 0 && (index.complete ?? true),
  };
}

type PageEntry = TranscriptReaderPage["entries"][number];

type AfterPage = Readonly<{ page: TranscriptReaderPage; skipped: number }>;

export function pageAfter<TItem extends PagedItem>(
  state: PagedSessionState<TItem>,
  cursor: DecodedCursor | undefined,
  limit: number,
  room: number,
  codec: CursorCodec,
  toItem: (item: TItem) => MaskedItem,
): AfterPage {
  const index = state.index;
  if (cursor === undefined) {
    return {
      page: newItemsPage(state, [], Math.max(0, index.items.length - limit), limit, index.endOffset, codec, toItem),
      skipped: 0,
    };
  }
  const start = codec.startOf(state, cursor);
  const firstNew = index.firstIndexAtOrAfter(start.from);
  const anchorIndex = firstNew - 1;
  const passWatermark = start.pass?.watermark ?? index.endOffset;
  const anchor = index.items[anchorIndex];
  const repeats = anchor === undefined ? [] : index.changedBetween(start.pass?.next ?? { offset: 0, sub: 0 }, anchorIndex, start.watermark);
  if (anchor === undefined || (repeats.length === 0 && anchor.changedAt < start.watermark)) {
    return { page: newItemsPage(state, [], firstNew, limit, passWatermark, codec, toItem), skipped: 0 };
  }
  const anchorItem = fittedTo(toItem(anchor), Math.floor(room / 2));
  const { taken, skipped, passNext } = packRepeats(state, start, repeats, limit, room - jsonBytes(anchorItem), passWatermark, codec, toItem);
  if (taken.length + skipped < repeats.length) {
    const cursorAfter = codec.encode(state, start.from, start.watermark, { next: passNext, watermark: passWatermark });
    return { page: { entries: [...taken, { item: anchorItem, resumeCursor: cursorAfter }], cursor: cursorAfter, reachedEnd: false }, skipped };
  }
  const anchorEntry = { item: anchorItem, resumeCursor: codec.encode(state, start.from, passWatermark) };
  return { page: newItemsPage(state, [...taken, anchorEntry], firstNew, limit, passWatermark, codec, toItem), skipped };
}

function packRepeats<TItem extends PagedItem>(
  state: PagedSessionState<TItem>,
  start: CursorStart,
  repeats: readonly number[],
  limit: number,
  initialBytesLeft: number,
  passWatermark: number,
  codec: CursorCodec,
  toItem: (item: TItem) => MaskedItem,
): Readonly<{ taken: PageEntry[]; skipped: number; passNext: Position }> {
  let bytesLeft = initialBytesLeft;
  const taken: PageEntry[] = [];
  let skipped = 0;
  let passNext = start.pass?.next ?? { offset: 0, sub: 0 };
  for (const repeatIndex of repeats) {
    if (taken.length >= Math.max(1, limit - 1)) {
      break;
    }
    const repeat = state.index.items[repeatIndex] as TItem;
    const next = { offset: repeat.position.offset, sub: repeat.position.sub + 1 };
    const repeatItem = taken.length === 0 ? fittedTo(toItem(repeat), bytesLeft - 1) : toItem(repeat);
    if (jsonBytes(repeatItem) + 1 > bytesLeft) {
      if (taken.length > 0) {
        break;
      }
      skipped += 1;
      passNext = next;
      continue;
    }
    bytesLeft -= jsonBytes(repeatItem) + 1;
    passNext = next;
    taken.push({ item: repeatItem, resumeCursor: codec.encode(state, start.from, start.watermark, { next, watermark: passWatermark }) });
  }
  return { taken, skipped, passNext };
}

function newItemsPage<TItem extends PagedItem>(
  state: PagedSessionState<TItem>,
  leading: readonly PageEntry[],
  first: number,
  limit: number,
  watermark: number,
  codec: CursorCodec,
  toItem: (item: TItem) => MaskedItem,
): TranscriptReaderPage {
  const index = state.index;
  const entries = [...leading];
  let itemIndex = first;
  for (; itemIndex < index.items.length && entries.length < Math.max(limit, leading.length); itemIndex += 1) {
    const item = index.items[itemIndex] as TItem;
    const next = { offset: item.position.offset, sub: item.position.sub + 1 };
    entries.push({ item: toItem(item), resumeCursor: codec.encode(state, next, watermark) });
  }
  const reachedEnd = itemIndex >= index.items.length;
  const lastEntry = entries.at(-1);
  return {
    entries,
    cursor: reachedEnd || lastEntry === undefined ? codec.encode(state, index.end, watermark) : lastEntry.resumeCursor,
    reachedEnd,
  };
}

function fittedTo(item: MaskedItem, maxBytes: number): MaskedItem {
  if (item.kind === "divider" || item.text === null || jsonBytes(item) <= maxBytes) {
    return item;
  }
  const full = Buffer.from(item.text, "utf8");
  const totalBytes = item.clip.clipped ? item.clip.totalBytes : full.length;
  let low = 0;
  let high = full.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (jsonBytes(withShownText(item, utf8PrefixOf(full, middle), totalBytes)) <= maxBytes) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return withShownText(item, utf8PrefixOf(full, low), totalBytes);
}

function withShownText(item: Exclude<MaskedItem, { kind: "divider" }>, text: MaskedText, totalBytes: number): MaskedItem {
  const shownBytes = Buffer.byteLength(text, "utf8");
  return { ...item, text, clip: shownBytes < totalBytes ? { clipped: true, shownBytes, totalBytes } : { clipped: false } };
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

function comparePositions(left: Position, right: Position): number {
  return left.offset === right.offset ? left.sub - right.sub : left.offset - right.offset;
}

export function clipOf(text: ClippedText | null): TranscriptClip {
  if (text === null) {
    return { clipped: false };
  }
  const shownBytes = Buffer.byteLength(text.text, "utf8");
  return shownBytes < text.totalBytes ? { clipped: true, shownBytes, totalBytes: text.totalBytes } : { clipped: false };
}

export function clipText(value: MaskedText, maxBytes: number): ClippedText {
  const bytes = Buffer.from(value, "utf8");
  return { text: utf8PrefixOf(bytes, maxBytes), totalBytes: bytes.length };
}

/** The longest prefix of at most maxBytes of a masked text's bytes that ends on a character boundary. */
function utf8PrefixOf(bytes: Buffer, maxBytes: number): MaskedText {
  if (bytes.length <= maxBytes) {
    return bytes.toString("utf8") as MaskedText;
  }
  let end = maxBytes;
  // Continuation bytes are 10xxxxxx; backing off past them lands on the cut character's lead byte.
  while (end > 0 && ((bytes[end] ?? 0) & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return bytes.subarray(0, end).toString("utf8") as MaskedText;
}

/** The reconnect row of one command entry: the chat reader builds it, and the host finds its sender by it. */
export const toolsReconnectedKey = (entryId: string): string => `tools-reconnected:${entryId}`;
export const toolsReconnectedItemId = (entryId: string): string => itemIdFor(toolsReconnectedKey(entryId));

export function itemIdFor(key: string): string {
  const prefix = key.slice(0, key.indexOf(":"));
  return `${prefix}-${createHash("sha256").update(key).digest("hex").slice(0, ITEM_ID_HASH_CHARACTERS)}`;
}

export function describeDrops(drops: ReadonlyMap<string, number>): string {
  return drops.size === 0 ? "dropped nothing" : `dropped by kind: ${sortedCounts(drops)}`;
}

function sortedCounts(counts: ReadonlyMap<string, number>): string {
  return [...counts].sort(([left], [right]) => left.localeCompare(right)).map(([kind, count]) => `${kind}=${count}`).join(", ");
}

export function recordedAtOf(value: unknown): string | null {
  if (typeof value !== "string" && typeof value !== "number") {
    return null;
  }
  const time = new Date(value);
  return Number.isFinite(time.getTime()) ? time.toISOString() : null;
}

export function parseTimeBound(recordedAtOrBefore: string | undefined): number | undefined {
  if (recordedAtOrBefore === undefined) return undefined;
  const boundMs = Date.parse(recordedAtOrBefore);
  if (!Number.isFinite(boundMs)) throw new TranscriptReadRefusal("reader-unavailable", "the handover time bound is invalid");
  return boundMs;
}
export const withinTimeBound = (recordedAt: string | null, boundMs: number): boolean => recordedAt !== null && Number.isFinite(Date.parse(recordedAt)) && Date.parse(recordedAt) <= boundMs;

export function kindName(prefix: string, value: unknown): string {
  return typeof value === "string" && KIND_NAME_PATTERN.test(value) ? `${prefix}${value}` : `${prefix}malformed`;
}

export function boundedLine(text: MaskedText, maxCharacters = INPUT_SUMMARY_CHARACTERS): MaskedText {
  const oneLine = text.replace(/\s+/gu, " ").trim();
  const characters = Array.from(oneLine);
  return (characters.length <= maxCharacters ? oneLine : `${characters.slice(0, maxCharacters - 1).join("")}…`) as MaskedText;
}

/** A tool row's one line of input: the first of the reader's fields that holds text, else the whole input. */
export function inputSummaryOf(input: unknown, fields: readonly string[], mask: TextMask): MaskedText {
  if (!isRecord(input)) {
    return mask("");
  }
  const field = fields.find((name) => typeof input[name] === "string");
  return boundedLine(field === undefined ? maskedJson(input, mask) : mask(input[field] as string));
}

/**
 * The line of an indexed record, read again and matched against the index. It refuses a record
 * rewritten in place; a file replaced between two chunk reads is outside the file reader's threat model.
 */
export async function rereadIndexedRecord(
  index: Readonly<{ recordEndAt: (offset: number) => number | undefined; isIndexedRecord: (offset: number, raw: string) => boolean }>,
  recordOffset: number,
  readLastBefore: (end: number) => Promise<Readonly<{ records: readonly JsonlRawRecord[] }>>,
  vendorLabel: string,
  refusalFor: (error: unknown) => unknown,
): Promise<string> {
  const changed = (): TranscriptReadRefusal =>
    new TranscriptReadRefusal("output-unavailable", `the ${vendorLabel} session file changed under the item`);
  const end = index.recordEndAt(recordOffset);
  let page;
  try {
    page = end === undefined ? undefined : await readLastBefore(end);
  } catch (error: unknown) {
    if (error instanceof JsonlFileReaderError && (error.code === "cursor-stale" || error.code === "not-found")) {
      throw changed();
    }
    throw refusalFor(error);
  }
  const record = page?.records[0];
  if (record === undefined || record.startOffset !== recordOffset || !index.isIndexedRecord(record.startOffset, record.raw)) {
    throw changed();
  }
  return record.raw;
}

export function outputSliceOf(text: MaskedText, offset: number, maxBytes: number): TranscriptItemOutput {
  const full = Buffer.from(text, "utf8");
  return { bytes: full.subarray(offset, offset + maxBytes) as MaskedBytes, totalBytes: full.length };
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function stringField(record: Record<string, unknown>, field: string): string | undefined {
  const value = record[field];
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** Per-session async mutex so concurrent reads of one session index serialize without blocking others. */
export class SessionLocks {
  private readonly locks = new Map<string, Promise<unknown>>();

  public async run<Result>(sessionId: string, task: () => Promise<Result>): Promise<Result> {
    const previous = this.locks.get(sessionId) ?? Promise.resolve();
    const current = previous.catch(() => undefined).then(task);
    this.locks.set(sessionId, current);
    try {
      return await current;
    } finally {
      if (this.locks.get(sessionId) === current) {
        this.locks.delete(sessionId);
      }
    }
  }
}

export function evictIdleSessions<TState extends { lastReadAt: number }>(
  sessions: Map<string, TState>,
  now: number,
  idleMilliseconds: number,
  onEvict?: (sessionId: string, state: TState) => void,
): void {
  for (const [sessionId, state] of sessions) {
    if (now - state.lastReadAt >= idleMilliseconds) {
      sessions.delete(sessionId);
      onEvict?.(sessionId, state);
    }
  }
}

export function touchLruSession<TState extends { lastReadAt: number }>(
  sessions: Map<string, TState>,
  sessionId: string,
  state: TState | undefined,
  now: number,
  maxSessions: number,
  keep?: (state: TState) => boolean,
  onEvict?: (sessionId: string, state: TState) => void,
): void {
  sessions.delete(sessionId);
  if (state === undefined) return;
  state.lastReadAt = now;
  sessions.set(sessionId, state);
  if (keep !== undefined) {
    for (const [oldestId, oldestState] of sessions) {
      if (sessions.size <= maxSessions) return;
      if (oldestId !== sessionId && !keep(oldestState)) {
        sessions.delete(oldestId);
        onEvict?.(oldestId, oldestState);
      }
    }
  }
  for (const [oldestId, oldestState] of sessions) {
    if (sessions.size <= maxSessions) break;
    sessions.delete(oldestId);
    onEvict?.(oldestId, oldestState);
  }
}
