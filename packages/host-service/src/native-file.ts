import { AsyncLocalStorage } from "node:async_hooks";
import { addAbortListener } from "node:events";
import { constants, type BigIntStats } from "node:fs";
import { execFile } from "node:child_process";
import { serviceCommandPolicy, type ToolRun } from "./command-policy.ts";
import { lstat, open, realpath, rename } from "node:fs/promises";
import { userInfo } from "node:os";
import { basename, dirname, isAbsolute, resolve, win32 } from "node:path";
import { promisify } from "node:util";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import type { ConfigFileBaseline } from "@cairn/contract/config-writer";
import {
  currentWindowsScriptSignal, openScriptSession, quote, readScriptResult, runScript, runToolProcess, scriptInvocation, startWindowsScriptTiming,
  withWindowsScriptSignal,
  type ScriptInvocation, type ScriptSession, type ScriptSessionDependencies,
} from "./windows-powershell.ts";

const NATIVE_FILE_OPERATION = "native-file";
const NATIVE_FILE_HELPER_OPERATION = "native-file-helper";
const NATIVE_USER_PATHS_OPERATION = "native-user-paths";
const NATIVE_REPLACE_OPERATION = "native-file-replace";
const execFileAsync = promisify(execFile);
const WINDOWS_REPLACE_BUDGET_MILLISECONDS = 10_000;
const WINDOWS_REPLACE_MAX_ATTEMPTS = 8;
type NativeReplaceTiming = Readonly<{
  now?: () => number;
  after?: (milliseconds: number) => Promise<void>;
  deadline?: number;
  timeoutSignal?: (milliseconds: number) => AbortSignal;
}>;
type NativeReplaceDependencies = NativeReplaceTiming & Readonly<{
  stillOwned?: () => boolean;
  publication?: WindowsReplacePublication;
}>;

type WindowsReplacePublication = Readonly<{
  baseline?: ConfigFileBaseline;
  /** Reads the baseline when the caller has no pinned snapshot. */
  snapshot?: (remaining: number) => Promise<ConfigFileBaseline>;
  guard?: (baseline: ConfigFileBaseline) => string;
  /** Handles the scoped abort signal and settles after any dispatched helper has drained. */
  run?: (script: string, remaining: number) => Promise<ToolRun & { beforeDispatch?: boolean }>;
  /** Checks the published file against the staging identity, bytes and required metadata. */
  verify: (remaining: number) => Promise<void>;
}>;

export class NativeMoveError extends Error {
  readonly outcome: "confirmed-refused" | "unconfirmed";
  readonly operation: string;
  readonly nativeCode: number | undefined;

  constructor(outcome: NativeMoveError["outcome"], operation: string, detail: string, nativeCode?: number, options?: ErrorOptions) {
    super(detail, options);
    this.outcome = outcome;
    this.operation = operation;
    this.nativeCode = nativeCode;
  }
}

export type NativeFileIdentity = Readonly<{ volume: string; fileId: string }>;

export type NativeFileReading =
  | Readonly<{
      kind: "read";
      identity: NativeFileIdentity;
      owner: string;
      user: string;
      reparse: boolean;
      private: boolean;
      realPath: string;
      /** Windows only: the path that was inspected, and that path with its 8.3 short names expanded ("" when it could not be). */
      inspectedPath?: string;
      longPath?: string;
      /** Windows only: Administrators is enabled, not deny-only, in this process's token. Absent means not elevated. */
      elevated?: boolean;
      /** Other accounts can only read and traverse it. Absence is unproven, never safe. */
      othersReadOnly?: boolean;
      /** Effective foreign grants on an opened ancestor allow at most reading, traversal and adding subdirectories. */
      ancestorAccessSafe?: boolean;
      /** Windows only: the access list as read, and whether it is protected from inheritance. */
      accessList?: NativeAccessList;
    }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

export type NativeUserPaths = Readonly<{ home: string; temp: string; user: string }>;

export type NativeUserPathsReading =
  | Readonly<{ kind: "read"; paths: NativeUserPaths }>
  | Readonly<{ kind: "unreadable"; reason: string }>;

type NativeReadDependencies = Readonly<{ platform?: NodeJS.Platform; runTool?: typeof runToolProcess; userInfo?: () => Pick<ReturnType<typeof userInfo>, "homedir"> }>;

const WINDOWS_EXTENDED_PATH_PREFIX = "\\\\?\\";

export function normalizeWindowsFinalPath(path: string): string {
  if (!path.startsWith(WINDOWS_EXTENDED_PATH_PREFIX)) return path;
  const withoutPrefix = path.slice(WINDOWS_EXTENDED_PATH_PREFIX.length);
  if (/^[A-Za-z]:\\/u.test(withoutPrefix)) return withoutPrefix;
  if (withoutPrefix.startsWith("UNC\\")) return `\\\\${withoutPrefix.slice(4)}`;
  return path;
}

type WindowsNativeFileAnswer = Readonly<{
  status: "read";
  volume: string;
  fileId: string;
  owner: string;
  user: string;
  reparse: boolean;
  private: boolean;
  realPath: string;
  inspectedPath?: string;
  longPath?: string;
  elevated?: boolean;
  daclPresent?: boolean;
  labelProven?: boolean;
  ancestorLabelProven?: boolean;
  daclProtected?: boolean;
  entries?: readonly NativeAccessEntry[];
}>;

/** One DACL entry as the Windows inspection decodes it: the ACE type and flag bytes, its SID, and the access mask. */
export type NativeAccessEntry = Readonly<{ type: number; flags: number; sid: string; mask: number }>;

/** A Windows access list: whether one is present (absent grants everyone), whether it ignores parent grants, and its entries. */
export type NativeAccessList = Readonly<{ present: boolean; protected: boolean; entries: readonly NativeAccessEntry[] }>;

const SYSTEM_SID = "S-1-5-18";
export const ADMINISTRATORS_SID = "S-1-5-32-544";
const TRUSTED_INSTALLER_SID = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
/** List, read EA, traverse, read attributes, read control, synchronize, generic execute and generic read. */
const READ_AND_TRAVERSE_MASK = 0x1 | 0x8 | 0x20 | 0x80 | 0x2_0000 | 0x10_0000 | 0x2000_0000 | 0x8000_0000;
/** Audit and critical flags need an inspector that understands them. */
const UNPROVEN_ACE_FLAGS = 0xe0;
const INHERIT_ONLY_ACE_FLAG = 0x08;
const ANCESTOR_ACCESS_MASK = READ_AND_TRAVERSE_MASK | 0x4;


const WINDOWS_NATIVE_FILE_API_MEMBERS = `using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
using System.Security.Principal;
using System.Security.AccessControl;
public static class CairnNativeFileApi {
  // The longest path Windows returns, in UTF-16 units, for both final and long path reads.
  const int PathBufferSize = 32768;
  [StructLayout(LayoutKind.Sequential)] public struct FileTime { public uint Low; public uint High; }
  [StructLayout(LayoutKind.Sequential)] public struct FileInformation {
    public uint Attributes; public FileTime CreationTime; public FileTime LastAccessTime; public FileTime LastWriteTime;
    public uint VolumeSerial; public uint SizeHigh; public uint SizeLow; public uint Links;
    public uint FileIndexHigh; public uint FileIndexLow;
  }
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateFileW")]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  public static extern uint GetFileAttributesW(string path);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool GetBinaryTypeW(string path, out uint kind);
  [DllImport("kernel32.dll", SetLastError = true)] static extern bool GetFileInformationByHandle(SafeFileHandle handle, out FileInformation info);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetLongPathNameW(string shortPath, StringBuilder longPath, uint size);
  [DllImport("advapi32.dll")]
  static extern uint GetSecurityInfo(SafeFileHandle handle, int objectType, int information, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr descriptor);
  [DllImport("advapi32.dll")] static extern uint GetSecurityDescriptorLength(IntPtr descriptor);
  [DllImport("kernel32.dll")] static extern IntPtr LocalFree(IntPtr memory);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "MoveFileExW")]
  static extern bool MoveFileEx(string source, string target, uint flags);
  [DllImport("userenv.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "GetUserProfileDirectoryW")]
  static extern bool GetUserProfileDirectory(IntPtr token, StringBuilder path, ref uint size);
  [DllImport("shell32.dll", CharSet = CharSet.Unicode)]
  static extern int SHGetKnownFolderPath([MarshalAs(UnmanagedType.LPStruct)] Guid folder, uint flags, IntPtr token, out IntPtr path);
  [DllImport("ole32.dll")] static extern void CoTaskMemFree(IntPtr memory);

  public static SafeFileHandle Open(string path, bool directory) {
    uint flags = 0x00200000u | (directory ? 0x02000000u : 0u);
    SafeFileHandle handle = CreateFile(path, 0x00020000u, 7u, IntPtr.Zero, 3u, flags, IntPtr.Zero);
    if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
    return handle;
  }
  public static SafeFileHandle OpenExecutable(string path) {
    SafeFileHandle handle = CreateFile(path, 0xA0000000u, 1u, IntPtr.Zero, 3u, 0u, IntPtr.Zero);
    if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
    uint kind;
    if (GetBinaryTypeW(path, out kind) && (kind == 0u || kind == 6u)) return handle;
    handle.Dispose();
    throw new InvalidOperationException("Expected a native Windows executable: " + path);
  }
  public static FileInformation Information(SafeFileHandle handle) {
    FileInformation info;
    if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
    return info;
  }
  public static string FinalPath(SafeFileHandle handle) {
    StringBuilder path = new StringBuilder(PathBufferSize);
    uint length = GetFinalPathNameByHandleW(handle, path, (uint)path.Capacity, 0u);
    if (length == 0u || length >= path.Capacity) throw new Win32Exception(Marshal.GetLastWin32Error());
    return path.ToString();
  }
  // Expands 8.3 short names only; a junction keeps its own name. Empty when the path cannot be expanded.
  public static string LongPath(string path) {
    StringBuilder longPath = new StringBuilder(PathBufferSize);
    uint length = GetLongPathNameW(path, longPath, (uint)longPath.Capacity);
    return length == 0u || length >= longPath.Capacity ? "" : longPath.ToString();
  }
  public static byte[] Security(SafeFileHandle handle) {
    IntPtr owner, group, dacl, sacl, descriptor;
    uint result = GetSecurityInfo(handle, 1, 0x15, out owner, out group, out dacl, out sacl, out descriptor);
    if (result != 0u) throw new Win32Exception((int)result);
    try {
      byte[] bytes = new byte[GetSecurityDescriptorLength(descriptor)];
      Marshal.Copy(descriptor, bytes, 0, bytes.Length);
      return bytes;
    } finally { LocalFree(descriptor); }
  }
  public static string Home(IntPtr token) {
    uint size = 0u;
    GetUserProfileDirectory(token, null, ref size);
    if (size == 0u) throw new Win32Exception(Marshal.GetLastWin32Error());
    StringBuilder path = new StringBuilder((int)size);
    if (!GetUserProfileDirectory(token, path, ref size)) throw new Win32Exception(Marshal.GetLastWin32Error());
    return path.ToString();
  }
  public static string LocalAppData(IntPtr token) {
    IntPtr path;
    Guid localAppData = new Guid("F1B32785-6FBA-4FCF-9D55-7B8E7F157091");
    int result = SHGetKnownFolderPath(localAppData, 0u, token, out path);
    if (result != 0) throw new Win32Exception(result);
    try { return Marshal.PtrToStringUni(path); } finally { CoTaskMemFree(path); }
  }
  public static void Replace(string source, string target) {
    if (!MoveFileEx(source, target, 0x1u | 0x8u)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }`;

export const WINDOWS_NATIVE_FILE_API = `${WINDOWS_NATIVE_FILE_API_MEMBERS}
}`;

// The service launchers embed the base API bytes in their task definitions.
const WINDOWS_NATIVE_PUBLICATION_API = `${WINDOWS_NATIVE_FILE_API_MEMBERS.replace("class CairnNativeFileApi", "class CairnNativePublicationApi")}
  public static SafeFileHandle OpenData(string path) {
    SafeFileHandle handle = CreateFile(path, 0x120089u, 7u, IntPtr.Zero, 3u, 0x00200000u, IntPtr.Zero);
    if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
    return handle;
  }
  public static void CheckBaseline(string path, string identity, string digest) {
    using (SafeFileHandle handle = OpenData(path)) {
      FileInformation info = Information(handle);
      string currentIdentity = info.VolumeSerial + ":" + info.FileIndexHigh + ":" + info.FileIndexLow;
      if ((info.Attributes & 0x410u) != 0 || currentIdentity != identity)
        throw new System.IO.IOException("Config identity changed");
      using (var stream = new System.IO.FileStream(handle, System.IO.FileAccess.Read))
      using (var hash = System.Security.Cryptography.SHA256.Create()) {
        string currentDigest = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "");
        if (!String.Equals(currentDigest, digest, StringComparison.OrdinalIgnoreCase))
          throw new System.IO.IOException("Config bytes changed");
      }
    }
  }
  public static void Move(string source, string target, bool replace) {
    if (!MoveFileEx(source, target, replace ? 9u : 8u)) throw new Win32Exception(Marshal.GetLastWin32Error());
  }
}`;

// Expects $path and $expectedDirectory; sets $answer, or throws with $step naming where it stopped.
function windowsFileInspection(timed = false): string {
  return `  $step = 'open-and-identify'
  $handle = [CairnNativeFileApi]::Open($path, $expectedDirectory)
  try {
    $before = [CairnNativeFileApi]::Information($handle)
    $realPath = [CairnNativeFileApi]::FinalPath($handle)
    $longPath = [CairnNativeFileApi]::LongPath($path)
    $reparse = (($before.Attributes -band 0x400) -ne 0)
    $actualDirectory = (($before.Attributes -band 0x10) -ne 0)
    if ($actualDirectory -ne $expectedDirectory) { throw 'WRONG_KIND' }
    $identity = @{ volume = ('{0:X8}' -f $before.VolumeSerial); fileId = ('{0:X8}{1:X8}' -f $before.FileIndexHigh, $before.FileIndexLow) }
    $user = [Security.Principal.WindowsIdentity]::GetCurrent()
    # CheckTokenMembership on this process's token: false when Administrators is deny-only (a UAC-filtered token).
    $elevated = [Security.Principal.WindowsPrincipal]::new($user).IsInRole([Security.Principal.SecurityIdentifier]::new('${ADMINISTRATORS_SID}'))
    $owner = ''
    $private = $false
    $entries = @()
    $daclPresent = $false
    $daclProtected = $false
    $labelProven = $false
    $ancestorLabelProven = $false
    if (-not $reparse) {
      $step = 'read-security-descriptor'
      # Read from the identity-checked handle, so a rename in the parent cannot substitute another file's descriptor.
      $raw = [Security.AccessControl.RawSecurityDescriptor]::new([CairnNativeFileApi]::Security($handle), 0)
      $owner = [string]$raw.Owner.Value
      $allowedSids = @([string]$user.User.Value, 'S-1-5-18', 'S-1-5-32-544')
      $entries = @()
      if ($null -ne $raw.DiscretionaryAcl) {
        foreach ($ace in $raw.DiscretionaryAcl) {
          $binary = New-Object byte[] $ace.BinaryLength
          $ace.GetBinaryForm($binary, 0)
          $sid = ''
          if ($ace -is [Security.AccessControl.KnownAce]) { $sid = [string]$ace.SecurityIdentifier.Value }
          $mask = if ($binary.Length -ge 8) { [int64][BitConverter]::ToUInt32($binary, 4) } else { [int64]0 }
          $entries += @{ type = [int]$binary[0]; flags = [int]$binary[1]; sid = $sid; mask = $mask }
        }
      }
      $daclPresent = [bool]($raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclPresent)
      $daclPresent = $daclPresent -and $null -ne $raw.DiscretionaryAcl
      $daclProtected = [bool]($raw.ControlFlags -band [Security.AccessControl.ControlFlags]::DiscretionaryAclProtected)
      $labelProven = $true
      $ancestorLabelProven = $true
      # The owner half of private is ownerIsThisAccount, applied when the answer is parsed.
      $private = $daclPresent
      foreach ($entry in $entries) {
        if ($entry.type -ne 0 -or $entry.sid -notin $allowedSids -or ($entry.flags -band 0xE0) -ne 0) { $private = $false }
      }
      if ($null -ne $raw.SystemAcl) {
        foreach ($ace in $raw.SystemAcl) {
          $binary = New-Object byte[] $ace.BinaryLength
          $ace.GetBinaryForm($binary, 0)
          $sid = ''
          if ($ace -is [Security.AccessControl.KnownAce]) { $sid = [string]$ace.SecurityIdentifier.Value }
          elseif ($binary[0] -eq 0x11) { $sid = [string]([Security.Principal.SecurityIdentifier]::new($binary, 8)).Value }
          if ($binary[0] -ne 0x11 -or $binary[1] -ne 0 -or $sid -notin @('S-1-16-0', 'S-1-16-4096', 'S-1-16-8192', 'S-1-16-8448', 'S-1-16-12288', 'S-1-16-16384', 'S-1-16-20480') -or ([BitConverter]::ToUInt32($binary, 4) -band 0xFFFFFFF8) -ne 0) {
            $private = $false; $labelProven = $false
            if (($binary[1] -band 0x08) -eq 0) { $ancestorLabelProven = $false }
          }
        }
      }
    }
    $step = 'path-identity-recheck'
    $checkHandle = [CairnNativeFileApi]::Open($path, $expectedDirectory)
    try {
      $after = [CairnNativeFileApi]::Information($checkHandle)
      if ($after.VolumeSerial -ne $before.VolumeSerial -or $after.FileIndexHigh -ne $before.FileIndexHigh -or $after.FileIndexLow -ne $before.FileIndexLow) { throw 'PATH_IDENTITY_CHANGED' }
    } finally { $checkHandle.Dispose() }
    $answer = @{ status = 'read'; volume = $identity.volume; fileId = $identity.fileId; owner = $owner; user = [string]$user.User.Value; elevated = [bool]$elevated
      reparse = $reparse; private = $private; realPath = $realPath; inspectedPath = [string]$path; longPath = $longPath; daclPresent = $daclPresent; labelProven = $labelProven; entries = @($entries); ancestorLabelProven = $ancestorLabelProven; daclProtected = $daclProtected
      ${timed ? "nativeTiming = $(if ($null -ne $typeClock -and $null -ne $readClock) { @{ typeInitializationMilliseconds = $typeClock.Elapsed.TotalMilliseconds; readMilliseconds = $readClock.Elapsed.TotalMilliseconds } })" : ""} }
  } finally { $handle.Dispose() }
`;
}

function windowsFileScript(path: string, kind: "file" | "directory", timed = false): string {
  return `try {
  $step = 'native-api'
  ${timed ? "$typeClock = $null; try { $typeClock = [Diagnostics.Stopwatch]::StartNew() } catch { }" : ""}
  Add-CairnType -TypeDefinition @'
${WINDOWS_NATIVE_FILE_API}
'@
  ${timed ? "$readClock = $null; try { $typeClock.Stop(); $readClock = [Diagnostics.Stopwatch]::StartNew() } catch { }" : ""}
  $path = ${quote(path)}
  $expectedDirectory = ${kind === "directory" ? "$true" : "$false"}
${windowsFileInspection(timed)}  Emit $answer
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 }
`;
}

// One answer for many paths; a path that fails records its own step, so the rest still return readings.
function windowsFileBatchScript(requests: readonly NativeFileRequest[]): string {
  const list = requests.map((request) => `@{ path = ${quote(request.path)}; directory = $${request.kind === "directory" ? "true" : "false"} }`).join(", ");
  return `try {
  $step = 'native-api'
  Add-CairnType -TypeDefinition @'
${WINDOWS_NATIVE_FILE_API}
'@
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 }
$readings = @()
foreach ($request in @(${list})) {
  try {
    $path = [string]$request.path
    $expectedDirectory = [bool]$request.directory
${windowsFileInspection()}    $readings += ,$answer
  } catch { $readings += ,@{ status = 'failed'; step = $step; message = [string]$_.Exception.Message } }
}
Emit @{ status = 'read'; readings = @($readings) }
`;
}

// Reads one JSON request per line until stdin closes; the session prelude frames each answer with its request id.
function windowsFileHelperScript(): string {
  // Write startup errors to stderr because no request ID exists yet.
  return `Add-CairnType -TypeDefinition @'
${WINDOWS_NATIVE_FILE_API}
'@
while ($null -ne ($line = [Console]::In.ReadLine())) {
  $requestId = -1
  try {
    $step = 'helper-request'
    $request = ConvertFrom-Json -InputObject $line
    $requestId = [int]$request.id
    $path = [string]$request.path
    $expectedDirectory = [bool]$request.directory
${windowsFileInspection()}    Emit $answer
  } catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message } }
}
`;
}

function windowsUserPathsScript(): string {
  return `try {
  $step = 'native-api'
  Add-CairnType -TypeDefinition @'
${WINDOWS_NATIVE_FILE_API}
'@
  $step = 'native-account-paths'
  $identity = [Security.Principal.WindowsIdentity]::GetCurrent()
  $token = $identity.Token
  $homePath = [CairnNativeFileApi]::Home($token)
  $tempPath = [IO.Path]::Combine([CairnNativeFileApi]::LocalAppData($token), 'Temp')
  $homeHandle = [CairnNativeFileApi]::Open($homePath, $true)
  $tempHandle = [CairnNativeFileApi]::Open($tempPath, $true)
  try {
    $homeInfo = [CairnNativeFileApi]::Information($homeHandle)
    $tempInfo = [CairnNativeFileApi]::Information($tempHandle)
    if (($homeInfo.Attributes -band 0x10) -eq 0 -or ($tempInfo.Attributes -band 0x10) -eq 0) { throw 'NATIVE_USER_PATH_WRONG_KIND' }
    if (($homeInfo.Attributes -band 0x400) -ne 0 -or ($tempInfo.Attributes -band 0x400) -ne 0) { throw 'NATIVE_USER_PATH_REPARSE' }
    Emit @{ status = 'read'; home = [CairnNativeFileApi]::FinalPath($homeHandle); temp = [CairnNativeFileApi]::FinalPath($tempHandle); user = [string]$identity.User.Value }
  } finally { $homeHandle.Dispose(); $tempHandle.Dispose() }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 }
`;
}

function windowsReplaceScript(source: string, target: string, guard = "", baseline?: ConfigFileBaseline): string {
  const sourceLiteral = quote(source);
  const targetLiteral = quote(target);
  const checkStaging = guard === "" ? "" : `  $step = 'check staging'
  ${guard}
`;
  const checkBaseline = baseline == null ? "" : `  $step = 'check baseline'
  [CairnNativePublicationApi]::CheckBaseline(${targetLiteral}, ${quote(baseline.identity)}, ${quote(baseline.digest)})
`;
  const move = baseline === undefined ? `[CairnNativeFileApi]::Replace(${sourceLiteral}, ${targetLiteral})`
    : `[CairnNativePublicationApi]::Move(${sourceLiteral}, ${targetLiteral}, ${baseline === null ? "$false" : "$true"})`;
  return `try {
  $step = 'native-api'
  Add-CairnType -TypeDefinition @'
${baseline === undefined ? WINDOWS_NATIVE_FILE_API : WINDOWS_NATIVE_PUBLICATION_API}
'@
${checkStaging}${checkBaseline}  $step = 'move-file-replace-write-through'
  ${move}
  $step = 'move-complete'
  Emit @{ status = 'moved' }
} catch {
  $nativeErrorCode = $null
  $nativeFailure = $_.Exception
  while ($null -ne $nativeFailure) {
    if ($nativeFailure -is [ComponentModel.Win32Exception]) { $nativeErrorCode = $nativeFailure.NativeErrorCode; break }
    $nativeFailure = $nativeFailure.InnerException
  }
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message; nativeErrorCode = $nativeErrorCode }; exit 1
}
`;
}

export function nativeFileInvocation(path: string, kind: "file" | "directory"): ScriptInvocation {
  return scriptInvocation(NATIVE_FILE_OPERATION, windowsFileScript(path, kind));
}

export function readNativeFileReading(run: ToolRun): NativeFileReading {
  const outcome = readScriptResult(NATIVE_FILE_OPERATION, run);
  if ("failure" in outcome) {
    if (outcome.failure.step === "path-identity-recheck" && outcome.answer?.message === "PATH_IDENTITY_CHANGED") {
      return { kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_IDENTITY_CHANGED" };
    }
    return { kind: "unreadable", reason: `WINDOWS_NATIVE_FILE_FAILED:${outcome.failure.step}` };
  }
  return parseNativeFileAnswer(outcome.answer);
}

export function nativeUserPathsInvocation(): ScriptInvocation {
  return scriptInvocation(NATIVE_USER_PATHS_OPERATION, windowsUserPathsScript());
}

export function nativeUserPathsEnvironment(environment: NodeJS.ProcessEnv, tokenProfile: string): NodeJS.ProcessEnv {
  return { ...Object.fromEntries(Object.entries(environment).filter(([key]) => key.toUpperCase() !== "USERPROFILE")), USERPROFILE: tokenProfile };
}

function readWindowsTokenProfile(readUserInfo: NonNullable<NativeReadDependencies["userInfo"]>): string {
  try {
    const profile = readUserInfo().homedir;
    if (!isNonEmptyText(profile) || !win32.isAbsolute(profile)) throw new Error("invalid token profile");
    return profile;
  } catch {
    throw new Error("WINDOWS_NATIVE_USER_PATHS_FAILED:token-profile");
  }
}

export function readNativeUserPathsOutcome(outcome: ReturnType<typeof readScriptResult>): NativeUserPathsReading {
  if ("failure" in outcome) {
    const message = outcome.failure.message.trim().replace(/\s+/gu, " ").slice(0, 200);
    return { kind: "unreadable", reason: `WINDOWS_NATIVE_USER_PATHS_FAILED:${outcome.failure.step}${message === "" ? "" : `:${message}`}` };
  }
  const answer = outcome.answer as Record<string, unknown>;
  if (answer.status !== "read" || !isNonEmptyText(answer.home) || !win32.isAbsolute(answer.home)
    || !isNonEmptyText(answer.temp) || !win32.isAbsolute(answer.temp) || !isWindowsSid(answer.user)) {
    return { kind: "unreadable", reason: "WINDOWS_NATIVE_USER_PATHS_MALFORMED" };
  }
  return {
    kind: "read",
    paths: {
      home: normalizeWindowsFinalPath(answer.home),
      temp: normalizeWindowsFinalPath(answer.temp),
      user: answer.user,
    },
  };
}

export type NativeFileHelperDependencies = Readonly<{
  platform?: NodeJS.Platform;
  startHelper?: ScriptSessionDependencies["startProcess"];
  ceiling?: ScriptSessionDependencies["ceiling"];
}>;
const nativeFileHelper = new AsyncLocalStorage<ScriptSession>();

/**
 * Runs `work` with one Windows helper answering every `inspectNativeFile` call that injects no runner and names no
 * platform but the real one, so a check costs a request instead of a PowerShell start. Each check still runs when its
 * caller makes it. A helper that dies, hangs or returns malformed output makes that check and every later one
 * unreadable. Elsewhere it just runs `work`.
 */
export async function withNativeFileHelper<T>(work: () => Promise<T>, dependencies: NativeFileHelperDependencies = {}): Promise<T> {
  if ((dependencies.platform ?? process.platform) !== "win32" || nativeFileHelper.getStore() !== undefined) return work();
  const session = openScriptSession(NATIVE_FILE_HELPER_OPERATION, windowsFileHelperScript(), {
    ...(dependencies.startHelper === undefined ? {} : { startProcess: dependencies.startHelper }),
    ...(dependencies.ceiling === undefined ? {} : { ceiling: dependencies.ceiling }),
  });
  try {
    return await nativeFileHelper.run(session, work);
  } finally {
    await session.close();
  }
}

/** Why the enclosing Windows helper stopped answering; undefined outside a helper scope or while it works. */
export function nativeFileHelperFault(): string | undefined {
  return nativeFileHelper.getStore()?.fault();
}

/** The volume serial and file index of an open handle, in the form `inspectNativeFile` reports them. */
export function nativeHandleIdentity(entry: Pick<BigIntStats, "dev" | "ino">): NativeFileIdentity {
  return {
    volume: BigInt.asUintN(32, entry.dev).toString(16).toUpperCase().padStart(8, "0"),
    fileId: BigInt.asUintN(64, entry.ino).toString(16).toUpperCase().padStart(16, "0"),
  };
}

/**
 * An existing ancestor the caller only opens, owned by this user or a trusted system principal.
 * Foreign effective grants may read, traverse or add subdirectories, but cannot change existing entries.
 */
export function isSafeAncestorNativeReading(reading: NativeFileReading, path: string): boolean {
  if (reading.kind !== "read" || reading.reparse) return false;
  const safeAccess = reading.ancestorAccessSafe ?? (reading.othersReadOnly === true);
  return safeAccess && [reading.user, SYSTEM_SID, ADMINISTRATORS_SID, TRUSTED_INSTALLER_SID].includes(reading.owner)
    && readsAtPath(reading, path);
}

/**
 * Owned by this account (`ownerIsThisAccount`), granting only this user, SYSTEM and Administrators, and reached by no reparse
 * point. With `identity`, the inspected file must also be the one the caller holds open.
 */
export function isPrivateNativeReading(reading: NativeFileReading, path: string, identity?: NativeFileIdentity): boolean {
  if (reading.kind !== "read" || identity !== undefined && (reading.identity.volume !== identity.volume || reading.identity.fileId !== identity.fileId)) return false;
  return reading.private && !reading.reparse && ownerIsThisAccount(reading) && readsAtPath(reading, path);
}

/**
 * Whether the inspected object's final path is `path`, so no junction in an ancestor led elsewhere. An 8.3 short
 * spelling counts only for the path that was inspected and only when expanding its short names alone gives the final path.
 */
function readsAtPath(reading: Readonly<{ realPath: string; inspectedPath?: string; longPath?: string }>, path: string): boolean {
  const realPath = reading.realPath.toLowerCase();
  if (realPath === path.toLowerCase()) return true;
  return reading.inspectedPath?.toLowerCase() === path.toLowerCase() && reading.longPath !== undefined && reading.longPath !== ""
    && normalizeWindowsFinalPath(reading.longPath).toLowerCase() === realPath;
}

/**
 * Whether a file's owner counts as this account. An elevated Windows process has Administrators enabled, and Windows
 * makes that group the owner of files and folders it creates, so an Administrators owner counts only when elevated.
 */
export function ownerIsThisAccount(reading: Readonly<{ owner: string; user: string; elevated?: boolean }>): boolean {
  return reading.owner === reading.user || (reading.elevated === true && reading.owner === ADMINISTRATORS_SID);
}

export type NativeFileMeasurements = {
  requests: number;
  helperStarts: number;
  typeInitializationMilliseconds: number;
  readMilliseconds: number;
  queueWaitMilliseconds: number;
  incomplete: number;
};
const nativeFileMeasurements = new AsyncLocalStorage<NativeFileMeasurements>();

export async function measureNativeFileReads<Result>(work: () => Promise<Result>, report: (measurements: Readonly<NativeFileMeasurements>) => void): Promise<Result> {
  const measurements: NativeFileMeasurements = { requests: 0, helperStarts: 0, typeInitializationMilliseconds: 0, readMilliseconds: 0, queueWaitMilliseconds: 0, incomplete: 0 };
  try { return await nativeFileMeasurements.run(measurements, work); }
  finally { try { report(measurements); } catch { /* Timing does not change a protected read. */ } }
}

export async function inspectNativeFile(path: string, kind: "file" | "directory", dependencies: NativeReadDependencies = {}): Promise<NativeFileReading> {
  const measurements = nativeFileMeasurements.getStore();
  // Naming the real platform overrides nothing; an injected runner or another platform does.
  const overridden = dependencies.runTool !== undefined || (dependencies.platform !== undefined && dependencies.platform !== process.platform);
  const helper = overridden ? undefined : nativeFileHelper.getStore();
  if (helper !== undefined) {
    if (measurements !== undefined) { measurements.requests += 1; measurements.incomplete += 1; }
    const finishTiming = startWindowsScriptTiming(NATIVE_FILE_OPERATION);
    try { return parseNativeFileOutcome(await helper.request({ path, directory: kind === "directory" }, currentWindowsScriptSignal())); }
    finally { finishTiming(); }
  }
  if ((dependencies.platform ?? process.platform) === "win32") {
    if (measurements !== undefined) measurements.requests += 1;
    const result = await runScript(dependencies.runTool ?? runToolProcess, NATIVE_FILE_OPERATION, windowsFileScript(path, kind, measurements !== undefined), (transport) => {
      if (measurements === undefined) return;
      measurements.helperStarts += transport.starts;
      measurements.queueWaitMilliseconds += transport.queueWaitMilliseconds;
    });
    if (measurements !== undefined) {
      const timing = "answer" in result ? result.answer?.nativeTiming : undefined;
      if (timing !== null && typeof timing === "object" && "typeInitializationMilliseconds" in timing && "readMilliseconds" in timing
        && typeof timing.typeInitializationMilliseconds === "number" && Number.isFinite(timing.typeInitializationMilliseconds) && timing.typeInitializationMilliseconds >= 0
        && typeof timing.readMilliseconds === "number" && Number.isFinite(timing.readMilliseconds) && timing.readMilliseconds >= 0) {
        measurements.typeInitializationMilliseconds += timing.typeInitializationMilliseconds;
        measurements.readMilliseconds += timing.readMilliseconds;
      } else measurements.incomplete += 1;
    }
    return parseNativeFileOutcome(result);
  }
  return inspectPosixFile(path, kind);
}

export type NativeFileRequest = Readonly<{ path: string; kind: "file" | "directory" }>;

/**
 * Inspects every path with one Windows script, so a batch costs one request in a shared session. A path that fails
 * reads as unreadable, and a malformed answer or a count mismatch makes every reading unreadable.
 */
export async function inspectNativeFiles(requests: readonly NativeFileRequest[], dependencies: NativeReadDependencies = {}): Promise<readonly NativeFileReading[]> {
  if (requests.length === 0) return [];
  if ((dependencies.platform ?? process.platform) !== "win32") return Promise.all(requests.map((request) => inspectPosixFile(request.path, request.kind)));
  const measurements = nativeFileMeasurements.getStore();
  if (measurements !== undefined) measurements.requests += 1;
  const result = await runScript(dependencies.runTool ?? runToolProcess, NATIVE_FILE_OPERATION, windowsFileBatchScript(requests), (transport) => {
    if (measurements === undefined) return;
    measurements.helperStarts += transport.starts;
    measurements.queueWaitMilliseconds += transport.queueWaitMilliseconds;
  });
  const readings = "answer" in result && !("failure" in result) ? result.answer.readings : undefined;
  if (!Array.isArray(readings) || readings.length !== requests.length) {
    const reason = "failure" in result ? `WINDOWS_NATIVE_FILE_FAILED:${result.failure.step}` : "WINDOWS_NATIVE_FILE_MALFORMED";
    return requests.map(() => ({ kind: "unreadable", reason }));
  }
  return readings.map((answer: unknown): NativeFileReading => {
    if (typeof answer !== "object" || answer === null) return { kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_MALFORMED" };
    const fields = answer as Record<string, unknown>;
    if (fields.status !== "failed") return parseNativeFileAnswer(fields);
    if (fields.step === "path-identity-recheck" && fields.message === "PATH_IDENTITY_CHANGED") return { kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_IDENTITY_CHANGED" };
    return { kind: "unreadable", reason: `WINDOWS_NATIVE_FILE_FAILED:${typeof fields.step === "string" ? fields.step : "unknown"}` };
  });
}

export async function readNativeUserPaths(dependencies: NativeReadDependencies = {}): Promise<NativeUserPaths> {
  const platform = dependencies.platform ?? process.platform;
  if (platform === "win32") {
    const runTool = dependencies.runTool ?? runToolProcess;
    // libuv restores missing USERPROFILE from the parent, so set the token profile explicitly.
    const environment = nativeUserPathsEnvironment(process.env, readWindowsTokenProfile(dependencies.userInfo ?? userInfo));
    const result = await runScript((executable, argumentList) => runTool(executable, argumentList, environment), NATIVE_USER_PATHS_OPERATION, windowsUserPathsScript());
    const reading = readNativeUserPathsOutcome(result);
    if (reading.kind !== "read") throw new Error(reading.reason);
    return reading.paths;
  }
  try {
    const account = userInfo();
    const temp = platform === "darwin"
      ? await readDarwinNativeTemp()
      : platform === "linux" ? await realpath("/tmp") : undefined;
    if (temp === undefined) throw new Error("POSIX_NATIVE_TEMP_UNSUPPORTED");
    return { home: await realpath(account.homedir), temp, user: String(account.uid) };
  } catch {
    throw new Error("POSIX_NATIVE_USER_PATHS_FAILED");
  }
}

async function readDarwinNativeTemp(): Promise<string> {
  const result = await (serviceCommandPolicy()?.capture("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }) ?? execFileAsync("/usr/bin/getconf", ["DARWIN_USER_TEMP_DIR"], {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" },
  }));
  const nativeTemp = result.stdout.trim();
  if (!isAbsolute(nativeTemp)) throw new Error("POSIX_NATIVE_TEMP_MALFORMED");
  return realpath(nativeTemp);
}

export function durableReplaceInvocation(source: string, target: string): ScriptInvocation {
  return scriptInvocation(NATIVE_REPLACE_OPERATION, windowsReplaceScript(source, target));
}

export async function durableReplaceFile(source: string, target: string, dependencies: NativeReplaceDependencies = {}): Promise<void> {
  const sourcePath = resolve(source);
  const targetPath = resolve(target);
  if (sourcePath === targetPath || !isAbsolute(source) || !isAbsolute(target)) {
    throw new NativeMoveError("confirmed-refused", "check paths", "NATIVE_REPLACE_PATH_INVALID");
  }
  if (dependencies.publication !== undefined) {
    if (process.platform !== "win32") throw new NativeMoveError("confirmed-refused", "prepare move", "Windows publication unavailable at " + targetPath);
    return publishWindowsFile(sourcePath, targetPath, dependencies.publication, dependencies);
  }

  const sourceReading = await inspectNativeFile(sourcePath, "file");
  if (sourceReading.kind !== "read" || sourceReading.reparse) {
    throw new NativeMoveError("confirmed-refused", "check staging", "NATIVE_REPLACE_SOURCE_UNREADABLE");
  }
  const targetParent = await inspectNativeFile(dirname(targetPath), "directory");
  if (targetParent.kind !== "read" || targetParent.reparse || targetParent.identity.volume !== sourceReading.identity.volume) {
    throw new NativeMoveError("confirmed-refused", "check destination parent", "NATIVE_REPLACE_VOLUME_OR_PARENT_UNREADABLE");
  }

  currentWindowsScriptSignal()?.throwIfAborted();
  let windowsReplacement: Record<string, unknown> | undefined;
  if (process.platform === "win32") {
    windowsReplacement = await replaceWindowsFile(sourcePath, targetPath, sourceReading, targetParent, dependencies);
  } else {
    await replacePosixFile(sourcePath, targetPath);
  }

  const targetReading = await inspectNativeFile(targetPath, "file");
  if (targetReading.kind !== "read" || targetReading.reparse || !sameIdentity(sourceReading.identity, targetReading.identity)) {
    throw new NativeMoveError("unconfirmed", "readback", "NATIVE_REPLACE_TARGET_READBACK_FAILED", undefined, process.platform === "win32"
      ? { cause: { ...windowsReplacement, stage: "readback", reading: targetReading } } : undefined);
  }
}

async function replacePosixFile(source: string, target: string): Promise<void> {
  let moved = false;
  try {
    const noFollow = constants.O_NOFOLLOW;
    if (noFollow === undefined) throw new Error("POSIX_NOFOLLOW_UNAVAILABLE");
    const sourceHandle = await open(source, constants.O_RDONLY | noFollow);
    try {
      await sourceHandle.sync();
    } finally {
      await sourceHandle.close();
    }
    currentWindowsScriptSignal()?.throwIfAborted();
    await rename(source, target);
    moved = true;
    await syncDirectory(dirname(target));
    const sourceParent = dirname(source);
    if (sourceParent !== dirname(target)) await syncDirectory(sourceParent);
  } catch (cause) {
    throw new NativeMoveError(moved ? "unconfirmed" : "confirmed-refused", moved ? "sync" : "move", "NATIVE_REPLACE_POSIX_FAILED",
      undefined, { cause });
  }
}

function windowsReplaceRetry(timing: NativeReplaceTiming) {
  const now = timing.now ?? (() => performance.now());
  const after = timing.after ?? delay;
  const deadline = Math.min(timing.deadline ?? Infinity, now() + WINDOWS_REPLACE_BUDGET_MILLISECONDS);
  const remaining = () => {
    const time = Math.floor(deadline - now());
    return time > 0 ? time : 0;
  };
  return { remaining, timeoutSignal: timing.timeoutSignal ?? ((milliseconds: number) => AbortSignal.timeout(milliseconds)), wait: async (attempt: number) => {
    const time = remaining();
    if (attempt >= WINDOWS_REPLACE_MAX_ATTEMPTS || time === 0) return false;
    await after(Math.min(100 * 2 ** (attempt - 1), 2_000, time));
    return remaining() > 0;
  } };
}

function publicationSignal(retry: ReturnType<typeof windowsReplaceRetry>, remaining: number): AbortSignal {
  const timeout = retry.timeoutSignal(remaining);
  const signal = currentWindowsScriptSignal();
  return signal === undefined ? timeout : AbortSignal.any([timeout, signal]);
}

async function withPublicationTime<Result>(cancellation: AbortSignal, work: () => Promise<Result>): Promise<Result> {
  cancellation.throwIfAborted();
  const expired = Promise.withResolvers<never>();
  const listener = addAbortListener(cancellation, () => expired.reject(cancellation.reason));
  try {
    return await Promise.race([expired.promise, withWindowsScriptSignal(cancellation, work)]);
  } finally { listener[Symbol.dispose](); }
}

function requirePublicationTime(retry: ReturnType<typeof windowsReplaceRetry>): number {
  const remaining = retry.remaining();
  if (remaining === 0 || currentWindowsScriptSignal()?.aborted) throw new Error("Publication deadline or cancellation reached");
  return remaining;
}

function classifyPublicationFailure(target: string, error: unknown, moved: boolean): NativeMoveError {
  const native = error instanceof NativeMoveError ? error : undefined;
  const outcome = moved ? "unconfirmed" : native?.outcome ?? "confirmed-refused";
  const operation = moved ? "readback" : native?.operation ?? "prepare move";
  return new NativeMoveError(outcome, operation,
    `${operation} at ${target}: ${error instanceof Error ? error.message : String(error)}`, native?.nativeCode, { cause: error });
}

async function publishWindowsFile(source: string, target: string, publication: WindowsReplacePublication,
  dependencies: NativeReplaceDependencies): Promise<void> {
  const retry = windowsReplaceRetry(dependencies);
  const snapshot = publication.snapshot;
  let baseline = publication.baseline;
  let moved = false;
  for (let attempt = 1; ; attempt += 1) {
    try {
      const remaining = requirePublicationTime(retry);
      if (dependencies.stillOwned?.() !== true) throw new Error("Staging ownership unavailable");
      if (!moved) {
        if (baseline === undefined && snapshot !== undefined) {
          baseline = await withPublicationTime(publicationSignal(retry, remaining), () => snapshot(remaining));
          if (!dependencies.stillOwned()) throw new Error("Staging ownership unavailable");
        }
        await attemptWindowsPublication(source, target, baseline ?? null, publication, retry);
        moved = true;
      }
      const readbackTime = requirePublicationTime(retry);
      await withPublicationTime(publicationSignal(retry, readbackTime), () => publication.verify(readbackTime));
      requirePublicationTime(retry);
      return;
    } catch (error) {
      const failure = classifyPublicationFailure(target, error, moved);
      const held = failure.nativeCode === 5 || failure.nativeCode === 32;
      if (!held || (!moved && failure.outcome === "unconfirmed") || !await retry.wait(attempt)) throw failure;
    }
  }
}

async function attemptWindowsPublication(source: string, target: string, baseline: ConfigFileBaseline, publication: WindowsReplacePublication,
  retry: ReturnType<typeof windowsReplaceRetry>): Promise<void> {
  const script = windowsReplaceScript(source, target, publication.guard?.(baseline), baseline);
  const invocation = scriptInvocation(NATIVE_REPLACE_OPERATION, script);
  if ("failure" in invocation) throw new Error(invocation.failure.message);
  const remaining = requirePublicationTime(retry);
  const cancellation = publicationSignal(retry, remaining);
  if (cancellation.aborted) throw new NativeMoveError("confirmed-refused", "prepare move", "Publication cancelled before dispatch");
  const run = publication.run;
  const capture = () => runScript(undefined, NATIVE_REPLACE_OPERATION, script, undefined, [], undefined, true);
  let result: Awaited<ReturnType<typeof runScript>>;
  let beforeDispatch = false;
  try {
    if (run === undefined) {
      result = serviceCommandPolicy() === undefined
        ? await withWindowsScriptSignal(cancellation, capture)
        : await withPublicationTime(cancellation, capture);
    } else {
      const reply = await withWindowsScriptSignal(cancellation, () => run(invocation.script, remaining));
      beforeDispatch = reply.beforeDispatch === true;
      result = { ...readScriptResult(NATIVE_REPLACE_OPERATION, reply), exitCode: reply.exitCode };
    }
  } catch (cause) {
    throw new NativeMoveError("unconfirmed", "move", "Native reply lost", undefined, { cause });
  }
  if (beforeDispatch) throw new NativeMoveError("confirmed-refused", "prepare move", "Publication cancelled before dispatch");
  if (cancellation.aborted) throw new NativeMoveError("unconfirmed", "move", "Publication cancelled after dispatch");
  if (!("failure" in result) && result.answer.status === "moved") return;
  throw nativeWindowsMoveFailure(result, result);
}

async function replaceWindowsFile(source: string, target: string, sourceReading: Extract<NativeFileReading, { kind: "read" }>,
  parentReading: Extract<NativeFileReading, { kind: "read" }>, dependencies: NativeReplaceDependencies): Promise<Record<string, unknown>> {
  const retry = windowsReplaceRetry(dependencies);
  const targetExisted = await lstat(target).then(() => true, (error: NodeJS.ErrnoException) => error.code === "ENOENT" ? false : null);
  const { remaining } = retry;
  let firstNativeError: number | null = null;
  let lastResult: Awaited<ReturnType<typeof runScript>> | undefined;
  let evidence: Record<string, unknown> = { stage: "budget", source: basename(source), target: basename(target),
    targetExisted, exitCode: null, firstNativeError: null, finalNativeError: null, attemptCount: 0 };
  const requireOwnership = () => {
    if (dependencies.stillOwned?.() === false) {
      throw new NativeMoveError("confirmed-refused", "check staging", "NATIVE_REPLACE_WINDOWS_FAILED", undefined,
        { cause: { ...evidence, stage: "ownership-lost" } });
    }
  };
  const canRetry = async () => {
    if (remaining() === 0) return false;
    requireOwnership();
    const sourceCheck = await inspectNativeFile(source, "file");
    const parentCheck = await inspectNativeFile(dirname(target), "directory");
    if (!unchangedNativeReading(sourceReading, sourceCheck) || !unchangedNativeReading(parentReading, parentCheck)) {
      throw new NativeMoveError("confirmed-refused", "check staging", "NATIVE_REPLACE_WINDOWS_FAILED", undefined,
        { cause: { ...evidence, stage: "retry-identity", sourceCheck, parentCheck } });
    }
    if (remaining() === 0) return false;
    requireOwnership();
    return true;
  };
  for (let attemptCount = 1; attemptCount <= WINDOWS_REPLACE_MAX_ATTEMPTS; attemptCount += 1) {
    if (attemptCount > 1 && !await canRetry()) break;
    // The record queue needs the move process to exit before another writer starts.
    const result = await runScript(undefined, NATIVE_REPLACE_OPERATION, windowsReplaceScript(source, target), undefined, [], undefined, true);
    lastResult = result;
    const exitCode = result.exitCode ?? null;
    const code = result.answer?.nativeErrorCode;
    const finalNativeError = typeof code === "number" && Number.isInteger(code) && code > 0 ? code : null;
    firstNativeError ??= finalNativeError;
    evidence = { stage: "MoveFileEx", source: basename(source), target: basename(target), targetExisted, exitCode,
      ...result, firstNativeError, finalNativeError, attemptCount };
    if (!("failure" in result) && result.answer.status === "moved") return evidence;
    // Shared DELETE access does not prevent ordinary replacement from refusing an open target.
    if (dependencies.stillOwned === undefined || !retryableWindowsReplace(result, exitCode) || !await retry.wait(attemptCount)) break;
  }
  throw nativeWindowsMoveFailure(lastResult, evidence, "NATIVE_REPLACE_WINDOWS_FAILED");
}

function nativeWindowsMoveFailure(result: Awaited<ReturnType<typeof runScript>> | undefined, cause: unknown, message?: string): NativeMoveError {
  const code = result?.answer?.nativeErrorCode;
  const nativeCode = typeof code === "number" && Number.isInteger(code) && code > 0 ? code : undefined;
  if (result !== undefined && "failure" in result && result.exitCode === 1 && result.answer?.status === "failed") {
    const { step } = result.failure;
    if (step === result.answer.step && (step === "native-api" || step === "check baseline" || step === "check staging"
      || step === "move-file-replace-write-through" && nativeCode !== undefined)) {
      return new NativeMoveError("confirmed-refused", step, message ?? result.failure.message, nativeCode, { cause });
    }
  }
  return new NativeMoveError(result === undefined ? "confirmed-refused" : "unconfirmed", "move",
    message ?? "Native move reply missing or invalid", nativeCode, { cause });
}

function retryableWindowsReplace(result: Awaited<ReturnType<typeof runScript>>, exitCode: number | null): boolean {
  return "failure" in result && result.failure.step === "move-file-replace-write-through"
    && result.answer?.status === "failed" && result.answer.step === result.failure.step && exitCode === 1
    && (result.answer.nativeErrorCode === 5 || result.answer.nativeErrorCode === 32);
}

function unchangedNativeReading(before: Extract<NativeFileReading, { kind: "read" }>, after: NativeFileReading): boolean {
  return after.kind === "read" && !after.reparse && sameIdentity(before.identity, after.identity)
    && before.realPath === after.realPath && before.owner === after.owner && before.user === after.user && before.private === after.private;
}

export async function inspectPosixFile(path: string, kind: "file" | "directory"): Promise<NativeFileReading> {
  const target = resolve(path);
  let handle: Awaited<ReturnType<typeof open>> | undefined;
  try {
    const before = await lstat(target, { bigint: true });
    if (before.isSymbolicLink()) return { kind: "unreadable", reason: "POSIX_REPARSE_POINT" };
    if (!hasRequestedKind(before, kind)) return { kind: "unreadable", reason: "POSIX_WRONG_KIND" };
    const noFollow = constants.O_NOFOLLOW;
    if (noFollow === undefined) return { kind: "unreadable", reason: "POSIX_NOFOLLOW_UNAVAILABLE" };
    const directoryFlag = kind === "directory" ? constants.O_DIRECTORY ?? 0 : 0;
    handle = await open(target, constants.O_RDONLY | noFollow | directoryFlag);
    const opened = await handle.stat({ bigint: true });
    if (!samePosixObject(before, opened) || !hasRequestedKind(opened, kind)) {
      return { kind: "unreadable", reason: "POSIX_IDENTITY_CHANGED" };
    }
    const realPath = await realpath(target);
    const after = await lstat(target, { bigint: true });
    if (!samePosixObject(opened, after) || after.isSymbolicLink() || await realpath(target) !== realPath) {
      return { kind: "unreadable", reason: "POSIX_IDENTITY_CHANGED" };
    }
    const account = userInfo();
    const user = String(account.uid);
    return {
      kind: "read",
      identity: { volume: opened.dev.toString(), fileId: opened.ino.toString() },
      owner: opened.uid.toString(),
      user,
      reparse: false,
      private: opened.uid === BigInt(account.uid) && (opened.mode & 0o022n) === 0n,
      realPath,
      othersReadOnly: (opened.mode & 0o022n) === 0n,
    };
  } catch {
    return { kind: "unreadable", reason: "POSIX_NATIVE_FILE_UNREADABLE" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function syncDirectory(path: string): Promise<void> {
  const directoryFlag = constants.O_DIRECTORY ?? 0;
  const handle = await open(path, constants.O_RDONLY | directoryFlag);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function parseNativeFileOutcome(result: ReturnType<typeof readScriptResult>): NativeFileReading {
  if ("failure" in result) return { kind: "unreadable", reason: `WINDOWS_NATIVE_FILE_FAILED:${result.failure.step}` };
  return parseNativeFileAnswer(result.answer);
}

function parseNativeFileAnswer(answer: Record<string, unknown>): NativeFileReading {
  if (!isNativeFileAnswer(answer)) return { kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_MALFORMED" };
  if (answer.reparse) return { kind: "unreadable", reason: "WINDOWS_REPARSE_POINT" };
  return {
    kind: "read",
    identity: { volume: answer.volume, fileId: answer.fileId },
    owner: answer.owner,
    user: answer.user,
    reparse: answer.reparse,
    private: answer.private && !answer.reparse && ownerIsThisAccount(answer)
      && (answer.entries === undefined || answer.daclPresent === true && isPrivateAccessEntries(answer.entries, answer.user)),
    realPath: normalizeWindowsFinalPath(answer.realPath),
    ...(answer.inspectedPath === undefined ? {} : { inspectedPath: answer.inspectedPath }),
    ...(answer.longPath === undefined ? {} : { longPath: answer.longPath }),
    ...(answer.elevated === undefined ? {} : { elevated: answer.elevated }),
    ...(answer.entries === undefined ? {} : {
      othersReadOnly: answer.daclPresent === true && answer.labelProven === true && othersCanOnlyRead(answer.entries, answer.user),
      ancestorAccessSafe: answer.daclPresent === true && answer.ancestorLabelProven === true && safeAncestorEntries(answer.entries, answer.user),
    }),
    ...(answer.entries === undefined || answer.daclPresent === undefined || answer.daclProtected === undefined ? {} : {
      accessList: { present: answer.daclPresent, protected: answer.daclProtected, entries: answer.entries },
    }),
  };
}

/**
 * The access-list half of the Windows `private` reading, as the inspection script computes it: every entry is a
 * plain allow for this user, SYSTEM or Administrators, with no audit or critical flag. Inherited entries count.
 */
export function isPrivateAccessEntries(entries: readonly NativeAccessEntry[], user: string): boolean {
  return entries.every((entry) => isPrivateAccessEntry(entry, user));
}

/** A plain allow that grants more than reading and traversal. */
export function grantsChange(entry: NativeAccessEntry): boolean {
  return entry.type === 0 && (entry.mask & ~READ_AND_TRAVERSE_MASK) !== 0;
}

export function isPrivateAccessEntry(entry: NativeAccessEntry, user: string): boolean {
  return entry.type === 0 && [user, SYSTEM_SID, ADMINISTRATORS_SID].includes(entry.sid) && (entry.flags & UNPROVEN_ACE_FLAGS) === 0;
}

/**
 * Every entry for this user, SYSTEM or Administrators passes. Any other SID needs a plain allow (type 0) with read and
 * traverse bits only, or a plain deny (type 1), which only removes access. Callback, object and other types fail.
 */
function othersCanOnlyRead(entries: readonly NativeAccessEntry[], user: string): boolean {
  return entries.every((entry) => [user, SYSTEM_SID, ADMINISTRATORS_SID].includes(entry.sid)
    || ((entry.flags & UNPROVEN_ACE_FLAGS) === 0 && (entry.type === 1 || (entry.type === 0 && (entry.mask & ~READ_AND_TRAVERSE_MASK) === 0))));
}

function safeAncestorEntries(entries: readonly NativeAccessEntry[], user: string): boolean {
  return entries.every((entry) => {
    if ((entry.flags & INHERIT_ONLY_ACE_FLAG) !== 0) return true;
    if ((entry.flags & UNPROVEN_ACE_FLAGS) !== 0 || entry.sid === "") return false;
    if (entry.type === 1) return true;
    if (entry.type !== 0) return false;
    return [user, SYSTEM_SID, ADMINISTRATORS_SID].includes(entry.sid) || (entry.mask & ~ANCESTOR_ACCESS_MASK) === 0;
  });
}

function isAccessEntry(value: unknown): value is NativeAccessEntry {
  if (typeof value !== "object" || value === null) return false;
  const { type, flags, sid, mask } = value as Record<string, unknown>;
  return [type, flags].every((byte) => Number.isInteger(byte) && (byte as number) >= 0 && (byte as number) <= 0xff)
    && typeof sid === "string" && (sid === "" || isWindowsSid(sid)) && Number.isInteger(mask) && (mask as number) >= 0 && (mask as number) <= 0xffff_ffff;
}

function isNativeFileAnswer(answer: Record<string, unknown>): answer is WindowsNativeFileAnswer {
  return answer.status === "read" && typeof answer.volume === "string" && /^[0-9A-F]{8}$/iu.test(answer.volume)
    && typeof answer.fileId === "string" && /^[0-9A-F]{16}$/iu.test(answer.fileId)
    && isWindowsSid(answer.owner) && isWindowsSid(answer.user) && typeof answer.reparse === "boolean"
    && typeof answer.private === "boolean" && isNonEmptyText(answer.realPath) && win32.isAbsolute(answer.realPath)
    && ["inspectedPath", "longPath"].every((key) => answer[key] === undefined || typeof answer[key] === "string")
    && ["elevated", "daclPresent", "daclProtected", "labelProven", "ancestorLabelProven"].every((key) => answer[key] === undefined || typeof answer[key] === "boolean")
    && (answer.entries === undefined || (Array.isArray(answer.entries) && answer.entries.every(isAccessEntry)));
}

function isWindowsSid(value: unknown): value is string {
  return typeof value === "string" && /^S-1-(?:[0-9]+-)+[0-9]+$/iu.test(value);
}

function isNonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function sameIdentity(first: NativeFileIdentity, second: NativeFileIdentity): boolean {
  return first.volume === second.volume && first.fileId === second.fileId;
}

function hasRequestedKind(stats: { isFile(): boolean; isDirectory(): boolean }, kind: "file" | "directory"): boolean {
  return kind === "file" ? stats.isFile() : stats.isDirectory();
}

function samePosixObject(
  first: Readonly<{ dev: bigint; ino: bigint; uid: bigint; mode: bigint }>,
  second: Readonly<{ dev: bigint; ino: bigint; uid: bigint; mode: bigint }>,
): boolean {
  return first.dev === second.dev && first.ino === second.ino && first.uid === second.uid && first.mode === second.mode;
}
