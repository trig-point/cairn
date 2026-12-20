#!/usr/bin/env node
import { execFile } from "node:child_process";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { atomicSupervisorFiles, ATOMIC_NATIVE_SOURCE } from "../src/windows-atomic-supervisor.ts";
import { verifyAtomicPackage, withAtomicPackage } from "../scripts/windows-atomic-package-smoke.mts";
import { HOST_SERVICE_SMOKE_HANG_CEILING_MS } from "./hang-ceiling.mts";

const preparation = process.argv[2] === "--prepare" ? process.argv[3] : undefined;
if (process.platform !== "win32" && !preparation) throw new Error("Packaged containment proof requires native Windows or --prepare <script.ps1>");
const inspector = String.raw`
public static class CairnPackageInspector {
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool DuplicateHandle(IntPtr owner, IntPtr source, IntPtr target, out IntPtr copy, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  [DllImport("ntdll.dll")] static extern int NtQueryObject(IntPtr handle, int kind, IntPtr data, int size, out int returned);
  public static IntPtr Job(int pid, string birth, long value) {
    IntPtr owner = OpenProcess(0x1040, false, pid);
    if (owner == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error());
    try {
      if (CairnAtomicJob.Birth(owner) != birth) throw new Exception("supervisor creation FILETIME mismatch");
      IntPtr copy;
      if (!DuplicateHandle(owner, new IntPtr(value), GetCurrentProcess(), out copy, 4, false, 0)) throw new Win32Exception(Marshal.GetLastWin32Error());
      return copy;
    } finally { CairnAtomicJob.CloseHandle(owner); }
  }
  public static void Count(IntPtr handle, int expected) {
    IntPtr data = Marshal.AllocHGlobal(56);
    try {
      int returned;
      if (NtQueryObject(handle, 0, data, 56, out returned) != 0 || returned != 56) throw new Exception("handle count query failed");
      if (Marshal.ReadInt32(data, 8) != expected) throw new Exception("unexpected job handle owner count");
    } finally { Marshal.FreeHGlobal(data); }
  }
}`;
const worker = String.raw`$ErrorActionPreference='Stop'
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Join-Path $PSScriptRoot 'cairn-atomic-launcher.exe')))
$release=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,('Local\'+[IO.Path]::GetFileName($PSScriptRoot)+'-release'))
try {
  [IO.File]::WriteAllText((Join-Path $PSScriptRoot 'ready.tmp'),([string]$PID+':'+[CairnAtomicJob]::Birth([Diagnostics.Process]::GetCurrentProcess().Handle)))
  [IO.File]::Move((Join-Path $PSScriptRoot 'ready.tmp'),(Join-Path $PSScriptRoot 'ready'))
  [void]$release.WaitOne()
} finally { $release.Dispose() }
exit 0
`;
const files: [string, string][] = [...atomicSupervisorFiles(20_000, 2_000), ["worker.ps1", worker]];
for (const entry of files) {
  if (entry[0] !== "start.ps1") continue;
  if (entry[1].match(/^[ \t]*Add-Type -Path .*$/gmu)?.length !== 2) throw new Error("Legacy compilation adapter source changed");
  entry[1] = entry[1].replace(/^[ \t]*Add-Type -Path .*\r?\n/gmu, "")
    .replaceAll("'guardian.exe'", "'cairn-atomic-launcher.exe'")
    .replace(/^.*Reflection.Assembly.*native.dll.*\r?\n/gmu, "");
  if (entry[1].includes("Add-Type") || entry[1].includes("native.dll")) throw new Error("Legacy adapter did not remove compilation");
}
await withAtomicPackage(async (fixture) => {
  await verifyAtomicPackage(fixture);
  const image = await readFile(join(fixture.packageRoot, "dist", "windows-atomic", "cairn-atomic-launcher.exe"));
  const payload = Buffer.from(JSON.stringify({ native: ATOMIC_NATIVE_SOURCE + inspector, files, image: image.toString("base64") })).toString("base64");
  const script = String.raw`$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
$manifest=[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('__PAYLOAD__')) | ConvertFrom-Json
Add-Type -TypeDefinition $manifest.native
$ceiling=[CairnAtomicGuardian]::Now+120000
function Check([bool]$condition,[string]$reason){if(-not $condition){throw $reason}}
function WaitFile([string]$name){
  $path=Join-Path $root $name
  while(-not [IO.File]::Exists($path)){
    Check ([CairnAtomicGuardian]::Remaining($ceiling) -gt 0) ('missing event '+$name)
    Check ([CairnAtomicJob]::WaitForSingleObject($supervisor.Process,10) -eq 258) ('supervisor exited before '+$name)
  }
  return [IO.File]::ReadAllText($path)
}
function Identify([string]$role,[string]$identity){
  $parts=$identity.Split(':');Check ($parts.Count -ge 2) 'invalid exact identity'
  $handle=[CairnAtomicGuardian]::Open([int]$parts[0],$parts[1]);$handles.Add($handle)
  $rejected=$false;try{[CairnAtomicGuardian]::RequireGone($handle)}catch{$rejected=$true}
  Check $rejected 'gone oracle accepted a live process'
  $identities.Add(@{role=$role;pid=[int]$parts[0];birth=$parts[1]});return $handle
}
foreach($mode in @('normal','death')){
  $root=Join-Path $env:TEMP ('cairn-package-'+[guid]::NewGuid().ToString())
  [void][IO.Directory]::CreateDirectory($root)
  $handles=[Collections.Generic.List[IntPtr]]::new();$identities=[Collections.Generic.List[object]]::new()
  $safety=$null;$supervisor=$null;$reference=[IntPtr]::Zero;$extra=[IntPtr]::Zero;$passed=$false;$clean=$false
  try {
    [IO.File]::WriteAllBytes((Join-Path $root 'cairn-atomic-launcher.exe'),[Convert]::FromBase64String($manifest.image))
    foreach($entry in $manifest.files){[IO.File]::WriteAllText((Join-Path $root $entry[0]),$entry[1])}
    $safety=[CairnAtomicJob]::new();$exe=Join-Path $PSHOME 'powershell.exe'
    $supervisor=$safety.Create($exe,('"'+$exe+'" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+(Join-Path $root 'start.ps1')+'"'),$root,'')
    $safety.Verify($supervisor);$birth=[CairnAtomicJob]::Birth($supervisor.Process)
    [void](Identify 'supervisor' ([string]$supervisor.Pid+':'+$birth));[CairnAtomicJob]::Resume($supervisor)
    $guardian=Identify 'guardian' (WaitFile 'armed');$worker=Identify 'worker' (WaitFile 'ready');$caseUntil=[Math]::Min($ceiling,[CairnAtomicGuardian]::Now+22000)
    $value=[long](WaitFile 'job');$reference=[CairnPackageInspector]::Job($supervisor.Pid,$birth,$value)
    Check ([CairnAtomicJob]::Member($worker,$reference) -and [CairnAtomicJob]::Count($reference) -eq 1) 'worker membership unconfirmed'
    [CairnPackageInspector]::Count($reference,2)
    $extra=[CairnPackageInspector]::Job($supervisor.Pid,$birth,$value);[CairnPackageInspector]::Count($reference,3)
    $rejected=$false;try{[CairnPackageInspector]::Count($reference,2)}catch{$rejected=$true};Check $rejected 'extra job holder accepted'
    [void][CairnAtomicJob]::CloseHandle($extra);$extra=[IntPtr]::Zero;[CairnPackageInspector]::Count($reference,2)
    [void][CairnAtomicJob]::CloseHandle($reference);$reference=[IntPtr]::Zero
    if($mode -eq 'death'){[CairnAtomicGuardian]::Kill($supervisor.Process)}else{
      $event=[Threading.EventWaitHandle]::OpenExisting('Local\'+[IO.Path]::GetFileName($root)+'-release')
      try{[void]$event.Set()}finally{$event.Dispose()}
    }
    foreach($handle in $handles){Check ([CairnAtomicJob]::WaitForSingleObject($handle,[CairnAtomicGuardian]::Remaining($caseUntil)) -eq 0) 'exact identity remained alive';[CairnAtomicGuardian]::RequireGone($handle)}
    $timing=[IO.File]::ReadAllText((Join-Path $root 'guardian-done')).Split(':')
    Check ($timing.Count -eq 2 -and [long]$timing[0] -le [long]$timing[1] -and [CairnAtomicGuardian]::Now -le [long]$timing[1]) 'exact identities exceeded native cutoff'
    Check ([CairnAtomicJob]::ExitCode($guardian) -eq 0) 'guardian failed'
    $receipt=$null
    if($mode -eq 'normal'){
      $receipt=[IO.File]::ReadAllText((Join-Path $root 'result.json')) | ConvertFrom-Json
      Check ($receipt.cleanup -eq $true -and $receipt.active -eq 0 -and $receipt.signaled -eq $true -and $null -eq $receipt.failure -and $receipt.workerExit -eq 0) 'normal receipt unconfirmed'
      Check ([CairnAtomicJob]::ExitCode($supervisor.Process) -eq 0) 'supervisor failed'
    }else{Check (-not [IO.File]::Exists((Join-Path $root 'result.json'))) 'killed supervisor claimed cleanup'}
    Check ($safety.Active() -eq 0) 'safety job not empty before rescue'
    $passed=$true
  } catch { @{control=$mode;runId=[IO.Path]::GetFileName($root);nativeGone=$false;identities=$identities.ToArray();failure=$_.Exception.Message}|ConvertTo-Json -Compress -Depth 4;throw }
  finally {
    if($extra -ne [IntPtr]::Zero){[void][CairnAtomicJob]::CloseHandle($extra)}
    if($reference -ne [IntPtr]::Zero){[void][CairnAtomicJob]::CloseHandle($reference)}
    try{
      if(-not $passed -and $null -ne $safety){[Console]::Error.WriteLine('TEST RESCUE, not native confirmation');$safety.Terminate()}
      foreach($handle in $handles){Check ([CairnAtomicJob]::WaitForSingleObject($handle,[CairnAtomicGuardian]::Remaining($ceiling)) -eq 0) 'REFUSED unconfirmed cleanup'}
      if($null -ne $safety){while($safety.Active() -ne 0){Check ([CairnAtomicGuardian]::Remaining($ceiling) -gt 0) 'REFUSED safety cleanup'}}
      $clean=$true
    }finally{
      foreach($handle in $handles){[void][CairnAtomicJob]::CloseHandle($handle)}
      if($null -ne $supervisor){[void][CairnAtomicJob]::CloseHandle($supervisor.Thread);[void][CairnAtomicJob]::CloseHandle($supervisor.Process)}
      if($null -ne $safety){$safety.Dispose()}
      if($clean){Remove-Item -LiteralPath $root -Recurse -Force;Check (-not [IO.Directory]::Exists($root)) 'run directory removal failed'}
    }
  }
  @{control=$mode;runId=[IO.Path]::GetFileName($root);identities=$identities.ToArray();redLiveRejected=$true;redExtraHolderRejected=$true;jobCounts=@(2,3,2);inspectorJobReleased=$true;nativeGone=$passed;filesRemoved=$clean;receipt=$receipt}|ConvertTo-Json -Compress -Depth 4
}
`.replace("__PAYLOAD__", payload);
  if (preparation) { await writeFile(preparation, script); return; }
  const path = join(fixture.packageRoot, "native-package-proof.ps1");
  await writeFile(path, script);
  const result = await promisify(execFile)(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path],
    { timeout: HOST_SERVICE_SMOKE_HANG_CEILING_MS, maxBuffer: 1024 * 1024, windowsHide: true }).catch((error: unknown) => {
      if (error instanceof Error && "stdout" in error && typeof error.stdout === "string") process.stdout.write(error.stdout);
      if (error instanceof Error && "stderr" in error && typeof error.stderr === "string") process.stderr.write(error.stderr);
      throw error;
    });
  process.stdout.write(result.stdout);process.stderr.write(result.stderr);
});
