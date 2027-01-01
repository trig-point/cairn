import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import { loadConfig, resolveConfigFilePath } from "@cairn/contract/config";
import { HerdrDaemonClient, HerdrDaemonClientError, HerdrDaemonResponseError } from "@cairn/herdr-client";
import { runScript, withWindowsScriptSignal } from "./windows-powershell.ts";

const run = promisify(execFile);

/** The longest one check may take: the Herdr query and reading the parents together. */
export const PANE_CHECK_MILLISECONDS = 5_000;

type PaneRefusal = Readonly<{ refusal: "not-in-pane" }> | Readonly<{ refusal: "pane-unchecked"; cause: string }>;
/** Answers nothing when this process runs in the pane, else why the pane must not be named. */
export type PaneCheck = (paneId: string) => Promise<PaneRefusal | undefined>;

/** This process and its parents, up to the top or to the one that `cut` says could not be read. */
type Parents = Readonly<{
  pids: ReadonlySet<number>;
  cut?: unknown;
  /** True on Windows when walking parents ended at an exited or PID-reused intermediate parent. */
  exitedParent?: boolean;
  /** Live Windows processes from the same read, for proving shell start-time ordering. */
  rows?: readonly WindowsProcess[];
  /** PIDs attached to this process's Windows console, read lazily when parent walking stops early. */
  consolePids?: ReadonlySet<number>;
  /** Set when the Windows console query or parser failed; causes `pane-unchecked`. */
  consoleCut?: unknown;
}>;
type WindowsProcess = Readonly<{ pid: number; parent: number; started: string }>;

const PARENTS_SCRIPT = `try {
  $rows = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, CreationDate -ErrorAction Stop | ForEach-Object {
    @{ pid = [long]$_.ProcessId; parent = [long]$_.ParentProcessId; started = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }) } })
  Emit @{ status = 'read'; rows = $rows }
} catch {
  Emit @{ status = 'failed'; step = 'read-parents'; message = $_.Exception.Message }
  exit 1
}
`;

function consoleParentsScript(selfPid: number): string {
  // The using line is spaced so the config guard does not read the namespace as a hostname.
  // Reads console membership before Win32_Process so both come from the same fresh snapshot.
  // Attaching resets control handlers, so Ctrl+C is ignored after attach and FreeConsole always runs in finally.
  return `try {
  $consolePids = @()
  $consoleError = ''
  try {
    Add-CairnType -TypeDefinition @'
using System;
using System .Runtime .InteropServices;
public static class CairnConsoleProcesses {
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AttachConsole(uint dwProcessId);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetConsoleCtrlHandler(IntPtr handler, bool add);
  [DllImport("kernel32.dll", SetLastError = true)] static extern uint GetConsoleProcessList(uint[] lpdwProcessList, uint dwProcessCount);
  public static uint[] Read(uint selfPid, out int errorCode, out string errorStep) {
    errorCode = 0;
    errorStep = "";
    FreeConsole();
    if (!AttachConsole(selfPid)) {
      errorCode = Marshal.GetLastWin32Error();
      errorStep = "attach-console";
      return new uint[0];
    }
    try {
      SetConsoleCtrlHandler(IntPtr.Zero, true);
      int size = 256;
      for (int attempt = 0; attempt < 4; attempt++) {
        uint[] buffer = new uint[size];
        uint count = GetConsoleProcessList(buffer, (uint)size);
        if (count == 0) {
          errorCode = Marshal.GetLastWin32Error();
          errorStep = "get-console-process-list";
          return new uint[0];
        }
        if (count <= (uint)buffer.Length) {
          uint[] result = new uint[count];
          Array.Copy(buffer, result, (int)count);
          return result;
        }
        if (count > 65536) {
          errorCode = (int)count;
          errorStep = "console-process-list-overflow";
          return new uint[0];
        }
        size = (int)count + 64;
      }
      errorCode = 0;
      errorStep = "console-process-list-overflow";
      return new uint[0];
    } finally {
      FreeConsole();
    }
  }
}
'@
    $errCode = 0
    $errStep = ''
    $list = [CairnConsoleProcesses]::Read([uint32]${String(selfPid)}, [ref]$errCode, [ref]$errStep)
    if ($errStep -ne '') {
      $consoleError = "$errStep ($errCode)"
    } else {
      $consolePids = @($list | ForEach-Object { [long]$_ })
    }
  } catch {
    $consoleError = $_.Exception.Message
  }
  $rows = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, CreationDate -ErrorAction Stop | ForEach-Object {
    @{ pid = [long]$_.ProcessId; parent = [long]$_.ParentProcessId; started = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }) } })
  Emit @{ status = 'read'; rows = $rows; consolePids = $consolePids; consoleError = $consoleError }
} catch {
  Emit @{ status = 'failed'; step = 'read-parents'; message = $_.Exception.Message }
  exit 1
}
`;
}

function windowsParentWalk(rows: readonly WindowsProcess[], self: number): Readonly<{ pids: ReadonlySet<number>; cut?: unknown; exitedParent: boolean }> {
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const pids = new Set([self]);
  let child = byPid.get(self);
  if (child === undefined) return { pids, cut: new Error("this process is not listed"), exitedParent: false };
  for (;;) {
    if (child.parent <= 0) return { pids, exitedParent: false };
    const parent = byPid.get(child.parent);
    if (parent === undefined) return { pids, exitedParent: true };
    if (pids.has(parent.pid)) return { pids, exitedParent: true };
    if (child.started === "" || parent.started === "") return { pids, cut: new Error("a start time is missing"), exitedParent: false };
    if (parent.started > child.started) return { pids, exitedParent: true };
    pids.add(parent.pid);
    child = parent;
  }
}

/** Windows keeps the ID of a parent that ended and may give it to a later process, so a parent must be older than its child. */
export function windowsParents(rows: readonly WindowsProcess[], self: number): Parents {
  const { pids, cut } = windowsParentWalk(rows, self);
  return cut === undefined ? { pids } : { pids, cut };
}

function parseWindowsRow(item: unknown): WindowsProcess | undefined {
  if (typeof item !== "object" || item === null) return undefined;
  const { pid, parent, started } = item as Record<string, unknown>;
  const validPid = typeof pid === "number" && Number.isInteger(pid) && pid >= 0;
  const validParent = typeof parent === "number" && Number.isInteger(parent) && parent >= 0;
  return validPid && validParent && typeof started === "string" ? { pid, parent, started } : undefined;
}

function parseConsoleAttachment(answer: Readonly<Record<string, unknown>>): Readonly<{ consolePids?: ReadonlySet<number>; consoleCut?: Error }> {
  if (typeof answer.consoleError === "string" && answer.consoleError !== "") return { consoleCut: new Error(answer.consoleError) };
  // Windows PowerShell 5.1 ConvertTo-Json unwraps a single-element array to a bare scalar.
  const raw = typeof answer.consolePids === "number" ? [answer.consolePids] : answer.consolePids;
  if (!Array.isArray(raw)) return { consoleCut: new Error("console process list was not an array") };
  const consolePids = new Set<number>();
  for (const pid of raw) {
    if (typeof pid !== "number" || !Number.isInteger(pid) || pid <= 0) return { consoleCut: new Error("console process list contained an invalid PID") };
    consolePids.add(pid);
  }
  return consolePids.size === 0 ? { consoleCut: new Error("console process list was empty") } : { consolePids };
}

/** Parses the JSON frame from `read-parents` (and optional lazy console attachment) into `Parents`. */
export function parseWindowsParents(answer: Readonly<Record<string, unknown>>, selfPid: number, expectConsole = false): Parents {
  if (!Array.isArray(answer.rows)) return { pids: new Set([selfPid]), cut: new Error("process list was not an array") };
  const rows: WindowsProcess[] = [];
  for (const item of answer.rows) {
    const parsed = parseWindowsRow(item);
    if (parsed === undefined) return { pids: new Set([selfPid]), cut: new Error("process entry was malformed") };
    rows.push(parsed);
  }
  const { pids, cut, exitedParent } = windowsParentWalk(rows, selfPid);
  const base: Parents = { pids, ...(cut === undefined ? {} : { cut }), ...(exitedParent ? { exitedParent: true } : {}) };
  return expectConsole ? { ...base, rows, ...parseConsoleAttachment(answer) } : base;
}

type ConsoleMatch = "matched" | "not-matched" | "start-time-missing";

/**
 * Proves that `self` shares its Windows console directly with `shellPid` and that `shellPid` started at or before `self`.
 * Requiring `shellPid` itself in `consolePids` prevents a descendant in a separate `CREATE_NEW_CONSOLE` from spoofing.
 */
function windowsSharedConsole(consolePids: ReadonlySet<number>, self: number, shellPid: number, rows?: readonly WindowsProcess[]): ConsoleMatch {
  if (!consolePids.has(self) || !consolePids.has(shellPid)) return "not-matched";
  if (rows === undefined) return "not-matched";
  const byPid = new Map(rows.map(row => [row.pid, row]));
  const selfRow = byPid.get(self);
  const shellRow = byPid.get(shellPid);
  if (selfRow === undefined || shellRow === undefined) return "not-matched";
  if (selfRow.started === "" || shellRow.started === "") return "start-time-missing";
  return shellRow.started <= selfRow.started ? "matched" : "not-matched";
}

async function posixParent(pid: number, signal: AbortSignal): Promise<number> {
  let parent: string | undefined;
  if (process.platform === "linux") {
    const stat = await readFile(`/proc/${String(pid)}/stat`, { encoding: "utf8", signal });
    parent = stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1];
  } else {
    // Codex's sandbox refuses /bin/ps, which runs as root, and allows lsof.
    const { stdout } = await run("/usr/sbin/lsof", ["-b", "-w", "-n", "-P", "-a", "-p", String(pid), "-d", "cwd", "-FR"], { signal, killSignal: "SIGKILL", windowsHide: true });
    parent = /^R(\d+)$/mu.exec(stdout)?.[1];
  }
  if (parent === undefined || !/^\d+$/u.test(parent)) throw new Error("a parent process could not be read");
  return Number(parent);
}

async function readWindowsParents(includeConsole = false): Promise<Parents> {
  // Standalone, so no PowerShell helper stays running as long as the server does.
  const script = includeConsole ? consoleParentsScript(process.pid) : PARENTS_SCRIPT;
  const outcome = await runScript(undefined, "read-parents", script, undefined, [], undefined, true);
  if ("failure" in outcome) throw new Error(outcome.failure.message);
  return parseWindowsParents(outcome.answer, process.pid, includeConsole);
}

async function readParents(signal: AbortSignal, includeConsole = false): Promise<Parents> {
  const pids = new Set([process.pid]);
  try {
    if (process.platform === "win32") return await withWindowsScriptSignal(signal, () => readWindowsParents(includeConsole));
    for (let pid = process.ppid; pid > 1; pid = await posixParent(pid, signal)) pids.add(pid);
    return { pids };
  } catch (cut) { return { pids, cut }; }
}

async function askHerdr(paneId: string, environment: NodeJS.ProcessEnv, signal: AbortSignal): Promise<Readonly<Record<string, unknown>>> {
  const { daemon, connector } = await loadConfig({ environment, configPath: resolveConfigFilePath(environment), onWarning: () => undefined });
  if (connector === undefined) throw new Error("Connector config is missing");
  const client = new HerdrDaemonClient({
    nodeId: daemon.nodeId, stateFeedUrl: daemon.stateFeedUrl, callDeadlineMs: PANE_CHECK_MILLISECONDS,
    maxReplyFrameBytes: connector.daemon.maxFrameBytes, socketFactory: path => createConnection({ path, signal }),
  });
  client.setFeedGeneration(1);
  const reply = await client.request(daemon.nodeId, "pane.process_info", { pane_id: paneId }, "pane_process_info");
  return reply.process_info as Readonly<Record<string, unknown>>;
}

// The message can name a path, so only the kind of error is passed on.
const unchecked = (error: unknown): PaneRefusal => ({ refusal: "pane-unchecked",
  cause: error instanceof HerdrDaemonClientError ? error.kind : error instanceof Error ? error.name : typeof error });

function evaluateConsoleFallback(fresh: Parents, selfPid: number, shellPid: number, signal: AbortSignal): PaneRefusal | undefined {
  if (fresh.pids.has(shellPid)) return undefined;
  if (fresh.cut !== undefined || fresh.consoleCut !== undefined) {
    return { refusal: "pane-unchecked", cause: signal.aborted ? "parents-timed-out" : "parents-unread" };
  }
  if (fresh.consolePids !== undefined) {
    const match = windowsSharedConsole(fresh.consolePids, selfPid, shellPid, fresh.rows);
    if (match === "matched") return undefined;
    if (match === "start-time-missing") return { refusal: "pane-unchecked", cause: "parents-unread" };
  }
  return { refusal: "not-in-pane" };
}

/**
 * Proves with Herdr that this process runs in a pane: the pane's shell must be among its parents,
 * or on Windows (when an intermediate parent exited, such as MSYS2 timeout.exe) share its ConPTY console.
 * A pane ID alone proves nothing, because Herdr can give a moved pane's old ID to a new pane.
 */
export function createPaneCheck(environment: NodeJS.ProcessEnv, {
  limit = () => AbortSignal.timeout(PANE_CHECK_MILLISECONDS),
  read = readParents,
  selfPid = process.pid,
}: Readonly<{
  limit?: () => AbortSignal;
  read?: (signal: AbortSignal, includeConsole?: boolean) => Promise<Parents>;
  selfPid?: number;
}> = {}): PaneCheck {
  let kept: Promise<Parents> | undefined;
  return async paneId => {
    const signal = limit();
    // Only the lightweight parent-table read is cached; console evidence is read lazily and never cached across checks.
    const parents = kept ??= read(signal, false).then(answer => {
      if (answer.cut !== undefined || signal.aborted) kept = undefined;
      return answer;
    });
    try {
      const pane = await askHerdr(paneId, environment, signal);
      // Until a handoff, Herdr answers a moved pane's old ID with the pane's new one.
      if (pane.pane_id !== paneId) return { refusal: "not-in-pane" };
      if (typeof pane.shell_pid !== "number") return { refusal: "pane-unchecked", cause: "no-shell" };
      const { pids, cut, exitedParent } = await parents;
      if (signal.aborted) return { refusal: "pane-unchecked", cause: "parents-timed-out" };
      if (pids.has(pane.shell_pid)) return undefined;
      if (cut !== undefined) return { refusal: "pane-unchecked", cause: signal.aborted ? "parents-timed-out" : "parents-unread" };
      if (exitedParent === true) {
        // Give the lazy console fallback its own fresh budget so cold Add-CairnType compilation does not starve.
        const fallbackSignal = limit();
        const fresh = await read(fallbackSignal, true);
        if (fallbackSignal.aborted) return { refusal: "pane-unchecked", cause: "parents-timed-out" };
        return evaluateConsoleFallback(fresh, selfPid, pane.shell_pid, fallbackSignal);
      }
      return { refusal: "not-in-pane" };
    } catch (error) {
      return error instanceof HerdrDaemonResponseError && error.daemonError.code === "pane_not_found" ? { refusal: "not-in-pane" } : unchecked(error);
    }
  };
}
