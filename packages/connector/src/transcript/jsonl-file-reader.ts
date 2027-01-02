/**
 * Shared low-level reader for append-only JSONL transcript files.
 *
 * Callers supply the vendor-specific opener (mapping a session id to a regular file on disk and
 * refusing symlinks), vendor label, and error factory. Reverse block scanning, holding a
 * half-written last line, SHA-256 content-anchor follow verification, and device/inode path checks
 * live here.
 */
import { createHash } from "node:crypto";
import { lstat, open as openFile, readdir } from "node:fs/promises";
import { join } from "node:path";
import type { UplinkRefusalCode } from "@cairn/contract/fleet";

const SESSION_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const DEFAULT_BLOCK_SIZE = 64 * 1024;
const DEFAULT_FORWARD_BLOCK_SIZE = 256 * 1024;
const DEFAULT_FORWARD_STEP_RECORDS = 2_000;
const MAX_BACKWARD_GROW_BYTES = 1024 * 1024;
const DEFAULT_PAGE_LIMIT = 200;
const FOLLOW_ANCHOR_BYTES = 4096;
const NEWLINE_BYTE = 0x0a;
const CONTENT_ANCHOR_PATTERN = /^[0-9a-f]{64}$/u;

export type JsonlFileReaderErrorCode = Extract<
  UplinkRefusalCode,
  "invalid-payload" | "not-found" | "cursor-stale" | "reader-unavailable"
>;

export class JsonlFileReaderError extends Error {
  public readonly code: JsonlFileReaderErrorCode;

  public constructor(code: JsonlFileReaderErrorCode, message: string) {
    super(message);
    this.name = "JsonlFileReaderError";
    this.code = code;
  }
}

export type JsonlFileSystem = Readonly<{
  readdir: typeof readdir;
  open: typeof openFile;
  lstat: typeof lstat;
}>;

export type JsonlRawRecord = Readonly<{
  raw: string;
  startOffset: number;
  endOffset: number;
}>;

type JsonlFileCursor = Readonly<{
  sessionId: string;
  device: string;
  inode: string;
  offset: number;
}>;

export type JsonlBackwardCursor = JsonlFileCursor & Readonly<{ direction: "before" }>;
export type JsonlFollowCursor = JsonlFileCursor & Readonly<{ direction: "after"; anchor: string }>;

export type ReadJsonlBackwardsResult = Readonly<{
  records: readonly JsonlRawRecord[];
  beforeCursor: JsonlBackwardCursor;
  followCursor: JsonlFollowCursor;
  reachedStart: boolean;
  snapshotEndOffset: number;
  heldBytes: number;
}>;

export type ReadJsonlAfterResult = Readonly<{
  records: readonly JsonlRawRecord[];
  cursor: JsonlFollowCursor;
  snapshotEndOffset: number;
  heldBytes: number;
}>;

export type ReadJsonlForwardResult = Readonly<{
  device: string;
  inode: string;
  followCursor: JsonlFollowCursor;
  snapshotEndOffset: number;
  heldBytes: number;
}>;

export type OpenedJsonlSessionFile = Readonly<{
  filePath: string;
  fileHandle: Awaited<ReturnType<typeof openFile>>;
  device: string;
  inode: string;
  size: number;
}>;

type JsonlErrorFactory = (code: JsonlFileReaderErrorCode, message: string) => JsonlFileReaderError;

type OpenJsonlSessionFile = (
  fileSystem: JsonlFileSystem,
  missingCode: "not-found" | "cursor-stale",
) => Promise<OpenedJsonlSessionFile>;

type ReadJsonlBackwardsOptions = Readonly<{
  label: string;
  homePath: string;
  sessionId: string;
  cursor?: JsonlBackwardCursor;
  limit?: number;
  blockSize?: number;
  fileSystem?: JsonlFileSystem;
  openSessionFile: OpenJsonlSessionFile;
  makeError: JsonlErrorFactory;
}>;

type ReadJsonlAfterOptions = Readonly<{
  label: string;
  homePath: string;
  sessionId: string;
  cursor: JsonlFollowCursor;
  blockSize?: number;
  fileSystem?: JsonlFileSystem;
  openSessionFile: OpenJsonlSessionFile;
  makeError: JsonlErrorFactory;
}>;

type ReadJsonlForwardOptions = Omit<ReadJsonlBackwardsOptions, "cursor" | "limit"> & Readonly<{
  stepRecords?: number;
  onRecord: (record: JsonlRawRecord, nextOffset: number) => void;
}>;

const DEFAULT_FILE_SYSTEM: JsonlFileSystem = { readdir, open: openFile, lstat };

export async function readJsonlBackwards(
  options: ReadJsonlBackwardsOptions,
): Promise<ReadJsonlBackwardsResult> {
  const { label, makeError } = options;
  validateSessionId(options.sessionId, label, makeError);
  validateHomePath(options.homePath, label, makeError);
  const limit = options.limit ?? DEFAULT_PAGE_LIMIT;
  const blockSize = options.blockSize ?? DEFAULT_BLOCK_SIZE;
  validatePositiveInteger(limit, "limit", label, makeError);
  validatePositiveInteger(blockSize, "block size", label, makeError);
  if (options.cursor !== undefined) {
    validateCursor(options.cursor, options.sessionId, "before", label, makeError);
  }

  const fileSystem = options.fileSystem ?? DEFAULT_FILE_SYSTEM;
  const opened = await options.openSessionFile(
    fileSystem,
    options.cursor === undefined ? "not-found" : "cursor-stale",
  );
  try {
    if (options.cursor !== undefined) {
      validateCursorIdentity(opened, options.cursor, label, makeError);
    }
    const followOffset = await findLastCompleteOffset(opened.fileHandle, opened.size, blockSize, label, makeError);
    const startOffset = options.cursor?.offset ?? followOffset;
    const { boundary, records } = await readBackwardRecords(
      opened.fileHandle,
      startOffset,
      opened.size,
      limit,
      blockSize,
      options.cursor === undefined,
      label,
      makeError,
    );

    await verifyPathIdentity(fileSystem, opened.filePath, opened.device, opened.inode, label, makeError);
    return {
      records,
      beforeCursor: makeCursor(options.sessionId, opened, boundary),
      followCursor: await makeFollowCursor(options.sessionId, opened, followOffset, label, makeError),
      reachedStart: boundary === 0,
      snapshotEndOffset: opened.size,
      heldBytes: opened.size - followOffset,
    };
  } catch (error: unknown) {
    if (error instanceof JsonlFileReaderError) {
      throw error;
    }
    throw makeError("reader-unavailable", `${label} session file could not be read`);
  } finally {
    await opened.fileHandle.close();
  }
}

export async function readJsonlAfter(
  options: ReadJsonlAfterOptions,
): Promise<ReadJsonlAfterResult> {
  const { label, makeError } = options;
  validateSessionId(options.sessionId, label, makeError);
  validateHomePath(options.homePath, label, makeError);
  const blockSize = options.blockSize ?? DEFAULT_BLOCK_SIZE;
  validatePositiveInteger(blockSize, "block size", label, makeError);
  validateCursor(options.cursor, options.sessionId, "after", label, makeError);

  const fileSystem = options.fileSystem ?? DEFAULT_FILE_SYSTEM;
  const opened = await options.openSessionFile(fileSystem, "cursor-stale");
  try {
    validateCursorIdentity(opened, options.cursor, label, makeError);
    if (options.cursor.offset > opened.size) {
      throw makeError("cursor-stale", `${label} session file was replaced`);
    }
    const observedAnchor = await contentAnchor(opened.fileHandle, options.cursor.offset, label, makeError);
    if (observedAnchor !== options.cursor.anchor) {
      throw makeError("cursor-stale", `${label} session file was rewritten before the cursor`);
    }

    const { records, lineStart } = await readForwardRecords(
      opened.fileHandle,
      options.cursor.offset,
      opened.size,
      blockSize,
      label,
      makeError,
    );

    await verifyPathIdentity(fileSystem, opened.filePath, opened.device, opened.inode, label, makeError);
    return {
      records,
      cursor: await makeFollowCursor(options.sessionId, opened, lineStart, label, makeError),
      snapshotEndOffset: opened.size,
      heldBytes: opened.size - lineStart,
    };
  } catch (error: unknown) {
    if (error instanceof JsonlFileReaderError) {
      throw error;
    }
    throw makeError("reader-unavailable", `${label} session file could not be read`);
  } finally {
    await opened.fileHandle.close();
  }
}

/** Streams complete lines from byte 0 in chunks, yielding between steps so other work runs meanwhile. */
export async function readJsonlForward(options: ReadJsonlForwardOptions): Promise<ReadJsonlForwardResult> {
  const {
    label,
    makeError,
    fileSystem = DEFAULT_FILE_SYSTEM,
    blockSize = DEFAULT_FORWARD_BLOCK_SIZE,
    stepRecords = DEFAULT_FORWARD_STEP_RECORDS,
  } = options;
  validateSessionId(options.sessionId, label, makeError);
  validateHomePath(options.homePath, label, makeError);
  validatePositiveInteger(blockSize, "block size", label, makeError);
  validatePositiveInteger(stepRecords, "step records", label, makeError);

  const opened = await options.openSessionFile(fileSystem, "not-found");
  try {
    const lines = forwardRecords(opened.fileHandle, 0, opened.size, blockSize, label, makeError);
    let processed = 0;
    let next = await lines.next();
    for (; next.done !== true; next = await lines.next()) {
      options.onRecord(next.value, next.value.endOffset + 1);
      processed += 1;
      if (processed % stepRecords === 0) {
        await new Promise<void>((resolve) => {
          setImmediate(resolve);
        });
      }
    }
    const lineStart = next.value;
    await verifyPathIdentity(fileSystem, opened.filePath, opened.device, opened.inode, label, makeError);
    return {
      device: opened.device,
      inode: opened.inode,
      snapshotEndOffset: opened.size,
      heldBytes: opened.size - lineStart,
      followCursor: await makeFollowCursor(options.sessionId, opened, lineStart, label, makeError),
    };
  } catch (error: unknown) {
    if (error instanceof JsonlFileReaderError) {
      throw error;
    }
    throw makeError("reader-unavailable", `${label} session file could not be read`);
  } finally {
    await opened.fileHandle.close();
  }
}

/** Opens a regular file, refusing symlinks and verifying handle-vs-path identity. */
export async function openRegularJsonlFile(
  filePath: string,
  fileSystem: JsonlFileSystem,
  label: string,
  makeError: JsonlErrorFactory,
): Promise<OpenedJsonlSessionFile> {
  let fileHandle: Awaited<ReturnType<typeof openFile>>;
  try {
    fileHandle = await fileSystem.open(filePath, "r");
  } catch (error: unknown) {
    if (isMissingFileError(error)) throw missingJsonlFileError("not-found", label, makeError);
    throw makeError("reader-unavailable", `${label} session file could not be opened`);
  }

  try {
    const fileStats = await fileHandle.stat({ bigint: true });
    if (!fileStats.isFile()) {
      throw missingJsonlFileError("not-found", label, makeError);
    }
    const pathStats = await fileSystem.lstat(filePath, { bigint: true });
    if (!pathStats.isFile() || !sameIdentity(fileStats, pathStats)) {
      throw missingJsonlFileError("not-found", label, makeError);
    }
    return {
      filePath,
      fileHandle,
      device: fileStats.dev.toString(),
      inode: fileStats.ino.toString(),
      size: safeFileSize(fileStats.size, label, makeError),
    };
  } catch (error: unknown) {
    await fileHandle.close();
    if (error instanceof JsonlFileReaderError) throw error;
    if (isMissingFileError(error)) throw missingJsonlFileError("not-found", label, makeError);
    throw makeError("reader-unavailable", `${label} session file could not be inspected`);
  }
}

export function missingJsonlFileError(
  missingCode: "not-found" | "cursor-stale",
  label: string,
  makeError: JsonlErrorFactory,
): JsonlFileReaderError {
  const message = missingCode === "not-found"
    ? `${label} session file was not found`
    : `${label} session file was replaced`;
  return makeError(missingCode, message);
}

/** Walks from `root` through each folder, refusing a link or anything that is not a folder; returns the last one. */
export async function checkSessionFolders(
  root: string,
  segments: readonly string[],
  fileSystem: JsonlFileSystem,
  label: string,
  missingCode: "not-found" | "cursor-stale",
  makeError: JsonlErrorFactory,
): Promise<string> {
  let current = root;
  for (const segment of segments) {
    current = join(current, segment);
    let stats;
    try { stats = await fileSystem.lstat(current); } catch (error: unknown) {
      if (isMissingFileError(error)) throw missingJsonlFileError(missingCode, label, makeError);
      throw Object.assign(makeError("reader-unavailable", `${label} session directory could not be inspected`), { cause: error });
    }
    if (!stats.isDirectory()) throw missingJsonlFileError("not-found", label, makeError);
  }
  return current;
}

export function isMissingFileError(error: unknown): boolean {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  return code === "ENOENT" || code === "ENOTDIR";
}

/** The complete lines from `startOffset` on, a block at a time; returns where the unfinished line starts. */
export async function* forwardRecords(
  fileHandle: Awaited<ReturnType<typeof openFile>>,
  startOffset: number,
  fileSize: number,
  blockSize: number,
  label: string,
  makeError: JsonlErrorFactory,
): AsyncGenerator<JsonlRawRecord, number> {
  const lineBuffers: Buffer[] = [];
  let lineStart = startOffset;
  let readOffset = startOffset;
  while (readOffset < fileSize) {
    const length = Math.min(blockSize, fileSize - readOffset);
    const block = await readExactly(fileHandle, length, readOffset, label, makeError);
    let segmentStart = 0;
    let newlineIndex = block.indexOf(NEWLINE_BYTE, segmentStart);
    while (newlineIndex !== -1) {
      lineBuffers.push(block.subarray(segmentStart, newlineIndex));
      yield {
        raw: Buffer.concat(lineBuffers).toString("utf8"),
        startOffset: lineStart,
        endOffset: readOffset + newlineIndex,
      };
      lineBuffers.length = 0;
      lineStart = readOffset + newlineIndex + 1;
      segmentStart = newlineIndex + 1;
      newlineIndex = block.indexOf(NEWLINE_BYTE, segmentStart);
    }
    if (segmentStart < block.length) {
      lineBuffers.push(block.subarray(segmentStart));
    }
    readOffset += block.length;
  }
  return lineStart;
}

async function readForwardRecords(
  ...[fileHandle, startOffset, fileSize, blockSize, label, makeError]: Parameters<typeof forwardRecords>
): Promise<Readonly<{ records: JsonlRawRecord[]; lineStart: number }>> {
  const records: JsonlRawRecord[] = [];
  const lines = forwardRecords(fileHandle, startOffset, fileSize, blockSize, label, makeError);
  let next = await lines.next();
  while (next.done !== true) {
    records.push(next.value);
    next = await lines.next();
  }
  return { records, lineStart: next.value };
}

async function readBackwardRecords(
  fileHandle: Awaited<ReturnType<typeof openFile>>,
  startOffset: number,
  snapshotEndOffset: number,
  limit: number,
  blockSize: number,
  isInitialRead: boolean,
  label: string,
  makeError: JsonlErrorFactory,
): Promise<Readonly<{ boundary: number; records: JsonlRawRecord[] }>> {
  if (startOffset > snapshotEndOffset) {
    throw makeError("cursor-stale", `${label} session file was replaced`);
  }
  if (startOffset === 0) {
    return { boundary: 0, records: [] };
  }
  // An initial read already starts right after the last complete newline; a cursor verifies its boundary.
  const firstRecordEnd = isInitialRead
    ? startOffset - 1
    : await readBackwardBoundary(fileHandle, startOffset, label, makeError);
  if (firstRecordEnd === 0) {
    return { boundary: 0, records: [{ raw: "", startOffset: 0, endOffset: 0 }] };
  }
  const records: JsonlRawRecord[] = [];
  const tailChunks: Buffer[] = [];
  const maxReadSize = Math.max(blockSize, MAX_BACKWARD_GROW_BYTES);
  let recordEnd = firstRecordEnd;
  let cursor = firstRecordEnd;
  let readSize = blockSize;
  // Scan each block once backwards, growing the window up to maxReadSize when one record spans blocks.
  while (records.length < limit && cursor > 0) {
    const blockStart = Math.max(0, cursor - readSize);
    const block = await readExactly(fileHandle, cursor - blockStart, blockStart, label, makeError);
    const step = scanBackwardBlock(block, blockStart, recordEnd, limit, records, tailChunks);
    recordEnd = step.recordEnd;
    if (step.reachedStart) {
      return { boundary: 0, records };
    }
    readSize = step.foundNewline ? blockSize : Math.min(maxReadSize, growBlockSize(readSize));
    cursor = blockStart;
  }
  return { boundary: records.at(-1)?.startOffset ?? 0, records };
}

function scanBackwardBlock(
  block: Buffer,
  blockStart: number,
  initialRecordEnd: number,
  limit: number,
  records: JsonlRawRecord[],
  tailChunks: Buffer[],
): Readonly<{ recordEnd: number; foundNewline: boolean; reachedStart: boolean }> {
  let recordEnd = initialRecordEnd;
  let scanEnd = block.length;
  let foundNewline = false;
  while (records.length < limit) {
    const newlineIndex = scanEnd === 0 ? -1 : block.lastIndexOf(NEWLINE_BYTE, scanEnd - 1);
    if (newlineIndex !== -1) {
      foundNewline = true;
      records.push({
        raw: joinBackwardChunks(block.subarray(newlineIndex + 1, scanEnd), tailChunks),
        startOffset: blockStart + newlineIndex + 1,
        endOffset: recordEnd,
      });
      recordEnd = blockStart + newlineIndex;
      scanEnd = newlineIndex;
      continue;
    }
    const leading = block.subarray(0, scanEnd);
    if (blockStart === 0) {
      records.push({ raw: joinBackwardChunks(leading, tailChunks), startOffset: 0, endOffset: recordEnd });
      return { recordEnd: 0, foundNewline, reachedStart: true };
    }
    if (leading.length > 0) {
      // Copy partial prefixes so an earlier line's block is not pinned while scanning a long record.
      tailChunks.push(scanEnd < block.length ? Buffer.from(leading) : leading);
    }
    break;
  }
  return { recordEnd, foundNewline, reachedStart: false };
}

function joinBackwardChunks(leading: Buffer, tailChunks: Buffer[]): string {
  if (tailChunks.length === 0) {
    return leading.toString("utf8");
  }
  const parts = [leading, ...tailChunks.reverse()];
  tailChunks.length = 0;
  return Buffer.concat(parts).toString("utf8");
}

async function findLastCompleteOffset(
  fileHandle: Awaited<ReturnType<typeof openFile>>,
  fileSize: number,
  blockSize: number,
  label: string,
  makeError: JsonlErrorFactory,
): Promise<number> {
  if (fileSize === 0) {
    return 0;
  }
  const trailingByte = await readExactly(fileHandle, 1, fileSize - 1, label, makeError);
  if (trailingByte[0] === NEWLINE_BYTE) {
    return fileSize;
  }
  const lastNewline = await findLastNewline(fileHandle, fileSize, blockSize, label, makeError);
  return lastNewline === null ? 0 : lastNewline + 1;
}

async function findLastNewline(
  fileHandle: Awaited<ReturnType<typeof openFile>>,
  endOffset: number,
  blockSize: number,
  label: string,
  makeError: JsonlErrorFactory,
): Promise<number | null> {
  let readSize = blockSize;
  let cursor = endOffset;
  while (cursor > 0) {
    const blockStart = Math.max(0, cursor - readSize);
    const blockLength = cursor - blockStart;
    const block = await readExactly(fileHandle, blockLength, blockStart, label, makeError);
    const newlineIndex = block.lastIndexOf(NEWLINE_BYTE);
    if (newlineIndex !== -1) {
      return blockStart + newlineIndex;
    }
    if (blockStart === 0) {
      return null;
    }
    cursor = blockStart;
    readSize = growBlockSize(readSize);
  }
  return null;
}

async function readBackwardBoundary(
  fileHandle: Awaited<ReturnType<typeof openFile>>,
  boundary: number,
  label: string,
  makeError: JsonlErrorFactory,
): Promise<number> {
  const precedingByte = await readExactly(fileHandle, 1, boundary - 1, label, makeError);
  if (precedingByte[0] !== NEWLINE_BYTE) {
    throw makeError("cursor-stale", `${label} session file was replaced`);
  }
  return boundary - 1;
}

async function readExactly(
  fileHandle: Awaited<ReturnType<typeof openFile>>,
  length: number,
  position: number,
  label: string,
  makeError: JsonlErrorFactory,
): Promise<Buffer> {
  const buffer = Buffer.alloc(length);
  let bytesRead = 0;
  while (bytesRead < length) {
    const result = await fileHandle.read(buffer, bytesRead, length - bytesRead, position + bytesRead);
    if (result.bytesRead === 0) {
      throw makeError("cursor-stale", `${label} session file was replaced`);
    }
    bytesRead += result.bytesRead;
  }
  return buffer;
}

async function verifyPathIdentity(
  fileSystem: JsonlFileSystem,
  filePath: string,
  device: string,
  inode: string,
  label: string,
  makeError: JsonlErrorFactory,
): Promise<void> {
  let pathStats;
  try {
    pathStats = await fileSystem.lstat(filePath, { bigint: true });
  } catch {
    throw makeError("cursor-stale", `${label} session file was replaced`);
  }
  if (!pathStats.isFile() || pathStats.dev.toString() !== device || pathStats.ino.toString() !== inode) {
    throw makeError("cursor-stale", `${label} session file was replaced`);
  }
}

export function validateSessionId(sessionId: string, label: string, makeError: JsonlErrorFactory): void {
  if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
    throw makeError("invalid-payload", `${label} session id has an invalid shape`);
  }
}

function validateHomePath(homePath: string, label: string, makeError: JsonlErrorFactory): void {
  if (typeof homePath !== "string" || homePath.length === 0) {
    throw makeError("invalid-payload", `${label} home must be a non-empty path`);
  }
}

function validatePositiveInteger(
  value: number,
  fieldLabel: string,
  label: string,
  makeError: JsonlErrorFactory,
): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw makeError("invalid-payload", `${label} reader ${fieldLabel} must be a positive integer`);
  }
}

function validateCursor(
  cursor: JsonlBackwardCursor | JsonlFollowCursor,
  sessionId: string,
  direction: "before" | "after",
  label: string,
  makeError: JsonlErrorFactory,
): void {
  if (
    typeof cursor !== "object"
    || cursor === null
    || cursor.direction !== direction
    || cursor.sessionId !== sessionId
    || !Number.isSafeInteger(cursor.offset)
    || cursor.offset < 0
    || typeof cursor.device !== "string"
    || cursor.device.length === 0
    || typeof cursor.inode !== "string"
    || cursor.inode.length === 0
    || (
      direction === "after"
      && !("anchor" in cursor && typeof cursor.anchor === "string" && CONTENT_ANCHOR_PATTERN.test(cursor.anchor))
    )
  ) {
    throw makeError("invalid-payload", `${label} reader cursor is invalid`);
  }
}

function validateCursorIdentity(
  opened: OpenedJsonlSessionFile,
  cursor: JsonlBackwardCursor | JsonlFollowCursor,
  label: string,
  makeError: JsonlErrorFactory,
): void {
  if (opened.device !== cursor.device || opened.inode !== cursor.inode) {
    throw makeError("cursor-stale", `${label} session file was replaced`);
  }
}

function makeCursor(
  sessionId: string,
  opened: OpenedJsonlSessionFile,
  offset: number,
): JsonlBackwardCursor {
  return {
    sessionId,
    device: opened.device,
    inode: opened.inode,
    offset,
    direction: "before",
  };
}

async function makeFollowCursor(
  sessionId: string,
  opened: OpenedJsonlSessionFile,
  offset: number,
  label: string,
  makeError: JsonlErrorFactory,
): Promise<JsonlFollowCursor> {
  return {
    sessionId,
    device: opened.device,
    inode: opened.inode,
    offset,
    direction: "after",
    anchor: await contentAnchor(opened.fileHandle, offset, label, makeError),
  };
}

async function contentAnchor(
  fileHandle: Awaited<ReturnType<typeof openFile>>,
  offset: number,
  label: string,
  makeError: JsonlErrorFactory,
): Promise<string> {
  const anchorStart = Math.max(0, offset - FOLLOW_ANCHOR_BYTES);
  const anchorBytes = offset === anchorStart
    ? Buffer.alloc(0)
    : await readExactly(fileHandle, offset - anchorStart, anchorStart, label, makeError);
  return createHash("sha256").update(anchorBytes).digest("hex");
}

function safeFileSize(size: bigint, label: string, makeError: JsonlErrorFactory): number {
  if (size > BigInt(Number.MAX_SAFE_INTEGER)) {
    throw makeError("reader-unavailable", `${label} session file is too large to address`);
  }
  return Number(size);
}

function sameIdentity(
  left: Readonly<{ dev: bigint; ino: bigint }>,
  right: Readonly<{ dev: bigint; ino: bigint }>,
): boolean {
  return left.dev === right.dev && left.ino === right.ino;
}

function growBlockSize(blockSize: number): number {
  if (blockSize > Math.floor(Number.MAX_SAFE_INTEGER / 2)) {
    return Number.MAX_SAFE_INTEGER;
  }
  return blockSize * 2;
}
