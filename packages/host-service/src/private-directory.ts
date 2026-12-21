import { createHash } from "node:crypto";
import {
  grantsChange, inspectNativeFile, isPrivateAccessEntries, isPrivateAccessEntry, isPrivateNativeReading, ownerIsThisAccount,
  type NativeAccessEntry, type NativeFileIdentity, type NativeFileReading,
} from "./native-file.ts";
import { quote, runScript, runToolProcess } from "./windows-powershell.ts";
import type { ToolRunner } from "./launchd.ts";

const PROTECT_OPERATION = "native-protect-directory";
const SYSTEM_SID = "S-1-5-18";
const ADMINISTRATORS_SID = "S-1-5-32-544";
const INHERITED_ACE_FLAG = 0x10;
const INHERIT_ONLY_ACE_FLAG = 0x08;
/** Object inherit and container inherit: children of the directory get the same three entries. */
const INHERIT_TO_CHILDREN = 0x03;
const FULL_CONTROL = 0x1f_01ff;
/** Delete child, write DAC, write owner and generic all: what lets an account remove or take over a folder's children. */
const CHILD_CONTROL_MASK = 0x40 | 0x4_0000 | 0x8_0000 | 0x1000_0000;
const ALLOW_ENTRY_TYPES = [0, 5, 9, 11];

/** What protecting a directory's access list would do, decided from one inspection. */
export type PrivateDirectoryPlan =
  | Readonly<{ kind: "unchanged" }>
  | Readonly<{ kind: "protect" }>
  | Readonly<{ kind: "refuse"; reason: string; refusal: PrivateDirectoryRefusalKind }>;

/** `unreadable`: the inspection could not determine the list. `unsafe`: it did, and Cairn will not overwrite it. */
export type PrivateDirectoryRefusalKind = "unreadable" | "unsafe";

export type ProtectPrivateDirectoryDependencies = Readonly<{
  platform?: NodeJS.Platform;
  userOnly?: boolean;
  inspect?: (path: string) => Promise<NativeFileReading>;
  runTool?: ToolRunner;
}>;

/** The refusal names what Cairn will not overwrite: an entry it did not write, another owner, or an unreadable list. */
export class PrivateDirectoryRefusal extends Error {
  public readonly kind: PrivateDirectoryRefusalKind;
  public constructor(path: string, reason: string, kind: PrivateDirectoryRefusalKind) {
    super(`${path}: ${reason}`);
    this.name = "PrivateDirectoryRefusal";
    this.kind = kind;
  }
}

/** The entries the protect step writes, in order: this user, SYSTEM and Administrators, full control, inherited by children. */
export function protectedAccessEntries(user: string): readonly NativeAccessEntry[] {
  return [user, SYSTEM_SID, ADMINISTRATORS_SID].map((sid) => ({ type: 0, flags: INHERIT_TO_CHILDREN, sid, mask: FULL_CONTROL }));
}

export function describeAccessEntry(entry: NativeAccessEntry): string {
  const kind = entry.type === 0 ? "allow" : entry.type === 1 ? "deny" : `type ${String(entry.type)}`;
  const flags = entry.flags === 0 ? "" : ` flags 0x${entry.flags.toString(16)}`;
  return `${kind} ${entry.sid === "" ? "(no account)" : entry.sid} access 0x${entry.mask.toString(16)}${flags}`;
}

/**
 * Inherited entries are replaced, because they come from a parent folder. An explicit entry that is not one this step
 * writes is refused rather than removed: someone set it on purpose. Already protected and private is left alone.
 */
export function planPrivateDirectory(reading: NativeFileReading, userOnly = false): PrivateDirectoryPlan {
  if (reading.kind !== "read") return refuse(`cannot read its access list (${reading.reason})`, "unreadable");
  if (reading.reparse) return refuse("it is a reparse point");
  // A user-only folder grants Administrators nothing, so it must be owned by the user even when elevated.
  if (userOnly ? reading.owner !== reading.user : !ownerIsThisAccount(reading)) return refuse(`it is owned by ${reading.owner}, not this account`);
  const list = reading.accessList;
  if (list === undefined) return refuse("the inspection did not report its access list", "unreadable");
  if (!list.present) return refuse("it has no access list, which grants every account");
  const expectedEntry = (entry: NativeAccessEntry) => userOnly
    ? entry.type === 0 && entry.sid === reading.user && entry.mask === FULL_CONTROL && (entry.flags & ~INHERIT_TO_CHILDREN) === 0
    : isPrivateAccessEntry(entry, reading.user);
  const unknown = list.entries.find((entry) => ((userOnly && list.protected) || (entry.flags & INHERITED_ACE_FLAG) === 0) && !expectedEntry(entry));
  if (unknown !== undefined) return refuse(`it has an explicit entry Cairn did not write: ${describeAccessEntry(unknown)}`);
  const matches = userOnly ? list.entries.length === 1 && list.entries[0]?.flags === INHERIT_TO_CHILDREN
    : isPrivateAccessEntries(list.entries, reading.user);
  if (!list.protected || !matches) return { kind: "protect" };
  // The access list already matches what was written, so the failure comes from the security label, which this step does not write.
  return reading.private ? { kind: "unchanged" } : refuse("its security label is not one Cairn can prove private");
}

function refuse(reason: string, refusal: PrivateDirectoryRefusalKind = "unsafe"): PrivateDirectoryPlan {
  return { kind: "refuse", reason, refusal };
}

/**
 * A parent folder reaches this directory with an entry that lets another account change it, and nothing else is wrong
 * with its list: an explicit foreign entry is someone's deliberate grant rather than an inherited one.
 */
export function inheritsForeignWriteAccess(reading: NativeFileReading): boolean {
  if (reading.kind !== "read" || reading.accessList === undefined || reading.accessList.protected) return false;
  const foreign = reading.accessList.entries.filter((entry) => !isPrivateAccessEntry(entry, reading.user));
  return foreign.every((entry) => (entry.flags & INHERITED_ACE_FLAG) !== 0)
    && foreign.some((entry) => (entry.flags & INHERIT_ONLY_ACE_FLAG) === 0 && grantsChange(entry));
}

/**
 * Why another account could remove or replace what this folder holds, or undefined when it cannot. Used on the folder
 * that holds a directory Cairn protects but cannot itself protect, such as the corpus's parent folder.
 */
export function childControlRefusal(reading: NativeFileReading): string | undefined {
  if (reading.kind !== "read") return `cannot read its access list (${reading.reason})`;
  if (reading.reparse) return "it is a reparse point";
  if (!ownerIsThisAccount(reading)) return `it is owned by ${reading.owner}, not this account`;
  if (reading.accessList === undefined) return "the inspection did not report its access list";
  if (!reading.accessList.present) return "it has no access list, which grants every account";
  const trusted = [reading.user, SYSTEM_SID, ADMINISTRATORS_SID];
  const entry = reading.accessList.entries.find((candidate) => ALLOW_ENTRY_TYPES.includes(candidate.type)
    && (candidate.flags & INHERIT_ONLY_ACE_FLAG) === 0 && !trusted.includes(candidate.sid) && (candidate.mask & CHILD_CONTROL_MASK) !== 0);
  return entry === undefined ? undefined : `it lets another account remove or take over what it holds: ${describeAccessEntry(entry)}`;
}

// The compare-and-set key: the script refuses when the list it is about to replace is not the one the plan read.
// Hashed so a long list cannot push the script past the Windows command-line limit.
function accessListKey(isProtected: boolean, entries: readonly NativeAccessEntry[]): string {
  const text = `${isProtected ? "P" : "U"}|${entries.map((entry) => `${String(entry.type)}:${String(entry.flags)}:${entry.sid}:${String(entry.mask)}`).join(";")}`;
  return createHash("sha256").update(text, "utf8").digest("hex").toUpperCase();
}

/**
 * On Windows, protects the directory with `protectedAccessEntries` or just its owner's entry for user-only access.
 * An already protected directory with the required access is kept. The result is verified by inspecting again.
 * Children are not read back: the write replaces their inherited entries, and a child that keeps an entry of its own
 * still fails the private check that sync and the reporter run on each record they read.
 */
export async function protectPrivateDirectory(path: string, dependencies: ProtectPrivateDirectoryDependencies = {}): Promise<"unchanged" | "protected"> {
  if ((dependencies.platform ?? process.platform) !== "win32") return "unchanged";
  const inspect = dependencies.inspect ?? ((target: string) => inspectNativeFile(target, "directory"));
  const userOnly = dependencies.userOnly === true;
  const before = await inspect(path);
  if (userOnly && before.kind === "read" && before.realPath.toLowerCase() !== path.toLowerCase()) {
    throw new PrivateDirectoryRefusal(path, `it resolves to ${before.realPath}`, "unsafe");
  }
  const plan = planPrivateDirectory(before, userOnly);
  if (plan.kind === "refuse") throw new PrivateDirectoryRefusal(path, plan.reason, plan.refusal);
  if (plan.kind === "unchanged") return "unchanged";
  if (before.kind !== "read" || before.accessList === undefined) throw new PrivateDirectoryRefusal(path, "the plan to protect it came without an access list", "unreadable");
  const sids = userOnly ? [before.user] : protectedAccessEntries(before.user).map((entry) => entry.sid);
  const outcome = await runScript(dependencies.runTool ?? runToolProcess, PROTECT_OPERATION,
    protectScript(path, before.identity, before.owner, accessListKey(before.accessList.protected, before.accessList.entries), sids));
  process.stderr.write(`CAI-6340 diagnostic: ${"failure" in outcome ? outcome.failure.message : String(outcome.answer.diagnostic)}\n`);
  if ("failure" in outcome) throw new PrivateDirectoryRefusal(path, `protecting its access list failed at ${outcome.failure.step}: ${outcome.failure.message}`, "unsafe");
  const after = await inspect(path);
  if (planPrivateDirectory(after, userOnly).kind !== "unchanged" || !isPrivateNativeReading(after, before.realPath, before.identity)) {
    throw new PrivateDirectoryRefusal(path, "its access list did not read back protected and private", "unsafe");
  }
  return "protected";
}

// Kept apart from the inspection's native type, which is near the Windows command-line limit.
const PROTECT_API = `using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class CairnProtectDirectoryApi {
  [StructLayout(LayoutKind.Sequential)] public struct FileTime { public uint Low; public uint High; }
  [StructLayout(LayoutKind.Sequential)] public struct FileInformation {
    public uint Attributes; public FileTime CreationTime; public FileTime LastAccessTime; public FileTime LastWriteTime;
    public uint VolumeSerial; public uint SizeHigh; public uint SizeLow; public uint Links;
    public uint FileIndexHigh; public uint FileIndexLow;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateFileW")]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation info);
  [DllImport("advapi32.dll")]
  static extern uint GetSecurityInfo(SafeFileHandle handle, int objectType, int information, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll")] static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("advapi32.dll")]
  static extern uint SetSecurityInfo(SafeFileHandle handle, int objectType, uint information, IntPtr owner, IntPtr group, byte[] dacl, IntPtr sacl);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
  public static SafeFileHandle Open(string path) {
    SafeFileHandle handle = CreateFile(path, 0x00060000u, 7u, IntPtr.Zero, 3u, 0x02200000u, IntPtr.Zero);
    if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
    return handle;
  }
  public static FileInformation Information(SafeFileHandle handle) {
    FileInformation info;
    if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
    return info;
  }
  public static byte[] Security(SafeFileHandle handle) {
    IntPtr owner, group, dacl, sacl, descriptor;
    // Owner, DACL and label, as the inspection reads them: elevated, a 0x5 read reports the same entries as inherited.
    uint result = GetSecurityInfo(handle, 1, 0x15, out owner, out group, out dacl, out sacl, out descriptor);
    if (result != 0u) throw new Win32Exception((int)result);
    try {
      byte[] bytes = new byte[GetSecurityDescriptorLength(descriptor)];
      Marshal.Copy(descriptor, bytes, 0, bytes.Length);
      return bytes;
    } finally { LocalFree(descriptor); }
  }
  public static byte[] SecurityWithoutLabel(SafeFileHandle handle) {
    IntPtr owner, group, dacl, sacl, descriptor;
    uint result = GetSecurityInfo(handle, 1, 0x5, out owner, out group, out dacl, out sacl, out descriptor);
    if (result != 0u) throw new Win32Exception((int)result);
    try { byte[] bytes = new byte[GetSecurityDescriptorLength(descriptor)]; Marshal.Copy(descriptor, bytes, 0, bytes.Length); return bytes; } finally { LocalFree(descriptor); }
  }
  public static void Protect(SafeFileHandle handle, byte[] dacl) {
    uint result = SetSecurityInfo(handle, 1, 0x80000004u, IntPtr.Zero, IntPtr.Zero, dacl, IntPtr.Zero);
    if (result != 0u) throw new Win32Exception((int)result);
  }
}`;

// SetSecurityInfo on a directory handle also recomputes the inherited entries of everything below it.
function protectScript(path: string, identity: NativeFileIdentity, owner: string, expected: string, sids: readonly string[]): string {
  return `try {
  $step = 'native-api'
  Add-CairnType -TypeDefinition @'
${PROTECT_API}
'@
  $step = 'open-for-access-change'
  $handle = [CairnProtectDirectoryApi]::Open(${quote(path)})
  try {
    $info = [CairnProtectDirectoryApi]::Information($handle)
    if (($info.Attributes -band 0x10) -eq 0 -or ($info.Attributes -band 0x400) -ne 0) { throw 'NOT_A_PLAIN_DIRECTORY' }
    if (('{0:X8}' -f $info.VolumeSerial) -ne ${quote(identity.volume)} -or ('{0:X8}{1:X8}' -f $info.FileIndexHigh, $info.FileIndexLow) -ne ${quote(identity.fileId)}) { throw 'PATH_IDENTITY_CHANGED' }
    $step = 'compare-access-list'
    $raw = [Security.AccessControl.RawSecurityDescriptor]::new([CairnProtectDirectoryApi]::Security($handle), 0)
    if ([string]$raw.Owner.Value -ne ${quote(owner)}) { throw 'OWNER_CHANGED' }
    $rows = @()
    if ($null -ne $raw.DiscretionaryAcl) {
      foreach ($ace in $raw.DiscretionaryAcl) {
        $binary = New-Object byte[] $ace.BinaryLength
        $ace.GetBinaryForm($binary, 0)
        $sid = ''
        if ($ace -is [Security.AccessControl.KnownAce]) { $sid = [string]$ace.SecurityIdentifier.Value }
        $mask = if ($binary.Length -ge 8) { [int64][BitConverter]::ToUInt32($binary, 4) } else { [int64]0 }
        $rows += ('{0}:{1}:{2}:{3}' -f [int]$binary[0], [int]$binary[1], $sid, $mask)
      }
    }
    $rows5 = @(); $raw5 = [Security.AccessControl.RawSecurityDescriptor]::new([CairnProtectDirectoryApi]::SecurityWithoutLabel($handle), 0)
    foreach ($ace in $raw5.DiscretionaryAcl) { $binary = New-Object byte[] $ace.BinaryLength; $ace.GetBinaryForm($binary, 0); $rows5 += ('{0}:{1}' -f [int]$binary[0], [int]$binary[1]) }
    $diagnostic = 'with-label=' + (($rows | ForEach-Object { ($_ -split ':')[0..1] -join ':' }) -join ';') + ' without-label=' + ($rows5 -join ';') + ' sacl=' + [string]($null -ne $raw.SystemAcl)
    $protected = if ($raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected) { 'P' } else { 'U' }
    $key = [BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash([Text.Encoding]::UTF8.GetBytes($protected + '|' + ($rows -join ';')))).Replace('-', '')
    if ($key -ne ${quote(expected)}) { throw ('ACCESS_LIST_CHANGED ' + $diagnostic) }
    $step = 'write-protected-access-list'
    $acl = [Security.AccessControl.RawAcl]::new(2, ${String(sids.length)})
    foreach ($sid in @(${sids.map(quote).join(", ")})) {
      $entry = [Security.AccessControl.CommonAce]::new([Security.AccessControl.AceFlags]${String(INHERIT_TO_CHILDREN)}, [Security.AccessControl.AceQualifier]::AccessAllowed, ${String(FULL_CONTROL)}, [Security.Principal.SecurityIdentifier]::new($sid), $false, $null)
      $acl.InsertAce($acl.Count, $entry)
    }
    $bytes = New-Object byte[] $acl.BinaryLength
    $acl.GetBinaryForm($bytes, 0)
    [CairnProtectDirectoryApi]::Protect($handle, $bytes)
    Emit @{ status = 'protected'; diagnostic = $diagnostic }
  } finally { $handle.Dispose() }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 }
`;
}

