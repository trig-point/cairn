import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createWindowsConfigWriteOperations, inspectNativeFile, quote, runScript, withSharedPowerShell } from "@cairn/host-service";
import { memberFixture, memberRequest } from "./member-install-fixture.mts";
import { fakeUserEnvironment } from "./support/fake-user-environment.mts";
import { runMemberInstall } from "./support/isolated-install-commands.mts";
import { windowsMember } from "./support/windows-member-fixture.mts";

const windowsOnly = { skip: process.platform !== "win32" };
const otherAccount = "S-1-5-32-545";

async function readFolder(path: string) {
  const reading = await inspectNativeFile(path, "directory");
  assert.ok(reading.kind === "read" && reading.accessList !== undefined, JSON.stringify(reading));
  return { ...reading, accessList: reading.accessList };
}

async function withMemberFolder(body: (fixture: Awaited<ReturnType<typeof memberFolderFixture>>) => Promise<void>) {
  await withSharedPowerShell(async () => {
    const sandbox = await memberFixture("darwin");
    try { await body(await memberFolderFixture(sandbox)); } finally { await sandbox.close(); }
  });
}

async function memberFolderFixture(sandbox: Awaited<ReturnType<typeof memberFixture>>) {
  const windows = await windowsMember(sandbox);
  const localAppData = join(sandbox.root, "native-local-app-data");
  await mkdir(localAppData);
  const folder = join(localAppData, "Cairn");
  await mkdir(folder);
  // Member install refuses an elevated token before it creates this folder, so the folder it protects is owned by this
  // user. Under an elevated test process Windows makes Administrators the owner instead, so set the owner Cairn would see.
  const owned = await runScript(undefined, "member-folder-fixture-owner", `
& ([IO.Path]::Combine($env:SystemRoot, 'System32', 'icacls.exe')) ${quote(folder)} /setowner ('*' + [Security.Principal.WindowsIdentity]::GetCurrent().User.Value) | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Fixture owner change failed: $LASTEXITCODE" }
Emit @{ status = 'owned' }
`);
  assert.ok("answer" in owned, JSON.stringify(owned));
  const ownedFolder = await readFolder(folder);
  assert.equal(ownedFolder.owner, ownedFolder.user, "the fixture folder is not owned by this user");
  const reads: string[] = [];
  const context = {
    ...windows.context,
    environment: { ...windows.context.environment, LOCALAPPDATA: localAppData },
    userEnvironment: fakeUserEnvironment().change,
    member: { ...windows.context.member, windows: { ...windows.context.member!.windows,
      inspectNative: async (path: string, kind: "directory" | "file") => {
        if (path !== folder) return windows.context.member!.windows!.inspectNative!(path, kind);
        reads.push(path);
        return readFolder(path);
      },
    } },
  };
  sandbox.control.admission = { kind: "admitted", nodeId: "member-node" };
  return { folder, context, reads, output: sandbox.output, tasks: windows.scheduler.operations };
}

void test("Windows member install protects the Cairn folder with inheritable user-only FullControl", windowsOnly, async () => {
  await withMemberFolder(async ({ folder, context, output }) => {
    const before = await readFolder(folder);
    assert.equal(before.accessList.protected, false);
    assert.ok(before.accessList.entries.some((entry) => (entry.flags & 0x10) !== 0));
    const outcome = await runMemberInstall(memberRequest, context);
    assert.equal(outcome.status, "written", outcome.status === "refused" ? outcome.reason : "");
    const after = await readFolder(folder);
    assert.deepEqual(after.accessList, { present: true, protected: true,
      entries: [{ type: 0, flags: 0x03, sid: before.user, mask: 0x1f01ff }] });
    assert.deepEqual(output.filter((line) => line.includes(folder)), [`Protected Cairn folder: ${folder}`]);
  });
});

void test("Windows member repair checks an already private Cairn folder without changing it", windowsOnly, async () => {
  await withMemberFolder(async ({ folder, context, reads, output, tasks }) => {
    await createWindowsConfigWriteOperations().createPrivateDirectory(folder);
    const installed = await runMemberInstall(memberRequest, context);
    assert.equal(installed.status, "written", installed.status === "refused" ? installed.reason : "");
    const before = await readFolder(folder);
    assert.equal(before.accessList.protected, true);
    reads.length = 0;
    output.length = 0;
    const previousTasks = [...tasks];
    const repaired = await runMemberInstall({ role: "member", overwrite: true }, context);
    assert.equal(repaired.status, "written", repaired.status === "refused" ? repaired.reason : "");
    assert.deepEqual(reads, [folder]);
    assert.deepEqual(await readFolder(folder), before);
    assert.deepEqual(tasks, previousTasks);
    assert.equal(output.some((line) => line.includes(folder)), false);
  });
});

void test("Windows member install names and refuses a Cairn folder owned by another account", windowsOnly, async () => {
  await withMemberFolder(async ({ folder, context, tasks }) => {
    const before = await readFolder(folder);
    const inspect = context.member.windows.inspectNative;
    const outcome = await runMemberInstall(memberRequest, { ...context, member: { ...context.member, windows: { ...context.member.windows,
      inspectNative: async (path, kind) => {
        const reading = await inspect(path, kind);
        return path === folder && reading.kind === "read" ? { ...reading, owner: otherAccount, private: false } : reading;
      },
    } } });
    assert.equal(outcome.status, "refused");
    assert.ok(outcome.reason.includes(folder), outcome.reason);
    assert.match(outcome.reason, /owned by S-1-5-32-545/u);
    assert.deepEqual(await readFolder(folder), before);
    assert.deepEqual(tasks, []);
  });
});

void test("Windows member install names and preserves an explicit foreign grant on the Cairn folder", windowsOnly, async () => {
  await withMemberFolder(async ({ folder, context, tasks }) => {
    const grant = await runScript(undefined, "member-folder-fixture-grant", `
& ([IO.Path]::Combine($env:SystemRoot, 'System32', 'icacls.exe')) ${quote(folder)} /grant '*${otherAccount}:R' | Out-Null
if ($LASTEXITCODE -ne 0) { throw "Fixture grant failed: $LASTEXITCODE" }
Emit @{ status = 'granted' }
`);
    assert.ok("answer" in grant, JSON.stringify(grant));
    const before = await readFolder(folder);
    const outcome = await runMemberInstall(memberRequest, context);
    assert.equal(outcome.status, "refused");
    assert.ok(outcome.reason.includes(folder), outcome.reason);
    assert.match(outcome.reason, /explicit entry.*S-1-5-32-545/u);
    assert.deepEqual(await readFolder(folder), before);
    assert.deepEqual(tasks, []);
  });
});
