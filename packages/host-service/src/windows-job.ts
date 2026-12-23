import { win32 } from "node:path";
import { parseWindowsTaskName, type WindowsTaskName } from "./windows-task-name.ts";
import { gzipSync } from "node:zlib";
import type { ToolRunner } from "./launchd.ts";
import { WINDOWS_ADD_TYPE_PRELUDE, quote, runScript, runToolProcess, type StepFailure } from "./windows-powershell.ts";
import { WINDOWS_STOP_PIPE_PREFIX, WINDOWS_STOP_REQUEST } from "./windows-stop-pipe.ts";

/** `graceful` is absent when the answer carries none, as Herdr's stop, which has a request of its own, does not. */
export type JobStop = Readonly<{ job: "absent" | "ended"; graceful?: GracefulStop; leftovers?: readonly string[] }> | Readonly<{ failure: StepFailure }>;

/**
 * What the stop request before the hard stop achieved: the program exited, it was still running when
 * the grace ran out, no job member listened, or the graceful steps failed (the hard stop still ran).
 */
export type GracefulStop =
  | Readonly<{ outcome: "exited" | "timed-out" | "no-listener" }>
  | Readonly<{ outcome: "failed"; message: string }>;

/** How long a stop waits for the job's last process to exit after terminating it. */
const JOB_END_CEILING_SECONDS = 15;
const HERDR_STOP_CEILING_MILLISECONDS = 20_000;
// Stop-ScheduledTask can return before the old named job disappears.
const JOB_RESTART_CEILING_MILLISECONDS = 15_000;
/**
 * How long a stop waits for a program that took the stop request to exit before the hard stop. Above
 * the sidecar's and the connector's 10 s hard deadlines; the model relay has none, so a hung relay
 * costs the whole grace. Grace, terminate and teardown (12 + 15 + 15 s) fit the 120 s PowerShell call.
 */
export const WINDOWS_GRACEFUL_STOP_SECONDS = 12;
/** Bounds opening a member's stop pipe and writing the request to it. */
const STOP_PIPE_IO_MILLISECONDS = 1_000;

/**
 * Kernel32 calls PowerShell cannot make safely by itself: it sets a struct field on a copy, so a
 * limit set from PowerShell is silently dropped. Every failure throws with the Win32 error.
 */
const JOB_TYPE = `using System;
using System.ComponentModel;
using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Threading;
public static class CairnTaskJob {
  [StructLayout(LayoutKind.Sequential)] struct BasicLimit { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit { public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  [StructLayout(LayoutKind.Sequential)] struct BasicAccounting { public long TotalUserTime, TotalKernelTime, ThisPeriodTotalUserTime, ThisPeriodTotalKernelTime; public uint TotalPageFaultCount, TotalProcesses, ActiveProcesses, TotalTerminatedProcesses; }
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr CreateJobObject(IntPtr attributes, string name);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern IntPtr OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(IntPtr job, int infoClass, ref ExtendedLimit info, int length);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out ExtendedLimit info, int length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, out BasicAccounting info, int length, IntPtr returned);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern void SetLastError(int code);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool CloseHandle(IntPtr handle);
  const int FileNotFound = 2, AlreadyExists = 183, ExtendedLimitClass = 9, BasicAccountingClass = 1;
  const uint KillOnJobClose = 0x2000, QueryAndTerminate = 0x0004 | 0x0008;
  static Exception Failure(string step) { int code = Marshal.GetLastWin32Error(); return new Exception(step + " failed: " + new Win32Exception(code).Message + " (" + code + ")"); }
  public static IntPtr Join(string name) {
    Stopwatch clock = Stopwatch.StartNew();
    IntPtr job = CreateFreshJob(name, () => { SetLastError(0); return CreateJobObject(IntPtr.Zero, name); }, () => Marshal.GetLastWin32Error(), handle => { if (!CloseHandle(handle)) throw Failure("close existing job " + name); }, () => clock.ElapsedMilliseconds, () => Thread.Sleep(100), ${String(JOB_RESTART_CEILING_MILLISECONDS)});
    try {
      ExtendedLimit limit = new ExtendedLimit();
      limit.Basic.LimitFlags = KillOnJobClose;
      if (!SetInformationJobObject(job, ExtendedLimitClass, ref limit, Marshal.SizeOf(typeof(ExtendedLimit)))) throw Failure("set kill-on-close on " + name);
      ExtendedLimit readBack;
      if (!QueryInformationJobObject(job, ExtendedLimitClass, out readBack, Marshal.SizeOf(typeof(ExtendedLimit)), IntPtr.Zero)) throw Failure("read the limits of " + name);
      if (readBack.Basic.LimitFlags != KillOnJobClose) throw new Exception(name + " reads back limit flags " + readBack.Basic.LimitFlags + ", not kill-on-close alone");
      if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw Failure("join " + name);
      return job;
    } catch { CloseHandle(job); throw; }
  }
  public static IntPtr CreateFreshJob(string name, Func<IntPtr> create, Func<int> error, Action<IntPtr> close, Func<long> elapsed, Action wait, int ceilingMilliseconds) {
    while (true) {
      IntPtr job = create();
      int code = error();
      if (job == IntPtr.Zero) throw new Exception("create job " + name + " failed: " + new Win32Exception(code).Message + " (" + code + ")");
      if (code != AlreadyExists) return job;
      close(job);
      if (elapsed() >= ceilingMilliseconds) throw new Exception("job " + name + " already exists after waiting for teardown");
      wait();
    }
  }
  public static void WaitUntilGone(string name, int ceilingMilliseconds) {
    Stopwatch clock = Stopwatch.StartNew();
    WaitUntilGone(name, () => Open(name), handle => { if (!CloseHandle(handle)) throw Failure("close job " + name); }, () => clock.ElapsedMilliseconds, () => Thread.Sleep(100), ceilingMilliseconds);
  }
  public static void WaitUntilGone(string name, Func<IntPtr> open, Action<IntPtr> close, Func<long> elapsed, Action wait, int ceilingMilliseconds) {
    while (true) {
      IntPtr job = open();
      if (job == IntPtr.Zero) return;
      close(job);
      if (elapsed() >= ceilingMilliseconds) throw new Exception("job " + name + " still exists after waiting for teardown");
      wait();
    }
  }
  public static IntPtr Open(string name) {
    IntPtr job = OpenJobObject(QueryAndTerminate, false, name);
    if (job != IntPtr.Zero) return job;
    if (Marshal.GetLastWin32Error() == FileNotFound) return IntPtr.Zero;
    throw Failure("open job " + name);
  }
  public static int ActiveProcesses(IntPtr job) {
    BasicAccounting accounting;
    if (!QueryInformationJobObject(job, BasicAccountingClass, out accounting, Marshal.SizeOf(typeof(BasicAccounting)), IntPtr.Zero)) throw Failure("count the processes of the job");
    return (int)accounting.ActiveProcesses;
  }
  public static int TerminateAndWait(IntPtr job, int ceilingMilliseconds) {
    if (!TerminateJobObject(job, 1)) throw Failure("terminate the job");
    Stopwatch clock = Stopwatch.StartNew();
    while (true) {
      int active = ActiveProcesses(job);
      if (active == 0 || clock.ElapsedMilliseconds >= ceilingMilliseconds) return active;
      Thread.Sleep(100);
    }
  }
  public static void Close(IntPtr job) { CloseHandle(job); }
}`;

export { JOB_TYPE as WINDOWS_TASK_JOB_SOURCE };

/** The job a task's launcher creates; the task name is already a plain name, so this is one too. */
function jobName(taskName: WindowsTaskName): string {
  return `Global\\cairn-task-${taskName}`;
}

// Compressed so a script that carries a launcher (register, or restore with the previous one) stays
// well under the Windows command-line limit.
const JOB_TYPE_COMPRESSED = gzipSync(Buffer.from(JOB_TYPE, "utf8")).toString("base64");

const loadJobType = (): string =>
  `${WINDOWS_ADD_TYPE_PRELUDE}Add-CairnType -TypeDefinition (New-Object IO.StreamReader (New-Object IO.Compression.GZipStream ((New-Object IO.MemoryStream (,[Convert]::FromBase64String('${JOB_TYPE_COMPRESSED}'))), [IO.Compression.CompressionMode]::Decompress))).ReadToEnd()`;

/**
 * The launcher's first lines: create and join the task's job, or exit non-zero naming the step
 * without starting the program. The handle stays open for the launcher's life; when it closes,
 * Windows ends every process still in the job.
 */
export function launcherJobLines(taskName: WindowsTaskName, note: (text: string) => string, setup: readonly string[] = []): string[] {
  return [
    "try {",
    `  ${loadJobType()}`,
    `  $cairnJob = [CairnTaskJob]::Join(${quote(jobName(taskName))})`,
    ...setup,
    "} catch {",
    note(`"cairn: ${taskName} could not create or join its job, so the program was not started: $($_.Exception.Message)"`),
    "  exit 1",
    "}",
  ].filter((line) => line !== "");
}

/** Waits without retaining a handle that would keep the previous job alive. */
export function jobWaitUntilGoneLines(taskName: WindowsTaskName): string {
  return `if ($null -eq ('CairnTaskJob' -as [type])) { ${loadJobType()} }\n[CairnTaskJob]::WaitUntilGone(${quote(jobName(taskName))}, ${String(JOB_RESTART_CEILING_MILLISECONDS)})`;
}

/** Script lines that set `$jobActive` to the processes the task's job holds, 0 when no process holds the job. */
export function jobReadBackLines(taskName: WindowsTaskName, processIds = false, readMember = ""): string {
  return `  $step = 'read-job'
  ${loadJobType()}
  $jobActive = 0
  ${processIds ? `${loadJobProcessesType()}\n  $jobPids = @()` : ""}
  $jobHandle = [CairnTaskJob]::Open(${quote(jobName(taskName))})
  if ($jobHandle -ne [IntPtr]::Zero) {
    try {
      ${processIds ? `$jobPids = @([CairnTaskJobProcesses]::List($jobHandle))\n      $jobActive = $jobPids.Count`
        : "$jobActive = [CairnTaskJob]::ActiveProcesses($jobHandle)"}${readMember === "" ? "" : `\n${readMember}`}
    } finally { [CairnTaskJob]::Close($jobHandle) }
  }`;
}

/**
 * Asks every job member with a stop pipe to stop, then waits until one of them exits or the grace
 * runs out. The job holds one listener, the program the launcher started, so the wait ends at the
 * program's exit and the hard stop lands inside the launcher's restart pause. Every failure here
 * falls through to the hard stop and is recorded in `$graceful`. The send stays a statement of its
 * own: the ownership rewriter inserts its check in front of it.
 */
function gracefulStopLines(): string {
  return `$graceful = @{ outcome = 'no-listener' }
  $gracefulMembers = @()
  try {
    if ($job -ne [IntPtr]::Zero) {
      $step = 'graceful-stop'
      if ($null -eq ('CairnTaskJobProcesses' -as [type])) { ${WINDOWS_ADD_TYPE_PRELUDE}${loadJobProcessesType()} }
      $gracefulIds = @([CairnTaskJobProcesses]::List($job))
      if ($gracefulIds.Count -gt 0) { $gracefulMembers = @(Get-Process -Id $gracefulIds -ErrorAction SilentlyContinue) }
      $gracefulHeld = @()
      foreach ($gracefulMember in $gracefulMembers) {
        # A handle that failed to open reads as null rather than throwing; such a member exited since
        # the listing, gets no request, and leaves the others to get theirs.
        $gracefulHandle = $gracefulMember.Handle
        if ($null -eq $gracefulHandle -or $gracefulHandle -eq [IntPtr]::Zero) { continue }
        $gracefulHeld += $gracefulMember
      }
      $gracefulCurrent = @([CairnTaskJobProcesses]::List($job))
      $gracefulSent = @()
      foreach ($gracefulMember in $gracefulHeld) {
        if ($gracefulCurrent -notcontains $gracefulMember.Id) { continue }
        $gracefulPipe = [CairnTaskJobProcesses]::OpenStopPipe([uint32]$gracefulMember.Id, ${String(STOP_PIPE_IO_MILLISECONDS)})
        if ($null -eq $gracefulPipe) { continue }
        try {
          [CairnTaskJobProcesses]::SendStop($gracefulPipe, ${String(STOP_PIPE_IO_MILLISECONDS)})
        } finally { $gracefulPipe.Dispose() }
        $gracefulSent += $gracefulMember
      }
      if ($gracefulSent.Count -gt 0) {
        $gracefulExited = [CairnTaskJobProcesses]::WaitForAnyExit([IntPtr[]]@($gracefulSent | ForEach-Object { $_.Handle }), ${String(WINDOWS_GRACEFUL_STOP_SECONDS * 1000)})
        $graceful = @{ outcome = $(if ($gracefulExited) { 'exited' } else { 'timed-out' }) }
      }
    }
  } catch {
    $graceful = @{ outcome = 'failed'; message = [string]$_.Exception.Message }
  } finally {
    $gracefulMembers | ForEach-Object -MemberName Dispose
  }`;
}

/**
 * Opens the job, asks its program to stop, then stops the launcher and ends and waits for every
 * owned process. Sets `$graceful` to what the stop request achieved.
 */
export function stopTaskJobLines(taskName: WindowsTaskName, stopTask: string): string {
  // Opening the job first keeps its last handle alive when stopping the launcher.
  return `$jobName = ${quote(jobName(taskName))}
  $step = 'load-job-type'
  if ($null -eq ('CairnTaskJob' -as [type])) { ${loadJobType()} }
  $step = 'open-job'; $job = [CairnTaskJob]::Open($jobName)
  try {
    ${gracefulStopLines()}
    $step = 'stop-task'
    ${stopTask}
    if ($job -eq [IntPtr]::Zero) { $step = 'open-job'; $job = [CairnTaskJob]::Open($jobName) }
    $active = 0
    if ($job -ne [IntPtr]::Zero) {
      $step = 'end-job'
      $active = [CairnTaskJob]::TerminateAndWait($job, ${String(JOB_END_CEILING_SECONDS * 1000)})
    }
  } finally { if ($job -ne [IntPtr]::Zero) { [CairnTaskJob]::Close($job) } }
  if ($job -ne [IntPtr]::Zero -and $active -eq 0) { $step = 'wait-job-gone'; [CairnTaskJob]::WaitUntilGone($jobName, ${String(JOB_RESTART_CEILING_MILLISECONDS)}) }
`;
}

type HerdrStop = Readonly<{
  launcherPath: string;
  restartHerdr: boolean;
  enabledRecovery?: Readonly<{ guard: string; enable: string }> | undefined;
  identity: Readonly<{ executable: string; socketPath: string; direct: boolean }> | undefined;
}>;

// Agent hooks seen left suspended before their first instruction, so Windows has no program path for them.
const LEFTOVER_HOOK_SCRIPTS = ["kill-guard.mts", "statusline-with-budget.mts"];

// Only the script's file name is reported: the rest of a command line can hold a key.
const DESCRIBE_HERDR_MEMBER = `$describeMember = {
        param($memberId)
        $row = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $memberId"
        $program = [string]$row.Name
        $scriptName = $null
        if ([string]$row.CommandLine -match '^\\s*(?:"[^"]*"|\\S+)\\s+(?:"([^"-][^"]*)"|([^\\s"-][^\\s"]*))') {
          $leaf = ([string]($Matches[1] + $Matches[2]) -split '[\\\\/]')[-1]
          if ($leaf -match '^[\\w.-]+\\.([cm]?[jt]s|ps1|py)$') { $scriptName = $leaf }
        }
        $parent = if ($row) { Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $($row.ParentProcessId)" }
        @{
          gone = !$row
          leftover = $program -ieq 'node.exe' -and @(${LEFTOVER_HOOK_SCRIPTS.map(quote).join(", ")}) -contains $scriptName -and
            ($null -eq $parent -or $parent.CreationDate -gt $row.CreationDate)
          label = (@("PID $memberId", $program, $scriptName) | Where-Object { $_ }) -join ' '
        }
      }`;

// Closing our handle after stopping the launcher must leave a timed-out server alive.
function gracefulHerdrStopLines(taskName: WindowsTaskName, { launcherPath, restartHerdr, identity, enabledRecovery }: HerdrStop, disableTask: string): string {
  const launcherArguments = `-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "${launcherPath}"`;
  const legacyArguments = launcherArguments.replace(" -File ", " -WindowStyle Hidden -File ");
  return `$jobName = ${quote(jobName(taskName))}
  $step = 'verify-herdr'
  if ($null -eq ('CairnTaskJob' -as [type])) { ${loadJobType()} }
  $job = [CairnTaskJob]::Open($jobName)
  $members = @()
  $pipe = $null
  $restorePackagedTask = $false
  $taskStopAttempted = $false
  $active = 0
  try {
    $task = Find-Task $name
    if ($null -eq $task) { throw 'Herdr scheduled task disappeared. Retry the upgrade.' }
    $running = ([string]$task.State) -eq 'Running'
    if ([string]$task.State -notin @('Ready', 'Disabled', 'Running')) { throw 'Herdr task state unverified. Retry the upgrade.' }
    if (!$running -and ($job -eq [IntPtr]::Zero -or [CairnTaskJob]::ActiveProcesses($job) -eq 0)) {
      ${disableTask}
      if ($job -eq [IntPtr]::Zero) { $job = [CairnTaskJob]::Open($jobName) }
      if (([string](Find-Task $name).State) -notin @('Ready', 'Disabled') -or
          ($job -ne [IntPtr]::Zero -and [CairnTaskJob]::ActiveProcesses($job) -gt 0)) {
        throw 'Herdr started during upgrade. Stop Herdr and retry.'
      }
    } else {
      $packaged = $task.Actions.Count -eq 1 -and $task.Actions[0].Execute -like '*cairn-task-host-*.exe'
      if ($packaged -and ${restartHerdr === true && identity?.direct === true ? "$false" : "$true"}) {
        throw 'Herdr runs under the packaged task host. Close its lanes, stop Herdr, and retry.'
      }
      if ($packaged) {
        $hostPath = $task.Actions[0].Execute
        if (!$running -or [IO.Path]::GetDirectoryName($hostPath) -ine ${quote(win32.dirname(launcherPath))} -or
            [IO.Path]::GetFileName($hostPath) -cnotmatch '^cairn-task-host-[0-9a-f]{64}\\.exe$' -or
            $task.Actions[0].Arguments -cne ${quote(`"${launcherPath}"`)}) {
          throw 'Herdr task host unverified. Stop Herdr and retry.'
        }
      } elseif ($task.Actions.Count -ne 1 -or $task.Actions[0].Execute -ine $CairnPowerShell -or
          $task.Actions[0].Arguments -cne ${quote(legacyArguments)}) {
        throw 'Herdr launcher unverified. Stop Herdr and retry.'
      }
      ${identity === undefined ? "throw 'Herdr socket path unknown. Stop Herdr and retry.'" : `${loadJobProcessesType()}
      if ($job -eq [IntPtr]::Zero) { throw 'Herdr job unverified. Stop Herdr and retry.' }
      $ids = [CairnTaskJobProcesses]::List($job)
      if ($ids.Count -eq 0) { throw 'Herdr job is empty. Retry the upgrade.' }
      $members = @(Get-Process -Id $ids -ErrorAction SilentlyContinue)
      $launcherProcessName = [IO.Path]::GetFileNameWithoutExtension($CairnPowerShell)
      $launcherArguments = ' ' + $(if ($packaged) { ${quote(launcherArguments)} } else { $task.Actions[0].Arguments })
      $launchers = @($members | Where-Object {
        if ($_.ProcessName -ine $launcherProcessName) { return $false }
        $candidateId = $_.Id
        $process = Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $candidateId"
        if (!$process.CommandLine -or !$process.CommandLine.EndsWith($launcherArguments, [StringComparison]::Ordinal)) { return $false }
        if (!$packaged) { return $true }
        $parentId = $process.ParentProcessId
        (Get-CimInstance -ClassName Win32_Process -Filter "ProcessId = $parentId").ExecutablePath -ieq $hostPath
      })
      $servers = @($members | Where-Object { [string]::Equals($_.Path, ${quote(identity.executable)}, [StringComparison]::OrdinalIgnoreCase) })
      $launcherCount = $launchers.Count
      $enabled = $task.Settings.Enabled
      if ($servers.Count -ne 1 -or ($running -and $launcherCount -ne 1) -or (!$running -and ($enabled -ne $false -or $launcherCount -ne 0))) {
        throw 'Herdr job processes unverified. Stop Herdr and retry.'
      }
      $server = $servers[0]
      $server.Handle | Out-Null
      ${DESCRIBE_HERDR_MEMBER}
      if ($packaged) {
        $blocking = @($members | Where-Object { $_.Id -ne $server.Id -and $_.Id -ne $launchers[0].Id -and !$_.Path } |
          ForEach-Object { & $describeMember $_.Id } | Where-Object { !$_.gone -and !$_.leftover })
        if ($blocking.Count -gt 0) { throw "Herdr job member unverified ($(@($blocking | ForEach-Object { $_.label }) -join ', ')). Stop Herdr and retry." }
      }
      if ($running) {
        $launcher = $launchers[0]
        $launcher.Handle | Out-Null
        $launcherId = $launcher.Id
      }
      $currentIds = [CairnTaskJobProcesses]::List($job)
      if ($currentIds -notcontains $server.Id -or ($running -and $currentIds -notcontains $launcherId)) {
        throw 'Herdr job processes changed. Retry the upgrade.'
      }
      $pipe = [CairnTaskJobProcesses]::OpenHerdrPipe(${quote(identity.socketPath)}, [uint32]$server.Id)
      if ($null -eq $pipe) { throw 'Herdr socket ownership unverified. Stop Herdr and retry.' }
      if ($packaged -and $enabled -eq $true) {
        ${enabledRecovery === undefined ? "" : "$verifyPackagedTask = { " + enabledRecovery.guard + "\n          Assert-CairnTaskOwnership\n        }\n        & $verifyPackagedTask"}
        ${disableTask}
        $restorePackagedTask = $true
      } elseif (!$packaged) {
        ${disableTask}
      }
      $step = 'stop-herdr'
      $clock = [Diagnostics.Stopwatch]::StartNew()
      if ($running -and !$packaged) {
        [CairnTaskJobProcesses]::PreserveOnClose($jobName)
        Stop-ScheduledTask -TaskPath '\\' -TaskName $name
        if (!$launcher.WaitForExit(${String(HERDR_STOP_CEILING_MILLISECONDS)})) { throw 'Herdr launcher did not stop. Retry the upgrade.' }
      }
      [CairnTaskJobProcesses]::SendHerdrStop($pipe)
      $remaining = [Math]::Max(0, ${String(HERDR_STOP_CEILING_MILLISECONDS)} - [int]$clock.ElapsedMilliseconds)
      if (!$server.WaitForExit($remaining)) { throw 'Herdr did not exit. Stop Herdr and retry.' }
      if ($server.ExitCode -ne 0) { throw 'Herdr exited with an error. Check its session before retrying.' }
      if ($packaged) {
        $currentTask = Find-Task $name
        if ($currentTask.Settings.Enabled -ne $false -or $currentTask.Actions.Count -ne 1 -or
            $currentTask.Actions[0].Execute -ine $hostPath -or $currentTask.Actions[0].Arguments -cne ${quote(`"${launcherPath}"`)}) {
          throw 'Herdr task changed before task stop. Retry the upgrade.'
        }
        $currentIds = [CairnTaskJobProcesses]::List($job)
        $currentMembers = @(if ($currentIds.Count -gt 0) { Get-Process -Id $currentIds -ErrorAction SilentlyContinue })
        try {
          $memberPaths = @{}
          foreach ($member in $currentMembers) { $memberPaths[[long]$member.Id] = $member.Path }
          $restarted = @($currentIds | Where-Object { [string]::Equals($memberPaths[$_], ${quote(identity.executable)}, [StringComparison]::OrdinalIgnoreCase) })
          if ($restarted.Count -gt 0) { throw "Herdr restarted before task stop (PID $($restarted -join ', ')). Stop Herdr and retry." }
          # A respawn can be visible to the job before its executable path is readable.
          $unverified = @($currentIds | Where-Object { $_ -ne $launcherId -and !$memberPaths[$_] } | ForEach-Object { & $describeMember $_ })
          $blocking = @($unverified | Where-Object { !$_.leftover })
          if ($blocking.Count -gt 0) { throw "Herdr job member unverified ($(@($blocking | ForEach-Object { $_.label }) -join ', ')). Stop Herdr and retry." }
          # Stopping the task and closing the job below ends them: the job still kills on close.
          $leftovers = @($unverified | ForEach-Object { $_.label })
          $taskStopAttempted = $true
          Stop-ScheduledTask -TaskPath '\\' -TaskName $name
        } finally {
          $currentMembers | ForEach-Object -MemberName Dispose
        }
        if (!$launcher.WaitForExit(${String(HERDR_STOP_CEILING_MILLISECONDS)})) { throw 'Herdr launcher did not stop. Retry the upgrade.' }
      }`}
    }
  } catch {
    if (!$restorePackagedTask -or $taskStopAttempted) { throw }
    $stopFailure = $_.Exception.Message
    try {
      ${enabledRecovery === undefined ? "throw 'prior task ownership unavailable'" : `& $verifyPackagedTask
      $restoreTask = Find-Task $name
      if ($restoreTask.Settings.Enabled -ne $false -or [string]$restoreTask.State -ne 'Running') { throw 'task is no longer disabled and running' }
      ${enabledRecovery.enable}
      & $verifyPackagedTask
      if ((Find-Task $name).Settings.Enabled -ne $true) { throw 'task enable unconfirmed' }`}
    } catch {
      throw ($stopFailure + ' Task enable state was not restored: ' + $_.Exception.Message + '.')
    }
    throw $stopFailure
  } finally {
    if ($null -ne $pipe) { $pipe.Dispose() }
    $members | ForEach-Object -MemberName Dispose
    if ($job -ne [IntPtr]::Zero) { [CairnTaskJob]::Close($job) }
  }
  if ($job -ne [IntPtr]::Zero) { $step = 'wait-job-gone'; ${jobWaitUntilGoneLines(taskName)} }`;
}

function stopJobScript(taskName: WindowsTaskName, disableFirst: boolean, herdr?: HerdrStop): string {
  const disableTask = `$step = 'disable'
  if ($null -ne (Find-Task $name)) {
    Disable-ScheduledTask -TaskPath '\\' -TaskName $name | Out-Null
    if ((Find-Task $name).Settings.Enabled -ne $false) { throw 'Task disable unconfirmed' }
  }`;
  // Herdr's branch never sets $graceful, and a shared session must not carry one over from an earlier stop.
  return `$name = ${quote(taskName)}
$graceful = $null
$leftovers = @()
try {
  ${herdr === undefined
    ? `${disableFirst ? disableTask : ""}
  ${stopTaskJobLines(taskName, `$task = Find-Task $name
  if ($null -ne $task -and ([string]$task.State) -eq 'Running') { Stop-ScheduledTask -TaskPath '\\' -TaskName $name }`)}`
    : gracefulHerdrStopLines(taskName, herdr, disableTask)}
  $answer = if ($job -eq [IntPtr]::Zero) { @{ status = 'stopped'; job = 'absent' } } else { @{ status = 'stopped'; job = 'ended'; active = $active } }
  if ($null -ne $graceful) { $answer.graceful = $graceful }
  if ($leftovers.Count -gt 0) { $answer.leftovers = $leftovers }
  Emit $answer
} catch {
  $failure = @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  ${herdr === undefined ? "" : "if ($restorePackagedTask -and $taskStopAttempted) { $failure.message += ' Task enable state was not restored after task stop was attempted.' }"}
  if ($null -ne $graceful) { $failure.graceful = $graceful }
  Emit $failure
  exit 1
}
`;
}

/** Stops the task and ends every process in its job; success means the job holds none. */
export async function stopTaskJob(runTool: ToolRunner = runToolProcess, taskName: WindowsTaskName, disableFirst = false, herdr?: HerdrStop): Promise<JobStop> {
  const outcome = await runScript(runTool, "stop-job", stopJobScript(taskName, disableFirst, herdr), undefined, [taskName]);
  if ("failure" in outcome) {
    const graceful = gracefulStop(outcome.answer?.graceful);
    return { failure: { step: outcome.failure.step, message: `${outcome.failure.message}${gracefulNote(graceful)}` } };
  }
  const { status, job, active } = outcome.answer;
  const graceful = gracefulStop(outcome.answer.graceful);
  const unparsed = { failure: { step: "stop-job", message: `the job stop's answer did not parse: ${JSON.stringify(outcome.answer)}` } };
  if (outcome.answer.graceful !== undefined && graceful === undefined) return unparsed;
  const { leftovers } = outcome.answer;
  if (leftovers !== undefined && !(Array.isArray(leftovers) && leftovers.every((label) => typeof label === "string"))) return unparsed;
  const reading = { ...(graceful === undefined ? {} : { graceful }), ...(leftovers === undefined ? {} : { leftovers }) };
  if (status === "stopped" && job === "absent") return { job: "absent", ...reading };
  if (status !== "stopped" || job !== "ended" || typeof active !== "number") return unparsed;
  if (active === 0) return { job: "ended", ...reading };
  return {
    failure: {
      step: "stop-job",
      message: `${jobName(taskName)} still holds ${String(active)} running processes ${String(JOB_END_CEILING_SECONDS)} s after it was terminated${gracefulNote(graceful)}`,
    },
  };
}

/** A line for a stop that ended something the hard way: a program past its graceful stop, or Herdr's leftover hooks. */
export function gracefulStopNote(stop: JobStop): string | undefined {
  if (!("job" in stop)) return undefined;
  if (stop.leftovers !== undefined) return `ended leftover agent hooks: ${stop.leftovers.join(", ")}`;
  if (stop.graceful === undefined) return undefined;
  if (stop.graceful.outcome === "timed-out") return `graceful stop timed out after ${String(WINDOWS_GRACEFUL_STOP_SECONDS)} s, so the program was ended`;
  if (stop.graceful.outcome === "failed") return `graceful stop failed: ${stop.graceful.message}`;
  return undefined;
}

function gracefulNote(graceful: GracefulStop | undefined): string {
  if (graceful === undefined) return "";
  return `; graceful stop: ${graceful.outcome === "failed" ? `failed: ${graceful.message}` : graceful.outcome}`;
}

function gracefulStop(value: unknown): GracefulStop | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { outcome, message } = value as Record<string, unknown>;
  if (outcome === "exited" || outcome === "timed-out" || outcome === "no-listener") return { outcome };
  if (outcome === "failed" && typeof message === "string") return { outcome, message };
  return undefined;
}

/**
 * Lists a job's process ids. Kept out of `JOB_TYPE`: every launcher embeds that type, so a change to
 * it would change the launcher of every registered task.
 */
const JOB_PROCESSES_TYPE = String.raw`using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
using Microsoft.Win32.SafeHandles;
public static class CairnTaskJobProcesses {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern bool WaitNamedPipe(string path, uint timeout);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool QueryInformationJobObject(IntPtr job, int infoClass, IntPtr info, int length, IntPtr returned);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)] static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool GetNamedPipeServerProcessId(SafeFileHandle pipe, out uint pid);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool WriteFile(SafeFileHandle pipe, byte[] bytes, int size, out int written, IntPtr overlapped);
  [DllImport("kernel32.dll", SetLastError = true, CharSet = CharSet.Unicode)] static extern SafeFileHandle OpenJobObject(uint access, bool inherit, string name);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool SetInformationJobObject(SafeFileHandle job, int infoClass, IntPtr info, int length);
  [StructLayout(LayoutKind.Sequential)] struct BasicLimit { public long PerProcessUserTimeLimit, PerJobUserTimeLimit; public uint LimitFlags; public UIntPtr MinimumWorkingSetSize, MaximumWorkingSetSize; public uint ActiveProcessLimit; public UIntPtr Affinity; public uint PriorityClass, SchedulingClass; }
  [StructLayout(LayoutKind.Sequential)] struct IoCounters { public ulong ReadOperations, WriteOperations, OtherOperations, ReadBytes, WriteBytes, OtherBytes; }
  [StructLayout(LayoutKind.Sequential)] struct ExtendedLimit { public BasicLimit Basic; public IoCounters Io; public UIntPtr ProcessMemoryLimit, JobMemoryLimit, PeakProcessMemoryUsed, PeakJobMemoryUsed; }
  public static void PreserveOnClose(string name) {
    using (SafeFileHandle job = OpenJobObject(0x0002 | 0x0004, false, name)) {
      if (job.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error(), "Open Herdr job to preserve its processes");
      const int ExtendedLimitClass = 9;
      const int KillOnJobClose = 0x2000;
      int size = Marshal.SizeOf(typeof(ExtendedLimit));
      int flags = Marshal.OffsetOf(typeof(BasicLimit), "LimitFlags").ToInt32();
      IntPtr info = Marshal.AllocHGlobal(size);
      try {
        if (!QueryInformationJobObject(job.DangerousGetHandle(), ExtendedLimitClass, info, size, IntPtr.Zero)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Read Herdr job limits");
        int currentFlags = Marshal.ReadInt32(info, flags);
        if (currentFlags == 0) return;
        if (currentFlags != KillOnJobClose) throw new InvalidOperationException("Herdr job limits unverified");
        Marshal.WriteInt32(info, flags, 0);
        if (!SetInformationJobObject(job, ExtendedLimitClass, info, size)) throw new Win32Exception(Marshal.GetLastWin32Error(), "Preserve Herdr after stopping its launcher");
        if (!QueryInformationJobObject(job.DangerousGetHandle(), ExtendedLimitClass, info, size, IntPtr.Zero) ||
            Marshal.ReadInt32(info, flags) != 0) throw new InvalidOperationException("Herdr job preservation unconfirmed");
      } finally { Marshal.FreeHGlobal(info); }
    }
  }
  public static SafeFileHandle OpenHerdrPipe(string path, uint serverId) {
    int error;
    return OpenPipe(@"\\.\pipe\" + path, serverId, 0, out error);
  }
  const int FileNotFound = 2, PipeBusy = 231, ServedByAnother = -1;
  // Null when the pipe did not open or another process serves it; error is the CreateFile error, or ServedByAnother.
  static SafeFileHandle OpenPipe(string path, uint serverId, uint flags, out int error) {
    SafeFileHandle pipe = CreateFile(path, 0xC0000000, 0, IntPtr.Zero, 3, flags, IntPtr.Zero);
    error = pipe.IsInvalid ? Marshal.GetLastWin32Error() : 0;
    uint pid;
    if (!pipe.IsInvalid && GetNamedPipeServerProcessId(pipe, out pid) && pid == serverId) return pipe;
    if (!pipe.IsInvalid) error = ServedByAnother;
    pipe.Dispose();
    return null;
  }
  /**
   * Null only when the process serves no stop pipe. Waits at most timeout when every instance is busy, and
   * throws for any other failure, so a pipe that exists but cannot be used is reported, never taken for none.
   */
  public static SafeFileHandle OpenStopPipe(uint serverId, int timeout) {
    string path = ${JSON.stringify(WINDOWS_STOP_PIPE_PREFIX)} + serverId;
    int error;
    SafeFileHandle pipe = OpenPipe(path, serverId, 0x40000000, out error);
    if (pipe == null && error == PipeBusy) {
      if (WaitNamedPipe(path, (uint)timeout)) pipe = OpenPipe(path, serverId, 0x40000000, out error);
      else error = Marshal.GetLastWin32Error();
    }
    if (pipe != null || error == FileNotFound) return pipe;
    if (error == ServedByAnother) throw new InvalidOperationException("the stop pipe for " + serverId + " is served by another process");
    throw new Exception("open the stop pipe for " + serverId + " failed: " + new Win32Exception(error).Message + " (" + error + ")");
  }
  /** Writes the stop request within timeout, then closes the pipe. */
  public static void SendStop(SafeFileHandle pipe, int timeout) {
    byte[] request = System.Text.Encoding.UTF8.GetBytes(${JSON.stringify(WINDOWS_STOP_REQUEST)});
    using (System.IO.FileStream stream = new System.IO.FileStream(pipe, System.IO.FileAccess.Write, 1, true)) {
      try {
        if (!stream.WriteAsync(request, 0, request.Length).Wait(timeout)) throw new TimeoutException("Send stop request timed out");
      } catch (AggregateException error) { throw error.InnerException; }
    }
  }
  /** True when any of the processes exits within timeout. */
  public static bool WaitForAnyExit(IntPtr[] processes, int timeout) {
    WaitHandle[] handles = new WaitHandle[processes.Length];
    try {
      for (int index = 0; index < processes.Length; index++) {
        ManualResetEvent handle = new ManualResetEvent(false);
        handle.SafeWaitHandle = new SafeWaitHandle(processes[index], false);
        handles[index] = handle;
      }
      return WaitHandle.WaitAny(handles, timeout) != WaitHandle.WaitTimeout;
    } finally { foreach (WaitHandle handle in handles) if (handle != null) handle.Dispose(); }
  }
  public static void SendHerdrStop(SafeFileHandle pipe) {
    byte[] request = System.Text.Encoding.UTF8.GetBytes("{\"id\":\"cairn:stop\",\"method\":\"server.stop\",\"params\":{}}\n");
    int written;
    if (!WriteFile(pipe, request, request.Length, out written, IntPtr.Zero) || written != request.Length)
      throw new Win32Exception(Marshal.GetLastWin32Error(), "Send Herdr shutdown request");
  }
  const int ProcessIdListClass = 3, MoreData = 234, CapacityLimit = 65536;
  public static long[] List(IntPtr job) {
    for (int capacity = 64; ; capacity *= 4) {
      int length = 8 + capacity * IntPtr.Size;
      IntPtr buffer = Marshal.AllocHGlobal(length);
      try {
        if (!QueryInformationJobObject(job, ProcessIdListClass, buffer, length, IntPtr.Zero)) {
          int code = Marshal.GetLastWin32Error();
          if (code == MoreData && capacity < CapacityLimit) continue;
          throw new Exception("list the processes of the job failed: " + new Win32Exception(code).Message + " (" + code + ")");
        }
        int assigned = Marshal.ReadInt32(buffer, 0), listed = Marshal.ReadInt32(buffer, 4);
        if (listed != assigned) {
          if (capacity < CapacityLimit) continue;
          throw new Exception("the job lists " + listed + " of its " + assigned + " processes");
        }
        long[] ids = new long[listed];
        for (int index = 0; index < listed; index++) ids[index] = Marshal.ReadIntPtr(buffer, 8 + index * IntPtr.Size).ToInt64();
        return ids;
      } finally { Marshal.FreeHGlobal(buffer); }
    }
  }
}`;

const JOB_PROCESSES_TYPE_COMPRESSED = gzipSync(Buffer.from(JOB_PROCESSES_TYPE, "utf8")).toString("base64");
const loadJobProcessesType = () => `Add-CairnType -TypeDefinition (New-Object IO.StreamReader (New-Object IO.Compression.GZipStream ((New-Object IO.MemoryStream (,[Convert]::FromBase64String('${JOB_PROCESSES_TYPE_COMPRESSED}'))), [IO.Compression.CompressionMode]::Decompress))).ReadToEnd()`;

/** One process in a task's job, as Windows describes it. `createdAt` is its UTC start, empty when Windows gives none. */
export type TaskJobProcess = Readonly<{ pid: number; parentPid: number; executablePath: string; commandLine: string; createdAt?: string }>;

/** `absent` means no process holds the job, so none of the task's processes runs. */
export type TaskJobReading =
  | Readonly<{ job: "absent" }>
  | Readonly<{ job: "present"; processes: readonly TaskJobProcess[] }>
  | Readonly<{ failure: StepFailure }>;

// The ids are listed twice around the description, so a pid reused between the two cannot be described as a member.
function jobProcessesScript(taskName: WindowsTaskName): string {
  return `$jobName = ${quote(jobName(taskName))}
try {
  $step = 'load-job-type'
  ${loadJobType()}
  ${loadJobProcessesType()}
  $step = 'open-job'; $job = [CairnTaskJob]::Open($jobName)
  if ($job -eq [IntPtr]::Zero) { Emit @{ status = 'read'; job = 'absent' }; exit 0 }
  try {
    $step = 'list-job'; $first = @([CairnTaskJobProcesses]::List($job))
    $step = 'describe-processes'
    $described = @()
    if ($first.Count -gt 0) {
      $filter = ($first | ForEach-Object { "ProcessId = $_" }) -join ' OR '
      $described = @(Get-CimInstance -ClassName Win32_Process -Filter $filter | ForEach-Object { @{ pid = [long]$_.ProcessId; parentPid = [long]$_.ParentProcessId; executablePath = [string]$_.ExecutablePath; commandLine = [string]$_.CommandLine; createdAt = $(if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToString('o') } else { '' }) } })
    }
    $step = 'list-job'; $second = @([CairnTaskJobProcesses]::List($job))
  } finally { [CairnTaskJob]::Close($job) }
  Emit @{ status = 'read'; job = 'present'; first = $first; second = $second; processes = $described }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

/** Reads the processes in a task's job; a process that joined or left while it was read is left out. */
export async function readTaskJobProcesses(taskName: string, runTool: ToolRunner = runToolProcess): Promise<TaskJobReading> {
  const name = parseWindowsTaskName(taskName);
  if (typeof name !== "string") return { failure: { step: "read-job-processes", message: name.message } };
  const outcome = await runScript(runTool, "read-job-processes", jobProcessesScript(name), undefined, [name]);
  if ("failure" in outcome) return { failure: outcome.failure };
  const answer = outcome.answer;
  if (answer.status === "read" && answer.job === "absent") return { job: "absent" };
  const unparsed = { failure: { step: "read-job-processes", message: `the job read's answer did not parse: ${JSON.stringify(answer)}` } };
  if (answer.status !== "read" || answer.job !== "present" || !processIds(answer.first) || !processIds(answer.second) || !Array.isArray(answer.processes)) return unparsed;
  const described = answer.processes as unknown[];
  if (!described.every(isTaskJobProcess)) return unparsed;
  const second = new Set(answer.second);
  const members = [...new Set(answer.first.filter((pid) => second.has(pid)))];
  const descriptions = new Map(described.map((process) => [process.pid, process]));
  // A member in both listings that went undescribed would vanish from the inventory, so the read fails instead.
  if (members.some((pid) => !descriptions.has(pid))) return { failure: { step: "read-job-processes", message: "the job read did not describe every process in the job" } };
  return { job: "present", processes: members.map((pid) => descriptions.get(pid)!) };
}

/** What the task runs: its launcher script, and the program and arguments the launcher starts. */
export type TaskProgram = Readonly<{ launcherPath: string; program: string; arguments: readonly string[]; releaseLink?: string }>;

/**
 * The pid of the task's program. The launcher is the one job member that no other member started,
 * runs PowerShell and was given `-File <launcherPath>`; the program is that launcher's only child,
 * running `program` with exactly `arguments`. Any other shape has no pid, so a process left behind
 * by an earlier program is never taken for the current one.
 */
export function taskProgramProcessId(reading: TaskJobReading, expected: TaskProgram): number | undefined {
  if (!("job" in reading) || reading.job !== "present") return undefined;
  const members = new Set(reading.processes.map((process) => process.pid));
  const launchers = reading.processes.filter((process) => !members.has(process.parentPid) && isLauncher(process, expected.launcherPath));
  if (launchers.length !== 1) return undefined;
  const children = reading.processes.filter((process) => process.parentPid === launchers[0]!.pid);
  if (children.length !== 1) return undefined;
  return runsProgram(children[0]!, expected) ? children[0]!.pid : undefined;
}

/** The process runs `program` with exactly `arguments`, read from its command line as Windows splits it. */
export function runsProgram(process: Pick<TaskJobProcess, "executablePath" | "commandLine">, expected: Pick<TaskProgram, "program" | "arguments" | "releaseLink">): boolean {
  return samePathOrdinalIgnoreCase(process.executablePath, expected.program) && hasArguments(process.commandLine, expected.arguments, expected.releaseLink);
}

const RELEASE_FOLDER = /^cairn-[0-9a-f]{40}$/u;

/**
 * Every argument after the executable equals `expected`, in order. With a release link, an expected argument that
 * names the link may instead name one `cairn-<40 lowercase hex>` folder beside it, with the rest unchanged, as the
 * launcher resolves it; every such argument must name the same folder.
 */
export function hasArguments(commandLine: string, expected: readonly string[], releaseLink?: string): boolean {
  const [, ...actual] = windowsCommandLineArguments(commandLine);
  const releases = new Set<string>();
  return actual.length === expected.length
    && actual.every((argument, index) => releaseLink !== undefined && underLink(expected[index]!, releaseLink)
      ? throughLink(argument, expected[index]!, releaseLink, releases) : argument === expected[index])
    && releases.size <= 1;
}

// The launcher always replaces the link, so an argument that still names it was not started by that launcher.
function underLink(expected: string, releaseLink: string): boolean {
  const rest = expected.slice(releaseLink.length);
  return samePathOrdinalIgnoreCase(expected.slice(0, releaseLink.length), releaseLink) && (rest === "" || rest.startsWith("\\"));
}

function throughLink(actual: string, expected: string, releaseLink: string, releases: Set<string>): boolean {
  const rest = expected.slice(releaseLink.length);
  if (!actual.endsWith(rest)) return false;
  const parent = win32.dirname(releaseLink);
  const real = actual.slice(0, actual.length - rest.length);
  const name = real.slice(parent.length + 1);
  if (!samePathOrdinalIgnoreCase(real.slice(0, parent.length), parent) || real[parent.length] !== "\\" || !RELEASE_FOLDER.test(name)) return false;
  releases.add(name);
  return true;
}

function isLauncher(process: TaskJobProcess, launcherPath: string): boolean {
  const launcherArguments = windowsCommandLineArguments(process.commandLine);
  return samePathOrdinalIgnoreCase(win32.basename(process.executablePath), "powershell.exe")
    && launcherArguments.at(-2) === "-File" && samePathOrdinalIgnoreCase(launcherArguments.at(-1) ?? "", launcherPath);
}

/**
 * Splits a command line as Windows' CommandLineToArgvW does: the first word ends at whitespace or,
 * when quoted, at the next quote; after it, 2n backslashes before a quote are n backslashes and the
 * quote toggles quoting, 2n+1 are n backslashes and a literal quote, and other backslashes are literal.
 */
export function windowsCommandLineArguments(commandLine: string): string[] {
  if (commandLine === "") return [];
  const [first, afterFirst] = firstWord(commandLine);
  const parts = [first];
  let position = skipBlanks(commandLine, afterFirst);
  while (position < commandLine.length) {
    const [argument, after] = nextArgument(commandLine, position);
    parts.push(argument);
    position = skipBlanks(commandLine, after);
  }
  return parts;
}

function firstWord(commandLine: string): [string, number] {
  if (commandLine.startsWith('"')) {
    const closing = commandLine.indexOf('"', 1);
    return closing === -1 ? [commandLine.slice(1), commandLine.length] : [commandLine.slice(1, closing), closing + 1];
  }
  const end = commandLine.search(/[ \t]/u);
  return end === -1 ? [commandLine, commandLine.length] : [commandLine.slice(0, end), end];
}

const isBlank = (character: string | undefined): boolean => character === " " || character === "\t";

function skipBlanks(commandLine: string, start: number): number {
  let position = start;
  while (isBlank(commandLine[position])) position += 1;
  return position;
}

function nextArgument(commandLine: string, start: number): [string, number] {
  let argument = "";
  let quoted = false;
  let position = start;
  while (position < commandLine.length && (quoted || !isBlank(commandLine[position]))) {
    const backslashes = commandLine.slice(position).search(/[^\\]/u);
    const count = backslashes === -1 ? commandLine.length - position : backslashes;
    position += count;
    if (commandLine[position] !== '"') {
      argument += count > 0 ? "\\".repeat(count) : commandLine[position];
      if (count === 0) position += 1;
      continue;
    }
    argument += "\\".repeat(Math.floor(count / 2)) + (count % 2 === 1 ? '"' : "");
    if (count % 2 === 0) quoted = !quoted;
    position += 1;
  }
  return [argument, position];
}

/**
 * Windows' OrdinalIgnoreCase: each UTF-16 code unit is uppercased on its own, then compared by value.
 * No locale and no Unicode normalization, because NTFS names are opaque code units (CAI-2777).
 */
export function samePathOrdinalIgnoreCase(left: string, right: string): boolean {
  if (left.length !== right.length) return false;
  for (let index = 0; index < left.length; index += 1) {
    if (upperUnit(left.charCodeAt(index)) !== upperUnit(right.charCodeAt(index))) return false;
  }
  return true;
}

// A mapping that changes length, such as German sharp s to SS, is not a simple case mapping, so the code unit remains unchanged.
function upperUnit(unit: number): number {
  const upper = String.fromCharCode(unit).toUpperCase();
  return upper.length === 1 ? upper.charCodeAt(0) : unit;
}

function processIds(value: unknown): value is number[] {
  return Array.isArray(value) && value.every((pid) => Number.isSafeInteger(pid) && (pid as number) > 0);
}

function isTaskJobProcess(value: unknown): value is TaskJobProcess {
  if (typeof value !== "object" || value === null) return false;
  const process = value as Record<string, unknown>;
  return Number.isSafeInteger(process.pid) && (process.pid as number) > 0 && Number.isSafeInteger(process.parentPid) && (process.parentPid as number) >= 0
    && typeof process.executablePath === "string" && typeof process.commandLine === "string" && (process.createdAt === undefined || typeof process.createdAt === "string");
}
