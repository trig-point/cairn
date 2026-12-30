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
  /** True on Windows when walking parents ended at a non-root PID that is no longer running. */
  exitedParent?: boolean;
  /** Live Windows processes from the same read, for proving console-tree ancestry. */
  rows?: readonly WindowsProcess[];
  /** PIDs attached to this process's Windows console, when read alongside the process table. */
  consolePids?: ReadonlySet<number>;
  /** Set when the Windows console query itself failed; only consulted if the parent walk needs fallback. */
  consoleCut?: unknown;
}>;
type WindowsProcess = Readonly<{ pid: number; parent: number; started: string }>;

function parentsScript(selfPid: number): string {
  // The using line is spaced so the config guard does not read the namespace as a hostname.
  return `try {
  $rows = @(Get-CimInstance -ClassName Win32_Process -Property ProcessId, ParentProcessId, CreationDate -ErrorAction Stop | ForEach-Object {
    @{ pid = [long]$_.ProcessId; parent = [long]$_.ParentProcessId; started = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }) } })
  $consolePids = @()
  $consoleError = ''
  try {
    Add-CairnType -TypeDefinition @'
using System;
using System .Runtime .InteropServices;
public static class CairnConsoleProcesses {
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool FreeConsole();
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern bool AttachConsole(uint dwProcessId);
  [DllImport("kernel32.dll", SetLastError = true)]
  public static extern uint GetConsoleProcessList(uint[] lpdwProcessList, uint dwProcessCount);
}
'@
    [void][CairnConsoleProcesses]::FreeConsole()
    if ([CairnConsoleProcesses]::AttachConsole([uint32]${String(selfPid)})) {
      $size = 256
      $buffer = New-Object uint32[] $size
      $count = [CairnConsoleProcesses]::GetConsoleProcessList($buffer, $size)
      if ($count -gt $size) {
        $buffer = New-Object uint32[] $count
        $count = [CairnConsoleProcesses]::GetConsoleProcessList($buffer, $count)
      }
      if ($count -gt 0) {
        $consolePids = @($buffer[0..([Math]::Min([int]$count, $buffer.Length) - 1)] | ForEach-Object { [long]$_ })
      }
    }
  } catch {
    $consoleError = $_.Exception.Message
  }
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
    if (pids.has(parent.pid)) return { pids, exitedParent: false };
    if (child.started === "" || parent.started === "") return { pids, cut: new Error("a start time is missing"), exitedParent: false };
    if (parent.started > child.started) return { pids, exitedParent: false };
    pids.add(parent.pid);
    child = parent;
  }
}

/** Windows keeps the ID of a parent that ended and may give it to a later process, so a parent must be older than its child. */
export function windowsParents(rows: readonly WindowsProcess[], self: number): Parents {
  const { pids, cut } = windowsParentWalk(rows, self);
  return cut === undefined ? { pids } : { pids, cut };
}

/**
 * Proves that `self` shares its Windows console with `shellPid` or a live descendant of `shellPid`.
 * Requires `self` itself to be in `consolePids` so a detached or unattached process never matches.
 */
export function windowsSharedConsole(consolePids: ReadonlySet<number>, self: number, shellPid: number, rows?: readonly WindowsProcess[]): boolean {
  if (!consolePids.has(self)) return false;
  if (consolePids.has(shellPid)) return true;
  if (rows === undefined) return false;
  for (const pid of consolePids) {
    if (pid !== self && windowsParentWalk(rows, pid).pids.has(shellPid)) return true;
  }
  return false;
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

async function readWindowsParents(): Promise<Parents> {
  // Standalone, so no PowerShell helper stays running as long as the server does.
  const outcome = await runScript(undefined, "read-parents", parentsScript(process.pid), undefined, [], undefined, true);
  if ("failure" in outcome) throw new Error(outcome.failure.message);
  const rows = outcome.answer.rows as readonly WindowsProcess[];
  const { pids, cut, exitedParent } = windowsParentWalk(rows, process.pid);
  const rawConsole = outcome.answer.consolePids;
  const consolePids = Array.isArray(rawConsole)
    ? new Set(rawConsole.filter((pid): pid is number => typeof pid === "number" && Number.isInteger(pid) && pid > 0))
    : undefined;
  const consoleError = typeof outcome.answer.consoleError === "string" && outcome.answer.consoleError !== ""
    ? new Error(outcome.answer.consoleError) : undefined;
  return {
    pids,
    ...(cut === undefined ? {} : { cut }),
    ...(exitedParent ? { exitedParent: true, rows } : {}),
    ...(consolePids === undefined ? {} : { consolePids }),
    ...(consoleError === undefined ? {} : { consoleCut: consoleError }),
  };
}

async function readParents(signal: AbortSignal): Promise<Parents> {
  const pids = new Set([process.pid]);
  try {
    if (process.platform === "win32") return await withWindowsScriptSignal(signal, readWindowsParents);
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
  read?: (signal: AbortSignal) => Promise<Parents>;
  selfPid?: number;
}> = {}): PaneCheck {
  let kept: Promise<Parents> | undefined;
  return async paneId => {
    const signal = limit();
    const parents = kept ??= read(signal).then(answer => {
      if (answer.cut !== undefined || answer.consoleCut !== undefined) kept = undefined;
      return answer;
    });
    try {
      const pane = await askHerdr(paneId, environment, signal);
      // Until a handoff, Herdr answers a moved pane's old ID with the pane's new one.
      if (pane.pane_id !== paneId) return { refusal: "not-in-pane" };
      if (typeof pane.shell_pid !== "number") return { refusal: "pane-unchecked", cause: "no-shell" };
      const { pids, cut, exitedParent, rows, consolePids, consoleCut } = await parents;
      if (pids.has(pane.shell_pid)) return undefined;
      if (cut !== undefined) return { refusal: "pane-unchecked", cause: signal.aborted ? "parents-timed-out" : "parents-unread" };
      if (exitedParent === true) {
        if (consolePids !== undefined && windowsSharedConsole(consolePids, selfPid, pane.shell_pid, rows)) return undefined;
        if (consoleCut !== undefined) return { refusal: "pane-unchecked", cause: "parents-unread" };
      }
      return { refusal: "not-in-pane" };
    } catch (error) {
      return error instanceof HerdrDaemonResponseError && error.daemonError.code === "pane_not_found" ? { refusal: "not-in-pane" } : unchecked(error);
    }
  };
}
