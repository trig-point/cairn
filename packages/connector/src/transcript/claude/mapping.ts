/**
 * The Claude Code transcript reader: records from the session file (read only through the file
 * reader) mapped to chat items by the `agent-chat-view` allowlist, with everything else dropped and
 * counted by kind.
 *
 * An item's final state depends on records on both sides of it: a tool call's result and a later
 * rewind that abandons its branch come after it, and the earlier sibling that makes a prompt a rewind
 * comes before it. So each session is indexed once, in file order, and extended by following the
 * file; every page is cut from that index, which is why a paged read and a one-pass read agree.
 */
import { createHash } from "node:crypto";
import { join } from "node:path";
import { AGENT_COMMANDS, findSentIds, type SentId } from "@cairn/contract";
import { DEFAULT_CLAUDE_HOME_RELATIVE_PATH, MAX_TRANSCRIPT_REPLY_FRAME_BYTES } from "@cairn/contract/config";
import type { RawAgentSnapshot } from "@cairn/contract/fleet";
import { isPermissionModeRecord, permissionModeFromRecord } from "../../live-permission-mode.ts";
import { maskedTurn, turnFromClaudeRecord, withWork, workFromClaudeRecord, type LastTurn, type LiveReading } from "../../last-turn.ts";
import { CAIRN_CODEX_SESSION_LINE } from "../../codex-thread.ts";
import {
  boundedLine,
  changedBetween,
  clipOf,
  clipText,
  countDrop,
  describeDrops,
  EMPTY_CHECK,
  evictIdleSessions,
  firstIndexAtOrAfter,
  inputSummaryOf,
  isRecord,
  itemIdFor,
  toolsReconnectedKey,
  itemRoom,
  kindName,
  makeCursorCodec,
  outputSliceOf,
  pageAfter,
  pageBefore,
  parseTimeBound,
  RecordChain,
  recordedAtOf,
  rereadIndexedRecord,
  SentIdCounts,
  sentIdProblems,
  SessionLocks,
  stringField,
  touchLruSession,
  withinTimeBound,
  type ClippedText,
  type Position,
} from "../indexed-paging.ts";
import { transcriptMask, type MaskedItem, type MaskedText, type OpenMask, type TextMask } from "../mask.ts";
import {
  TranscriptReadRefusal,
  type TranscriptItemOutput,
  type TranscriptItemReadRequest,
  type TranscriptReader,
  type TranscriptReaderPage,
  type TranscriptReadRequest,
} from "../registry.ts";
import {
  CLAUDE_VENDOR_LABEL,
  ClaudeFileReaderError,
  readClaudeSessionAfter,
  readClaudeSessionBackwards,
  readClaudeSessionForward,
  type ClaudeFileSystem,
  type ClaudeRawRecord,
  type ReadClaudeSessionAfterResult,
} from "./file-reader.ts";
import { ClaudeQueueTracker, unwrapPastes } from "./waiting.ts";
import type { WaitingQueue } from "../waiting.ts";
import { commandOutput, isCommandRecord } from "../../claude-command-records.ts";
import { PERSISTED_OUTPUT_PATTERN, type StoredOutputFileSystem } from "../stored-output.ts";
import { ClaudeToolResults } from "./tool-results.ts";

/** Sessions indexed at once; the least recently read one is dropped past this. */
const DEFAULT_CLAUDE_TRANSCRIPT_SESSIONS = 8;
const QUEUE_CACHE_MULTIPLIER = 4;
/** An index not read for this long is dropped at the next read of any session. */
const DEFAULT_CLAUDE_TRANSCRIPT_IDLE_MILLISECONDS = 10 * 60_000;

// Sized from chat controller's 50-item newest + history open plus one older page before full indexing.
const DEFAULT_TAIL_TARGET_ITEMS = 100;
const DEFAULT_TAIL_RECORD_STEP = 1_500;
const DEFAULT_TAIL_MAX_RECORDS = 8_000;
const DEFAULT_TAIL_MAX_BYTES = 16 * 1024 * 1024;
const FORWARD_STEP_RECORDS = 2_000;
const STORED_OUTPUT_YIELD_STEP = 8;
const BUILD_ATTEMPTS = 3;
const CURSOR_CODEC = makeCursorCodec("c1", CLAUDE_VENDOR_LABEL);
const INTERRUPT_PATTERN = /^\[Request interrupted by user/u;
const HARNESS_TAG_PATTERN = /^\s*<([a-z-]+)>/u;
// Claude Code's own wrappers around a user turn; a prompt that merely starts with markup is not one.
const HARNESS_TAGS: ReadonlySet<string> = new Set([
  "command-name",
  "command-message",
  "command-args",
  "local-command-stdout",
  "local-command-stderr",
  "local-command-caveat",
  "bash-input",
  "bash-stdout",
  "bash-stderr",
  "task-notification",
  "system-reminder",
]);
const MCP_SAVED_OUTPUT_PATTERN = /^Error: result \([^)\n]*\) exceeds maximum allowed tokens\. Output has been saved to ([^\n]+?)\.?\n/u;
const INPUT_SUMMARY_FIELDS = ["command", "file_path", "path", "pattern", "url", "query", "description", "prompt", "skill"] as const;
// Bookkeeping kinds seen in real sessions; any other kind is counted as unknown, so a new one shows.
export const KNOWN_RECORD_TYPES: ReadonlySet<string> = new Set([
  "summary",
  "custom-title",
  "ai-title",
  "tag",
  "last-prompt",
  "mode",
  "permission-mode",
  "atis-latch",
  "pr-link",
  "queue-operation",
  "file-history-snapshot",
  "file-history-delta",
  "relocated",
  "worktree-state",
  "cost-state",
  "progress",
  "bridge-session",
  "history-suppression",
  "frame-link",
  "continued-in",
]);
const OUTSIDE_TEXT = "Output unavailable: the stored output lies outside this session's tool-results directory.";
const UNREADABLE_TEXT = "Output unavailable: the stored output could not be read.";

const NO_TEXT = "" as MaskedText;

type LivePermissionMode = NonNullable<RawAgentSnapshot["live_permission_mode"]>;

type AssistantBlock =
  | Readonly<{ kind: "text"; text: ClippedText }>
  | Readonly<{ kind: "tool"; toolKey: string; toolName: MaskedText; inputSummary: MaskedText }>;

type ToolResult = Readonly<{ toolKey: string; text: ClippedText; failed: boolean; storedPath: string | undefined }>;

type ParsedBody =
  | Readonly<{ kind: "none" }>
  | Readonly<{ kind: "prompt"; text: ClippedText; sentIds: readonly SentId[]; forkable: boolean; canceled?: true }>
  | Readonly<{ kind: "assistant"; messageKey: string; blocks: readonly AssistantBlock[] }>
  | Readonly<{ kind: "results"; results: readonly ToolResult[] }>
  | Readonly<{ kind: "compaction" }>
  | Readonly<{ kind: "reconnect-sent" }>
  | Readonly<{ kind: "reconnect-done" }>;

/** What the index keeps of one record; a record's text is clipped here, so a build holds little. */
type ParsedRecord = Readonly<{
  permissionMode?: LivePermissionMode | null;
  turn?: LastTurn | null;
  workedAt?: string;
  startOffset: number;
  /** SHA-256 of the record's whole line, chained into the index's check in file order. */
  digest: string;
  uuid: string | undefined;
  parentKey: string | undefined;
  recordedAt: string | null;
  body: ParsedBody;
  /** The whole line of a queue operation, unmasked: the queue matches entries by their text. */
  queueLine?: string;
  drops: readonly string[];
  sentIdProblems: readonly string[];
}>;

class Turn {
  public abandoned: boolean;
  public readonly items: IndexedItem[] = [];
  public readonly children: Turn[] = [];

  public constructor(parent: Turn | undefined) {
    this.abandoned = parent?.abandoned ?? false;
    parent?.children.push(this);
  }
}

/** Where a tool call's full output lives: its result record, and the stored file that record names. */
type OutputSource = Readonly<{ recordOffset: number; toolKey: string; storedPath: string | undefined }>;

type DividerKind = "compaction" | "rewind" | "tools-reconnected";

type IndexedItem = {
  readonly itemId: string;
  readonly position: Position;
  readonly kind: "you" | "agent" | "tool" | "divider";
  readonly recordedAt: string | null;
  readonly reason: DividerKind | undefined;
  readonly toolName: MaskedText;
  readonly inputSummary: MaskedText;
  text: ClippedText | null;
  sentIds: readonly SentId[];
  blocks: number;
  canceled?: true;
  hasResult: boolean;
  failed?: true;
  abandoned: boolean;
  /** The start offset of the record that last changed the item, or created it. */
  changedAt: number;
  output: OutputSource | undefined;
};

type FollowCursor = ReadClaudeSessionAfterResult["cursor"];

/**
 * One session's items in file order, built by applying records oldest first. Items only ever append;
 * a result, a merged block or an abandoned mark changes an item in place and raises its revision.
 */
class ClaudeSessionIndex {
  public readonly items: IndexedItem[] = [];
  public readonly drops = new Map<string, number>();
  public readonly sentIdCounts = new SentIdCounts();
  public permissionMode: LivePermissionMode | undefined;
  /** A `permission-mode` line has no timestamp, so it is dated by the newest one at or before it. */
  public permissionModeAt: number | undefined;
  public newestRecordAt: number | undefined;
  public lastTurn: LastTurn | undefined;
  public workedAt: string | undefined;
  private readonly records: RecordChain;
  public queue = new ClaudeQueueTracker();
  public readonly seenUuids = new Set<string>();
  public readonly unresolvedToolKeys = new Set<string>();
  public readonly unresolvedReconnectParents = new Set<string>();
  public unresolvedFollowAt = -1;
  public danglingForkOffset = -1;
  public firstCleanOffset: number | undefined;
  private readonly itemsById = new Map<string, IndexedItem>();
  private readonly agentByMessage = new Map<string, IndexedItem>();
  private lastPromptOffset = -1;
  private readonly toolByKey = new Map<string, IndexedItem>();
  private readonly turnByUuid = new Map<string, Turn | undefined>();
  private readonly reconnectsSent = new Set<string>();
  private readonly promptsByParent = new Map<string, Turn[]>();
  public readonly pendingStored: Array<Readonly<{ item: IndexedItem; storedPath: string }>> = [];
  private readonly clipBytes: number;
  private readonly permissionOnly: boolean;

  public constructor(clipBytes: number, permissionOnly = false, baseOffset = 0, baseCheck = EMPTY_CHECK) {
    this.clipBytes = clipBytes;
    this.permissionOnly = permissionOnly;
    this.records = new RecordChain(baseOffset, baseCheck);
  }

  public get complete(): boolean {
    return this.records.baseOffset === 0;
  }

  public get endOffset(): number {
    return this.records.endOffset;
  }

  public set endOffset(value: number) {
    this.records.endOffset = value;
  }

  public apply(record: ParsedRecord, nextOffset: number): void {
    const at = Date.parse(record.recordedAt ?? "");
    if (!Number.isNaN(at)) this.newestRecordAt = Math.max(at, this.newestRecordAt ?? at);
    if (record.permissionMode !== undefined) {
      this.permissionMode = record.permissionMode ?? undefined;
      this.permissionModeAt = this.newestRecordAt;
    }
    this.workedAt = record.workedAt ?? this.workedAt;
    if (record.turn !== undefined) this.lastTurn = record.turn === null ? undefined : withWork(record.turn, this.workedAt);
    if (this.permissionOnly) {
      this.records.endOffset = nextOffset;
      return;
    }
    this.records.append(record.startOffset, record.digest, nextOffset);
    if (record.queueLine !== undefined) this.queue.apply(record.queueLine);
    for (const kind of record.drops) {
      this.countDrop(kind);
    }
    this.sentIdCounts.add(record.sentIdProblems);
    const parentTurn = record.parentKey === undefined ? undefined : this.turnByUuid.get(record.parentKey);
    let turn = parentTurn;
    const body = record.body;
    switch (body.kind) {
      case "prompt":
        turn = this.applyPrompt(record, body, parentTurn);
        break;
      case "assistant":
        this.applyAssistant(record, body, turn);
        break;
      case "results":
        this.applyResults(record, body);
        break;
      case "compaction":
        this.firstCleanOffset ??= record.startOffset;
        this.addItem(record, 0, "compaction", `compaction:${record.uuid ?? `@${record.startOffset}`}`, undefined);
        break;
      case "reconnect-sent":
        if (record.uuid !== undefined) this.reconnectsSent.add(record.uuid);
        break;
      case "reconnect-done":
        // Keyed by the command's own entry, which is what the host saved for the agent that sent it.
        if (record.parentKey !== undefined && this.reconnectsSent.has(record.parentKey)) {
          this.addItem(record, 0, "tools-reconnected", toolsReconnectedKey(record.parentKey), turn);
        } else if (!this.complete && record.parentKey !== undefined) {
          this.unresolvedReconnectParents.add(record.parentKey);
          this.unresolvedFollowAt = Math.max(this.unresolvedFollowAt, record.startOffset);
        }
        break;
      case "none":
        break;
    }
    if (record.uuid !== undefined) {
      this.seenUuids.add(record.uuid);
      if (!this.turnByUuid.has(record.uuid)) {
        this.turnByUuid.set(record.uuid, turn);
      }
    }
  }

  // A prompt the operator typed opens a turn; a later prompt under the same parent is a rewind that
  // abandons every earlier sibling's turn. A queued prompt stays in its parent's turn.
  private applyPrompt(record: ParsedRecord, body: Extract<ParsedBody, { kind: "prompt" }>, parentTurn: Turn | undefined): Turn | undefined {
    let turn = parentTurn;
    let sub = 0;
    if (body.forkable) {
      if (!this.complete && record.parentKey !== undefined && !this.seenUuids.has(record.parentKey)) {
        this.danglingForkOffset = record.startOffset;
        this.unresolvedFollowAt = Math.max(this.unresolvedFollowAt, record.startOffset);
      } else {
        this.firstCleanOffset ??= record.startOffset;
      }
      turn = new Turn(parentTurn);
      if (record.parentKey !== undefined) {
        const siblings = this.promptsByParent.get(record.parentKey) ?? [];
        if (siblings.length > 0) {
          this.addItem(record, sub, "rewind", `rewind:${record.uuid ?? `@${record.startOffset}`}`, undefined);
          sub += 1;
          for (const sibling of siblings) {
            abandonTurn(sibling, record.startOffset);
          }
        }
        siblings.push(turn);
        this.promptsByParent.set(record.parentKey, siblings);
      }
    }
    const item = this.addItem(record, sub, "you", `you:${record.uuid ?? `@${record.startOffset}`}`, turn);
    if (item !== undefined) {
      item.text = body.text;
      item.sentIds = body.sentIds;
      if (body.canceled === true) item.canceled = true;
      // A taken-back message never reached Claude, so the reply around it stays one.
      else this.lastPromptOffset = record.startOffset;
    }
    return turn;
  }

  private applyAssistant(record: ParsedRecord, body: Extract<ParsedBody, { kind: "assistant" }>, turn: Turn | undefined): void {
    let sub = 0;
    for (const block of body.blocks) {
      if (block.kind === "tool") {
        const item = this.addItem(record, sub, "tool", `tool:${block.toolKey}`, turn, block);
        sub += 1;
        if (item !== undefined) {
          this.toolByKey.set(block.toolKey, item);
        }
        continue;
      }
      const merged = this.agentByMessage.get(body.messageKey);
      // A prompt ends the earlier reply so later text appears after that prompt.
      if (merged !== undefined && merged.position.offset > this.lastPromptOffset) {
        merged.text = appendClipped(merged.text, block.text, this.clipBytes);
        merged.blocks += 1;
        merged.changedAt = record.startOffset;
        continue;
      }
      const key = merged === undefined
        ? `agent:${body.messageKey}`
        : `agent:${body.messageKey}:${record.uuid ?? `@${record.startOffset}`}`;
      const item = this.addItem(record, sub, "agent", key, turn);
      sub += 1;
      if (item !== undefined) {
        item.text = block.text;
        item.blocks = 1;
        this.agentByMessage.set(body.messageKey, item);
      }
    }
  }

  private applyResults(record: ParsedRecord, body: Extract<ParsedBody, { kind: "results" }>): void {
    for (const result of body.results) {
      const item = this.toolByKey.get(result.toolKey);
      if (item === undefined && !this.complete) {
        this.unresolvedToolKeys.add(result.toolKey);
        this.unresolvedFollowAt = Math.max(this.unresolvedFollowAt, record.startOffset);
        continue;
      }
      if (item === undefined || item.hasResult) {
        this.countDrop(item === undefined ? "orphan-tool-result" : "duplicate-tool-result");
        continue;
      }
      item.hasResult = true;
      item.text = result.text;
      if (result.failed) item.failed = true;
      item.changedAt = record.startOffset;
      item.output = { recordOffset: record.startOffset, toolKey: result.toolKey, storedPath: result.storedPath };
      if (result.storedPath !== undefined) {
        this.pendingStored.push({ item, storedPath: result.storedPath });
      }
    }
  }

  /** The position just past the newest item, where records not yet written will land. */
  public get end(): Position {
    return this.records.end;
  }

  public isBoundary(offset: number): boolean {
    return this.records.isBoundary(offset);
  }

  /**
   * The chained digest of every record before offset, which a cursor carries so that rewriting any
   * earlier byte invalidates it.
   */
  public checkAt(offset: number): string | undefined {
    return this.records.checkAt(offset);
  }

  public itemById(itemId: string): IndexedItem | undefined {
    return this.itemsById.get(itemId);
  }

  /** Where the record starting at offset ends: the next record's start, or the indexed end. */
  public recordEndAt(offset: number): number | undefined {
    return this.records.recordEndAt(offset);
  }

  /** Whether a line read again at offset is the record indexed there, by the chained check around it. */
  public isIndexedRecord(offset: number, raw: string): boolean {
    return this.records.isIndexedRecord(offset, raw);
  }

  public firstIndexAtOrAfter(position: Position): number {
    return firstIndexAtOrAfter(this.items, position);
  }

  /** Items from `from` up to, not including, `before` that changed at or after the watermark. */
  public changedBetween(from: Position, before: number, watermark: number): number[] {
    return changedBetween(this.items, from, before, watermark);
  }

  public countDrop(kind: string): void {
    countDrop(this.drops, kind);
  }

  private addItem(
    record: ParsedRecord,
    sub: number,
    kind: "you" | "agent" | "tool" | DividerKind,
    key: string,
    turn: Turn | undefined,
    tool?: Extract<AssistantBlock, { kind: "tool" }>,
  ): IndexedItem | undefined {
    const itemId = itemIdFor(key);
    if (this.itemsById.has(itemId)) {
      this.countDrop(`duplicate-${kind}`);
      return undefined;
    }
    const isDivider = kind !== "you" && kind !== "agent" && kind !== "tool";
    const item: IndexedItem = {
      itemId,
      position: { offset: record.startOffset, sub },
      kind: isDivider ? "divider" : kind,
      recordedAt: record.recordedAt,
      reason: isDivider ? kind : undefined,
      toolName: tool?.toolName ?? NO_TEXT,
      inputSummary: tool?.inputSummary ?? NO_TEXT,
      text: null,
      sentIds: [],
      blocks: 0,
      hasResult: false,
      abandoned: turn?.abandoned ?? false,
      changedAt: record.startOffset,
      output: undefined,
    };
    this.itemsById.set(itemId, item);
    this.items.push(item);
    turn?.items.push(item);
    return item;
  }
}

function abandonTurn(root: Turn, changedAt: number): void {
  const pending = [root];
  for (let turn = pending.pop(); turn !== undefined; turn = pending.pop()) {
    if (turn.abandoned) {
      continue;
    }
    turn.abandoned = true;
    for (const item of turn.items) {
      item.abandoned = true;
      item.changedAt = changedAt;
    }
    pending.push(...turn.children);
  }
}

type SessionState = {
  permissionOnly: boolean;
  complete: boolean;
  safeFromOffset: number;
  index: ClaudeSessionIndex;
  device: string;
  inode: string;
  followCursor: FollowCursor;
  /** Bytes of a last record still being written, which nothing has read yet. */
  heldBytes: number;
  /** The process start the queue was built for; undefined when not known, and then the queue is not either. */
  queueSince?: number | undefined;
  queueRecord?: SessionQueueState | undefined;
  /** This read could not tell the start, so what is held answers no queue for it. */
  startUnread?: boolean;
  toolResults: ClaudeToolResults;
  lastReadAt: number;
};

type DecodedCursor = NonNullable<ReturnType<typeof CURSOR_CODEC.decode>>;
type PositionCursor = Extract<DecodedCursor, { kind: "position" }>;
type TailView = Readonly<{ index: ClaudeSessionIndex; safeFromOffset: number; device: string; inode: string }>;
type TailEvaluation = TailView & Readonly<{ safeCount: number }>;
type TailQuery =
  | Readonly<{ kind: "read"; request: TranscriptReadRequest; cursor: DecodedCursor | undefined }>
  | Readonly<{ kind: "item"; itemId: string }>;
type SessionQueueState = {
  readonly since: number;
  readonly device: string;
  readonly inode: string;
  endOffset: number;
  readonly tracker: ClaudeQueueTracker;
  lastReadAt: number;
};
type FullBuildOutcome =
  | Readonly<{ ok: true; state: SessionState | undefined }>
  | Readonly<{ ok: false; error: unknown }>;
type FullBuildEntry = Readonly<{ token: symbol; since: number | undefined; promise: Promise<FullBuildOutcome> }>;

const waitingPart = (state: SessionState): Readonly<{ waiting?: readonly (string | undefined)[] }> =>
  state.queueRecord === undefined || state.startUnread === true
    ? {}
    : { waiting: state.queueRecord.tracker.snapshot().waiting.map(({ sendId }) => sendId) };

function permissionState(state: SessionState): SessionState {
  if (state.permissionOnly) return state;
  const index = new ClaudeSessionIndex(0, true);
  index.permissionMode = state.index.permissionMode;
  index.permissionModeAt = state.index.permissionModeAt;
  index.newestRecordAt = state.index.newestRecordAt;
  index.lastTurn = state.index.lastTurn;
  index.workedAt = state.index.workedAt;
  index.endOffset = state.index.endOffset;
  return { ...state, permissionOnly: true, complete: false, safeFromOffset: 0, queueRecord: undefined, index };
}

/** With no mask the records are read for their live readings alone; an API error's text is masked when handed out. */
function indexRecords(records: readonly ClaudeRawRecord[], clipBytes: number, mask: TextMask | undefined, boundMs?: number): ParsedRecord[] {
  const parsed = records.map((record) => parseClaudeRecord(record, clipBytes, mask, boundMs));
  return mask === undefined ? parsed.filter((record) => record.permissionMode !== undefined || record.recordedAt !== null) : parsed;
}

type ClaudeTranscriptReaderOptions = Readonly<{
  claudeHome: string;
  /** Item text is kept up to this many bytes, with its full size; the executor clips no further. */
  inlineClipBytes: number;
  onDiagnostic: (message: string) => void;
  openMask: OpenMask;
  maxSessions?: number;
  idleMilliseconds?: number;
  /** The reply frame a page must fit; follow pages size their repeats and anchor to it. */
  replyFrameBytes?: number;
  /** Records per backward read while a session is first indexed. */
  recordPageLimit?: number;
  tailTargetItems?: number;
  tailMaxRecords?: number;
  tailMaxBytes?: number;
  now?: () => number;
  /** When the session's running process started. Without it no queue is offered. */
  processStartedAt?: (sessionId: string) => Promise<number | undefined>;
  fileSystem?: ClaudeFileSystem;
  toolResultsFileSystem?: StoredOutputFileSystem;
}>;

export class ClaudeTranscriptReader implements TranscriptReader {
  private readonly options: ClaudeTranscriptReaderOptions;
  private readonly sessions = new Map<string, SessionState>();
  private readonly permissionSessions = new Map<string, SessionState>();
  private readonly sessionQueues = new Map<string, SessionQueueState>();
  private readonly locks = new SessionLocks();
  private readonly permissionLocks = new SessionLocks();
  private readonly fullBuilds = new Map<string, FullBuildEntry>();

  public constructor(options: ClaudeTranscriptReaderOptions) {
    this.options = options;
  }

  public async readPermissionMode(sessionId: string, processStartedAt?: number): Promise<LivePermissionMode | undefined> {
    return (await this.readLive(sessionId, processStartedAt)).permissionMode;
  }

  /** `processStartedAt` drops a mode an earlier process of this session recorded: a resume keeps the file. */
  public async readLive(sessionId: string, processStartedAt?: number): Promise<LiveReading> {
    // Only share a complete chat index; in-flight full builds stay independent of live readings.
    const completeChat = this.sessions.get(sessionId)?.complete === true;
    return await (completeChat ? this.locks : this.permissionLocks).run(sessionId, async () => {
      const chat = completeChat && this.sessions.get(sessionId)?.complete === true
        ? this.sessions.get(sessionId)
        : undefined;
      const held = chat ?? this.permissionSessions.get(sessionId);
      const mask = chat === undefined ? undefined : this.options.openMask();
      const state = held === undefined
        ? await this.buildPermissionOnly(sessionId)
        : await this.follow(sessionId, held, mask, () => (
          mask === undefined
            ? this.buildPermissionOnly(sessionId)
            : this.buildFull(sessionId, mask, held.queueSince)
        ));
      if (state === undefined) {
        this.permissionSessions.delete(sessionId);
        if (chat !== undefined) this.rememberState(sessionId, undefined, undefined);
        return {};
      }
      this.permissionSessions.set(sessionId, permissionState(state));
      if (chat !== undefined) this.rememberState(sessionId, state, chat.startUnread ? undefined : state.queueSince);
      const { permissionMode, permissionModeAt = -Infinity } = state.index;
      const current = processStartedAt === undefined || permissionModeAt >= processStartedAt;
      return { permissionMode: current ? permissionMode : undefined, lastTurn: maskedTurn(state.index.lastTurn, this.options.openMask) };
    });
  }

  public async read(request: TranscriptReadRequest): Promise<TranscriptReaderPage> {
    const cursor = CURSOR_CODEC.decode(request.cursor);
    const boundMs = parseTimeBound(request.recordedAtOrBefore);
    request.signal.throwIfAborted();
    const since = boundMs === undefined ? await this.options.processStartedAt?.(request.sessionId) : undefined;
    request.signal.throwIfAborted();
    if (boundMs === undefined && request.requireExisting !== true) {
      this.evictIdle();
      const idlePage = await this.tryColdIdlePoll(request, cursor, since);
      if (idlePage !== undefined) return idlePage;
    }
    const boundedState = boundMs === undefined
      ? undefined
      : await this.buildFull(request.sessionId, this.options.openMask(), undefined, boundMs);
    return await this.withReadPass(request.sessionId, request.signal, since, async (pass, built) => {
      this.evictIdle();
      const state = boundMs !== undefined
        ? boundedState
        : pass === 0
          ? await this.refreshForRead(request, cursor, this.options.openMask(), since)
          : await this.refreshComplete(request.sessionId, this.options.openMask(), since, built);
      request.signal.throwIfAborted();
      if (state === "need-full") return "need-full";
      if (boundMs === undefined && pass === 0 && state !== undefined && !canTailAnswer(state, { kind: "read", request, cursor })) return "need-full";
      if (state === undefined) {
        if (request.requireExisting) throw new TranscriptReadRefusal("not-found", "no Claude session file was found");
        if (cursor !== undefined && cursor.kind === "position") {
          throw new TranscriptReadRefusal("cursor-stale", "the Claude session file is gone");
        }
        return { entries: [], cursor: CURSOR_CODEC.emptyCursor, reachedEnd: true };
      }
      if (request.direction === "before") {
        const older = pageBefore(state, cursor, request.limit, CURSOR_CODEC, toTranscriptItem);
        // What waits belongs to the newest end of the chat; an older page says nothing about it.
        return cursor?.kind === "position" ? older : { ...older, ...waitingPart(state) };
      }
      const room = itemRoom(this.options.replyFrameBytes ?? MAX_TRANSCRIPT_REPLY_FRAME_BYTES, request.envelopeBytes);
      const { page, skipped } = pageAfter(state, cursor, request.limit, room, CURSOR_CODEC, toTranscriptItem);
      if (skipped > 0) {
        this.options.onDiagnostic(`claude transcript ${request.sessionId}: skipped ${skipped} repeated item(s) too large for the reply frame beside the anchor`);
      }
      return { ...page, ...waitingPart(state) };
    });
  }

  /** What the session's queue holds now, following the file from where it was last read; undefined when it cannot be. */
  public async readQueue(sessionId: string): Promise<WaitingQueue | undefined> {
    try {
      const since = await this.options.processStartedAt?.(sessionId);
      const built = await this.ensureFullFor(sessionId, undefined, since);
      return await this.withSessionLock(sessionId, async () => {
        let state = await this.refreshComplete(sessionId, this.options.openMask(), since, built);
        if (state !== undefined && state.heldBytes > 0) state = await this.refreshComplete(sessionId, this.options.openMask(), since);
        // The unfinished record may be the very queue line that decides the answer.
        return state === undefined || state.heldBytes > 0 || state.queueSince === undefined || state.startUnread === true ? undefined : state.index.queue.snapshot();
      });
    } catch (error: unknown) {
      this.options.onDiagnostic(`claude transcript ${sessionId}: its queue could not be read (${error instanceof Error ? error.message : String(error)})`);
      return undefined;
    }
  }

  /**
   * A tool call's full output from a byte offset: its stored file, read only through the tool-results
   * confinement, or else its result record read again and matched against the index.
   */
  public async readItem(request: TranscriptItemReadRequest): Promise<TranscriptItemOutput> {
    request.signal.throwIfAborted();
    const since = await this.options.processStartedAt?.(request.sessionId);
    return await this.withReadPass(request.sessionId, request.signal, since, async (pass, built) => {
      this.evictIdle();
      const mask = this.options.openMask();
      const tailRequest = { sessionId: request.sessionId, direction: "before" as const, limit: 1, signal: request.signal };
      const state = pass === 0
        ? await this.refreshForRead(tailRequest, undefined, mask, since)
        : await this.refreshComplete(request.sessionId, mask, since, built);
      request.signal.throwIfAborted();
      if (state === "need-full") return "need-full";
      if (pass === 0 && state !== undefined && !canTailAnswer(state, { kind: "item", itemId: request.itemId })) return "need-full";
      const item = state?.index.itemById(request.itemId);
      if (state === undefined || item === undefined) {
        throw new TranscriptReadRefusal("not-found", "the Claude session holds no item with that id");
      }
      if (item.kind !== "tool" || item.output === undefined) {
        throw new TranscriptReadRefusal("output-unavailable", "the item is not a tool call with a recorded result");
      }
      const output = item.output.storedPath === undefined
        ? await this.inlineOutput(request.sessionId, state, item.output)
        : await this.storedOutput(request.sessionId, state, item.output.storedPath);
      request.signal.throwIfAborted();
      return outputSliceOf(mask(output), request.offset, request.maxBytes);
    });
  }

  private async storedOutput(sessionId: string, state: SessionState, storedPath: string): Promise<string> {
    const stored = await state.toolResults.read(storedPath);
    if (stored.kind === "read") {
      return stored.text;
    }
    this.options.onDiagnostic(
      `claude transcript ${sessionId}: refused a stored tool output's full read (${stored.kind === "outside" ? "outside the session's tool-results directory" : "unreadable"})`,
    );
    throw new TranscriptReadRefusal("output-unavailable", "the stored output cannot be read");
  }

  private async inlineOutput(sessionId: string, state: SessionState, source: OutputSource): Promise<string> {
    const raw = await rereadIndexedRecord(
      state.index,
      source.recordOffset,
      (end) => readClaudeSessionBackwards({
        claudeHome: this.options.claudeHome,
        sessionId,
        cursor: { sessionId, device: state.device, inode: state.inode, offset: end, direction: "before" },
        limit: 1,
        ...(this.options.fileSystem === undefined ? {} : { fileSystem: this.options.fileSystem }),
      }),
      CLAUDE_VENDOR_LABEL,
      refusalFor,
    );
    const text = toolResultTextFor(raw, source.toolKey);
    if (text === undefined) {
      throw new Error("an indexed tool result record no longer holds its result");
    }
    return text;
  }

  /** The kinds this reader dropped from a session it holds, for its diagnostic line and its tests. */
  public droppedKinds(sessionId: string): ReadonlyMap<string, number> | undefined {
    return this.sessions.get(sessionId)?.index.drops;
  }

  public get heldSessions(): number {
    return this.sessions.size;
  }

  private withSessionLock<Result>(sessionId: string, run: () => Promise<Result>): Promise<Result> {
    return this.locks.run(sessionId, run);
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private maxSessions(): number {
    return this.options.maxSessions ?? DEFAULT_CLAUDE_TRANSCRIPT_SESSIONS;
  }

  private evictIdle(): void {
    evictIdleSessions(this.sessions, this.now(), this.options.idleMilliseconds ?? DEFAULT_CLAUDE_TRANSCRIPT_IDLE_MILLISECONDS);
  }

  private attachCarriedQueue(
    sessionId: string, index: ClaudeSessionIndex, ordered: readonly ParsedRecord[],
    followCursor: FollowCursor, since: number | undefined,
  ): SessionQueueState | undefined {
    const saved = this.sessionQueues.get(sessionId);
    if (saved === undefined) return undefined;
    const sameFile = saved.device === followCursor.device && saved.inode === followCursor.inode && saved.endOffset <= followCursor.offset;
    const firstNew = !sameFile || (since !== undefined && saved.since !== since)
      ? -1
      : saved.endOffset === followCursor.offset
        ? ordered.length
        : ordered.findIndex((record) => record.startOffset === saved.endOffset);
    if (firstNew === -1) {
      this.sessionQueues.delete(sessionId);
      return undefined;
    }
    if (since === undefined) return undefined;
    for (const record of ordered.slice(firstNew)) {
      if (record.queueLine !== undefined) saved.tracker.apply(record.queueLine);
    }
    saved.endOffset = followCursor.offset;
    index.queue = saved.tracker;
    return saved;
  }

  private async withReadPass<Result>(
    sessionId: string, signal: AbortSignal, since: number | undefined,
    run: (pass: number, built: SessionState | undefined) => Promise<Result | "need-full">,
  ): Promise<Result> {
    let built: SessionState | undefined;
    for (let pass = 0; ; pass += 1) {
      const result = await this.withSessionLock(sessionId, () => run(pass, built));
      if (result !== "need-full") return result;
      built = await this.ensureFullIndex(sessionId, signal, since);
    }
  }

  private async tryColdIdlePoll(
    request: TranscriptReadRequest, cursor: DecodedCursor | undefined, since: number | undefined,
  ): Promise<TranscriptReaderPage | undefined> {
    if (
      this.sessions.has(request.sessionId) || request.direction !== "after" || cursor?.kind !== "position"
      || cursor.pass !== undefined || cursor.from.sub !== 0 || cursor.from.offset !== cursor.watermark
    ) return undefined;
    const saved = since === undefined ? undefined : this.sessionQueues.get(request.sessionId);
    if (since !== undefined && saved?.since !== since) return undefined;
    let page;
    try {
      page = await this.readBackwardsPage(request.sessionId, 1);
    } catch (error: unknown) {
      throw refusalFor(error);
    }
    request.signal.throwIfAborted();
    if (page === undefined) throw new TranscriptReadRefusal("cursor-stale", "the Claude session file is gone");
    const { device, inode, offset } = page.followCursor;
    assertCursorWithin(cursor, device, inode, offset);
    if (offset > cursor.from.offset) return undefined;
    const matched = saved?.device === device && saved.inode === inode && saved.endOffset === offset ? saved : undefined;
    if (since !== undefined && matched === undefined) return undefined;
    const check = page.records[0] === undefined
      ? EMPTY_CHECK
      : createHash("sha256").update(page.records[0].raw).digest("hex").slice(0, EMPTY_CHECK.length);
    if (check !== cursor.check) throw staleCursorError();
    if (matched !== undefined) {
      touchLruSession(this.sessionQueues, request.sessionId, matched, this.now(), this.maxSessions() * QUEUE_CACHE_MULTIPLIER);
    }
    const waiting = matched === undefined ? {} : { waiting: matched.tracker.snapshot().waiting.map(({ sendId }) => sendId) };
    return { entries: [], cursor: request.cursor as string, reachedEnd: true, ...waiting };
  }

  private async refreshForRead(
    request: TranscriptReadRequest, cursor: DecodedCursor | undefined, mask: TextMask, since: number | undefined,
  ): Promise<SessionState | "need-full" | undefined> {
    const held = this.sessions.get(request.sessionId);
    if (held?.permissionOnly === false && since !== undefined && held.queueRecord !== undefined && held.queueRecord.since !== since) {
      this.sessionQueues.delete(request.sessionId);
      held.queueRecord = undefined;
    }
    if (held?.permissionOnly === false && held.complete && since !== undefined && held.queueSince !== since) {
      return "need-full";
    }
    let state = held !== undefined && !held.permissionOnly
      ? await this.follow(request.sessionId, held, mask, () => this.buildTail(request.sessionId, mask, since, request, cursor))
      : await this.buildTail(request.sessionId, mask, since, request, cursor);
    if (
      state !== undefined && state !== "need-full" && !state.complete
      && request.direction === "after" && cursor?.kind === "position"
    ) {
      const needed = cursorMinOffset(cursor);
      const maxBytes = this.options.tailMaxBytes ?? DEFAULT_TAIL_MAX_BYTES;
      if (needed < state.safeFromOffset && state.index.endOffset - needed <= maxBytes) {
        state = await this.buildTail(request.sessionId, mask, since, request, cursor);
      }
    }
    if (state !== "need-full") {
      this.rememberState(request.sessionId, state, since);
      // Start one background full build for running chats without a known queue so waiting lists resolve without blocking.
      if (
        state !== undefined && state.queueRecord === undefined && since !== undefined
        && !this.fullBuilds.has(request.sessionId)
        && (request.direction === "after" || state.index.queue.snapshot().waiting.length > 0)
      ) {
        this.startFullIndex(request.sessionId, since);
      }
    }
    return state;
  }

  private async readBackwardsPage(
    sessionId: string,
    limit: number,
    cursor?: Awaited<ReturnType<typeof readClaudeSessionBackwards>>["beforeCursor"],
  ) {
    try {
      return await readClaudeSessionBackwards({
        claudeHome: this.options.claudeHome,
        sessionId,
        limit,
        ...(cursor === undefined ? {} : { cursor }),
        ...(this.options.fileSystem === undefined ? {} : { fileSystem: this.options.fileSystem }),
      });
    } catch (error: unknown) {
      if (cursor === undefined && error instanceof ClaudeFileReaderError && error.code === "not-found") {
        return undefined;
      }
      throw error;
    }
  }

  private async ensureFullFor(
    sessionId: string,
    signal: AbortSignal | undefined,
    since: number | undefined,
  ): Promise<SessionState | undefined> {
    this.evictIdle();
    const held = this.sessions.get(sessionId);
    if (held?.complete === true && (since === undefined || held.queueSince === since)) {
      return held;
    }
    return await this.ensureFullIndex(sessionId, signal, since);
  }

  private async refreshComplete(
    sessionId: string,
    mask: TextMask,
    since: number | undefined,
    fallback?: SessionState,
  ): Promise<SessionState | undefined> {
    const held = this.sessions.get(sessionId) ?? fallback;
    // Only another known start builds anew: entries already counted for another process cannot be told apart.
    const state = held === undefined || !held.complete || (since !== undefined && held.queueSince !== since)
      ? await this.buildFull(sessionId, mask, since)
      : await this.follow(sessionId, held, mask, () => this.buildFull(sessionId, mask, since));
    this.rememberState(sessionId, state, since);
    return state;
  }

  private rememberState(sessionId: string, state: SessionState | undefined, since: number | undefined): void {
    const now = this.now();
    if (state === undefined) {
      this.sessionQueues.delete(sessionId);
    } else {
      state.startUnread = since === undefined;
      if (state.complete && state.queueSince !== undefined) {
        state.queueRecord ??= {
          since: state.queueSince, device: state.device, inode: state.inode,
          endOffset: state.index.endOffset, tracker: state.index.queue, lastReadAt: now,
        };
      } else if (state.queueRecord === undefined && since !== undefined) {
        const saved = this.sessionQueues.get(sessionId);
        if (saved !== undefined && saved.since === since && saved.device === state.device && saved.inode === state.inode && saved.endOffset === state.index.endOffset) {
          state.index.queue = saved.tracker;
          state.queueRecord = saved;
        }
      }
      if (state.queueRecord !== undefined) {
        state.queueRecord.endOffset = state.index.endOffset;
        touchLruSession(this.sessionQueues, sessionId, state.queueRecord, now, this.maxSessions() * QUEUE_CACHE_MULTIPLIER);
      }
    }
    touchLruSession(this.sessions, sessionId, state, now, this.maxSessions());
    if (state !== undefined && state.complete && this.permissionSessions.has(sessionId)) {
      this.permissionSessions.set(sessionId, permissionState(state));
    }
  }

  private startFullIndex(sessionId: string, since: number | undefined): FullBuildEntry {
    const existing = this.fullBuilds.get(sessionId);
    if (existing !== undefined && (since === undefined || existing.since === since)) {
      return existing;
    }
    const buildToken = Symbol("full-build");
    const promise = (async (): Promise<FullBuildOutcome> => {
      try {
        let fresh = await this.buildFull(sessionId, this.options.openMask(), since);
        await this.withSessionLock(sessionId, async () => {
          const current = this.sessions.get(sessionId);
          // Catch up before replacing so a concurrent follow or file replacement is never regressed.
          if (
            fresh !== undefined
            && current !== undefined
            && (
              current.device !== fresh.device
              || current.inode !== fresh.inode
              || current.index.endOffset > fresh.index.endOffset
            )
          ) {
            fresh = await this.follow(
              sessionId,
              fresh,
              this.options.openMask(),
              () => this.buildFull(sessionId, this.options.openMask(), since),
            );
          }
          this.rememberState(sessionId, fresh, since);
        });
        return { ok: true, state: fresh };
      } catch (error: unknown) {
        return { ok: false, error };
      } finally {
        if (this.fullBuilds.get(sessionId)?.token === buildToken) {
          this.fullBuilds.delete(sessionId);
        }
      }
    })();
    const entry = { token: buildToken, since, promise };
    this.fullBuilds.set(sessionId, entry);
    return entry;
  }

  private async ensureFullIndex(
    sessionId: string,
    signal: AbortSignal | undefined,
    since: number | undefined,
  ): Promise<SessionState | undefined> {
    const existing = this.fullBuilds.get(sessionId);
    if (existing !== undefined && since !== undefined && existing.since !== since) {
      await awaitWithAbort(existing.promise, signal);
    }
    const outcome = await awaitWithAbort(this.startFullIndex(sessionId, since).promise, signal);
    if (!outcome.ok) {
      throw outcome.error;
    }
    return outcome.state;
  }

  private async retryOnStale<Result>(run: () => Promise<Result>): Promise<Result> {
    for (let attempt = 1; ; attempt += 1) {
      try {
        return await run();
      } catch (error: unknown) {
        // The file was replaced while it was being indexed; index the new one from its start.
        if (error instanceof ClaudeFileReaderError && error.code === "cursor-stale" && attempt < BUILD_ATTEMPTS) {
          continue;
        }
        throw refusalFor(error);
      }
    }
  }

  private buildTail(
    sessionId: string, mask: TextMask, since: number | undefined,
    request: TranscriptReadRequest, cursor: DecodedCursor | undefined,
  ): Promise<SessionState | "need-full" | undefined> {
    return this.retryOnStale(async () => {
      const stepLimit = this.options.recordPageLimit ?? DEFAULT_TAIL_RECORD_STEP;
      const maxBytes = this.options.tailMaxBytes ?? DEFAULT_TAIL_MAX_BYTES;
      const parsed: ParsedRecord[] = [];
      let followCursor: FollowCursor | undefined;
      let heldBytes = 0;
      let beforeCursor: Awaited<ReturnType<typeof readClaudeSessionBackwards>>["beforeCursor"] | undefined;
      let reachedStart = false;
      let evaluated: TailEvaluation | undefined;
      for (;;) {
        const page = await this.readBackwardsPage(sessionId, stepLimit, beforeCursor);
        if (page === undefined) return undefined;
        if (followCursor === undefined) {
          heldBytes = page.heldBytes;
          followCursor = page.followCursor;
          if (cursorBeyondTail(request, cursor, followCursor, page.reachedStart, maxBytes)) return "need-full";
        }
        parsed.push(...indexRecords(page.records, this.options.inlineClipBytes, mask));
        reachedStart = page.reachedStart;
        if (reachedStart) break;
        const step = this.evaluateTailStep(parsed, followCursor, page.beforeCursor.offset, request, cursor, since);
        evaluated = step.evaluated;
        if (step.decision === "ready") break;
        if (step.decision === "need-full") return "need-full";
        beforeCursor = page.beforeCursor;
      }
      return await this.finalizeTail(sessionId, mask, since, parsed, followCursor, heldBytes, reachedStart, evaluated);
    });
  }

  private async finalizeTail(
    sessionId: string, mask: TextMask, since: number | undefined, parsed: readonly ParsedRecord[],
    followCursor: FollowCursor, heldBytes: number, reachedStart: boolean, evaluated: TailEvaluation | undefined,
  ): Promise<SessionState | "need-full"> {
    const ordered = [...parsed].reverse();
    let index = evaluated?.index;
    if (reachedStart) {
      index = new ClaudeSessionIndex(this.options.inlineClipBytes, false);
      index.queue = new ClaudeQueueTracker(since);
      applyAll(index, ordered, followCursor.offset);
    }
    if (index === undefined) return "need-full";
    const safeFromOffset = reachedStart ? 0 : evaluated?.safeFromOffset ?? 0;
    const state = this.makeState(sessionId, index, followCursor, heldBytes, since, false, reachedStart, safeFromOffset);
    state.queueRecord = reachedStart ? undefined : this.attachCarriedQueue(sessionId, index, ordered, followCursor, since);
    await this.resolveStoredOutputs(sessionId, state, mask);
    if (reachedStart) this.reportIndexed(sessionId, index);
    return state;
  }

  private evaluateTailStep(
    parsed: readonly ParsedRecord[], followCursor: FollowCursor, beforeOffset: number,
    request: TranscriptReadRequest, cursor: DecodedCursor | undefined, since: number | undefined,
  ): Readonly<{ evaluated: TailEvaluation | undefined; decision: "ready" | "more" | "need-full" }> {
    const maxRecords = this.options.tailMaxRecords ?? DEFAULT_TAIL_MAX_RECORDS;
    const maxBytes = this.options.tailMaxBytes ?? DEFAULT_TAIL_MAX_BYTES;
    const atCap = parsed.length >= maxRecords || followCursor.offset - beforeOffset >= maxBytes;
    const evaluated = parsed.length >= 2
      ? buildTailIndex(parsed, followCursor, this.options.inlineClipBytes, since)
      : undefined;
    const targetItems = Math.max(request.limit, this.options.tailTargetItems ?? DEFAULT_TAIL_TARGET_ITEMS);
    const answerable = evaluated !== undefined && canTailAnswer(evaluated, { kind: "read", request, cursor });
    if (answerable && evaluated.index.unresolvedToolKeys.size === 0 && evaluated.safeCount >= targetItems) {
      return { evaluated, decision: "ready" };
    }
    return { evaluated, decision: !atCap ? "more" : answerable ? "ready" : "need-full" };
  }

  private async buildFull(
    sessionId: string,
    mask: TextMask,
    since: number | undefined,
    boundMs?: number,
  ): Promise<SessionState | undefined> {
    return await this.retryOnStale(async () => {
      const index = new ClaudeSessionIndex(this.options.inlineClipBytes, false);
      index.queue = new ClaudeQueueTracker(since);
      let result;
      try {
        result = await readClaudeSessionForward({
          claudeHome: this.options.claudeHome,
          sessionId,
          stepRecords: this.options.recordPageLimit ?? FORWARD_STEP_RECORDS,
          ...(this.options.fileSystem === undefined ? {} : { fileSystem: this.options.fileSystem }),
          onRecord: (rawRecord, nextOffset) => {
            index.apply(parseClaudeRecord(rawRecord, this.options.inlineClipBytes, mask, boundMs), nextOffset);
          },
        });
      } catch (error: unknown) {
        if (error instanceof ClaudeFileReaderError && error.code === "not-found") {
          return undefined;
        }
        throw error;
      }
      const state = this.makeState(sessionId, index, result.followCursor, result.heldBytes, since, false, true);
      await this.resolveStoredOutputs(sessionId, state, mask);
      this.reportIndexed(sessionId, index);
      return state;
    });
  }

  private async buildPermissionOnly(sessionId: string): Promise<SessionState | undefined> {
    return await this.retryOnStale(async () => {
      const parsed: ParsedRecord[] = [];
      let followCursor: FollowCursor | undefined;
      let heldBytes = 0;
      let beforeCursor: Awaited<ReturnType<typeof readClaudeSessionBackwards>>["beforeCursor"] | undefined;
      for (;;) {
        const page = await this.readBackwardsPage(sessionId, 200, beforeCursor);
        if (page === undefined) {
          return undefined;
        }
        if (followCursor === undefined) heldBytes = page.heldBytes;
        followCursor ??= page.followCursor;
        parsed.push(...indexRecords(page.records, this.options.inlineClipBytes, undefined));
        if (page.reachedStart || parsed.some((record) => record.permissionMode !== undefined)) {
          break;
        }
        beforeCursor = page.beforeCursor;
      }
      const index = new ClaudeSessionIndex(this.options.inlineClipBytes, true);
      applyAll(index, parsed.reverse(), followCursor.offset);
      return this.makeState(sessionId, index, followCursor, heldBytes, undefined, true, false);
    });
  }

  private reportIndexed(sessionId: string, index: ClaudeSessionIndex): void {
    this.options.onDiagnostic(`claude transcript ${sessionId}: indexed ${index.items.length} items; ${describeDrops(index.drops)}`);
    index.sentIdCounts.report(this.options.onDiagnostic, `claude transcript ${sessionId}`);
  }

  private makeState(
    sessionId: string,
    index: ClaudeSessionIndex,
    followCursor: FollowCursor,
    heldBytes: number,
    since: number | undefined,
    permissionOnly: boolean,
    complete: boolean,
    safeFromOffset = 0,
  ): SessionState {
    return {
      queueSince: since,
      permissionOnly,
      complete,
      safeFromOffset,
      index,
      device: followCursor.device,
      inode: followCursor.inode,
      followCursor,
      heldBytes,
      toolResults: new ClaudeToolResults({
        claudeHome: this.options.claudeHome,
        sessionId,
        ...(this.options.toolResultsFileSystem === undefined ? {} : { fileSystem: this.options.toolResultsFileSystem }),
      }),
      lastReadAt: this.now(),
    };
  }

  private async follow<Fallback>(
    sessionId: string,
    state: SessionState,
    mask: TextMask | undefined,
    onStale: () => Promise<Fallback>,
  ): Promise<SessionState | Fallback> {
    let result: ReadClaudeSessionAfterResult;
    try {
      result = await readClaudeSessionAfter({
        claudeHome: this.options.claudeHome,
        sessionId,
        cursor: state.followCursor,
        ...(this.options.fileSystem === undefined ? {} : { fileSystem: this.options.fileSystem }),
      });
    } catch (error: unknown) {
      if (error instanceof ClaudeFileReaderError && (error.code === "cursor-stale" || error.code === "not-found")) {
        return await onStale();
      }
      throw refusalFor(error);
    }
    const kindsBefore = new Set(state.index.drops.keys());
    const parsed = result.records.map((record) => parseClaudeRecord(record, this.options.inlineClipBytes, mask));
    applyAll(state.index, parsed, result.cursor.offset);
    state.followCursor = result.cursor;
    state.heldBytes = result.heldBytes;
    if (state.queueRecord !== undefined && !state.permissionOnly && mask !== undefined && state.index.queue === state.queueRecord.tracker) {
      state.queueRecord.endOffset = result.cursor.offset;
    }
    if (mask !== undefined) await this.resolveStoredOutputs(sessionId, state, mask);
    if (!state.complete) return state;
    const newKinds = new Map([...state.index.drops].filter(([kind]) => !kindsBefore.has(kind)));
    if (newKinds.size > 0) {
      this.options.onDiagnostic(`claude transcript ${sessionId}: new dropped kinds; ${describeDrops(newKinds)}`);
    }
    state.index.sentIdCounts.report(this.options.onDiagnostic, `claude transcript ${sessionId}`);
    return state;
  }

  private async resolveStoredOutputs(sessionId: string, state: SessionState, mask: TextMask): Promise<void> {
    const pending = state.index.pendingStored.splice(0);
    let resolvedCount = 0;
    for (const { item, storedPath } of pending) {
      const stored = await state.toolResults.read(storedPath);
      resolvedCount += 1;
      if (resolvedCount % STORED_OUTPUT_YIELD_STEP === 0) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
      if (stored.kind === "read") {
        item.text = clipText(mask(stored.text), this.options.inlineClipBytes);
        continue;
      }
      item.text = { text: mask(stored.kind === "outside" ? OUTSIDE_TEXT : UNREADABLE_TEXT), totalBytes: 0 };
      this.options.onDiagnostic(
        `claude transcript ${sessionId}: refused a stored tool output (${stored.kind === "outside" ? "outside the session's tool-results directory" : "unreadable"})`,
      );
    }
  }
}

function staleCursorError(): TranscriptReadRefusal {
  return new TranscriptReadRefusal("cursor-stale", "the Claude session file changed under the cursor");
}

function cursorMinOffset(cursor: PositionCursor): number {
  return Math.min(
    cursor.from.offset, cursor.watermark,
    cursor.pass?.next.offset ?? Number.POSITIVE_INFINITY, cursor.pass?.watermark ?? Number.POSITIVE_INFINITY,
  );
}

function assertCursorWithin(cursor: PositionCursor, device: string, inode: string, endOffset: number): void {
  const passOut = cursor.pass !== undefined && (cursor.pass.next.offset > endOffset || cursor.pass.watermark > endOffset);
  if (
    cursor.device !== device || cursor.inode !== inode
    || cursor.from.offset > endOffset || cursor.watermark > endOffset || passOut
  ) {
    throw staleCursorError();
  }
}

function cursorBeyondTail(
  request: TranscriptReadRequest, cursor: DecodedCursor | undefined,
  followCursor: FollowCursor, reachedStart: boolean, maxBytes: number,
): boolean {
  if (cursor?.kind !== "position") return false;
  assertCursorWithin(cursor, followCursor.device, followCursor.inode, followCursor.offset);
  const needed = request.direction === "after" ? cursorMinOffset(cursor) : cursor.from.offset;
  return !reachedStart && followCursor.offset - needed > maxBytes;
}

function canTailAnswer(tail: TailView, query: TailQuery): boolean {
  if (tail.index.complete) return true;
  if (tail.index.danglingForkOffset !== -1 || tail.index.unresolvedReconnectParents.size > 0) return false;
  if (query.kind === "item") {
    const item = tail.index.itemById(query.itemId);
    return item !== undefined && item.position.offset >= tail.safeFromOffset && item.kind === "tool" && item.output !== undefined;
  }
  const { request, cursor } = query;
  const safeIndex = tail.index.firstIndexAtOrAfter({ offset: tail.safeFromOffset, sub: 0 });
  if (cursor === undefined) return tail.index.items.length - safeIndex >= request.limit;
  if (cursor.kind === "empty") return false;
  assertCursorWithin(cursor, tail.device, tail.inode, tail.index.endOffset);
  if (request.direction === "before") {
    if (cursor.from.offset < tail.safeFromOffset) return false;
    return tail.index.firstIndexAtOrAfter(CURSOR_CODEC.startOf(tail, cursor).from) - safeIndex >= request.limit;
  }
  if (cursorMinOffset(cursor) < tail.safeFromOffset) return false;
  return tail.index.unresolvedFollowAt < CURSOR_CODEC.startOf(tail, cursor).watermark;
}

// Keeps the oldest read record as the check and parent anchor so tail cursors match a full index.
function buildTailIndex(
  newestFirst: readonly ParsedRecord[], followCursor: FollowCursor, clipBytes: number, since: number | undefined,
): TailEvaluation | undefined {
  const [anchor, ...applied] = [...newestFirst].reverse();
  const baseCheck = anchor!.digest.slice(0, EMPTY_CHECK.length);
  const index = new ClaudeSessionIndex(clipBytes, false, applied[0]!.startOffset, baseCheck);
  index.queue = new ClaudeQueueTracker(since);
  if (anchor!.uuid !== undefined) index.seenUuids.add(anchor!.uuid);
  applyAll(index, applied, followCursor.offset);
  if (index.firstCleanOffset === undefined) return undefined;
  const safeIndex = index.firstIndexAtOrAfter({ offset: index.firstCleanOffset, sub: 0 });
  return {
    index, safeFromOffset: index.firstCleanOffset,
    device: followCursor.device, inode: followCursor.inode, safeCount: index.items.length - safeIndex,
  };
}

function awaitWithAbort<Result>(promise: Promise<Result>, signal: AbortSignal | undefined): Promise<Result> {
  if (signal === undefined) {
    return promise;
  }
  signal.throwIfAborted();
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => {
      reject(signal.reason instanceof Error ? signal.reason : new Error(String(signal.reason)));
    };
    signal.addEventListener("abort", onAbort, { once: true });
  });
  return Promise.race([promise, aborted]).finally(() => {
    if (onAbort !== undefined) {
      signal.removeEventListener("abort", onAbort);
    }
  });
}

type ClaudeHomeSource = "config" | "environment" | "default";

/**
 * The Claude home: the config key, then the CLAUDE_CONFIG_DIR the connector inherited (Claude Code
 * keeps its sessions there when it is set), then `<home>/.claude`, as resolveCodexHome does for Codex.
 */
export function resolveClaudeHome(
  configured: string | undefined,
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
): Readonly<{ path: string; source: ClaudeHomeSource }> {
  if (configured !== undefined) {
    return { path: configured, source: "config" };
  }
  const inherited = environment.CLAUDE_CONFIG_DIR;
  if (inherited !== undefined && inherited.length > 0) {
    return { path: inherited, source: "environment" };
  }
  return { path: join(homeDirectory, DEFAULT_CLAUDE_HOME_RELATIVE_PATH), source: "default" };
}

/** The Claude reader from the connector.transcript config keys, with its home from resolveClaudeHome. */
export function claudeTranscriptReaderFromConfig(
  transcript: Readonly<{ claudeHome?: string | undefined; inlineClipBytes: number; replyFrameBytes?: number }>,
  homeDirectory: string,
  onDiagnostic: (message: string) => void,
  openMask: OpenMask,
  environment: NodeJS.ProcessEnv = process.env,
  processStartedAt?: (sessionId: string) => Promise<number | undefined>,
): ClaudeTranscriptReader {
  return new ClaudeTranscriptReader({
    ...(processStartedAt === undefined ? {} : { processStartedAt }),
    claudeHome: resolveClaudeHome(transcript.claudeHome, environment, homeDirectory).path,
    inlineClipBytes: transcript.inlineClipBytes,
    ...(transcript.replyFrameBytes === undefined ? {} : { replyFrameBytes: transcript.replyFrameBytes }),
    onDiagnostic,
    openMask,
  });
}

/** A reader of live readings alone: the only text it returns is an API error's, masked. */
export function claudePermissionModeReaderFromConfig(
  transcript: Parameters<typeof claudeTranscriptReaderFromConfig>[0],
  homeDirectory: string,
  onDiagnostic: (message: string) => void,
): Readonly<{ readLive: ClaudeTranscriptReader["readLive"] }> {
  const reader = claudeTranscriptReaderFromConfig(transcript, homeDirectory, onDiagnostic, transcriptMask([]));
  return { readLive: reader.readLive.bind(reader) };
}

function applyAll(index: ClaudeSessionIndex, records: readonly ParsedRecord[], endOffset: number): void {
  records.forEach((record, recordIndex) => {
    index.apply(record, records[recordIndex + 1]?.startOffset ?? endOffset);
  });
}

function refusalFor(error: unknown): unknown {
  if (error instanceof ClaudeFileReaderError) {
    if (error.code === "cursor-stale" || error.code === "reader-unavailable") {
      return new TranscriptReadRefusal(error.code, error.message);
    }
    // An id of the wrong shape reached the reader; nothing typed describes it, so it answers internal.
    return new Error(error.message);
  }
  return error;
}

function toTranscriptItem(item: IndexedItem): MaskedItem {
  const base = { itemId: item.itemId, recordedAt: item.recordedAt };
  const abandonedStep = item.abandoned ? 1 : 0;
  switch (item.kind) {
    case "divider":
      return { ...base, revision: 0, kind: "divider", reason: item.reason ?? "compaction" };
    case "tool":
      return {
        ...base,
        revision: (item.hasResult ? 1 : 0) + abandonedStep,
        kind: "tool",
        toolName: item.toolName,
        inputSummary: item.inputSummary,
        text: item.text?.text ?? null,
        clip: clipOf(item.text),
        abandoned: item.abandoned,
        ...(item.failed === true ? { failed: item.failed } : {}),
      };
    case "agent":
    case "you":
      return {
        ...base,
        revision: Math.max(0, item.blocks - 1) + abandonedStep,
        kind: item.kind,
        text: item.text?.text ?? NO_TEXT,
        clip: clipOf(item.text),
        abandoned: item.abandoned,
        ...(item.sentIds.length === 0 ? {} : { sentIds: item.sentIds }),
        ...(item.canceled === true ? { canceled: item.canceled } : {}),
      };
  }
}

const MERGED_BLOCK_SEPARATOR = "\n\n";

// Each part is a prefix of its full text, so the shown text stays a prefix of the full merged reply.
function appendClipped(base: ClippedText | null, addition: ClippedText, clipBytes: number): ClippedText {
  if (base === null) {
    return addition;
  }
  const totalBytes = base.totalBytes + Buffer.byteLength(MERGED_BLOCK_SEPARATOR, "utf8") + addition.totalBytes;
  if (Buffer.byteLength(base.text, "utf8") < base.totalBytes) {
    return { text: base.text, totalBytes };
  }
  return { text: clipText(`${base.text}${MERGED_BLOCK_SEPARATOR}${addition.text}` as MaskedText, clipBytes).text, totalBytes };
}

/** Maps one raw line to what the index needs. It never throws: a line it cannot use is a counted drop. */
function parseClaudeRecord(raw: ClaudeRawRecord, clipBytes: number, mask: TextMask | undefined, boundMs?: number): ParsedRecord {
  const base = {
    startOffset: raw.startOffset, digest: createHash("sha256").update(raw.raw).digest("hex"),
    ...(boundMs === undefined && mask !== undefined && raw.raw.includes('"queue-operation"') ? { queueLine: raw.raw } : {}),
  };
  let record: unknown;
  try {
    record = JSON.parse(raw.raw);
  } catch {
    record = undefined;
  }
  if (!isRecord(record)) {
    return { ...base, permissionMode: null, turn: null, uuid: undefined, parentKey: undefined, recordedAt: null, body: { kind: "none" }, drops: ["unparseable"], sentIdProblems: [] };
  }
  const recordedAt = recordedAtOf(record.timestamp);
  if (boundMs !== undefined && !withinTimeBound(recordedAt, boundMs)) {
    return { ...base, permissionMode: null, turn: null, uuid: undefined, parentKey: undefined, recordedAt: null, body: { kind: "none" }, drops: [], sentIdProblems: [] };
  }
  const shared = {
    ...base,
    uuid: stringField(record, "uuid"),
    parentKey: stringField(record, "parentUuid") ?? stringField(record, "logicalParentUuid"),
    recordedAt,
  };
  const drops: string[] = [];
  const problems: string[] = [];
  const body: ParsedBody = mask === undefined
    ? { kind: "none" }
    : record.isSidechain === true ? dropAs(drops, "sidechain") : bodyOf(record, clipBytes, drops, problems, mask);
  const turn = turnFromClaudeRecord(record);
  const workedAt = workFromClaudeRecord(record);
  return {
    ...shared, body, drops, sentIdProblems: problems,
    ...(turn === undefined ? {} : { turn }),
    ...(workedAt === undefined ? {} : { workedAt }),
    ...(isPermissionModeRecord("claude", record) ? { permissionMode: permissionModeFromRecord("claude", record) ?? null } : {}),
  };
}

function dropAs(drops: string[], kind: string): ParsedBody {
  drops.push(kind);
  return { kind: "none" };
}

function bodyOf(record: Record<string, unknown>, clipBytes: number, drops: string[], problems: string[], mask: TextMask): ParsedBody {
  const type = record.type;
  switch (type) {
    case "user":
      return userBody(record, clipBytes, drops, problems, mask);
    case "assistant":
      return assistantBody(record, clipBytes, drops, mask);
    case "system":
      return record.subtype === "compact_boundary" ? { kind: "compaction" } : dropAs(drops, kindName("system:", record.subtype));
    case "attachment":
      return attachmentBody(record, clipBytes, drops, problems, mask);
    case "queue-operation":
      return queueBody(record, clipBytes, drops, problems, mask);
    default:
      return dropAs(drops, typeof type === "string" && KNOWN_RECORD_TYPES.has(type) ? type : kindName("unknown:", type));
  }
}

/** `popAll` is Claude taking messages back out of its queue unsent; only one that names its send is shown. */
function queueBody(record: Record<string, unknown>, clipBytes: number, drops: string[], problems: string[], mask: TextMask): ParsedBody {
  if (record.operation !== "popAll") return dropAs(drops, "queue-operation");
  const body = promptBody(record, record.content, false, clipBytes, drops, problems, mask);
  if (body.kind !== "prompt") return body;
  return body.sentIds.length === 0 ? dropAs(drops, "queue-operation") : { ...body, canceled: true };
}

function userBody(record: Record<string, unknown>, clipBytes: number, drops: string[], problems: string[], mask: TextMask): ParsedBody {
  const content = isRecord(record.message) ? record.message.content : undefined;
  if (Array.isArray(content) && content.some((block) => isRecord(block) && block.type === "tool_result")) {
    return toolResultsBody(record, content, clipBytes, drops, mask);
  }
  if (record.isCompactSummary === true) {
    return dropAs(drops, record.isMeta === true ? "meta" : "compact-summary");
  }
  const hiddenAs = record.isMeta === true ? "meta" : record.isVisibleInTranscriptOnly === true ? "transcript-only" : undefined;
  const body = promptBody(record, content, true, clipBytes, drops, problems, mask, hiddenAs);
  if (typeof content !== "string") return body;
  if (isCommandRecord(content, "reconnect-tools")) return { kind: "reconnect-sent" };
  return commandOutput(content) === AGENT_COMMANDS["reconnect-tools"].success ? { kind: "reconnect-done" } : body;
}

function attachmentBody(record: Record<string, unknown>, clipBytes: number, drops: string[], problems: string[], mask: TextMask): ParsedBody {
  const attachment = isRecord(record.attachment) ? record.attachment : {};
  const origin = isRecord(attachment.origin) ? attachment.origin : undefined;
  const kind = kindName("attachment:", attachment.type);
  // A prompt typed while the agent works is recorded only as this attachment, never as a user record.
  if (attachment.type === "queued_command" && origin?.kind !== "task-notification") {
    const typed = origin?.kind === "human" && attachment.isMeta !== true;
    return promptBody(record, attachment.prompt, false, clipBytes, drops, problems, mask, typed ? undefined : kind);
  }
  return dropAs(drops, kind);
}

/** `hiddenAs` names the drop of a record that Claude Code itself keeps out of its chat. */
function promptBody(
  record: Record<string, unknown>,
  content: unknown,
  forkable: boolean,
  clipBytes: number,
  drops: string[],
  problems: string[],
  mask: TextMask,
  hiddenAs?: string,
): ParsedBody {
  // The chat shows what the operator typed, and a clip could cut a paste wrapper in half.
  const text = mask(unwrapPastes(promptText(content) ?? ""));
  const drop = hiddenAs ?? promptDropOf(text);
  const found = findSentIds(text);
  // A background task's report is not the operator's prompt, and it can quote other prompts.
  if (drop !== "tag:task-notification") {
    problems.push(...sentIdProblems(found, drop === undefined, "claude", record.version));
  }
  return drop === undefined
    ? { kind: "prompt", text: clipText(text, clipBytes), sentIds: found.ids, forkable }
    : dropAs(drops, drop);
}

function promptDropOf(text: string): string | undefined {
  if (text.trim().length === 0) {
    return "empty-prompt";
  }
  if (INTERRUPT_PATTERN.test(text)) {
    return "interrupt";
  }
  const tag = HARNESS_TAG_PATTERN.exec(text)?.[1];
  if (tag !== undefined && HARNESS_TAGS.has(tag)) {
    return `tag:${tag}`;
  }
  return text.trim() === CAIRN_CODEX_SESSION_LINE ? "cairn-session-line" : undefined;
}

function promptText(content: unknown): string | undefined {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return undefined;
  }
  return content.flatMap((block) => {
    if (!isRecord(block)) {
      return [];
    }
    if (block.type === "text" && typeof block.text === "string") {
      return [block.text];
    }
    return block.type === "image" ? ["[image]"] : [];
  }).join("\n");
}

function assistantBody(record: Record<string, unknown>, clipBytes: number, drops: string[], mask: TextMask): ParsedBody {
  const message = isRecord(record.message) ? record.message : {};
  const content = Array.isArray(message.content) ? message.content : [];
  const messageKey = stringField(message, "id") ?? stringField(record, "uuid") ?? `@${String(record.timestamp)}`;
  const blocks: AssistantBlock[] = [];
  for (const block of content) {
    if (!isRecord(block)) {
      drops.push("assistant-block:malformed");
    } else if (block.type === "text" && typeof block.text === "string") {
      blocks.push({ kind: "text", text: clipText(mask(block.text), clipBytes) });
    } else if (isProgressNote(record, block)) {
      blocks.push({ kind: "text", text: clipText(mask(block.thinking.trimEnd()), clipBytes) });
    } else if (block.type === "tool_use" && typeof block.id === "string" && block.id.length > 0) {
      blocks.push({
        kind: "tool",
        toolKey: block.id,
        toolName: typeof block.name === "string" && block.name.length > 0 ? boundedLine(mask(block.name)) : mask("unknown"),
        inputSummary: inputSummaryOf(block.input, INPUT_SUMMARY_FIELDS, mask),
      });
    } else {
      drops.push(kindName("assistant-block:", block.type));
    }
  }
  return blocks.length === 0 ? { kind: "none" } : { kind: "assistant", messageKey, blocks };
}

// Under the `updates` thinking display, Claude Code stores the notes it prints between tool calls as
// thinking blocks with text, and the model's own thinking as empty ones (CAI-3173).
function isProgressNote(record: Record<string, unknown>, block: Record<string, unknown>): block is Record<string, unknown> & { thinking: string } {
  return record.thinkingDisplay === "updates" && block.type === "thinking" && typeof block.thinking === "string" && block.thinking.trim().length > 0;
}

function toolResultsBody(
  record: Record<string, unknown>,
  content: readonly unknown[],
  clipBytes: number,
  drops: string[],
  mask: TextMask,
): ParsedBody {
  const results: ToolResult[] = [];
  const structured = isRecord(record.toolUseResult) ? stringField(record.toolUseResult, "persistedOutputPath") : undefined;
  for (const block of content) {
    if (!isRecord(block) || block.type !== "tool_result" || typeof block.tool_use_id !== "string") {
      drops.push("tool-result-extra");
      continue;
    }
    const text = toolResultText(block.content);
    const storedPath = structured
      ?? PERSISTED_OUTPUT_PATTERN.exec(text)?.[1]
      ?? MCP_SAVED_OUTPUT_PATTERN.exec(text)?.[1];
    results.push({ toolKey: block.tool_use_id, text: clipText(mask(text), clipBytes), failed: block.is_error === true, storedPath });
  }
  return { kind: "results", results };
}

/** The text of the first tool_result for toolKey in a raw user record, as toolResultsBody reads it. */
function toolResultTextFor(raw: string, toolKey: string): string | undefined {
  let record: unknown;
  try {
    record = JSON.parse(raw);
  } catch {
    return undefined;
  }
  const content = isRecord(record) && isRecord(record.message) ? record.message.content : undefined;
  const blocks: readonly unknown[] = Array.isArray(content) ? content : [];
  const block = blocks.find((candidate) => isRecord(candidate) && candidate.type === "tool_result" && candidate.tool_use_id === toolKey);
  return isRecord(block) ? toolResultText(block.content) : undefined;
}

function toolResultText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  return content.flatMap((part) => {
    if (isRecord(part) && part.type === "text" && typeof part.text === "string") {
      return [part.text];
    }
    return isRecord(part) && part.type === "image" ? ["[image]"] : [];
  }).join("\n");
}
