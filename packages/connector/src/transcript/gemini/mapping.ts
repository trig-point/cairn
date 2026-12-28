/**
 * Thin Antigravity CLI (`agy`) transcript reader for the `gemini` contract kind: reads
 * `transcript_full.jsonl` (falling back to `transcript.jsonl`) and maps user prompts, assistant
 * text, tool calls with their results, API errors (as assistant text, as the Claude reader shows them),
 * and compaction checkpoints to chat items. Every other record kind, background task messages among
 * them, is skipped with a drop count rather than throwing or dropping the rest of the conversation.
 *
 * A call carries no id: the result of call k (from 0) of the response at step s is the GENERIC record
 * at step s + 1 + k. A RUNNING record is never written again, so it is that call's final result.
 */
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { findSentIds, type SentId } from "@cairn/contract";
import { DEFAULT_GEMINI_HOME_RELATIVE_PATH, MAX_TRANSCRIPT_REPLY_FRAME_BYTES } from "@cairn/contract/config";
import { CAIRN_CODEX_SESSION_LINE } from "../../codex-thread.ts";
import {
  boundedLine, changedBetween, clipOf, clipText, countDrop, describeDrops, evictIdleSessions,
  firstIndexAtOrAfter, inputSummaryOf, isRecord, itemIdFor, itemRoom, kindName, makeCursorCodec,
  outputSliceOf, pageAfter, pageBefore, RecordChain, recordedAtOf, rereadIndexedRecord, SentIdCounts, sentIdProblems, SessionLocks,
  stringField, touchLruSession,
  type ClippedText, type Position,
} from "../indexed-paging.ts";
import type { MaskedItem, MaskedText, OpenMask, TextMask } from "../mask.ts";
import {
  TranscriptReadRefusal, type TranscriptItemOutput, type TranscriptItemReadRequest,
  type TranscriptReader, type TranscriptReaderPage, type TranscriptReadRequest,
} from "../registry.ts";
import type { WaitingQueue } from "../waiting.ts";
import { geminiWaiting } from "./waiting.ts";
import {
  GEMINI_VENDOR_LABEL, GeminiFileReaderError, readGeminiSessionAfter, readGeminiSessionBackwards,
  type GeminiFileSystem, type GeminiRawRecord, type ReadGeminiSessionAfterResult,
} from "./file-reader.ts";

const DEFAULT_SESSIONS = 8;
const DEFAULT_IDLE_MS = 10 * 60_000;
const DEFAULT_RECORD_PAGE_LIMIT = 20_000;
const BUILD_ATTEMPTS = 3;
const CURSOR_CODEC = makeCursorCodec("g1", GEMINI_VENDOR_LABEL);
const INPUT_SUMMARY_FIELDS = ["CommandLine", "Path", "query", "Prompt", "ToolName", "Action"] as const;
// The lines agy puts before a result's own text.
const RESULT_HEADER_PATTERN = /^Created At: [^\n]*(?:\n|$)(?:Completed At: [^\n]*(?:\n|$))?/u;

const NO_TEXT = "" as MaskedText;

type ToolCall = Readonly<{ callNumber: number; toolName: MaskedText; inputSummary: MaskedText }>;
type ParsedBody =
  | Readonly<{ kind: "you"; text: ClippedText; sentIds: readonly SentId[] }>
  | Readonly<{ kind: "response"; text: ClippedText | undefined; calls: readonly ToolCall[] }>
  | Readonly<{ kind: "result"; text: ClippedText }>
  | Readonly<{ kind: "compaction" }>
  | Readonly<{ kind: "none" }>;
type ParsedRecord = Readonly<{
  startOffset: number; digest: string; stepKey: string; stepIndex: number | undefined;
  recordedAt: string | null; body: ParsedBody; drops: readonly string[]; sentIdProblems: readonly string[];
}>;
type IndexedItem = {
  readonly itemId: string; readonly position: Position; readonly kind: "you" | "agent" | "tool" | "divider";
  readonly recordedAt: string | null; readonly toolName: MaskedText; readonly inputSummary: MaskedText;
  text: ClippedText | null;
  sentIds: readonly SentId[];
  /** Where a tool call's result record starts, once it is there. */
  resultOffset: number | undefined;
  changedAt: number;
};
type FollowCursor = ReadGeminiSessionAfterResult["cursor"];
type SessionState = { index: GeminiSessionIndex; device: string; inode: string; followCursor: FollowCursor; lastReadAt: number; heldBytes: number };

class GeminiSessionIndex {
  public readonly items: IndexedItem[] = [];
  public readonly drops = new Map<string, number>();
  public readonly sentIdCounts = new SentIdCounts();
  private readonly records = new RecordChain();
  private readonly itemsById = new Map<string, IndexedItem>();
  private readonly toolByResultStep = new Map<number, IndexedItem>();

  public get endOffset(): number { return this.records.endOffset; }
  public get end(): Position { return this.records.end; }
  public isBoundary(offset: number): boolean { return this.records.isBoundary(offset); }
  public checkAt(offset: number): string | undefined { return this.records.checkAt(offset); }
  public recordEndAt(offset: number): number | undefined { return this.records.recordEndAt(offset); }
  public isIndexedRecord(offset: number, raw: string): boolean { return this.records.isIndexedRecord(offset, raw); }
  public itemById(itemId: string): IndexedItem | undefined { return this.itemsById.get(itemId); }
  public firstIndexAtOrAfter(position: Position): number { return firstIndexAtOrAfter(this.items, position); }
  public changedBetween(from: Position, before: number, watermark: number): number[] { return changedBetween(this.items, from, before, watermark); }

  public apply(record: ParsedRecord, nextOffset: number): void {
    this.records.append(record.startOffset, record.digest, nextOffset);
    for (const kind of record.drops) countDrop(this.drops, kind);
    this.sentIdCounts.add(record.sentIdProblems);
    const { body, stepKey, stepIndex } = record;
    switch (body.kind) {
      case "you": {
        const item = this.addItem(record, 0, "you", `you:${stepKey}`, body.text);
        if (item !== undefined) item.sentIds = body.sentIds;
        break;
      }
      case "compaction":
        this.addItem(record, 0, "divider", `compaction:${stepKey}`, null);
        break;
      case "response": {
        if (body.text !== undefined) this.addItem(record, 0, "agent", `agent:${stepKey}`, body.text);
        for (const call of body.calls) {
          const item = this.addItem(record, call.callNumber + 1, "tool", `tool:${stepKey}:${call.callNumber}`, null, call);
          if (item !== undefined && stepIndex !== undefined) this.toolByResultStep.set(stepIndex + 1 + call.callNumber, item);
        }
        break;
      }
      case "result":
        this.applyResult(record, body.text);
        break;
      case "none":
        break;
    }
  }

  private applyResult(record: ParsedRecord, text: ClippedText): void {
    const item = record.stepIndex === undefined ? undefined : this.toolByResultStep.get(record.stepIndex);
    if (item === undefined || item.resultOffset !== undefined) {
      countDrop(this.drops, item === undefined ? "orphan-tool-result" : "duplicate-tool-result");
      return;
    }
    item.text = text;
    item.resultOffset = record.startOffset;
    item.changedAt = record.startOffset;
  }

  private addItem(
    record: ParsedRecord, sub: number, kind: IndexedItem["kind"], key: string, text: ClippedText | null, call?: ToolCall,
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

type GeminiTranscriptReaderOptions = Readonly<{
  geminiHome: string; inlineClipBytes: number; onDiagnostic: (message: string) => void; openMask: OpenMask;
  maxSessions?: number; idleMilliseconds?: number; replyFrameBytes?: number; recordPageLimit?: number;
  now?: () => number; fileSystem?: GeminiFileSystem;
  /** When this reader began to remember take-backs; now where not given. */
  keptSince?: number;
  /** When the conversation's agy started; absent or unknown, nothing is said to wait. */
  processStartedAt?: (sessionId: string) => number | undefined | Promise<number | undefined>;
}>;

export class GeminiTranscriptReader implements TranscriptReader {
  private readonly options: GeminiTranscriptReaderOptions;
  private readonly sessions = new Map<string, SessionState>();
  private readonly locks = new SessionLocks();
  private readonly takenBack = new Map<string, ReadonlySet<string>>();
  private history: Readonly<{ size: number; mtimeMs: number; text: string }> | undefined;

  /** What was taken back is kept in memory only, so from here on. */
  private readonly keptSince: number;

  public constructor(options: GeminiTranscriptReaderOptions) {
    this.options = options;
    this.keptSince = options.keptSince ?? Date.now();
  }

  public async read(request: TranscriptReadRequest): Promise<TranscriptReaderPage> {
    const cursor = CURSOR_CODEC.decode(request.cursor);
    return await this.locks.run(request.sessionId, async () => {
      evictIdleSessions(this.sessions, this.now(), this.options.idleMilliseconds ?? DEFAULT_IDLE_MS);
      const state = await this.refresh(request.sessionId, this.options.openMask());
      request.signal.throwIfAborted();
      if (state === undefined) {
        if (cursor?.kind === "position") throw new TranscriptReadRefusal("cursor-stale", "the Gemini session file is gone");
        return { entries: [], cursor: CURSOR_CODEC.emptyCursor, reachedEnd: true };
      }
      if (request.direction === "before") {
        const older = pageBefore(state, cursor, request.limit, CURSOR_CODEC, toTranscriptItem);
        return cursor?.kind === "position" ? older : { ...older, ...await this.waitingPart(request.sessionId, state) };
      }
      const room = itemRoom(this.options.replyFrameBytes ?? MAX_TRANSCRIPT_REPLY_FRAME_BYTES, request.envelopeBytes);
      const { page, skipped } = pageAfter(state, cursor, request.limit, room, CURSOR_CODEC, toTranscriptItem);
      if (skipped > 0) this.options.onDiagnostic(`gemini transcript ${request.sessionId}: skipped ${skipped} repeated item(s) too large for the reply frame beside the anchor`);
      return { ...page, ...await this.waitingPart(request.sessionId, state) };
    });
  }

  private async waitingPart(sessionId: string, state: SessionState): Promise<Readonly<{ waiting?: readonly (string | undefined)[] }>> {
    const queue = await this.queueOf(sessionId, state);
    return queue === undefined ? {} : { waiting: queue.waiting.map(({ sendId }) => sendId) };
  }

  /** Undefined when the running process's start or the history cannot be told. */
  private async queueOf(sessionId: string, state: SessionState): Promise<WaitingQueue | undefined> {
    const since = await this.options.processStartedAt?.(sessionId);
    if (since === undefined || state.heldBytes > 0) return undefined;
    let history: string;
    try {
      history = await this.readHistory();
    } catch (error: unknown) {
      this.options.onDiagnostic(`gemini transcript ${sessionId}: history.jsonl could not be read (${error instanceof Error ? error.message : String(error)})`);
      return undefined;
    }
    const prompts = state.index.items.flatMap((item) => item.kind === "you" ? [item] : []);
    const delivered = {
      sendIds: new Set(prompts.flatMap((item) => (item.sentIds ?? []).map(({ id }) => id))),
      // A prompt with no time may be any line of its text.
      prompts: prompts.flatMap((item) => item.text === null ? [] : [{ text: item.text.text.trim(), at: item.recordedAt === null ? Infinity : Date.parse(item.recordedAt) }]),
    };
    const waiting = geminiWaiting(history, sessionId, since, delivered, this.takenBack.get(sessionId) ?? new Set(), this.keptSince);
    return waiting === undefined ? undefined : { waiting, popped: [], taken: [...delivered.sendIds] };
  }

  /** The file grows for ever and every poll of an open chat asks, so it is read again only once it changed. */
  private async readHistory(): Promise<string> {
    const path = join(this.options.geminiHome, "history.jsonl");
    const { size, mtimeMs } = await stat(path);
    if (this.history?.size === size && this.history.mtimeMs === mtimeMs) return this.history.text;
    const text = await readFile(path, "utf8");
    this.history = { size, mtimeMs, text };
    return text;
  }

  public async readQueue(sessionId: string): Promise<WaitingQueue | undefined> {
    try {
      return await this.locks.run(sessionId, async () => {
        const state = await this.refresh(sessionId, this.options.openMask());
        return state === undefined ? undefined : await this.queueOf(sessionId, state);
      });
    } catch (error: unknown) {
      this.options.onDiagnostic(`gemini transcript ${sessionId}: its queue could not be read (${error instanceof Error ? error.message : String(error)})`);
      return undefined;
    }
  }

  public tookBack(sessionId: string, sendIds: readonly string[]): void {
    this.takenBack.set(sessionId, new Set([...this.takenBack.get(sessionId) ?? [], ...sendIds]));
  }

  public async readItem(request: TranscriptItemReadRequest): Promise<TranscriptItemOutput> {
    return await this.locks.run(request.sessionId, async () => {
      evictIdleSessions(this.sessions, this.now(), this.options.idleMilliseconds ?? DEFAULT_IDLE_MS);
      const mask = this.options.openMask();
      const state = await this.refresh(request.sessionId, mask);
      request.signal.throwIfAborted();
      const item = state?.index.itemById(request.itemId);
      if (state === undefined || item === undefined) {
        throw new TranscriptReadRefusal("not-found", "the Gemini session holds no item with that id");
      }
      if (item.kind !== "tool" || item.resultOffset === undefined) {
        throw new TranscriptReadRefusal("output-unavailable", "the item is not a tool call with a recorded result");
      }
      const raw = await rereadIndexedRecord(
        state.index,
        item.resultOffset,
        (end) => readGeminiSessionBackwards({
          geminiHome: this.options.geminiHome, sessionId: request.sessionId, limit: 1,
          cursor: { sessionId: request.sessionId, device: state.device, inode: state.inode, offset: end, direction: "before" },
          ...(this.options.fileSystem === undefined ? {} : { fileSystem: this.options.fileSystem }),
        }),
        GEMINI_VENDOR_LABEL,
        refusalFor,
      );
      request.signal.throwIfAborted();
      // The reread matched the index's check, so the line is the object that was indexed.
      return outputSliceOf(mask(resultTextOf(JSON.parse(raw) as Record<string, unknown>)), request.offset, request.maxBytes);
    });
  }

  public droppedKinds(sessionId: string): ReadonlyMap<string, number> | undefined {
    return this.sessions.get(sessionId)?.index.drops;
  }

  private now(): number { return this.options.now?.() ?? Date.now(); }

  private async refresh(sessionId: string, mask: TextMask): Promise<SessionState | undefined> {
    const held = this.sessions.get(sessionId);
    const state = held === undefined ? await this.build(sessionId, mask) : await this.follow(sessionId, held, mask);
    touchLruSession(this.sessions, sessionId, state, this.now(), this.options.maxSessions ?? DEFAULT_SESSIONS);
    return state;
  }

  private async build(sessionId: string, mask: TextMask): Promise<SessionState | undefined> {
    for (let attempt = 1; ; attempt += 1) {
      try { return await this.buildOnce(sessionId, mask); } catch (error: unknown) {
        if (error instanceof GeminiFileReaderError && error.code === "cursor-stale" && attempt < BUILD_ATTEMPTS) continue;
        throw refusalFor(error);
      }
    }
  }

  private async buildOnce(sessionId: string, mask: TextMask): Promise<SessionState | undefined> {
    const parsed: ParsedRecord[] = [];
    let followCursor: FollowCursor | undefined;
    let heldBytes = 0;
    let beforeCursor: Awaited<ReturnType<typeof readGeminiSessionBackwards>>["beforeCursor"] | undefined;
    for (;;) {
      let page;
      try {
        page = await readGeminiSessionBackwards({
          geminiHome: this.options.geminiHome, sessionId,
          ...(beforeCursor === undefined ? {} : { cursor: beforeCursor }),
          limit: this.options.recordPageLimit ?? DEFAULT_RECORD_PAGE_LIMIT,
          ...(this.options.fileSystem === undefined ? {} : { fileSystem: this.options.fileSystem }),
        });
      } catch (error: unknown) {
        if (followCursor === undefined && error instanceof GeminiFileReaderError && error.code === "not-found") return undefined;
        throw error;
      }
      if (followCursor === undefined) heldBytes = page.heldBytes;
      followCursor ??= page.followCursor;
      parsed.push(...page.records.map((record) => parseGeminiRecord(record, this.options.inlineClipBytes, mask)));
      if (page.reachedStart) break;
      beforeCursor = page.beforeCursor;
    }
    const index = new GeminiSessionIndex();
    applyAll(index, parsed.reverse(), followCursor.offset);
    this.options.onDiagnostic(`gemini transcript ${sessionId}: indexed ${index.items.length} items; ${describeDrops(index.drops)}`);
    index.sentIdCounts.report(this.options.onDiagnostic, `gemini transcript ${sessionId}`);
    return { index, device: followCursor.device, inode: followCursor.inode, followCursor, lastReadAt: this.now(), heldBytes };
  }

  private async follow(sessionId: string, state: SessionState, mask: TextMask): Promise<SessionState | undefined> {
    let result: ReadGeminiSessionAfterResult;
    try {
      result = await readGeminiSessionAfter({
        geminiHome: this.options.geminiHome, sessionId, cursor: state.followCursor,
        ...(this.options.fileSystem === undefined ? {} : { fileSystem: this.options.fileSystem }),
      });
    } catch (error: unknown) {
      if (error instanceof GeminiFileReaderError && (error.code === "cursor-stale" || error.code === "not-found")) {
        return await this.build(sessionId, mask);
      }
      throw refusalFor(error);
    }
    const kindsBefore = new Set(state.index.drops.keys());
    applyAll(state.index, result.records.map((record) => parseGeminiRecord(record, this.options.inlineClipBytes, mask)), result.cursor.offset);
    state.followCursor = result.cursor;
    state.heldBytes = result.heldBytes;
    const newKinds = new Map([...state.index.drops].filter(([kind]) => !kindsBefore.has(kind)));
    if (newKinds.size > 0) this.options.onDiagnostic(`gemini transcript ${sessionId}: new dropped kinds; ${describeDrops(newKinds)}`);
    state.index.sentIdCounts.report(this.options.onDiagnostic, `gemini transcript ${sessionId}`);
    return state;
  }
}

export function geminiTranscriptReaderFromConfig(
  transcript: Readonly<{ geminiHome?: string | undefined; inlineClipBytes: number; replyFrameBytes?: number }>,
  homeDirectory: string,
  onDiagnostic: (message: string) => void,
  openMask: OpenMask,
  processStartedAt?: (sessionId: string) => number | undefined | Promise<number | undefined>,
): GeminiTranscriptReader {
  return new GeminiTranscriptReader({
    geminiHome: transcript.geminiHome ?? join(homeDirectory, DEFAULT_GEMINI_HOME_RELATIVE_PATH),
    inlineClipBytes: transcript.inlineClipBytes,
    ...(transcript.replyFrameBytes === undefined ? {} : { replyFrameBytes: transcript.replyFrameBytes }),
    onDiagnostic,
    openMask,
    ...(processStartedAt === undefined ? {} : { processStartedAt }),
  });
}

function applyAll(index: GeminiSessionIndex, records: readonly ParsedRecord[], endOffset: number): void {
  records.forEach((record, i) => index.apply(record, records[i + 1]?.startOffset ?? endOffset));
}

function refusalFor(error: unknown): unknown {
  if (error instanceof GeminiFileReaderError) {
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
    };
  }
  return {
    ...base, kind: item.kind, text: item.text?.text ?? NO_TEXT, clip: clipOf(item.text), abandoned: false,
    ...(item.sentIds.length === 0 ? {} : { sentIds: item.sentIds }),
  };
}

function parseGeminiRecord(rawRecord: GeminiRawRecord, clipBytes: number, mask: TextMask): ParsedRecord {
  const digest = createHash("sha256").update(rawRecord.raw).digest("hex");
  const fallbackKey = `@${String(rawRecord.startOffset)}`;
  let value: unknown;
  try { value = JSON.parse(rawRecord.raw); } catch {
    return { startOffset: rawRecord.startOffset, digest, stepKey: fallbackKey, stepIndex: undefined, recordedAt: null, body: { kind: "none" }, drops: ["malformed-json"], sentIdProblems: [] };
  }
  if (!isRecord(value)) {
    return { startOffset: rawRecord.startOffset, digest, stepKey: fallbackKey, stepIndex: undefined, recordedAt: null, body: { kind: "none" }, drops: ["non-object"], sentIdProblems: [] };
  }
  const stepIndex = typeof value.step_index === "number" && Number.isSafeInteger(value.step_index) && value.step_index >= 0 ? value.step_index : undefined;
  const drops: string[] = [];
  const problems: string[] = [];
  const body = bodyOf(value, clipBytes, drops, problems, mask);
  return { startOffset: rawRecord.startOffset, digest, stepKey: stepIndex === undefined ? fallbackKey : String(stepIndex), stepIndex, recordedAt: recordedAtOf(value.created_at), body, drops, sentIdProblems: problems };
}

function bodyOf(record: Record<string, unknown>, clipBytes: number, drops: string[], problems: string[], mask: TextMask): ParsedBody {
  if (record.type === "USER_INPUT") return userInputBody(record, clipBytes, drops, problems, mask);
  if (record.type === "PLANNER_RESPONSE") return plannerBody(record, clipBytes, drops, mask);
  if (record.type === "GENERIC") return { kind: "result", text: clipText(mask(resultTextOf(record)), clipBytes) };
  if (record.type === "CHECKPOINT") return { kind: "compaction" };
  if (record.type === "ERROR_MESSAGE" && stringField(record, "error")?.trim()) {
    return { kind: "response", text: clipText(mask(record.error as string), clipBytes), calls: [] };
  }
  drops.push(kindName("record:", record.type));
  return { kind: "none" };
}

function userInputBody(record: Record<string, unknown>, clipBytes: number, drops: string[], problems: string[], mask: TextMask): ParsedBody {
  const text = mask(unwrapUserRequest(typeof record.content === "string" ? record.content : ""));
  const drop = userInputDropOf(stringField(record, "source"), text);
  const found = findSentIds(text);
  // agy records no version of its own.
  problems.push(...sentIdProblems(found, drop === undefined, "gemini", undefined));
  if (drop !== undefined) { drops.push(drop); return { kind: "none" }; }
  return { kind: "you", text: clipText(text, clipBytes), sentIds: found.ids };
}

function userInputDropOf(source: string | undefined, text: string): string | undefined {
  if (source !== undefined && source !== "USER_EXPLICIT") return kindName("user-source:", source);
  if (text.trim().length === 0) return "empty-prompt";
  return text.trim() === CAIRN_CODEX_SESSION_LINE ? "cairn-session-line" : undefined;
}

function plannerBody(record: Record<string, unknown>, clipBytes: number, drops: string[], mask: TextMask): ParsedBody {
  const calls = toolCallsOf(record.tool_calls, drops, mask);
  const text = typeof record.content === "string" && record.content.trim().length > 0 ? clipText(mask(record.content), clipBytes) : undefined;
  if (text !== undefined || calls.length > 0) return { kind: "response", text, calls };
  drops.push(typeof record.thinking === "string" && record.thinking.length > 0 ? "planner-thinking-only" : "planner-empty");
  return { kind: "none" };
}

// A call that cannot be read keeps its number, so the calls after it still find their own results.
function toolCallsOf(value: unknown, drops: string[], mask: TextMask): ToolCall[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((call: unknown, callNumber) => {
    if (!isRecord(call)) { drops.push("tool-call:malformed"); return []; }
    const name = stringField(call, "name");
    return [{ callNumber, toolName: boundedLine(mask(name ?? "unknown")), inputSummary: inputSummaryOf(call.args, INPUT_SUMMARY_FIELDS, mask) }];
  });
}

function resultTextOf(record: Record<string, unknown>): string {
  const content = stringField(record, "content")?.replace(RESULT_HEADER_PATTERN, "") ?? "";
  const error = stringField(record, "error");
  return record.status === "ERROR" ? error ?? content : content;
}

function unwrapUserRequest(content: string): string {
  const prefix = /^<USER_REQUEST>\r?\n/u.exec(content);
  if (prefix === null) return content;
  let end = content.length;
  for (const tag of ["USER_SETTINGS_CHANGE", "ADDITIONAL_METADATA"] as const) {
    const trimmed = content.slice(0, end).trimEnd();
    if (trimmed.endsWith(`</${tag}>`)) {
      const openStart = trimmed.lastIndexOf(`<${tag}>`);
      if (openStart !== -1) end = openStart;
    }
  }
  const body = content.slice(prefix[0].length, end).trimEnd();
  return body.endsWith("</USER_REQUEST>") ? body.slice(0, -"</USER_REQUEST>".length).replace(/\r?\n$/u, "") : content;
}
