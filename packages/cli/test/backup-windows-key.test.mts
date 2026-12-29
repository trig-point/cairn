/*
 * CAI-2142 A4 and A7 on a real Windows host: `init` reads a scratch key's real DACL, refuses it with
 * a repair, the test runs exactly that repair, and `init` reads the descriptor again. Windows only;
 * elsewhere every case is skipped with that reason. The keys are throwaway ed25519 keys in the test's
 * own temporary directory; no private part is printed.
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { BACKUP_GITHUB_SSH_HOST } from "@cairn/contract/config";
import { runBackupInit, type InitDependencies } from "../src/backup/init.ts";
import { readWindowsFileDescriptor, withIsolatedPowerShell } from "@cairn/host-service";
import { withEmptyPath } from "../../../test-support/empty-path.mts";
import { makeSandbox, NODE_ID, REPOSITORY, type Sandbox } from "./support/backup-sandbox.mts";

const WINDOWS_ONLY = process.platform === "win32" ? false : "Windows only: reads real Windows access control lists (run on a Windows host)";
const options = { timeout: 120_000, skip: WINDOWS_ONLY };
const SYSTEM32_KEYGEN = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh-keygen.exe");

function dependencies(sandbox: Sandbox, lines: string[]): InitDependencies {
  return {
    environment: {
      PATH: process.env.PATH,
      HOME: sandbox.home,
      XDG_CONFIG_HOME: sandbox.configHome,
      XDG_STATE_HOME: sandbox.stateHome,
      AIDB_ROOT: sandbox.aidbRoot,
      CAIRN_CORPUS_WRITE_LOCK_DB: sandbox.writeLockStore,
      CAIRN_DB_PATH: sandbox.appStore,
      CAIRN_BACKUP_LOCAL_REMOTE: sandbox.remote,
    },
    platform: "win32",
    readNodeIdentity: () => Promise.resolve({ nodeId: NODE_ID, canonicalNodeId: NODE_ID }),
    knownHostsSource: () => Promise.resolve(`${BACKUP_GITHUB_SSH_HOST} ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl\n`),
    classifyVisibility: () => Promise.resolve("private"),
    keyHasNoPassphrase: () => assert.fail("the POSIX passphrase check does not run on Windows"),
    scheduleAfter: () => () => undefined,
    print: (line) => lines.push(line),
  };
}

async function init(sandbox: Sandbox, keyPath: string): Promise<string | undefined> {
  const lines: string[] = [];
  const outcome = await runBackupInit({ kind: "setup", role: "canonical", repository: REPOSITORY, sshKeyPath: keyPath, intervalSeconds: 60 }, dependencies(sandbox, lines));
  return outcome.exitCode === 0 ? undefined : (outcome.refusal ?? lines.join("\n"));
}

function makeKey(directory: string, name: string, passphrase = ""): string {
  const path = join(directory, name);
  execFileSync(SYSTEM32_KEYGEN, ["-q", "-t", "ed25519", "-N", passphrase, "-C", "cai-2142-acl-smoke", "-f", path], { windowsHide: true });
  return path;
}

function icacls(...argumentList: string[]): void {
  execFileSync("icacls", argumentList, { windowsHide: true, stdio: "ignore" });
}

/** A copy takes its DACL from the folder it lands in; the key ssh-keygen writes carries its own protected DACL. */
async function copyKeyInto(folder: string, sandbox: Sandbox, name: string): Promise<string> {
  const path = join(folder, name);
  await copyFile(makeKey(join(sandbox.root, "keys"), `${name}-source`), path);
  icacls(path, "/setowner", `*${currentUserSid()}`);
  return path;
}


/** Runs each `icacls ...` command a refusal printed, exactly as printed, and nothing else. */
function runPrintedRepair(refusal: string): string[] {
  const repair = refusal.slice(refusal.indexOf("; repair: ") + "; repair: ".length).replace(/^in an elevated shell, /u, "").replace(/, then run init again$/u, "");
  const commands = repair.split(/, then | and /u);
  for (const command of commands) {
    assert.match(command, /^icacls "[^"]+"( \/[a-z:]+( "\*S-[0-9-]+(:[FR])?"| M)?)+$/u, `only icacls repairs are run: ${command}`);
    const [, path = "", rest = ""] = /^icacls "([^"]+)" (.*)$/u.exec(command) ?? [];
    icacls(path, ...(rest.match(/\/[a-z:]+|"[^"]+"|\bM$/gu) ?? []).map((part) => part.replaceAll("\"", "")));
  }
  return commands;
}

const currentUserSid = (): string =>
  execFileSync("powershell.exe", ["-NoProfile", "-Command", "[Security.Principal.WindowsIdentity]::GetCurrent().User.Value"], { encoding: "utf8", windowsHide: true }).trim();


/** Whether this token is at least High integrity, which it needs to give a file a High label. */
const highIntegrity = (): boolean => {
  const groups = execFileSync(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "whoami.exe"), ["/groups"], { encoding: "utf8", windowsHide: true });
  return /Mandatory Label\\(High|System) Mandatory Level/u.test(groups);
};



/** Writes a DACL (information 4) or a label (0x10) from SDDL through SetFileSecurityW, keeping every entry as given. */
function setAccessList(path: string, sddl: string, information = 4): void {
  const script = [
    `Add-Type -TypeDefinition 'using System.Runtime.InteropServices; public static class CairnAccessList2142 { [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)] public static extern bool SetFileSecurityW(string name, int information, byte[] descriptor); }'`,
    `$descriptor = [Security.AccessControl.RawSecurityDescriptor]::new('${sddl}')`,
    "$bytes = New-Object byte[] $descriptor.BinaryLength; $descriptor.GetBinaryForm($bytes, 0)",
    `if (-not [CairnAccessList2142]::SetFileSecurityW('${path}', ${String(information)}, $bytes)) { throw (New-Object ComponentModel.Win32Exception([Runtime.InteropServices.Marshal]::GetLastWin32Error())) }`,
  ].join("\n");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], { windowsHide: true });
}

const unproven = (key: string, position: number, named: string, repair: string): string =>
  `ssh-key-acl-unproven entry ${String(position)} on "${key}" (${named}) is not a plain allow that applies to the key, so the key is not proven readable for the job's task; repair: ${repair}`;
const resetRepair = (key: string, user: string): string => `icacls "${key}" /reset, then icacls "${key}" /inheritance:r /grant:r "*${user}:F"`;

void test("A4: an explicit Users grant is refused with /remove:g, and after that repair init rereads the descriptor and accepts", options, async () => {
  const sandbox = await makeSandbox();
  const key = makeKey(join(sandbox.root, "keys"), "explicit");
  icacls(key, "/inheritance:r", "/grant:r", `*${currentUserSid()}:F`);
  icacls(key, "/grant", "*S-1-5-32-545:(R)");

  const refusal = (await init(sandbox, key)) ?? assert.fail("a Users grant must be refused");
  assert.match(refusal, /^ssh-key-acl-grant S-1-5-32-545 /u);
  assert.deepEqual(runPrintedRepair(refusal), [`icacls "${key}" /remove:g "*S-1-5-32-545"`]);

  assert.equal(await init(sandbox, key), undefined);
});

void test("A4: an inherited Users grant is refused with the inheritance repair, and after it init accepts", options, async () => {
  const sandbox = await makeSandbox();
  const folder = join(sandbox.root, "inheriting");
  await mkdir(folder);
  icacls(folder, "/grant", "*S-1-5-32-545:(OI)(CI)(R)");
  const key = await copyKeyInto(folder, sandbox, "inherited");

  const refusal = (await init(sandbox, key)) ?? assert.fail("an inherited grant must be refused");
  assert.match(refusal, /^ssh-key-acl-grant S-1-5-\d+[-0-9]* has an allow entry on .* by inheritance; repair: icacls .* \/inheritance:r \/grant:r /u);
  runPrintedRepair(refusal);

  assert.equal(await init(sandbox, key), undefined);
});

void test("a key only Administrators and SYSTEM can read is refused however elevated the shell running init is, and after the repair init accepts", options, async () => {
  const sandbox = await makeSandbox();
  const user = currentUserSid();
  const key = makeKey(join(sandbox.root, "keys"), "administrators-only");
  icacls(key, "/inheritance:r", "/grant:r", "*S-1-5-32-544:F", "*S-1-5-18:F");
  icacls(key, "/remove:g", `*${user}`);

  const refusal = (await init(sandbox, key)) ?? assert.fail("a key the user reads only through Administrators must be refused");
  assert.equal(refusal, `ssh-key-acl-no-user-read no entry lets this user read "${key}"; repair: icacls "${key}" /inheritance:r /grant:r "*${user}:F"`);
  runPrintedRepair(refusal);

  assert.equal(await init(sandbox, key), undefined);
});

void test("a key granting this user read data only, with Administrators at full control, is refused with the read grant repair in either token, and after it init accepts", options, async (context) => {
  const sandbox = await makeSandbox();
  const user = currentUserSid();
  const key = makeKey(join(sandbox.root, "keys"), "read-data-only");
  context.after(() => icacls(key, "/grant:r", `*${user}:F`));
  icacls(key, "/inheritance:r", "/grant:r", `*${user}:(RD)`);

  const refusal = (await init(sandbox, key)) ?? assert.fail("a user grant short of the generic read set must be refused");
  assert.match(refusal, new RegExp(`^ssh-key-unusable "[^"]+" grants this user only part of what a read open asks for \\(0x[0-9a-f]+ of 0x120089\\), and the job's task cannot take the rest from Administrators; repair: icacls "[^"]+" /grant:r "\\*${user}:R", then run init again$`, "u"));
  runPrintedRepair(refusal);

  assert.equal(await init(sandbox, key), undefined);
});

void test("A7: a deny naming this user is refused as not proven readable with the reset repair; after it init accepts", options, async () => {
  const sandbox = await makeSandbox();
  const user = currentUserSid();
  const key = makeKey(join(sandbox.root, "keys"), "denied-user");
  icacls(key, "/inheritance:r", "/grant:r", `*${user}:F`);
  icacls(key, "/deny", `*${user}:(R)`);

  const refusal = (await init(sandbox, key)) ?? assert.fail("a deny on the user must be refused");
  assert.equal(refusal, unproven(key, 1, `ACE type 0x1, flags 0x0, ${user}`, resetRepair(key, user)));
  runPrintedRepair(refusal);

  assert.equal(await init(sandbox, key), undefined);
});

const HIGH_TOKEN_ONLY = WINDOWS_ONLY || (highIntegrity() ? false : "a Medium token cannot give a file a High label; the scheduled-task probe covers the Medium side");

void test("a High no-read-up label over this user's full control is refused as not proven readable, though this High token reads the key; after the elevated relabel init accepts", { ...options, skip: HIGH_TOKEN_ONLY }, async () => {
  const sandbox = await makeSandbox();
  const user = currentUserSid();
  const key = makeKey(join(sandbox.root, "keys"), "high-label");
  icacls(key, "/inheritance:r", "/grant:r", `*${user}:F`);
  setAccessList(key, "S:(ML;;NR;;;HI)", 0x10);
  const built = await readWindowsFileDescriptor(key);
  assert.ok(built.kind === "read", JSON.stringify(built));
  assert.deepEqual(built.descriptor.label, [{ type: 0x11, flags: 0, sid: "S-1-16-12288", mask: 0x2 }]);
  assert.equal(built.descriptor.readable, true, "a High token reads a High no-read-up key");

  const refusal = (await init(sandbox, key)) ?? assert.fail("a High label must be refused before any load");
  assert.equal(refusal, `ssh-key-acl-unproven mandatory label on "${key}" (ACE type 0x11, flags 0x0, S-1-16-12288, policy 0x2) is not one label at or below medium integrity, so the key is not proven readable for the job's task; repair: in an elevated shell, icacls "${key}" /setintegritylevel M`);
  assert.deepEqual(runPrintedRepair(refusal), [`icacls "${key}" /setintegritylevel M`]);

  const relabelled = await readWindowsFileDescriptor(key);
  assert.deepEqual(relabelled.kind === "read" ? relabelled.descriptor.label : relabelled, [{ type: 0x11, flags: 0, sid: "S-1-16-8192", mask: 0x1 }]);
  assert.equal(await init(sandbox, key), undefined);
});

void test("A7: a passphrase-protected key is refused as needing a passphrase, again after an ACL repair, until a key without one is given", options, async () => {
  const sandbox = await makeSandbox();
  const user = currentUserSid();
  const locked = makeKey(join(sandbox.root, "keys"), "locked", "throwaway passphrase");
  icacls(locked, "/inheritance:r", "/grant:r", `*${user}:F`);

  const refusal = (await init(sandbox, locked)) ?? assert.fail("a passphrase key must be refused");
  assert.match(refusal, /^ssh-key-unusable .*; the key needs a passphrase and the job has no agent; repair: point init at a key without a passphrase/u);
  icacls(locked, "/inheritance:r", "/grant:r", `*${user}:F`);
  assert.match((await init(sandbox, locked)) ?? "", /the key needs a passphrase/u, "an ACL change does not repair a passphrase");

  const open = makeKey(join(sandbox.root, "keys"), "open");
  icacls(open, "/inheritance:r", "/grant:r", `*${user}:F`);
  assert.equal(await init(sandbox, open), undefined);
});

void test("the key descriptor is read through the System32 Windows PowerShell even when PATH names no folder that holds it", options, async (context) => {
  const sandbox = await makeSandbox();
  const key = makeKey(join(sandbox.root, "keys"), "empty-path");
  await withEmptyPath(context);
  const reading = await withIsolatedPowerShell(() => readWindowsFileDescriptor(key));
  assert.equal(reading.kind, "read", JSON.stringify(reading));
});
