import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { readAnswer, toolRun } from "@cairn/host-service/native-file/testing";
import { inspectNativeFile, type NativeFileReading, type NativeFileRequest } from "../src/native-file.ts";
import { protectedAccessEntries } from "../src/private-directory.ts";
import { createProfileStoragePrivacy } from "../src/profile-storage-privacy.ts";
import { quote, runScript, withSharedPowerShell } from "../src/windows-powershell.ts";

const windowsOnly = { skip: process.platform === "win32" ? false : "needs Windows access lists and PowerShell" };
const USERS = "S-1-5-32-545";
const ADMINISTRATORS = "S-1-5-32-544";
// A deny entry for an account this user does not belong to, so cleanup can still delete the file.
const ANONYMOUS = "S-1-5-7";

async function powershell(step: string, body: string): Promise<Record<string, unknown>> {
  const outcome = await runScript(undefined, "profile-privacy-fixture", body);
  if ("failure" in outcome) throw new Error(`${step}: ${outcome.failure.message}`);
  return outcome.answer;
}

async function icacls(path: string, ...argumentList: string[]): Promise<void> {
  await powershell(`icacls ${argumentList.join(" ")}`, `$output = & icacls.exe ${[path, ...argumentList].map(quote).join(" ")} 2>&1 | Out-String
if ($LASTEXITCODE -ne 0) { Emit @{ status = 'failed'; step = 'icacls'; message = $output }; exit 1 }
Emit @{ status = 'done' }`);
}

async function privateFolder(context: TestContext): Promise<string> {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-profile-privacy-")));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  const folder = join(scratch, "store");
  await createProfileStoragePrivacy().createPrivateDirectory(folder);
  return folder;
}

function answering(readings: (requests: readonly NativeFileRequest[]) => readonly NativeFileReading[]) {
  const batches: (readonly NativeFileRequest[])[] = [];
  const privacy = createProfileStoragePrivacy({ inspect: (requests) => { batches.push(requests); return Promise.resolve(readings(requests)); } });
  return { privacy, batches };
}

function parsed(answer: Record<string, unknown>): Promise<NativeFileReading> {
  return inspectNativeFile(String(answer.realPath), "file", { platform: "win32", runTool: () => Promise.resolve(toolRun(answer)) });
}

void test("judgments asked for together share one inspection and answer each path", async () => {
  const user = "S-1-5-21-1";
  const own = await parsed(readAnswer({ owner: user, user, realPath: "C:\\store\\approved.json" }));
  const { privacy, batches } = answering((requests) => requests.map((request) => request.path === "C:\\store\\approved.json" ? own : { kind: "unreadable", reason: "fixture" }));
  const answers = await Promise.all([privacy.judge("C:\\store\\approved.json", "file"), privacy.judge("C:\\store", "directory"),
    privacy.judge("C:\\store\\approved.json", "file", { dev: 1n, ino: 0x1_0000_0002n })]);
  assert.deepEqual(answers, [true, false, true]);
  assert.deepEqual(batches, [[{ path: "C:\\store\\approved.json", kind: "file" }, { path: "C:\\store", kind: "directory" }, { path: "C:\\store\\approved.json", kind: "file" }]]);
  assert.equal(await privacy.judge("C:\\store\\approved.json", "file", { dev: 1n, ino: 0x1_0000_0003n }), false);
  assert.equal(batches.length, 2);
});

void test("an Administrators owner read by a process that is not elevated, or a misread or failed inspection, is never private", async () => {
  const user = "S-1-5-21-1";
  const administratorOwned = await parsed(readAnswer({ owner: ADMINISTRATORS, user, realPath: "C:\\store\\approved.json" }));
  assert.equal(administratorOwned.kind, "read");
  for (const readings of [[administratorOwned], [], [{ kind: "unreadable", reason: "fixture" } as const]]) {
    assert.equal(await answering(() => readings).privacy.judge("C:\\store\\approved.json", "file"), false);
  }
  const failing = createProfileStoragePrivacy({ inspect: () => Promise.reject(new Error("helper died")) });
  assert.equal(await failing.judge("C:\\store\\approved.json", "file"), false);
});

void test("creating a private directory refuses an existing path and leaves it unprotected", async (context) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-profile-create-")));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  const protectedPaths: string[] = [];
  const privacy = createProfileStoragePrivacy({ protect: (path) => { protectedPaths.push(path); return Promise.resolve(); } });
  await mkdir(join(scratch, "existing"));
  await writeFile(join(scratch, "existing", "kept"), "kept");
  await assert.rejects(privacy.createPrivateDirectory(join(scratch, "existing")), { code: "EEXIST" });
  await assert.rejects(privacy.createPrivateDirectory(join(scratch, "absent", "leaf")), { code: "ENOENT" });
  await privacy.createPrivateDirectory(join(scratch, "created"));
  assert.deepEqual(protectedPaths, [join(scratch, "created")]);
  assert.deepEqual(await readdir(join(scratch, "existing")), ["kept"]);
});

void test("a directory whose protection fails is removed and the failure propagates", async (context) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), "cairn-profile-protect-")));
  context.after(() => rm(scratch, { recursive: true, force: true }));
  const privacy = createProfileStoragePrivacy({ protect: () => Promise.reject(new Error("protect timed out")) });
  await assert.rejects(privacy.createPrivateDirectory(join(scratch, "store")), { message: "protect timed out" });
  assert.deepEqual(await readdir(scratch), []);
});

void test("a created directory is protected for this user and its new files inherit a private list", windowsOnly, async (context) => {
  await withSharedPowerShell(async () => {
    const folder = await privateFolder(context);
    const reading = await inspectNativeFile(folder, "directory");
    assert.ok(reading.kind === "read");
    assert.deepEqual(reading.accessList, { present: true, protected: true, entries: protectedAccessEntries(reading.user) });
    await writeFile(join(folder, "approved.json"), "{}");
    await mkdir(join(folder, "proposals"));
    const privacy = createProfileStoragePrivacy();
    assert.deepEqual(await Promise.all([privacy.judge(folder, "directory"), privacy.judge(join(folder, "approved.json"), "file"),
      privacy.judge(join(folder, "proposals"), "directory")]), [true, true, true]);
  });
});

const NULL_DACL = (path: string, directory: boolean) => `$security = [Security.AccessControl.${directory ? "Directory" : "File"}Security]::new()
$security.SetSecurityDescriptorSddlForm('D:NO_ACCESS_CONTROL', 'Access')
[IO.${directory ? "Directory" : "File"}]::SetAccessControl(${quote(path)}, $security)
Emit @{ status = 'done' }`;

const refusals: readonly { name: string; arrange: (folder: string) => Promise<{ path: string; kind: NativeFileRequest["kind"] }> }[] = [
  { name: "a grant to another account", arrange: async (folder) => {
    await writeFile(join(folder, "approved.json"), "{}");
    await icacls(join(folder, "approved.json"), "/grant", `*${USERS}:R`);
    return { path: join(folder, "approved.json"), kind: "file" };
  } },
  { name: "a Deny entry", arrange: async (folder) => {
    await writeFile(join(folder, "approved.json"), "{}");
    await icacls(join(folder, "approved.json"), "/deny", `*${ANONYMOUS}:R`);
    return { path: join(folder, "approved.json"), kind: "file" };
  } },
  { name: "an inherited foreign grant", arrange: async (folder) => {
    await icacls(folder, "/grant", `*${USERS}:(OI)(CI)R`);
    await mkdir(join(folder, "proposals"));
    return { path: join(folder, "proposals"), kind: "directory" };
  } },
  { name: "a null access list", arrange: async (folder) => {
    await writeFile(join(folder, "approved.json"), "{}");
    await powershell("null access list", NULL_DACL(join(folder, "approved.json"), false));
    return { path: join(folder, "approved.json"), kind: "file" };
  } },
  { name: "a reparse point", arrange: async (folder) => {
    await mkdir(join(folder, "elsewhere"));
    await symlink(join(folder, "elsewhere"), join(folder, "proposals"), "junction");
    return { path: join(folder, "proposals"), kind: "directory" };
  } },
  { name: "a redirected ancestor", arrange: async (folder) => {
    await mkdir(join(folder, "real", "proposals"), { recursive: true });
    await symlink(join(folder, "real"), join(folder, "link"), "junction");
    return { path: join(folder, "link", "proposals"), kind: "directory" };
  } },
];

for (const refusal of refusals) {
  void test(`the profile store judgment refuses ${refusal.name}`, windowsOnly, async (context) => {
    await withSharedPowerShell(async () => {
      const target = await refusal.arrange(await privateFolder(context));
      assert.equal(await createProfileStoragePrivacy().judge(target.path, target.kind), false);
    });
  });
}

const elevated = async () => process.platform === "win32" && (await powershell("elevation", `Emit @{ status = 'read'; elevated = ([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator) }`)).elevated === true;

void test("in an elevated process the profile store judgment accepts a file owned by Administrators and refuses one owned by SYSTEM", windowsOnly, async (context) => {
  if (!await elevated()) {
    context.skip("setting another owner needs an elevated process; the parse-level case covers the owner rule");
    return;
  }
  const folder = await privateFolder(context);
  const administratorOwned = join(folder, "approved.json");
  const systemOwned = join(folder, "system.json");
  await writeFile(administratorOwned, "{}");
  await writeFile(systemOwned, "{}");
  await icacls(administratorOwned, "/setowner", `*${ADMINISTRATORS}`);
  await icacls(systemOwned, "/setowner", "*S-1-5-18");
  assert.equal(await createProfileStoragePrivacy().judge(administratorOwned, "file"), true);
  assert.equal(await createProfileStoragePrivacy().judge(systemOwned, "file"), false);
});
