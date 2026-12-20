import { win32 } from "node:path";
import type { ToolRunner } from "./launchd.ts";
import { hasArguments, readTaskJobProcesses, runsProgram, windowsCommandLineArguments, type TaskJobReading } from "./windows-job.ts";
import { ASCII_EMIT, quote, runScript, runToolProcess, type StepFailure } from "./windows-powershell.ts";
import { launcherRunsProgram } from "./windows-task.ts";

/**
 * A process running this host's tunnel command from outside every Cairn task job: no stop, restart
 * or uninstall of a task can reach it, so it keeps a second connector on the tunnel (CAI-2777).
 */
export type TunnelProcess = Readonly<{
  pid: number;
  parentPid: number;
  /** Win32_Process CreationDate in UTC; with the PID it names one process, since Windows reuses PIDs. */
  createdAt: string;
  executablePath: string;
  /** Empty when Windows withholds it, as it does for another user's process from a Limited token. */
  commandLine: string;
  /** Null when Windows withholds the owner. */
  ownerSid: string | null;
}>;

export type TunnelProcessReading = Readonly<{ userSid: string; processes: readonly TunnelProcess[] }> | Readonly<{ failure: StepFailure }>;

/** Which processes the read returns: any whose command line contains an identifier, or whose image is one of `programNames`. */
export type TunnelProcessSelection = Readonly<{ identifiers: readonly string[]; programNames: readonly string[] }>;

type TunnelEndOutcome = "ended" | "gone" | "changed" | "running";
/** `outcomes` holds every target settled before a `failure`, so a confirmed end is never lost. */
type TunnelEndReading = Readonly<{ outcomes: readonly Readonly<{ pid: number; outcome: TunnelEndOutcome }>[]; failure?: StepFailure }>;

export type TunnelStrayReaders = Readonly<{
  processes: (selection: TunnelProcessSelection) => Promise<TunnelProcessReading>;
  jobs: (taskName: string) => Promise<TaskJobReading>;
  end: (processes: readonly TunnelProcess[]) => Promise<TunnelEndReading>;
}>;

/**
 * The command the cairn.tunnel launcher runs. `programs` are cloudflared paths the install configured;
 * `launchers` are recorded launcher texts, whose program lines name the path an earlier install used.
 */
export type TunnelCommand = Readonly<{ arguments: readonly string[]; programs: readonly string[]; launchers: readonly string[] }>;

export type TunnelStrayInput = Readonly<{
  /** The tunnel's ID and name, used to find processes and to report the ones that are not Cairn's command. */
  tunnelIdentifiers: readonly string[];
  /** Every Cairn task on this machine, the tunnel's first. */
  taskNames: readonly string[];
  command: TunnelCommand;
}>;

/**
 * `outcomes` are the strays ended, or gone before they could be. `reported` carry the tunnel in a
 * command Cairn does not run and are never ended. `refusal`, when present, names what was left running.
 */
export type TunnelStraySweep = Readonly<{
  outcomes: readonly Readonly<{ process: TunnelProcess; outcome: "ended" | "gone" }>[];
  reported: readonly TunnelProcess[];
  refusal?: string;
}>;

/** How long ending a stray waits for it to exit. */
const END_CEILING_MILLISECONDS = 15_000;

function readProcessesScript(selection: TunnelProcessSelection): string {
  const names = ["cloudflared.exe", ...selection.programNames].map(quote).join(", ");
  const identifiers = selection.identifiers.map(quote).join(", ");
  return `${ASCII_EMIT}try {
  $step = 'read-user'
  $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  $names = @(${names})
  $identifiers = @(${identifiers})
  $step = 'list-processes'
  $processes = @(Get-CimInstance -ClassName Win32_Process | Where-Object {
    $line = [string]$_.CommandLine
    $image = [string]$_.Name
    @($names | Where-Object { [string]::Equals($_, $image, [StringComparison]::OrdinalIgnoreCase) }).Count -gt 0 -or @($identifiers | Where-Object { $line.IndexOf($_, [StringComparison]::OrdinalIgnoreCase) -ge 0 }).Count -gt 0
  } | ForEach-Object {
    $item = $_
    $owner = $null
    try { $answer = Invoke-CimMethod -InputObject $item -MethodName GetOwnerSid; if ($answer.ReturnValue -eq 0) { $owner = [string]$answer.Sid } } catch { $owner = $null }
    if ($null -eq $owner -and $null -eq (Get-Process -Id $item.ProcessId -ErrorAction SilentlyContinue)) { return }
    @{ pid = [long]$item.ProcessId; parentPid = [long]$item.ParentProcessId; createdAt = $item.CreationDate.ToUniversalTime().ToString('o')
       executablePath = [string]$item.ExecutablePath; commandLine = [string]$item.CommandLine; ownerSid = $owner }
  })
  Emit @{ status = 'read'; userSid = $userSid; processes = $processes }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

/** Lists the selected processes with owner and start time; a process that exits while it is read is left out. */
export async function readCloudflaredProcesses(runTool: ToolRunner = runToolProcess, selection: TunnelProcessSelection = { identifiers: [], programNames: [] }): Promise<TunnelProcessReading> {
  const outcome = await runScript(runTool, "read-tunnel-processes", readProcessesScript(selection));
  if ("failure" in outcome) return { failure: outcome.failure };
  const { status, userSid, processes } = outcome.answer;
  if (status !== "read" || typeof userSid !== "string" || !userSid.startsWith("S-1-") || !Array.isArray(processes) || !processes.every(isTunnelProcess)) {
    return { failure: { step: "read-tunnel-processes", message: `the process read's answer did not parse: ${JSON.stringify(outcome.answer)}` } };
  }
  return { userSid, processes };
}

// The handle is taken before the identity check, so the PID cannot name another process by the time it is ended.
// PowerShell's -eq and -ne compare strings linguistically and case-insensitively, so identity checks use ordinal Equals.
function endScript(processes: readonly TunnelProcess[]): string {
  const targets = processes.map((process) => `@{ pid = ${String(process.pid)}; createdAt = ${quote(process.createdAt)}; commandLine = ${quote(process.commandLine)} }`).join(", ");
  return `${ASCII_EMIT}$outcomes = @()
try {
  $step = 'read-user'
  $userSid = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  foreach ($target in @(${targets})) {
    $step = 'open-process'
    $process = Get-Process -Id $target.pid -ErrorAction SilentlyContinue
    if ($null -eq $process) { $outcomes += @{ pid = $target.pid; outcome = 'gone' }; continue }
    try {
      $null = $process.Handle
      $step = 'check-process'
      $current = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($target.pid)"
      if ($null -eq $current -or -not [string]::Equals($current.CreationDate.ToUniversalTime().ToString('o'), $target.createdAt, [StringComparison]::Ordinal)) { $outcomes += @{ pid = $target.pid; outcome = 'gone' }; continue }
      $owner = Invoke-CimMethod -InputObject $current -MethodName GetOwnerSid
      if ($owner.ReturnValue -ne 0 -or -not [string]::Equals([string]$owner.Sid, $userSid, [StringComparison]::Ordinal) -or -not [string]::Equals([string]$current.CommandLine, $target.commandLine, [StringComparison]::Ordinal)) { $outcomes += @{ pid = $target.pid; outcome = 'changed' }; continue }
      $step = 'end-process'
      try { $process.Kill() } catch { if (-not $process.HasExited) { throw }; $outcomes += @{ pid = $target.pid; outcome = 'gone' }; continue }
      $outcomes += @{ pid = $target.pid; outcome = $(if ($process.WaitForExit(${String(END_CEILING_MILLISECONDS)})) { 'ended' } else { 'running' }) }
    } finally { $process.Dispose() }
  }
  Emit @{ status = 'ended'; outcomes = $outcomes }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message; outcomes = $outcomes }
  exit 1
}
`;
}

/** Ends each process only if it still has the start time, owner and command line it was read with. */
async function endTunnelProcesses(processes: readonly TunnelProcess[], runTool: ToolRunner = runToolProcess): Promise<TunnelEndReading> {
  const outcome = await runScript(runTool, "end-tunnel-processes", endScript(processes));
  const targets = new Set(processes.map((process) => process.pid));
  const reported = outcome.answer?.outcomes;
  const settled = Array.isArray(reported) && reported.every((entry) => isEndOutcome(entry) && targets.has(entry.pid)) ? reported as TunnelEndReading["outcomes"] : undefined;
  if ("failure" in outcome) return { outcomes: settled ?? [], failure: outcome.failure };
  const unparsed = { outcomes: settled ?? [], failure: { step: "end-tunnel-processes", message: `the end's answer did not parse: ${JSON.stringify(outcome.answer)}` } };
  if (outcome.answer.status !== "ended" || settled === undefined) return unparsed;
  const byPid = new Map(settled.map((entry) => [entry.pid, entry.outcome]));
  if (settled.length !== processes.length || byPid.size !== processes.length) return unparsed;
  return { outcomes: processes.map((process) => ({ pid: process.pid, outcome: byPid.get(process.pid)! })) };
}

const defaultReaders: TunnelStrayReaders = { processes: (selection) => readCloudflaredProcesses(runToolProcess, selection), jobs: (taskName) => readTaskJobProcesses(taskName), end: (processes) => endTunnelProcesses(processes) };

/**
 * Ends every process outside the Cairn task jobs whose command is exactly the tunnel launcher's,
 * and only when all of them are this user's; any other command carrying the tunnel is reported.
 * The processes are read before the jobs, so a program a task starts in between is never a candidate.
 */
export async function sweepTunnelStrays(input: TunnelStrayInput, readers: TunnelStrayReaders = defaultReaders): Promise<TunnelStraySweep> {
  const none = { outcomes: [], reported: [] };
  const reading = await readers.processes({ identifiers: input.tunnelIdentifiers, programNames: input.command.programs.map((program) => win32.basename(program)) });
  if ("failure" in reading) return { ...none, refusal: `tunnel process read failed: ${reading.failure.step}: ${reading.failure.message}` };
  // Other tunnels can share the executable. Only the command line ties a process to this tunnel.
  let outside = reading.processes.filter((process) => process.commandLine !== "");
  for (const taskName of input.taskNames) {
    if (outside.length === 0) break;
    const job = await readers.jobs(taskName);
    if ("failure" in job) return { ...none, refusal: `job read for ${taskName} failed: ${job.failure.step}: ${job.failure.message}` };
    if (job.job === "absent") continue;
    const members = new Set(job.processes.map((process) => process.pid));
    outside = outside.filter((process) => !members.has(process.pid));
  }
  const strays = outside.filter((process) => hasArguments(process.commandLine, input.command.arguments) && (process.executablePath === "" || knownProgram(process, input.command)));
  const reported = outside.filter((process) => !strays.includes(process) && namesTunnel(process, input.tunnelIdentifiers));
  const blocked = strays.map((process) => [process, blockReason(process, reading.userSid)] as const).filter(([, reason]) => reason !== undefined);
  if (blocked.length > 0) return { outcomes: [], reported, refusal: blocked.map(([process, reason]) => `${describe(process)}: ${reason!}`).join("; ") };
  if (strays.length === 0) return { outcomes: [], reported };
  const ended = await readers.end(strays);
  const outcomes = strays.flatMap((process) => {
    const outcome = ended.outcomes.find((entry) => entry.pid === process.pid)?.outcome;
    return outcome === "ended" || outcome === "gone" ? [{ process, outcome }] : [];
  });
  const unended = ended.outcomes.filter((entry) => entry.outcome === "changed" || entry.outcome === "running")
    .map((entry) => `${describe(strays.find((process) => process.pid === entry.pid)!)}: ${entry.outcome === "running" ? "still running after it was ended" : "changed before it could be ended"}`);
  const failure = ended.failure === undefined ? [] : [`ending stray tunnel processes failed: ${ended.failure.step}: ${ended.failure.message}`];
  const problems = [...unended, ...failure];
  return problems.length === 0 ? { outcomes, reported } : { outcomes, reported, refusal: problems.join("; ") };
}

// The launcher's arguments run by a cloudflared this install configured, or that a recorded launcher names.
function knownProgram(process: TunnelProcess, command: TunnelCommand): boolean {
  return command.programs.some((program) => runsProgram(process, { program, arguments: command.arguments }))
    || command.launchers.some((launcher) => launcherRunsProgram(launcher, process.executablePath, command.arguments));
}

function blockReason(process: TunnelProcess, userSid: string): string | undefined {
  if (process.executablePath === "") return "executable path unreadable";
  if (process.ownerSid === null) return "owner unreadable";
  return process.ownerSid === userSid ? undefined : "owned by another user";
}

function describe(process: TunnelProcess): string {
  return `stray tunnel process ${String(process.pid)} started ${process.createdAt}`;
}

// A `tunnel` argument and the tunnel's ID or name as a whole argument; the installer's own `--tunnel-id` line has no `tunnel` argument.
function namesTunnel(process: TunnelProcess, identifiers: readonly string[]): boolean {
  const argumentList = windowsCommandLineArguments(process.commandLine).slice(1);
  return argumentList.includes("tunnel") && argumentList.some((argument) => identifiers.some((identifier) => identifier === argument || (UUID.test(identifier) && UUID.test(argument) && identifier.toLowerCase() === argument.toLowerCase())));
}

// cloudflared parses a tunnel ID as a case-insensitive UUID; a tunnel name is compared exactly.
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

function isTunnelProcess(value: unknown): value is TunnelProcess {
  if (typeof value !== "object" || value === null) return false;
  const process = value as Record<string, unknown>;
  return Number.isSafeInteger(process.pid) && (process.pid as number) > 0 && Number.isSafeInteger(process.parentPid) && (process.parentPid as number) >= 0
    && typeof process.createdAt === "string" && process.createdAt !== "" && typeof process.executablePath === "string" && typeof process.commandLine === "string"
    && (process.ownerSid === null || (typeof process.ownerSid === "string" && process.ownerSid !== ""));
}

function isEndOutcome(value: unknown): value is Readonly<{ pid: number; outcome: TunnelEndOutcome }> {
  if (typeof value !== "object" || value === null) return false;
  const entry = value as Record<string, unknown>;
  return Number.isSafeInteger(entry.pid) && ["ended", "gone", "changed", "running"].includes(entry.outcome as string);
}
