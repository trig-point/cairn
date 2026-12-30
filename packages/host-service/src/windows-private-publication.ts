import { currentWindowsScriptSignal, quote, WINDOWS_ADD_TYPE_PRELUDE, readableError, runInSharedPowerShell, hasSharedPowerShell, withPowerShellScript, windowsScriptExecutable, withSharedPowerShell, withWindowsScriptSignal } from "./windows-powershell.ts";
import { execFile } from "node:child_process";
import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, randomUUID } from "node:crypto";
import { basename, dirname, join, resolve } from "node:path";
import { lstat, mkdir, readdir, writeFile } from "node:fs/promises";
import { setTimeout as sweepDelay } from "node:timers/promises";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { WINDOWS_SECURITY_DESCRIPTOR_TYPE } from "./windows-key-acl.ts";
import { tryTakeRunLock, type LockAttempt } from "./run-lock.ts";
import { ConfigPublicationError, retryWindowsFileReplace, type ConfigFileBaseline, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { serviceCommandPolicy, withServiceCommandIdentity } from "./command-policy.ts";
import { deliverChildInput } from "./child-input.ts";
import { ADMINISTRATORS_SID, durableReplaceFile, NativeMoveError, WINDOWS_NATIVE_FILE_API } from "./native-file.ts";

// Only a pre-write check passes $administratorsOwner: the write then makes this user the owner, and the readback stays strict.
const VERIFY_DESCRIPTOR = String.raw`function Test-PrivateOwner($owner, $user, $administratorsOwner) {
  return $owner -eq $user -or ($administratorsOwner -and $owner -eq '${ADMINISTRATORS_SID}')
}
function Assert-PrivateDescriptor($path, $strict, $directory, $handle = $null, $describe = $false, $administratorsOwner = $false) {
  $descriptor = if ($null -eq $handle) { [CairnKeyDescriptor]::Read($path) } else { [CairnNativeFileApi]::Security($handle) }
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new([byte[]]$descriptor, 0)
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
  if (-not (Test-PrivateOwner $raw.Owner.Value $user $administratorsOwner) -or $null -eq $raw.DiscretionaryAcl -or ([int]$raw.ControlFlags -band 4) -eq 0) { throw "private ACL owner or DACL refused: $path" }
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace.AceType -ne 0 -or ([int]$ace.AceFlags -band (-bnot 19)) -ne 0 -or $ace.SecurityIdentifier.Value -notin @($user, 'S-1-5-18', 'S-1-5-32-544')) { throw "private ACL has an untrusted raw entry: $path" }
  }
  if ($null -ne $raw.SystemAcl) {
    if ($raw.SystemAcl.Count -gt 1) { throw "private ACL has unproven mandatory labels: $path" }
    foreach ($ace in $raw.SystemAcl) {
      $binary = New-Object byte[] $ace.BinaryLength
      $ace.GetBinaryForm($binary, 0)
      $label = [Security.Principal.SecurityIdentifier]::new($binary, 8).Value
      if ($binary[0] -ne 17 -or ($binary[1] -band (-bnot 19)) -ne 0 -or $label -notmatch '^S-1-16-(\d+)$' -or [int]$Matches[1] -gt 8192) { throw "private ACL has an unproven mandatory label: $path" }
    }
  }
  $flags = if ($directory) { 3 } else { 0 }
  $exact = ([int]$raw.ControlFlags -band 4096) -ne 0 -and $raw.DiscretionaryAcl.Count -eq 1 -and $raw.DiscretionaryAcl[0].SecurityIdentifier.Value -eq $user -and [int]$raw.DiscretionaryAcl[0].AceFlags -eq $flags -and $raw.DiscretionaryAcl[0].AccessMask -eq 2032127
  if ($strict -and !$exact) { throw "private ACL did not read back exactly: $path" }
  if ($describe) { return $exact }
}`;

/** Reads whether this process's token has Administrators enabled (CheckTokenMembership), for the pre-write owner checks. */
const READ_ELEVATION = `$elevated = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.SecurityIdentifier]::new('${ADMINISTRATORS_SID}'))`;

const RESULT_MARKER = "cairn-private-publication:";
/** The folder under Cairn's state where each narrowing call records the existing folders it changed. */
const NARROWED_FOLDERS = "narrowed-folders";
type PrivatePaths = Readonly<{
  cairnState: string;
  logDirectory: string;
  configPath: string;
  publisherConfigPath?: string;
  credentialPath: string;
  keyPath: string;
  tunnelConfigPath?: string;
  recordPath: string;
  lockPath: string;
}>;

type WindowsPrivatePublicationRun = Readonly<{ exitCode: number; stdout: string; stderr: string; beforeDispatch?: boolean }>;
export type WindowsPrivatePublicationProcess = (argumentsList: readonly string[], input?: string, signal?: AbortSignal) => Promise<WindowsPrivatePublicationRun>;
export type WindowsPrivateWriteOperations = ConfigWriteOperations & Readonly<{ createPrivateDirectory: (path: string) => Promise<void> }>;

const publicationCheck = new AsyncLocalStorage<(target: string) => void>();

export function withWindowsPublicationCheck<Result>(check: (target: string) => void, operation: () => Result): Result {
  return publicationCheck.run(check, operation);
}

const cancelledBeforeDispatch = { exitCode: 1, stdout: "", stderr: "Publication cancelled before dispatch", beforeDispatch: true } as const;

const defaultRunner: WindowsPrivatePublicationProcess = (argumentsList, input, signal) => {
  if (signal?.aborted) return Promise.resolve(cancelledBeforeDispatch);
  const program = windowsScriptExecutable("powershell.exe");
  const policy = serviceCommandPolicy();
  if (policy !== undefined) return policy.capture(program, argumentsList, undefined, input);
  return new Promise((resolve) => {
    const closed = Promise.withResolvers<void>();
    const child = execFile(program, [...argumentsList], { encoding: "utf8", timeout: 60_000, signal, windowsHide: true }, (error, stdout, stderr) => {
      // Undelivered input fails the run even on exit 0, and dropping stdout keeps a result frame from masking that.
      void Promise.all([delivered, closed.promise]).then(([inputError]) => resolve(inputError === undefined
        ? { exitCode: error === null ? 0 : typeof error.code === "number" ? error.code : 1, stdout, stderr }
        : { exitCode: 1, stdout: "", stderr: `PowerShell did not read its input: ${inputError.message}` }));
    });
    child.once("close", () => closed.resolve());
    const delivered = deliverChildInput(child.stdin, input ?? "");
  });
};

/**
 * Runs in the open shared session when the runner is the default, else in its own process. `$privateInput` holds `input`:
 * sent with the request in a session, whose host has no standard input, else read from standard input.
 */
async function runPrivateScript(operation: string, script: string, runner: WindowsPrivatePublicationProcess, input?: string, drain?: boolean): Promise<WindowsPrivatePublicationRun> {
  return withServiceCommandIdentity([operation], () => runNamedPrivateScript(operation, script, runner, input, drain), result => {
    const frame = result.stdout.split(/\r?\n/u).find(line => line.startsWith(RESULT_MARKER));
    if (frame !== undefined) {
      try {
        const answer = JSON.parse(frame.slice(RESULT_MARKER.length)) as { message?: unknown };
        if (typeof answer.message === "string") return answer.message;
      } catch { /* The caller reports a malformed frame. */ }
    }
    return result.stderr;
  });
}

async function runNamedPrivateScript(operation: string, script: string, runner: WindowsPrivatePublicationProcess, input?: string, drain?: boolean): Promise<WindowsPrivatePublicationRun> {
  const signal = currentWindowsScriptSignal();
  if (signal?.aborted) return cancelledBeforeDispatch;
  // PowerShell records the text of a script it runs, so the input travels beside the script, never inside it.
  const sessionScript = input === undefined ? script : `$ErrorActionPreference = 'Stop'\n${script}`;
  let shared = runner === defaultRunner ? runInSharedPowerShell(operation, sessionScript, drain, input) : undefined;
  if (shared === undefined && runner === defaultRunner && signal !== undefined && serviceCommandPolicy() !== undefined && process.platform === "win32") {
    // The policy's session takes cancellation at dispatch. Its capture API cannot cancel a child.
    shared = withSharedPowerShell(() => {
      const request = runInSharedPowerShell(operation, sessionScript, drain, input);
      return request ?? Promise.resolve({ failure: { step: operation, message: "Cancellable PowerShell session unavailable" }, beforeDispatch: true });
    });
  }
  if (shared === undefined) {
    const piped = input === undefined ? "" : "$ErrorActionPreference = 'Stop'\n[Console]::InputEncoding = [Text.UTF8Encoding]::new($false)\n$privateInput = [Console]::In.ReadToEnd()\n";
    return withPowerShellScript(piped + script, (argumentList) => signal?.aborted ? Promise.resolve(cancelledBeforeDispatch) : runner(argumentList, input, signal));
  }
  const run = await shared;
  return "failure" in run ? { exitCode: 1, stdout: "", stderr: run.failure.message,
    ...(run.beforeDispatch === true ? { beforeDispatch: true } : {}) } : run;
}

function scriptFor(directories: readonly string[]): string {
  return `${WINDOWS_ADD_TYPE_PRELUDE}$ErrorActionPreference = 'Stop'
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
${READ_ELEVATION}
$directories = @(${directories.map(quote).join(", ")})
$narrowed = [Collections.Generic.List[string]]::new()
try {
  Add-CairnType -TypeDefinition @'
${WINDOWS_SECURITY_DESCRIPTOR_TYPE}
'@
${VERIFY_DESCRIPTOR}
  foreach ($path in $directories) {
    $security = [Security.AccessControl.DirectorySecurity]::new()
    $security.SetOwner([Security.Principal.SecurityIdentifier]::new($user))
    $security.SetAccessRuleProtection($true, $false)
    $rule = [Security.AccessControl.FileSystemAccessRule]::new([Security.Principal.SecurityIdentifier]::new($user), 'FullControl', 'ContainerInherit,ObjectInherit', 'None', 'Allow')
    $security.AddAccessRule($rule)
    $existed = [IO.Directory]::Exists($path)
    $missing = [Collections.Generic.Stack[string]]::new()
    $parent = $path
    while (![IO.Directory]::Exists($parent)) {
      $missing.Push($parent)
      $parent = [IO.Path]::GetDirectoryName($parent)
      if ([string]::IsNullOrEmpty($parent)) { throw 'private directory has no existing parent' }
    }
    $ancestor = $parent
    while (![string]::IsNullOrEmpty($ancestor)) {
      if (([IO.File]::GetAttributes($ancestor) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw "private directory has a reparse ancestor: $ancestor" }
      $ancestor = [IO.Path]::GetDirectoryName($ancestor)
    }
    while ($missing.Count -gt 0) { [IO.Directory]::CreateDirectory($missing.Pop(), $security) | Out-Null }
    $attributes = [IO.File]::GetAttributes($path)
    if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or ($attributes -band [IO.FileAttributes]::Directory) -eq 0) { throw "private directory is not a real directory: $path" }
    $acl = Get-Acl -LiteralPath $path
    $existingOwner = $acl.GetOwner([Security.Principal.SecurityIdentifier]).Value
    if (-not (Test-PrivateOwner $existingOwner $user $elevated)) { throw "private directory has a foreign owner: $path" }
    Assert-PrivateDescriptor $path $false $true $null $false $elevated
    $before = $acl.Sddl
    [IO.Directory]::SetAccessControl($path, $security)
    Assert-PrivateDescriptor $path $true $true
    $check = Get-Acl -LiteralPath $path
    $owner = $check.GetOwner([Security.Principal.SecurityIdentifier]).Value
    $rules = @($check.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
    if (!$check.AreAccessRulesProtected -or $owner -ne $user -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $user -or $rules[0].IsInherited -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { throw "private directory ACL did not read back: $path" }
    if ($existed -and $before -ne $check.Sddl) { $narrowed.Add($path) }
  }
  [Console]::Out.WriteLine('${RESULT_MARKER}' + (ConvertTo-Json @{ status = 'secured'; directories = $directories; narrowed = [string[]]$narrowed.ToArray() } -Compress))
} catch {
  [Console]::Out.WriteLine('${RESULT_MARKER}' + (ConvertTo-Json @{ status = 'failed'; message = $_.Exception.Message } -Compress))
  exit 1
}`;
}

export async function secureWindowsPrivateDirectories(paths: PrivatePaths, runner: WindowsPrivatePublicationProcess = defaultRunner, scope: "lock" | "all" = "all"): Promise<void> {
  const directories = scope === "lock" ? [dirname(paths.lockPath)] : [...new Set([paths.cairnState, paths.logDirectory, ...[paths.configPath, paths.publisherConfigPath, paths.credentialPath, paths.keyPath, paths.tunnelConfigPath, paths.recordPath].filter((path) => path !== undefined).map(dirname)])];
  await secureWindowsDirectories(directories, runner);
}

export type PrivateDirectoryOptions = Readonly<{
  platform?: NodeJS.Platform;
  /** Secures the directories on Windows; a test injects a replacement instead of calling PowerShell. */
  secure?: (directories: readonly string[]) => Promise<void>;
}>;

/**
 * Creates the directory, and any missing parent, private to this user, so a later step that requires it private
 * accepts it. On Windows an existing one this user owns, open to no account but SYSTEM and Administrators, is narrowed
 * to this user alone; any other is refused with an error giving the reason. On POSIX an existing one keeps its mode.
 */
export async function securePrivateDirectory(path: string, options: PrivateDirectoryOptions = {}): Promise<void> {
  if ((options.platform ?? process.platform) !== "win32") {
    await mkdir(path, { recursive: true, mode: 0o700 });
    return;
  }
  await (options.secure ?? ((directories) => secureWindowsDirectories(directories)))([path]);
}

/**
 * Takes the run lock, first creating its folder through securePrivateDirectory when it is missing, so on Windows a parent's
 * inheritable entries never land on a folder Cairn makes (CAI-3765). An existing folder is left to the lock.
 */
export async function takePrivateRunLock(lockPath: string, options: PrivateDirectoryOptions = {}): Promise<LockAttempt> {
  const folder = dirname(lockPath);
  try {
    const missing = await lstat(folder).then(() => false, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT") return true; throw error; });
    if (missing) await securePrivateDirectory(folder, options);
  } catch (error) { return { kind: "failed", message: `cannot create the run lock folder ${folder}: ${error instanceof Error ? error.message : String(error)}` }; }
  return tryTakeRunLock(lockPath);
}

/**
 * Creates each missing directory with this user's private DACL, or refuses an existing one that is foreign or shared, then
 * secures and reads it back. Returns the existing directories whose rules changed; each call that changes any writes its own
 * record under `records` (CAI-3254), so concurrent callers never share a file and uninstall can name them.
 */
export async function secureWindowsDirectories(directories: readonly string[], runner: WindowsPrivatePublicationProcess = defaultRunner, records?: string): Promise<readonly string[]> {
  const script = scriptFor(directories);
  // Drains once dispatched: the caller must not act on a folder a cancelled script is still changing.
  const result = await runPrivateScript("private-directories", script, runner, undefined, true);
  const lines = result.stdout.split(/\r?\n/u).filter((candidate) => candidate.startsWith(RESULT_MARKER));
  const line = lines.length === 1 ? lines[0] : undefined;
  let answer: { status?: string; message?: string; narrowed?: unknown } = {};
  try { answer = JSON.parse(line?.slice(RESULT_MARKER.length) ?? "") as typeof answer; } catch { /* the exit and missing frame below carry the failure */ }
  if (result.exitCode !== 0 || answer.status !== "secured") {
    const detail = answer.message ?? result.stderr.trim() ?? "";
    throw new Error(`private directory ACL was not secured: ${detail === "" ? "PowerShell returned no result" : detail}`);
  }
  const narrowed = (Array.isArray(answer.narrowed) ? answer.narrowed : [answer.narrowed]).filter((path): path is string => typeof path === "string" && path !== "");
  if (narrowed.length > 0) {
    const folder = records ?? join(resolveHostInstallPaths(process.env, "").cairnState, NARROWED_FOLDERS);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    await writeFile(join(folder, `${randomUUID()}.json`), JSON.stringify({ version: 1, folders: narrowed }), { flag: "wx", mode: 0o600 });
  }
  return narrowed;
}

const OWNED_FILE_API = `using System;
using System.IO;
using System.ComponentModel;
using System.Runtime.InteropServices;
using Microsoft.Win32.SafeHandles;
public static class CairnPrivateFile {
  [StructLayout(LayoutKind.Sequential)] struct Information {
    public uint Attributes; public uint CreatedLow; public uint CreatedHigh; public uint AccessedLow; public uint AccessedHigh; public uint WrittenLow; public uint WrittenHigh;
    public uint Volume; public uint SizeHigh; public uint SizeLow; public uint Links; public uint IndexHigh; public uint IndexLow;
  }
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool GetFileInformationByHandle(SafeFileHandle handle, out Information info);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr security, uint disposition, uint flags, IntPtr template);
  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetFileInformationByHandle(SafeFileHandle handle, int kind, ref int information, uint size);
  public static SafeFileHandle OpenData(string path) {
    SafeFileHandle handle = CreateFileW(path, 0x120089, 7, IntPtr.Zero, 3, 0x200000, IntPtr.Zero);
    if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
    return handle;
  }
  public static string Identity(SafeFileHandle handle) {
    Information info;
    if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
    if ((info.Attributes & 0x410u) != 0) throw new IOException("private file is a directory or reparse point");
    return info.Volume + ":" + info.IndexHigh + ":" + info.IndexLow;
  }
  public static void Remove(string path, string identity, bool singleLink = false, string digest = "") {
    uint access = digest.Length == 0 ? 0x10080u : 0x10081u;
    using (SafeFileHandle handle = CreateFileW(path, access, 0, IntPtr.Zero, 3, 0x200000, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      Information info;
      if (!GetFileInformationByHandle(handle, out info)) throw new Win32Exception(Marshal.GetLastWin32Error());
      if (Identity(handle) != identity || (singleLink && info.Links != 1)) throw new IOException("cleanup refused because identity or link count changed");
      using (var stream = digest.Length == 0 ? null : new FileStream(handle, FileAccess.Read)) {
        if (stream != null) {
          using (var hash = System.Security.Cryptography.SHA256.Create()) {
            string currentDigest = BitConverter.ToString(hash.ComputeHash(stream)).Replace("-", "");
            if (!String.Equals(currentDigest, digest, StringComparison.OrdinalIgnoreCase)) throw new IOException("cleanup refused because file bytes changed");
          }
        }
        int delete = 1;
        if (!SetFileInformationByHandle(handle, 4, ref delete, 4)) throw new Win32Exception(Marshal.GetLastWin32Error());
      }
    }
  }
}`;

const PRIVATE_TYPES = `Add-CairnType -TypeDefinition @'
${OWNED_FILE_API}
'@
Add-CairnType -TypeDefinition @'
${WINDOWS_SECURITY_DESCRIPTOR_TYPE}
'@
${VERIFY_DESCRIPTOR}`;

const SNAPSHOT_FILE = `function Read-PublicationFile($path, $capture = $false, $administratorsOwner = $false) {
  try { $handle = [CairnPrivateFile]::OpenData($path) }
  catch {
    $native = $_.Exception.GetBaseException()
    if ($native -is [ComponentModel.Win32Exception] -and $native.NativeErrorCode -in @(2,3)) { return $null }
    throw
  }
  try {
    $info = [CairnNativeFileApi]::Information($handle)
    $identity = [CairnPrivateFile]::Identity($handle)
    $strict = Assert-PrivateDescriptor $path $false $false $handle $true $administratorsOwner
    $stream = [IO.FileStream]::new($handle, [IO.FileAccess]::Read)
    $result = @{identity=$identity;strict=$strict;links=$info.Links}
    try {
      if ($capture) {
        $content = [IO.MemoryStream]::new()
        try { $stream.CopyTo($content); $result.bytes = [Convert]::ToBase64String($content.ToArray()) }
        finally { $content.Dispose() }
      } else {
        $hash = [Security.Cryptography.SHA256]::Create()
        try { $result.digest = [BitConverter]::ToString($hash.ComputeHash($stream)).Replace('-', '').ToLowerInvariant() }
        finally { $hash.Dispose() }
      }
      $after = [CairnNativeFileApi]::Information($handle)
      if ($info.SizeLow -ne $after.SizeLow -or $info.SizeHigh -ne $after.SizeHigh -or !$info.LastWriteTime.Equals($after.LastWriteTime)) { throw 'file changed while reading' }
      return $result
    } finally { $stream.Dispose() }
  } finally { $handle.Dispose() }
}`;

const READ_TYPES = `Add-CairnType -TypeDefinition @'
${WINDOWS_NATIVE_FILE_API}
'@
${SNAPSHOT_FILE}`;

type FileReading = Readonly<{ identity: string; digest: string; strict: boolean; links: number }>;
type FileAnswer = Partial<FileReading> & { bytes?: string; status?: string; message?: string; nativeErrorCode?: number; holders?: string[] };

async function privateFileCommand(body: string, runner: WindowsPrivatePublicationProcess, input?: string, drain?: boolean,
  stagingOperation?: "write staging" | "remove owned file"): Promise<FileAnswer> {
  const script = `${WINDOWS_ADD_TYPE_PRELUDE}$ErrorActionPreference = 'Stop'
try {
${PRIVATE_TYPES}
${body}
} catch {
  $native = $_.Exception.GetBaseException()
  $nativeCode = if ($native -is [ComponentModel.Win32Exception]) { $native.NativeErrorCode } else { $null }
  [Console]::Out.WriteLine('${RESULT_MARKER}' + (ConvertTo-Json @{status='failed';message=$_.Exception.Message;nativeErrorCode=$nativeCode} -Compress))
  exit 1
}`;
  const result = await runPrivateScript("private-file", script, runner, input, drain);
  const lines = result.stdout.split(/\r?\n/u).filter((line) => line.startsWith(RESULT_MARKER));
  const detail = readableError(result.stderr);
  if (lines.length !== 1) throw new WindowsPrivatePublicationError(`private file operation returned no unique result${detail === "" ? "" : `: ${detail}`}`);
  let data: unknown;
  try { data = JSON.parse(lines[0]!.slice(RESULT_MARKER.length)); }
  catch { throw new WindowsPrivatePublicationError("private file operation returned malformed data"); }
  if (data === null || typeof data !== "object" || Array.isArray(data)) throw new WindowsPrivatePublicationError("private file operation returned malformed data");
  const answer = data as FileAnswer;
  if (result.exitCode !== 0 || answer.status === "failed") {
    const message = typeof answer.message === "string" ? answer.message : "Private file operation failed";
    const nativeCode = answer.status === "failed" && result.exitCode === 1 && Number.isInteger(answer.nativeErrorCode) ? answer.nativeErrorCode : undefined;
    const failure = new NativeMoveError("confirmed-refused", stagingOperation ?? "inspect file", message, nativeCode);
    if (stagingOperation !== undefined) throw new WindowsPrivatePublicationError(message, failure.outcome, { cause: failure });
    throw failure;
  }
  return answer;
}

function identityFrom(answer: FileAnswer): string {
  if (answer.status !== "secured" || typeof answer.identity !== "string" || !/^\d+:\d+:\d+$/u.test(answer.identity)) throw new WindowsPrivatePublicationError("private file identity missing");
  return answer.identity;
}

/** A `baseline` read comes before a write, so it accepts an Administrators owner when this process is elevated (CAI-6340). */
async function readPublicationFile(path: string, runner: WindowsPrivatePublicationProcess, capture = false, baseline = false): Promise<(FileReading & { bytes?: Buffer }) | null> {
  const elevation = baseline ? `${READ_ELEVATION}
` : "";
  const answer = await privateFileCommand(`${READ_TYPES}
${elevation}$path = ${quote(path)}
$reading = Read-PublicationFile $path ${capture ? "$true" : "$false"}${baseline ? " $elevated" : ""}
if ($null -eq $reading) { $reading = @{status='absent'} } else { $reading.status = 'secured' }
[Console]::Out.WriteLine('${RESULT_MARKER}' + (ConvertTo-Json $reading -Compress))`, runner);
  if (answer.status === "absent") return null;
  const identity = identityFrom(answer);
  const bytes = capture && typeof answer.bytes === "string" ? Buffer.from(answer.bytes, "base64") : undefined;
  if (capture && (bytes === undefined || bytes.toString("base64") !== answer.bytes)) throw new Error("private file bytes missing");
  const digest = bytes === undefined ? answer.digest : createHash("sha256").update(bytes).digest("hex");
  if (typeof digest !== "string" || !/^[0-9a-f]{64}$/u.test(digest) || typeof answer.strict !== "boolean" || typeof answer.links !== "number" || !Number.isInteger(answer.links)) throw new Error("private file readback incomplete");
  return { identity, digest, strict: answer.strict, links: answer.links, ...(bytes === undefined ? {} : { bytes }) };
}

function moveGuard(source: string, target: string, staged: Pick<FileReading, "identity" | "digest">, baseline: ConfigFileBaseline): string {
  return `
${PRIVATE_TYPES}
${READ_TYPES}
$step = 'check staging'
$parent = ${quote(dirname(source))}
$parentHandle = [CairnNativeFileApi]::Open($parent, $true)
try {
  $parentInfo = [CairnNativeFileApi]::Information($parentHandle)
  if (($parentInfo.Attributes -band 0x410) -ne 0x10) { throw 'staging parent is not a real directory' }
} finally { $parentHandle.Dispose() }
$staged = Read-PublicationFile ${quote(source)}
if ($null -eq $staged -or $staged.identity -ne ${quote(staged.identity)} -or $staged.digest -ne ${quote(staged.digest)} -or !$staged.strict -or $staged.links -ne 1) { throw 'staging identity, bytes or ACL changed' }
${baseline === null ? "" : `
$step = 'check baseline'
${READ_ELEVATION}
$current = Read-PublicationFile ${quote(target)} $false $elevated
if ($null -eq $current -or $current.identity -ne ${quote(baseline.identity)} -or $current.digest -ne ${quote(baseline.digest)}) { throw 'destination identity or bytes changed' }`}
`;
}

export class WindowsPrivatePublicationError extends ConfigPublicationError {
  constructor(message: string, outcome: ConfigPublicationError["outcome"] | ErrorOptions = "confirmed-refused", options?: ErrorOptions & { code?: string }) {
    super(typeof outcome === "string" ? outcome : "confirmed-refused", message, typeof outcome === "string" ? options : outcome);
  }
}
export class WindowsPrivateFileNotOwnedError extends WindowsPrivatePublicationError {}

function errorMessage(error: unknown): string { return error instanceof Error ? error.message : String(error); }

export async function sweepWindowsPublicationTemps(targets: readonly string[], warn: (message: string) => void,
  timing: Pick<PublicationTiming, "now" | "after"> = {}): Promise<void> {
  const now = timing.now ?? (() => performance.now());
  const deadline = now() + 10_000;
  for (const target of targets) {
    try { await sweepPublicationTarget(target, warn, () => Math.floor(deadline - now()), timing.after ?? sweepDelay); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") warn("Cannot sweep staging beside " + target + ": " + errorMessage(error));
    }
  }
}

async function sweepPublicationTarget(target: string, warn: (message: string) => void, timeLeft: () => number, after: NonNullable<PublicationTiming["after"]>): Promise<void> {
  const directory = dirname(target);
  const prefix = basename(target) + ".";
  for (const name of await readdir(directory)) {
    if (!name.startsWith(prefix)) continue;
    const path = join(directory, name);
    const suffix = name.slice(prefix.length);
    if (LEGACY_ROLLBACK_NAME.test(suffix)) { warn("Legacy rollback file left at " + path); continue; }
    const writer = STAGING_NAME.exec(suffix);
    if (writer === null) continue;
    try {
      if (stagingWriterActive(Number(writer[1]))) throw new Error("staging writer may still be active");
      await retryWindowsFileReplace(async () => {
        const remaining = timeLeft();
        if (remaining <= 0) throw new Error("staging sweep deadline expired");
        const timeout = AbortSignal.timeout(remaining);
        const signal = currentWindowsScriptSignal();
        try { await withWindowsScriptSignal(signal === undefined ? timeout : AbortSignal.any([signal, timeout]), () => removeStaleStage(path)); }
        catch (error) {
          if (error instanceof NativeMoveError && (error.nativeCode === 5 || error.nativeCode === 32)) Object.assign(error, { code: "EBUSY" });
          throw error;
        }
      }, { platform: "win32", wait: milliseconds => after(Math.max(0, Math.min(milliseconds, timeLeft()))) });
    } catch (error) { warn("Staging file left at " + path + ": " + errorMessage(error)); }
  }
}

const PUBLICATION_UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const STAGING_NAME = new RegExp("^([0-9]+)\\." + PUBLICATION_UUID + "\\.tmp$", "u");
const LEGACY_ROLLBACK_NAME = new RegExp("^" + PUBLICATION_UUID + "\\.rollback$", "u");

function stagingWriterActive(pid: number): boolean {
  if (!Number.isSafeInteger(pid) || pid <= 0 || pid > 0x7fff_ffff) return true;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

async function removeStaleStage(path: string): Promise<void> {
  const directory = resolve(dirname(path));
  const answer = await privateFileCommand(`${READ_TYPES}
$parent = ${quote(directory)}
$parentHandle = [CairnNativeFileApi]::Open($parent, $true)
try {
  $info = [CairnNativeFileApi]::Information($parentHandle)
  if (($info.Attributes -band 0x410) -ne 0x10 -or [CairnNativeFileApi]::FinalPath($parentHandle) -ne ${quote("\\\\?\\" + directory)}) { throw 'unsafe staging parent' }
  Assert-PrivateDescriptor $parent $false $true $parentHandle
  $path = ${quote(path)}
  $stage = Read-PublicationFile $path
  if ($null -ne $stage) {
    if (!$stage.strict -or $stage.links -ne 1) { throw 'staging ownership unverifiable' }
    [CairnPrivateFile]::Remove($path, $stage.identity, $true)
  }
} finally { $parentHandle.Dispose() }
[Console]::Out.WriteLine('${RESULT_MARKER}' + (ConvertTo-Json @{status='swept'} -Compress))`, defaultRunner, undefined, true);
  if (answer.status !== "swept") throw new Error("staging removal unconfirmed");
}

const RESTART_MANAGER = `using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public static class CairnPublicationHolders {
  [StructLayout(LayoutKind.Sequential)] struct ProcessIdentity {
    public uint Id; public System.Runtime.InteropServices.ComTypes.FILETIME Started;
  }
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)] struct ProcessInfo {
    public ProcessIdentity Process;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=256)] public string Name;
    [MarshalAs(UnmanagedType.ByValTStr, SizeConst=64)] public string Service;
    public uint Type; public uint Status; public uint Session;
    [MarshalAs(UnmanagedType.Bool)] public bool Restartable;
  }
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode, ExactSpelling=true)] static extern int RmStartSession(out uint session, int flags, StringBuilder key);
  [DllImport("rstrtmgr.dll", CharSet=CharSet.Unicode, ExactSpelling=true)] static extern int RmRegisterResources(uint session, uint files, [MarshalAs(UnmanagedType.LPArray, ArraySubType=UnmanagedType.LPWStr)] string[] paths, uint apps, IntPtr identities, uint services, IntPtr names);
  [DllImport("rstrtmgr.dll")] static extern int RmGetList(uint session, out uint needed, ref uint count, [In, Out] ProcessInfo[] processes, ref uint reason);
  [DllImport("rstrtmgr.dll")] static extern int RmEndSession(uint session);
  public static string[] Find(string[] paths) {
    uint session;
    if (RmStartSession(out session, 0, new StringBuilder(33)) != 0) return new string[0];
    try {
      foreach (string path in paths) RmRegisterResources(session, 1, new string[] {path}, 0, IntPtr.Zero, 0, IntPtr.Zero);
      uint needed, count = 0, reason = 0;
      ProcessInfo[] processes = null;
      for (int attempt = 0; attempt < 3; attempt++) {
        int result = RmGetList(session, out needed, ref count, processes, ref reason);
        if (result == 0) {
          var holders = new List<string>();
          for (int index = 0; index < count; index++) {
            holders.Add((String.IsNullOrWhiteSpace(processes[index].Name) ? "Unknown app" : processes[index].Name) + " (PID " + processes[index].Process.Id + ")");
          }
          return holders.ToArray();
        }
        if (result != 234 || needed == 0 || needed > 128) break;
        count = needed;
        processes = new ProcessInfo[count];
      }
      return new string[0];
    } finally { RmEndSession(session); }
  }
}`;

async function lookupHolders(source: string | undefined, target: string, runner: WindowsPrivatePublicationProcess, limit: number): Promise<string> {
  if (limit <= 0 || currentWindowsScriptSignal()?.aborted) return "holder unknown";
  const paths = (source === undefined ? [target] : [target, source]).map(quote).join(", ");
  try {
    const signal = AbortSignal.timeout(limit);
    const parent = currentWindowsScriptSignal();
    const answer = await withWindowsScriptSignal(parent === undefined ? signal : AbortSignal.any([signal, parent]), () => privateFileCommand(`Add-CairnType -TypeDefinition @'
${RESTART_MANAGER}
'@
$holders = [CairnPublicationHolders]::Find([string[]]@(${paths}))
[Console]::Out.WriteLine('${RESULT_MARKER}' + (ConvertTo-Json @{status='holders';holders=@($holders)} -Compress))`, runner));
    return answer.status === "holders" && Array.isArray(answer.holders) && answer.holders.length > 0 && answer.holders.every(name => typeof name === "string" && name.length > 0)
      ? "holder candidates " + answer.holders.map(name => name.replace(/[\r\n]/gu, " ")).join(", ") : "holder unknown";
  } catch { return "holder unknown"; }
}

async function publicationFailure(source: string | undefined, target: string, error: unknown, runner: WindowsPrivatePublicationProcess, timing: PublicationTiming): Promise<WindowsPrivatePublicationError> {
  const failure = error instanceof NativeMoveError ? error : new NativeMoveError("confirmed-refused", "prepare move", errorMessage(error), undefined, { cause: error });
  const { nativeCode, outcome, operation } = failure;
  const code = nativeCode === 80 || nativeCode === 183 ? "EEXIST" : undefined;
  const limit = Math.min(2_000, Math.floor((timing.deadline ?? Infinity) - (timing.now ?? (() => performance.now()))()));
  const holder = nativeCode === 5 || nativeCode === 32 ? ", " + await lookupHolders(source, target, runner, limit) : "";
  const native = nativeCode === undefined ? "" : ", Win32 error " + nativeCode + (code === undefined ? "" : " (" + code + ")");
  return new WindowsPrivatePublicationError(outcome + ": " + operation + " at " + target + native + holder + ": " + failure.message,
    outcome, { cause: error, ...(code === undefined ? {} : { code }) });
}

type PublicationTiming = Pick<NonNullable<Parameters<typeof durableReplaceFile>[2]>, "now" | "after" | "deadline" | "timeoutSignal">;
type PrivateWriterTiming = PublicationTiming & Readonly<{ wait?: (milliseconds: number) => Promise<void> }>;

/** With `standalone`, every script runs as its own process, never queued behind the shared PowerShell session. */
export function createWindowsConfigWriteOperations(requested: WindowsPrivatePublicationProcess = defaultRunner, timing: PrivateWriterTiming = {}, standalone = false): WindowsPrivateWriteOperations {
  // The shared session is used only for the default runner itself, so a wrapper around it runs standalone.
  const runner: WindowsPrivatePublicationProcess = standalone ? (argumentsList, input, signal) => requested(argumentsList, input, signal) : requested;
  const now = timing.now ?? (() => performance.now());
  const after = timing.after ?? timing.wait;
  const owned = new Map<string, Exclude<ConfigFileBaseline, null>>();
  const unconfirmed = new Map<string, Exclude<ConfigFileBaseline, null>>();
  const inspect = async (path: string, expected: Exclude<ConfigFileBaseline, null> | undefined) => {
    const current = await readPublicationFile(path, runner);
    if (current === null || expected === undefined || current.identity !== expected.identity || current.digest !== expected.digest) {
      throw new NativeMoveError("unconfirmed", "readback", "File identity or bytes did not read back");
    }
    return current;
  };
  const publish = async (temporary: string, target: string, baseline?: ConfigFileBaseline): Promise<void> => {
    const source = resolve(temporary);
    const destination = resolve(target);
    const staged = owned.get(source);
    try {
      if (staged === undefined || dirname(source) !== dirname(destination)) throw new Error("Staging ownership unavailable");
      await durableReplaceFile(source, destination, {
        ...timing, now, ...(after === undefined ? {} : { after }),
        stillOwned: () => owned.get(source) === staged,
        publication: {
          ...(baseline === undefined ? {} : { baseline }),
          snapshot: () => readPublicationFile(destination, runner, false, true).catch((error: unknown) => {
            throw new NativeMoveError("confirmed-refused", "check baseline", errorMessage(error),
              error instanceof NativeMoveError ? error.nativeCode : undefined, { cause: error });
          }),
          guard(expected) {
            publicationCheck.getStore()?.(destination);
            return moveGuard(source, destination, staged, expected);
          },
          run: script => runPrivateScript("native-file-replace", script, runner, undefined, true),
          verify: async () => {
            const current = await inspect(destination, staged);
            if (!current.strict || current.links !== 1) throw new Error("Strict ACL or link count did not read back");
          },
        },
      });
    } catch (error) {
      if (baseline === null && staged !== undefined && error instanceof NativeMoveError && error.outcome === "unconfirmed") {
        unconfirmed.set(destination, staged);
      }
      throw await publicationFailure(source, destination, error, runner, timing);
    }
    owned.delete(source);
    owned.set(destination, staged);
    unconfirmed.delete(destination);
  };
  const commit = (temporary: string, target: string, baseline?: ConfigFileBaseline) =>
    runner === defaultRunner && !hasSharedPowerShell() ? withSharedPowerShell(() => publish(temporary, target, baseline)) : publish(temporary, target, baseline);

  return {
    async createPrivateDirectory(path) { await secureWindowsDirectories([path], runner); },
    async writeNewFile(path, text) {
      const answer = await privateFileCommand(`$path = ${quote(path)}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$security = [Security.AccessControl.FileSecurity]::new()
$security.SetOwner($user)
$security.SetAccessRuleProtection($true, $false)
$security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'Allow'))
$stream = [IO.FileStream]::new($path, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $security)
$identity = [CairnPrivateFile]::Identity($stream.SafeFileHandle)
try {
  Assert-PrivateDescriptor $path $true $false
  $check = $stream.GetAccessControl()
  $rules = @($check.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  if (!$check.AreAccessRulesProtected -or $check.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $user.Value -or $rules.Count -ne 1 -or $rules[0].IsInherited -or $rules[0].IdentityReference.Value -ne $user.Value -or $rules[0].AccessControlType -ne 'Allow' -or $rules[0].FileSystemRights -ne 'FullControl') { throw 'new private file ACL readback failed before secret bytes' }
  $bytes = [Text.Encoding]::UTF8.GetBytes($privateInput)
  $stream.Write($bytes, 0, $bytes.Length)
  $stream.Flush($true)
} catch {
  $stream.Dispose()
  try { [CairnPrivateFile]::Remove($path, $identity) }
  catch { throw "private-file cleanup failed for $path" }
  throw
} finally { $stream.Dispose() }
[Console]::Out.WriteLine('${RESULT_MARKER}' + (ConvertTo-Json @{status='secured';identity=$identity} -Compress))`, runner, text, true, "write staging");
      owned.set(resolve(path), { identity: identityFrom(answer), digest: createHash("sha256").update(text).digest("hex") });
    },
    commitWithoutReplacing: (temporary, target) => commit(temporary, target, null),
    commitReplacing: (temporary, target, baseline) => commit(temporary, target, baseline),
    async readSnapshot(path, decode) {
      try {
        const current = await readPublicationFile(resolve(path), runner, true, true);
        if (current === null) return { baseline: null, text: undefined, links: 0 };
        if (current.bytes === undefined) throw new Error("Private file bytes missing");
        const { identity, digest, links } = current;
        return { baseline: { identity, digest }, text: decode(current.bytes), links };
      } catch (error) {
        throw await publicationFailure(undefined, path, error, runner, timing);
      }
    },
    async inspectPublishedFile(path, baseline) {
      try {
        const { strict, links } = await inspect(path, baseline ?? owned.get(resolve(path)));
        return { strict, links };
      } catch (error) {
        const failure = new NativeMoveError("unconfirmed", "readback", errorMessage(error), error instanceof NativeMoveError ? error.nativeCode : undefined);
        throw await publicationFailure(undefined, path, failure, runner, timing);
      }
    },
    async removeFile(path) {
      await lstat(path);
      const key = resolve(path);
      const pending = unconfirmed.get(key);
      const staged = pending ?? owned.get(key);
      if (staged === undefined) throw new WindowsPrivateFileNotOwnedError("Cleanup has no owned identity for " + path);
      const answer = await privateFileCommand(`[CairnPrivateFile]::Remove(${quote(path)}, ${quote(staged.identity)}, $true, ${quote(pending?.digest ?? "")})
if (Test-Path -LiteralPath ${quote(path)}) { throw 'owned cleanup did not remove the path' }
[Console]::Out.WriteLine('${RESULT_MARKER}' + (ConvertTo-Json @{status='secured';identity=${quote(staged.identity)}} -Compress))`, runner, undefined, true, "remove owned file");
      identityFrom(answer);
      owned.delete(key);
      unconfirmed.delete(key);
    },
  };
}
