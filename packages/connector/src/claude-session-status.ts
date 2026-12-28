import { accessSync, constants, lstatSync, openSync, opendirSync, type BigIntStats } from "node:fs";
import { lstat, open, readFile, readdir, type FileHandle } from "node:fs/promises";
import { join } from "node:path";
import {
  CLAUDE_SESSION_STATUSES,
  type ClaudeSessionStatusReading,
  type RawAgentSnapshot,
  type RawFeedEvent,
} from "@cairn/contract/fleet";

import { processTablePlatformFor, readProcessTable, type ProcessTablePlatform } from "./process-table.ts";
import { readWindowsProcessStatuses } from "./windows-process-end.ts";

/**
 * Claude Code writes `<pid>.json` into `<claudeHome>/sessions` for each running harness, with its
 * own status: shell means its turn ended while a background shell still runs. Only these six
 * fields are parsed, and only the status leaves this machine.
 */
export type ClaudeSessionFile = Readonly<{
  pid: number;
  sessionId: string;
  procStart: string;
  status: ClaudeSessionStatusReading;
  statusUpdatedAt: number;
  /** Milliseconds since 1970 on every platform; `procStart` is ticks since boot on Linux. */
  startedAt?: number;
  /** Set where the process's start time could not be compared with the file's. */
  startUnread?: true;
}>;

type ProcessStartTimes = ReadonlyMap<number, number | "unread">;

export type ClaudeSessionFileSource = Readonly<{
  listFileNames(): Promise<readonly string[]>;
  /** Undefined when the file is gone or could not be read. */
  readFile(fileName: string): Promise<string | undefined>;
  /** Values are start times in milliseconds or unreadable identities. A failed lookup returns undefined. */
  readProcessStartTimes(pids: readonly number[]): Promise<ProcessStartTimes | undefined>;
  readLinuxStartTicks?(pid: number): Promise<string | undefined>;
  isAlive(pid: number): boolean;
}>;

const SESSION_FILE_NAME = /^([1-9]\d{0,9})\.json$/u;
const KNOWN_STATUSES: ReadonlySet<string> = new Set(CLAUDE_SESSION_STATUSES);
const MAX_SESSION_FILE_BYTES = 64 * 1024;
const WINDOWS_FILETIME = /^\d{17,19}$/u;
const LINUX_START_TICKS = /^\d+$/u;
// FILETIME counts 100 ns ticks from 1601; this is 1970 in microseconds since 1601.
const FILETIME_EPOCH_OFFSET_MICROSECONDS = 11_644_473_600_000_000n;

/** Undefined when the name is not `<pid>.json`, the text does not match this file's shape, or it names another pid. */
export function parseClaudeSessionFile(fileName: string, text: string): ClaudeSessionFile | undefined {
  const pidText = SESSION_FILE_NAME.exec(fileName)?.[1];
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (pidText === undefined || typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return undefined;
  }
  const record = parsed as Record<string, unknown>;
  const { pid, sessionId, procStart, status, statusUpdatedAt, startedAt } = record;
  if (pid !== Number(pidText) || typeof sessionId !== "string" || sessionId.length === 0
    || typeof procStart !== "string" || typeof statusUpdatedAt !== "number" || !Number.isFinite(statusUpdatedAt)) {
    return undefined;
  }
  return {
    pid,
    sessionId,
    procStart,
    status: typeof status === "string" && KNOWN_STATUSES.has(status) ? status as ClaudeSessionStatusReading : "unread",
    statusUpdatedAt,
    ...(typeof startedAt === "number" && Number.isFinite(startedAt) ? { startedAt } : {}),
  };
}

/**
 * The recorded start in whole microseconds since 1970 for Claude's wall-clock formats.
 * Claude writes either UTC `ps -o lstart=` or Windows creation FILETIME.
 */
export function procStartMicroseconds(procStart: string): number | undefined {
  if (WINDOWS_FILETIME.test(procStart)) {
    return Number(BigInt(procStart) / 10n - FILETIME_EPOCH_OFFSET_MICROSECONDS);
  }
  const instant = Date.parse(`${procStart} UTC`);
  return Number.isFinite(instant) ? instant * 1000 : undefined;
}

type ReadProcStat = (pid: number) => Promise<string>;

async function readLinuxStartTicks(pid: number, readProcStat: ReadProcStat): Promise<string | undefined> {
  try {
    const stat = await readProcStat(pid);
    const commandEnd = stat.lastIndexOf(") ");
    // The command can contain spaces or parentheses, so split after its closing delimiter.
    const startTicks = commandEnd < 0 ? undefined : stat.slice(commandEnd + 2).split(/\s+/u)[19];
    return startTicks !== undefined && LINUX_START_TICKS.test(startTicks) ? startTicks : "unread";
  } catch (error: unknown) {
    const code = (error as NodeJS.ErrnoException).code;
    return code === "ENOENT" || code === "ESRCH" ? undefined : "unread";
  }
}

type ReaderOptions = Readonly<{
  source: ClaudeSessionFileSource;
  onDiagnostic?: (message: string) => void;
  /** Monotonic milliseconds; tests step it. */
  now?: () => number;
  /** Readings older than this, measured from the start of their read, are stamped unread; production uses claudeSessionStampExpiryMs. */
  staleAfterMs?: number;
}>;

/**
 * Stamps each sessionful Claude agent on a complete list with its session file's status. A list
 * starts one read when none is running and is stamped from the last finished read, so the next
 * heartbeat carries what this one found; until a read finishes, every agent reads unread.
 *
 * Wall-clock starts are checked when a pid is first seen or returns after dying. Linux tick
 * starts are checked on each read. A mismatch is stale for good.
 */
export class ClaudeSessionStatusReader {
  readonly #options: ReaderOptions;
  #readings: ReadonlyMap<string, ClaudeSessionStatusReading> = new Map();
  #processStarts: ReadonlyMap<string, number> = new Map();
  // When the read that produced #readings started; undefined until one finishes.
  #readingsFrom: number | undefined;
  #inFlight: Promise<void> | undefined;
  readonly #matched = new Set<string>();
  readonly #stale = new Set<string>();

  public constructor(options: ReaderOptions) {
    this.#options = options;
  }

  public apply(event: RawFeedEvent): RawFeedEvent {
    if (event.event !== "agent.list" || !event.agents.some((snapshot) => snapshot.agent === "claude")) {
      return event;
    }
    this.#inFlight ??= this.#read().finally(() => {
      this.#inFlight = undefined;
    });
    return { ...event, agents: event.agents.map((snapshot) => this.#stamped(snapshot)) };
  }

  /** The session of each live process whose file, ID and start time check out; empty where that cannot be read. */
  public async sessionsByProcess(): Promise<ReadonlyMap<number, string>> {
    try {
      const live = await this.#sessionFilesWithStatus(await this.#readFiles()) ?? [];
      return new Map(live.flatMap((file) => file.startUnread === true ? [] : [[file.pid, file.sessionId] as const]));
    } catch (error: unknown) {
      this.#options.onDiagnostic?.(`Claude sessions could not be read by process: ${String(error)}`);
      return new Map();
    }
  }

  /** Every session a live process may be on, one whose start time is unread too; undefined where that cannot be read. */
  public async liveSessions(): Promise<ReadonlySet<string> | undefined> {
    try {
      const live = await this.#sessionFilesWithStatus(await this.#readFiles());
      return live === undefined ? undefined : new Set(live.map((file) => file.sessionId));
    } catch (error: unknown) {
      this.#options.onDiagnostic?.(`Claude sessions could not be read: ${String(error)}`);
      return undefined;
    }
  }

  /** The read in progress, if any; resolves once its readings are in place. */
  public async settled(): Promise<void> {
    await this.#inFlight;
  }

  /** When the session's running process started, from the read this list began; undefined when unknown. */
  public async processStartedAt(sessionId: string): Promise<number | undefined> {
    await this.settled();
    return this.#processStarts.get(sessionId);
  }

  #stamped(snapshot: RawAgentSnapshot): RawAgentSnapshot {
    const session = snapshot.agent_session;
    if (snapshot.agent !== "claude" || session?.kind !== "id" || session.value.length === 0) {
      return snapshot;
    }
    return { ...snapshot, claude_session_status: this.#fresh() ? this.#readings.get(session.value) ?? "unread" : "unread" };
  }

  #now(): number {
    return (this.#options.now ?? (() => performance.now()))();
  }

  #fresh(): boolean {
    const { staleAfterMs } = this.#options;
    return staleAfterMs === undefined
      || (this.#readingsFrom !== undefined && this.#now() - this.#readingsFrom <= staleAfterMs);
  }

  async #read(): Promise<void> {
    const startedAt = this.#now();
    try {
      const files = await this.#readFiles();
      const live = await this.#sessionFilesWithStatus(files);
      if (live === undefined) {
        this.#readings = new Map();
        this.#processStarts = new Map();
        this.#options.onDiagnostic?.("Claude session status: process start times could not be read; every Claude agent reads unread");
        return;
      }
      const readings = new Map<string, ClaudeSessionStatusReading>();
      const starts = new Map<string, number>();
      for (const file of live) {
        if (file.startedAt !== undefined) starts.set(file.sessionId, Math.max(file.startedAt, starts.get(file.sessionId) ?? 0));
        readings.set(file.sessionId, readings.has(file.sessionId) ? "unread" : file.status);
      }
      this.#readings = readings;
      this.#processStarts = starts;
      this.#readingsFrom = startedAt;
    } catch (error: unknown) {
      this.#readings = new Map();
      this.#processStarts = new Map();
      this.#options.onDiagnostic?.(`Claude session status: the sessions directory could not be listed; every Claude agent reads unread: ${String(error)}`);
    }
  }

  async #readFiles(): Promise<ClaudeSessionFile[]> {
    const { source } = this.#options;
    const fileNames = (await source.listFileNames()).filter((fileName) => SESSION_FILE_NAME.test(fileName));
    const files: ClaudeSessionFile[] = [];
    for (const fileName of fileNames) {
      const text = await source.readFile(fileName);
      const file = text === undefined ? undefined : parseClaudeSessionFile(fileName, text);
      if (file !== undefined) {
        files.push(file);
      }
    }
    return files;
  }

  async #collectLinuxSessionFile(
    file: ClaudeSessionFile,
    key: string,
    readLinuxStartTicks: NonNullable<ClaudeSessionFileSource["readLinuxStartTicks"]>,
    live: ClaudeSessionFile[],
  ): Promise<void> {
    const startTicks = await readLinuxStartTicks(file.pid);
    if (startTicks === "unread") {
      live.push({ ...file, status: "unread", startUnread: true });
    } else if (startTicks === file.procStart) {
      live.push(file);
    } else if (startTicks !== undefined) {
      this.#stale.add(key);
    }
  }

  async #sessionFilesWithStatus(files: readonly ClaudeSessionFile[]): Promise<ClaudeSessionFile[] | undefined> {
    const { source } = this.#options;
    const unchecked: ClaudeSessionFile[] = [];
    const live: ClaudeSessionFile[] = [];
    const { readLinuxStartTicks } = source;
    for (const file of files) {
      const key = `${file.pid}\u0000${file.procStart}`;
      if (this.#stale.has(key)) {
        continue;
      }
      if (readLinuxStartTicks !== undefined && LINUX_START_TICKS.test(file.procStart)) {
        await this.#collectLinuxSessionFile(file, key, readLinuxStartTicks, live);
        continue;
      }
      if (!this.#matched.has(key)) {
        unchecked.push(file);
      } else if (source.isAlive(file.pid)) {
        live.push(file);
      } else {
        this.#matched.delete(key);
      }
    }
    if (unchecked.length === 0) {
      return live;
    }
    const startedAtByPid = await source.readProcessStartTimes(unchecked.map((file) => file.pid));
    if (startedAtByPid === undefined) {
      return undefined;
    }
    for (const file of unchecked) {
      const key = `${file.pid}\u0000${file.procStart}`;
      const tableStart = startedAtByPid.get(file.pid);
      if (tableStart === "unread") {
        // A second file claiming this session cannot settle which process owns it.
        live.push({ ...file, status: "unread", startUnread: true });
        continue;
      }
      if (tableStart === undefined) {
        continue;
      }
      if (Math.round(tableStart * 1000) === procStartMicroseconds(file.procStart)) {
        this.#matched.add(key);
        live.push(file);
      } else {
        this.#stale.add(key);
      }
    }
    return live;
  }
}

export function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error: unknown) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The two calls the source makes on the sessions directory; tests wrap them to see what was opened. */
export type SessionFileSystem = Readonly<{
  lstat(path: string): Promise<BigIntStats>;
  open(path: string, flags: number): Promise<FileHandle>;
}>;

const NODE_SESSION_FILE_SYSTEM: SessionFileSystem = {
  lstat: async (path) => await lstat(path, { bigint: true }),
  open: async (path, flags) => await open(path, flags),
};

// O_NOFOLLOW and O_NONBLOCK are POSIX; Windows leaves them undefined and relies on the lstat and fstat checks.
const SESSION_FILE_OPEN_FLAGS = constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0);

/** The sessions directory as resolved at start; undefined when it is missing, not a directory, a link, or unlistable. */
export type SessionsDirectory = Readonly<{ path: string; dev: bigint; ino: bigint }>;

export function resolveSessionsDirectory(claudeHome: string): SessionsDirectory | undefined {
  const path = join(claudeHome, "sessions");
  try {
    const stats = lstatSync(path, { bigint: true });
    if (!stats.isDirectory() || stats.isSymbolicLink()) {
      return undefined;
    }
    accessSync(path, constants.R_OK | constants.X_OK);
    opendirSync(path).closeSync();
    return { path, dev: stats.dev, ino: stats.ino };
  } catch {
    return undefined;
  }
}

/** Linux hands a deleted folder's inode number to the next one unless it is still open. Kept open for the process's life. */
function holdInodeNumber(path: string): void {
  if (process.platform === "linux") openSync(path, constants.O_RDONLY | constants.O_DIRECTORY);
}

function sessionsFolderAbsent(claudeHome: string): boolean {
  try {
    lstatSync(join(claudeHome, "sessions"));
    return false;
  } catch (error: unknown) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    throw error;
  }
}

/**
 * How old a stamp's readings may be, measured from the start of their read. The read started one heartbeat
 * before the list it stamps, and the reread replacing it may run up to its own timeout.
 */
function claudeSessionStampExpiryMs(heartbeatIntervalMs: number, readTimeoutMs: number): number {
  return heartbeatIntervalMs + readTimeoutMs;
}

/**
 * Checks the session files against the running processes. Only a regular file that is not a
 * link is opened, without following links, and it must be the same file the listing saw; at most
 * 64 KiB + 1 bytes are read. A directory that stops being the one resolved at start fails the listing.
 */
export function claudeSessionFileSource(options: Readonly<{
  /** A Claude home whose folder is not there yet is looked at again on each listing, and pinned once found. */
  sessionsDirectory: SessionsDirectory | Readonly<{ claudeHome: string }>;
  platform: ProcessTablePlatform;
  processTableTimeoutMs: number;
  processTableMaxBufferBytes: number;
  fileSystem?: SessionFileSystem;
}>): ClaudeSessionFileSource {
  const fileSystem = options.fileSystem ?? NODE_SESSION_FILE_SYSTEM;
  const given = options.sessionsDirectory;
  let directory = "claudeHome" in given ? undefined : given;
  if (directory !== undefined) holdInodeNumber(directory.path);
  return {
    listFileNames: async () => {
      if (directory === undefined && "claudeHome" in given) {
        directory = resolveSessionsDirectory(given.claudeHome);
        if (directory !== undefined) holdInodeNumber(directory.path);
        // No folder means no Claude has run here; one that is there and cannot be used is unread.
        if (directory === undefined && sessionsFolderAbsent(given.claudeHome)) return [];
      }
      if (directory === undefined) throw new Error("the Claude sessions folder cannot be read");
      const stats = await fileSystem.lstat(directory.path);
      if (!stats.isDirectory() || stats.isSymbolicLink() || stats.dev !== directory.dev || stats.ino !== directory.ino) {
        throw new Error(`${directory.path} is no longer the sessions directory resolved at start`);
      }
      return await readdir(directory.path);
    },
    readFile: async (fileName) => {
      if (directory === undefined) return undefined;
      const path = join(directory.path, fileName);
      let handle: FileHandle | undefined;
      try {
        const listed = await fileSystem.lstat(path);
        if (!listed.isFile()) {
          return undefined;
        }
        handle = await fileSystem.open(path, SESSION_FILE_OPEN_FLAGS);
        const opened = await handle.stat({ bigint: true });
        if (!opened.isFile() || opened.dev !== listed.dev || opened.ino !== listed.ino) {
          return undefined;
        }
        const buffer = Buffer.alloc(MAX_SESSION_FILE_BYTES + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return bytesRead > MAX_SESSION_FILE_BYTES ? undefined : buffer.subarray(0, bytesRead).toString("utf8");
      } catch {
        return undefined;
      } finally {
        await handle?.close();
      }
    },
    readProcessStartTimes: async (pids) => {
      if (options.platform === "windows") {
        const status = await readWindowsProcessStatuses(pids, AbortSignal.timeout(options.processTableTimeoutMs));
        if (status.status === "failed") return undefined;
        const starts = new Map<number, number | "unread">();
        for (const row of status.rows) {
          if (row.kind === "identity") starts.set(row.pid, row.startedAtMs);
          else if (row.kind === "unread") starts.set(row.pid, "unread");
        }
        return starts;
      }
      const table = await readProcessTable({
        platform: options.platform,
        timeoutMs: options.processTableTimeoutMs,
        maxBufferBytes: options.processTableMaxBufferBytes,
      });
      if (table.kind !== "ok") {
        return undefined;
      }
      const startedAtByPid = new Map<number, number>();
      for (const row of table.rows) {
        if (row.kind === "valid") {
          startedAtByPid.set(row.pid, row.startedAtMs);
        }
      }
      return startedAtByPid;
    },
    isAlive: isProcessAlive,
  };
}

/** The reader, or undefined where there is no process table. */
export function claudeSessionStatusReaderFor(options: Readonly<{
  claudeHome: string;
  platform: NodeJS.Platform;
  processTableTimeoutMs: number;
  processTableMaxBufferBytes: number;
  heartbeatIntervalMs: number;
  readProcStat?: ReadProcStat;
  onDiagnostic?: (message: string) => void;
}>): ClaudeSessionStatusReader | undefined {
  const platform = processTablePlatformFor(options.platform);
  if (platform === undefined) {
    return undefined;
  }
  const readProcStat = options.readProcStat ?? ((pid) => readFile(`/proc/${pid}/stat`, "utf8"));
  return new ClaudeSessionStatusReader({
    source: {
      ...claudeSessionFileSource({
        sessionsDirectory: resolveSessionsDirectory(options.claudeHome) ?? { claudeHome: options.claudeHome },
        platform,
        processTableTimeoutMs: options.processTableTimeoutMs,
        processTableMaxBufferBytes: options.processTableMaxBufferBytes,
      }),
      ...(options.platform === "linux" ? { readLinuxStartTicks: (pid) => readLinuxStartTicks(pid, readProcStat) } : {}),
    },
    staleAfterMs: claudeSessionStampExpiryMs(options.heartbeatIntervalMs, options.processTableTimeoutMs),
    ...(options.onDiagnostic === undefined ? {} : { onDiagnostic: options.onDiagnostic }),
  });
}
