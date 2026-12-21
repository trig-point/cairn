/**
 * Reads a file's owner and access control list on Windows without opening its contents (CAI-2142).
 * The backup job's key check judges the answer; this module only reads and parses it. The descriptor
 * comes from GetFileSecurityW, because .NET's FileSecurity drops inherit-only and zero-mask entries.
 * Every DACL entry and every mandatory label entry is reported as its raw type code, flags, SID and mask.
 */
import type { ToolRun, ToolRunner } from "./launchd.ts";
import { ADMINISTRATORS_SID } from "./native-file.ts";
import { quote, readScriptResult, runScript, scriptInvocation, type ScriptInvocation, type ScriptOutcome } from "./windows-powershell.ts";

export async function readWindowsFileDescriptor(path: string, runTool?: ToolRunner, standalone = false): Promise<KeyDescriptorReading> {
  return parseDescriptor(await runScript(runTool, OPERATION, scriptBody(path), undefined, [], undefined, standalone));
}

const OPERATION = "key-acl";

/** ACCESS_ALLOWED_ACE_TYPE, the plain unconditional allow. */
export const ACCESS_ALLOWED_ACE_TYPE = 0;

export type AccessEntry = Readonly<{
  /** The entry's first byte, its ACE type code. */
  type: number;
  /** The entry's second byte, its ACE flags. */
  flags: number;
  /** The entry's SID, or "" for a type this reader cannot extract a SID from. */
  sid: string;
  /** Bytes 4 to 7 of the entry, unsigned: the access mask in every standard ACE type. */
  mask: number;
}>;

export type KeyDescriptor = Readonly<{
  daclPresent: boolean;
  daclNull: boolean;
  owner: string;
  /** The SID of the user running the check, and of every group in its token. */
  user: string;
  groups: readonly string[];
  /** Administrators is enabled, not deny-only, in this process's token. Absent means not elevated. */
  elevated?: boolean;
  entries: readonly AccessEntry[];
  /** The mandatory label entries from the SACL, empty when the key has no label; the reader sends "none" in that case. */
  label: readonly AccessEntry[];
  /**
   * Whether this user could open the key for read without backup semantics, so an enabled backup
   * privilege does not count; nothing is read. `openFailure` is the error when it could not.
   */
  readable: boolean;
  openFailure: string;
}>;

export type KeyDescriptorReading =
  | Readonly<{ kind: "read"; descriptor: KeyDescriptor }>
  | Readonly<{ kind: "not-regular"; what: "reparse point" | "directory" }>
  | Readonly<{ kind: "unreadable"; message: string }>;

// OWNER, DACL and LABEL_SECURITY_INFORMATION (0x15), each needing only READ_CONTROL; the first call only sizes the buffer.
export const WINDOWS_SECURITY_DESCRIPTOR_TYPE = `using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class CairnKeyDescriptor {
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetFileSecurityW(string name, int information, byte[] descriptor, int length, out int needed);
  public static byte[] Read(string path) {
    int needed;
    GetFileSecurityW(path, 0x15, null, 0, out needed);
    if (needed == 0) throw new Win32Exception(Marshal.GetLastWin32Error());
    byte[] descriptor = new byte[needed];
    if (!GetFileSecurityW(path, 0x15, descriptor, needed, out needed)) throw new Win32Exception(Marshal.GetLastWin32Error());
    return descriptor;
  }
}`;

function scriptBody(keyPath: string): string {
  return `function Read-Entry($ace) {
  $binary = New-Object byte[] $ace.BinaryLength
  $ace.GetBinaryForm($binary, 0)
  $sid = ''
  if ($ace -is [Security.AccessControl.KnownAce]) { $sid = [string]$ace.SecurityIdentifier.Value }
  elseif ($binary[0] -eq 0x11) { $sid = [string]([Security.Principal.SecurityIdentifier]::new($binary, 8)).Value }
  @{ type = [int]$binary[0]; flags = [int]$binary[1]; sid = $sid; mask = [long][BitConverter]::ToUInt32($binary, 4) }
}
try {
  $path = ${quote(keyPath)}
  $step = 'attributes'
  $attributes = [IO.File]::GetAttributes($path)
  $reparse = [bool]($attributes -band [IO.FileAttributes]::ReparsePoint)
  $directory = [bool]($attributes -band [IO.FileAttributes]::Directory)
  if ($reparse -or $directory) { Emit @{ status = 'read'; reparse = $reparse; directory = $directory }; exit 0 }
  $step = 'read-descriptor'
  Add-CairnType -TypeDefinition @'
${WINDOWS_SECURITY_DESCRIPTOR_TYPE}
'@
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new([CairnKeyDescriptor]::Read($path), 0)
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $entries = New-Object System.Collections.ArrayList
  if ($null -ne $raw.DiscretionaryAcl) {
    foreach ($ace in $raw.DiscretionaryAcl) { $null = $entries.Add((Read-Entry $ace)) }
  }
  # .NET parses a mandatory label (type 0x11) as a CustomAce, so Read-Entry takes its SID from the bytes.
  $label = 'none'
  if ($null -ne $raw.SystemAcl -and $raw.SystemAcl.Count -gt 0) { $label = @(foreach ($ace in $raw.SystemAcl) { Read-Entry $ace }) }
  $step = 'open-for-read'
  $readable = $true; $openFailure = ''
  try { [IO.File]::Open($path, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite).Dispose() } catch { $readable = $false; $openFailure = $_.Exception.Message }
  Emit @{ status = 'read'; reparse = $false; directory = $false; readable = $readable; openFailure = $openFailure
    daclPresent = [bool]($raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclPresent)
    daclNull = ($null -eq $raw.DiscretionaryAcl); owner = [string]$raw.Owner.Value; user = [string]$identity.User.Value
    elevated = [Security.Principal.WindowsPrincipal]::new($identity).IsInRole([Security.Principal.SecurityIdentifier]::new('${ADMINISTRATORS_SID}'))
    groups = @($identity.Groups | ForEach-Object { [string]$_.Value }); entries = @($entries); label = $label }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

export function keyDescriptorInvocation(keyPath: string): ScriptInvocation {
  return scriptInvocation(OPERATION, scriptBody(keyPath));
}

const isText = (value: unknown): value is string => typeof value === "string";
const isByte = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 0xff;
const isMask = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) < 2 ** 32;

function parseEntry(value: unknown): AccessEntry | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { type, flags, sid, mask } = value as Record<string, unknown>;
  if (!isByte(type) || !isByte(flags) || !isText(sid) || !isMask(mask)) return undefined;
  return { type, flags, sid, mask };
}

/** "none" means no label; otherwise, a non-empty list of well-formed entries. */
function parseLabel(value: unknown): readonly AccessEntry[] | undefined {
  if (value === "none") return [];
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const parsed = value.map(parseEntry);
  return parsed.every((entry) => entry !== undefined) ? parsed.filter((entry) => entry !== undefined) : undefined;
}

/** Reads the finished script; a missing or malformed answer is `unreadable`, never an empty list. */
export function readKeyDescriptor(run: ToolRun): KeyDescriptorReading {
  return parseDescriptor(readScriptResult(OPERATION, run));
}

function parseDescriptor(outcome: ScriptOutcome): KeyDescriptorReading {
  if ("failure" in outcome) return { kind: "unreadable", message: `${outcome.failure.step}: ${outcome.failure.message}` };
  const answer = outcome.answer;
  if (answer.status !== "read") return { kind: "unreadable", message: `the ${OPERATION} answer did not parse: ${JSON.stringify(answer)}` };
  if (answer.reparse === true) return { kind: "not-regular", what: "reparse point" };
  if (answer.directory === true) return { kind: "not-regular", what: "directory" };
  const { daclPresent, daclNull, owner, user, groups, elevated, entries, label, readable, openFailure } = answer;
  const parsedEntries = Array.isArray(entries) ? entries.map(parseEntry) : undefined;
  const parsedLabel = parseLabel(label);
  if (
    answer.reparse !== false ||
    answer.directory !== false ||
    typeof daclPresent !== "boolean" ||
    typeof daclNull !== "boolean" ||
    !isText(owner) ||
    !isText(user) ||
    user === "" ||
    !Array.isArray(groups) ||
    !groups.every(isText) ||
    (elevated !== undefined && typeof elevated !== "boolean") ||
    typeof readable !== "boolean" ||
    !isText(openFailure) ||
    parsedEntries === undefined ||
    parsedEntries.some((entry) => entry === undefined) ||
    parsedLabel === undefined
  ) {
    return { kind: "unreadable", message: `the ${OPERATION} answer did not parse: ${JSON.stringify(answer)}` };
  }
  return {
    kind: "read",
    descriptor: { daclPresent, daclNull, owner, user, groups, ...(elevated === undefined ? {} : { elevated }), entries: parsedEntries.filter((entry) => entry !== undefined), label: parsedLabel, readable, openFailure },
  };
}
