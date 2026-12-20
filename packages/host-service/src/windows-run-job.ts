/**
 * The Windows job object that holds one backup run (CAI-2142, spec task 12.20). `cairn backup run`
 * (the supervisor) stays outside it: a one-shot `create` script makes a job with a fresh random name
 * and kill-on-close as its only limit, and duplicates a handle to it into the supervisor, which holds
 * that handle (H0) for its whole life, so the name resolves until the supervisor exits. A generated
 * launcher joins the job before it starts node, as the task launcher in windows-job.ts does, so no
 * worker code and no process the worker starts ever runs outside it. The job allows no breakaway,
 * so every descendant stays in it at any depth, detached or orphaned. One-shot `count` and
 * `terminate` scripts read and end it by name.
 *
 * Each script is started by the supervisor, which kills it through its own process handle when it
 * outlives the supervisor's grace, so no script's stall can release the run lock (the supervisor's
 * rule) or keep a later script from ending every member with one `TerminateJobObject` call.
 */
import { gzipSync } from "node:zlib";
import {
  WINDOWS_ADD_TYPE_PRELUDE,
  encodedInvocation,
  nativeArgumentProblem,
  quote,
  readScriptResult,
  scriptInvocation,
  type ScriptInvocation,
  type StepFailure,
} from "./windows-powershell.ts";
import type { ToolRun } from "./launchd.ts";

/** The exit code `TerminateJobObject` gives every member at the deadline; above 255 and not STILL_ACTIVE (259). */
const WINDOWS_DEADLINE_EXIT_CODE = 0x4341;

/** How often the `terminate` script reads the job's active count after ending it. */
const TERMINATE_POLL_MILLISECONDS = 100;

const RUN_JOB_TYPE = `using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Threading;
public static class CairnRunJob {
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
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool result);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool TerminateJobObject(IntPtr job, uint exitCode);
  [DllImport("kernel32.dll", SetLastError = true)] static extern IntPtr OpenProcess(uint access, bool inherit, int processId);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool DuplicateHandle(IntPtr sourceProcess, IntPtr source, IntPtr targetProcess, out IntPtr target, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("kernel32.dll")] static extern void SetLastError(int code);
  [DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
  const int FileNotFound = 2, AlreadyExists = 183, ExtendedLimitClass = 9, BasicAccountingClass = 1;
  const uint KillOnJobClose = 0x2000, JobAssign = 0x0001, JobQuery = 0x0004, JobTerminate = 0x0008, ProcessDupHandle = 0x0040, DuplicateSameAccess = 2;
  sealed class MissingJob : Exception { public MissingJob(string name) : base("job " + name + " does not exist") {} }
  static Exception Failure(string step) { int code = Marshal.GetLastWin32Error(); return new Exception(step + " failed: " + new Win32Exception(code).Message + " (" + code + ")"); }
  static IntPtr OpenByName(uint access, string name) {
    IntPtr job = OpenJobObject(access, false, name);
    if (job != IntPtr.Zero) return job;
    if (Marshal.GetLastWin32Error() == FileNotFound) throw new MissingJob(name);
    throw Failure("open job " + name);
  }
  public static long Create(string name, int supervisorId) {
    SetLastError(0);
    IntPtr job = CreateJobObject(IntPtr.Zero, name);
    if (job == IntPtr.Zero) throw Failure("create job " + name);
    try {
      if (Marshal.GetLastWin32Error() == AlreadyExists) throw new Exception("job " + name + " already exists");
      ExtendedLimit limit = new ExtendedLimit();
      limit.Basic.LimitFlags = KillOnJobClose;
      if (!SetInformationJobObject(job, ExtendedLimitClass, ref limit, Marshal.SizeOf(typeof(ExtendedLimit)))) throw Failure("set kill-on-close on " + name);
      ExtendedLimit readBack;
      if (!QueryInformationJobObject(job, ExtendedLimitClass, out readBack, Marshal.SizeOf(typeof(ExtendedLimit)), IntPtr.Zero)) throw Failure("read the limits of " + name);
      if (readBack.Basic.LimitFlags != KillOnJobClose) throw new Exception(name + " reads back limit flags " + readBack.Basic.LimitFlags + ", not kill-on-close alone");
      IntPtr supervisor = OpenProcess(ProcessDupHandle, false, supervisorId);
      if (supervisor == IntPtr.Zero) throw Failure("open the supervisor " + supervisorId);
      try {
        IntPtr copy;
        if (!DuplicateHandle(GetCurrentProcess(), job, supervisor, out copy, 0, false, DuplicateSameAccess)) throw Failure("duplicate the job handle into the supervisor");
        return copy.ToInt64();
      } finally { CloseHandle(supervisor); }
    } finally { CloseHandle(job); }
  }
  public static void Join(string name) {
    IntPtr job = OpenByName(JobAssign | JobQuery, name);
    try {
      if (!AssignProcessToJobObject(job, GetCurrentProcess())) throw Failure("join " + name);
      bool inside;
      if (!IsProcessInJob(GetCurrentProcess(), job, out inside)) throw Failure("check membership of " + name);
      if (!inside) throw new Exception("not in " + name + " after joining it");
    } finally { CloseHandle(job); }
  }
  static int Active(IntPtr job) {
    BasicAccounting accounting;
    if (!QueryInformationJobObject(job, BasicAccountingClass, out accounting, Marshal.SizeOf(typeof(BasicAccounting)), IntPtr.Zero)) throw Failure("count the processes of the job");
    return (int)accounting.ActiveProcesses;
  }
  public static int Count(string name) {
    IntPtr job = OpenByName(JobQuery, name);
    try { return Active(job); } finally { CloseHandle(job); }
  }
  public static void TerminateUntilEmpty(string name, uint exitCode, int pollMilliseconds) {
    IntPtr job = OpenByName(JobQuery | JobTerminate, name);
    try {
      if (!TerminateJobObject(job, exitCode)) throw Failure("terminate " + name);
      while (Active(job) > 0) Thread.Sleep(pollMilliseconds);
    } finally { CloseHandle(job); }
  }
}`;

const RUN_JOB_TYPE_COMPRESSED = gzipSync(Buffer.from(RUN_JOB_TYPE, "utf8")).toString("base64");

/**
 * PowerShell wraps a .NET error as `Exception calling "Join" with "1" argument(s): ...`; the base
 * message is the one the C# threw, prefixed with the job name when it does not already carry it.
 */
const failureMessage = (jobName: string): string =>
  `$message = $_.Exception.GetBaseException().Message; if (-not $message.Contains(${quote(jobName)})) { $message = 'job ' + ${quote(jobName)} + ': ' + $message }`;

const loadRunJobType = (): string =>
  `${WINDOWS_ADD_TYPE_PRELUDE}Add-CairnType -TypeDefinition (New-Object IO.StreamReader (New-Object IO.Compression.GZipStream ((New-Object IO.MemoryStream (,[Convert]::FromBase64String('${RUN_JOB_TYPE_COMPRESSED}'))), [IO.Compression.CompressionMode]::Decompress))).ReadToEnd()`;

/** A fresh job name for one run; `randomHex` is 32 hex characters, never derived from the role or a process. */
export function runJobName(randomHex: string): string {
  return `Global\\cairn-backup-run-${randomHex}`;
}

export type RunJobScript = "create" | "count" | "terminate";

const OPERATIONS: Readonly<Record<RunJobScript, string>> = {
  create: "run-job-create",
  count: "run-job-count",
  terminate: "run-job-terminate",
};

function scriptBody(kind: RunJobScript, jobName: string, supervisorId: number): string {
  const call = {
    create: `$handle = [CairnRunJob]::Create(${quote(jobName)}, ${String(supervisorId)}); Emit @{ status = 'created'; handle = $handle }`,
    count: `$active = [CairnRunJob]::Count(${quote(jobName)}); Emit @{ status = 'counted'; active = $active }`,
    terminate: `[CairnRunJob]::TerminateUntilEmpty(${quote(jobName)}, ${String(WINDOWS_DEADLINE_EXIT_CODE)}, ${String(TERMINATE_POLL_MILLISECONDS)}); Emit @{ status = 'empty' }`,
  }[kind];
  return `try {
  $step = 'load-type'
  ${loadRunJobType()}
  $step = '${kind}'
  ${call}
} catch {
  ${failureMessage(jobName)}
  Emit @{ status = 'failed'; step = $step; message = $message }
  exit 1
}
`;
}

/** The PowerShell call for one run-job script; `supervisorId` is the process that receives the handle on `create`. */
export function runJobScriptInvocation(kind: RunJobScript, jobName: string, supervisorId: number): ScriptInvocation {
  return scriptInvocation(OPERATIONS[kind], scriptBody(kind, jobName, supervisorId));
}

export type RunJobAnswer =
  | Readonly<{ kind: "created" }>
  | Readonly<{ kind: "counted"; active: number }>
  | Readonly<{ kind: "empty" }>
  | Readonly<{ kind: "failed"; failure: StepFailure }>;

/** Reads a finished run-job script; any answer but the one its kind promises is a named failure. */
export function readRunJobAnswer(kind: RunJobScript, run: ToolRun): RunJobAnswer {
  const outcome = readScriptResult(OPERATIONS[kind], run);
  if ("failure" in outcome) return { kind: "failed", failure: outcome.failure };
  const { status, active, handle } = outcome.answer;
  if (kind === "create" && status === "created" && typeof handle === "number" && handle !== 0) return { kind: "created" };
  if (kind === "count" && status === "counted" && typeof active === "number" && Number.isSafeInteger(active) && active >= 0) return { kind: "counted", active };
  if (kind === "terminate" && status === "empty") return { kind: "empty" };
  return { kind: "failed", failure: { step: OPERATIONS[kind], message: `the ${kind} script's answer did not parse: ${JSON.stringify(outcome.answer)}` } };
}

/** Optional script lines a smoke inserts before and after the join; production passes none. */
export type LauncherPauses = Readonly<{ beforeJoin?: readonly string[]; afterJoin?: readonly string[] }>;

export type RunLauncher = Readonly<{
  jobName: string;
  nodeProgram: string;
  nodeArguments: readonly string[];
  pauses?: LauncherPauses;
}>;

/**
 * The launcher the supervisor starts in place of the worker: it joins the run job, checks it is a
 * member, closes its handle and only then starts node, relaying node's output and exit code. On any
 * failure before node it prints `run-job-failed join <message>` and exits 1 without starting node.
 */
export function runLauncherInvocation(launcher: RunLauncher): ScriptInvocation {
  const problems = [launcher.nodeProgram, ...launcher.nodeArguments].map(nativeArgumentProblem).filter((problem) => problem !== undefined);
  if (problems.length > 0) return { failure: { step: "launcher-arguments", message: problems.join("; ") } };
  const script = [
    "# cairn-operation: run-launcher",
    "$ErrorActionPreference = 'Stop'",
    ...(launcher.pauses?.beforeJoin ?? []),
    "try {",
    `  ${loadRunJobType()}`,
    `  [CairnRunJob]::Join(${quote(launcher.jobName)})`,
    "} catch {",
    `  ${failureMessage(launcher.jobName)}`,
    "  [Console]::Out.WriteLine('run-job-failed join ' + $message)",
    "  exit 1",
    "}",
    ...(launcher.pauses?.afterJoin ?? []),
    "$ErrorActionPreference = 'Continue'",
    `& ${quote(launcher.nodeProgram)} ${launcher.nodeArguments.map(quote).join(" ")} 2>&1 | ForEach-Object { [Console]::Out.WriteLine("$_") }`,
    "exit $LASTEXITCODE",
    "",
  ].join("\r\n");
  return encodedInvocation("run-launcher", script);
}
