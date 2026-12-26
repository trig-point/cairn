import {
  createWindowsConfigWriteOperations,
  ownerIsThisAccount,
  quote,
  readWindowsFileDescriptor,
  runScript,
  withWindowsScriptSignal,
  type KeyDescriptorReading,
  type ToolRunner,
} from "@cairn/host-service";
import { currentWindowsScriptSignal } from "@cairn/host-service/windows-powershell";

/** Besides this user, the only accounts a private file may grant anything to: SYSTEM and Administrators. */
const TRUSTED_SIDS = ["S-1-5-18", "S-1-5-32-544"];
const ACCESS_ALLOWED_ACE = 0;
const ACCESS_DENIED_ACE = 1;
const DIRECTORY_OPERATION = "gateway-route-directory";

/** The Windows half of the gateway's owner-only rule, where POSIX modes do not exist. */
export type WindowsPrivacy = Readonly<{
  /** Whether the file's owner counts as this account (`ownerIsThisAccount`) and its DACL allows no other account but SYSTEM and Administrators. */
  fileIsPrivate(path: string): Promise<boolean>;
  /** The same check for a caller to which "could not be read" is not "open to another account". */
  filePrivacy?(path: string): Promise<"private" | "open" | "unread">;
  /** Creates a new file owned by this user with a protected DACL naming this user alone, read back before `text` is written. */
  writePrivateFile(path: string, text: string): Promise<boolean>;
  /** Creates the directory if needed and gives it a protected DACL naming this user alone, read back to verify. */
  makePrivateDirectory(path: string): Promise<boolean>;
}>;

/**
 * Judges a descriptor read through GetFileSecurityW. A null DACL grants everyone everything, and an
 * entry type other than plain allow or deny (a conditional or callback entry) is refused unread.
 */
export function judgePrivateFile(reading: KeyDescriptorReading): boolean {
  if (reading.kind !== "read") return false;
  const descriptor = reading.descriptor;
  if (!ownerIsThisAccount(descriptor) || !descriptor.daclPresent || descriptor.daclNull || !descriptor.readable) return false;
  return descriptor.entries.every((entry) => entry.type === ACCESS_DENIED_ACE
    || (entry.type === ACCESS_ALLOWED_ACE && (entry.sid === descriptor.user || TRUSTED_SIDS.includes(entry.sid))));
}

/** "unread" is a check that failed or an account that may not open the file, which proves nothing about the list. */
async function readFilePrivacy(path: string, runTool: ToolRunner | undefined): Promise<"private" | "open" | "unread"> {
  try {
    const reading = await readWindowsFileDescriptor(path, runTool, true);
    if (reading.kind === "unreadable" || reading.kind === "read" && !reading.descriptor.readable) return "unread";
    return judgePrivateFile(reading) ? "private" : "open";
  } catch {
    return "unread";
  }
}

/** Uses SetAccessControl because Set-Acl requires privileges a Limited connector lacks. */
export function privateDirectoryScript(path: string): string {
  return `function Test-PrivateDirectoryAcl($read, $user) {
  $rules = @($read.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
  $owner = $read.GetOwner([Security.Principal.SecurityIdentifier]).Value
  return ($read.AreAccessRulesProtected -and $owner -eq $user.Value -and $rules.Count -eq 1 -and
    $rules[0].IdentityReference.Value -eq $user.Value -and !$rules[0].IsInherited -and
    $rules[0].AccessControlType -eq 'Allow' -and $rules[0].FileSystemRights -eq 'FullControl' -and
    $rules[0].InheritanceFlags -eq [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit' -and
    $rules[0].PropagationFlags -eq [Security.AccessControl.PropagationFlags]::None)
}
$step = 'create'
$path = ${quote(path)}
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$acl = [Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($user)
$acl.SetAccessRuleProtection($true, $false)
$inherit = [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit'
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($user, [Security.AccessControl.FileSystemRights]::FullControl, $inherit, [Security.AccessControl.PropagationFlags]::None, [Security.AccessControl.AccessControlType]::Allow))
$missing = [Collections.Generic.Stack[string]]::new()
$parent = $path
while (![IO.Directory]::Exists($parent)) {
  $missing.Push($parent)
  $parent = [IO.Path]::GetDirectoryName($parent)
  if ([string]::IsNullOrEmpty($parent)) { throw 'the route directory has no existing parent' }
}
$ancestor = $parent
while (![string]::IsNullOrEmpty($ancestor)) {
  if (([IO.File]::GetAttributes($ancestor) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'the route directory has a reparse ancestor' }
  $ancestor = [IO.Path]::GetDirectoryName($ancestor)
}
while ($missing.Count -gt 0) { [IO.Directory]::CreateDirectory($missing.Pop(), $acl) | Out-Null }
$attributes = [IO.File]::GetAttributes($path)
if (($attributes -band [IO.FileAttributes]::ReparsePoint) -ne 0 -or ($attributes -band [IO.FileAttributes]::Directory) -eq 0) { throw 'the route directory is not a real directory' }
$step = 'protect'
if (!(Test-PrivateDirectoryAcl (Get-Acl -LiteralPath $path) $user)) { throw 'the route directory is not private' }
[IO.Directory]::SetAccessControl($path, $acl)
$step = 'verify'
$private = Test-PrivateDirectoryAcl (Get-Acl -LiteralPath $path) $user
Emit @{ status = 'private'; private = [bool]$private }
`;
}

/** Gateway key access stays independent of the shared queue for pane operations. */
export function powershellPrivacy(runTool?: ToolRunner): WindowsPrivacy {
  const check = <Result>(work: () => Promise<Result>): Promise<Result> =>
    runTool === undefined && currentWindowsScriptSignal() === undefined
      ? withWindowsScriptSignal(AbortSignal.timeout(60_000), work) : work();
  return {
    filePrivacy: async (path) => await check(() => readFilePrivacy(path, runTool)),
    fileIsPrivate: async (path) => await check(() => readFilePrivacy(path, runTool)) === "private",
    makePrivateDirectory: async (path) => {
      const outcome = await check(() => runScript(runTool, DIRECTORY_OPERATION, privateDirectoryScript(path), undefined, [], undefined, true));
      return "answer" in outcome && !("failure" in outcome) && outcome.answer.status === "private" && outcome.answer.private === true;
    },
    writePrivateFile: async (path, text) => {
      try {
        await check(() => createWindowsConfigWriteOperations(undefined, {}, true).writeNewFile(path, text));
        return true;
      } catch {
        return false;
      }
    },
  };
}
