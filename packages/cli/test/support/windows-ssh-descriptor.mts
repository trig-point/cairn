import { execFile } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
export const windowsTool = (name: string): string => join(process.env["SystemRoot"] ?? "C:\\Windows", "System32", name);
const ADMINISTRATORS = "S-1-5-32-544";
const SYSTEM = "S-1-5-18";
const aliases = new Map([["SY", SYSTEM], ["BA", ADMINISTRATORS], ["WD", "S-1-1-0"]]);

export type Entry = { type: string; flags: string; mask: string; sid: string };
export type Descriptor = { owner: string; inheritedFlag: boolean; protectedFlag: boolean; entries: Entry[]; labels: Entry[] };
export type TokenFacts = { user: string; integrity: string[]; administrators: string | undefined };

const reader = String.raw`
Add-Type -Namespace Cairn -Name Sd -MemberDefinition @'
[DllImport("advapi32.dll", CharSet=CharSet.Unicode)] public static extern uint GetNamedSecurityInfo(string name, int type, uint info, out IntPtr owner, out IntPtr group, out IntPtr dacl, out IntPtr sacl, out IntPtr sd);
[DllImport("advapi32.dll", CharSet=CharSet.Unicode)] public static extern bool ConvertSecurityDescriptorToStringSecurityDescriptor(IntPtr sd, uint revision, uint info, out IntPtr text, out uint length);
'@
function Read-Sddl([string]$path) {
  $owner = [IntPtr]::Zero; $group = [IntPtr]::Zero; $dacl = [IntPtr]::Zero; $sacl = [IntPtr]::Zero; $sd = [IntPtr]::Zero; $text = [IntPtr]::Zero; $length = 0
  if ([Cairn.Sd]::GetNamedSecurityInfo($path, 1, 0x15, [ref]$owner, [ref]$group, [ref]$dacl, [ref]$sacl, [ref]$sd) -ne 0) { throw "GetNamedSecurityInfo failed: $path" }
  if (-not [Cairn.Sd]::ConvertSecurityDescriptorToStringSecurityDescriptor($sd, 1, 0x15, [ref]$text, [ref]$length)) { throw "ConvertSecurityDescriptor failed: $path" }
  [Runtime.InteropServices.Marshal]::PtrToStringUni($text)
}
`;

function parseEntries(text: string): Entry[] {
  return [...text.matchAll(/\(([^)]*)\)/gu)].map((match) => {
    const [type = "", flags = "", mask = "", , , sid = ""] = match[1]!.split(";");
    return { type, flags, mask, sid: aliases.get(sid) ?? sid };
  });
}

/** Owner, DACL entries and mandatory label from a security descriptor string (owner, DACL and label sections only). */
export function parseDescriptor(sddl: string): Descriptor {
  const owner = /O:([^:]+?)(?=[GDS]:|$)/u.exec(sddl)?.[1] ?? "";
  const dacl = /D:(.*?)(?=S:|$)/u.exec(sddl)?.[1] ?? "";
  const label = /S:(.*)$/u.exec(sddl)?.[1] ?? "";
  const header = /^[A-Z]*/u.exec(dacl)?.[0] ?? "";
  return { owner: aliases.get(owner) ?? owner, inheritedFlag: header.includes("AI"), protectedFlag: header.includes("P"), entries: parseEntries(dacl), labels: parseEntries(label) };
}

async function powershell(script: string, directory: string, name: string): Promise<string> {
  const file = join(directory, name);
  await writeFile(file, script, "utf8");
  return (await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", file], { encoding: "utf8", windowsHide: true })).stdout.trim();
}

export async function readDescriptor(path: string, scripts: string): Promise<Descriptor> {
  return parseDescriptor(await powershell(`${reader}\nRead-Sddl '${path.replaceAll("'", "''")}'`, scripts, "read-descriptor.ps1"));
}

/** The calling process's token as `whoami` reports it: user SID, integrity label and the Administrators group attribute. */
export async function tokenFacts(): Promise<TokenFacts> {
  const csv = (text: string) => text.trim().split(/\r?\n/u).map((line) => line.split('","').map((cell) => cell.replace(/^"|"$/gu, "")));
  const user = csv((await run(windowsTool("whoami.exe"), ["/user", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true })).stdout)[0]![1]!;
  const groups = csv((await run(windowsTool("whoami.exe"), ["/groups", "/fo", "csv", "/nh"], { encoding: "utf8", windowsHide: true })).stdout);
  return { user, integrity: groups.filter((row) => row[0]!.startsWith("Mandatory Label")).map((row) => row[2]!), administrators: groups.find((row) => row[2] === ADMINISTRATORS)?.[3] };
}

/** Creates the fixture from an elevated token: owner Administrators set at creation, inheritance on, three inherited entries. Returns the token the creator ran in. */
export async function createElevatedSshFixture(root: string, scripts: string): Promise<{ creator: TokenFacts; ssh: string; knownHosts: string }> {
  const ssh = join(root, ".ssh");
  const trustFile = join(ssh, "known_hosts");
  const manifest = join(scripts, "creator.json");
  const quoted = (path: string) => `'${path.replaceAll("'", "''")}'`;
  await mkdir(scripts, { recursive: true });
  const failure = join(scripts, "creator-error.txt");
  const creation = String.raw`
$ErrorActionPreference = 'Stop'
trap { [IO.File]::WriteAllText(${quoted(failure)}, ($_ | Out-String)); exit 1 }
$user = [Security.Principal.WindowsIdentity]::GetCurrent().User
$system = [Security.Principal.SecurityIdentifier]::new('S-1-5-18')
$administrators = [Security.Principal.SecurityIdentifier]::new('S-1-5-32-544')
$rootSecurity = [Security.AccessControl.DirectorySecurity]::new()
$rootSecurity.SetAccessRuleProtection($true, $false)
foreach ($sid in @($user, $system, $administrators)) {
  $rootSecurity.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
}
[void][IO.Directory]::CreateDirectory(${quoted(root)}, $rootSecurity)
Add-Type -Namespace Cairn -Name Create -MemberDefinition @'
[StructLayout(LayoutKind.Sequential)] public struct Attributes { public int Length; public IntPtr Descriptor; public int Inherit; }
[DllImport("advapi32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool ConvertStringSecurityDescriptorToSecurityDescriptor(string text, uint revision, out IntPtr descriptor, out uint length);
[DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern bool CreateDirectoryW(string path, ref Attributes attributes);
[DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)] static extern IntPtr CreateFileW(string path, uint access, uint share, ref Attributes attributes, uint disposition, uint flags, IntPtr template);
[DllImport("kernel32.dll")] static extern bool CloseHandle(IntPtr handle);
static Attributes Owned() {
  IntPtr descriptor; uint length;
  if (!ConvertStringSecurityDescriptorToSecurityDescriptor("O:BA", 1, out descriptor, out length)) throw new System.ComponentModel.Win32Exception();
  return new Attributes { Length = Marshal.SizeOf(typeof(Attributes)), Descriptor = descriptor, Inherit = 0 };
}
public static void Directory(string path) { var a = Owned(); if (!CreateDirectoryW(path, ref a)) throw new System.ComponentModel.Win32Exception(); }
public static void Leaf(string path) { var a = Owned(); var h = CreateFileW(path, 0x40000000, 1, ref a, 1, 0x80, IntPtr.Zero); if (h == (IntPtr)(-1)) throw new System.ComponentModel.Win32Exception(); CloseHandle(h); }
'@
# The creation descriptor names the owner and has no DACL, so the parent's inheritable entries apply.
[Cairn.Create]::Directory(${quoted(ssh)})
[Cairn.Create]::Leaf(${quoted(trustFile)})
$groups = (& (Join-Path $env:SystemRoot 'System32/whoami.exe') /groups /fo csv /nh) -join [char]10
$userText = (& (Join-Path $env:SystemRoot 'System32/whoami.exe') /user /fo csv /nh) -join [char]10
[IO.File]::WriteAllText(${quoted(manifest)}, (@{ user = $userText; groups = $groups } | ConvertTo-Json), [Text.UTF8Encoding]::new($false))
`;
  const file = join(scripts, "create-fixture.ps1");
  await writeFile(file, creation, "utf8");
  await rm(manifest, { force: true });
  // Start-Process -Verb RunAs raises the token only when UAC allows it without a person; the manifest is the proof the child ran.
  await run("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `Start-Process -FilePath powershell.exe -Verb RunAs -Wait -WindowStyle Hidden -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File',${quoted(file)}`], { encoding: "utf8", windowsHide: true });
  const written = JSON.parse(await readFile(manifest, "utf8").catch(() => "{}")) as { user?: string; groups?: string };
  if (written.user === undefined || written.groups === undefined) throw new Error(`BLOCKED: the elevated fixture creator did not run: ${await readFile(failure, "utf8").catch(() => "no error file")}`);
  const rows = written.groups.trim().split(/\r?\n/u).map((line) => line.split('","').map((cell) => cell.replace(/^"|"$/gu, "")));
  return { creator: {
    user: written.user.trim().split('","')[1]!.replace(/"$/u, ""),
    integrity: rows.filter((row) => row[0]!.startsWith("Mandatory Label")).map((row) => row[2]!),
    administrators: rows.find((row) => row[2] === ADMINISTRATORS)?.[3],
  }, ssh, knownHosts: trustFile };
}
