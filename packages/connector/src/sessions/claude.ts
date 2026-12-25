import { lstat, open as openFile, opendir, readdir, realpath } from "node:fs/promises";
import { basename, join } from "node:path";
import { withoutSenderLine } from "@cairn/contract";
import { matchesAnyAlias, samePath } from "./aliases.ts";
import {
  SESSION_LIST_LIMIT,
  SessionListRefusal, SessionSavedTwice,
  sessionTitle,
  type SessionListEntry,
  type SessionListResult,
} from "./types.ts";

const SESSION_FILE_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jsonl$/iu;
const NEWLINE_BYTE = 0x0a;
/** Claude Code shortens longer project keys; a longer key is matched by this prefix, then by cwd. */
const PROJECT_KEY_MAX_LENGTH = 200;
const COMMAND_PROMPT_PATTERN = /^<(?:command-|local-command-)/u;
const FALLBACK_TITLE = "Claude Code conversation";

const CLAUDE_SESSION_BOUNDS = {
  maxNames: 10_000,
  maxOpened: 40,
  windowBytes: 64 * 1024,
} as const;

export type ClaudeSessionFileSystem = Readonly<{
  readdir: typeof readdir;
  opendir: typeof opendir;
  lstat: typeof lstat;
  open: typeof openFile;
  realpath: typeof realpath;
}>;

const nodeFileSystem: ClaudeSessionFileSystem = { readdir, opendir, lstat, open: openFile, realpath };

export type ListClaudeSessionsOptions = Readonly<{
  claudeHome: string;
  aliases: readonly string[];
  resolvedDirectory: string;
  platform: NodeJS.Platform;
  signal: AbortSignal;
  fileSystem?: ClaudeSessionFileSystem;
  bounds?: Partial<Record<keyof typeof CLAUDE_SESSION_BOUNDS, number>>;
}>;

type Candidate = Readonly<{ path: string; sessionId: string; modifiedAtMs: number }>;

/** headIsWholeFile is false when the head window stopped before the end of the file. */
type FileWindows = Readonly<{ head: readonly unknown[]; tail: readonly unknown[]; headIsWholeFile: boolean }>;

/** Claude Code's project folder name for a cwd: every character outside [A-Za-z0-9-] becomes a dash. */
export function claudeProjectKey(directory: string): string {
  return directory.replace(/[^A-Za-z0-9-]/gu, "-");
}

export function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

function projectFolderMatches(folderName: string, key: string, platform: NodeJS.Platform): boolean {
  const caseFolded = (value: string): string => (platform === "win32" ? value.toLowerCase() : value);
  if (key.length > PROJECT_KEY_MAX_LENGTH) {
    return caseFolded(folderName).startsWith(caseFolded(key.slice(0, PROJECT_KEY_MAX_LENGTH)));
  }
  // Claude truncates worktree folder names even when the original directory's key fits.
  return caseFolded(folderName) === caseFolded(key)
    || caseFolded(folderName).startsWith(caseFolded(`${key}--claude-worktrees-`.slice(0, PROJECT_KEY_MAX_LENGTH)));
}

async function matchingProjectFolders(options: ListClaudeSessionsOptions, fileSystem: ClaudeSessionFileSystem): Promise<readonly string[]> {
  const projectsDirectory = join(options.claudeHome, "projects");
  let folderNames: string[];
  try {
    folderNames = (await fileSystem.readdir(projectsDirectory, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name);
  } catch (error: unknown) {
    if (isMissing(error)) return [];
    throw new SessionListRefusal("Claude Code conversations could not be read");
  }
  const keys = [...new Set(options.aliases.map(claudeProjectKey))];
  return folderNames
    .filter((folderName) => keys.some((key) => projectFolderMatches(folderName, key, options.platform)))
    .sort()
    .map((folderName) => join(projectsDirectory, folderName));
}

/** Records from a byte window, keeping only whole lines; a line that will not parse is skipped. */
function recordsFromWindow(bytes: Buffer, startsAtFileStart: boolean, endsAtFileEnd: boolean): unknown[] {
  let start = 0;
  if (!startsAtFileStart) {
    const firstNewline = bytes.indexOf(NEWLINE_BYTE);
    if (firstNewline === -1) return [];
    start = firstNewline + 1;
  }
  let end = bytes.length;
  if (!endsAtFileEnd) {
    const lastNewline = bytes.lastIndexOf(NEWLINE_BYTE);
    if (lastNewline < start) return [];
    end = lastNewline;
  }
  const records: unknown[] = [];
  for (const line of bytes.subarray(start, end).toString("utf8").split("\n")) {
    if (line.trim().length === 0) continue;
    try {
      records.push(JSON.parse(line));
    } catch {
      // A torn or foreign line says nothing about the conversation's folder or title.
    }
  }
  return records;
}

async function readWindows(path: string, windowBytes: number, fileSystem: ClaudeSessionFileSystem): Promise<FileWindows> {
  const handle = await fileSystem.open(path, "r");
  try {
    const size = (await handle.stat()).size;
    const headLength = Math.min(size, windowBytes);
    const head = Buffer.alloc(headLength);
    await handle.read(head, 0, headLength, 0);
    // The tail read starts one byte early: when that byte is a newline, the first tail line is whole.
    const tailStart = Math.max(headLength, size - windowBytes);
    const tail = Buffer.alloc(size - tailStart + (tailStart > 0 ? 1 : 0));
    await handle.read(tail, 0, tail.length, tailStart - (tailStart > 0 ? 1 : 0));
    return {
      head: recordsFromWindow(head, true, headLength === size),
      tail: tailStart === size ? [] : recordsFromWindow(tail, tailStart === 0, true),
      headIsWholeFile: headLength === size,
    };
  } finally {
    await handle.close();
  }
}

function asObject(value: unknown): Readonly<Record<string, unknown>> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function recordedDirectory(records: readonly unknown[]): string | undefined {
  for (const record of records) {
    const cwd = asObject(record)?.cwd;
    if (typeof cwd === "string" && cwd.length > 0) return cwd;
  }
  return undefined;
}

function lastTitleOf(records: readonly unknown[], type: string, field: string): string | undefined {
  for (let index = records.length - 1; index >= 0; index -= 1) {
    const record = asObject(records[index]);
    const value = record?.type === type ? record[field] : undefined;
    const title = typeof value === "string" ? sessionTitle(value) : undefined;
    if (title !== undefined) return title;
  }
  return undefined;
}

function promptText(content: unknown): string | undefined {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return undefined;
  for (const part of content) {
    const block = asObject(part);
    if (block?.type === "text" && typeof block.text === "string") return block.text;
  }
  return undefined;
}

function firstPrompt(records: readonly unknown[]): string | undefined {
  for (const record of records) {
    const userRecord = asObject(record);
    if (userRecord?.type !== "user" || userRecord.isMeta === true || userRecord.isCompactSummary === true) continue;
    const text = promptText(asObject(userRecord.message)?.content);
    if (text === undefined || COMMAND_PROMPT_PATTERN.test(text.trimStart())) continue;
    const title = sessionTitle(withoutSenderLine(text));
    if (title !== undefined) return title;
  }
  return undefined;
}

/** A rename wins, then Claude Code's own title (re-appended near the end), then the first prompt. */
function titleOf(windows: FileWindows): string | undefined {
  return lastTitleOf(windows.tail, "custom-title", "customTitle")
    ?? lastTitleOf(windows.head, "custom-title", "customTitle")
    ?? lastTitleOf(windows.tail, "ai-title", "aiTitle")
    ?? lastTitleOf(windows.head, "ai-title", "aiTitle")
    ?? firstPrompt(windows.head);
}

async function* sessionFilesIn(
  folder: string,
  fileSystem: ClaudeSessionFileSystem,
): AsyncGenerator<string> {
  let directory: Awaited<ReturnType<typeof opendir>>;
  try {
    directory = await fileSystem.opendir(folder);
  } catch (error: unknown) {
    if (isMissing(error)) return;
    throw new SessionListRefusal("Claude Code conversations could not be read");
  }
  try {
    for await (const entry of directory) {
      if (entry.isFile() && SESSION_FILE_PATTERN.test(entry.name)) yield join(folder, entry.name);
    }
  } catch {
    throw new SessionListRefusal("Claude Code conversations could not be read");
  }
}

type CandidateScan = Readonly<{ candidates: readonly Candidate[]; namesCapped: boolean; unreadable: number }>;

/** Stats session names as each folder streams them, stopping at the name bound; newest write first. */
async function newestCandidates(
  options: ListClaudeSessionsOptions,
  fileSystem: ClaudeSessionFileSystem,
  maxNames: number,
): Promise<CandidateScan> {
  let names = 0;
  let namesCapped = false;
  let unreadable = 0;
  const candidates: Candidate[] = [];
  scan: for (const folder of await matchingProjectFolders(options, fileSystem)) {
    for await (const path of sessionFilesIn(folder, fileSystem)) {
      options.signal.throwIfAborted();
      if (names === maxNames) {
        namesCapped = true;
        break scan;
      }
      names += 1;
      try {
        const stats = await fileSystem.lstat(path);
        if (stats.isFile()) {
          candidates.push({ path, sessionId: basename(path, ".jsonl"), modifiedAtMs: stats.mtimeMs });
        }
      } catch (error: unknown) {
        if (!isMissing(error)) unreadable += 1;
      }
    }
  }
  candidates.sort((left, right) => right.modifiedAtMs - left.modifiedAtMs || left.path.localeCompare(right.path));
  return { candidates, namesCapped, unreadable };
}

type Inspection =
  | Readonly<{ kind: "entry"; entry: SessionListEntry }>
  | Readonly<{ kind: "unreadable" }>
  | Readonly<{ kind: "skipped" }>;

type DirectoryCheck = (directory: string) => Promise<boolean>;

function chosenDirectoryCheck(options: ListClaudeSessionsOptions, fileSystem: ClaudeSessionFileSystem): DirectoryCheck {
  const realDirectories = new Map<string, Promise<string | undefined>>();
  return async (directory) => {
    if (matchesAnyAlias(directory, options.aliases, options.platform)) return true;
    let resolved = realDirectories.get(directory);
    if (resolved === undefined) {
      resolved = fileSystem.realpath(directory).catch(() => undefined);
      realDirectories.set(directory, resolved);
    }
    const realDirectory = await resolved;
    return realDirectory !== undefined && samePath(realDirectory, options.resolvedDirectory, options.platform);
  };
}

async function inspect(
  candidate: Candidate,
  windowBytes: number,
  fileSystem: ClaudeSessionFileSystem,
  isChosenDirectory: DirectoryCheck,
): Promise<Inspection> {
  let windows: FileWindows;
  try {
    windows = await readWindows(candidate.path, windowBytes, fileSystem);
  } catch (error: unknown) {
    return isMissing(error) ? { kind: "skipped" } : { kind: "unreadable" };
  }
  const directory = recordedDirectory(windows.head);
  if (directory === undefined) return { kind: "unreadable" };
  if (!await isChosenDirectory(directory)) return { kind: "skipped" };
  // Read whole, a file with no prompt and no title never started; Claude Code hides it too. A file
  // cut by the head window may hold a prompt too big to fit, so it is listed rather than hidden.
  const title = titleOf(windows) ?? (windows.headIsWholeFile ? undefined : FALLBACK_TITLE);
  if (title === undefined) return { kind: "skipped" };
  return {
    kind: "entry",
    entry: { sessionId: candidate.sessionId, title, lastActiveAt: new Date(candidate.modifiedAtMs).toISOString() },
  };
}

/**
 * Lists one directory's Claude Code conversations, newest write first. Every name is stat'ed before
 * any file is opened, so recency never depends on directory order; only the newest are opened.
 */
export async function listClaudeSessions(options: ListClaudeSessionsOptions): Promise<SessionListResult> {
  const fileSystem = options.fileSystem ?? nodeFileSystem;
  const bounds = { ...CLAUDE_SESSION_BOUNDS, ...options.bounds };
  const scan = await newestCandidates(options, fileSystem, bounds.maxNames);
  const isChosenDirectory = chosenDirectoryCheck(options, fileSystem);
  const entries: SessionListEntry[] = [];
  let unreadable = scan.unreadable;
  let opened = 0;
  while (opened < scan.candidates.length && entries.length < SESSION_LIST_LIMIT && opened < bounds.maxOpened) {
    options.signal.throwIfAborted();
    const inspection = await inspect(scan.candidates[opened]!, bounds.windowBytes, fileSystem, isChosenDirectory);
    opened += 1;
    if (inspection.kind === "entry") entries.push(inspection.entry);
    if (inspection.kind === "unreadable") unreadable += 1;
  }
  const openCapped = entries.length < SESSION_LIST_LIMIT && opened < scan.candidates.length;
  return {
    entries,
    olderCount: scan.candidates.length - opened,
    complete: !scan.namesCapped && !openCapped,
    unreadable,
  };
}

export type FindClaudeSessionOptions = ListClaudeSessionsOptions & Readonly<{ sessionId: string; verifyResumeDirectory?: boolean }>;

async function worktreeDirectory(path: string, options: FindClaudeSessionOptions, fileSystem: ClaudeSessionFileSystem): Promise<string | undefined> {
  const handle = await fileSystem.open(path, "r");
  try {
    let directory: string | undefined;
    for await (const line of handle.readLines({ signal: options.signal, autoClose: false })) {
      if (!line.includes('"worktree-state"')) continue;
      const record = asObject(JSON.parse(line));
      if (record?.type !== "worktree-state" || record.sessionId !== options.sessionId) continue;
      const worktree = asObject(record.worktreeSession)?.worktreePath;
      if (record.worktreeSession !== null && typeof worktree !== "string") {
        throw new SessionListRefusal("Claude saved worktree could not be read");
      }
      directory = typeof worktree === "string" ? worktree : undefined;
    }
    return directory;
  } finally { await handle.close(); }
}

/**
 * Whether one Claude Code conversation is held for the chosen folder: its file sits in a matching
 * project folder and records that folder, the same rule the list applies.
 */
export async function findClaudeSession(options: FindClaudeSessionOptions): Promise<boolean> {
  const fileSystem = options.fileSystem ?? nodeFileSystem;
  const isChosenDirectory = chosenDirectoryCheck(options, fileSystem);
  for (const folder of await matchingProjectFolders(options, fileSystem)) {
    options.signal.throwIfAborted();
    const path = join(folder, `${options.sessionId}.jsonl`);
    let windows: FileWindows;
    try {
      windows = await readWindows(path, CLAUDE_SESSION_BOUNDS.windowBytes, fileSystem);
    } catch (error: unknown) {
      if (isMissing(error)) continue;
      throw new SessionListRefusal("Claude Code conversations could not be read");
    }
    const directory = recordedDirectory(windows.head);
    if (directory === undefined || !await isChosenDirectory(directory)) continue;
    const worktree = options.verifyResumeDirectory ? await worktreeDirectory(path, options, fileSystem) : undefined;
    if (worktree !== undefined && !await isChosenDirectory(worktree)) {
      throw new SessionListRefusal("Claude session resumes in a different worktree");
    }
    return true;
  }
  return false;
}

/** The one file that holds a session ID, in whichever project folder it lies. */
export async function claudeSessionFile(claudeHome: string, sessionId: string,
  beforeEach: () => void, fileSystem = nodeFileSystem): Promise<string | undefined> {
  const projects = join(claudeHome, "projects");
  let found: string | undefined;
  for (const folder of await fileSystem.readdir(projects)) {
    beforeEach();
    const path = join(projects, folder, `${sessionId}.jsonl`);
    const stats = await fileSystem.lstat(path).catch((error: unknown) => {
      if (isMissing(error)) return undefined;
      throw error;
    });
    if (stats === undefined) continue;
    if (found !== undefined) throw new SessionSavedTwice();
    if (!stats.isFile()) throw new SessionListRefusal("Claude Code conversations could not be read");
    found = path;
  }
  return found;
}

/**
 * Whether Claude Code can resume this conversation. It finds one by session ID from any folder, so
 * the folder is not compared; exactly one file may hold the ID.
 */
export async function findResumableClaudeSession(
  options: Pick<FindClaudeSessionOptions, "claudeHome" | "sessionId" | "signal" | "fileSystem">,
): Promise<boolean> {
  const fileSystem = options.fileSystem ?? nodeFileSystem;
  try {
    const found = await claudeSessionFile(options.claudeHome, options.sessionId, () => options.signal.throwIfAborted(), fileSystem);
    if (found === undefined) return false;
    // A file that cannot be read still passes a stat.
    await (await fileSystem.open(found, "r")).close();
    return true;
  } catch (error: unknown) {
    options.signal.throwIfAborted();
    if (error instanceof SessionListRefusal) throw error;
    if (isMissing(error)) return false;
    throw new SessionListRefusal("Claude Code conversations could not be read");
  }
}
