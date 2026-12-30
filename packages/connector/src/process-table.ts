/**
 * Reads the machine's whole process table for the kill report (CAI-2039) and parses Windows start
 * times at the capture's precision for both the initial snapshot and the targeted re-read.
 *
 * This reader requires no built workspace packages, so `smoke/kill-report-probe.mts` can run it on a machine
 * that has Node and nothing built.
 */
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { uptime } from "node:os";
import { isAbsolute, join, sep, win32 } from "node:path";
import { parseWindowsProcessTable, type ProcessTableRow } from "./process-table-rows.ts";

export { parseWindowsProcessTable, type ProcessTableRow } from "./process-table-rows.ts";

export type ProcessTablePlatform = "posix" | "windows";

/** `lstart` keeps whole seconds; CIM `CreationDate` keeps microseconds. */
export const START_TIME_RESOLUTION_MS: Readonly<Record<ProcessTablePlatform, number>> = {
  posix: 1_000,
  windows: 0.001,
};

type ProcessTableFailure = "timeout" | "max-buffer" | "exit" | "spawn" | "unparsed";

export type ProcessTableRead =
  (
    | Readonly<{ kind: "ok"; rows: readonly ProcessTableRow[]; durationMs: number }>
    | Readonly<{ kind: "failed"; reason: ProcessTableFailure; detail: string; durationMs: number }>
  ) & Readonly<{ queueWaitMs?: number | null; queryMs?: number | null; queryElapsedMs?: number | null }>;

type ProcessTableCommand = Readonly<{
  executable: string;
  args: readonly string[];
  env: Readonly<Record<string, string>>;
}>;

type CommandRunResult = Readonly<{
  error: (Error & { code?: unknown; killed?: boolean }) | null;
  stdout: string;
  stderr: string;
}>;

export type CommandRunner = (
  command: ProcessTableCommand,
  limits: Readonly<{ timeoutMs: number; maxBufferBytes: number; signal?: AbortSignal | undefined }>,
) => Promise<CommandRunResult>;

/** `lstart` is five tokens under the C locale, and TZ=UTC makes it an instant without a zone. */
export const POSIX_PROCESS_TABLE_COMMAND: ProcessTableCommand = {
  executable: "ps",
  args: ["-A", "-o", "pid=,ppid=,stat=,lstart=,comm="],
  env: { LC_ALL: "C", TZ: "UTC" },
};

export function windowsProcessTableRows(museCommandLines = false): string {
  const commandLine = museCommandLines ? "; CommandLine = $(if ($_.Name -like 'muse-bin-*.exe') { $_.CommandLine })" : "";
  return `$rows = @(Get-CimInstance -ClassName Win32_Process | ForEach-Object { [ordered]@{ ProcessId = $_.ProcessId; ParentProcessId = $_.ParentProcessId; Name = $_.Name; CreationDate = $(if ($null -eq $_.CreationDate) { $null } else { $_.CreationDate.ToUniversalTime().ToString('o') })${commandLine} } })`;
}

const WINDOWS_PROCESS_TABLE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "[Console]::OutputEncoding = [System.Text.Encoding]::UTF8",
  windowsProcessTableRows(),
  "[Console]::Out.Write((ConvertTo-Json -InputObject $rows -Compress -Depth 2))",
].join("; ");

export const WINDOWS_PROCESS_TABLE_COMMAND: ProcessTableCommand = {
  executable: "powershell.exe",
  args: ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_PROCESS_TABLE_SCRIPT],
  env: {},
};

export function processTablePlatformFor(platform: NodeJS.Platform): ProcessTablePlatform | undefined {
  if (platform === "win32") {
    return "windows";
  }
  if (platform === "darwin" || platform === "linux") {
    return "posix";
  }
  return undefined;
}

function processTableCommandFor(platform: ProcessTablePlatform): ProcessTableCommand {
  return platform === "windows" ? WINDOWS_PROCESS_TABLE_COMMAND : POSIX_PROCESS_TABLE_COMMAND;
}

/**
 * The System32 Windows PowerShell, never one found through PATH; the name unchanged off Windows. host-service's
 * windowsScriptExecutable owns this rule; it is repeated here because this file must load with nothing built.
 */
export function processTablePowerShell(): string {
  if (process.platform !== "win32" || sep !== win32.sep) return "powershell.exe";
  const systemRoot = process.env.SystemRoot;
  if (!systemRoot || !isAbsolute(systemRoot)) throw new Error("Windows system directory unavailable");
  return join(systemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
}

const runProcessTableCommand: CommandRunner = (command, limits) =>
  new Promise((resolveRun) => {
    let executable: string;
    try { executable = command.executable === "powershell.exe" ? processTablePowerShell() : command.executable; }
    catch (error) { resolveRun({ error: error instanceof Error ? error : new Error(String(error)), stdout: "", stderr: "" }); return; }
    const child = execFile(executable, [...command.args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: limits.timeoutMs,
      maxBuffer: limits.maxBufferBytes,
      killSignal: "SIGKILL",
      env: { ...process.env, ...command.env },
    }, (error, stdout, stderr) => {
      limits.signal?.removeEventListener("abort", abort);
      resolveRun({ error, stdout: String(stdout), stderr: String(stderr) });
    });
    const abort = () => { child.kill("SIGKILL"); };
    if (limits.signal?.aborted) abort();
    else limits.signal?.addEventListener("abort", abort, { once: true });
  });

/**
 * A read that hit its timeout or its output limit has failed, and is never parsed as a short
 * table: the rows it would have held are exactly the ones a survivor could be in.
 */
export async function readProcessTable(options: Readonly<{
  platform: ProcessTablePlatform;
  timeoutMs: number;
  maxBufferBytes: number;
  run?: CommandRunner;
  clock?: () => number;
}>): Promise<ProcessTableRead> {
  const clock = options.clock ?? (() => performance.now());
  const startedAtMs = clock();
  const elapsed = (): number => Math.max(0, clock() - startedAtMs);
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs < 1) {
    return { kind: "failed", reason: "timeout", detail: "no time left to read the process table", durationMs: 0 };
  }
  const command = processTableCommandFor(options.platform);
  const result = await (options.run ?? runProcessTableCommand)(command, {
    timeoutMs: Math.floor(options.timeoutMs),
    maxBufferBytes: options.maxBufferBytes,
  });
  if (result.error !== null) {
    return {
      kind: "failed",
      reason: commandFailure(result.error),
      detail: result.stderr.trim() || result.error.message,
      durationMs: elapsed(),
    };
  }
  const rows = options.platform === "windows"
    ? parseWindowsProcessTable(result.stdout)
    : parsePosixProcessTable(result.stdout);
  if (rows === undefined) {
    return {
      kind: "failed",
      reason: "unparsed",
      detail: `${command.executable} output did not parse as a process table`,
      durationMs: elapsed(),
    };
  }
  return { kind: "ok", rows, durationMs: elapsed() };
}

/** Linux ps lstart uses whole seconds for both boot time and time since boot. */
export async function readLinuxProcessClockMs(
  readStat = () => readFile("/proc/stat", "utf8"),
  readUptime = uptime,
): Promise<number | undefined> {
  try {
    const stat = await readStat();
    const bootSeconds = Number(/^btime ([0-9]+)$/mu.exec(stat)?.[1]);
    const uptimeSeconds = readUptime();
    if (!Number.isSafeInteger(bootSeconds) || bootSeconds <= 0 || !Number.isFinite(uptimeSeconds) || uptimeSeconds < 0) return undefined;
    const cutoff = (bootSeconds + Math.floor(uptimeSeconds)) * START_TIME_RESOLUTION_MS.posix;
    return Number.isSafeInteger(cutoff) ? cutoff : undefined;
  } catch {
    return undefined;
  }
}

const runPosixProcessCommand: CommandRunner = (command, limits) =>
  new Promise((resolveRun) => {
    const child = execFile(POSIX_PROCESS_TABLE_COMMAND.executable, [...command.args], {
      encoding: "utf8",
      windowsHide: true,
      timeout: limits.timeoutMs,
      maxBuffer: limits.maxBufferBytes,
      killSignal: "SIGKILL",
      env: { ...process.env, ...command.env },
    }, (error, stdout, stderr) => {
      limits.signal?.removeEventListener("abort", abort);
      resolveRun({ error, stdout: String(stdout), stderr: String(stderr) });
    });
    const abort = () => { child.kill("SIGKILL"); };
    if (limits.signal?.aborted) abort();
    else limits.signal?.addEventListener("abort", abort, { once: true });
  });

/** One process's start time from `ps` for that pid alone, or undefined when it has gone or cannot be read. */
export async function readPosixProcessStartedAtMs(options: Readonly<{
  pid: number;
  timeoutMs: number;
  maxBufferBytes: number;
  signal?: AbortSignal | undefined;
  run?: CommandRunner;
}>): Promise<number | undefined> {
  if (options.timeoutMs < 1 || options.signal?.aborted) return undefined;
  const result = await (options.run ?? runPosixProcessCommand)(
    { ...POSIX_PROCESS_TABLE_COMMAND, args: ["-o", "pid=,ppid=,stat=,lstart=,comm=", "-p", String(options.pid)] },
    { timeoutMs: Math.floor(options.timeoutMs), maxBufferBytes: options.maxBufferBytes,
      ...(options.signal === undefined ? {} : { signal: options.signal }) },
  );
  const rows = result.error === null ? parsePosixProcessTable(result.stdout) : undefined;
  return rows === undefined ? undefined : startedAtOf(rows, options.pid);
}

function startedAtOf(rows: readonly ProcessTableRow[], pid: number): number | undefined {
  const row = rows.find((candidate) => candidate.kind === "valid" && candidate.pid === pid);
  return row?.kind === "valid" ? row.startedAtMs : undefined;
}

function commandFailure(error: Error & { code?: unknown; killed?: boolean }): ProcessTableFailure {
  if (error.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER") {
    return "max-buffer";
  }
  if (error.killed === true) {
    return "timeout";
  }
  return typeof error.code === "number" ? "exit" : "spawn";
}

const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Undefined when the output holds no row at all; a line that does not parse is an unread row. */
export function parsePosixProcessTable(text: string): readonly ProcessTableRow[] | undefined {
  const rows: ProcessTableRow[] = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (trimmed.length === 0) {
      continue;
    }
    rows.push(parsePosixRow(trimmed.split(/\s+/)));
  }
  return rows.length === 0 ? undefined : rows;
}

function parsePosixRow(tokens: readonly string[]): ProcessTableRow {
  const pid = readableId(tokens[0]);
  const parentPid = readableId(tokens[1]);
  const command = tokens.slice(8).join(" ");
  const basename = command.length === 0 ? undefined : command.slice(command.lastIndexOf("/") + 1);
  const unread = (reason: string): ProcessTableRow => ({ kind: "unread", pid, parentPid, basename, reason });
  if (pid === undefined || parentPid === undefined) {
    return unread("pid or parent pid is not an integer");
  }
  if (pid <= 0 || parentPid <= 0) {
    return unread("pid or parent pid is not positive");
  }
  const state = tokens[2];
  if (state === undefined || state.length === 0) {
    return unread("state is empty");
  }
  const startedAtMs = posixStartTime(tokens.slice(3, 8));
  if (startedAtMs === undefined) {
    return unread("start time is not Www Mmm d hh:mm:ss yyyy");
  }
  if (basename === undefined || basename.length === 0) {
    return unread("command is empty");
  }
  return { kind: "valid", pid, parentPid, startedAtMs, state, basename };
}

/** `Www Mmm d hh:mm:ss yyyy`, read as UTC because the command runs with TZ=UTC. */
function posixStartTime(tokens: readonly string[]): number | undefined {
  if (tokens.length !== 5) {
    return undefined;
  }
  const [weekday, monthName, dayText, timeText, yearText] = tokens as [string, string, string, string, string];
  const month = MONTHS.indexOf(monthName);
  const time = /^(\d{2}):(\d{2}):(\d{2})$/.exec(timeText);
  if (!WEEKDAYS.includes(weekday) || month < 0 || !/^\d{1,2}$/.test(dayText)
    || !/^\d{4}$/.test(yearText) || time === null) {
    return undefined;
  }
  const [, hourText, minuteText, secondText] = time as unknown as [string, string, string, string];
  const fields = [Number(yearText), month, Number(dayText), Number(hourText), Number(minuteText), Number(secondText)] as const;
  const instant = Date.UTC(...fields);
  const check = new Date(instant);
  // A rolled-over date such as Feb 31 or 25:00 is not a real start time.
  if (check.getUTCFullYear() !== fields[0] || check.getUTCMonth() !== fields[1]
    || check.getUTCDate() !== fields[2] || check.getUTCHours() !== fields[3]
    || check.getUTCMinutes() !== fields[4] || check.getUTCSeconds() !== fields[5]
    || WEEKDAYS[check.getUTCDay()] !== weekday) {
    return undefined;
  }
  return instant;
}

function readableId(token: string | undefined): number | undefined {
  if (token === undefined || !/^\d+$/.test(token)) {
    return undefined;
  }
  const value = Number(token);
  return Number.isSafeInteger(value) ? value : undefined;
}
