import { quote, runScript, type ToolRunner } from "@cairn/host-service";
import { readScriptResult, runInSharedPowerShell, scriptInvocation, withSharedPowerShell } from "@cairn/host-service/windows-powershell";
import type { ProcessStatusActionResult, ReReadProcessRow } from "@cairn/contract/fleet";
import { windowsProcessTableRows, type ProcessTableRead } from "./process-table.ts";
import { parseWindowsProcessTable, windowsStartTime } from "./process-table-rows.ts";

export type WindowsProcessIdentity = Readonly<{ pid: number; startedAtMs: number }>;

const END_OPERATION = "end-pane-processes";

/**
 * The table reads start times in microseconds and a handle in 100 ns ticks, so the two differ by under
 * 1 microsecond; a process that took a freed pid started after the capture, well past this tolerance.
 */
const START_TOLERANCE_MS = 0.002;

/**
 * Reading `Handle` makes .NET open one handle and cache it, so `StartTime` and `Kill()` both act on it.
 * Windows PowerShell's ConvertFrom-Json emits an array as one object, so it is assigned before the loop.
 */
function endScript(targets: readonly WindowsProcessIdentity[], options?: WindowsSwitchEnd): string {
  return `$ended = @(); $failures = @(); $late = $false
$deadline = ${options === undefined ? "$null" : String(Math.floor(options.deadlineAtMs))}
$isRoot = $null -ne $deadline
$connector = $null
if ($isRoot) {
  if ([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $deadline) {
    Emit @{ status = 'done'; ended = @(); failures = @(); late = $true }
    return
  }
  try {
    $connector = [Diagnostics.Process]::GetProcessById(${String(options?.connectorPid ?? 0)})
    $null = $connector.Handle
  } catch {
    Emit @{ status = 'done'; ended = @(); failures = @(); late = $false }
    return
  }
}
$targets = ConvertFrom-Json ${quote(JSON.stringify(targets))}
foreach ($target in $targets) {
  $process = $null
  try {
    $process = [Diagnostics.Process]::GetProcessById([int]$target.pid)
    $null = $process.Handle
    $startedAtMs = ($process.StartTime.ToUniversalTime().Ticks - 621355968000000000) / 10000.0
    if ([Math]::Abs($startedAtMs - [double]$target.startedAtMs) -lt ${String(START_TOLERANCE_MS)} -and
        ($null -eq $deadline -or -not $connector.HasExited)) {
      if ($null -ne $deadline -and [DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds() -ge $deadline) {
        $late = $isRoot
        break
      }
      $process.Kill()
      $ended += [int]$target.pid
    }
  } catch { $failures += ([string]$target.pid + ': ' + $_.Exception.Message) }
  finally { if ($null -ne $process) { $process.Dispose() } }
  if ($isRoot -and $ended.Count -eq 0) { break }
  $isRoot = $false
}
if ($null -ne $connector) { $connector.Dispose() }
Emit @{ status = 'done'; ended = @($ended); failures = @($failures); late = $late }
`;
}

export function windowsProcessStatusScript(pids: readonly number[]): string {
  return `$targets = ConvertFrom-Json ${quote(JSON.stringify(pids))}
$rows = @(foreach ($target in $targets) {
  $process = $null
  $read = 'lookup'
  try {
    $processId = [int]$target
    try { $process = [Diagnostics.Process]::GetProcessById($processId) }
    catch {
      if ($_.Exception.GetBaseException() -is [ArgumentException]) {
        @{ pid = $target; kind = 'absent' }
        continue
      }
      throw
    }
    # Reflection preserves getter exceptions. The held handle keeps the reads on one process.
    $read = 'handle'
    $processType = $process.GetType()
    $handle = $processType.GetProperty('Handle').GetValue($process)
    if ($handle -isnot [IntPtr] -or $handle -eq [IntPtr]::Zero) { throw 'process handle unreadable' }
    $read = 'start-time'
    $startedAt = $processType.GetProperty('StartTime').GetValue($process)
    $read = 'exit-state'
    $hasExited = $processType.GetProperty('HasExited').GetValue($process)
    if ($hasExited -isnot [bool]) { throw 'process exit state unreadable' }
    if ($hasExited) { @{ pid = $target; kind = 'absent' } }
    else {
      $read = 'start-time'
      if ($startedAt -isnot [DateTime]) { throw 'process start time unreadable' }
      @{ pid = $target; kind = 'identity'; startedAt = $startedAt.ToUniversalTime().ToString('o') }
    }
  } catch {
    $cause = $_.Exception.GetBaseException()
    $reason = 'identity-unreadable'
    if ($cause -is [UnauthorizedAccessException] -or ($cause -is [ComponentModel.Win32Exception] -and $cause.NativeErrorCode -eq 5)) {
      $reason = 'access-denied'
    }
    @{ pid = $target; kind = 'unread'; reason = $reason; read = $read; exceptionType = $cause.GetType().FullName }
  } finally {
    if ($null -ne $process) { $process.Dispose() }
  }
})
Emit @{ status = 'done'; rows = $rows }
`;
}

// A cold shell start can consume the capture budget before CIM starts.
export async function readWindowsProcessTable(
  timeoutMs: number, maxBufferBytes: number, signal: AbortSignal, options?: { museCommandLines?: boolean },
): Promise<ProcessTableRead> {
  if (!Number.isFinite(timeoutMs) || timeoutMs < 1) {
    return { kind: "failed", reason: "timeout", detail: "no time left to read the process table", durationMs: 0 };
  }
  const started = performance.now();
  // Node refuses a fraction, and a deadline's remaining time is one.
  const timeout = AbortSignal.timeout(Math.floor(timeoutMs));
  let queueWaitMs: number | undefined;
  let dispatchedAtMs: number | undefined;
  const outcome = await runScript(undefined, "read-process-table",
    `$queryClock = [Diagnostics.Stopwatch]::StartNew()
${windowsProcessTableRows(options?.museCommandLines)}
$queryClock.Stop()
Emit @{ status = 'done'; queryMs = $queryClock.Elapsed.TotalMilliseconds; table = (ConvertTo-Json -InputObject $rows -Compress -Depth 2) }`,
    (timing) => {
      queueWaitMs = timing.queueWaitMilliseconds;
      dispatchedAtMs = performance.now();
    }, [], AbortSignal.any([signal, timeout]));
  const finishedAtMs = performance.now();
  const durationMs = finishedAtMs - started;
  const queryMs = "answer" in outcome ? outcome.answer.queryMs : undefined;
  const timing = {
    queueWaitMs: queueWaitMs ?? (timeout.aborted ? durationMs : null),
    queryMs: typeof queryMs === "number" && Number.isFinite(queryMs) && queryMs >= 0 ? queryMs : null,
    queryElapsedMs: dispatchedAtMs === undefined ? null : finishedAtMs - dispatchedAtMs,
  };
  if (timeout.aborted) {
    return { kind: "failed", reason: "timeout", detail: "process table read timed out", durationMs, ...timing };
  }
  if ("failure" in outcome) {
    return { kind: "failed", reason: "exit", detail: outcome.failure.message, durationMs, ...timing };
  }
  const { table } = outcome.answer;
  if (typeof table === "string" && Buffer.byteLength(table) > maxBufferBytes) {
    return { kind: "failed", reason: "max-buffer", detail: "process table exceeded its output limit", durationMs, ...timing };
  }
  const rows = typeof table === "string" ? parseWindowsProcessTable(table) : undefined;
  if (rows === undefined || rows.length === 0) {
    return { kind: "failed", reason: "unparsed", detail: "shared worker did not return a process table", durationMs, ...timing };
  }
  return { kind: "ok", rows, durationMs, ...timing };
}

export type WindowsStatusRead =
  | Extract<ProcessStatusActionResult, { status: "failed" }>
  | Readonly<{ status: "read"; rows: readonly ReReadProcessRow[] }>;

type StatusRetry = Readonly<{
  remainingMs: () => number;
  log: (event: Readonly<Record<string, unknown>>) => void;
}>;

export async function readWindowsProcessStatuses(
  pids: readonly number[],
  signal: AbortSignal,
  retry?: StatusRetry,
): Promise<WindowsStatusRead> {
  let targets = pids;
  let readSignal = signal;
  let first: Extract<WindowsStatusRead, { status: "read" }> | undefined;
  while (true) {
    const outcome = await runScript(undefined, "read-pane-process-statuses", windowsProcessStatusScript(targets), undefined, [], readSignal);
    const result: WindowsStatusRead = "failure" in outcome ? { status: "failed", reason: "exit" }
      : parseStatusRows(targets, outcome.answer.rows, retry?.log);
    if (retry === undefined) return result;
    if (first !== undefined) return settleStatusRetry(first, result, targets, readSignal, retry.log);
    if (result.status !== "read") return result;
    const unread = result.rows.flatMap((row) => row.kind === "unread" && row.reason === "identity-unreadable" ? [row.pid] : []);
    if (unread.length === 0) return result;
    const remainingMs = Math.floor(retry.remainingMs());
    if (signal.aborted || remainingMs < 1) {
      retry.log({ retry: "skipped", reason: signal.aborted ? "cancelled" : "no-time", pids: unread });
      return result;
    }
    first = result;
    targets = unread;
    readSignal = AbortSignal.any([signal, AbortSignal.timeout(remainingMs)]);
  }
}

function settleStatusRetry(
  first: Extract<WindowsStatusRead, { status: "read" }>,
  result: WindowsStatusRead,
  pids: readonly number[],
  signal: AbortSignal,
  log: StatusRetry["log"],
): WindowsStatusRead {
  if (result.status === "failed") {
    log({ retry: "failed", reason: signal.aborted ? "cancelled-or-out-of-time" : result.reason, pids });
    return first;
  }
  log({ retry: "completed", pids });
  const settled = new Map(result.rows.map((row) => [row.pid, row]));
  return { status: "read", rows: first.rows.map((row) => settled.get(row.pid) ?? row) };
}

function statusReadFailure(read: unknown, exceptionType: unknown) {
  return {
    read: read === "lookup" || read === "handle" || read === "start-time" || read === "exit-state" ? read : "unknown",
    exceptionType: typeof exceptionType === "string" && /^System(?:\.[A-Za-z][A-Za-z0-9]*){1,8}$/u.test(exceptionType)
      ? exceptionType : "unknown",
  };
}

function parseStatusRows(pids: readonly number[], rawRows: unknown, log?: StatusRetry["log"]): WindowsStatusRead {
  if (!Array.isArray(rawRows) || rawRows.length !== pids.length) return { status: "failed", reason: "unparsed" };
  const values: readonly unknown[] = rawRows;
  const rows: ReReadProcessRow[] = [];
  for (const [index, value] of values.entries()) {
    const pid = pids[index];
    if (pid === undefined || typeof value !== "object" || value === null || Array.isArray(value)) {
      return { status: "failed", reason: "unparsed" };
    }
    const { pid: responsePid, kind, startedAt, reason, read, exceptionType } = value as Record<string, unknown>;
    if (responsePid !== pid) return { status: "failed", reason: "unparsed" };
    if (kind === "absent") rows.push({ pid, kind });
    else if (kind === "unread" && (reason === "access-denied" || reason === "identity-unreadable")) {
      log?.({ pid, reason, ...statusReadFailure(read, exceptionType) });
      rows.push({ pid, kind, reason });
    }
    else if (kind === "identity") {
      const startedAtMs = windowsStartTime(startedAt);
      rows.push(startedAtMs === undefined || startedAtMs < 0
        ? { pid, kind: "unread", reason: "identity-unreadable" }
        : { pid, kind, startedAtMs });
    } else return { status: "failed", reason: "unparsed" };
  }
  return { status: "read", rows };
}

/** One process's start time, or undefined when it has gone or cannot be read. */
export async function readWindowsProcessStartedAtMs(pid: number, timeoutMs: number, signal?: AbortSignal): Promise<number | undefined> {
  if (timeoutMs < 1 || signal?.aborted) return undefined;
  const timeout = AbortSignal.timeout(Math.floor(timeoutMs));
  const status = await readWindowsProcessStatuses([pid], signal === undefined ? timeout : AbortSignal.any([signal, timeout]));
  const row = status.status === "read" ? status.rows[0] : undefined;
  return row?.kind === "identity" ? row.startedAtMs : undefined;
}

export type WindowsProcessEnding = Readonly<{ ended: readonly number[]; failures: readonly string[]; late?: true }>;
export type WindowsSwitchEnd = Readonly<{ deadlineAtMs: number; connectorPid: number }>;
type WindowsEndOptions = WindowsSwitchEnd | Readonly<{ drain: true }>;

/**
 * Ends each process whose start time, read through the handle that ends it, still matches; a pid
 * another process has taken is left running. A process that has already exited is a failure here.
 */
export async function endWindowsProcesses(targets: readonly WindowsProcessIdentity[], options?: WindowsEndOptions, runTool?: ToolRunner): Promise<WindowsProcessEnding> {
  const drain = options !== undefined && "drain" in options;
  const script = endScript(targets, options !== undefined && "deadlineAtMs" in options ? options : undefined);
  const outcome = drain ? await withSharedPowerShell(async () => {
    const invocation = scriptInvocation(END_OPERATION, script);
    if ("failure" in invocation) return invocation;
    const pending = runInSharedPowerShell(END_OPERATION, invocation.script, true);
    if (pending === undefined) throw new Error("No PowerShell session for process cleanup.");
    const result = await pending;
    return "failure" in result ? result : readScriptResult(END_OPERATION, result);
  }) : await runScript(runTool, END_OPERATION, script);
  if ("failure" in outcome) {
    throw new Error(`${outcome.failure.step}: ${outcome.failure.message}`);
  }
  const { status, ended, failures, late } = outcome.answer;
  if (options !== undefined && (status !== "done" || !Array.isArray(ended) || !Array.isArray(failures)
    || ended.some((pid: unknown) => typeof pid !== "number") || failures.some((failure: unknown) => typeof failure !== "string"))) {
    throw new Error("Invalid Windows end reply");
  }
  return {
    ended: Array.isArray(ended) ? ended.filter((pid): pid is number => typeof pid === "number") : [],
    ...(late === true ? { late: true } : {}),
    failures: Array.isArray(failures) ? failures.filter((failure): failure is string => typeof failure === "string") : [],
  };
}
