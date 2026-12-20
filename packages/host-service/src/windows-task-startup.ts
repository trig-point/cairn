import { win32 } from "node:path";
import { AGY_LAUNCHER_PATH_KEY, AGY_PATH_KEY } from "./antigravity-service.ts";
import { WINDOWS_NATIVE_FILE_API } from "./native-file.ts";
import type { ServiceInspectionOptions, ServiceSpec, ServiceStartupReceipt, VerifiedAntigravityPaths } from "./service.ts";
import { quote, WINDOWS_BOOT_IDENTITY } from "./windows-powershell.ts";
import type { WindowsTaskName } from "./windows-task-name.ts";
import { isWindowsDrivePath } from "./windows-path.ts";

export const WINDOWS_PAIR_MARKER = "# Cairn Antigravity startup proof";
const MAX_EVIDENCE_BYTES = 131_072;
export const validStartupText = (value: string): boolean =>
  [...value].every(character => character.charCodeAt(0) >= 32 && character.charCodeAt(0) !== 127);

export function windowsPairProblem(spec: ServiceSpec): string | undefined {
  if (spec.antigravityPaths === undefined) return undefined;
  if (spec.run.kind !== "always") return "Antigravity paths require a continuous service";
  if (![spec.antigravityPaths.binary, spec.antigravityPaths.launcher].every(path => typeof path === "string" && isWindowsDrivePath(path)
    && win32.extname(path).toLowerCase() === ".exe" && !path.includes(";") && validStartupText(path))) {
    return "Antigravity requires two absolute Windows .exe paths";
  }
  return undefined;
}

const lookupFunctions = String.raw`
function Get-CairnExecutable([string]$path) {
  $handle = [CairnNativeFileApi]::OpenExecutable($path)
  try {
    $identity = [CairnNativeFileApi]::Information($handle)
    return @{ path = [CairnNativeFileApi]::FinalPath($handle)
      id = ('{0:X8}/{1:X8}{2:X8}' -f $identity.VolumeSerial, $identity.FileIndexHigh, $identity.FileIndexLow) }
  } finally { $handle.Dispose() }
}
function Get-CairnRegisteredPair {
  $binary = Get-CairnExecutable $agyBinary
  $launcher = Get-CairnExecutable $agyLauncher
  if ($binary.id -ceq $launcher.id) { throw 'Antigravity paths refer to the same executable' }
  return @{ binary = $binary; launcher = $launcher }
}`;

const loadFileType = `if ($null -eq ('CairnNativeFileApi' -as [type])) {
Add-CairnType -TypeDefinition @'
${WINDOWS_NATIVE_FILE_API}
'@
}`;
function requireWindowsLauncher(pair: VerifiedAntigravityPaths): string {
  if (pair.launcher === undefined) throw new Error("Antigravity requires two absolute Windows .exe paths");
  return pair.launcher;
}

const pairVariables = (pair: VerifiedAntigravityPaths) => `$agyBinary = ${quote(pair.binary)}\n$agyLauncher = ${quote(requireWindowsLauncher(pair))}`;

export function windowsPairPreflight(pair: VerifiedAntigravityPaths): string {
  return `${loadFileType}
${lookupFunctions}
${pairVariables(pair)}
$pair = Get-CairnRegisteredPair
Emit @{ status = 'verified'; binary = $pair.binary; launcher = $pair.launcher }`;
}

type ExecutableIdentity = Readonly<{ path: string; id: string }>;
export type WindowsExecutablePair = Readonly<{ binary: ExecutableIdentity; launcher: ExecutableIdentity }>;

function readExecutableIdentity(value: unknown): ExecutableIdentity | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { path, id } = value as Record<string, unknown>;
  if (typeof path !== "string" || path.length === 0 || typeof id !== "string" || !/^[0-9A-F]{8}\/[0-9A-F]{16}$/u.test(id)) return undefined;
  return { path, id };
}

export function readWindowsExecutablePair(answer: Readonly<Record<string, unknown>>): WindowsExecutablePair | undefined {
  if (answer.status !== "verified") return undefined;
  const binary = readExecutableIdentity(answer.binary);
  const launcher = readExecutableIdentity(answer.launcher);
  return binary === undefined || launcher === undefined || binary.id === launcher.id ? undefined : { binary, launcher };
}

const evidenceFunctions = String.raw`
function Get-CairnEvidenceFolder {
  $full = [IO.Path]::GetFullPath($evidenceFolder)
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
  if (![IO.Directory]::Exists($full)) { throw 'startup evidence folder missing' }
  $handle = [CairnNativeFileApi]::Open($full, $true)
  try {
    if (([CairnNativeFileApi]::Information($handle).Attributes -band 0x400) -ne 0 -or
        [CairnNativeFileApi]::FinalPath($handle) -ine ('\\?\' + $full)) { throw 'startup evidence folder redirected' }
    $acl = [Security.AccessControl.RawSecurityDescriptor]::new([CairnNativeFileApi]::Security($handle), 0)
    $entry = if ($null -ne $acl.DiscretionaryAcl -and $acl.DiscretionaryAcl.Count -eq 1) { $acl.DiscretionaryAcl[0] }
    if ($acl.Owner -ne $user -or ($acl.ControlFlags -band 4096) -eq 0 -or
        $null -eq $entry -or $entry.AceType -ne 0 -or $entry.SecurityIdentifier -ne $user -or
        [int]$entry.AceFlags -ne 3 -or $entry.AccessMask -ne 2032127) { throw 'startup evidence ACL unverified' }
  } finally { $handle.Dispose() }
  return $full
}
function Read-CairnEvidence([string]$name) {
  $path = [IO.Path]::Combine((Get-CairnEvidenceFolder), $name)
  $stream = [IO.File]::Open($path, 'Open', 'Read', ('ReadWrite, Delete'))
  try {
    $info = [CairnNativeFileApi]::Information($stream.SafeFileHandle)
    if ($info.Links -ne 1 -or [CairnNativeFileApi]::FinalPath($stream.SafeFileHandle) -ine ('\\?\' + $path) -or
        $stream.Length -gt ${MAX_EVIDENCE_BYTES}) { throw 'startup evidence file unverified' }
    $reader = [IO.StreamReader]::new($stream, [Text.UTF8Encoding]::new($false, $true), $false)
    try { return ConvertFrom-Json ($reader.ReadToEnd()) } finally { $reader.Dispose() }
  } finally { $stream.Dispose() }
}
function Write-CairnEvidence([string]$name, $value) {
  $folder = Get-CairnEvidenceFolder
  $bytes = [Text.Encoding]::UTF8.GetBytes((ConvertTo-Json -InputObject $value -Compress -Depth 5))
  if ($bytes.Length -gt ${MAX_EVIDENCE_BYTES}) { throw 'startup evidence exceeded its limit' }
  $temporary = [IO.Path]::Combine($folder, ([Guid]::NewGuid().ToString('D') + '.tmp'))
  $stream = [IO.File]::Open($temporary, 'CreateNew', 'Write', 'None')
  try {
    try { $stream.Write($bytes, 0, $bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
    [CairnNativeFileApi]::Replace($temporary, [IO.Path]::Combine($folder, $name))
  } finally { [IO.File]::Delete($temporary) }
}`;

const evidenceVariables = (launcherPath: string) => `$evidenceFolder = ${quote(launcherPath + ".startup")}`;

export function windowsChallengeRead(launcherPath: string): string {
  return `${evidenceVariables(launcherPath)}
${loadFileType}
${evidenceFunctions}
$priorChallenge = (Read-CairnEvidence 'challenge.json').challenge
if ($priorChallenge -isnot [string] -or $priorChallenge.Length -lt 1 -or $priorChallenge.Length -gt 256) { throw 'prior startup challenge unconfirmed' }`;
}

export function windowsLauncherOwnership(launcherPath: string): string {
  return String.raw`${loadFileType}
$file = [CairnNativeFileApi]::Open(${quote(launcherPath)}, $false)
try {
  $info = [CairnNativeFileApi]::Information($file)
  $security = [Security.AccessControl.RawSecurityDescriptor]::new([CairnNativeFileApi]::Security($file), 0)
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
  if (($info.Attributes -band 0x410) -ne 0 -or $info.Links -ne 1 -or
      [CairnNativeFileApi]::FinalPath($file) -ine ('\\?\' + ${quote(launcherPath)}) -or
      $security.Owner -ne $user -or $null -eq $security.DiscretionaryAcl) { throw 'launcher native ownership unverified' }
  foreach ($entry in $security.DiscretionaryAcl) {
    if ($entry.AceType -ne 0 -or ($entry.SecurityIdentifier.Value -notin @($user.Value, 'S-1-5-18', 'S-1-5-32-544') -and
        ($entry.AccessMask -band (-bnot 0xA01200A9)) -ne 0)) { throw 'launcher has an untrusted access rule' }
  }
} finally { $file.Dispose() }`;
}

export function windowsChallengeWrite(launcherPath: string, challenge: string): string {
  return `${evidenceVariables(launcherPath)}
${loadFileType}
${evidenceFunctions}
if (![IO.Directory]::Exists($evidenceFolder)) {
  $user = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $security = [Security.AccessControl.DirectorySecurity]::new()
  $security.SetOwner($user)
  $security.SetAccessRuleProtection($true, $false)
  $security.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
  [IO.Directory]::CreateDirectory($evidenceFolder, $security) | Out-Null
}
Write-CairnEvidence 'challenge.json' @{ challenge = ${quote(challenge)} }`;
}

// The basename search follows libuv 1.51.0's win/process.c, including the Windows cwd policy.
const lookupType = String.raw`public static class CairnExecutableLookup {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode)]
  static extern bool NeedCurrentDirectoryForExePathW(string executable);
  static string WithSeparator(string path) {
    return path.Length == 0 || "\\/:".IndexOf(path[path.Length - 1]) >= 0 ? path : path + "\\";
  }
  static IEnumerable<string> PathEntries(string path) {
    for (int start = 0; start < path.Length;) {
      int end = start;
      bool quoted = path[start] == '"' || path[start] == '\'';
      if (quoted) {
        int closing = path.IndexOf(path[start], start + 1);
        end = closing < 0 ? path.Length : closing;
      }
      end = path.IndexOf(';', end);
      if (end < 0) end = path.Length;
      if (end > start) {
        string entry = path.Substring(start + (quoted ? 1 : 0), end - start - (quoted ? 1 : 0));
        if (entry.EndsWith("\"") || entry.EndsWith("'")) entry = entry.Substring(0, entry.Length - 1);
        yield return entry;
      }
      start = end + 1;
    }
  }
  static string DirectoryPrefix(string cwd, string directory) {
    if (directory.Length > 2 && (directory[0] == '\\' || directory[0] == '/') &&
        (directory[1] == '\\' || directory[1] == '/')) return WithSeparator(directory);
    if (directory.StartsWith("\\") || directory.StartsWith("/")) return cwd.Substring(0, 2) + WithSeparator(directory);
    if (directory.Length >= 2 && directory[1] == ':') {
      if (directory.Length >= 3 && (directory[2] == '\\' || directory[2] == '/')) return WithSeparator(directory);
      if (!cwd.StartsWith(directory.Substring(0, 2), StringComparison.OrdinalIgnoreCase)) return WithSeparator(directory);
      directory = directory.Substring(2);
    }
    return WithSeparator(cwd) + WithSeparator(directory);
  }
  static string Find(string prefix, string basename) {
    foreach (string suffix in new[] { "", ".com", ".exe" }) {
      string candidate = prefix + basename + suffix;
      uint attributes = CairnNativeFileApi.GetFileAttributesW(candidate);
      if (attributes != UInt32.MaxValue && (attributes & 0x10u) == 0) return candidate;
    }
    return null;
  }
  public static string Resolve(string basename, string cwd, string path) {
    string winner = NeedCurrentDirectoryForExePathW("") ? Find(WithSeparator(cwd), basename) : null;
    if (winner != null) return winner;
    foreach (string entry in PathEntries(path)) {
      winner = Find(DirectoryPrefix(cwd, entry), basename);
      if (winner != null) return winner;
    }
    return null;
  }
}`;

const processType = String.raw`using System;
using System.Diagnostics;
using System.Runtime.InteropServices;
public static class CairnServiceChild {
  [DllImport("kernel32.dll", SetLastError = true)]
  static extern bool IsProcessInJob(IntPtr process, IntPtr job, out bool member);
  public static bool InJob(Process process, IntPtr job) {
    bool member;
    return IsProcessInJob(process.Handle, job, out member) && member && !process.HasExited;
  }
  public static Process Start(string program, string arguments, string cwd, Action<string> log) {
    var child = new Process { StartInfo = new ProcessStartInfo(program, arguments) {
      UseShellExecute = false, CreateNoWindow = true, WorkingDirectory = cwd,
      RedirectStandardOutput = true, RedirectStandardError = true
    }};
    DataReceivedEventHandler output = (sender, data) => {
      if (log != null && data.Data != null) log(data.Data);
    };
    child.OutputDataReceived += output; child.ErrorDataReceived += output;
    if (!child.Start()) throw new InvalidOperationException("Service child did not start");
    child.BeginOutputReadLine(); child.BeginErrorReadLine();
    return child;
  }
}`;

const loadType = (source: string) => `Add-CairnType -TypeDefinition @'\n${source}\n'@`;
const fullLookupType = loadType("using System.Collections.Generic;\n" + WINDOWS_NATIVE_FILE_API + "\n" + lookupType);

// Kept apart from WINDOWS_NATIVE_FILE_API so a launcher without a release link renders exactly as before.
const releaseLinkType = String.raw`using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
using System.Text;
using Microsoft.Win32.SafeHandles;
public static class CairnReleaseLink {
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true, EntryPoint = "CreateFileW")]
  static extern SafeFileHandle CreateFile(string path, uint access, uint share, IntPtr security, uint creation, uint flags, IntPtr template);
  [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern uint GetFinalPathNameByHandleW(SafeFileHandle handle, StringBuilder path, uint size, uint flags);
  // Backup semantics without FILE_FLAG_OPEN_REPARSE_POINT opens a directory through every link on its path.
  public static string FinalPath(string path) {
    using (SafeFileHandle handle = CreateFile(path, 0x80u, 7u, IntPtr.Zero, 3u, 0x02000000u, IntPtr.Zero)) {
      if (handle.IsInvalid) throw new Win32Exception(Marshal.GetLastWin32Error());
      StringBuilder final = new StringBuilder(32768);
      uint length = GetFinalPathNameByHandleW(handle, final, (uint)final.Capacity, 0u);
      if (length == 0u || length >= final.Capacity) throw new Win32Exception(Marshal.GetLastWin32Error());
      return final.ToString();
    }
  }
}`;

/**
 * Resolves `releaseLink` once, before the restart loop. Its fully resolved target must be a `cairn-<40 lowercase hex>`
 * folder whose parent is the link's own folder as written, so a linked or redirected releases folder never matches.
 * Anything else logs one line and exits 1 before the program starts. `$runArguments` is `$programArguments` with the
 * link replaced by that real folder.
 */
export function releaseLinkLines(name: WindowsTaskName, releaseLink: string, note: (text: string) => string): string[] {
  const resolve = String.raw`  if ($null -eq ('CairnReleaseLink' -as [type])) {
Add-CairnType -TypeDefinition @'
${releaseLinkType}
'@
  }
  $releaseFolder = [IO.Path]::GetDirectoryName($releaseLink)
  $release = [CairnReleaseLink]::FinalPath($releaseLink).Substring(4)
  if (-not [string]::Equals([IO.Path]::GetDirectoryName($release), $releaseFolder, [StringComparison]::OrdinalIgnoreCase) -or
      [IO.Path]::GetFileName($release) -cnotmatch '^cairn-[0-9a-f]{40}$') {
    throw ('the release link resolves to ' + $release)
  }`;
  const map = String.raw`$runArguments = @($programArguments | ForEach-Object {
  if ([string]::Equals($_, $releaseLink, [StringComparison]::OrdinalIgnoreCase)) { $release }
  elseif ($_.StartsWith($releaseLink + '\', [StringComparison]::OrdinalIgnoreCase)) { $release + $_.Substring($releaseLink.Length) }
  else { $_ }
})
$childArguments = ($runArguments | ForEach-Object { if ($_ -match '\s') { '"' + $_ + '"' } else { $_ } }) -join ' '`;
  return [
    `$releaseLink = ${quote(releaseLink)}`,
    "try {",
    ...resolve.split("\n"),
    "} catch {",
    note(`"cairn: ${name} release link is not a release folder, so the program was not started: $($_.Exception.Message)"`),
    "  exit 1",
    "}",
    ...map.split("\n"),
  ].filter((line) => line !== "");
}

export function windowsPairedLauncher(name: WindowsTaskName, launcherPath: string, spec: ServiceSpec, directories: readonly string[], accepted: WindowsExecutablePair) {
  const pair = spec.antigravityPaths!;
  const suffix = [...new Set([win32.dirname(pair.binary), win32.dirname(requireWindowsLauncher(pair))])].join(";");
  const args = spec.arguments.map(argument => /\s/u.test(argument) ? `"${argument}"` : argument).join(" ");
  return {
    setup: [
      WINDOWS_PAIR_MARKER,
      "$ErrorActionPreference = 'Stop'",
      fullLookupType,
      loadType(processType),
      lookupFunctions, evidenceFunctions, evidenceVariables(launcherPath), pairVariables(pair),
      // Restarts must use the identities accepted when this launcher was applied.
      `$acceptedIds = @{ binary = ${quote(accepted.binary.id)}; launcher = ${quote(accepted.launcher.id)} }`,
      `$env:PATH = ${quote(directories.join(";") + ";")} + $env:PATH + ${quote(";" + suffix)}`,
      `$env:${AGY_PATH_KEY} = $agyBinary`,
      `$env:${AGY_LAUNCHER_PATH_KEY} = $agyLauncher`,
      WINDOWS_BOOT_IDENTITY,
    ],
    spawn: [
      "$startId = [Guid]::NewGuid().ToString('D')",
      "$challenge = (Read-CairnEvidence 'challenge.json').challenge",
      "if ($challenge -isnot [string] -or $challenge.Length -lt 1 -or $challenge.Length -gt 256) { throw 'startup challenge unconfirmed' }",
      "$cwd = $PWD.ProviderPath",
      "$winners = @{}; $lookupOk = $false; $rejectedPath = $null",
      "try {",
      "  foreach ($role in @('binary', 'launcher')) {",
      "    $rejectedPath = if ($role -eq 'binary') { $agyBinary } else { $agyLauncher }",
      "    if ((Get-CairnExecutable $rejectedPath).id -cne $acceptedIds[$role]) { throw ('Antigravity executable changed: ' + $rejectedPath) }",
      "    $basename = [IO.Path]::GetFileName($rejectedPath)",
      "    $winner = [CairnExecutableLookup]::Resolve($basename, $cwd, $env:PATH)",
      "    if ($winner) { $winners[$role] = Get-CairnExecutable $winner }",
      "    if ($winners[$role].id -cne $acceptedIds[$role]) { throw ('Antigravity lookup rejected: ' + $rejectedPath) }",
      "  }",
      "  $rejectedPath = $null; $lookupOk = $true",
      "} finally {",
      "  Write-CairnEvidence 'lookup.json' @{ startId = $startId; challenge = $challenge; path = $env:PATH; paths = @{ binary = $agyBinary; launcher = $agyLauncher }; winners = $winners; verified = $lookupOk; rejectedPath = $rejectedPath }",
      "}",
      `$child = [CairnServiceChild]::Start($program, ${spec.releaseLink === undefined ? quote(args) : "$childArguments"}, $cwd, ${spec.logPath === undefined ? "$null" : "$serviceLog.Writer"})`,
      "try {",
      "  Write-CairnEvidence 'receipt.json' @{ startId = $startId; challenge = $challenge; launcherPid = $PID",
      `    taskName = ${quote(name)}; launcherPath = $PSCommandPath; launcherHash = (Get-FileHash -LiteralPath $PSCommandPath).Hash`,
      "    pid = $child.Id; processStartTime = $child.StartTime.ToUniversalTime().ToFileTimeUtc().ToString(); bootIdentity = $bootIdentity; sessionId = $child.SessionId }",
      "  $child.WaitForExit(); $exitCode = $child.ExitCode",
      "} finally { $child.Dispose() }",
    ],
  };
}

export function windowsStartupRead(name: WindowsTaskName, launcherPath: string, expected?: ServiceInspectionOptions["antigravity"]) {
  const matches = expected === undefined ? "$true"
    : expected.paths.launcher === undefined ? "$false" : `(
              [string]::Equals($lookup.paths.binary, ${quote(expected.paths.binary)}, [StringComparison]::OrdinalIgnoreCase) -and
              [string]::Equals($lookup.paths.launcher, ${quote(expected.paths.launcher)}, [StringComparison]::OrdinalIgnoreCase) -and
              [string]::Equals($lookup.path, ${quote(expected.path)}, [StringComparison]::OrdinalIgnoreCase))`;
  return {
    evidence: `$startupReceipt = $null; $antigravityMatches = $false; $lookupFailed = $null; $lookupRejectedPath = $null; $receipt = $null
    if ($launcher.Contains(${quote(WINDOWS_PAIR_MARKER)}) -and $task.Principal.RunLevel -eq 'Limited' -and
        $task.Principal.LogonType -eq 'Interactive' -and $task.Settings.Enabled) {
      try {
        ${loadFileType}
        ${evidenceVariables(launcherPath)}
        ${evidenceFunctions}
        $lookup = Read-CairnEvidence 'lookup.json'
        $challenge = (Read-CairnEvidence 'challenge.json').challenge
        if ($lookup.verified -eq $false -and $lookup.challenge -ceq $challenge) {
          $lookupFailed = $challenge; $lookupRejectedPath = $lookup.rejectedPath
        }
        if ($lookup.verified -eq $true -and $task.State -eq 'Running') { $receipt = Read-CairnEvidence 'receipt.json' }
      } catch { $receipt = $null }
    }`,
    member: `if ($null -ne $receipt) {
      try {
        if ($null -eq ('CairnServiceChild' -as [type])) { ${loadType(processType)}
        }
        ${WINDOWS_BOOT_IDENTITY}
        if ($lookup.startId -ceq $receipt.startId -and $lookup.challenge -ceq $receipt.challenge -and
            $challenge -ceq $receipt.challenge -and $receipt.bootIdentity -ceq $bootIdentity -and $receipt.sessionId -gt 0 -and
            $receipt.taskName -ceq ${quote(name)} -and $receipt.launcherPath -ieq ${quote(launcherPath)} -and
            $receipt.launcherHash -ceq (Get-FileHash -LiteralPath ${quote(launcherPath)}).Hash) {
          $child = Get-Process -Id $receipt.pid
          $parent = Get-Process -Id $receipt.launcherPid
          try {
            $identity = Get-CimInstance Win32_Process -Filter ('ProcessId = ' + $child.Id)
            if ($identity.ParentProcessId -eq $parent.Id -and $parent.SessionId -eq $child.SessionId -and $child.SessionId -eq $receipt.sessionId -and
                $child.StartTime.ToUniversalTime().ToFileTimeUtc().ToString() -ceq $receipt.processStartTime -and
                [CairnServiceChild]::InJob($parent, $jobHandle) -and [CairnServiceChild]::InJob($child, $jobHandle) -and
                (Read-CairnEvidence 'lookup.json').startId -ceq $receipt.startId) {
              $antigravityMatches = ${matches}
              $startupReceipt = $receipt
            }
          } finally { $parent.Dispose(); $child.Dispose() }
        }
      } catch { $startupReceipt = $null }
    }`,
  };
}

export function readStartupReceipt(value: unknown): ServiceStartupReceipt | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const { startId, challenge, taskName, launcherPath, pid, processStartTime, bootIdentity, sessionId } = value as Record<string, unknown>;
  if (typeof startId !== "string" || !/^[0-9a-f-]{36}$/u.test(startId)
    || typeof challenge !== "string" || challenge.length < 1 || challenge.length > 256
    || typeof taskName !== "string" || typeof launcherPath !== "string"
    || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0
    || typeof processStartTime !== "string" || !/^\d{16,20}$/u.test(processStartTime)
    || typeof bootIdentity !== "string" || !/^\d+\/.+Z$/u.test(bootIdentity)
    || typeof sessionId !== "number" || !Number.isSafeInteger(sessionId) || sessionId <= 0) return undefined;
  return { startId, challenge, taskName, launcherPath, pid, processStartTime, bootIdentity, sessionId };
}
