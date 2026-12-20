import { closeSync, constants, fstatSync, lstatSync, openSync, opendirSync, readSync, realpathSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { RE2JS } from "re2js";

export const FILE_READ_CAP = 200_000;
export const GREP_OUTPUT_CAP = 8_000;
const SCAN_LIMIT = 2_000;
const BYTE_LIMIT = 12_000_000;

export function within(root: string, target: string): boolean {
  const suffix = relative(root, target);
  return suffix !== ".." && !suffix.startsWith(`..${sep}`) && !isAbsolute(suffix);
}

function isMetadata(segment: string): boolean {
  const folded = segment.toLowerCase().replace(/[. ]+$/u, "");
  return folded === ".git" || (process.platform === "win32" && (/^git~\d+$/u.test(folded) || segment.includes(":")));
}

export function safeResolve(root: string, path: string): string {
  if (!path || path.length > 1_024 || path.includes("\0") || isAbsolute(path) || /^[a-z]:/iu.test(path)) {
    throw new Error("invalid repo path");
  }
  const segments = path.split(/[\\/]/u);
  if (segments.some(isMetadata)) throw new Error("path is denied to the critic");
  if (segments.includes("..")) throw new Error("path escapes the repo root");
  const candidate = resolve(root, path);
  if (!within(root, candidate)) throw new Error("path escapes the repo root");
  const canonical = realpathSync.native(candidate);
  if (!within(root, canonical)) throw new Error("path escapes the repo root (via symlink)");
  if (relative(root, canonical).split(sep).some(isMetadata)) throw new Error("path is denied to the critic");
  return canonical;
}

export function readRegularFile(path: string, cap = FILE_READ_CAP): { body: string; size: number } {
  if (!lstatSync(path).isFile()) throw new Error("expected a regular file");
  const descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(descriptor);
    if (!file.isFile()) throw new Error("expected a regular file");
    const buffer = Buffer.alloc(Math.min(cap, file.size));
    const length = readSync(descriptor, buffer, 0, buffer.length, 0);
    return { body: buffer.toString("utf8", 0, length), size: file.size };
  } finally {
    closeSync(descriptor);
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
    if (error instanceof Error && /^(?:invalid repo path|path escapes the repo root|path is denied to the critic|expected a regular file)/u.test(error.message)) {
      return `ERROR: ${error.message}`;
    }
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "ERROR: no such file" : `ERROR: ${name} failed`;
  }
}
