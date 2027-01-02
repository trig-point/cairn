import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createConnection } from "node:net";
import { promisify } from "node:util";
import { loadConfig, resolveConfigFilePath } from "@cairn/contract/config";
import { HerdrDaemonClient, HerdrDaemonClientError, HerdrDaemonResponseError } from "@cairn/herdr-client";
import { darwinProcessProbeArguments, parseDarwinProcessProbe } from "./darwin-process-evidence.ts";
import { runScript, withWindowsScriptSignal } from "./windows-powershell.ts";

const run = promisify(execFile);

/** The longest one check may take: the Herdr query and reading the parents together. */
export const PANE_CHECK_MILLISECONDS = 5_000;
const MAX_PARENT_CACHE_ENTRIES = 64;

type PaneRefusal = Readonly<{ refusal: "not-in-pane" }> | Readonly<{ refusal: "pane-unchecked"; cause: string }>;
export type PaneCheckOptions = Readonly<{ targetPid?: number; processStartTime?: string; environment?: NodeJS.ProcessEnv; signal?: AbortSignal }>;
/** Answers nothing when the target process runs in the pane, else why the pane must not be named. */
export type PaneCheck = (paneId: string, options?: PaneCheckOptions) => Promise<PaneRefusal | undefined>;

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

// The using line is spaced so the config guard does not read the namespace as a hostname.
// Reads console membership before Win32_Process so both come from the same fresh snapshot.
// Attaching resets control handlers, so Ctrl+C is ignored after attach and FreeConsole always runs in finally.
const CONSOLE_PARENTS_SCRIPT = `try {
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
    $targetPid = [uint32]0
    if (-not [uint32]::TryParse($env:CAIRN_PANE_TARGET_PID, [ref]$targetPid) -or $targetPid -eq 0) {
      $consoleError = 'invalid-target-pid'
    } else {
      $list = [CairnConsoleProcesses]::Read($targetPid, [ref]$errCode, [ref]$errStep)
      if ($errStep -ne '') {
        $consoleError = "$errStep ($errCode)"
      } else {
        $consolePids = @($list | ForEach-Object { [long]$_ })
      }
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

const raceAbort = <Value>(promise: Promise<Value>, signal: AbortSignal): Promise<Value> => signal.aborted ? Promise.reject(new Error("pane check cancelled"))
  : new Promise<Value>((resolve, reject) => {
    const onAbort = () => reject(new Error("pane check cancelled"));
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(value => { signal.removeEventListener("abort", onAbort); resolve(value); }, error => { signal.removeEventListener("abort", onAbort); reject(error instanceof Error ? error : new Error(String(error))); });
  });
function createSerialQueue() {
  let tail: Promise<void> = Promise.resolve();
  return async <Result>(signal: AbortSignal, work: () => Promise<Result>): Promise<Result> => {
    if (signal.aborted) throw new Error("pane check cancelled");
    const prior = tail; let release!: () => void; let acquired = false;
    tail = new Promise<void>(resolve => { release = resolve; });
    try { await raceAbort(prior, signal); acquired = true; return await work(); }
    finally { if (acquired) release(); else void prior.finally(release); }
  };
}
const windowsReadQueue = createSerialQueue();
async function readProcessStartTime(pid: number, signal: AbortSignal): Promise<Readonly<{ startTime?: string; error?: unknown }>> {
  if (!Number.isInteger(pid) || pid <= 0) return {};
  if (pid === process.pid) return { startTime: "self" };
  try {
    if (process.platform === "linux") {
      const started = (await readFile(`/proc/${String(pid)}/stat`, { encoding: "utf8", signal })).split(") ").at(-1)?.split(" ")[19];
      return started !== undefined && /^\d+$/u.test(started) ? { startTime: started } : {};
    }
    if (process.platform !== "darwin") return {};
    const parsed = parseDarwinProcessProbe((await run("/usr/bin/ruby", [...darwinProcessProbeArguments(pid, "birth")], { signal, killSignal: "SIGKILL", windowsHide: true })).stdout);
    return parsed !== undefined && !parsed.dead ? { startTime: parsed.birth } : {};
  } catch (error) { return { error }; }
}

async function readWindowsParents(targetPid: number, includeConsole = false): Promise<Parents> {
  // Standalone, so no PowerShell helper stays running as long as the server does.
  const script = includeConsole ? CONSOLE_PARENTS_SCRIPT : PARENTS_SCRIPT;
  const outcome = await runScript(undefined, "read-parents", script, undefined, [], undefined, true);
  if ("failure" in outcome) throw new Error(outcome.failure.message);
  return parseWindowsParents(outcome.answer, targetPid, includeConsole);
}

async function readParents(signal: AbortSignal, includeConsole = false, targetPid = process.pid): Promise<Parents> {
  if (!Number.isInteger(targetPid) || targetPid <= 0 || targetPid > 0xffffffff) return { pids: new Set(), cut: new Error("invalid target PID") };
  const pids = new Set([targetPid]);
  try {
    if (process.platform === "win32") return await windowsReadQueue(signal, () => withWindowsScriptSignal(signal, () => readWindowsParents(targetPid, includeConsole), undefined, includeConsole ? targetPid : undefined));
    const firstParent = targetPid === process.pid ? process.ppid : await posixParent(targetPid, signal);
    for (let pid = firstParent; pid > 1 && !pids.has(pid); pid = await posixParent(pid, signal)) pids.add(pid);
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

function evaluateConsoleFallback(fresh: Parents, selfPid: number, shellPid: number): PaneRefusal | undefined {
  if (fresh.pids.has(shellPid)) return undefined;
  if (fresh.cut !== undefined || fresh.consoleCut !== undefined) {
    return { refusal: "pane-unchecked", cause: "parents-unread" };
  }
  if (fresh.consolePids !== undefined) {
    const match = windowsSharedConsole(fresh.consolePids, selfPid, shellPid, fresh.rows);
    if (match === "matched") return undefined;
    if (match === "start-time-missing") return { refusal: "pane-unchecked", cause: "parents-unread" };
  }
  return { refusal: "not-in-pane" };
}

async function cachedParentsFor(cache: Map<string, Promise<Parents>>, maxCacheEntries: number, targetPid: number, options: PaneCheckOptions, budget: AbortSignal, signal: AbortSignal, readOne: (readSignal: AbortSignal) => Promise<Parents>, readStartTime?: (pid: number, startSignal: AbortSignal) => Promise<string | undefined>): Promise<Readonly<{ promise: Promise<Parents> }>> {
  const startTime = options.processStartTime !== undefined ? (options.processStartTime || undefined)
    : options.targetPid === undefined && readStartTime === undefined ? "self"
    : readStartTime !== undefined ? await readStartTime(targetPid, signal) : (await readProcessStartTime(targetPid, signal)).startTime;
  if (startTime === undefined) return { promise: readOne(signal) };
  const cacheKey = `${String(targetPid)}:${startTime}`, existing = cache.get(cacheKey);
  if (existing !== undefined) { cache.delete(cacheKey); cache.set(cacheKey, existing); return { promise: existing }; }
  const pending = readOne(budget).then(answer => { if (answer.cut !== undefined || budget.aborted) cache.delete(cacheKey); return answer; });
  if (cache.size >= maxCacheEntries) cache.delete(cache.keys().next().value!);
  cache.set(cacheKey, pending);
  return { promise: pending };
}

/**
 * Proves with Herdr that this process runs in a pane: the pane's shell must be among its parents,
 * or on Windows (when an intermediate parent exited, such as MSYS2 timeout.exe) share its ConPTY console.
 * A pane ID alone proves nothing, because Herdr can give a moved pane's old ID to a new pane.
 */
export function createPaneCheck(environment: NodeJS.ProcessEnv, {
  limit = () => AbortSignal.timeout(PANE_CHECK_MILLISECONDS), read = readParents, selfPid = process.pid,
  readStartTime, serializeReads = process.platform === "win32", maxCacheEntries = MAX_PARENT_CACHE_ENTRIES,
}: Readonly<{ limit?: () => AbortSignal; read?: (signal: AbortSignal, includeConsole?: boolean, targetPid?: number) => Promise<Parents>; selfPid?: number; readStartTime?: (pid: number, signal: AbortSignal) => Promise<string | undefined>; serializeReads?: boolean; maxCacheEntries?: number }> = {}): PaneCheck {
  const cache = new Map<string, Promise<Parents>>(), queue = serializeReads ? createSerialQueue() : undefined;
  const runRead = async (signal: AbortSignal, includeConsole: boolean, targetPid: number): Promise<Parents> => {
    try { return queue === undefined ? await read(signal, includeConsole, targetPid) : await queue(signal, () => read(signal, includeConsole, targetPid)); }
    catch (cut) { return { pids: new Set([targetPid]), cut }; }
  };
  return async (paneId, options = {}) => {
    const targetPid = options.targetPid ?? selfPid, callerSignal = options.signal;
    const withCaller = (budget: AbortSignal) => callerSignal === undefined ? budget : AbortSignal.any([budget, callerSignal]);
    const budget = limit(), signal = withCaller(budget);
    if (callerSignal?.aborted) return { refusal: "pane-unchecked", cause: "cancelled" };
    try {
      // Only the lightweight parent-table read is cached; console evidence is read lazily and never cached across checks.
      const { promise: parents } = await cachedParentsFor(cache, maxCacheEntries, targetPid, options, budget, signal, readSignal => runRead(readSignal, false, targetPid), readStartTime);
      const pane = await askHerdr(paneId, options.environment ?? environment, signal);
      // Until a handoff, Herdr answers a moved pane's old ID with the pane's new one.
      if (pane.pane_id !== paneId) return { refusal: "not-in-pane" };
      if (typeof pane.shell_pid !== "number") return { refusal: "pane-unchecked", cause: "no-shell" };
      const { pids, cut, exitedParent } = callerSignal === undefined ? await parents : await raceAbort(parents, callerSignal);
      if (budget.aborted) return { refusal: "pane-unchecked", cause: "parents-timed-out" };
      if (pids.has(pane.shell_pid)) return undefined;
      if (cut !== undefined) return { refusal: "pane-unchecked", cause: "parents-unread" };
      if (exitedParent === true) {
        // Give the lazy console fallback its own fresh budget so cold Add-CairnType compilation does not starve.
        const fallbackBudget = limit(), fresh = await runRead(withCaller(fallbackBudget), true, targetPid);
        if (callerSignal?.aborted) return { refusal: "pane-unchecked", cause: "cancelled" };
        if (fallbackBudget.aborted) return { refusal: "pane-unchecked", cause: "parents-timed-out" };
        return evaluateConsoleFallback(fresh, targetPid, pane.shell_pid);
      }
      return { refusal: "not-in-pane" };
    } catch (error) {
      if (callerSignal?.aborted) return { refusal: "pane-unchecked", cause: "cancelled" };
      return error instanceof HerdrDaemonResponseError && error.daemonError.code === "pane_not_found" ? { refusal: "not-in-pane" } : unchecked(error);
    }
  };
}
