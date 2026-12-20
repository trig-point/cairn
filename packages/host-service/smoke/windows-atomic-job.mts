#!/usr/bin/env node
import { writeFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import { ATOMIC_NATIVE_SOURCE, atomicSupervisorFiles, type AtomicFault } from "../src/windows-atomic-supervisor.ts";

const output = process.argv[2];
if (!output) throw new Error("Pass the local probe script path");
const support = String.raw`$ErrorActionPreference='Stop'
$ProgressPreference='SilentlyContinue'
Add-Type -TypeDefinition ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(ATOMIC_NATIVE_SOURCE).toString("base64")}')))
$root=Join-Path $env:TEMP ('cairn-atomic-support-'+[guid]::NewGuid().ToString())
[IO.Directory]::CreateDirectory($root) | Out-Null
$job=$null; $child=$null
try {
  $job=[CairnAtomicJob]::new()
  $exe=Join-Path $PSHOME 'powershell.exe'
  $child=$job.Create($exe,('"'+$exe+'" -NoProfile -NonInteractive -Command exit'),$root,'')
  $identity=@{pid=$child.Pid;birth=[CairnAtomicJob]::Birth($child.Process)}
  $job.Verify($child)
  if ($job.Active() -ne 1) { throw 'unexpected job member count' }
  $job.Terminate()
  if ([CairnAtomicJob]::WaitForSingleObject($child.Process,10000) -ne 0) { throw 'worker did not signal' }
  $until=[Diagnostics.Stopwatch]::StartNew()
  while ($job.Active() -ne 0) { if($until.ElapsedMilliseconds -ge 10000){throw 'job did not drain'} }
  @{control='atomic-support';sshdJob=[CairnAtomicJob]::InsideSshdJob();identity=$identity;active=$job.Active();signaled=$true} | ConvertTo-Json -Compress -Depth 3
} finally {
  if($null -ne $job){$job.Terminate();$job.Dispose()}
  if($null -ne $child){[void][CairnAtomicJob]::CloseHandle($child.Thread);[void][CairnAtomicJob]::CloseHandle($child.Process)}
  Remove-Item -LiteralPath $root -Recurse -Force
}
`;

const observerSource = String.raw`
public static class CairnAtomicInspector {
  [DllImport("ntdll.dll")] static extern int NtQuerySystemInformation(int kind, IntPtr buffer, int length, out int returned);
  [DllImport("kernel32.dll", SetLastError=true)] static extern IntPtr OpenProcess(uint access, bool inherit, int pid);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool DuplicateHandle(IntPtr owner, IntPtr source, IntPtr target, out IntPtr copy, uint access, bool inherit, uint options);
  [DllImport("kernel32.dll")] static extern IntPtr GetCurrentProcess();
  static IntPtr Job(int pid, string birth, long value) {
    IntPtr supervisor = OpenProcess(0x1040, false, pid);
    if (supervisor == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "observer open");
    try {
      if (CairnAtomicJob.Birth(supervisor) != birth) throw new Exception("observer supervisor birth mismatch");
      IntPtr copy;
      if (!DuplicateHandle(supervisor, new IntPtr(value), GetCurrentProcess(), out copy, 4, false, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "observer duplicate query");
      return copy;
    } finally { CairnAtomicJob.CloseHandle(supervisor); }
  }
  public static uint Query(int pid, string birth, long value, IntPtr worker) {
    IntPtr job = Job(pid, birth, value);
    try {
      if (worker != IntPtr.Zero && !CairnAtomicJob.Member(worker, job)) throw new Exception("independent membership failed");
      return CairnAtomicJob.Count(job);
    } finally { CairnAtomicJob.CloseHandle(job); }
  }
  public static long Foreign(int pid, string birth, long value, int scratch, string scratchBirth, bool release) {
    IntPtr owner = OpenProcess(0x1040, false, scratch), copy = IntPtr.Zero;
    if (owner == IntPtr.Zero) throw new Win32Exception(Marshal.GetLastWin32Error(), "scratch handle owner");
    try {
      if (CairnAtomicJob.Birth(owner) != scratchBirth) throw new Exception("scratch birth mismatch");
      if (release) { if (!DuplicateHandle(owner, new IntPtr(value), GetCurrentProcess(), out copy, 0, false, 3)) throw new Win32Exception(Marshal.GetLastWin32Error(), "release scratch handle"); return 0; }
      copy = Job(pid, birth, value); IntPtr remote;
      if (!DuplicateHandle(GetCurrentProcess(), copy, owner, out remote, 4, false, 0)) throw new Win32Exception(Marshal.GetLastWin32Error(), "retain scratch handle");
      return remote.ToInt64();
    } finally { if (copy != IntPtr.Zero) CairnAtomicJob.CloseHandle(copy); CairnAtomicJob.CloseHandle(owner); }
  }
  public static void Handles(int pid, long value) {
    if (IntPtr.Size != 8) throw new Exception("handle oracle requires x64");
    for (int length = 1048576; length <= 67108864; length *= 2) {
      IntPtr buffer = Marshal.AllocHGlobal(length);
      try {
        int returned; int status = NtQuerySystemInformation(64, buffer, length, out returned);
        if (status == unchecked((int)0xc0000004)) continue;
        if (status != 0) throw new Exception("handle snapshot NTSTATUS " + status);
        long count = Marshal.ReadInt64(buffer); IntPtr target = IntPtr.Zero;
        if (count < 0 || count > (length - 16) / 40) throw new Exception("invalid handle snapshot");
        for (int index = 0; index < count; index++) {
          IntPtr entry = IntPtr.Add(buffer, 16 + index * 40);
          if (Marshal.ReadInt64(entry, 8) == pid && Marshal.ReadInt64(entry, 16) == value) target = Marshal.ReadIntPtr(entry);
        }
        if (target == IntPtr.Zero) throw new Exception("target job handle not observed");
        int owners = 0;
        for (int index = 0; index < count; index++) {
          IntPtr entry = IntPtr.Add(buffer, 16 + index * 40);
          if (Marshal.ReadIntPtr(entry) != target) continue;
          long owner = Marshal.ReadInt64(entry, 8);
          if (owner == pid) owners++;
          if (owner != pid) throw new Exception("target job handle retained by " + owner);
        }
        if (owners != 1) throw new Exception("supervisor does not hold exactly one target job handle");
        return;
      } finally { Marshal.FreeHGlobal(buffer); }
    }
    throw new Exception("handle snapshot exceeded bound");
  }
}`;

const descendant = String.raw`$ErrorActionPreference='Stop'
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Join-Path $PSScriptRoot 'guardian.exe')))
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Join-Path $PSScriptRoot 'native.dll')))
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'descendant'),([string]$PID+':'+[CairnAtomicJob]::Birth([Diagnostics.Process]::GetCurrentProcess().Handle)))
[void][Threading.ManualResetEvent]::new($false).WaitOne()
`;
const worker = String.raw`$ErrorActionPreference='Stop'
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Join-Path $PSScriptRoot 'guardian.exe')))
[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes((Join-Path $PSScriptRoot 'native.dll')))
$start=[Diagnostics.ProcessStartInfo]::new()
$start.FileName=Join-Path $PSHOME 'powershell.exe'
$start.Arguments='-NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+(Join-Path $PSScriptRoot 'descendant.ps1')+'"'
$start.UseShellExecute=$false; $start.CreateNoWindow=$true
$child=[Diagnostics.Process]::Start($start)
while(-not [IO.File]::Exists((Join-Path $PSScriptRoot 'descendant'))){if($child.HasExited){throw 'descendant exited before readiness'};[void]$child.WaitForExit(10)}
[IO.File]::WriteAllText((Join-Path $PSScriptRoot 'ready.tmp'),([string]$PID+':'+[CairnAtomicJob]::Birth([Diagnostics.Process]::GetCurrentProcess().Handle)+','+[IO.File]::ReadAllText((Join-Path $PSScriptRoot 'descendant'))))
[IO.File]::Move((Join-Path $PSScriptRoot 'ready.tmp'),(Join-Path $PSScriptRoot 'ready'))
$release=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,('Local\'+[IO.Path]::GetFileName($PSScriptRoot)+'-release'))
try { [void]$release.WaitOne() } finally { $release.Dispose();$child.Dispose() }
exit 0
`;
function delayedGuardianNotification(source: string): string {
  source = source.replace("if (reason == 1) cutoff =", 'System.IO.File.WriteAllText(System.IO.Path.Combine(root, "wake-cutoff"), cutoff.ToString()); if (reason == 1) cutoff =');
  source = source.split("\n").map((line) => line.includes('"guardian failure cleanup unconfirmed"') ? line.replace("WaitForSingleObject(supervisor,", "DelayedNotification(root, supervisor,") : line).join("\n");
  source = source.replace("public static int Main", String.raw`static uint DelayedNotification(string root, IntPtr supervisor, uint milliseconds) {
    System.IO.File.WriteAllText(System.IO.Path.Combine(root, "catch-wait"), milliseconds.ToString());
    using (System.Threading.ManualResetEvent pending = new System.Threading.ManualResetEvent(false)) pending.WaitOne(checked((int)(milliseconds * 9L / 10)));
    return WaitForSingleObject(supervisor, 0);
  }
  public static int Main`);
  return source;
}

function controlFault(control: string): AtomicFault {
  if (control === "malformed") return "loading";
  if (control === "create-cleanup") return "post-create";
  if (["deadline", "death", "normal", "unarmed"].includes(control)) return "none";
  return control as AtomicFault;
}

const controls = ["post-create", "attribute", "creation", "assignment", "verification", "create-cleanup", "deadline", "loading", "unarmed", "cleanup", "death", "normal", "malformed"];
if (process.argv[4] && !controls.includes(process.argv[4])) throw new Error("Unknown native control");
const sources: string[] = [];
const payloads = controls.filter((control) => !process.argv[4] || control === process.argv[4]).map((control) => {
  const fault = controlFault(control);
  const files: [string, string][] = [...atomicSupervisorFiles(8_000, 2_000, fault), ["worker.ps1", worker], ["descendant.ps1", descendant]];
  for (const entry of files) {
    if (control === "malformed" && entry[0] === "guardian.cs") entry[1] = delayedGuardianNotification(entry[1]);
    if (control === "verification" && entry[0] === "supervisor.ps1") entry[1] = entry[1].replace("$job.Verify($child)", "$heldJob=$job; $job=[CairnAtomicJob]::new(); $job.Verify($child)");
    if (control === "unarmed" && entry[0].endsWith(".cs")) entry[1] = entry[1].replace("IntPtr supervisor = Open(pid, birth);", 'System.IO.File.WriteAllText(System.IO.Path.Combine(root, "guardian-starting"), System.Diagnostics.Process.GetCurrentProcess().Id + ":" + '+(entry[0] === "native.cs" ? "CairnAtomicJob." : "")+'Birth(GetCurrentProcess())); using (System.Threading.ManualResetEvent pause = new System.Threading.ManualResetEvent(false)) pause.WaitOne(); IntPtr supervisor = Open(pid, birth);');
    if (control === "create-cleanup" && entry[0].endsWith(".cs")) entry[1] = entry[1].replace("pause.WaitOne();", 'new System.Threading.EventWaitHandle(false, System.Threading.EventResetMode.ManualReset, @"Local\\" + System.IO.Path.GetFileName(directory) + "-postfailure").WaitOne(); throw new Exception("post-create failure");').replace('Check(TerminateJobObject(job, 0x4341), "TerminateJobObject");', 'throw new Exception("job termination failure");');
    if (control === "create-cleanup" && entry[0] === "supervisor.ps1") entry[1] = entry[1].replace("$failure=$_.Exception.GetBaseException().Message", "$failure=$_.Exception.GetBaseException().Message; [IO.File]::WriteAllText((Join-Path $root 'caught'),$failure); ControlGate 'caught'");
  }
  return { control, files: files.map(([name, source]) => {
    let index = sources.indexOf(source);
    if (index < 0) { index = sources.length; sources.push(source); }
    return [name, index];
  }) };
});
const nativeControls = String.raw`$ErrorActionPreference='Stop'; $ProgressPreference='SilentlyContinue'
[Console]::Out.WriteLine('native-observer-loading')
$bytes=[Convert]::FromBase64String('__PAYLOADS__')
$compressed=[IO.MemoryStream]::new($bytes,0,$bytes.Length)
$decompressed=[IO.Compression.GZipStream]::new($compressed,[IO.Compression.CompressionMode]::Decompress)
$reader=[IO.StreamReader]::new($decompressed)
try{$manifest=$reader.ReadToEnd() | ConvertFrom-Json;$all=$manifest.cases;$sources=$manifest.sources}finally{$reader.Dispose();$decompressed.Dispose();$compressed.Dispose()}
Add-Type -TypeDefinition $manifest.native
$ceiling=[CairnAtomicGuardian]::Now+120000
$failures=[Collections.Generic.List[string]]::new()
function Check([bool]$condition,[string]$message){if(-not $condition){throw $message}}
function WaitFile([string]$name){
  $path=Join-Path $root $name
  while(-not [IO.File]::Exists($path)) {
    Check ([CairnAtomicGuardian]::Remaining($ceiling) -gt 0) ('missing event '+$name)
    Check ([CairnAtomicJob]::WaitForSingleObject($supervisor.Process,10) -eq 258) ('supervisor exited before '+$name)
  }
  return [IO.File]::ReadAllText($path)
}
function Gate([string]$name){
  while($true){
    try{$event=[Threading.EventWaitHandle]::OpenExisting('Local\'+[IO.Path]::GetFileName($root)+'-'+$name);try{[void]$event.Set();return}finally{$event.Dispose()}}
    catch [Threading.WaitHandleCannotBeOpenedException]{Check ([CairnAtomicGuardian]::Remaining($ceiling) -gt 0) ('missing gate '+$name);[void][CairnAtomicJob]::WaitForSingleObject($supervisor.Process,10)}
  }
}
function Identify([string]$role,[string]$identity){
  $parts=$identity.Split(':');Check ($parts.Count -eq 2) 'malformed native identity'
  $handle=[CairnAtomicGuardian]::Open([int]$parts[0],$parts[1]);$handles.Add($handle)
  Check ([CairnAtomicJob]::WaitForSingleObject($handle,0) -eq 258) ($role+' not alive')
  $red=$false;try{[CairnAtomicGuardian]::RequireGone($handle)}catch{$red=$true};Check $red 'gone oracle accepted live identity'
  $identities.Add(@{role=$role;pid=[int]$parts[0];birth=$parts[1]})
  return $handle
}
Check ([CairnAtomicJob]::InsideSshdJob()) 'observer not inside sshd job'
try {
  foreach($step in @(@(0,1000),@(500,500),@(1000,0),@(1500,0),@(2000,0))){Check ([CairnAtomicGuardian]::RemainingAt(1000,$step[0]) -eq $step[1]) 'stepped run clock failed'}
  foreach($step in @(@(0,200),@(500,700),@(1000,1200),@(1500,1200))){Check ([CairnAtomicGuardian]::CleanupUntil($step[0],1000,200) -eq $step[1]) 'stepped cleanup clock failed'}
  Check ([CairnAtomicGuardian]::RemainingAt([long]::MinValue,1000) -eq 0) 'long.MinValue wrapped remaining time'
  Check ([CairnAtomicGuardian]::RemainingAt([long]::MaxValue,1000) -eq 4294967294) 'long.MaxValue remaining bound failed'
  foreach($cutoff in @([long]::MinValue,[long]::MaxValue)){ $rejected=$false;try{[void][CairnAtomicGuardian]::ValidateCutoff($cutoff,500,1000,200)}catch{$rejected=$_.Exception.GetBaseException().Message -eq 'cleanup cutoff outside run window'};Check $rejected 'invalid cutoff accepted' }
  foreach($step in @(@(0,100),@(99,1),@(100,0),@(101,0))){Check ([CairnAtomicGuardian]::RemainingAt([CairnAtomicGuardian]::KillAt(200,200),$step[0]) -eq $step[1]) 'guardian kill point failed'}
  @{control='stepped-clock';result='passed'} | ConvertTo-Json -Compress
} catch { $failures.Add($_.Exception.Message); @{control='stepped-clock';result='FAILED';reason=$_.Exception.Message} | ConvertTo-Json -Compress }
try {
  $script=$sources[($all[0].files | Where-Object { $_[0] -eq 'supervisor.ps1' })[1]]
  $tokens=$null;$errors=$null;$tree=[Management.Automation.Language.Parser]::ParseInput($script,[ref]$tokens,[ref]$errors)
  $opening=$tree.FindAll({param($syntax) if($syntax -isnot [Management.Automation.Language.InvokeMemberExpressionAst] -or $syntax.Member.Value -ne 'GetCurrentProcess'){return $false};$parent=$syntax.Parent;while($null -ne $parent){if($parent -is [Management.Automation.Language.LoopStatementAst]){return $true};$parent=$parent.Parent};return $false},$true)
  Check ($errors.Count -eq 0 -and $opening.Count -eq 0) 'drain loop opens process handle repeatedly'
  @{control='drain-handle';result='passed'} | ConvertTo-Json -Compress
} catch { $failures.Add($_.Exception.Message); @{control='drain-handle';result='FAILED';reason=$_.Exception.Message} | ConvertTo-Json -Compress }
foreach($case in $all){
  $root=Join-Path $env:TEMP ('cairn-atomic-'+[guid]::NewGuid().ToString())
  [void][IO.Directory]::CreateDirectory($root)
  $handles=[Collections.Generic.List[IntPtr]]::new();$identities=[Collections.Generic.List[object]]::new()
  $safety=$null;$supervisor=$null;$clean=$false;$passed=$false;$receipt=$null
  try {
    foreach($entry in $case.files){[IO.File]::WriteAllText((Join-Path $root $entry[0]),$sources[$entry[1]])}
    $safety=[CairnAtomicJob]::new();$exe=Join-Path $PSHOME 'powershell.exe'
    $supervisor=$safety.Create($exe,('"'+$exe+'" -NoProfile -NonInteractive -ExecutionPolicy Bypass -File "'+(Join-Path $root 'start.ps1')+'"'),$root,'')
    $safety.Verify($supervisor)
    $supervisorBirth=[CairnAtomicJob]::Birth($supervisor.Process)
    $caseUntil=[CairnAtomicGuardian]::Now+12000
    [void](Identify 'supervisor' ([string]$supervisor.Pid+':'+$supervisorBirth))
    [CairnAtomicJob]::Resume($supervisor)
    if($case.control -eq 'unarmed'){$armed=WaitFile 'guardian-starting'}else{$armed=WaitFile 'armed'}
    $guardian=Identify 'guardian' (($armed.Split(':')[0..1])-join ':')
    $guardianPid=[int]$armed.Split(':')[0]
    $jobValue=0L;$workerHandle=[IntPtr]::Zero
    if($case.control -eq 'malformed') {
      [void](WaitFile 'loading');[IO.File]::WriteAllText((Join-Path $root 'cleanup-until'),'malformed');Gate 'shutdown'
    }
    elseif($case.control -eq 'loading') { [void](WaitFile 'loading'); Check (-not [IO.File]::Exists((Join-Path $root 'native.dll')) -and -not [IO.File]::Exists((Join-Path $root 'native.exe'))) 'full helper compiled before guardian loading control' }
    elseif($case.control -eq 'unarmed') { }
    elseif($case.control -in @('attribute','creation','assignment')) {
      [void](WaitFile 'prepared');$jobValue=[long](WaitFile 'job')
      Check ([CairnAtomicInspector]::Query($supervisor.Pid,$supervisorBirth,$jobValue,[IntPtr]::Zero) -eq 0) 'precreation job not empty'
      Check (-not (Test-Path -LiteralPath (Join-Path $root 'result.json'))) 'unexpected completion receipt'
      Gate 'create';$apiFailure=WaitFile 'failed'
      Check ([CairnAtomicInspector]::Query($supervisor.Pid,$supervisorBirth,$jobValue,[IntPtr]::Zero) -eq 0) 'failed API left a child'
      Check (-not (Test-Path -LiteralPath (Join-Path $root 'startup'))) 'failed API returned startup identity'
      $expected=if($case.control -eq 'attribute'){'UpdateProcThreadAttribute'}else{'CreateProcessW JOB_LIST'}
      Check ($apiFailure.Contains($expected)) ('wrong failed API: '+$apiFailure)
      Check ($apiFailure -match '\([1-9][0-9]*\)') 'failed API omitted its Windows error code'
      [CairnAtomicInspector]::Handles($supervisor.Pid,$jobValue)
      Gate 'observed'
    } else {
      if($case.control -in @('post-create','verification','create-cleanup')){$startup=WaitFile 'startup';$workerHandle=Identify 'worker' $startup}
      else {
        $ready=(WaitFile 'ready').Split(',');$workerHandle=Identify 'worker' $ready[0];$descendantHandle=Identify 'descendant' $ready[1]
        $wrongBirthRejected=$false
        try{$unexpected=[CairnAtomicGuardian]::Open([int]$ready[0].Split(':')[0],([bigint]$ready[0].Split(':')[1]+1).ToString());[void][CairnAtomicJob]::CloseHandle($unexpected)}catch{$wrongBirthRejected=$_.Exception.GetBaseException().Message -eq 'creation FILETIME mismatch'}
        Check $wrongBirthRejected 'wrong FILETIME accepted'
        Check ([CairnAtomicJob]::WaitForSingleObject($workerHandle,0) -eq 258) 'wrong FILETIME killed live worker'
      }
      $jobValue=[long](WaitFile 'job')
      $active=[CairnAtomicInspector]::Query($supervisor.Pid,$supervisorBirth,$jobValue,$workerHandle)
      Check ($active -ge 1) 'worker not independently observed in job'
      if($case.control -notin @('post-create','verification','create-cleanup')){[void][CairnAtomicInspector]::Query($supervisor.Pid,$supervisorBirth,$jobValue,$descendantHandle)}
      [CairnAtomicInspector]::Handles($supervisor.Pid,$jobValue)
      if($case.control -eq 'normal') {
        $scratch=$safety.Create($exe,('"'+$exe+'" -NoProfile -NonInteractive -Command "[void][Threading.ManualResetEvent]::new($false).WaitOne()"'),$root,'')
        try {
          $scratchBirth=[CairnAtomicJob]::Birth($scratch.Process);[void](Identify 'scratch' ([string]$scratch.Pid+':'+$scratchBirth));[CairnAtomicJob]::Resume($scratch)
          $foreign=[CairnAtomicInspector]::Foreign($supervisor.Pid,$supervisorBirth,$jobValue,$scratch.Pid,$scratchBirth,$false)
          try { $rejected=$false;try{[CairnAtomicInspector]::Handles($supervisor.Pid,$jobValue)}catch{$rejected=$_.Exception.GetBaseException().Message.Contains('target job handle retained by '+$scratch.Pid)};Check $rejected 'foreign job holder accepted' }
          finally { [void][CairnAtomicInspector]::Foreign(0,'',$foreign,$scratch.Pid,$scratchBirth,$true) }
          [CairnAtomicInspector]::Handles($supervisor.Pid,$jobValue);[CairnAtomicGuardian]::Kill($scratch.Process)
        } finally { [void][CairnAtomicJob]::CloseHandle($scratch.Thread);[void][CairnAtomicJob]::CloseHandle($scratch.Process) }
      }
      if($case.control -in @('post-create','death')) {
        if($case.control -eq 'post-create'){Check (-not (Test-Path -LiteralPath (Join-Path $root 'verified'))) 'post-create worker passed verification'}
        [CairnAtomicGuardian]::Kill($supervisor.Process)
      } elseif($case.control -eq 'verification'){Gate 'verify'}
      elseif($case.control -eq 'create-cleanup'){Gate 'postfailure';[void](WaitFile 'caught');Check ([CairnAtomicJob]::WaitForSingleObject($workerHandle,0) -eq 0) 'Create catch left exact child alive';Gate 'caught'}
      elseif($case.control -in @('normal','cleanup')){Gate 'release';if($case.control -eq 'cleanup'){[void](WaitFile 'cleanup')}}
    }
    foreach($handle in $handles){Check ([CairnAtomicJob]::WaitForSingleObject($handle,[CairnAtomicGuardian]::Remaining([Math]::Min($ceiling,$caseUntil))) -eq 0) 'exact identity remained alive';[CairnAtomicGuardian]::RequireGone($handle)}
    $guardianTiming=$null
    if($case.control -eq 'malformed'){
      $cutoff=[long][IO.File]::ReadAllText((Join-Path $root 'wake-cutoff'));$ended=[CairnAtomicGuardian]::Now
      $wait=[long][IO.File]::ReadAllText((Join-Path $root 'catch-wait'));$errorText=[IO.File]::ReadAllText((Join-Path $root 'guardian-error'))
      @{control='malformed-timing';cutoff=$cutoff;observedGoneAt=$ended;catchWaitMs=$wait;guardianError=$errorText;gone=$true} | ConvertTo-Json -Compress
      Check ($errorText.Contains('correct format') -and [CairnAtomicJob]::ExitCode($guardian) -ne 0) 'malformed shutdown did not fail parsing'
      Check ($ended -lt $cutoff) 'guardian catch outlived shutdown cutoff'
      $guardianTiming=@($ended,$cutoff)
    }
    elseif($case.control -ne 'unarmed'){$guardianTiming=(Get-Content -LiteralPath (Join-Path $root 'guardian-done') -Raw).Split(':');Check ($guardianTiming.Count -eq 2 -and [long]$guardianTiming[0] -le [long]$guardianTiming[1]) 'guardian shared cutoff unconfirmed'}
    $receipt=$null
    if($case.control -notin @('post-create','death','loading','unarmed','malformed')) {
      $receipt=Get-Content -LiteralPath (Join-Path $root 'result.json') -Raw | ConvertFrom-Json
      if($case.control -eq 'cleanup'){Check ($receipt.cleanup -eq $false -and $receipt.failure.Contains('unconfirmed')) 'slow cleanup did not write unconfirmed receipt'}
      elseif($case.control -ne 'create-cleanup'){Check ($receipt.cleanup -eq $true -and $receipt.active -eq 0) 'cleanup receipt unconfirmed'}
      if($case.control -eq 'normal'){Check ($receipt.workerExit -eq 0 -and $null -eq $receipt.failure -and $receipt.signaled -eq $true) 'normal exit failed'}
      else{Check ($null -ne $receipt.failure -and [CairnAtomicJob]::ExitCode($supervisor.Process) -ne 0) 'fault did not fail'}
      if($case.control -eq 'verification'){Check ($receipt.failure.Contains('worker outside private job') -and $receipt.signaled -eq $true) 'real non-member cleanup not proved'}
    } else {Check (-not (Test-Path -LiteralPath (Join-Path $root 'result.json'))) 'killed supervisor claimed cleanup'}
    $handleProof=if($jobValue -gt 0){'only supervisor'}else{'no target job created'}
    @{control=$case.control;runId=[IO.Path]::GetFileName($root);identities=$identities.ToArray();red='live identities rejected';handles=$handleProof;scratchHolderRejected=($case.control -eq 'normal');gone=$true;guardianTiming=$guardianTiming;receipt=$receipt} | ConvertTo-Json -Compress -Depth 4
    $passed=$true
  } catch { $failures.Add($case.control+': '+$_.Exception.Message); @{control=$case.control;runId=[IO.Path]::GetFileName($root);result='FAILED';reason=$_.Exception.Message;identities=$identities.ToArray()} | ConvertTo-Json -Compress -Depth 4 } finally {
    if(-not $passed){foreach($name in @('guardian-error','failed','result.json')){$path=Join-Path $root $name;if(Test-Path -LiteralPath $path){[Console]::Error.WriteLine($name+': '+[IO.File]::ReadAllText($path))}}}
    try {
      if($null -ne $safety){$safety.Terminate();while($safety.Active() -ne 0){Check ([CairnAtomicGuardian]::Remaining($ceiling) -gt 0) 'safety cleanup unconfirmed'}}
      foreach($handle in $handles){Check ([CairnAtomicJob]::WaitForSingleObject($handle,[CairnAtomicGuardian]::Remaining($ceiling)) -eq 0) 'safety identity unconfirmed'}
      $clean=$true
    } finally {
      foreach($handle in $handles){[void][CairnAtomicJob]::CloseHandle($handle)}
      if($null -ne $supervisor){[void][CairnAtomicJob]::CloseHandle($supervisor.Thread);[void][CairnAtomicJob]::CloseHandle($supervisor.Process)}
      if($null -ne $safety){$safety.Dispose()}
      if($clean){
        Remove-Item -LiteralPath $root -Recurse -Force
        Check (-not [IO.Directory]::Exists($root)) 'run directory removal unconfirmed'
        @{control=$case.control;safetyCleanup='confirmed';filesRemoved=$true;identities=$identities.ToArray()} | ConvertTo-Json -Compress -Depth 3
      }else{Write-Error ('REFUSED unconfirmed cleanup '+$root)}
      if(-not $passed){[Console]::Error.WriteLine('FAILED control '+$case.control+' run='+[IO.Path]::GetFileName($root))}
    }
  }
}
if($failures.Count -gt 0){throw ($failures -join '; ')}
`.replace("__PAYLOADS__", gzipSync(Buffer.from(JSON.stringify({ cases: payloads, sources, native: ATOMIC_NATIVE_SOURCE + observerSource }))).toString("base64"));

const compressedControls = gzipSync(Buffer.from(nativeControls)).toString("base64");
writeFileSync(output, process.argv[3] === "controls" ? String.raw`$ErrorActionPreference='Stop';$ProgressPreference='SilentlyContinue'
[Console]::Out.WriteLine('native-payload-expanding')
$bytes=[Convert]::FromBase64String('${compressedControls}');$memory=[IO.MemoryStream]::new($bytes,0,$bytes.Length);$gzip=[IO.Compression.GZipStream]::new($memory,[IO.Compression.CompressionMode]::Decompress);$reader=[IO.StreamReader]::new($gzip)
try{& ([ScriptBlock]::Create($reader.ReadToEnd()))}finally{$reader.Dispose();$gzip.Dispose();$memory.Dispose()}
` : support);
