import type { WaitingQueue } from "./waiting.ts";
import type {
  ConnectorActionReplyFrame,
  ConnectorActionRequestFrame,
  TranscriptClip,
  TranscriptItem,
  UplinkRefusalCode,
} from "@cairn/contract/fleet";
import type { MaskedBytes, MaskedItem } from "./mask.ts";

type TranscriptReadPayload = Extract<ConnectorActionRequestFrame, { action: "transcript.read" }>["payload"];

export type TranscriptVendor = TranscriptReadPayload["vendor"];

export type TranscriptReadResult = Extract<
  ConnectorActionReplyFrame,
  { action: "transcript.read"; outcome: "ok" }
>["result"];

export type TranscriptItemReadResult = Extract<
  ConnectorActionReplyFrame,
  { action: "transcript.item.read"; outcome: "ok" }
>["result"];

export type TranscriptRefusalCode = Extract<
  UplinkRefusalCode,
  | "vendor-unsupported"
  | "cursor-stale"
  | "reader-unavailable"
  | "reader-version-unsupported"
  | "output-unavailable"
  | "not-found"
>;

export type TranscriptReadRequest = Readonly<{
  sessionId: string;
  cursor?: string;
  direction: TranscriptReadPayload["direction"];
  limit: number;
  /** Aborted when the action settles, so a reader stops work nobody will receive. */
  signal: AbortSignal;
  /**
   * The serialized size of this request's reply frame with no items and an empty cursor, measured
   * with the real request id, so a reader can size a page the executor must not truncate.
   */
  envelopeBytes?: number;
  /** Refuse a missing session or unlisted Codex thread instead of returning an empty page. */
  requireExisting?: boolean;
  /** Exclude records without a valid timestamp at or before this UTC ISO-8601 time. */
  recordedAtOrBefore?: string;
}>;

/**
 * One item and the cursor that continues the walk from just after it, so the executor can cut a
 * page short and still hand back a cursor that resumes at the first item it left out.
 */
type TranscriptReaderEntry = Readonly<{
  item: MaskedItem;
  resumeCursor: string;
}>;

/**
 * Entries in walk order: nearest the request's cursor first (oldest first reading after, newest
 * first reading before). Item text is the full text, or the reader's own clip with its full size.
 */
export type TranscriptReaderPage = Readonly<{
  entries: readonly TranscriptReaderEntry[];
  cursor: string;
  reachedEnd: boolean;
  /** The send ID of each message waiting at the agent, undefined for one that is not the operator's own. */
  waiting?: readonly (string | undefined)[];
}>;

export type TranscriptItemReadRequest = Readonly<{
  sessionId: string;
  itemId: string;
  /** A UTF-8 byte offset into the item's full output. */
  offset: number;
  /**
   * The most output bytes worth returning: the reply frame limit less the reply's envelope, measured
   * with the real request id. JSON escaping can push the serialized frame over the limit; the executor cuts further.
   */
  maxBytes: number;
  signal: AbortSignal;
}>;

/**
 * Up to maxBytes of a tool call's full output from the request's offset, and the output's whole size.
 * If a tool is still running, or its output is missing or refused, the reader returns a refusal, never empty output.
 */
export type TranscriptItemOutput = Readonly<{ bytes: MaskedBytes; totalBytes: number }>;

export interface TranscriptReader {
  /** Present only for a kind whose record says what waits. */
  readQueue?(sessionId: string): Promise<WaitingQueue | undefined>;
  /** For a kind whose record keeps a taken-back message: what was taken back, so it stops waiting. */
  tookBack?(sessionId: string, sendIds: readonly string[]): void;
  read(request: TranscriptReadRequest): Promise<TranscriptReaderPage>;
  readItem?(request: TranscriptItemReadRequest): Promise<TranscriptItemOutput>;
}

/** A reader's typed refusal; anything else a reader throws answers as internal. */
export class TranscriptReadRefusal extends Error {
  public readonly code: TranscriptRefusalCode;

  public constructor(code: TranscriptRefusalCode, message: string) {
    super(message);
    this.name = "TranscriptReadRefusal";
    this.code = code;
  }
}

/** Marks a reader's tool calls, so the page offers no full output it cannot read. */
function withoutItemReads(reader: TranscriptReader): TranscriptReader {
  const read: TranscriptReader["read"] = async (request) => {
    const page = await reader.read(request);
    return { ...page, entries: page.entries.map((entry) => entry.item.kind === "tool"
      ? { ...entry, item: { ...entry.item, noFullOutput: true as const } } : entry) };
  };
  // Every other function of the reader stays, whatever it comes to have.
  return new Proxy(reader, {
    get: (target, key) => {
      if (key === "read") return read;
      const value: unknown = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) as unknown : value;
    },
  });
}

/** The vendor readers this connector serves transcript.read with. */
export class TranscriptReaderRegistry {
  private readonly readers: ReadonlyMap<TranscriptVendor, TranscriptReader>;

  public constructor(readers: Readonly<Partial<Record<TranscriptVendor, TranscriptReader>>> = {}) {
    const registered = new Map<TranscriptVendor, TranscriptReader>();
    for (const vendor of ["claude", "codex", "gemini", "muse"] as const) {
      const reader = readers[vendor];
      if (reader !== undefined) {
        registered.set(vendor, reader.readItem === undefined ? withoutItemReads(reader) : reader);
      }
    }
    this.readers = registered;
  }

  public get hasReader(): boolean {
    return this.readers.size > 0;
  }

  public get hasItemReader(): boolean {
    return [...this.readers.values()].some((reader) => reader.readItem !== undefined);
  }

  public readerFor(vendor: TranscriptVendor): TranscriptReader {
    const reader = this.readers.get(vendor);
    if (reader === undefined) {
      throw new TranscriptReadRefusal("vendor-unsupported", `no transcript reader is registered for ${vendor}`);
    }
    return reader;
  }

  public itemReaderFor(vendor: TranscriptVendor): (request: TranscriptItemReadRequest) => Promise<TranscriptItemOutput> {
    const reader = this.readerFor(vendor);
    if (reader.readItem === undefined) {
      throw new TranscriptReadRefusal("vendor-unsupported", `the ${vendor} transcript reader serves no item reads`);
    }
    return reader.readItem.bind(reader);
  }
}

export type TranscriptChunkBudget = Readonly<{
  replyFrameBytes: number;
  /** The serialized size of the whole reply frame that would carry this result. */
  frameBytes: (result: TranscriptItemReadResult) => number;
}>;

export type FittedTranscriptChunk =
  | Readonly<{ kind: "fits"; result: TranscriptItemReadResult }>
  | Readonly<{ kind: "invalid-offset"; reason: string }>
  | Readonly<{ kind: "malformed"; reason: string }>
  | Readonly<{ kind: "too-large" }>;

// A UTF-8 character is at most 4 bytes, so a run of more than 3 continuation bytes is not text and
// a cut inside it is taken rather than backing off to the start of the run.
const MAX_CONTINUATION_BYTES = 3;

/**
 * The longest chunk of the reader's bytes, cut on a character boundary, whose reply fits the frame.
 * nextOffset counts bytes, so the next chunk starts where this one ended whatever the text decodes to.
 */
export function fitTranscriptChunk(
  output: TranscriptItemOutput,
  offset: number,
  budget: TranscriptChunkBudget,
): FittedTranscriptChunk {
  const { bytes, totalBytes } = output;
  if (!Number.isSafeInteger(totalBytes) || totalBytes < 0) {
    return { kind: "malformed", reason: "the output has no whole size" };
  }
  if (offset > totalBytes) {
    return { kind: "invalid-offset", reason: "the offset is past the end of the output" };
  }
  if (offset + bytes.length > totalBytes || (bytes.length === 0 && offset < totalBytes)) {
    return { kind: "malformed", reason: `returned ${bytes.length} bytes at ${offset} of ${totalBytes}` };
  }
  if (offset > 0 && offset < totalBytes && isContinuationByte(bytes[0])) {
    return { kind: "invalid-offset", reason: "the offset is inside a character" };
  }
  const reachesEnd = offset + bytes.length === totalBytes;
  const chunk = (length: number): TranscriptItemReadResult => {
    const nextOffset = offset + length;
    return { text: bytes.subarray(0, length).toString("utf8"), nextOffset, totalBytes, last: nextOffset === totalBytes };
  };
  const fits = (length: number): boolean => budget.frameBytes(chunk(length)) <= budget.replyFrameBytes;
  if (reachesEnd && fits(bytes.length)) {
    return { kind: "fits", result: chunk(bytes.length) };
  }
  // Serialized size grows with the cut, so the largest fitting cut is found by bisection; the end is
  // left out because it was just tried, and its shorter `last` value is the one exception to growth.
  let fitting = 0;
  let lowBytes = 1;
  let highBytes = bytes.length - 1;
  while (lowBytes <= highBytes) {
    const middle = Math.floor((lowBytes + highBytes) / 2);
    const cut = characterBoundaryAtOrBefore(bytes, middle);
    if (cut > 0 && fits(cut)) {
      fitting = cut;
      lowBytes = middle + 1;
    } else {
      highBytes = middle - 1;
    }
  }
  return fitting === 0 ? { kind: "too-large" } : { kind: "fits", result: chunk(fitting) };
}

function isContinuationByte(byte: number | undefined): boolean {
  return byte !== undefined && (byte & 0b1100_0000) === 0b1000_0000;
}

/** The cut at or before `length` that starts no character's continuation bytes. */
function characterBoundaryAtOrBefore(bytes: Buffer, length: number): number {
  let cut = length;
  while (cut > 0 && length - cut < MAX_CONTINUATION_BYTES && isContinuationByte(bytes[cut])) {
    cut -= 1;
  }
  return isContinuationByte(bytes[cut]) ? length : cut;
}

export type TranscriptPageBudget = Readonly<{
  inlineClipBytes: number;
  replyFrameBytes: number;
  /** The serialized size of the whole reply frame that would carry this result. */
  frameBytes: (result: TranscriptReadResult) => number;
}>;

export type FittedTranscriptPage =
  | Readonly<{ kind: "fits"; result: TranscriptReadResult }>
  | Readonly<{ kind: "too-large"; itemId: string | undefined }>
  | Readonly<{ kind: "malformed"; reason: string }>;

/**
 * Clips each item's text at the inline limit and keeps the longest leading run of entries whose
 * reply fits the frame. A first item that fits only with less shown is clipped further rather than
 * skipped, because a cursor that cannot move past an item would stall the walk there.
 */
export function fitTranscriptPage(page: TranscriptReaderPage, budget: TranscriptPageBudget): FittedTranscriptPage {
  const malformed = malformedCursorReason(page);
  if (malformed !== undefined) {
    return { kind: "malformed", reason: malformed };
  }
  const items = page.entries.map((entry) => clipItemText(entry.item, budget.inlineClipBytes));
  let itemBytesSoFar = 0;
  let fittingCount = 0;
  for (let count = 1; count <= items.length; count += 1) {
    itemBytesSoFar += jsonBytes(items[count - 1]) + (count > 1 ? 1 : 0);
    if (budget.frameBytes(pageResult(page, [], count)) + itemBytesSoFar > budget.replyFrameBytes) {
      break;
    }
    fittingCount = count;
  }
  if (fittingCount === 0 && items.length > 0) {
    return fitLoneItem(page, items[0] as TranscriptItem, budget);
  }
  const result = pageResult(page, items.slice(0, fittingCount), fittingCount);
  if (budget.frameBytes(result) > budget.replyFrameBytes) {
    return { kind: "too-large", itemId: undefined };
  }
  return { kind: "fits", result };
}

// The wire refuses an empty cursor, so a page missing one is refused here rather than at the sidecar.
function malformedCursorReason(page: TranscriptReaderPage): string | undefined {
  if (!isNonEmptyString(page.cursor)) {
    return "the page has no cursor";
  }
  const missing = page.entries.findIndex((entry) => !isNonEmptyString(entry.resumeCursor));
  return missing === -1 ? undefined : `entry ${missing} has no resume cursor`;
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/** The result carrying the page's first `count` entries, as `shown` after any clipping. */
function pageResult(page: TranscriptReaderPage, shown: readonly TranscriptItem[], count: number): TranscriptReadResult {
  const lastKept = page.entries[count - 1];
  return count === page.entries.length || lastKept === undefined
    ? { items: shown, cursor: page.cursor, reachedEnd: page.reachedEnd }
    : { items: shown, cursor: lastKept.resumeCursor, reachedEnd: false };
}

/**
 * Shrinks the text first; a tool item that still cannot fit then shrinks its summary and tool name,
 * so any item whose id fits the frame is shown. The id, revision and cursor are never changed.
 */
function fitLoneItem(
  page: TranscriptReaderPage,
  item: TranscriptItem,
  budget: TranscriptPageBudget,
): FittedTranscriptPage {
  const fits = (candidate: TranscriptItem): boolean =>
    budget.frameBytes(pageResult(page, [candidate], 1)) <= budget.replyFrameBytes;
  if (item.kind === "divider") {
    return fits(item) ? { kind: "fits", result: pageResult(page, [item], 1) } : { kind: "too-large", itemId: item.itemId };
  }
  const textBytes = item.text === null ? 0 : Buffer.byteLength(item.text, "utf8");
  const withText = largestFitting(textBytes, (shownBytes) => clipItemText(item, shownBytes), fits);
  if (withText !== undefined) {
    return { kind: "fits", result: pageResult(page, [withText], 1) };
  }
  if (item.kind !== "tool") {
    return { kind: "too-large", itemId: item.itemId };
  }
  const bare = clipItemText(item, 0);
  const fieldBytes = Math.max(Buffer.byteLength(item.toolName, "utf8"), Buffer.byteLength(item.inputSummary, "utf8"));
  const withFields = largestFitting(fieldBytes, (capBytes) => clipToolFields(bare, capBytes), fits);
  return withFields === undefined
    ? { kind: "too-large", itemId: item.itemId }
    : { kind: "fits", result: pageResult(page, [withFields], 1) };
}

/** The candidate built with the most bytes, from 0 to maxBytes, that fits; size grows with bytes. */
function largestFitting(
  maxBytes: number,
  build: (bytes: number) => TranscriptItem,
  fits: (candidate: TranscriptItem) => boolean,
): TranscriptItem | undefined {
  let fitting: TranscriptItem | undefined;
  let lowBytes = 0;
  let highBytes = maxBytes;
  while (lowBytes <= highBytes) {
    const bytes = Math.floor((lowBytes + highBytes) / 2);
    const candidate = build(bytes);
    if (fits(candidate)) {
      fitting = candidate;
      lowBytes = bytes + 1;
    } else {
      highBytes = bytes - 1;
    }
  }
  return fitting;
}

// The item has no field that marks a shortened summary. The wire requires a tool name, so its
// first character always stays.
function clipToolFields(item: TranscriptItem, capBytes: number): TranscriptItem {
  if (item.kind !== "tool") {
    return item;
  }
  const clippedName = utf8Prefix(Buffer.from(item.toolName, "utf8"), capBytes);
  const firstCharacter = String.fromCodePoint(item.toolName.codePointAt(0) ?? 0x3f);
  return {
    ...item,
    toolName: clippedName.length > 0 ? clippedName : firstCharacter,
    inputSummary: utf8Prefix(Buffer.from(item.inputSummary, "utf8"), capBytes),
  };
}

function clipItemText(item: TranscriptItem, maxBytes: number): TranscriptItem {
  if (item.kind === "divider" || item.text === null) {
    return item;
  }
  const textBytes = Buffer.from(item.text, "utf8");
  if (textBytes.length <= maxBytes) {
    return item;
  }
  const text = utf8Prefix(textBytes, maxBytes);
  const clip: TranscriptClip = {
    clipped: true,
    shownBytes: Buffer.byteLength(text, "utf8"),
    totalBytes: item.clip.clipped ? item.clip.totalBytes : textBytes.length,
  };
  return { ...item, text, clip };
}

/** The longest prefix within maxBytes that ends on a character boundary. */
function utf8Prefix(bytes: Buffer, maxBytes: number): string {
  let end = maxBytes;
  // Continuation bytes are 10xxxxxx; backing off past them lands on the cut character's lead byte.
  while (end > 0 && ((bytes[end] ?? 0) & 0b1100_0000) === 0b1000_0000) {
    end -= 1;
  }
  return bytes.subarray(0, end).toString("utf8");
}

function jsonBytes(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}
