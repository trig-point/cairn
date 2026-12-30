import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createWindowsConfigWriteOperations, secureWindowsDirectories, securePrivateDirectory, takePrivateRunLock, withWindowsPublicationCheck } from "../src/windows-private-publication.ts";
import { withServiceCommandPolicy } from "../src/command-policy.ts";
import { quote } from "../src/windows-powershell.ts";

const ELEVATION_LINE = "$elevated = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))";

async function withRoot(body: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "cairn-private-directory-"));
  try { await body(root); } finally { await rm(root, { recursive: true, force: true }); }
}

void test("on Windows, a missing folder and an existing one both go to the private writer", async () => withRoot(async (root) => {
  const secured: string[][] = [];
  const secure = async (directories: readonly string[]): Promise<void> => {
    secured.push([...directories]);
    for (const directory of directories) await mkdir(directory, { recursive: true });
  };
  const missing = join(root, "state", "model-gateway");
  await securePrivateDirectory(missing, { platform: "win32", secure });
  const existing = join(root, "existing");
  await mkdir(existing);
  await securePrivateDirectory(existing, { platform: "win32", secure });
  assert.deepEqual(secured, [[missing], [existing]], "an existing folder was left open instead of made private");
}));

void test("on POSIX, a missing folder and its missing parents are created owner-only", { skip: process.platform === "win32" ? "POSIX modes do not apply on Windows" : false }, async () => withRoot(async (root) => {
  const missing = join(root, "state", "model-gateway");
  await securePrivateDirectory(missing, { platform: "darwin" });
  assert.equal((await stat(missing)).mode & 0o777, 0o700);
  assert.equal((await stat(join(root, "state"))).mode & 0o777, 0o700);
}));

/** A stand-in for PowerShell that reports `narrowed` and keeps the decoded script it was given. */
function reportingRunner(narrowed: readonly string[], scripts: string[]) {
  return (argumentsList: readonly string[]) => {
    scripts.push(readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, ""));
    return Promise.resolve({ exitCode: 0, stdout: `cairn-private-publication:${JSON.stringify({ status: "secured", narrowed })}\n`, stderr: "" });
  };
}

void test("CAI-3254: each call that narrows folders writes its own record, so two calls are both kept, and a call that narrows none writes nothing", async () => withRoot(async (root) => {
  const records = join(root, "records");
  const scripts: string[] = [];
  assert.deepEqual(await secureWindowsDirectories([join(root, "a")], reportingRunner([join(root, "a")], scripts), records), [join(root, "a")]);
  assert.deepEqual(await secureWindowsDirectories([join(root, "b")], reportingRunner([join(root, "b")], scripts), records), [join(root, "b")]);
  assert.deepEqual(await secureWindowsDirectories([join(root, "c")], reportingRunner([], scripts), records), []);
  const written = await readdir(records);
  assert.equal(written.length, 2);
  const folders = await Promise.all(written.map(async (name) => (JSON.parse(await readFile(join(records, name), "utf8")) as { folders: string[] }).folders));
  assert.deepEqual(folders.flat().sort(), [join(root, "a"), join(root, "b")]);
}));

void test("CAI-3765: a missing run lock folder is made private before the lock is taken, and an existing one is left to the lock", async () => withRoot(async (root) => {
  const secured: string[] = [];
  const secure = async (directories: readonly string[]): Promise<void> => { secured.push(...directories); await mkdir(directories[0]!, { recursive: true }); };
  const kinds = [];
  for (let run = 0; run < 2; run += 1) { const attempt = await takePrivateRunLock(join(root, "state", "cairn", "setup-lock.db"), { platform: "win32", secure }); kinds.push(attempt.kind); if (attempt.kind === "held") attempt.lock.release(); }
  assert.deepEqual([kinds, secured], [["held", "held"], [join(root, "state", "cairn")]], "the lock created its folder with inherited rules, or re-secured an existing one");
}));

void test("an existing folder owned by Administrators passes the pre-write owner check only in an elevated process, and the readback after the write stays strict", async () => withRoot(async (root) => {
  const scripts: string[] = [];
  await secureWindowsDirectories([join(root, "existing")], reportingRunner([], scripts));
  const script = scripts[0]!;
  assert.ok(script.includes("$elevated = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))"));
  assert.ok(script.includes("return $owner -eq $user -or ($administratorsOwner -and $owner -eq 'S-1-5-32-544')"));
  assert.ok(script.includes("if (-not (Test-PrivateOwner $existingOwner $user $elevated)) { throw \"private directory has a foreign owner: $path\" }"));
  assert.ok(script.includes("Assert-PrivateDescriptor $path $false $true $null $false $elevated\n"));
  assert.ok(script.includes("Assert-PrivateDescriptor $path $true $true\n"), "the post-write check takes no elevation");
  assert.ok(script.includes("if (!$check.AreAccessRulesProtected -or $owner -ne $user -or"), "the post-write readback requires this user as owner");
}));

void test("a standalone private write starts the System32 Windows PowerShell and works when PATH names no folder that holds it", { skip: process.platform !== "win32" }, async (context) => withRoot(async (root) => {
  const programs: string[] = [];
  const capture = (program: string) => {
    programs.push(program);
    return Promise.resolve({ exitCode: 0, stdout: `cairn-private-publication:${JSON.stringify({ status: "secured", identity: "1:2:3" })}\n`, stderr: "" });
  };
  await withServiceCommandPolicy({ capture, session: () => assert.fail("expected a standalone write") },
    () => createWindowsConfigWriteOperations(undefined, {}, true).writeNewFile(join(root, "captured.tmp"), "key"));
  assert.deepEqual(programs, [join(process.env.SystemRoot!, "System32", "WindowsPowerShell", "v1.0", "powershell.exe")]);
  const empty = join(root, "empty");
  await mkdir(empty);
  const path = process.env.Path ?? process.env.PATH;
  context.after(() => { process.env.Path = path; });
  process.env.Path = empty;
  await createWindowsConfigWriteOperations(undefined, {}, true).writeNewFile(join(root, "key.tmp"), "key");
  process.env.Path = path;
  assert.equal(await readFile(join(root, "key.tmp"), "utf8"), "key");
}));

void test("a read of the current file before a write passes this process's elevation, and a readback of a published file never does", async () => withRoot(async (root) => {
  const scripts: string[] = [];
  const bytes = Buffer.from("text", "utf8");
  const frame = { status: "secured", identity: "1:2:3", links: 1, strict: true, bytes: bytes.toString("base64"), digest: createHash("sha256").update(bytes).digest("hex") };
  const runner = (argumentsList: readonly string[]) => {
    scripts.push(readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, ""));
    return Promise.resolve({ exitCode: 0, stdout: `cairn-private-publication:${JSON.stringify(frame)}\n`, stderr: "" });
  };
  const operations = createWindowsConfigWriteOperations(runner);
  await operations.readSnapshot!(join(root, "config.json"), (text) => text.toString("utf8"));
  await operations.inspectPublishedFile!(join(root, "config.json"), { identity: frame.identity, digest: frame.digest }).catch(() => undefined);
  const [snapshot, readback] = scripts;
  assert.ok(snapshot!.includes("$elevated = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))"));
  assert.ok(snapshot!.includes("$reading = Read-PublicationFile $path $true $elevated\n"), "the pre-write read passes this process's elevation");
  assert.ok(readback!.includes("$reading = Read-PublicationFile $path $false\n"), "the readback of a published file takes no elevation");
  assert.ok(!readback!.includes("IsInRole"));
}));

void test("replacing a published file passes this process's elevation to its reads of the existing file, never to its read of the staged file", { skip: process.platform === "win32" ? false : "the Windows replace path runs only on Windows" }, async () => withRoot(async (root) => {
  const scripts: string[] = [];
  const existing = Buffer.from("old", "utf8");
  const reading = { status: "secured", identity: "4:5:6", links: 1, strict: true, digest: createHash("sha256").update(existing).digest("hex") };
  const runner = (argumentsList: readonly string[]) => {
    const script = readFileSync(argumentsList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
    scripts.push(script);
    const answer = script.includes("[IO.FileMode]::CreateNew") ? { status: "secured", identity: "1:2:3" } : reading;
    return Promise.resolve({ exitCode: 0, stdout: `cairn-private-publication:${JSON.stringify(answer)}\n`, stderr: "" });
  };
  const operations = createWindowsConfigWriteOperations(runner);
  const staged = join(root, "config.json.tmp");
  const target = join(root, "config.json");
  await operations.writeNewFile(staged, "new");
  await operations.commitReplacing(staged, target).catch(() => undefined);
  const snapshot = scripts.find((script) => script.includes("$reading = Read-PublicationFile"));
  const guard = scripts.find((script) => script.includes("$step = 'check baseline'"));
  assert.ok(snapshot?.includes("$reading = Read-PublicationFile $path $false $elevated\n"), "the baseline snapshot passes this process's elevation");
  assert.ok(guard !== undefined, "the replace ran its guard");
  assert.ok(guard.includes(`$step = 'check baseline'\n${ELEVATION_LINE}\n$current = Read-PublicationFile ${quote(target)} $false $elevated\n`), "the guard's read of the existing file passes this process's elevation");
  assert.ok(guard.includes(`$staged = Read-PublicationFile ${quote(staged)}\n`), "the guard's read of the staged file takes no elevation");
}));


void test("Windows private publication checks the write again after a sharing violation", async () => withRoot(async root => {
  const staged = join(root, "policy.tmp");
  const target = join(root, "policy.json");
  let attempts = 0;
  let allowed = true;
  const run = (args: readonly string[]) => {
    const script = readFileSync(args.at(-1)!, "utf8");
    if (script.includes("# cairn-operation: native-file-replace")) {
      attempts += 1;
      return Promise.resolve({ exitCode: 1, stderr: "", stdout: `cairn-task-result:${JSON.stringify({
        status: "failed", step: "move-file-replace-write-through", message: "in use", nativeErrorCode: 32,
      })}\n` });
    }
    return Promise.resolve({ exitCode: 0, stderr: "", stdout: 'cairn-private-publication:{"status":"secured","identity":"1:2:3"}\n' });
  };
  const operations = createWindowsConfigWriteOperations(run, { now: () => 0, after: () => {
    allowed = false;
    return Promise.resolve();
  } });
  await operations.writeNewFile(staged, "new policy");
  const platform = Object.getOwnPropertyDescriptor(process, "platform")!;
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await assert.rejects(withWindowsPublicationCheck(destination => {
      assert.equal(destination, target);
      if (!allowed) throw new Error("Policy authorization expired");
    }, () => operations.commitWithoutReplacing(staged, target)), /Policy authorization expired/u);
    assert.equal(attempts, 1);
  } finally {
    Object.defineProperty(process, "platform", platform);
  }
}));
