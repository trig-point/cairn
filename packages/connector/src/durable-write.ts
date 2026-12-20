import { createHash, randomUUID } from "node:crypto";
import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, join } from "node:path";

/** A write's outcome, returned rather than thrown so a socket handler can report it and carry on. */
export type DurableWrite = Readonly<{ written: true }> | Readonly<{ written: false; error: string }>;

/** The file system calls a durable write makes, replaceable so a test can fail any one of them. */
export type DurableWriteOperations = Readonly<{
  mkdir(directory: string): void;
  open(path: string, mode: number): number;
  /** Writes up to length bytes from offset and returns how many it wrote, which may be fewer. */
  write(descriptor: number, buffer: Buffer, offset: number, length: number): number;
  fsync(descriptor: number): void;
  close(descriptor: number): void;
  read(path: string): Buffer;
  rename(from: string, to: string): void;
  syncDirectory(directory: string): void;
  remove(path: string): void;
}>;

export const SYSTEM_DURABLE_WRITE_OPERATIONS: DurableWriteOperations = {
  mkdir: (directory) => { mkdirSync(directory, { recursive: true, mode: 0o700 }); },
  open: (path, mode) => openSync(path, "wx", mode),
  write: (descriptor, buffer, offset, length) => writeSync(descriptor, buffer, offset, length),
  fsync: (descriptor) => { fsyncSync(descriptor); },
  close: (descriptor) => { closeSync(descriptor); },
  read: (path) => readFileSync(path),
  rename: (from, to) => { renameSync(from, to); },
  syncDirectory: syncDirectoryEntry,
  remove: (path) => { rmSync(path, { force: true }); },
};

// Node cannot fsync a directory handle on Windows, where NTFS journals the rename itself.
function syncDirectoryEntry(directory: string): void {
  if (process.platform === "win32") return;
  const descriptor = openSync(directory, "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

/**
 * Replaces a file with the exact bytes given: every byte is written to a temporary file beside
 * the target and flushed, the temporary file is read back and its SHA-256 compared, then it is
 * renamed over the target and the directory is flushed. Any failure, cleanup included, is returned.
 */
export function writeFileDurably(path: string, contents: string | Buffer, mode: number, operations: DurableWriteOperations = SYSTEM_DURABLE_WRITE_OPERATIONS): DurableWrite {
  const outcome = writeFileWithRenameProof(path, contents, mode, operations);
  return outcome.written ? outcome : { written: false, error: outcome.error };
}

export function writeFileWithRenameProof(path: string, contents: string | Buffer, mode: number, operations: DurableWriteOperations = SYSTEM_DURABLE_WRITE_OPERATIONS):
  Readonly<{ written: true }> | Readonly<{ written: false; renamed: boolean; error: string }> {
  const buffer = typeof contents === "string" ? Buffer.from(contents, "utf8") : contents;
  const temporary = join(dirname(path), `.${basename(path)}.${randomUUID()}.tmp`);
  let renamed = false;
  try {
    operations.mkdir(dirname(path));
    writeVerifiedTemporary(temporary, buffer, mode, operations);
    operations.rename(temporary, path);
    renamed = true;
    operations.syncDirectory(dirname(path));
    return { written: true };
  } catch (error) {
    if (renamed) return { written: false, renamed, error: `${errorText(error)} after the rename; the new file may not survive a crash` };
    const cleanup = removeQuietly(temporary, operations);
    return { written: false, renamed, error: cleanup === undefined ? errorText(error) : `${errorText(error)}; cleanup also failed: ${cleanup}` };
  }
}

export function writeFileDurablyExclusive(path: string, contents: string | Buffer, mode: number): DurableWrite {
  return writeFileDurably(path, contents, mode, {
    ...SYSTEM_DURABLE_WRITE_OPERATIONS,
    rename(from, to) {
      linkSync(from, to);
      unlinkSync(from);
    },
  });
}

function writeVerifiedTemporary(temporary: string, buffer: Buffer, mode: number, operations: DurableWriteOperations): void {
  const descriptor = operations.open(temporary, mode);
  let closed = false;
  try {
    writeAll(descriptor, buffer, operations);
    operations.fsync(descriptor);
    closed = true;
    operations.close(descriptor);
  } finally {
    if (!closed) closeQuietly(descriptor, operations);
  }
  if (sha256(operations.read(temporary)) !== sha256(buffer)) throw new Error("the written file did not read back as written");
}

function writeAll(descriptor: number, buffer: Buffer, operations: DurableWriteOperations): void {
  let offset = 0;
  while (offset < buffer.length) {
    const count = operations.write(descriptor, buffer, offset, buffer.length - offset);
    if (!Number.isInteger(count) || count <= 0) throw new Error(`the write stopped after ${offset} of ${buffer.length} bytes`);
    offset += count;
  }
}

function sha256(value: Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function closeQuietly(descriptor: number, operations: DurableWriteOperations): void {
  try { operations.close(descriptor); } catch { /* the write's own error is the one reported */ }
}

function removeQuietly(path: string, operations: DurableWriteOperations): string | undefined {
  try { operations.remove(path); return undefined; }
  catch (error) { return errorText(error); }
}

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
