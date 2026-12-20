#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { verifyAtomicPackage, withAtomicPackage } from "../scripts/windows-atomic-package-smoke.mts";
import { HOST_SERVICE_SMOKE_HANG_CEILING_MS } from "./hang-ceiling.mts";

if (process.platform !== "win32") throw new Error("Staging controls require native Windows");
const script = String.raw`$ErrorActionPreference='Stop'
[void][Reflection.Assembly]::LoadFile((Join-Path $PSScriptRoot 'cairn-atomic-launcher.exe'))
Add-Type -TypeDefinition @'
public static class CairnStagingWriteControl {
  public static readonly System.Action<System.IO.FileStream,byte[]> Interrupted = Write;
  static void Write(System.IO.FileStream stream, byte[] source) {
    stream.Write(source, 0, 1);
    stream.Flush(true);
    throw new System.IO.IOException("staging write interrupted");
  }
}
'@
$runs=[Collections.Generic.List[object]]::new()
$leases=[Collections.Generic.List[object]]::new()
$records=[Collections.Generic.List[object]]::new()
function Check([bool]$condition,[string]$reason) { if(-not $condition){throw $reason} }
function Reject([scriptblock]$action,[string]$reason) {
  $message=$null
  try { & $action } catch {
    $cause=$_.Exception
    while($null -ne $cause.InnerException){$cause=$cause.InnerException}
    $message=$cause.Message
  }
  Check ($null -ne $message -and $message.Contains($reason)) ('expected '+$reason+', got '+$message)
  return $message
}
function Begin {
  $stage=[CairnAtomicFiles.StagedRun]::Begin([guid]::NewGuid().ToString('D'),1)
  $runs.Add($stage)
  return $stage
}
function Remove($stage) {
  $path=$stage.Binding.Path
  $parent=$stage.Binding.ParentPath
  $stage.Remove($stage.Binding)
  Check (-not [IO.Directory]::Exists($path)) 'run directory remains after native removal'
  Check ([IO.Directory]::Exists($parent)) 'shared parent was removed'
}
function Case([string]$name,[scriptblock]$action) {
  try { & $action }
  catch { ConvertTo-Json -InputObject @{control=$name;pass=$false;failure=$_.Exception.Message} -Compress;throw }
  $records.Add(@{control=$name;pass=$true})
}
try {
  Case 'empty staging binds native identities and removes only its run' {
    $stage=Begin
    $bound=$stage.Binding
    Check ($bound.Sequence -eq 1 -and $bound.Identity.FileId.Length -eq 32 -and $bound.ParentIdentity.FileId.Length -eq 32) 'binding is incomplete'
    Check ($bound.Identity.Volume -eq $bound.ParentIdentity.Volume -and $bound.Identity.FileId -ne $bound.ParentIdentity.FileId) 'binding identities are not distinct on one volume'
    Check ([IO.Path]::GetFileName($bound.Path) -ceq $bound.RunGuid) 'GUID is not bound to leaf'
    $stage.Check($bound)
    Remove $stage
    [void](Reject {$stage.Check($bound)} 'disposed')
  }
  Case 'source bytes are preserved and a second creation refuses without overwrite' {
    $stage=Begin
    [byte[]]$bytes=0,1,10,13,128,255
    $stage.StageSource($bytes)
    $source=Join-Path $stage.Binding.Path 'worker.ps1'
    Check ([Convert]::ToBase64String([IO.File]::ReadAllBytes($source)) -ceq [Convert]::ToBase64String($bytes)) 'source bytes changed'
    [void](Reject {$stage.StageSource([byte[]]@(42))} 'relative directory open failed: worker.ps1')
    Check ([Convert]::ToBase64String([IO.File]::ReadAllBytes($source)) -ceq [Convert]::ToBase64String($bytes)) 'collision overwrote source'
    $stage.Check($stage.Binding)
    Remove $stage
  }
  Case 'interrupted staging remains bound and can remove a partial source' {
    $stage=Begin
    $method=$stage.GetType().GetMethod('StageSource',[Reflection.BindingFlags]'Instance,NonPublic')
    Check ($null -ne $method) 'StageSource write seam is absent'
    [void](Reject {$method.Invoke($stage,[object[]]@([byte[]]@(1,2,3),[CairnStagingWriteControl]::Interrupted))} 'staging write interrupted')
    $partial=[IO.File]::ReadAllBytes((Join-Path $stage.Binding.Path 'worker.ps1'))
    Check ($partial.Length -eq 1 -and $partial[0] -eq 1) 'StageSource did not leave its actual partial write'
    $stage.Check($stage.Binding)
    Check ([IO.Directory]::Exists($stage.Binding.Path)) 'failure silently removed staging'
    Remove $stage
    $empty=Begin
    $empty.StageSource([byte[]]@())
    Check ([IO.File]::ReadAllBytes((Join-Path $empty.Binding.Path 'worker.ps1')).Length -eq 0) 'empty source was not staged'
    Remove $empty
  }
  Case 'an existing GUID directory refuses and preserves the original identity' {
    $guid=[guid]::NewGuid().ToString('D')
    $lease=[CairnAtomicFiles.DirectoryLease]::Open($guid)
    $leases.Add($lease)
    Check $lease.LeafCreated 'fixture did not create its GUID'
    [void](Reject {[CairnAtomicFiles.StagedRun]::Begin($guid,1)} 'relative directory open failed:')
    $lease.Check()
    Check ([IO.Directory]::GetFileSystemEntries($lease.Path).Length -eq 0) 'GUID collision changed the directory'
    $binding=[Reflection.BindingFlags]'Instance,NonPublic'
    $lease.GetType().GetMethod('Remove',$binding).Invoke($lease,@())
  }
  Case 'shutdown and cancel event collisions refuse before directory creation' {
    foreach($role in @('shutdown','cancel')) {
      $guid=[guid]::NewGuid().ToString('D')
      $name='Local\CairnAtomic-'+$guid+'-'+$role
      $created=$false
      $event=[Threading.EventWaitHandle]::new($false,[Threading.EventResetMode]::ManualReset,$name,[ref]$created)
      try {
        Check $created 'fixture event collision'
        [void](Reject {[CairnAtomicFiles.StagedRun]::Begin($guid,1)} ('staging event collision: '+$role))
        Check ($event.Set() -and $event.WaitOne(0)) 'collision closed the existing event'
      } finally { $event.Dispose() }
      $stage=[CairnAtomicFiles.StagedRun]::Begin($guid,1)
      $runs.Add($stage)
      Remove $stage
    }
  }
  Case 'missing or changed GUID path identities and sequence refuse binding' {
    $stage=Begin
    $bound=$stage.Binding
    $variants=@(
      $null,
      [CairnAtomicFiles.RunBinding]::new([guid]::NewGuid().ToString('D'),$bound.ParentPath,$bound.Path,$bound.ParentIdentity,$bound.Identity,1),
      [CairnAtomicFiles.RunBinding]::new($bound.RunGuid,$bound.ParentPath+'-other',$bound.Path,$bound.ParentIdentity,$bound.Identity,1),
      [CairnAtomicFiles.RunBinding]::new($bound.RunGuid,$bound.ParentPath,$bound.Path+'-other',$bound.ParentIdentity,$bound.Identity,1),
      [CairnAtomicFiles.RunBinding]::new($bound.RunGuid,$bound.ParentPath,$bound.Path,$bound.Identity,$bound.Identity,1),
      [CairnAtomicFiles.RunBinding]::new($bound.RunGuid,$bound.ParentPath,$bound.Path,$bound.ParentIdentity,$bound.ParentIdentity,1),
      [CairnAtomicFiles.RunBinding]::new($bound.RunGuid,$bound.ParentPath,$bound.Path,$null,$bound.Identity,1),
      [CairnAtomicFiles.RunBinding]::new($bound.RunGuid,$bound.ParentPath,$bound.Path,$bound.ParentIdentity,$bound.Identity,2)
    )
    foreach($wrong in $variants) {
      [void](Reject {$stage.Check($wrong)} 'staging binding mismatch or unreadable')
      [void](Reject {$stage.Remove($wrong)} 'staging binding mismatch or unreadable')
      $stage.Check($bound)
    }
    Remove $stage
  }
  Case 'unreadable staged source refuses inspection and removal without claiming absence' {
    $stage=Begin
    $stage.StageSource([byte[]]@(1))
    $source=Join-Path $stage.Binding.Path 'worker.ps1'
    $locked=[IO.File]::Open($source,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None)
    try {
      [void](Reject {$stage.Check($stage.Binding)} 'relative directory open failed: worker.ps1')
      [void](Reject {$stage.Remove($stage.Binding)} 'relative directory open failed: worker.ps1')
      Check ([IO.Directory]::Exists($stage.Binding.Path)) 'unreadable binding claimed absence'
    } finally { $locked.Dispose() }
    $stage.Check($stage.Binding)
    Remove $stage
  }
  Case 'source replacement refuses until the original identity is restored' {
    $stage=Begin
    $stage.StageSource([byte[]]@(1))
    $source=Join-Path $stage.Binding.Path 'worker.ps1'
    $original=Join-Path $stage.Binding.Path 'original.ps1'
    [IO.File]::Move($source,$original)
    try {
      [IO.File]::WriteAllBytes($source,[byte[]]@(2))
      [void](Reject {$stage.Check($stage.Binding)} 'staged source identity changed')
    } finally {
      [IO.File]::Delete($source)
      [IO.File]::Move($original,$source)
    }
    $stage.Check($stage.Binding)
    Remove $stage
  }
  Case 'a source missing outside cleanup still refuses until restored' {
    $stage=Begin
    $stage.StageSource([byte[]]@(1))
    $source=Join-Path $stage.Binding.Path 'worker.ps1'
    $held=Join-Path $stage.Binding.Path 'saved-source'
    [IO.File]::Move($source,$held)
    try {
      [void](Reject {$stage.Check($stage.Binding)} 'relative directory open failed: worker.ps1')
      [void](Reject {$stage.Remove($stage.Binding)} 'relative directory open failed: worker.ps1')
    } finally { [IO.File]::Move($held,$source) }
    Remove $stage
  }
  Case 'partial removal retries after deleting its source and rejects a replacement' {
    $stage=Begin
    $stage.StageSource([byte[]]@(1))
    $source=Join-Path $stage.Binding.Path 'worker.ps1'
    $blocked=Join-Path $stage.Binding.Path 'z-readonly'
    [IO.File]::WriteAllText($blocked,'keep')
    [IO.File]::SetAttributes($blocked,[IO.FileAttributes]::ReadOnly)
    try {
      [void](Reject {$stage.Remove($stage.Binding)} 'held identity removal failed')
      Check (-not [IO.File]::Exists($source)) 'removal did not delete the source before the obstruction'
      Check ([IO.File]::ReadAllText($blocked) -ceq 'keep') 'obstruction was removed'
      [IO.File]::SetAttributes($blocked,[IO.FileAttributes]::Normal)
      [IO.File]::WriteAllBytes($source,[byte[]]@(99))
      try { [void](Reject {$stage.Remove($stage.Binding)} 'staged source identity changed') }
      finally { [IO.File]::Delete($source) }
      Remove $stage
      Check $stage.Binding.SourceRemovedByCleanup 'source removal was not recorded in the binding'
    } finally {
      if([IO.File]::Exists($blocked)){[IO.File]::SetAttributes($blocked,[IO.FileAttributes]::Normal)}
      if([IO.Directory]::Exists($stage.Binding.Path)) {
        $flags=[Reflection.BindingFlags]'Instance,NonPublic'
        $lease=$stage.GetType().GetField('lease',$flags).GetValue($stage)
        $lease.GetType().GetMethod('Remove',$flags).Invoke($lease,@())
        ConvertTo-Json -InputObject @{safetyRescue='partial-removal-red';removed=$true} -Compress
      }
    }
  }
  Case 'a reparse child is removed without touching its target' {
    $stage=Begin
    $target=Join-Path $PSScriptRoot 'outside'
    [void][IO.Directory]::CreateDirectory($target)
    $sentinel=Join-Path $target 'sentinel'
    [IO.File]::WriteAllText($sentinel,'outside')
    $link=Join-Path $stage.Binding.Path 'junction'
    try {
      [void](New-Item -ItemType Junction -Path $link -Target $target)
      Remove $stage
      Check ([IO.File]::ReadAllText($sentinel) -ceq 'outside') 'removal followed a reparse child'
    } finally {
      if([IO.Directory]::Exists($link)){[IO.Directory]::Delete($link)}
      [IO.Directory]::Delete($target,$true)
    }
  }
  Case 'ordinary nested children with inherited access are removed through held handles' {
    $stage=Begin
    $nested=Join-Path $stage.Binding.Path 'nested\deeper'
    [void][IO.Directory]::CreateDirectory($nested)
    [IO.File]::WriteAllText((Join-Path $nested 'child'),'owned')
    Remove $stage
  }
  Case 'removal failure is reported and can retry after the obstruction is removed' {
    $stage=Begin
    $file=Join-Path $stage.Binding.Path 'readonly'
    [IO.File]::WriteAllText($file,'keep')
    [IO.File]::SetAttributes($file,[IO.FileAttributes]::ReadOnly)
    try {
      [void](Reject {$stage.Remove($stage.Binding)} 'held identity removal failed')
      Check ([IO.File]::ReadAllText($file) -ceq 'keep') 'failed removal claimed absence'
      $stage.Check($stage.Binding)
    } finally { [IO.File]::SetAttributes($file,[IO.FileAttributes]::Normal) }
    Remove $stage
  }
  Case 'invalid GUID empty sequence and disposed staging refuse explicitly' {
    foreach($bad in @('', '..', [guid]::NewGuid().ToString('D').ToUpperInvariant())) {
      [void](Reject {[CairnAtomicFiles.StagedRun]::Begin($bad,1)} 'invalid staging GUID or sequence')
    }
    [void](Reject {[CairnAtomicFiles.StagedRun]::Begin([guid]::NewGuid().ToString('D'),0)} 'invalid staging GUID or sequence')
    $stage=Begin
    $bound=$stage.Binding
    Remove $stage
    [void](Reject {$stage.StageSource([byte[]]@())} 'disposed')
  }
  foreach($record in $records){ConvertTo-Json -InputObject $record -Compress}
} finally {
  $cleanupErrors=[Collections.Generic.List[string]]::new()
  foreach($stage in $runs) {
    try { if([IO.Directory]::Exists($stage.Binding.Path)){$stage.Remove($stage.Binding)} }
    catch { $cleanupErrors.Add($_.Exception.Message) }
    finally { $stage.Dispose() }
  }
  foreach($lease in $leases) {
    try {
      if([IO.Directory]::Exists($lease.Path)) {
        $binding=[Reflection.BindingFlags]'Instance,NonPublic'
        $lease.GetType().GetMethod('Remove',$binding).Invoke($lease,@())
      }
    } catch { $cleanupErrors.Add($_.Exception.Message) }
    finally { $lease.Dispose() }
  }
  Check ($cleanupErrors.Count -eq 0) ('safety cleanup unconfirmed: '+[string]::Join('; ',$cleanupErrors))
}
ConvertTo-Json -InputObject @{safetyCleanup=$true;filesystemOnly=$true} -Compress
`;

await withAtomicPackage(async (fixture) => {
  await verifyAtomicPackage(fixture);
  const safety = await mkdtemp(join(tmpdir(), "cairn-staging-controls-"));
  try {
    await writeFile(join(safety, "cairn-atomic-launcher.exe"), await readFile(join(fixture.packageRoot, "dist/windows-atomic/cairn-atomic-launcher.exe")));
    const path = join(safety, "control.ps1");
    await writeFile(path, script);
    const result = await promisify(execFile)("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", path],
      { timeout: HOST_SERVICE_SMOKE_HANG_CEILING_MS, windowsHide: true, maxBuffer: 1024 * 1024 }).catch((error: unknown) => {
        if (error && typeof error === "object") {
          if ("stdout" in error) process.stdout.write(String(error.stdout));
          if ("stderr" in error) process.stderr.write(String(error.stderr));
        }
        throw error;
      });
    process.stdout.write(result.stdout);
    process.stderr.write(result.stderr);
    const records = result.stdout.trim().split(/\r?\n/u).map((line) => JSON.parse(line) as { control?: string; pass?: boolean });
    assert.deepEqual(records.filter((record) => record.control !== undefined).map((record) => record.control), [
      "empty staging binds native identities and removes only its run",
      "source bytes are preserved and a second creation refuses without overwrite",
      "interrupted staging remains bound and can remove a partial source",
      "an existing GUID directory refuses and preserves the original identity",
      "shutdown and cancel event collisions refuse before directory creation",
      "missing or changed GUID path identities and sequence refuse binding",
      "unreadable staged source refuses inspection and removal without claiming absence",
      "source replacement refuses until the original identity is restored",
      "a source missing outside cleanup still refuses until restored",
      "partial removal retries after deleting its source and rejects a replacement",
      "a reparse child is removed without touching its target",
      "ordinary nested children with inherited access are removed through held handles",
      "removal failure is reported and can retry after the obstruction is removed",
      "invalid GUID empty sequence and disposed staging refuse explicitly",
    ]);
    for (const record of records.filter((entry) => entry.control !== undefined)) assert.equal(record.pass, true);
    assert.deepEqual(records.at(-1), { safetyCleanup: true, filesystemOnly: true });
  } finally { await rm(safety, { recursive: true, force: true }); }
});
