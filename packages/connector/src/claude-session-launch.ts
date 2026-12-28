import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { agentKindAcceptsEffort, type AgentEffortLevel } from "@cairn/contract";

import type { ClaudeSessionLaunchTarget, ObservedLaunchValues, SessionLaunch } from "./launch-readback.ts";
import { findClaudeSessionPath } from "./transcript/claude/file-reader.ts";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DEFAULT_TAIL_BYTES = 256 * 1024;
// Claude writes this for replies it made up itself, such as an API error turn.
const SYNTHETIC_MODEL = "<synthetic>";

/** Claude Code names a session's project directory after its working directory, every other character a hyphen. */
export function claudeProjectDirectoryName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/gu, "-");
}

/** `since` asks whether the newest answer's request started after that time. */
type FindOptions = Readonly<{ claudeHome: string; search?: typeof findClaudeSessionPath }>;
type ReadOptions = FindOptions & Readonly<{ tailBytes?: number; since?: number }>;

/** The last search for each session that was not in its named folder. */
const searched = new Map<string, Readonly<{ cwd: string; path: string | undefined }>>();

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return false;
  }
}

// An agent that moved folders keeps writing under the first one, so the session ID finds the file then.
async function sessionFilePath(target: ClaudeSessionLaunchTarget, options: FindOptions): Promise<string | undefined> {
  const { claudeHome, search = findClaudeSessionPath } = options;
  if (!SESSION_ID_PATTERN.test(target.sessionId) || target.cwd.length === 0) {
    return undefined;
  }
  const named = join(claudeHome, "projects", claudeProjectDirectoryName(target.cwd), `${target.sessionId}.jsonl`);
  if (await exists(named)) return named;
  const key = `${claudeHome}\u0000${target.sessionId}`;
  const last = searched.get(key);
  // Lists run every few seconds, so a search repeats only for a lost file, or a new folder after an empty one.
  if (last?.path !== undefined && await exists(last.path)) return last.path;
  if (last !== undefined && last.path === undefined && last.cwd === target.cwd) return named;
  const path = await search(claudeHome, target.sessionId);
  searched.set(key, { cwd: target.cwd, path });
  return path ?? named;
}

/**
 * A cheap stand-in for the session file's contents: its size and mtime, "absent" before Claude
 * writes it, and "no-session-file" for a target that can never name one. Undefined when the stat
 * fails another way, so the caller reads again rather than trusting a stale answer.
 */
export async function readClaudeSessionVersion(
  target: ClaudeSessionLaunchTarget,
  options: FindOptions,
): Promise<string | undefined> {
  try {
    const filePath = await sessionFilePath(target, options);
    if (filePath === undefined) {
      return "no-session-file";
    }
    const fileStats = await stat(filePath);
    return `${fileStats.size}:${fileStats.mtimeMs}`;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "absent" : undefined;
  }
}

/**
 * The model and effort on the newest assistant record in the session file's tail. A missing
 * file or a session with no answer yet reads as nothing, so the caller can look again later.
 */
export async function readClaudeSessionLaunch(
  target: ClaudeSessionLaunchTarget,
  options: ReadOptions,
): Promise<SessionLaunch> {
  const filePath = await sessionFilePath(target, options);
  if (filePath === undefined) {
    return {};
  }
  let fileHandle: Awaited<ReturnType<typeof open>>;
  try {
    fileHandle = await open(filePath, "r");
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return {};
    }
    throw error;
  }
  try {
    const { size } = await fileHandle.stat();
    const length = Math.min(size, options.tailBytes ?? DEFAULT_TAIL_BYTES);
    const tail = Buffer.alloc(length);
    await fileHandle.read(tail, 0, length, size - length);
    const lines = tail.toString("utf8").split("\n");
    const launch = newestAssistantLaunch(lines);
    return options.since !== undefined && answeredSince(lines, options.since) ? { ...launch, answeredSince: true } : launch;
  } finally {
    await fileHandle.close();
  }
}

/** Walks back from the last line; the first line of a tail may be cut mid-record and is skipped by the parse. */
export function newestAssistantLaunch(lines: readonly string[]): ObservedLaunchValues {
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const record = parseRecord(lines[index] ?? "");
    // A sidechain record is a subagent's turn, and its model is not the agent's.
    if (record?.type !== "assistant" || record.isSidechain === true) {
      continue;
    }
    const message = record.message as Record<string, unknown> | undefined;
    const model = typeof message?.model === "string" ? message.model : undefined;
    if (model === undefined || model === SYNTHETIC_MODEL || !/^[\x21-\x7e]{1,128}$/u.test(model)) {
      continue;
    }
    const effort = typeof record.effort === "string" && agentKindAcceptsEffort("claude", record.effort)
      ? record.effort as AgentEffortLevel
      : undefined;
    return effort === undefined ? { model } : { model, effort };
  }
  return {};
}

/**
 * Whether an answer's request started after `since`: its first record follows a prompt or tool result
 * written later than that. One already running keeps the effort it began with.
 */
function answeredSince(lines: readonly string[], since: number): boolean {
  const seen = new Set<unknown>();
  let asked = false;
  for (const line of lines) {
    const record = parseRecord(line);
    if (record === undefined || record.isSidechain === true) continue;
    // A prompt queued while Claude works is written as an attachment, not as a user record.
    const queued = record.type === "attachment" && (record.attachment as Record<string, unknown> | undefined)?.type === "queued_command";
    if (record.type === "user" || queued) {
      asked ||= typeof record.timestamp === "string" && Date.parse(record.timestamp) > since;
    } else if (record.type === "assistant") {
      const message = record.message as Record<string, unknown> | undefined;
      if (message?.model === SYNTHETIC_MODEL) continue;
      const id = message?.id ?? record.requestId;
      if (!seen.has(id) && asked) return true;
      seen.add(id);
    }
  }
  return false;
}

function parseRecord(line: string): Record<string, unknown> | undefined {
  if (!line.startsWith("{")) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(line);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}
