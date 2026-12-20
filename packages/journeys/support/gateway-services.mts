import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, rename, rm, writeFile } from "node:fs/promises";
import { readOptional } from "../../../test-support/gateway-install-fields.mts";
import { command, supervisorPowerShell as ps, type ReplicaPlatform } from "./gateway-supervisor.mts";

export { command, gatewaySupervisor, poll, type ReplicaPlatform } from "./gateway-supervisor.mts";

export async function protectPrivateDirectory(directory: string, signal: AbortSignal): Promise<void> {
  await ps(command, `$path=$env:CAIRN_JOURNEY_PRIVATE_DIRECTORY
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$acl=[Security.AccessControl.DirectorySecurity]::new()
$acl.SetOwner($sid)
$acl.SetAccessRuleProtection($true, $false)
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
if (([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) -ne 0) { throw 'Junction refused' }
[IO.Directory]::SetAccessControl($path, $acl)
$check=Get-Acl -LiteralPath $path
$rules=@($check.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if (!$check.AreAccessRulesProtected -or $check.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or $rules.Count -ne 1 -or
    $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].FileSystemRights -ne 'FullControl' -or $rules[0].AccessControlType -ne 'Allow' -or
    $rules[0].InheritanceFlags -ne [Security.AccessControl.InheritanceFlags]'ContainerInherit, ObjectInherit') { throw 'Private ACL not installed' }`, signal, { ...process.env, CAIRN_JOURNEY_PRIVATE_DIRECTORY: directory });
}

export async function replaceInstalled(path: string, text: string, platform: ReplicaPlatform, signal: AbortSignal, allowMissing = false): Promise<void> {
  signal.throwIfAborted();
  const present = await readOptional(path) !== undefined;
  assert.ok(present || allowMissing, "Gateway destination is missing");
  const temporary = path + ".journey-" + randomUUID();
  try {
    await writeFile(temporary, text, { mode: 0o600, flag: "wx", flush: true });
    signal.throwIfAborted();
    if (!present) await link(temporary, path);
    else if (platform === "win32") await ps(command, "[IO.File]::Replace($env:CAIRN_JOURNEY_STAGED, $env:CAIRN_JOURNEY_TARGET, [NullString]::Value)", signal,
      { ...process.env, CAIRN_JOURNEY_STAGED: temporary, CAIRN_JOURNEY_TARGET: path });
    else await rename(temporary, path);
  } finally { await rm(temporary, { force: true }); }
}

export async function installAgain(bin: string, role: "host" | "member", nodeId: string, env: NodeJS.ProcessEnv, signal: AbortSignal, launched?: () => void): Promise<void> {
  signal.throwIfAborted();
  await new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, [bin, "install", "--role", role, "--node-id", nodeId], { env, stdio: "ignore", signal, windowsHide: true });
    if (launched) child.once("spawn", launched);
    child.on("error", () => undefined);
    child.once("close", (code) => code === 0 && !signal.aborted ? resolve() : reject(new Error(`Ordinary ${role} install did not finish (exit ${code})`)));
  });
}

export async function verifyPrivateKey(path: string, signal: AbortSignal): Promise<void> {
  await ps(command, `$acl=Get-Acl -LiteralPath $env:CAIRN_JOURNEY_PRIVATE_KEY
$sid=[Security.Principal.WindowsIdentity]::GetCurrent().User
$rules=@($acl.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]))
if ($acl.GetOwner([Security.Principal.SecurityIdentifier]).Value -ne $sid.Value -or $rules.Count -ne 1 -or
    $rules[0].IdentityReference.Value -ne $sid.Value -or $rules[0].FileSystemRights -ne 'FullControl' -or
    $rules[0].AccessControlType -ne 'Allow') { throw 'Client key did not inherit the private ACL' }`, signal, { ...process.env, CAIRN_JOURNEY_PRIVATE_KEY: path });
}
