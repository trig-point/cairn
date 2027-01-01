/**
 * Thin Antigravity CLI (`agy`) transcript reader for the `gemini` contract kind: reads
 * `transcript_full.jsonl` (falling back to `transcript.jsonl`) and maps user prompts, assistant
 * text, tool calls with their results, API errors (as assistant text, as the Claude reader shows them),
 * and compaction checkpoints to chat items. Every other record kind, background task messages among
 * them, is skipped with a drop count rather than throwing or dropping the rest of the conversation.
 *
 * A call carries no id: the result of call k (from 0) of the response at step s is the GENERIC record
 * at step s + 1 + k. A RUNNING record is never written again, so it is that call's final result.
 * A call to a tool server is named `call_mcp_tool`, with the server and the tool in its arguments.
 */
import { createHash } from "node:crypto";
import { open, readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { findSentIds, type SentId } from "@cairn/contract";
import { DEFAULT_GEMINI_HOME_RELATIVE_PATH } from "@cairn/contract/config";
import { CAIRN_CODEX_SESSION_LINE } from "../../codex-thread.ts";
import {
  boundedLine, clipText, inputSummaryOf, isRecord, kindName, recordedAtOf, sentIdProblems, stringField, type ClippedText,
} from "../indexed-paging.ts";
import type { MaskedText, OpenMask, TextMask } from "../mask.ts";
import {
  JsonlSessionIndex, JsonlTranscriptReader, type IndexedItem, type JsonlSessionState, type JsonlTranscriptReaderOptions, type ParsedJsonlRecord,
} from "../jsonl-transcript-reader.ts";
import type { ReadJsonlBackwardsResult } from "../jsonl-file-reader.ts";
import type { WaitingQueue } from "../waiting.ts";
import type { TranscriptReadRequest, TranscriptReaderPage } from "../registry.ts";
import { geminiWaiting } from "./waiting.ts";
import {
  GEMINI_VENDOR_LABEL, readGeminiSessionAfter, readGeminiSessionBackwards,
  type GeminiFileSystem, type GeminiRawRecord, type ReadGeminiSessionAfterResult,
} from "./file-reader.ts";

const INPUT_SUMMARY_FIELDS = ["CommandLine", "Path", "query", "Prompt", "ToolName", "Action"] as const;
// The lines agy puts before a result's own text.
const RESULT_HEADER_PATTERN = /^Created At: [^\n]*(?:\n|$)(?:Completed At: [^\n]*(?:\n|$))?/u;

const FAILED_STATUSES: ReadonlySet<unknown> = new Set(["ERROR", "INVALID", "CANCELED"]);
const CHECK_LOG_TAIL_BYTES = 65_536;

async function readSetupCheckError(path: string, onDiagnostic: (message: string) => void): Promise<Readonly<{ status: number; code: string }> | undefined> {
  try {
    const file = await open(path, "r");
    try {
      const size = (await file.stat()).size;
      const start = Math.max(0, size - CHECK_LOG_TAIL_BYTES);
      const bytes = Buffer.alloc(size - start);
      const { bytesRead } = await file.read(bytes, 0, bytes.length, start);
      const lines = bytes.subarray(0, bytesRead).toString("utf8").split("\n");
      if (start > 0) lines.shift();
      lines.pop();
      for (const line of lines.reverse()) {
        const match = /\bError (\d{3}), [^\n]*?(\{.*\}), Status: (\d{3})\b/u.exec(line);
        if (match === null || match[1] !== match[3]) continue;
        let body: unknown;
        try { body = JSON.parse(match[2]!); } catch (error) {
          if (!(error instanceof SyntaxError)) throw error;
          onDiagnostic(`The Gemini check log contains malformed JSON: ${error.name}.`);
          continue;
        }
        const failure = isRecord(body) && isRecord(body.error) ? body.error : undefined;
        const code = failure === undefined ? undefined : stringField(failure, "code") ?? stringField(failure, "status");
        const status = Number(match[1]);
        if (status >= 400 && status <= 599 && code !== undefined && /^[a-zA-Z][a-zA-Z0-9_]{0,63}$/u.test(code)) return { status, code };
      }
    } finally { await file.close(); }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") onDiagnostic(`The Gemini check log could not be read: ${(error as NodeJS.ErrnoException).code}.`);
  }
  return undefined;
}

type ToolCall = Readonly<{ callNumber: number; toolName: MaskedText; inputSummary: MaskedText }>;
type ParsedBody =
  | Readonly<{ kind: "you"; text: ClippedText; sentIds: readonly SentId[] }>
  | Readonly<{ kind: "response"; text: ClippedText | undefined; calls: readonly ToolCall[] }>
  | Readonly<{ kind: "result"; text: ClippedText; failed: boolean }>
  | Readonly<{ kind: "compaction" }>
  | Readonly<{ kind: "none" }>;
type ParsedRecord = ParsedJsonlRecord & Readonly<{ stepKey: string; stepIndex: number | undefined; body: ParsedBody }>;
class GeminiSessionIndex extends JsonlSessionIndex<ParsedRecord> {
  private readonly toolByResultStep = new Map<number, IndexedItem>();

  protected applyBody(record: ParsedRecord): void {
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
        this.setResult(record, record.stepIndex === undefined ? undefined : this.toolByResultStep.get(record.stepIndex), body.text, body.failed);
        break;
      case "none":
        break;
    }
  }
}

type GeminiTranscriptReaderOptions = JsonlTranscriptReaderOptions & Readonly<{
  geminiHome: string; fileSystem?: GeminiFileSystem;
  setupCheckLog?: (sessionId: string) => string | undefined;
  /** When this reader began to remember take-backs; now where not given. */
  keptSince?: number;
  /** When the conversation's agy started; absent or unknown, nothing is said to wait. */
  processStartedAt?: (sessionId: string) => number | undefined | Promise<number | undefined>;
}>;
type SessionState = JsonlSessionState<GeminiSessionIndex>;

export class GeminiTranscriptReader extends JsonlTranscriptReader<ParsedRecord, GeminiSessionIndex> {
  private readonly options: GeminiTranscriptReaderOptions;
  private readonly takenBack = new Map<string, ReadonlySet<string>>();
  private history: Readonly<{ size: number; mtimeMs: number; text: string }> | undefined;
  /** What was taken back is kept in memory only, so from here on. */
  private readonly keptSince: number;

  public constructor(options: GeminiTranscriptReaderOptions) {
    super(options, { label: GEMINI_VENDOR_LABEL, cursorPrefix: "g1" });
    this.options = options;
    this.keptSince = options.keptSince ?? Date.now();
  }

  public override async read(request: TranscriptReadRequest): Promise<TranscriptReaderPage> {
    const page = await super.read(request);
    if (request.direction !== "before" || request.cursor !== undefined) return page;
    const logPath = this.options.setupCheckLog?.(request.sessionId);
    const providerError = logPath === undefined ? undefined : await readSetupCheckError(logPath, this.options.onDiagnostic);
    return providerError === undefined ? page : { ...page, providerError };
  }

  protected override async newestPart(sessionId: string, state: SessionState): Promise<Readonly<{ waiting?: readonly (string | undefined)[] }>> {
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
      return await this.withSession(sessionId, async (state) => {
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

  protected createIndex(): GeminiSessionIndex { return new GeminiSessionIndex(); }

  protected parse(record: GeminiRawRecord, mask: TextMask): ParsedRecord {
    return parseGeminiRecord(record, this.options.inlineClipBytes, mask);
  }

  protected fullResultOf(raw: string, _itemId: string, mask: TextMask): Promise<MaskedText> {
    // The reread matched the index's check, so the line is the object that was indexed.
    return Promise.resolve(mask(resultTextOf(JSON.parse(raw) as Record<string, unknown>)));
  }

  protected async readBackwards(sessionId: string, cursor: ReadJsonlBackwardsResult["beforeCursor"] | undefined, limit: number): Promise<ReadJsonlBackwardsResult> {
    return await readGeminiSessionBackwards({
      geminiHome: this.options.geminiHome, sessionId, limit,
      ...(cursor === undefined ? {} : { cursor }),
      ...(this.options.fileSystem === undefined ? {} : { fileSystem: this.options.fileSystem }),
    });
  }

  protected async readAfter(sessionId: string, cursor: ReadGeminiSessionAfterResult["cursor"]): Promise<ReadGeminiSessionAfterResult> {
    return await readGeminiSessionAfter({
      geminiHome: this.options.geminiHome, sessionId, cursor,
      ...(this.options.fileSystem === undefined ? {} : { fileSystem: this.options.fileSystem }),
    });
  }
}

export function geminiTranscriptReaderFromConfig(
  transcript: Readonly<{ geminiHome?: string | undefined; inlineClipBytes: number; replyFrameBytes?: number }>,
  homeDirectory: string,
  onDiagnostic: (message: string) => void,
  openMask: OpenMask,
  processStartedAt?: (sessionId: string) => number | undefined | Promise<number | undefined>,
  setupCheckLog?: (sessionId: string) => string | undefined,
): GeminiTranscriptReader {
  return new GeminiTranscriptReader({
    geminiHome: transcript.geminiHome ?? join(homeDirectory, DEFAULT_GEMINI_HOME_RELATIVE_PATH),
    inlineClipBytes: transcript.inlineClipBytes,
    ...(transcript.replyFrameBytes === undefined ? {} : { replyFrameBytes: transcript.replyFrameBytes }),
    onDiagnostic,
    openMask,
    ...(processStartedAt === undefined ? {} : { processStartedAt }),
    ...(setupCheckLog === undefined ? {} : { setupCheckLog }),
  });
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
  if (record.type === "GENERIC") {
    return { kind: "result", text: clipText(mask(resultTextOf(record)), clipBytes), failed: FAILED_STATUSES.has(record.status) };
  }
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
    const server = serverCallOf(call);
    return [{ callNumber, toolName: boundedLine(mask(server?.name ?? stringField(call, "name") ?? "unknown")),
      inputSummary: server === undefined ? inputSummaryOf(call.args, INPUT_SUMMARY_FIELDS, mask) : serverInputSummary(server.input, mask) }];
  });
}

/** Named `server.tool`, as Codex names it. In `transcript.jsonl` each argument is JSON text, so a name stands in quotes. */
function serverInputSummary(input: unknown, mask: TextMask): MaskedText {
  if (typeof input !== "string") return inputSummaryOf(input, INPUT_SUMMARY_FIELDS, mask);
  try {
    const parsed: unknown = JSON.parse(input);
    return isRecord(parsed) ? inputSummaryOf(parsed, INPUT_SUMMARY_FIELDS, mask) : boundedLine(mask(input));
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    return boundedLine(mask(input));
  }
}

function serverCallOf(call: Record<string, unknown>): Readonly<{ name: string; input: unknown }> | undefined {
  if (call.name !== "call_mcp_tool" || !isRecord(call.args)) return undefined;
  const { args } = call;
  const [server, tool] = ["ServerName", "ToolName"].map((field) => stringField(args, field)?.replace(/^"(.*)"$/u, "$1"));
  return server === undefined || tool === undefined ? undefined : { name: `${server}.${tool}`, input: args.Arguments };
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
