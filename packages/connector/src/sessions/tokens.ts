import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { SessionTokens, SessionTokensQuery } from "@cairn/contract/fleet";
import { claudeSessionFile, isMissing } from "./claude.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-([0-9a-f])[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const CLAUDE_SUBAGENT_FILE_PATTERN = /^agent-.+\.jsonl$/u;
const READ_BYTES = 256 * 1024;
const NEWLINE_BYTE = 0x0a;

/** Counts each session's tokens, one session after the other, until `stopped` says that time is up. */
export type SessionTokensReader = (sessions: readonly SessionTokensQuery[], stopped: () => boolean) => Promise<readonly SessionTokens[]>;

type Counts = Readonly<{ newInput: number; cachedInput: number; output: number }>;
type Use = Readonly<{ atMs: number; counts: Counts }>;
type Span = Readonly<{ fromMs: number; toMs: number }>;
type Gap = Extract<SessionTokens, { state: "not-counted" }>["reason"];

const NO_TOKENS: Counts = { newInput: 0, cachedInput: 0, output: 0 };

/** Carries only the reason: a message could hold a path or a line of the conversation. */
class NotCounted extends Error {
  public readonly reason: Gap;

  public constructor(reason: Gap) {
    super(reason);
    this.reason = reason;
  }
}

function combine(left: Counts, right: Counts, sign: 1 | -1): Counts {
  return {
    newInput: left.newInput + sign * right.newInput,
    cachedInput: left.cachedInput + sign * right.cachedInput,
    output: left.output + sign * right.output,
  };
}

function isZero(counts: Counts): boolean {
  return counts.newInput === 0 && counts.cachedInput === 0 && counts.output === 0;
}

function hasNegative(counts: Counts): boolean {
  return Math.min(counts.newInput, counts.cachedInput, counts.output) < 0;
}

function object(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function tokenCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) throw new NotCounted("file-unreadable");
  return value;
}

function timeOf(record: Readonly<Record<string, unknown>>): number {
  const atMs = typeof record.timestamp === "string" ? Date.parse(record.timestamp) : Number.NaN;
  if (!Number.isFinite(atMs)) throw new NotCounted("file-unreadable");
  return atMs;
}

type FileRead = Readonly<{ writtenAtMs: number; cutOff: boolean }>;

/**
 * Hands over each record whose line holds the marker, oldest first.
 * The chat's page reader goes backwards and node's readline splits on U+2028, which JSON may hold.
 */
async function readRecords(path: string, marker: string, stopped: () => boolean,
  take: (record: Readonly<Record<string, unknown>>) => void): Promise<FileRead> {
  let cutOff = false;
  const takeLine = (line: Buffer, ended: boolean): void => {
    if (!line.includes(marker)) return;
    let record: unknown;
    try {
      record = JSON.parse(line.toString("utf8"));
    } catch (error: unknown) {
      if (!(error instanceof SyntaxError)) throw error;
      // Only the last line may be half written, and its use is then missing from the count.
      if (ended) throw new NotCounted("file-unreadable");
      cutOff = true;
      return;
    }
    const fields = object(record);
    if (fields !== undefined) take(fields);
  };
  // A link or a pipe under a session's name is not its file, and opening a pipe would wait for a writer.
  if (!(await lstat(path)).isFile()) throw new NotCounted("file-unreadable");
  const handle = await open(path, "r");
  try {
    const { size, mtimeMs } = await handle.stat();
    let held: Buffer[] = [];
    // Bounded by the size at the start, so a session that still writes cannot keep the read going.
    for (let position = 0; position < size;) {
      if (stopped()) throw new NotCounted("not-reached");
      const { buffer, bytesRead } = await handle.read(Buffer.allocUnsafe(Math.min(READ_BYTES, size - position)), { position });
      if (bytesRead === 0) throw new NotCounted("file-unreadable");
      position += bytesRead;
      let start = 0;
      for (let end = buffer.indexOf(NEWLINE_BYTE); end !== -1 && end < bytesRead; end = buffer.indexOf(NEWLINE_BYTE, start)) {
        takeLine(Buffer.concat([...held, buffer.subarray(start, end)]), true);
        held = [];
        start = end + 1;
      }
      held.push(buffer.subarray(start, bytesRead));
    }
    takeLine(Buffer.concat(held), false);
    return { writtenAtMs: mtimeMs, cutOff };
  } finally {
    await handle.close();
  }
}

type ClaudeFile = FileRead & Readonly<{ messages: ReadonlyMap<string, Use> }>;

async function readClaudeFile(path: string, stopped: () => boolean): Promise<ClaudeFile> {
  const messages = new Map<string, Use>();
  const file = await readRecords(path, '"usage"', stopped, (record) => {
    const message = object(record.message);
    const usage = object(message?.usage);
    if (record.type !== "assistant" || usage === undefined) return;
    if (typeof message?.id !== "string") throw new NotCounted("file-unreadable");
    const counts = {
      newInput: tokenCount(usage.input_tokens) + tokenCount(usage.cache_creation_input_tokens),
      cachedInput: tokenCount(usage.cache_read_input_tokens),
      output: tokenCount(usage.output_tokens),
    };
    // Claude Code's own notices, such as an API error, carry a usage of zeros and used nothing.
    if (!isZero(counts)) messages.set(message.id, { atMs: timeOf(record), counts });
  });
  return { ...file, messages };
}

/** The sub-agents' files at any depth below the session's folder; `complete` is false when a folder could not be listed. */
async function claudeSubagentFiles(sessionFile: string, stopped: () => boolean): Promise<Readonly<{ paths: readonly string[]; complete: boolean }>> {
  const folders = [join(sessionFile.slice(0, -".jsonl".length), "subagents")];
  const paths: string[] = [];
  let complete = true;
  for (const folder of folders) {
    if (stopped()) throw new NotCounted("not-reached");
    const entries = await readdir(folder, { withFileTypes: true }).catch((error: unknown) => isMissing(error) ? [] : undefined);
    if (entries === undefined) complete = false;
    for (const entry of entries ?? []) {
      if (CLAUDE_SUBAGENT_FILE_PATTERN.test(entry.name)) paths.push(join(folder, entry.name));
      // A linked folder is no directory here, so the search stays below the session's own.
      else if (entry.isDirectory()) folders.push(join(folder, entry.name));
    }
  }
  return { paths, complete };
}

async function countClaude(claudeHome: string, sessionId: string, spans: readonly Span[], stopped: () => boolean): Promise<SessionTokens> {
  const path = await claudeSessionFile(claudeHome, sessionId, () => {
    if (stopped()) throw new NotCounted("not-reached");
  });
  if (path === undefined) throw new NotCounted("file-missing");
  const main = await readClaudeFile(path, stopped);
  if (main.messages.size === 0) throw new NotCounted(main.cutOff ? "file-unreadable" : "no-use");
  const messages = new Map(main.messages);
  let writtenAtMs = main.writtenAtMs;
  const subagentFiles = await claudeSubagentFiles(path, stopped);
  let partial = main.cutOff || !subagentFiles.complete;
  for (const subagentPath of subagentFiles.paths) {
    try {
      const subagent = await readClaudeFile(subagentPath, stopped);
      for (const [messageId, use] of subagent.messages) messages.set(messageId, use);
      writtenAtMs = Math.max(writtenAtMs, subagent.writtenAtMs);
      partial ||= subagent.cutOff;
    } catch (error: unknown) {
      if (error instanceof NotCounted && error.reason === "not-reached") throw error;
      partial = true;
    }
  }
  let total = NO_TOKENS;
  for (const { atMs, counts } of messages.values()) {
    if (spans.some((span) => atMs >= span.fromMs && atMs < span.toMs)) total = combine(total, counts, 1);
  }
  return { state: "counted", ...total, lastWrittenAt: new Date(writtenAtMs).toISOString(), ...(partial ? { partial: true } : {}) };
}

/** A UUIDv7 starts with its creation time, which names the day folder; never a search of the whole store. */
export async function codexSessionFile(codexHome: string, sessionId: string): Promise<string | undefined> {
  if (UUID_PATTERN.exec(sessionId)?.[1] !== "7") return undefined;
  const startedAt = new Date(Number.parseInt(sessionId.replace("-", "").slice(0, 12), 16));
  for (const offset of [0, -1, 1]) {
    const day = new Date(startedAt.getFullYear(), startedAt.getMonth(), startedAt.getDate() + offset);
    const folder = join(codexHome, "sessions", String(day.getFullYear()),
      String(day.getMonth() + 1).padStart(2, "0"), String(day.getDate()).padStart(2, "0"));
    const names = await readdir(folder).catch((error: unknown) => {
      if (isMissing(error)) return [];
      throw error;
    });
    const name = names.find((candidate) => candidate.startsWith("rollout-") && candidate.endsWith(`-${sessionId}.jsonl`));
    if (name !== undefined) return join(folder, name);
  }
  return undefined;
}

/** cached_input_tokens lies inside input_tokens, and reasoning_output_tokens inside output_tokens. */
function codexCounts(usage: Readonly<Record<string, unknown>>): Counts {
  const cachedInput = tokenCount(usage.cached_input_tokens);
  return { newInput: tokenCount(tokenCount(usage.input_tokens) - cachedInput), cachedInput, output: tokenCount(usage.output_tokens) };
}

async function countCodex(codexHome: string, sessionId: string, spans: readonly Span[], stopped: () => boolean): Promise<SessionTokens> {
  const path = await codexSessionFile(codexHome, sessionId);
  if (path === undefined) throw new NotCounted("file-missing");
  let last: Counts | undefined;
  let starts: Counts[] = [];
  let ends: Counts[] = [];
  const { writtenAtMs, cutOff } = await readRecords(path, '"token_count"', stopped, (record) => {
    const payload = object(record.payload);
    const info = object(payload?.info);
    const usage = object(info?.total_token_usage);
    if (payload?.type !== "token_count" || usage === undefined) return;
    const running = codexCounts(usage);
    if (isZero(running)) return;
    if (last === undefined) {
      const lastRequest = object(info?.last_token_usage);
      // A sub-agent's file can open with a copy of its parent's running total, which is not its own use.
      const inherited = lastRequest !== undefined && !isZero(combine(running, codexCounts(lastRequest), -1));
      const first = inherited ? running : NO_TOKENS;
      starts = spans.map(() => first);
      ends = spans.map(() => first);
    } else if (hasNegative(combine(running, last, -1))) {
      throw new NotCounted("file-unreadable");
    }
    last = running;
    const atMs = timeOf(record);
    for (const [index, span] of spans.entries()) {
      if (atMs < span.fromMs) starts[index] = running;
      if (atMs < span.toMs) ends[index] = running;
    }
  });
  if (last === undefined) throw new NotCounted(cutOff ? "file-unreadable" : "no-use");
  const total = ends.reduce((sum, end, index) => combine(sum, combine(end, starts[index]!, -1), 1), NO_TOKENS);
  return { state: "counted", ...total, lastWrittenAt: new Date(writtenAtMs).toISOString(), ...(cutOff ? { partial: true } : {}) };
}

export function createSessionTokensReader(homes: Readonly<{ claudeHome: string; codexHome: string }>): SessionTokensReader {
  const count = async (query: SessionTokensQuery, stopped: () => boolean): Promise<SessionTokens> => {
    if (query.kind !== "claude" && query.kind !== "codex") throw new NotCounted("no-reader");
    if (stopped()) throw new NotCounted("not-reached");
    const sessionId = query.sessionId.toLowerCase();
    // The ID becomes part of a file name, so nothing but a UUID may reach the disk.
    if (!UUID_PATTERN.test(sessionId)) throw new NotCounted("file-missing");
    const spans = query.spans.map((span) => ({ fromMs: Date.parse(span.from), toMs: Date.parse(span.to) }));
    return query.kind === "claude" ? await countClaude(homes.claudeHome, sessionId, spans, stopped)
      : await countCodex(homes.codexHome, sessionId, spans, stopped);
  };
  return async (sessions, stopped) => {
    const answers: SessionTokens[] = [];
    for (const query of sessions) {
      answers.push(await count(query, stopped).catch((error: unknown): SessionTokens => ({
        state: "not-counted",
        reason: error instanceof NotCounted ? error.reason : isMissing(error) ? "file-missing" : "file-unreadable",
      })));
    }
    return answers;
  };
}
