import { spawn } from "node:child_process";
import { accessSync, constants, lstatSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { chmod, copyFile } from "node:fs/promises";
import { basename, join, relative, sep } from "node:path";
import { GREP_OUTPUT_CAP, readRegularFile, safeResolve, within } from "./seat-repo-tools.ts";
import { killToolProcess } from "./seat-stdio.ts";

export const isNodeScript = (path: string): boolean => /\.[cm]?js$/iu.test(path);

export interface ReviewSeatSemanticSearch {
  /** Trusted executable or wrapper that waits for Chunkhound to finish. */
  readonly command: string;
  readonly config: string;
  /** Immutable, checkpointed DuckDB snapshot for the pinned review head. */
  readonly index: string;
  readonly caBundle?: string;
}

const RESULT_LIMIT = 8;
const SCOPED_CANDIDATES = 32;
const SEARCH_OUTPUT_LIMIT = 128 * 1024;
const SEARCH_TIMEOUT_MS = 45_000;
const STOP_TIMEOUT_MS = 5_000;
const FALLBACK = "semantic search unavailable; use grep/read_file instead";
const UNSUPPORTED_SCOPE = "semantic search unavailable for this path; use grep/read_file instead";
const INVALID_OUTPUT = "semantic search returned unrecognized results; use grep/read_file instead";
const SCOPE_FALLBACK = "semantic search could not verify a full scoped page; use grep/read_file instead";
const NO_MATCHES = "(no semantic matches)";

function snapshotIdentity(index: string): string {
  const file = lstatSync(index, { bigint: true });
  if (!file.isFile() || file.size === 0n || lstatSync(`${index}.wal`, { throwIfNoEntry: false })) {
    throw new Error("Expected a checkpointed DuckDB snapshot");
  }
  return [file.dev, file.ino, file.size, file.mtimeNs, file.ctimeNs].join(":");
}

export function semanticSnapshotAvailable(index: string): boolean {
  try {
    snapshotIdentity(index);
    accessSync(index, constants.R_OK);
    return true;
  } catch { return false; }
}

function backendEnvironment(cwd: string, env: NodeJS.ProcessEnv, caBundle?: string): NodeJS.ProcessEnv {
  const home = join(cwd, "home");
  const temporary = join(cwd, "tmp");
  const { PATH, SystemRoot, SYSTEMROOT } = env;
  return {
    PATH, SystemRoot, SYSTEMROOT, HOME: home, USERPROFILE: home,
    XDG_CONFIG_HOME: join(home, "config"), XDG_CACHE_HOME: join(home, "cache"),
    XDG_DATA_HOME: join(home, "data"), XDG_STATE_HOME: join(home, "state"),
    APPDATA: join(home, "config"), LOCALAPPDATA: join(home, "cache"),
    TMPDIR: temporary, TEMP: temporary, TMP: temporary, NO_COLOR: "1", COLUMNS: "4096",
    ...(caBundle === undefined ? {} : { REQUESTS_CA_BUNDLE: caBundle, SSL_CERT_FILE: caBundle }),
  };
}

interface SearchOutput {
  readonly stdout?: string;
  readonly confirmedExit: boolean;
}

function runSearch(command: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, signal: AbortSignal,
  inSeatSession: boolean): Promise<SearchOutput> {
  return new Promise((resolve) => {
    signal.throwIfAborted();
    const script = isNodeScript(command);
    const child = spawn(script ? process.execPath : command, script ? [command, ...args] : args, {
      cwd, env, stdio: ["ignore", "pipe", "ignore"], detached: process.platform !== "win32" && !inSeatSession, windowsHide: true,
    });
    let stopped = false;
    let stopTimer: NodeJS.Timeout | undefined;
    let size = 0;
    const output: Buffer[] = [];
    const boundCloseWait = () => {
      clearTimeout(stopTimer);
      stopTimer = setTimeout(() => {
        stopped = true;
        child.stdout.destroy();
        child.unref();
        clearTimeout(deadline);
        signal.removeEventListener("abort", stop);
        resolve({ confirmedExit: false });
      }, STOP_TIMEOUT_MS);
    };
    const stop = () => {
      if (stopped) return;
      stopped = true;
      if (child.exitCode === null && child.signalCode === null) killToolProcess(child, env, inSeatSession);
      boundCloseWait();
    };
    const deadline = setTimeout(stop, SEARCH_TIMEOUT_MS);
    signal.addEventListener("abort", stop, { once: true });
    child.stdout.on("data", (chunk: Buffer) => {
      if (stopped) return;
      size += chunk.length;
      if (size > SEARCH_OUTPUT_LIMIT) stop();
      else output.push(chunk);
    });
    child.stdout.on("error", stop);
    child.once("error", stop);
    // An inherited pipe can stay open after exit, when the PID can be reused.
    child.once("exit", () => { if (!stopped) boundCloseWait(); });
    child.once("close", (code) => {
      clearTimeout(deadline);
      clearTimeout(stopTimer);
      signal.removeEventListener("abort", stop);
      resolve(!stopped && code === 0
        ? { confirmedExit: true, stdout: Buffer.concat(output).toString("utf8") }
        : { confirmedExit: true });
    });
  });
}

interface SearchScope {
  readonly target: string;
  readonly directory: boolean;
  readonly filter?: string;
}

function hasControlCharacters(value: string): boolean {
  return Array.from(value).some((character) => character.charCodeAt(0) < 32);
}

function scopeFor(repo: string, path: unknown): SearchScope {
  if (path === undefined || path === ".") return { target: repo, directory: true };
  if (typeof path !== "string" || hasControlCharacters(path)) throw new Error("Invalid semantic search path");
  const target = safeResolve(repo, path);
  if (target === repo) return { target, directory: true };
  const info = statSync(target);
  const directory = info.isDirectory();
  if (!directory && !info.isFile()) throw new Error("Invalid semantic search path");
  const filter = relative(repo, target).split(sep).join("/") + (directory ? "/" : "");
  return { target, directory, filter };
}

function formatHit(repo: string, scope: SearchScope, hit: RegExpMatchArray): string {
  const [, path, first, last] = hit;
  if (path === undefined || /^(?:[\\/]|[a-z]:)/iu.test(path) || hasControlCharacters(path)) throw new Error("Invalid result path");
  const target = safeResolve(repo, path);
  if (scope.directory ? !within(scope.target, target) : scope.target !== target) throw new Error("Result outside scope");
  const start = Number(first);
  const end = Number(last ?? first);
  const { body, size } = readRegularFile(target);
  const lines = body.split(/\r?\n/u);
  const completeLines = lines.length - (Buffer.byteLength(body) < size || lines.at(-1) === "" ? 1 : 0);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      start < 1 || end < start || end > completeLines) throw new Error("Invalid result lines");
  return `${relative(repo, target)}:${start}-${end}\n${lines.slice(start - 1, end).join("\n").slice(0, 800)}`;
}

function formatHits(stdout: string, repo: string, scope: SearchScope, budget: number): string {
  if (!stdout.includes("=== Semantic Search Results ===")) {
    return /^\[INFO\][^\r\n]*No results found for semantic search:/mu.test(stdout) ? NO_MATCHES : INVALID_OUTPUT;
  }
  const hits = [...stdout.matchAll(/^\[(?:[1-9]|[1-9]\d)\] ([^\r\n]+)\r?\n(?:\[INFO\][^\r\n]*\r?\n)?\[INFO\][^\r\n]*\bLines (\d+)(?:-(\d+))?\s*$/gmu)];
  if (!hits.length) return INVALID_OUTPUT;
  const results: string[] = [];
  let rejected = 0;
  for (const hit of hits.slice(0, budget)) {
    try { results.push(formatHit(repo, scope, hit)); } catch { rejected++; }
    if (results.length === RESULT_LIMIT) break;
  }
  if (rejected && results.length < RESULT_LIMIT &&
      (hits.length >= budget || /^\[INFO\][^\r\n]*More results available\./mu.test(stdout))) {
    return SCOPE_FALLBACK;
  }
  if (!results.length && rejected) return FALLBACK;
  const rendered = results.join("\n\n");
  return rendered.length > GREP_OUTPUT_CAP ? `${rendered.slice(0, GREP_OUTPUT_CAP)}\n... [truncated]` : rendered;
}

export function createSemanticSearch(
  backend: ReviewSeatSemanticSearch | undefined, scratchRoot: string, env: NodeJS.ProcessEnv, signal: AbortSignal, inSeatSession = false,
) {
  let scratch: string | undefined;
  let staged = false;
  let safeToRemove = true;
  let queue = Promise.resolve<string | undefined>(undefined);

  async function search(repo: string, args: Record<string, unknown>): Promise<string> {
    const { query, path, ...extra } = args ?? {};
    if (typeof query !== "string" || !query.trim() || query.length > 2_000 ||
        query.includes("\0") || Object.keys(extra).length) return "ERROR: invalid semantic search arguments";
    let scope: SearchScope;
    try { scope = scopeFor(repo, path); } catch { return "ERROR: invalid or inaccessible semantic search path"; }
    if (!backend || !safeToRemove || signal.aborted) return FALLBACK;
    // Chunkhound treats extensionless file filters as directories and rejects these characters.
    if (scope.filter && (/[~*?[\]]/u.test(scope.filter) || scope.filter.includes("..") ||
        (!scope.directory && !basename(scope.target).includes(".")))) return UNSUPPORTED_SCOPE;
    try {
      scratch ??= mkdtempSync(join(scratchRoot, "cairn-seat-index-"));
      const project = join(scratch, "project");
      const index = join(scratch, "index", "snapshot.duckdb");
      if (!staged) {
        const identity = snapshotIdentity(backend.index);
        for (const name of ["project", "index", "home", "tmp"]) mkdirSync(join(scratch, name), { recursive: true });
        try {
          await copyFile(backend.index, index, constants.COPYFILE_EXCL | constants.COPYFILE_FICLONE);
          if (snapshotIdentity(backend.index) !== identity) throw new Error("Snapshot changed during copy");
          await chmod(index, 0o600);
        } catch (error) {
          rmSync(index, { force: true });
          throw error;
        }
        staged = true;
      }
      signal.throwIfAborted();
      const budget = scope.filter === undefined ? RESULT_LIMIT : SCOPED_CANDIDATES;
      const result = await runSearch(backend.command, [
        "search", "--semantic", "--config", backend.config, "--db", index, "--database-provider", "duckdb",
        "--ssl-verify", "--rerank-ssl-verify", "--page-size", String(budget),
        ...(scope.filter === undefined ? [] : [`--path-filter=${scope.filter}`]),
        "--", query.trim(), project,
      ], project, backendEnvironment(scratch, env, backend.caBundle), signal, inSeatSession);
      safeToRemove = result.confirmedExit;
      return result.stdout === undefined ? FALLBACK : formatHits(result.stdout, repo, scope, budget);
    } catch { return FALLBACK; }
  }

  return {
    run(repo: string, args: Record<string, unknown>): Promise<string> {
      const pending = queue.then(() => signal.aborted ? FALLBACK : search(repo, args));
      queue = pending;
      return pending;
    },
    async close(this: void): Promise<void> {
      await queue;
      if (!scratch) return;
      if (safeToRemove) rmSync(scratch, { recursive: true, force: true, maxRetries: 3 });
      else process.emitWarning("Semantic search stopped without confirmed exit. The private index was retained.");
    },
  };
}
