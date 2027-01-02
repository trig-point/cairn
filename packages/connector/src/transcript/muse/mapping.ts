/**
 * Maps the records of Muse's `session.jsonl` to chat items: what the person wrote, what the agent
 * wrote, tool calls (a `!` command included), compactions and failed turns. Everything else is left
 * out and counted. A line is one record, or a frame holding several as JSON text.
 */
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { findSentIds, type SentId } from "@cairn/contract";
import { CAIRN_CODEX_SESSION_LINE } from "../../codex-thread.ts";
import { resolveMuseHome } from "../../muse-session-launch.ts";
import {
  boundedLine, clipText, inputSummaryOf, isRecord, itemIdFor, kindName, recordedAtOf, sentIdProblems, stringField, withinTimeBound,
  type ClippedText,
} from "../indexed-paging.ts";
import {
  JsonlFileReaderError, readJsonlAfter, readJsonlBackwards, type JsonlFileSystem, type JsonlRawRecord,
  type ReadJsonlAfterResult, type ReadJsonlBackwardsResult,
} from "../jsonl-file-reader.ts";
import {
  JsonlSessionIndex, JsonlTranscriptReader, type IndexedItem, type JsonlTranscriptReaderOptions, type ParsedJsonlRecord,
} from "../jsonl-transcript-reader.ts";
import type { MaskedText, TextMask } from "../mask.ts";
import { TranscriptReadRefusal } from "../registry.ts";
import { PERSISTED_OUTPUT_PATTERN, readStoredOutput } from "../stored-output.ts";
import { MUSE_VENDOR_LABEL, openMuseSessionFile } from "./file-reader.ts";

const INPUT_SUMMARY_FIELDS = ["command", "file_path", "path", "pattern", "query", "url", "description"] as const;

/** A result Muse cut in the record: the file its header names, and the line that stands above the output. */
type StoredResult = Readonly<{ path: string | undefined; failure: string | undefined; originalBytes: unknown }>;
type ResultText = Readonly<{ text: string; stored?: StoredResult }>;

type Event =
  | Readonly<{ kind: "you"; key: string; text: ClippedText; sentIds: readonly SentId[] }>
  | Readonly<{ kind: "agent"; key: string; text: ClippedText }>
  | Readonly<{ kind: "call"; callId: string; toolName: MaskedText; inputSummary: MaskedText }>
  | Readonly<{ kind: "result"; callId: string; text: ClippedText; stored?: StoredResult | undefined }>
  | Readonly<{ kind: "compaction"; key: string }>;
type ParsedRecord = ParsedJsonlRecord & Readonly<{ events: readonly Readonly<{ event: Event; recordedAt: string | null }>[] }>;

class MuseSessionIndex extends JsonlSessionIndex<ParsedRecord> {
  private readonly toolByCallId = new Map<string, IndexedItem>();

  protected applyBody(record: ParsedRecord): void {
    record.events.forEach(({ event, recordedAt }, sub) => {
      const at = { ...record, recordedAt };
      if (event.kind === "you") {
        const item = this.addItem(at, sub, "you", `you:${event.key}`, event.text);
        if (item !== undefined) item.sentIds = event.sentIds;
      } else if (event.kind === "agent") {
        this.addItem(at, sub, "agent", `agent:${event.key}`, event.text);
      } else if (event.kind === "compaction") {
        this.addItem(at, sub, "divider", `compaction:${event.key}`, null);
      } else if (event.kind === "call") {
        const item = this.addItem(at, sub, "tool", `tool:${event.callId}`, null, event);
        if (item !== undefined) this.toolByCallId.set(event.callId, item);
      } else {
        this.setResult(at, this.toolByCallId.get(event.callId), event.text);
      }
    });
  }
}

type MuseTranscriptReaderOptions = JsonlTranscriptReaderOptions & Readonly<{ museHome: string; fileSystem?: JsonlFileSystem }>;

export class MuseTranscriptReader extends JsonlTranscriptReader<ParsedRecord, MuseSessionIndex> {
  private readonly options: MuseTranscriptReaderOptions;
  private readonly folders = new Map<string, string>();

  public constructor(options: MuseTranscriptReaderOptions) {
    super(options, { label: MUSE_VENDOR_LABEL, cursorPrefix: "m1" });
    this.options = options;
  }

  protected createIndex(): MuseSessionIndex { return new MuseSessionIndex(); }

  protected parse(record: JsonlRawRecord, mask: TextMask, boundMs?: number): ParsedRecord {
    return parseMuseLine(record, this.options.inlineClipBytes, mask, boundMs);
  }

  // One line can hold several results, so the item's id picks its own.
  protected async fullResultOf(raw: string, itemId: string, mask: TextMask, sessionId: string): Promise<MaskedText> {
    for (const { event } of parseMuseLine({ startOffset: 0, raw }, Number.MAX_SAFE_INTEGER, mask).events) {
      if (event.kind !== "result" || itemIdFor(`tool:${event.callId}`) !== itemId) continue;
      return event.stored === undefined ? event.text.text : mask(await this.storedResult(sessionId, event.stored));
    }
    throw new TranscriptReadRefusal("output-unavailable", "the Muse record holds no result for that item");
  }

  // Never the preview in its place: that would pass a cut text off as the whole.
  private async storedResult(sessionId: string, { path, failure }: StoredResult): Promise<string> {
    const stored = path === undefined ? undefined : await readStoredOutput(path, this.toolOutputsOf(sessionId));
    if (stored?.kind !== "read") {
      this.options.onDiagnostic(`muse transcript ${sessionId}: refused a stored tool output's full read (${stored?.kind ?? "no path"})`);
      throw new TranscriptReadRefusal("output-unavailable", "the stored output cannot be read");
    }
    return belowFailure(failure, stored.text);
  }

  // `<session folder>/tool-outputs/<one folder>/<file>`; `.spool` holds outputs still being written.
  private toolOutputsOf(sessionId: string): Parameters<typeof readStoredOutput>[1] {
    return async (resolve) => {
      const folder = this.folders.get(sessionId);
      if (folder === undefined) return () => false;
      const outputs = join(await resolve(folder), "tool-outputs");
      return (realFilePath) => dirname(dirname(realFilePath)) === outputs && basename(dirname(realFilePath)) !== ".spool";
    };
  }

  protected async readBackwards(sessionId: string, cursor: ReadJsonlBackwardsResult["beforeCursor"] | undefined, limit: number): Promise<ReadJsonlBackwardsResult> {
    return await readJsonlBackwards({ ...this.fileOptions(sessionId), limit, ...(cursor === undefined ? {} : { cursor }) });
  }

  protected async readAfter(sessionId: string, cursor: ReadJsonlAfterResult["cursor"]): Promise<ReadJsonlAfterResult> {
    return await readJsonlAfter({ ...this.fileOptions(sessionId), cursor });
  }

  private fileOptions(sessionId: string) {
    const { museHome, fileSystem } = this.options;
    return {
      label: MUSE_VENDOR_LABEL,
      homePath: museHome,
      sessionId,
      ...(fileSystem === undefined ? {} : { fileSystem }),
      openSessionFile: (fs: JsonlFileSystem, missingCode: "not-found" | "cursor-stale") =>
        openMuseSessionFile(museHome, sessionId, this.folders, fs, missingCode),
      makeError: (code: JsonlFileReaderError["code"], message: string) => new JsonlFileReaderError(code, message),
    };
  }
}

/** Muse keeps its data where muse-proof.ts looks for it. */
export function museTranscriptReaderFromConfig(
  transcript: Readonly<{ inlineClipBytes: number; replyFrameBytes?: number }>,
  onDiagnostic: (message: string) => void,
  openMask: JsonlTranscriptReaderOptions["openMask"],
): MuseTranscriptReader {
  return new MuseTranscriptReader({
    museHome: resolveMuseHome(),
    inlineClipBytes: transcript.inlineClipBytes,
    ...(transcript.replyFrameBytes === undefined ? {} : { replyFrameBytes: transcript.replyFrameBytes }),
    onDiagnostic,
    openMask,
  });
}

function parseMuseLine(line: Pick<JsonlRawRecord, "raw" | "startOffset">, clipBytes: number, mask: TextMask, boundMs?: number): ParsedRecord {
  const events: Array<ParsedRecord["events"][number]> = [];
  const drops: string[] = [];
  const problems: string[] = [];
  const read = (value: unknown): void => {
    if (!isRecord(value)) { drops.push("non-object"); return; }
    if (Array.isArray(value.children)) {
      for (const child of value.children) read(isRecord(child) ? parsedJson(child.record_json) : undefined);
      return;
    }
    // A retained marker stands where a record was left out of the file.
    if (value.retained_marker !== undefined) { drops.push("retained-marker"); return; }
    const recordedAt = recordedAtOf(typeof value.recorded_at === "number" ? value.recorded_at / 1_000 : null);
    if (boundMs !== undefined && !withinTimeBound(recordedAt, boundMs)) return;
    for (const event of eventsOf(value, clipBytes, drops, problems, mask)) events.push({ event, recordedAt });
  };
  read(parsedJson(line.raw));
  return {
    startOffset: line.startOffset, digest: createHash("sha256").update(line.raw).digest("hex"), recordedAt: null,
    events, drops, sentIdProblems: problems,
  };
}

type Reading = Readonly<{
  payload: Record<string, unknown>;
  clipped: (value: string) => ClippedText;
  drop: (kind: string) => Event[];
  problems: string[];
  mask: TextMask;
}>;

function eventsOf(record: Record<string, unknown>, clipBytes: number, drops: string[], problems: string[], mask: TextMask): Event[] {
  const reading: Reading = {
    payload: isRecord(record.payload) ? record.payload : {},
    clipped: (value) => clipText(mask(value), clipBytes),
    drop: (kind) => { drops.push(kind); return []; },
    problems, mask,
  };
  const type = typeof record.payload_type === "string" ? record.payload_type.replaceAll(".", "_") : record.payload_type;
  if (type === "runtime_user_intent_accepted") return intentEvents(reading);
  if (type === "user_shell_command") return shellCall(reading) ?? reading.drop(kindName("record:", type));
  if (type === "user_shell_result") return shellResult(reading) ?? reading.drop(kindName("record:", type));
  const { payload } = reading;
  const event = type === "runtime_session" && payload.kind === "run" && isRecord(payload.event) ? payload.event : undefined;
  return event === undefined ? reading.drop(kindName("record:", type)) : runEvents(record, event, reading);
}

function intentEvents({ payload, clipped, drop, problems, mask }: Reading): Event[] {
  const text = textOf(payload.model_messages);
  const reason = payload.surface !== "main" ? "intent-surface" : text.trim() === "" ? "empty-prompt"
    : text.trim() === CAIRN_CODEX_SESSION_LINE ? "cairn-session-line" : undefined;
  const found = findSentIds(mask(text));
  problems.push(...sentIdProblems(found, reason === undefined, "muse", undefined));
  return reason === undefined ? [{ kind: "you", key: String(payload.intent_id), text: clipped(text), sentIds: found.ids }] : drop(reason);
}

/** A `!` command's record, or nothing without the ID that pairs it with its result. */
function shellCall({ payload, mask }: Reading): Event[] | undefined {
  const shell = isRecord(payload.record) ? payload.record : {};
  const callId = stringField(shell, "command_id");
  if (callId === undefined) return undefined;
  return [{ kind: "call", callId, toolName: mask("shell"), inputSummary: inputSummaryOf({ command: shell.command_text }, INPUT_SUMMARY_FIELDS, mask) }];
}

function shellResult({ payload, clipped }: Reading): Event[] | undefined {
  const shell = isRecord(payload.record) ? payload.record : {};
  const callId = stringField(shell, "command_id");
  if (callId === undefined) return undefined;
  const output = typeof shell.visible_output === "string" ? shell.visible_output : "";
  return [{ kind: "result", callId, text: clipped(belowFailure(failureOf(shell.exit_code, shell.terminal_state), output)) }];
}

const RUN_EVENTS: ReadonlyMap<unknown, (event: Record<string, unknown>, record: Record<string, unknown>, reading: Reading) => Event[]> = new Map([
  ["started", startedEvents],
  ["assistant_message_committed", replyEvents],
  ["assistant_tool_calls_committed", callEvents],
  ["tool_result_batch_committed", resultEvents],
  ["context_compaction_installed", (_event, record) => [{ kind: "compaction", key: String(record.id) }]],
  ["terminal", terminalEvents],
]);

function runEvents(record: Record<string, unknown>, event: Record<string, unknown>, reading: Reading): Event[] {
  return RUN_EVENTS.get(event.kind)?.(event, record, reading) ?? reading.drop(kindName("event:", event.kind));
}

// A slash command or skill records no intent: its run's start holds what was typed, and the expansion goes to the model.
function startedEvents(event: Record<string, unknown>, _record: Record<string, unknown>, { payload, clipped, drop }: Reading): Event[] {
  const typed = stringField(event, "prompt");
  return typed?.startsWith("/") ? [{ kind: "you", key: String(payload.run_id), text: clipped(typed), sentIds: [] }] : drop("event:started");
}

function replyEvents(event: Record<string, unknown>, _record: Record<string, unknown>, { clipped, drop }: Reading): Event[] {
  const text = stringField(event, "text");
  return text === undefined ? drop("empty-reply") : [{ kind: "agent", key: String(event.message_id), text: clipped(text) }];
}

function callEvents(event: Record<string, unknown>, _record: Record<string, unknown>, { drop, mask }: Reading): Event[] {
  return listOf(event.tool_calls).flatMap((call): Event[] => {
    const callId = stringField(call, "call_id");
    if (callId === undefined) return drop("tool-call:malformed");
    return [{ kind: "call", callId, toolName: boundedLine(mask(stringField(call, "name") ?? "unknown")),
      inputSummary: inputSummaryOf(argumentsOf(call.args), INPUT_SUMMARY_FIELDS, mask) }];
  });
}

function resultEvents(event: Record<string, unknown>, _record: Record<string, unknown>, { clipped, drop }: Reading): Event[] {
  return listOf(event.results).flatMap((result): Event[] => {
    const callId = stringField(result, "tool_call_id");
    if (callId === undefined) return drop("tool-result:malformed");
    const { text, stored } = outputOf(typeof result.text === "string" ? result.text : "");
    return [{ kind: "result", callId, text: stored === undefined ? clipped(text) : cutInRecord(clipped(text), stored), stored }];
  });
}

// Muse's preview can fit the inline limit, and only a clipped row offers the full output.
function cutInRecord({ text }: ClippedText, { originalBytes }: StoredResult): ClippedText {
  const shown = Buffer.byteLength(text, "utf8");
  return { text, totalBytes: typeof originalBytes === "number" && Number.isSafeInteger(originalBytes) && originalBytes > shown ? originalBytes : shown + 1 };
}

function terminalEvents(event: Record<string, unknown>, _record: Record<string, unknown>, { payload, clipped, drop }: Reading): Event[] {
  if (event.terminal !== "failed") return drop("event:terminal");
  const reason = stringField(event, "reason");
  return reason === undefined ? drop("turn:failed-without-reason") : [{ kind: "agent", key: `turn:${String(payload.run_id)}`, text: clipped(reason) }];
}

function parsedJson(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try { return JSON.parse(text); } catch (error: unknown) {
    if (!(error instanceof SyntaxError)) throw error;
    return undefined;
  }
}

function listOf(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.filter(isRecord) : [];
}

function textOf(messages: unknown): string {
  return listOf(messages).flatMap((message) => listOf(message.content))
    .flatMap((part) => (part.kind === "text" && typeof part.text === "string" ? [part.text] : [])).join("\n");
}

/** The model's argument JSON arrives verbatim and may not parse. */
function argumentsOf(args: unknown): unknown {
  const parsed = parsedJson(args);
  return isRecord(parsed) ? parsed : { command: args };
}

/** A command tool's result is an envelope around its output; any other text is the output itself. */
function outputOf(text: string): ResultText {
  const parsed = parsedJson(text);
  if (!isRecord(parsed) || typeof parsed.chunk_id !== "string" || typeof parsed.output !== "string") return { text };
  const failure = failureOf(parsed.exit_code, parsed.terminal_status);
  const shown = belowFailure(failure, parsed.output);
  if (parsed.truncated !== true) return { text: shown };
  return { text: shown, stored: { path: PERSISTED_OUTPUT_PATTERN.exec(parsed.output)?.[1], failure, originalBytes: parsed.original_output_bytes } };
}

/** A command that did not succeed says so above its output, which may be empty. */
function failureOf(exitCode: unknown, status: unknown): string | undefined {
  return typeof exitCode === "number" && exitCode !== 0 ? `Exit code ${String(exitCode)}`
    : typeof status === "string" && status !== "completed" ? `Status: ${status}` : undefined;
}

function belowFailure(failure: string | undefined, output: string): string {
  return failure === undefined ? output : output === "" ? failure : `${failure}\n${output}`;
}
