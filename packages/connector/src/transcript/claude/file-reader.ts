/**
 * The reader serves regular files it finds directly under a project directory when it lists them,
 * refusing a symlinked session file or project directory. It does not defend against a process
 * running as the same user that swaps a project directory for a symlink between listing and open:
 * such a process can already read every file the reader can, and Node has no openat to pin the directory.
 */
import type { Dirent } from "node:fs";
import { lstat, open, readdir } from "node:fs/promises";
import { join } from "node:path";
import {
  isMissingFileError,
  JsonlFileReaderError,
  missingJsonlFileError,
  openRegularJsonlFile,
  forwardRecords,
  validateSessionId,
  readJsonlAfter,
  readJsonlBackwards,
  readJsonlForward,
  type JsonlBackwardCursor,
  type JsonlFileReaderErrorCode,
  type JsonlFileSystem,
  type JsonlFollowCursor,
  type JsonlRawRecord,
  type OpenedJsonlSessionFile,
  type ReadJsonlAfterResult,
  type ReadJsonlBackwardsResult,
  type ReadJsonlForwardResult,
} from "../jsonl-file-reader.ts";

export type ClaudeFileReaderErrorCode = JsonlFileReaderErrorCode;

export class ClaudeFileReaderError extends JsonlFileReaderError {
  public constructor(code: ClaudeFileReaderErrorCode, message: string) {
    super(code, message);
    this.name = "ClaudeFileReaderError";
  }
}

export type ClaudeFileSystem = JsonlFileSystem;
export type ClaudeRawRecord = JsonlRawRecord;
export type ReadClaudeSessionBackwardsResult = ReadJsonlBackwardsResult;
export type ReadClaudeSessionAfterResult = ReadJsonlAfterResult;
export type ReadClaudeSessionForwardResult = ReadJsonlForwardResult;

type ReadClaudeSessionBackwardsOptions = Readonly<{
  claudeHome: string;
  sessionId: string;
  cursor?: JsonlBackwardCursor;
  limit?: number;
  blockSize?: number;
  fileSystem?: ClaudeFileSystem;
}>;

type ReadClaudeSessionAfterOptions = Readonly<{
  claudeHome: string;
  sessionId: string;
  cursor: JsonlFollowCursor;
  blockSize?: number;
  fileSystem?: ClaudeFileSystem;
}>;

type ReadClaudeSessionForwardOptions = Omit<ReadClaudeSessionBackwardsOptions, "cursor" | "limit"> & Readonly<{
  stepRecords?: number;
  onRecord: (record: ClaudeRawRecord, nextOffset: number) => void;
}>;

export const CLAUDE_VENDOR_LABEL = "Claude";
const makeError = (code: ClaudeFileReaderErrorCode, message: string): ClaudeFileReaderError =>
  new ClaudeFileReaderError(code, message);

export async function readClaudeSessionBackwards(
  options: ReadClaudeSessionBackwardsOptions,
): Promise<ReadClaudeSessionBackwardsResult> {
  return await readJsonlBackwards({
    label: CLAUDE_VENDOR_LABEL,
    homePath: options.claudeHome,
    sessionId: options.sessionId,
    ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    ...(options.limit === undefined ? {} : { limit: options.limit }),
    ...(options.blockSize === undefined ? {} : { blockSize: options.blockSize }),
    ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
    openSessionFile: (fileSystem, missingCode) =>
      openSessionFile(options.claudeHome, options.sessionId, fileSystem, missingCode),
    makeError,
  });
}

export async function readClaudeSessionAfter(
  options: ReadClaudeSessionAfterOptions,
): Promise<ReadClaudeSessionAfterResult> {
  return await readJsonlAfter({
    label: CLAUDE_VENDOR_LABEL,
    homePath: options.claudeHome,
    sessionId: options.sessionId,
    cursor: options.cursor,
    ...(options.blockSize === undefined ? {} : { blockSize: options.blockSize }),
    ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
    openSessionFile: (fileSystem, missingCode) =>
      openSessionFile(options.claudeHome, options.sessionId, fileSystem, missingCode),
    makeError,
  });
}

export async function readClaudeSessionForward(
  options: ReadClaudeSessionForwardOptions,
): Promise<ReadClaudeSessionForwardResult> {
  return await readJsonlForward({
    label: CLAUDE_VENDOR_LABEL,
    homePath: options.claudeHome,
    sessionId: options.sessionId,
    onRecord: options.onRecord,
    ...(options.blockSize === undefined ? {} : { blockSize: options.blockSize }),
    ...(options.stepRecords === undefined ? {} : { stepRecords: options.stepRecords }),
    ...(options.fileSystem === undefined ? {} : { fileSystem: options.fileSystem }),
    openSessionFile: (fileSystem, missingCode) =>
      openSessionFile(options.claudeHome, options.sessionId, fileSystem, missingCode),
    makeError,
  });
}

/**
 * Hands `visit` every complete line from byte `from` on until it answers false, and answers with the bytes of a
 * line still being written. Undefined while there is no file, or where it is shorter than `from`.
 */
export async function visitClaudeSessionFrom(claudeHome: string, sessionId: string, from: number,
  visit: (raw: string) => boolean, signal?: AbortSignal): Promise<Readonly<{ heldBytes: number }> | undefined> {
  validateSessionId(sessionId, CLAUDE_VENDOR_LABEL, makeError);
  let opened: OpenedJsonlSessionFile;
  try {
    opened = await openSessionFile(claudeHome, sessionId, { readdir, open, lstat }, "not-found");
  } catch (error: unknown) {
    if (error instanceof ClaudeFileReaderError && error.code === "not-found") return undefined;
    throw error;
  }
  try {
    if (opened.size < from) return undefined;
    const lines = forwardRecords(opened.fileHandle, from, opened.size, 64 * 1_024, CLAUDE_VENDOR_LABEL, makeError);
    for (;;) {
      signal?.throwIfAborted();
      const next = await lines.next();
      if (next.done === true) return { heldBytes: opened.size - next.value };
      if (!visit(next.value.raw)) return { heldBytes: 0 };
    }
  } finally {
    await opened.fileHandle.close();
  }
}

/** The session's file under whichever project folder holds it; undefined while there is none. */
export async function findClaudeSessionPath(claudeHome: string, sessionId: string): Promise<string | undefined> {
  try {
    const opened = await openSessionFile(claudeHome, sessionId, { readdir, open, lstat }, "not-found");
    await opened.fileHandle.close();
    return opened.filePath;
  } catch (error: unknown) {
    if (error instanceof ClaudeFileReaderError && error.code === "not-found") return undefined;
    throw error;
  }
}

async function openSessionFile(
  claudeHome: string,
  sessionId: string,
  fileSystem: ClaudeFileSystem,
  missingCode: "not-found" | "cursor-stale",
): Promise<OpenedJsonlSessionFile> {
  const projectsDirectory = join(claudeHome, "projects");
  let projectDirectories: string[];
  try {
    const projectEntries = await fileSystem.readdir(projectsDirectory, { withFileTypes: true });
    projectDirectories = projectEntries
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
  } catch (error: unknown) {
    if (isMissingFileError(error)) {
      throw missingJsonlFileError(missingCode, CLAUDE_VENDOR_LABEL, makeError);
    }
    throw makeError("reader-unavailable", "Claude session files could not be listed");
  }

  let foundNonRegularEntry = false;
  const sessionFilename = `${sessionId}.jsonl`;
  for (const projectDirectory of projectDirectories) {
    const projectPath = join(projectsDirectory, projectDirectory);
    let sessionEntries: Dirent[];
    try {
      sessionEntries = await fileSystem.readdir(projectPath, { withFileTypes: true });
    } catch (error: unknown) {
      if (isMissingFileError(error)) continue;
      throw makeError("reader-unavailable", "Claude session directory could not be listed");
    }

    const sessionEntry = sessionEntries.find((entry) => entry.name === sessionFilename);
    if (sessionEntry === undefined) continue;
    if (!sessionEntry.isFile()) {
      foundNonRegularEntry = true;
      continue;
    }

    return await openRegularJsonlFile(join(projectPath, sessionFilename), fileSystem, CLAUDE_VENDOR_LABEL, makeError);
  }

  if (foundNonRegularEntry) {
    throw missingJsonlFileError("not-found", CLAUDE_VENDOR_LABEL, makeError);
  }
  throw missingJsonlFileError(missingCode, CLAUDE_VENDOR_LABEL, makeError);
}
