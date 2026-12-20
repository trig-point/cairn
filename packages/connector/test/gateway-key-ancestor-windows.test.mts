import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import { inspectNativeFile, isPrivateNativeReading, isSafeAncestorNativeReading, quote } from "@cairn/host-service";
import { GatewayKeyRecords } from "../src/model-gateway/key-records.ts";
import { powershellPrivacy } from "../src/model-gateway/windows-privacy.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { makePrivateFixtureDirectory, privateFixtureTest as test, profileScratchParent } from "./support/native-private-fixture.mts";

const execute = promisify(execFile);
const options = {
  timeout: CONNECTOR_TEST_HANG_CEILING_MS,
  skip: process.platform !== "win32" ? "Windows DACL access and inheritance are unavailable on POSIX" : false,
};

async function fixture(context: { after(callback: () => Promise<void>): void; diagnostic(message: string): void }) {
  const root = await makePrivateFixtureDirectory("cairn-key-ancestor-", profileScratchParent());
  context.diagnostic(`created private fixture: ${root}`);
  context.after(async () => {
    await rm(root, { recursive: true, force: true });
    assert.ok(!existsSync(root), `private fixture still present: ${root}`);
    context.diagnostic(`removed private fixture: ${root}`);
  });
  const ancestor = join(root, "opened");
  const privacy = powershellPrivacy();
  assert.equal(await privacy.makePrivateDirectory(ancestor), true);
  const directory = join(ancestor, "records");
  assert.equal(await privacy.makePrivateDirectory(directory), true);
  const records = new GatewayKeyRecords({ path: join(directory, "keys.json"), windowsPrivacy: privacy });
  return { ancestor, directory, records };
}

async function setForeignGrant(path: string, mask: number, inheritOnly: boolean, signal: AbortSignal): Promise<void> {
  const script = `$ErrorActionPreference = 'Stop'
$path = ${quote(path)}
$sid = [Security.Principal.SecurityIdentifier]::new('S-1-1-0')
$acl = [IO.Directory]::GetAccessControl($path)
$acl.PurgeAccessRules($sid)
$inherit = [Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [Security.AccessControl.InheritanceFlags]::ObjectInherit
$propagate = [Security.AccessControl.PropagationFlags]::${inheritOnly ? "InheritOnly" : "None"}
$acl.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($sid, [Security.AccessControl.FileSystemRights]${mask}, $inherit, $propagate, [Security.AccessControl.AccessControlType]::Allow))
[IO.Directory]::SetAccessControl($path, $acl)
$saved = [IO.Directory]::GetAccessControl($path)
$rules = @($saved.GetAccessRules($true, $true, [Security.Principal.SecurityIdentifier]) | Where-Object { $_.IdentityReference.Value -eq $sid.Value })
if ($rules.Count -ne 1) { throw 'the fixture must contain exactly one foreign grant' }
[Console]::Out.WriteLine((ConvertTo-Json -InputObject @{ mask = [int64]$rules[0].FileSystemRights; inheritance = [int]$rules[0].InheritanceFlags; propagation = [int]$rules[0].PropagationFlags; inherited = [bool]$rules[0].IsInherited; protected = [bool]$saved.AreAccessRulesProtected } -Compress))`;
  const result = await execute("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {
    windowsHide: true, timeout: CONNECTOR_TEST_HANG_CEILING_MS, signal,
  });
  assert.deepEqual(JSON.parse(result.stdout) as unknown, { mask: mask | 0x100000, inheritance: 3, propagation: inheritOnly ? 2 : 0, inherited: false, protected: true });
}

void test("records under the native user profile permit only adding foreign subdirectories on an opened ancestor", options, async context => {
  const { ancestor, records } = await fixture(context);
  await setForeignGrant(ancestor, 0x4, false, context.signal);
  const reading = await inspectNativeFile(ancestor, "directory");
  assert.equal(isSafeAncestorNativeReading(reading, ancestor), true);
  assert.equal(isPrivateNativeReading(reading, ancestor), false);
  await records.replace([]);
  assert.deepEqual(await records.read(), []);
});

void test("foreign Modify is ignored only while its ancestor grant is inherit-only", options, async context => {
  const { ancestor, directory, records } = await fixture(context);
  await setForeignGrant(ancestor, 0x1301bf, true, context.signal);
  const reading = await inspectNativeFile(ancestor, "directory");
  assert.equal(isSafeAncestorNativeReading(reading, ancestor), true);
  assert.equal(isPrivateNativeReading(reading, ancestor), false);
  await records.replace([]);
  assert.deepEqual(await records.read(), []);
  await setForeignGrant(ancestor, 0x1301bf, false, context.signal);
  assert.equal(isSafeAncestorNativeReading(await inspectNativeFile(ancestor, "directory"), ancestor), false);
  await assert.rejects(records.read(), { message: "gateway key record unreadable" });
  await assert.rejects(records.replace([]), { outcome: "confirmed-refused", message: "confirmed-refused: gateway key record staging at " + join(directory, "keys.json") });
});
