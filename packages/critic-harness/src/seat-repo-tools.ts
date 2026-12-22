import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { RE2JS } from "re2js";

export const FILE_READ_CAP = 200_000;
export const GREP_OUTPUT_CAP = 8_000;
const SCAN_LIMIT = 2_000;
const BYTE_LIMIT = 12_000_000;
export const PAGE_BYTES = 24 * 1024;
const CLOSING_ROOM = 128;
const CUT_MARK = " [line cut]\n";

/** A read that failed; the committed-view server returns it as a tool error. */
export class RepoReadFailure extends Error {}

// Why the path is refused before the filesystem is asked, or undefined.
function pathRefusal(path: string): string | undefined {
  if (!path || path.length > 1_024 || path.includes("\0") || isAbsolute(path) || /^[a-z]:/iu.test(path)) return "invalid repo path";
  const segments = path.split(/[\\/]/u);
  if (segments.some(isMetadata)) return "path is denied to the critic";
  return segments.includes("..") ? "path escapes the repo root" : undefined;
}

/** The path test the pager applies, shared with the list of files a seat is told it can read. */
export function pageablePath(path: string): boolean {
  return pathRefusal(path) === undefined;
}

export function within(root: string, target: string): boolean {
  const suffix = relative(root, target);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

function isMetadata(segment: string): boolean {
  const folded = segment.toLowerCase().replace(/[. ]+$/u, "");
  return folded === ".git" || (process.platform === "win32" && (/^git~\d+$/u.test(folded) || segment.includes(":")));
}

export function safeResolve(root: string, path: string): string {
  const refusal = pathRefusal(path);
  if (refusal !== undefined) throw new Error(refusal);
  const candidate = resolve(root, path);
  if (!within(root, candidate)) throw new Error("path escapes the repo root");
  const canonical = realpathSync.native(candidate);
  if (!within(root, canonical)) throw new Error("path escapes the repo root (via symlink)");
  if (relative(root, canonical).split(sep).some(isMetadata)) throw new Error("path is denied to the critic");
  return canonical;
}

function withRegularFile<Result>(path: string, use: (descriptor: number, size: number) => Result): Result {
  if (!lstatSync(path).isFile()) throw new Error("expected a regular file");
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(descriptor);
    if (!file.isFile()) throw new Error("expected a regular file");
    return use(descriptor, file.size);
  } finally {
    closeSync(descriptor);
  }
}

export function readRegularFile(path: string, cap = FILE_READ_CAP): { body: string; size: number } {
  return withRegularFile(path, (descriptor, size) => {
    const buffer = Buffer.alloc(Math.min(cap, size));
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    return { body: buffer.toString("utf8", 0, length), size };
  });
}

// Holds only the requested page and at most one page of the line being read, whatever the file's size.
function pageCollector(start: number) {
  const room = PAGE_BYTES - CLOSING_ROOM;
  const page: Buffer[] = [];
  let pageSize = 0;
  let parts: Buffer[] = [];
  let kept = 0;
  let length = 0;
  let line = 1;
  let last = start - 1;
  let full = false;
  function push(piece: Buffer): void {
    length += piece.length;
    if (line < start || full || kept > room) return;
    const copy = Buffer.from(piece.subarray(0, room + 1 - kept));
    parts.push(copy);
    kept += copy.length;
  }
  function endLine(): void {
    if (line >= start && !full) {
      full = pageSize + length > room;
      if (!full) { page.push(...parts); pageSize += length; last = line; }
      else if (pageSize === 0) {
        const bytes = Buffer.concat(parts);
        let end = room - CUT_MARK.length;
        while ((bytes[end]! & 0xc0) === 0x80) end--;
        page.push(bytes.subarray(0, end), Buffer.from(CUT_MARK));
        last = line;
      }
    }
    parts = [];
    kept = 0;
    length = 0;
    line++;
  }
  return {
    add(bytes: Buffer): void {
      for (let offset = 0; offset < bytes.length;) {
        const newline = bytes.indexOf(10, offset);
        const end = newline < 0 ? bytes.length : newline + 1;
        push(bytes.subarray(offset, end));
        if (newline >= 0) endLine();
        offset = end;
      }
    },
    finish(): string {
      if (length > 0) endLine();
      const total = line - 1;
      if (start > Math.max(total, 1)) throw new RepoReadFailure(`start_line ${start} is past the end; total lines: ${total}`);
      if (total === 0) return "[empty file; total lines: 0]";
      const body = Buffer.concat(page).toString("utf8");
      const next = last < total ? `next start_line=${last + 1}` : "end of file";
      return `${body}${body.endsWith("\n") ? "" : "\n"}[lines ${start}-${last} of ${total}; ${next}]`;
    },
  };
}

function pageFile(descriptor: number, name: string, start: number, signal: AbortSignal): string {
  const chunk = Buffer.alloc(64 * 1024);
  const text = new TextDecoder("utf-8", { fatal: true });
  const binary = (cause?: unknown) => new RepoReadFailure(`${name} is a binary file and cannot be read`, { cause });
  const check = (bytes?: Buffer) => {
    try { text.decode(bytes, { stream: bytes !== undefined }); } catch (error) { throw binary(error); }
  };
  const page = pageCollector(start);
  for (;;) {
    signal.throwIfAborted();
    const length = readSync(descriptor, chunk, 0, chunk.length, null);
    if (length === 0) break;
    const bytes = chunk.subarray(0, length);
    if (bytes.includes(0)) throw binary();
    check(bytes);
    page.add(bytes);
  }
  check();
  return page.finish();
}

function failureReason(name: string, error: unknown): string {
  if (error instanceof RepoReadFailure) return error.message;
  if (error instanceof Error && /^(?:invalid repo path|path escapes the repo root|path is denied to the critic|expected a regular file)/u.test(error.message)) {
    return error.message;
  }
  return (error as NodeJS.ErrnoException).code === "ENOENT" ? "no such file" : `${name} failed`;
}

/** One page of a file, for local review seats; every failure throws RepoReadFailure. */
export function readPage(root: string, args: Record<string, unknown>, signal: AbortSignal): string {
  const { path, start_line: start = 1 } = args;
  try {
    if (typeof path !== "string") throw new RepoReadFailure("invalid repo path");
    if (typeof start !== "number" || !Number.isSafeInteger(start) || start < 1) {
      throw new RepoReadFailure("start_line must be an integer from 1");
    }
    return withRegularFile(safeResolve(root, path), descriptor => pageFile(descriptor, path, start, signal));
  } catch (error: unknown) {
    throw new RepoReadFailure(failureReason("read_file", error));
  }
}

function* entries(path: string) {
  const directory = opendirSync(path);
  try {
    for (let entry = directory.readSync(); entry; entry = directory.readSync()) yield entry;
  } finally {
    directory.closeSync();
  }
}

function listDirectory(target: string): string {
  const names: string[] = [];
  let visited = 0;
  for (const entry of entries(target)) {
    if (++visited > SCAN_LIMIT || names.length >= 200) { names.push("... [truncated]"); break; }
    if (!isMetadata(entry.name) && entry.name !== "node_modules") names.push(entry.name + (entry.isDirectory() ? "/" : ""));
  }
  return names.join("\n") || "(empty)";
}

function grep(root: string, scope: string, pattern: string, signal: AbortSignal): string {
  let regex: RE2JS;
  try { regex = RE2JS.compile(pattern, /\p{Lu}/u.test(pattern) ? 0 : RE2JS.CASE_INSENSITIVE); }
  catch { return "ERROR: invalid pattern (use RE2 syntax)"; }
  const found: string[] = [];
  let visited = 0;
  let bytes = 0;
  let outputSize = 0;
  let truncated = false;
  let stopped = false;

  function scanFile(path: string): void {
    const { body, size } = readRegularFile(path, Math.min(FILE_READ_CAP, BYTE_LIMIT - bytes));
    bytes += Buffer.byteLength(body);
    if (!body.includes("\0")) {
      for (const [index, line] of body.split("\n").entries()) {
        if (!regex.test(line)) continue;
        const match = `${relative(root, path)}:${index + 1}:${line.slice(0, 1_000)}`;
        if (outputSize + match.length + 1 > GREP_OUTPUT_CAP) { stopped = true; break; }
        outputSize += match.length + 1;
        found.push(match);
      }
    }
    if (size > FILE_READ_CAP) truncated = true;
    if (bytes >= BYTE_LIMIT) stopped = true;
  }

  function scan(path: string, depth: number): void {
    signal.throwIfAborted();
    if (depth > 40) { truncated = true; return; }
    const entryType = lstatSync(path);
    if (entryType.isFile()) scanFile(path);
    if (!entryType.isDirectory()) return;
    for (const entry of entries(path)) {
      if (stopped) break;
      if (++visited > SCAN_LIMIT) { stopped = true; break; }
      if (entry.name.startsWith(".") || isMetadata(entry.name) || entry.name === "node_modules" || !(entry.isFile() || entry.isDirectory())) continue;
      scan(safeResolve(root, relative(root, resolve(path, entry.name))), depth + 1);
    }
  }

  scan(scope, 0);
  if (truncated || stopped) found.push("... [truncated; narrow the path or pattern]");
  return found.join("\n") || "(no matches)";
}

export function runRepoTool(root: string, name: string, args: Record<string, unknown>, signal: AbortSignal): string {
  if (name !== "read_file" && name !== "list_dir" && name !== "grep") return "ERROR: unknown tool";
  const path = args.path === undefined && name !== "read_file" ? "." : args.path;
  if (typeof path !== "string") return "ERROR: invalid repo path";
  try {
    const target = safeResolve(root, path);
    if (name === "list_dir") return listDirectory(target);
    if (name === "grep") {
      if (typeof args.pattern !== "string" || !args.pattern.trim() || args.pattern.length > 512) return "ERROR: invalid pattern";
      return grep(root, target, args.pattern, signal);
    }
    const { body, size } = readRegularFile(target);
    return size > FILE_READ_CAP ? `${body}\n... [truncated at ${FILE_READ_CAP} bytes]` : body;
  } catch (error: unknown) {
    return `ERROR: ${failureReason(name, error)}`;
  }
}
