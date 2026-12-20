import { ATOMIC_JOB_SOURCE } from "./windows-atomic-job.ts";
import { ATOMIC_GUARDIAN_SOURCE } from "./windows-atomic-guardian.ts";
import type { AtomicSessionReceipt } from "./windows-atomic-result.ts";

export type AtomicFault = "none" | "attribute" | "creation" | "assignment" | "verification" | "post-create" | "loading" | "cleanup";
export const ATOMIC_NATIVE_SOURCE = `${ATOMIC_JOB_SOURCE}\n${ATOMIC_GUARDIAN_SOURCE}`;

/** The caller stages these in a fresh run directory, supplies worker.ps1, waits for both processes and removes the directory. */
export function atomicSupervisorFiles(runMs = 180_000, graceMs = 10_000, fault: AtomicFault = "none"): ReadonlyMap<string, string> {
  if (!Number.isSafeInteger(runMs) || runMs < 1 || runMs > 180_000
    || !Number.isSafeInteger(graceMs) || graceMs < 1 || graceMs > 10_000) throw new Error("Invalid Windows budget");
  if (!["none", "attribute", "creation", "assignment", "verification", "post-create", "loading", "cleanup"].includes(fault)) throw new Error("Invalid native fault");
  return new Map([
    ["native.cs", ATOMIC_JOB_SOURCE],
    ["guardian.cs", `using System;\nusing System.ComponentModel;\nusing System.Runtime.InteropServices;\nusing System.Text;\n${ATOMIC_GUARDIAN_SOURCE}`],
    ["start.ps1", String.raw`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
$bootstrap=[Diagnostics.Stopwatch]::StartNew()
$root=$PSScriptRoot
Add-Type -Path (Join-Path $root 'guardian.cs') -OutputAssembly (Join-Path $root 'guardian.exe') -OutputType ConsoleApplication
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Join-Path $root 'guardian.exe')))
$exe=Join-Path $PSHOME 'powershell.exe'
$started=[CairnAtomicGuardian]::Now-$bootstrap.ElapsedMilliseconds
$runUntil=$started+${runMs}
$guard=[CairnAtomicGuardian]::new($root,(Join-Path $root 'guardian.exe'),$started,$runUntil,${graceMs})
try {
  if ('${fault}' -eq 'loading') { [IO.File]::WriteAllText((Join-Path $root 'loading'),'entered'); [void][Threading.ManualResetEvent]::new($false).WaitOne() }
  Add-Type -Path (Join-Path $root 'native.cs') -OutputAssembly (Join-Path $root 'native.dll')
  [void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Join-Path $root 'native.dll')))
  & (Join-Path $root 'supervisor.ps1')
  $code=$LASTEXITCODE
} finally { $guard.Dispose() }
exit $code
`],
    ["supervisor.ps1", String.raw`$job=$null; $child=$null; $clean=$false; $failure=$null; $workerExit=$null; $active=$null; $signaled=$null
$selfHandle=[CairnAtomicGuardian]::CurrentProcess
function ControlGate([string]$name) { $gate=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,('Local\'+[IO.Path]::GetFileName($root)+'-'+$name)); try { [void]$gate.WaitOne() } finally { $gate.Dispose() } }
try {
  $job=[CairnAtomicJob]::new()
  [IO.File]::WriteAllText((Join-Path $root 'job'),[string]$job.Handle)
  if ('${fault}' -in @('attribute','creation','assignment')) { [IO.File]::WriteAllText((Join-Path $root 'prepared'),'ready'); ControlGate 'create' }
  $program=$exe
  if ('${fault}' -eq 'creation') { $program=Join-Path $root 'missing.exe' }
  $command='"'+$exe+'" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+(Join-Path $root 'worker.ps1')+'"'
  $child=$job.Create($program,$command,$root,'${fault}',[CairnAtomicGuardian]::SupervisorUntil([CairnAtomicGuardian]::CleanupUntil([CairnAtomicGuardian]::Now,$runUntil,${graceMs}),${graceMs}))
  [IO.File]::WriteAllText((Join-Path $root 'startup'),([string]$child.Pid+':'+[CairnAtomicJob]::Birth($child.Process)))
  if ('${fault}' -eq 'verification') { ControlGate 'verify' }
  $job.Verify($child)
  [IO.File]::WriteAllText((Join-Path $root 'verified'),'member')
  [CairnAtomicJob]::Resume($child)
  $reason=$guard.Wait($child.Process)
  if ($reason -ne 0) { throw ('worker interrupted: '+$reason) }
  $workerExit=[CairnAtomicJob]::ExitCode($child.Process)
} catch {
  $failure=$_.Exception.GetBaseException().Message
  if ('${fault}' -in @('attribute','creation','assignment')) { [IO.File]::WriteAllText((Join-Path $root 'failed'),$failure); ControlGate 'observed' }
}
finally {
  $cleanupUntil=[CairnAtomicGuardian]::SupervisorUntil([CairnAtomicGuardian]::CleanupUntil([CairnAtomicGuardian]::Now,$runUntil,${graceMs}),${graceMs})
  try { $cleanupUntil=$guard.BeginCleanup() } catch { $failure='cleanup notification failed: '+$_.Exception.GetBaseException().Message }
  try {
    if ($null -ne $job) {
      try { $job.Terminate() }
      finally { if ($null -ne $child) { [CairnAtomicJob]::CleanupChild($child,[CairnAtomicGuardian]::Remaining($cleanupUntil)); $signaled=$true } }
      if ('${fault}' -eq 'cleanup') { [IO.File]::WriteAllText((Join-Path $root 'cleanup'),'entered'); [void][CairnAtomicJob]::WaitForSingleObject($selfHandle,[CairnAtomicGuardian]::Remaining($cleanupUntil)); throw 'job cleanup unconfirmed' }
      while($job.Active() -ne 0) { if([CairnAtomicGuardian]::Remaining($cleanupUntil) -eq 0){throw 'job cleanup unconfirmed'}; [void][CairnAtomicJob]::WaitForSingleObject($selfHandle,1) }
      $active=$job.Active(); $clean=$active -eq 0
    }
  } catch { $failure='cleanup failed: '+$_.Exception.GetBaseException().Message }
  finally {
    if ($null -ne $child) { [void][CairnAtomicJob]::CloseHandle($child.Thread); [void][CairnAtomicJob]::CloseHandle($child.Process) }
    if ($null -ne $job) { $job.Dispose() }
  }
}
$receipt=@{cleanup=$clean;failure=$failure;workerExit=$workerExit;active=$active;signaled=$signaled;runUntil=[string]$runUntil}
[IO.File]::WriteAllText((Join-Path $root 'result.json'),($receipt | ConvertTo-Json -Compress -Depth 3))
if (-not $clean -or $null -ne $failure -or $workerExit -ne 0) { exit 1 }
exit 0
`],
  ]);
}

/** Checks the runner's merged receipt (`AtomicSessionReceipt`) with its named process and removal observations; raw native output and run files are not receipts, and a type guard proves shape, not authenticity. */
export function verifiedAtomicReceipt(value: unknown): value is AtomicSessionReceipt {
  if (typeof value !== "object" || value === null) return false;
  const receipt = value as Record<string, unknown>;
  return receipt.cleanup === true && receipt.active === 0 && receipt.signaled === true && receipt.failure === null
    && receipt.supervisorSignaled === true && receipt.guardianSignaled === true && receipt.filesRemoved === true
    && receipt.workerExit === 0 && typeof receipt.runUntil === "string" && /^\d+$/u.test(receipt.runUntil);
}
