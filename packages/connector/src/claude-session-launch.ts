import { open, stat } from "node:fs/promises";
import { join } from "node:path";
import { agentKindAcceptsEffort, type AgentEffortLevel } from "@cairn/contract";

import type { ClaudeSessionLaunchTarget, ObservedLaunchValues } from "./launch-readback.ts";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DEFAULT_TAIL_BYTES = 256 * 1024;
// Claude writes this for replies it made up itself, such as an API error turn.
const SYNTHETIC_MODEL = "<synthetic>";

/** Claude Code names a session's project directory after its working directory, every other character a hyphen. */
export function claudeProjectDirectoryName(cwd: string): string {
  return cwd.replace(/[^a-zA-Z0-9]/gu, "-");
}

type ReadOptions = Readonly<{ claudeHome: string; tailBytes?: number }>;

function sessionFilePath(target: ClaudeSessionLaunchTarget, claudeHome: string): string | undefined {
  if (!SESSION_ID_PATTERN.test(target.sessionId) || target.cwd.length === 0) {
    return undefined;
  }
  return join(claudeHome, "projects", claudeProjectDirectoryName(target.cwd), `${target.sessionId}.jsonl`);
}

/**
 * A cheap stand-in for the session file's contents: its size and mtime, "absent" before Claude
 * writes it, and "no-session-file" for a target that can never name one. Undefined when the stat
 * fails another way, so the caller reads again rather than trusting a stale answer.
 */
export async function readClaudeSessionVersion(
  target: ClaudeSessionLaunchTarget,
  options: Readonly<{ claudeHome: string }>,
): Promise<string | undefined> {
  const filePath = sessionFilePath(target, options.claudeHome);
  if (filePath === undefined) {
    return "no-session-file";
  }
  try {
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
): Promise<ObservedLaunchValues> {
  const filePath = sessionFilePath(target, options.claudeHome);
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
    return newestAssistantLaunch(tail.toString("utf8").split("\n"));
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
