#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { verifyAtomicPackage, withAtomicPackage } from "../scripts/windows-atomic-package-smoke.mts";
import { HOST_SERVICE_SMOKE_HANG_CEILING_MS } from "./hang-ceiling.mts";

if (process.platform !== "win32") throw new Error("Directory controls require native Windows");
const script = String.raw`$ErrorActionPreference='Stop'
$image=Join-Path $PSScriptRoot 'cairn-atomic-launcher.exe'
[void][Reflection.Assembly]::LoadFile($image)
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class CairnDirectoryControl {
  [DllImport("kernel32.dll",CharSet=CharSet.Unicode,SetLastError=true)]
  static extern SafeFileHandle CreateFileW(string path,uint access,uint share,IntPtr security,uint disposition,uint flags,IntPtr template);
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool GetFileInformationByHandleEx(SafeFileHandle handle,int kind,byte[] data,uint size);
  [DllImport("kernel32.dll",SetLastError=true)]
  static extern bool SetFileInformationByHandle(SafeFileHandle handle,int kind,byte[] data,uint size);
  public static SafeFileHandle HoldForDelete(string path) {
    SafeFileHandle handle=CreateFileW(path,0x10080,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero);
    if(handle.IsInvalid) using(handle) { throw new Win32Exception(Marshal.GetLastWin32Error()); }
    return handle;
  }
  public static void RemoveOwned(SafeFileHandle handle,string expected) {
    if(Identity(handle)!=expected) throw new Exception("safety leaf identity changed");
    if(!SetFileInformationByHandle(handle,4,new byte[]{1},1)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }
  public static string Identity(string path) {
    using(SafeFileHandle handle=CreateFileW(path,0x80,7,IntPtr.Zero,3,0x02200000,IntPtr.Zero)) {
      return Identity(handle);
    }
  }
  public static string Identity(SafeFileHandle handle) {
    if(handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
    byte[] data=new byte[24];
    if(!GetFileInformationByHandleEx(handle,18,data,24)) throw new Win32Exception(Marshal.GetLastWin32Error());
    string id=BitConverter.ToString(data,8,16).Replace("-","");
    if(id==new string('0',32)) throw new Exception("empty independent FILE_ID_128");
    return BitConverter.ToUInt64(data,0).ToString()+"/"+id;
  }
}
'@
$binding=[Reflection.BindingFlags]'Instance,NonPublic'
$leaseType=[CairnAtomicFiles.DirectoryLease]
$nativeType=$leaseType.Assembly.GetType('CairnAtomicFiles.Native',$true)
$static=[Reflection.BindingFlags]'Static,NonPublic'
$user=[Security.Principal.WindowsIdentity]::GetCurrent().User
$expected=[Environment]::GetFolderPath([Environment+SpecialFolder]::LocalApplicationData)
$fixture=Join-Path $expected ('cairn-directory-controls-'+[guid]::NewGuid().ToString('D'))
$environment=@{}
$previousCwd=[Environment]::CurrentDirectory
function Check([bool]$condition,[string]$reason) { if(-not $condition){throw $reason} }
function Id($identity) { return [string]$identity.Volume+'/'+$identity.FileId }
function RootError($error) { $cause=$error.Exception;while($null -ne $cause.InnerException){$cause=$cause.InnerException};return $cause.Message }
function Reject([scriptblock]$action,[string]$reason) {
  $failure=$null
  try { & $action } catch { $failure=RootError $_ }
  Check ($null -ne $failure -and $failure.Contains($reason)) ('expected refusal '+$reason+', got '+$failure)
  return $failure
}
function Private([string]$path) {
  [void][IO.Directory]::CreateDirectory($path)
  $acl=[Security.AccessControl.DirectorySecurity]::new()
  $acl.SetOwner($user);$acl.SetAccessRuleProtection($true,$false)
  $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user,'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
  [IO.Directory]::SetAccessControl($path,$acl)
}
function AccessAcl([string]$sddl) {
  $acl=[Security.AccessControl.DirectorySecurity]::new()
  $acl.SetSecurityDescriptorSddlForm($sddl,[Security.AccessControl.AccessControlSections]::Access)
  return $acl
}
function VerifyPrivate([string]$path) {
  $acl=[IO.Directory]::GetAccessControl($path)
  $descriptor=[Security.AccessControl.RawSecurityDescriptor]::new($acl.GetSecurityDescriptorSddlForm('Access,Owner'))
  Check ($descriptor.Owner -eq $user -and $acl.AreAccessRulesProtected -and $descriptor.DiscretionaryAcl.Count -eq 1) 'independent private descriptor rejected'
  $entry=$descriptor.DiscretionaryAcl[0]
  Check ($entry.SecurityIdentifier -eq $user -and $entry.AccessMask -eq 2032127 -and [int]$entry.AceType -eq 0 -and ([int]$entry.AceFlags -band 24) -eq 0) 'independent private ACE rejected'
}
function OpenFixture([string]$path,[string]$leaf,[string[]]$components=@()) {
  return [Activator]::CreateInstance($leaseType,$binding,$null,[object[]]@($path,$components,$leaf),$null)
}
function RemoveCreatedLeaf($lease) {
  $held=$null
  try {
    if($lease.LeafCreated) {
      $held=[CairnDirectoryControl]::HoldForDelete($lease.Path);$identity=Id $lease.Identity
      Check ([CairnDirectoryControl]::Identity($held) -ceq $identity) 'cleanup leaf identity changed'
      $lease.Dispose()
      [CairnDirectoryControl]::RemoveOwned($held,$identity)
    }
  } finally {
    if($null -ne $held){$held.Dispose()}
    $lease.Dispose()
  }
}
function Case([string]$name,[scriptblock]$action) {
  try {
    $details=& $action
    if($details -is [hashtable] -and $details.ContainsKey('unprobed')) {
      @{control=$name;unprobed=$details.unprobed}|ConvertTo-Json -Compress
    } else { @{control=$name;pass=$true;details=$details}|ConvertTo-Json -Compress -Depth 5 }
  }
  catch { @{control=$name;pass=$false;failure=(RootError $_)}|ConvertTo-Json -Compress;throw }
}
try {
  Private $fixture
  Case 'real known-folder walk ignores environment and cwd' {
    Check ($null -ne $leaseType.GetProperty('LeafCreated')) 'kernel leaf creation receipt unavailable'
    foreach($key in @('TEMP','TMP','APPDATA','LOCALAPPDATA')) {
      $environment[$key]=[Environment]::GetEnvironmentVariable($key)
      [Environment]::SetEnvironmentVariable($key,(Join-Path $fixture 'poison'))
    }
    [Environment]::CurrentDirectory=$fixture
    try {
      $actual=$nativeType.GetMethod('KnownFolder',$static).Invoke($null,@())
      Check ($actual -ceq $expected) 'known-folder selection changed'
      $cairn=Join-Path $expected 'Cairn';$parent=Join-Path $cairn 'atomic-sessions'
      $before=if([IO.Directory]::Exists($cairn)){([IO.Directory]::GetAccessControl($cairn)).Sddl}else{$null}
      $lease=$null;$leaf=Join-Path $parent ([guid]::NewGuid().ToString('D'))
      try {
        $lease=[CairnAtomicFiles.DirectoryLease]::Open([IO.Path]::GetFileName($leaf))
        Check ($lease.Path -ceq $leaf) 'real known-folder leaf differs'
        if($null -eq $before){VerifyPrivate $cairn}
        else {Check (([IO.Directory]::GetAccessControl($cairn)).Sddl -ceq $before) 'existing Cairn ACL changed'}
        VerifyPrivate $parent;VerifyPrivate $leaf
        Check ((Id $lease.ParentIdentity) -ceq [CairnDirectoryControl]::Identity($parent)) 'real parent identity differs'
        Check ((Id $lease.Identity) -ceq [CairnDirectoryControl]::Identity($leaf)) 'real leaf identity differs'
        $lease.Check()
        @{knownFolder=$actual;realDriveWalkClaim=$true;parentIdentity=(Id $lease.ParentIdentity);leafIdentity=(Id $lease.Identity)}
      } finally {
        if($null -ne $lease){RemoveCreatedLeaf $lease}
      }
    } finally {
      foreach($key in $environment.Keys){[Environment]::SetEnvironmentVariable($key,$environment[$key])}
      [Environment]::CurrentDirectory=$previousCwd
    }
  }
  Case 'cleanup preserves an observed leaf and empty held shared parents' {
    $base=Join-Path $fixture 'cleanup-owner';Private $base;$guid=[guid]::NewGuid().ToString('D')
    $creator=$null;$observer=$null;$held=$null
    try {
      $creator=OpenFixture $base $guid;$observer=OpenFixture $base $guid
      $parent=$creator.ParentPath;$held=$nativeType.GetMethod('OpenRoot',$static).Invoke($null,@($parent));$identity=[CairnDirectoryControl]::Identity($held)
      Check ($creator.LeafCreated -and -not $observer.LeafCreated) 'kernel creation receipts disagree'
      $leaf=[CairnDirectoryControl]::HoldForDelete($creator.Path)
      try {[void](Reject {[CairnDirectoryControl]::RemoveOwned($leaf,'wrong')} 'safety leaf identity changed')} finally {$leaf.Dispose()}
      RemoveCreatedLeaf $observer;$observer=$null;$creator.Check()
      RemoveCreatedLeaf $creator;$creator=$null
      Check ([CairnDirectoryControl]::Identity($parent) -ceq $identity) 'empty shared parent was removed'
      $next=OpenFixture $base ([guid]::NewGuid().ToString('D'));RemoveCreatedLeaf $next
      @{observedLeafPreserved=$true;emptySharedParentPreserved=$true;nextStageSucceeded=$true}
    } finally {
      try {if($null -ne $observer){RemoveCreatedLeaf $observer}} finally {
        try {if($null -ne $creator){RemoveCreatedLeaf $creator}} finally {if($null -ne $held){$held.Dispose()}}
      }
    }
  }
  Case 'ancestor owner exception accepts only the exact service SID and existing system scope' {
    $trustedInstaller='S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464'
    $policy=$nativeType.GetMethod('AncestorAllowed',$static)
    $descriptor=[Security.AccessControl.RawSecurityDescriptor]::new(('O:'+ $trustedInstaller +'D:(A;;FR;;;WD)'))
    Check ($policy.Invoke($null,@($descriptor,$true,$false))) 'exact TrustedInstaller owner refused'
    Check (-not $policy.Invoke($null,@($descriptor,$false,$false))) 'non-system ancestor accepted TrustedInstaller owner'
    $descriptor.Owner=[Security.Principal.SecurityIdentifier]::new('S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478465')
    Check (-not $policy.Invoke($null,@($descriptor,$true,$false))) 'wrong service SID accepted'
    @{exactOwnerAccepted=$true;wrongOwnerRefused=$true;nonSystemOwnerRefused=$true}
  }
  Case 'ancestor create-directory exception refuses every additional write bit' {
    $path=Join-Path $fixture 'exception-grants';Private $path
    $sections=[Security.AccessControl.AccessControlSections]::Access
    $original=([IO.Directory]::GetAccessControl($path,$sections)).GetSecurityDescriptorSddlForm($sections)
    $arguments=[object[]]::new(1);$arguments[0]=[string]$path
    $handle=$nativeType.GetMethod('OpenRoot',$static).Invoke($null,$arguments)
    try {
      foreach($extra in @(0,2,16,64,256,65536,262144,524288,268435456,1073741824)) {
        $mask=4 -bor $extra
        $acl=AccessAcl ($original+'(A;;0x'+$mask.ToString('X')+';;;WD)')
        [IO.Directory]::SetAccessControl($path,$acl)
        if($extra -eq 0) {
          $nativeType.GetMethod('Validate',$static).Invoke($null,@($handle,$false,$true,$false))
          $nativeType.GetMethod('Validate',$static).Invoke($null,@($handle,$false,$false,$false))
        } else {
          [void](Reject {$nativeType.GetMethod('Validate',$static).Invoke($null,@($handle,$false,$true,$false))} 'ancestor owner or grants rejected')
        }
      }
      @{createDirectoryAloneAccepted=$true;additionalWriteMasksRefused=9;knownFolderScopeAccepted=$true}
    } finally {$handle.Dispose();[IO.Directory]::SetAccessControl($path,(AccessAcl $original))}
  }
  Case 'LocalAppData final opened component accepts create-directory alone' {
    $base=Join-Path $fixture 'local-app-data';Private $base
    Private (Join-Path $base 'AppData');$local=Join-Path $base 'AppData\Local';Private $local
    $original=([IO.Directory]::GetAccessControl($local)).GetSecurityDescriptorSddlForm('Access')
    $acl=AccessAcl $original
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'CreateDirectories','Allow'))
    try {
      [IO.Directory]::SetAccessControl($local,$acl)
      $descriptor=[Security.AccessControl.RawSecurityDescriptor]::new(([IO.Directory]::GetAccessControl($local)).Sddl)
      $world=@($descriptor.DiscretionaryAcl | Where-Object {$_.SecurityIdentifier.Value -eq 'S-1-1-0' -and ($_.AccessMask -band 4) -eq 4 -and ([int]$_.AceFlags -band 8) -eq 0})
      Check ($world.Count -eq 1) 'LocalAppData create-directory fixture grant missing'
      $lease=OpenFixture $base ([guid]::NewGuid().ToString('D')) @('AppData','Local')
      try {$lease.Check();VerifyPrivate $lease.ParentPath;VerifyPrivate $lease.Path;@{lastOpenedComponentAccepted=$true}} finally {$lease.Dispose()}
    } finally {[IO.Directory]::SetAccessControl($local,(AccessAcl $original))}
  }
  Case 'Cairn folder refuses the ancestor create-directory exception without repair' {
    $base=Join-Path $fixture 'own-folder-exception';Private $base
    $path=Join-Path $base 'Cairn';Private $path
    $acl=[IO.Directory]::GetAccessControl($path)
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'CreateDirectories','Allow'))
    [IO.Directory]::SetAccessControl($path,$acl)
    $before=([IO.Directory]::GetAccessControl($path)).Sddl
    $failure=Reject {OpenFixture $base ([guid]::NewGuid().ToString('D'))} 'ancestor owner or grants rejected'
    Check (([IO.Directory]::GetAccessControl($path)).Sddl -ceq $before) 'Cairn ACL was repaired'
    Check (-not [IO.Directory]::Exists((Join-Path $path 'atomic-sessions'))) 'created below rejected Cairn folder'
    @{failure=$failure;unchanged=$true}
  }
  Case 'scratch anchor creates protected parent and leaf with retained FILE_ID_128' {
    $base=Join-Path $fixture 'creation';Private $base
    $lease=OpenFixture $base ([guid]::NewGuid().ToString('D'))
    try {
      $parent=Join-Path $base 'Cairn\atomic-sessions'
      Check ($lease.ParentPath -ceq $parent) 'scratch parent path differs'
      VerifyPrivate ([IO.Path]::GetDirectoryName($lease.ParentPath));VerifyPrivate $lease.ParentPath;VerifyPrivate $lease.Path
      Check ((Id $lease.ParentIdentity) -ceq [CairnDirectoryControl]::Identity($parent)) 'parent FILE_ID_128 differs'
      Check ((Id $lease.Identity) -ceq [CairnDirectoryControl]::Identity($lease.Path)) 'leaf FILE_ID_128 differs'
      $lease.Check()
      @{parent=$parent;parentIdentity=(Id $lease.ParentIdentity);leafIdentity=(Id $lease.Identity)}
    } finally { $lease.Dispose() }
  }
  Case 'wrong owner is refused through native raw descriptor inspection' {
    $foreign=[Environment]::GetFolderPath([Environment+SpecialFolder]::Windows)
    $owner=([IO.Directory]::GetAccessControl($foreign)).GetOwner([Security.Principal.SecurityIdentifier]).Value
    Check ($owner -ne $user.Value) 'wrong-owner fixture is user-owned'
    $handle=$nativeType.GetMethod('OpenRoot',$static).Invoke($null,@($foreign))
    try {
      @{owner=$owner;readOnlyFixture=$foreign;failure=(Reject {$nativeType.GetMethod('Validate',$static).Invoke($null,@($handle,$true,$false,$false))} 'foreign owner');
        ancestorFailure=(Reject {$nativeType.GetMethod('Validate',$static).Invoke($null,@($handle,$false,$false,$false))} 'ancestor owner or grants rejected')}
    }
    finally { $handle.Dispose() }
  }
  Case 'foreign ancestor writes beyond create-directory are refused in scratch' {
    $path=Join-Path $fixture 'ancestor-grants';Private $path
    $sections=[Security.AccessControl.AccessControlSections]::Access
    $original=([IO.Directory]::GetAccessControl($path,$sections)).GetSecurityDescriptorSddlForm($sections)
    $failures=[Collections.Generic.List[object]]::new()
    foreach($right in @('WriteData','Delete','DeleteSubdirectoriesAndFiles','ChangePermissions','TakeOwnership')) {
      $acl=AccessAcl $original
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),$right,'Allow'))
      [IO.Directory]::SetAccessControl($path,$acl)
      $arguments=[object[]]::new(1);$arguments[0]=[string]$path
      $handle=$nativeType.GetMethod('OpenRoot',$static).Invoke($null,$arguments)
      try { $failures.Add(@{right=$right;failure=(Reject {$nativeType.GetMethod('Validate',$static).Invoke($null,@($handle,$false,$false,$false))} 'ancestor owner or grants rejected')}) }
      finally { $handle.Dispose();[IO.Directory]::SetAccessControl($path,(AccessAcl $original)) }
    }
    Check (([IO.Directory]::GetAccessControl($path,$sections)).GetSecurityDescriptorSddlForm($sections) -ceq $original) 'scratch descriptor was not restored'
    @{refusals=$failures.ToArray();descriptorRestored=$true}
  }
  foreach($fault in @('broad','inherited')) {
    Case ('existing '+$fault+' ACL is refused without repair') {
      $base=Join-Path $fixture $fault;Private $base;Private (Join-Path $base 'Cairn')
      $parent=Join-Path $base 'Cairn\atomic-sessions';Private $parent
      $acl=[IO.Directory]::GetAccessControl($parent)
      if($fault -eq 'broad') {
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Read','Allow'))
      } else { $acl.SetAccessRuleProtection($false,$true) }
      [IO.Directory]::SetAccessControl($parent,$acl)
      $before=([IO.Directory]::GetAccessControl($parent)).Sddl
      $failure=Reject {OpenFixture $base ([guid]::NewGuid().ToString('D'))} 'DACL'
      Check (([IO.Directory]::GetAccessControl($parent)).Sddl -ceq $before) 'existing ACL was repaired'
      @{failure=$failure;unchanged=$true}
    }
  }
  Case 'reparse ancestor refuses before creating outside it' {
    $outside=Join-Path $fixture 'outside';Private $outside
    $link=Join-Path $fixture 'junction'
    [void](New-Item -ItemType Junction -Path $link -Target $outside)
    try {
      $failure=Reject {OpenFixture $fixture ([guid]::NewGuid().ToString('D')) @('junction')} 'reparse'
      Check ([IO.Directory]::GetFileSystemEntries($outside).Length -eq 0) 'reparse target changed'
      @{failure=$failure;targetUnchanged=$true}
    } finally { [IO.Directory]::Delete($link,$false) }
  }
  foreach($substitution in @('parent','leaf')) {
    Case ('substituted '+$substitution+' is refused; both identities survive') {
      $base=Join-Path $fixture $substitution;Private $base
      $lease=OpenFixture $base ([guid]::NewGuid().ToString('D'))
      $path=if($substitution -eq 'parent'){$lease.ParentPath}else{$lease.Path}
      $saved=$path+'.held';$heldId=[CairnDirectoryControl]::Identity($path)
      try {
        [IO.File]::WriteAllText((Join-Path $lease.Path 'held-sentinel'),'held')
        if($substitution -eq 'parent') {
          $heldLeaf=Join-Path $base 'held-leaf'
          [IO.Directory]::Move($lease.Path,$heldLeaf)
          [IO.File]::WriteAllText((Join-Path $path 'held-parent-sentinel'),'held')
        }
        [IO.Directory]::Move($path,$saved);Private $path
        if($substitution -eq 'parent') {
          [IO.Directory]::Move($heldLeaf,$lease.Path)
          Check ([CairnDirectoryControl]::Identity($lease.Path) -ceq (Id $lease.Identity)) 'leaf identity changed during parent substitution'
        }
        [IO.File]::WriteAllText((Join-Path $path 'replacement-sentinel'),'replacement')
        $replacementId=[CairnDirectoryControl]::Identity($path)
        Check ($heldId -cne $replacementId) 'replacement did not change FILE_ID_128'
        $failure=Reject {$lease.Check()} 'identity changed'
        Check ([IO.File]::ReadAllText((Join-Path $path 'replacement-sentinel')) -ceq 'replacement') 'replacement was modified'
        $heldSentinel=if($substitution -eq 'parent'){Join-Path $saved 'held-parent-sentinel'}else{Join-Path $saved 'held-sentinel'}
        Check ([IO.File]::ReadAllText($heldSentinel) -ceq 'held') 'held directory was modified'
        Check ([CairnDirectoryControl]::Identity($saved) -ceq $heldId) 'held identity changed'
        @{failure=$failure;heldIdentity=$heldId;replacementIdentity=$replacementId}
      } finally { $lease.Dispose() }
    }
  }
  foreach($inheritOnly in @($true,$false)) {
    $name=if($inheritOnly){'opened ancestor accepts inherit-only foreign Modify'}else{'opened ancestor refuses effective foreign Modify'}
    Case $name {
      $base=Join-Path $fixture ('inherit-only-'+$inheritOnly);Private $base
      $ancestor=Join-Path $base 'ancestor';Private $ancestor;Private (Join-Path $ancestor 'next')
      $sections=[Security.AccessControl.AccessControlSections]::Access
      $original=([IO.Directory]::GetAccessControl($ancestor,$sections)).GetSecurityDescriptorSddlForm($sections)
      $acl=AccessAcl $original
      $propagation=if($inheritOnly){'InheritOnly'}else{'None'}
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Modify','ContainerInherit,ObjectInherit',$propagation,'Allow'))
      try {
        [IO.Directory]::SetAccessControl($ancestor,$acl)
        $reading=[Security.AccessControl.RawSecurityDescriptor]::new(([IO.Directory]::GetAccessControl($ancestor)).Sddl)
        $foreign=@($reading.DiscretionaryAcl | Where-Object {$_.SecurityIdentifier.Value -eq 'S-1-1-0'})
        Check ($foreign.Count -eq 1 -and ($foreign[0].AccessMask -band 197055) -eq 197055 -and (([int]$foreign[0].AceFlags -band 8) -ne 0) -eq $inheritOnly) 'ancestor Modify fixture grant missing'
        if($inheritOnly) {
          $lease=OpenFixture $base ([guid]::NewGuid().ToString('D')) @('ancestor','next')
          try {$lease.Check();VerifyPrivate $lease.ParentPath;VerifyPrivate $lease.Path;@{inheritOnlyAccepted=$true;privateChildrenProtected=$true}} finally {$lease.Dispose()}
        } else {@{failure=(Reject {OpenFixture $base ([guid]::NewGuid().ToString('D')) @('ancestor','next')} 'ancestor owner or grants rejected')}}
      } finally {[IO.Directory]::SetAccessControl($ancestor,(AccessAcl $original))}
    }
  }
  Case 'Cairn folder accepts an inherit-only foreign ACE without repair' {
    $base=Join-Path $fixture 'own-inherit-only';Private $base
    $path=Join-Path $base 'Cairn';Private $path
    $sections=[Security.AccessControl.AccessControlSections]::Access
    $original=([IO.Directory]::GetAccessControl($path,$sections)).GetSecurityDescriptorSddlForm($sections)
    $acl=AccessAcl $original
    $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),'Modify','ContainerInherit,ObjectInherit','InheritOnly','Allow'))
    try {
      [IO.Directory]::SetAccessControl($path,$acl)
      $before=([IO.Directory]::GetAccessControl($path)).Sddl
      $lease=OpenFixture $base ([guid]::NewGuid().ToString('D'))
      try {
        $lease.Check();VerifyPrivate $lease.ParentPath;VerifyPrivate $lease.Path
        Check (([IO.Directory]::GetAccessControl($path)).Sddl -ceq $before) 'inherit-only Cairn ACL was repaired'
        @{accepted=$true;unchanged=$true}
      } finally {$lease.Dispose()}
    } finally {[IO.Directory]::SetAccessControl($path,(AccessAcl $original))}
  }
  Case 'Cairn folder accepts trusted inherited entries without repair' {
    $base=Join-Path $fixture 'installer-folder';Private $base
    $acl=[IO.Directory]::GetAccessControl($base)
    foreach($sid in @('S-1-5-18','S-1-5-32-544')) {
      $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($sid),'FullControl','ContainerInherit,ObjectInherit','None','Allow'))
    }
    [IO.Directory]::SetAccessControl($base,$acl)
    $path=Join-Path $base 'Cairn'
    [void][IO.Directory]::CreateDirectory($path)
    $before=([IO.Directory]::GetAccessControl($path)).Sddl
    $descriptor=[Security.AccessControl.RawSecurityDescriptor]::new($before)
    foreach($sid in @('S-1-5-18','S-1-5-32-544',[Security.Principal.WindowsIdentity]::GetCurrent().User.Value)) {
      Check (@($descriptor.DiscretionaryAcl | Where-Object {$_.SecurityIdentifier.Value -eq $sid -and ([int]$_.AceFlags -band 16) -ne 0}).Count -gt 0) 'trusted inherited fixture grant missing'
    }
    $lease=OpenFixture $base ([guid]::NewGuid().ToString('D'))
    try {
      $lease.Check();VerifyPrivate $lease.ParentPath;VerifyPrivate $lease.Path
      Check (([IO.Directory]::GetAccessControl($path)).Sddl -ceq $before) 'installer Cairn ACL was changed'
      @{accepted=$true;unchanged=$true}
    } finally {$lease.Dispose()}
  }
  foreach($component in @('leaf','parent','ancestor','Cairn')) {
    Case ('held '+$component+' ACL widening is refused after open') {
      $base=Join-Path $fixture ('held-acl-'+$component);Private $base
      $ancestor=Join-Path $base 'ancestor';Private $ancestor
      $cairn=Join-Path $ancestor 'Cairn'
      if($component -eq 'Cairn'){
        [void][IO.Directory]::CreateDirectory($cairn)
        Check (-not ([IO.Directory]::GetAccessControl($cairn)).AreAccessRulesProtected) 'Cairn fixture must inherit permissions'
      }
      $lease=OpenFixture $base ([guid]::NewGuid().ToString('D')) @('ancestor')
      $path=switch($component){'leaf'{$lease.Path};'parent'{$lease.ParentPath};'ancestor'{$ancestor};'Cairn'{$cairn}}
      $sections=[Security.AccessControl.AccessControlSections]::Access
      $original=([IO.Directory]::GetAccessControl($path,$sections)).GetSecurityDescriptorSddlForm($sections)
      $identity=[CairnDirectoryControl]::Identity($path)
      try {
        $acl=AccessAcl $original
        $right=if($component -eq 'Cairn'){'CreateDirectories'}else{'WriteData'}
        $acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new('S-1-1-0'),$right,'Allow'))
        [IO.Directory]::SetAccessControl($path,$acl)
        Check ([CairnDirectoryControl]::Identity($path) -ceq $identity) 'ACL fixture changed identity'
        $reason=if($component -in @('ancestor','Cairn')){'ancestor owner or grants rejected'}else{'DACL'}
        @{failure=(Reject {$lease.Check()} $reason);identityUnchanged=$true}
      } finally {
        try {
          [IO.Directory]::SetAccessControl($path,(AccessAcl $original))
          $lease.Check()
        } finally {
          $lease.Dispose()
        }
      }
    }
  }
  Case 'held owner change is refused after open when the token permits assignment' {
    $base=Join-Path $fixture 'held-owner';Private $base
    $lease=OpenFixture $base ([guid]::NewGuid().ToString('D'))
    $ownerChanged=$false
    try {
      $acl=[Security.AccessControl.DirectorySecurity]::new()
      $acl.SetOwner([Security.Principal.SecurityIdentifier]::new('S-1-5-18'))
      try {[IO.Directory]::SetAccessControl($lease.Path,$acl);$ownerChanged=$true}
      catch {
        $cause=$_.Exception;while($null -ne $cause.InnerException){$cause=$cause.InnerException}
        $invalidOwner=$cause -is [InvalidOperationException] -and $cause.HResult -eq -2146233079 -and
          $cause.Message -ceq 'The security identifier is not allowed to be the owner of this object.'
        if(-not $invalidOwner -and $cause -isnot [Security.AccessControl.PrivilegeNotHeldException] -and $cause.HResult -notin @(-2147023589,-2147023582,-2147024891)){throw}
        return @{unprobed=('Non-elevated owner assignment refused: '+$cause.GetType().FullName+': '+$cause.Message)}
      }
      @{failure=(Reject {$lease.Check()} 'foreign owner')}
    } finally {
      try {
        if($ownerChanged){$restore=[Security.AccessControl.DirectorySecurity]::new();$restore.SetOwner($user);[IO.Directory]::SetAccessControl($lease.Path,$restore)}
        $lease.Check()
      } finally {$lease.Dispose()}
    }
  }
  Case 'held ancestor replaced by a junction is refused for reparse state' {
    $base=Join-Path $fixture 'held-reparse';Private $base
    $ancestor=Join-Path $base 'ancestor';Private $ancestor
    $outside=Join-Path $base 'outside';Private $outside
    $lease=OpenFixture $base ([guid]::NewGuid().ToString('D')) @('ancestor')
    $moves=@();$linked=$false
    try {
      $paths=@($lease.Path,$lease.ParentPath,(Join-Path $ancestor 'Cairn'),$ancestor)
      foreach($path in $paths) {
        $saved=Join-Path $base ('held-'+$moves.Count)
        [IO.Directory]::Move($path,$saved)
        $moves+=@{original=$path;saved=$saved}
      }
      [void](New-Item -ItemType Junction -Path $ancestor -Target $outside);$linked=$true
      $failure=Reject {$lease.Check()} 'reparse'
      Check ([IO.Directory]::GetFileSystemEntries($outside).Length -eq 0) 'junction target changed'
      @{failure=$failure;targetUnchanged=$true}
    } finally {
      try {
        if($linked){[IO.Directory]::Delete($ancestor,$false)}
        for($index=$moves.Count-1;$index -ge 0;$index--){
          $move=$moves[$index]
          [IO.Directory]::Move($move['saved'],$move['original'])
        }
        $lease.Check()
      } finally {$lease.Dispose()}
    }
  }
  Case 'malformed inputs and reset refuse or recover explicitly' {
    foreach($leaf in @('','not-a-guid','AAAAAAAA-AAAA-AAAA-AAAA-AAAAAAAAAAAA')) {
      [void](Reject {OpenFixture $fixture $leaf} 'GUID')
    }
    foreach($path in @('\\server\share','\\?\C:\temp',(Join-Path $fixture '..'))) {
      [void](Reject {OpenFixture $path ([guid]::NewGuid().ToString('D'))} 'directory')
    }
    $lease=OpenFixture $fixture ([guid]::NewGuid().ToString('D'))
    $lease.Check();$lease.Dispose();$lease.Dispose()
    @{disposedFailure=(Reject {$lease.Check()} 'disposed')}
  }
} finally {
  if([IO.Directory]::Exists($fixture)){[IO.Directory]::Delete($fixture,$true)}
  Check (-not [IO.Directory]::Exists($fixture)) 'safety fixture remains'
  @{safetyCleanup=$true;runRemovalClaim=$false}|ConvertTo-Json -Compress
}
`;
await withAtomicPackage(async (fixture) => {
  await verifyAtomicPackage(fixture);
  const safety = await mkdtemp(join(tmpdir(), "cairn-directory-controls-"));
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
    const records = result.stdout.trim().split(/\r?\n/u).map((line) => JSON.parse(line) as { control?: string; pass?: boolean; unprobed?: string });
    assert.deepEqual(records.filter((record) => record.control !== undefined).map((record) => record.control), [
      "real known-folder walk ignores environment and cwd",
      "cleanup preserves an observed leaf and empty held shared parents",
      "ancestor owner exception accepts only the exact service SID and existing system scope",
      "ancestor create-directory exception refuses every additional write bit",
      "LocalAppData final opened component accepts create-directory alone",
      "Cairn folder refuses the ancestor create-directory exception without repair",
      "scratch anchor creates protected parent and leaf with retained FILE_ID_128",
      "wrong owner is refused through native raw descriptor inspection",
      "foreign ancestor writes beyond create-directory are refused in scratch",
      "existing broad ACL is refused without repair",
      "existing inherited ACL is refused without repair",
      "reparse ancestor refuses before creating outside it",
      "substituted parent is refused; both identities survive",
      "substituted leaf is refused; both identities survive",
      "opened ancestor accepts inherit-only foreign Modify",
      "opened ancestor refuses effective foreign Modify",
      "Cairn folder accepts an inherit-only foreign ACE without repair",
      "Cairn folder accepts trusted inherited entries without repair",
      "held leaf ACL widening is refused after open",
      "held parent ACL widening is refused after open",
      "held ancestor ACL widening is refused after open",
      "held Cairn ACL widening is refused after open",
      "held owner change is refused after open when the token permits assignment",
      "held ancestor replaced by a junction is refused for reparse state",
      "malformed inputs and reset refuse or recover explicitly",
    ]);
    for (const record of records.filter((entry) => entry.control !== undefined)) {
      if (record.unprobed !== undefined) {
        assert.equal(record.control, "held owner change is refused after open when the token permits assignment");
        assert.match(record.unprobed, /^Non-elevated owner assignment refused: .+/u);
      } else assert.equal(record.pass, true);
    }
    assert.deepEqual(records.at(-1), { safetyCleanup: true, runRemovalClaim: false });
  } finally {
    await rm(safety, { recursive: true, force: true });
  }
});
