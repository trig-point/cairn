import { mkdtempSync, readFileSync, realpathSync } from "node:fs";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile, symlink, chmod } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  durableReplaceFile,
  inspectNativeFile,
  measureNativeFileReads,
  normalizeWindowsFinalPath,
  readNativeFileReading,
  readNativeUserPaths,
  readNativeUserPathsOutcome,
  type NativeFileMeasurements,
} from "../src/native-file.ts";
import * as nativeFile from "../src/native-file.ts";
import { quote, runToolProcess, withIsolatedPowerShell } from "../src/windows-powershell.ts";
import { secureWindowsDirectories } from "../src/windows-private-publication.ts";
import { profileScratchParent } from "../../../test-support/fixture-privacy.mts";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import { nativeFilePeer, readAnswer, toolRun } from "@cairn/host-service/native-file/testing";

void test("a Windows replacement failure retains the native step, exit and basenames", async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-native-replace-failure-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const platform = process.platform;
  const nativeError = "Access is denied";
  let readback = false;
  let inspections = 0;
  const errors: (number | undefined)[] = [undefined];
  const replacement = context.mock.method(childProcess, "execFile", nativeFilePeer({ errors,
    read: () => readAnswer({ fileId: readback && ++inspections === 3 ? "0000000100000003" : "0000000100000002" }),
  }));
  syncBuiltinESMExports();
  Object.defineProperty(process, "platform", { value: "win32" });
  try {
    await context.test("MoveFileEx preserves failure details for missing and existing targets", async () => {
      for (const targetExisted of [false, true]) {
        if (targetExisted) await writeFile(join(root, "status.json"), "previous");
        const failure: unknown = await withIsolatedPowerShell(() => durableReplaceFile(join(root, "source.tmp"), join(root, "status.json"))).catch((error: unknown) => error);
        assert.ok(failure instanceof Error);
        assert.equal(failure.message, "NATIVE_REPLACE_WINDOWS_FAILED");
        assert.deepEqual(failure.cause, { stage: "MoveFileEx", source: "source.tmp", target: "status.json", targetExisted, exitCode: 1,
          firstNativeError: null, finalNativeError: null, attemptCount: 1,
          failure: { step: "move-file-replace-write-through", message: `${nativeError} (${nativeError})` },
          answer: { status: "failed", step: "move-file-replace-write-through", message: nativeError } });
      }
    });
    await context.test("readback distinguishes a moved target with the wrong identity", async () => {
      readback = true;
      errors[0] = 0;
      const failure: unknown = await withIsolatedPowerShell(() => durableReplaceFile(join(root, "source.tmp"), join(root, "status.json"))).catch((error: unknown) => error);
      assert.ok(failure instanceof Error);
      assert.equal(failure.message, "NATIVE_REPLACE_TARGET_READBACK_FAILED");
      assert.deepEqual(failure.cause, { stage: "readback", source: "source.tmp", target: "status.json", targetExisted: true, exitCode: 0,
        firstNativeError: null, finalNativeError: null, attemptCount: 1,
        answer: { status: "moved" }, reading: { kind: "read", identity: { volume: "00000001", fileId: "0000000100000003" },
          owner: "S-1-5-21-1", user: "S-1-5-21-1", reparse: false, private: true, realPath: "C:\\scratch\\test\\file" } });
    });
  } finally {
    Object.defineProperty(process, "platform", { value: platform });
    replacement.mock.restore();
    syncBuiltinESMExports();
  }
});


void test("POSIX inspection refuses missing paths, symlinks, wrong kinds, and foreign-write modes", { skip: process.platform === "win32" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-native-file-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const regular = join(root, "regular");
  const publicWrite = join(root, "public-write");
  const alias = join(root, "alias");
  await writeFile(regular, "payload", { mode: 0o600 });
  await writeFile(publicWrite, "payload", { mode: 0o666 });
  await chmod(publicWrite, 0o666);
  await symlink(regular, alias);
  assert.equal((await inspectNativeFile(join(root, "missing"), "file")).kind, "unreadable");
  assert.equal((await inspectNativeFile(alias, "file")).kind, "unreadable");
  assert.equal((await inspectNativeFile(root, "file")).kind, "unreadable");
  const privateFile = await inspectNativeFile(regular, "file");
  const publicFile = await inspectNativeFile(publicWrite, "file");
  assert.equal(privateFile.kind, "read");
  assert.equal(publicFile.kind, "read");
  if (privateFile.kind === "read") assert.equal(privateFile.private, true);
  if (publicFile.kind === "read") assert.equal(publicFile.private, false);
  await chmod(root, 0o700);
  const directory = await inspectNativeFile(root, "directory");
  assert.equal(directory.kind, "read");
  if (directory.kind === "read") assert.equal(directory.private, true);
});

void test("replacement updates target content, removes the source and preserves its identity", { skip: process.platform === "win32" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-native-replace-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const source = join(root, "source");
  const target = join(root, "target");
  await writeFile(source, "new value", { mode: 0o600 });
  await writeFile(target, "old value", { mode: 0o600 });
  const sourceBefore = await inspectNativeFile(source, "file");
  assert.equal(sourceBefore.kind, "read");
  await durableReplaceFile(source, target);
  assert.equal(await readFile(target, "utf8"), "new value");
  await assert.rejects(readFile(source, "utf8"));
  const targetAfter = await inspectNativeFile(target, "file");
  assert.equal(targetAfter.kind, "read");
  if (sourceBefore.kind === "read" && targetAfter.kind === "read") assert.deepEqual(targetAfter.identity, sourceBefore.identity);
});

void test("Windows parser rejects malformed, missing, and reparse answers", () => {
  assert.deepEqual(readNativeFileReading(toolRun(readAnswer({ reparse: true }))), { kind: "unreadable", reason: "WINDOWS_REPARSE_POINT" });
  assert.deepEqual(readNativeFileReading(toolRun(readAnswer({ private: "true" }))), { kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_MALFORMED" });
  assert.equal(readNativeFileReading({ exitCode: 0, stdout: "", stderr: "" }).kind, "unreadable");
  assert.deepEqual(
    readNativeUserPathsOutcome({ answer: { status: "read", home: "C:\\scratch\\x", temp: "", user: "S-1-5-21-1" } }),
    { kind: "unreadable", reason: "WINDOWS_NATIVE_USER_PATHS_MALFORMED" },
  );
});

const elevationReadings: ReadonlyArray<Readonly<{ name: string; answer: Record<string, unknown>; private: boolean | "malformed" }>> = [
  { name: "an Administrators owner in an elevated process is private", answer: { owner: "S-1-5-32-544", elevated: true }, private: true },
  { name: "an Administrators owner in a process that is not elevated is not private", answer: { owner: "S-1-5-32-544", elevated: false }, private: false },
  { name: "an Administrators owner with no elevation reported is not private", answer: { owner: "S-1-5-32-544" }, private: false },
  { name: "elevation reported as the string true is malformed", answer: { owner: "S-1-5-32-544", elevated: "true" }, private: "malformed" },
  { name: "elevation reported as 1 is malformed", answer: { owner: "S-1-5-32-544", elevated: 1 }, private: "malformed" },
  { name: "a SYSTEM owner in an elevated process is not private", answer: { owner: "S-1-5-18", elevated: true }, private: false },
  { name: "this user's own folder in an elevated process is private", answer: { elevated: true }, private: true },
];

void test("an empty long path keeps only the exact match", () => {
  const reading = readNativeFileReading(toolRun(readAnswer({ inspectedPath: "C:\\SCRATC~1\\test\\file", longPath: "" })));
  assert.equal(nativeFile.isPrivateNativeReading(reading, "C:\\SCRATC~1\\test\\file"), false, "the short spelling with no long path");
  assert.equal(nativeFile.isPrivateNativeReading(reading, "C:\\scratch\\test\\file"), true, "the exact final path");
});

for (const row of elevationReadings) {
  void test(`Windows owner rule: ${row.name}`, () => {
    const reading = readNativeFileReading(toolRun(readAnswer(row.answer)));
    if (row.private === "malformed") {
      assert.deepEqual(reading, { kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_MALFORMED" });
      return;
    }
    assert.equal(reading.kind === "read" && reading.private, row.private);
    assert.equal(nativeFile.isPrivateNativeReading(reading, "C:\\scratch\\test\\file"), row.private);
  });
}

void test("the inspection script reads elevation from this process's token and reports it beside the owner", async () => {
  const scripts: string[] = [];
  const runTool: typeof runToolProcess = (_executable, argumentList) => {
    scripts.push(readFileSync(argumentList.at(-1)!, "utf8"));
    return Promise.resolve(toolRun(readAnswer()));
  };
  await inspectNativeFile("C:\\scratch\\test\\file", "file", { platform: "win32", runTool });
  assert.ok(scripts[0]!.includes("$elevated = [Security.Principal.WindowsPrincipal]::new($user).IsInRole([Security.Principal.SecurityIdentifier]::new('S-1-5-32-544'))"));
  assert.ok(scripts[0]!.includes("user = [string]$user.User.Value; elevated = [bool]$elevated"));
});

void test("the Windows inspection reports elevation that matches who Windows made the owner of a new folder", { skip: process.platform !== "win32" }, async (context) => {
  const root = realpathSync.native(mkdtempSync(join(tmpdir(), "cairn-native-elevation-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const reading = await inspectNativeFile(root, "directory");
  assert.equal(reading.kind, "read");
  if (reading.kind !== "read") return;
  assert.equal(typeof reading.elevated, "boolean");
  assert.equal(reading.elevated, reading.owner === "S-1-5-32-544", `owner ${reading.owner}, elevated ${String(reading.elevated)}`);
});

void test("Windows user-paths sets the token profile while the file-script runner keeps the default environment", async () => {
  const previousProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = "C:\\scratch\\spoofed-profile";
  try {
    const environments: (NodeJS.ProcessEnv | undefined)[] = [];
    const runTool: typeof runToolProcess = (_executable, argumentList, environment) => {
      environments.push(environment);
      const script = readFileSync(argumentList.at(-1)!, "utf8").replace(/^\uFEFF/u, "");
      return Promise.resolve(toolRun(script.includes("# cairn-operation: native-user-paths")
        ? { status: "read", home: "C:\\native\\account", temp: "C:\\native\\temp", user: "S-1-5-21-1" }
        : { ...readAnswer(), nativeTiming: { typeInitializationMilliseconds: 2, readMilliseconds: 3 } }));
    };
    assert.deepEqual(await readNativeUserPaths({ platform: "win32", runTool, userInfo: () => ({ homedir: "C:\\native\\account" }) }), {
      home: "C:\\native\\account", temp: "C:\\native\\temp", user: "S-1-5-21-1",
    });
    assert.equal((environments[0] ?? process.env).USERPROFILE, "C:\\native\\account");
    assert.ok(environments[0]);
    assert.deepEqual(Object.keys(environments[0]).filter((key) => /^userprofile$/iu.test(key)), ["USERPROFILE"]);
    assert.equal(Object.entries(environments[0]).find(([key]) => /^path$/iu.test(key))?.[1], process.env.PATH);
    assert.equal(environments[0].HOME, process.env.HOME);
    assert.equal(process.env.USERPROFILE, "C:\\scratch\\spoofed-profile");
    let measurement: Readonly<NativeFileMeasurements> | undefined;
    assert.equal((await measureNativeFileReads(() => inspectNativeFile("C:\\scratch\\test\\file", "file", { platform: "win32", runTool }), (reading) => { measurement = reading; })).kind, "read");
    assert.deepEqual(measurement, { requests: 1, helperStarts: 1, queueWaitMilliseconds: 0, typeInitializationMilliseconds: 2, readMilliseconds: 3, incomplete: 0 });
    assert.equal(await measureNativeFileReads(() => inspectNativeFile("C:\\scratch\\test\\file", "file", { platform: "win32", runTool: () => Promise.resolve(toolRun(readAnswer())) }), (reading) => { measurement = reading; }).then(() => measurement?.incomplete), 1);
    assert.equal(environments[1], undefined);
    assert.equal(process.env.USERPROFILE, "C:\\scratch\\spoofed-profile");
  } finally {
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
  }
});

void test("a real user-paths child receives the token profile instead of the parent's scratch profile", async (context) => {
  const previousProfile = process.env.USERPROFILE;
  process.env.USERPROFILE = "C:\\scratch\\parent-profile";
  try {
    const environment = nativeFile.nativeUserPathsEnvironment(process.env, "C:\\native\\token-profile");
    const result = await runToolProcess(process.execPath, ["-e", "process.stdout.write(process.env.USERPROFILE)"], environment);
    assert.equal(result.exitCode, 0, result.stderr);
    context.diagnostic(`child USERPROFILE=${result.stdout}`);
    assert.equal(result.stdout, "C:\\native\\token-profile");
    assert.deepEqual(Object.keys(environment).filter((key) => /^userprofile$/iu.test(key)), ["USERPROFILE"]);
    assert.equal(process.env.USERPROFILE, "C:\\scratch\\parent-profile");
  } finally {
    if (previousProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = previousProfile;
  }
});

void test("Windows profile replacement handles individual mixed-case keys and preserves the input", () => {
  for (const inherited of [{ UserProfile: "scratch" }, { userprofile: "scratch" }, { UserProfile: "scratch", userprofile: "scratch" }]) {
    const environment = Object.freeze({ ...inherited, HOME: "keep" });
    const before = { ...environment };
    const result = nativeFile.nativeUserPathsEnvironment(environment, "C:\\native\\token-profile");
    assert.deepEqual(result, { HOME: "keep", USERPROFILE: "C:\\native\\token-profile" });
    assert.deepEqual(environment, before);
  }
});

void test("Windows final paths normalize extended drive and UNC prefixes without case folding", () => {
  const extendedPrefix = ["\\\\", "?", "\\"].join("");
  const drivePath = ["C:", "Users", "x", "dir"].join("\\");
  const lowerDrivePath = ["c:", "Users", "x", "dir"].join("\\");
  const uncPath = `${["\\\\", "srv"].join("")}\\${["share", "dir"].join("\\")}`;
  const cases = [
    [`${extendedPrefix}${drivePath}`, drivePath],
    [`${extendedPrefix}${["UNC", "srv", "share", "dir"].join("\\")}`, uncPath],
    [`${extendedPrefix}${["Volume{1234}", "dir"].join("\\")}`, `${extendedPrefix}${["Volume{1234}", "dir"].join("\\")}`],
    [["\\\\.", "C:", "dir"].join("\\"), ["\\\\.", "C:", "dir"].join("\\")],
    [drivePath, drivePath],
    [`${extendedPrefix}${lowerDrivePath}`, lowerDrivePath],
  ] as const;
  for (const [input, expected] of cases) assert.equal(normalizeWindowsFinalPath(input), expected, input);
});

void test("Windows parsers normalize final paths after validating the raw answer", () => {
  const extendedPrefix = ["\\\\", "?", "\\"].join("");
  const rawFilePath = `${extendedPrefix}${["C:", "Users", "mavis", "file"].join("\\")}`;
  const fileReading = readNativeFileReading(toolRun(readAnswer({ realPath: rawFilePath })));
  assert.equal(fileReading.kind, "read");
  if (fileReading.kind === "read") assert.equal(fileReading.realPath, ["C:", "Users", "mavis", "file"].join("\\"));

  const rawHome = `${extendedPrefix}${["C:", "Users", "mavis"].join("\\")}`;
  const rawTemp = `${extendedPrefix}${["C:", "Users", "mavis", "AppData", "Local", "Temp"].join("\\")}`;
  assert.deepEqual(
    readNativeUserPathsOutcome({ answer: { status: "read", home: rawHome, temp: rawTemp, user: "S-1-5-21-1" } }),
    { kind: "read", paths: { home: ["C:", "Users", "mavis"].join("\\"), temp: ["C:", "Users", "mavis", "AppData", "Local", "Temp"].join("\\"), user: "S-1-5-21-1" } },
  );
  const extendedVolumePath = `${extendedPrefix}${["Volume{1234}", "file"].join("\\")}`;
  assert.deepEqual(
    readNativeFileReading(toolRun(readAnswer({ realPath: extendedVolumePath }))),
    { kind: "read", identity: { volume: "00000001", fileId: "0000000100000002" }, owner: "S-1-5-21-1", user: "S-1-5-21-1", reparse: false, private: true, realPath: extendedVolumePath },
  );
  assert.deepEqual(readNativeFileReading(toolRun(readAnswer({ realPath: "not-absolute" }))), { kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_MALFORMED" });
});

void test("POSIX native temp ignores spoofed temp environment variables", { skip: process.platform === "win32" }, async () => {
  const tempVariables = ["TMPDIR", "TMP", "TEMP"] as const;
  const previousValues = tempVariables.map((key) => process.env[key]);
  const spoofedTemp = join("/tmp", "cairn-spoofed-temp");
  for (const key of tempVariables) process.env[key] = spoofedTemp;
  try {
    const paths = await readNativeUserPaths();
    assert.equal(paths.user, String(userInfo().uid));
    assert.ok(paths.home.startsWith("/"));
    assert.ok(paths.temp.startsWith("/"));
    assert.notEqual(paths.temp, spoofedTemp);
    if (process.platform === "linux") assert.equal(paths.temp, "/tmp");
  } finally {
    tempVariables.forEach((key, index) => {
      const previousValue = previousValues[index];
      if (previousValue === undefined) delete process.env[key];
      else process.env[key] = previousValue;
    });
  }
});

/**
 * DACL shapes from the Windows replica read of 2026-10-16 (cairn-orchestration reports, 2026-10-14-replica-v1/install-lane/
 * home-acl-read.json): FullControl is 0x1F01FF, ExecuteFile and Synchronize is 0x100020, and "ContainerInherit,
 * ObjectInherit" is flags 0x03, plus 0x10 when inherited.
 */
const FIXTURE_USER = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const FIXTURE_CAPABILITY = "S-1-15-3-65536-599108337-2355189375-1353122160-3480128286-3345335107-485756383-4087318168-230526575";
const OTHER_USER = "S-1-5-21-1111111111-2222222222-3333333333-1002";
const TRUSTED_INSTALLER = "S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464";
const fullControl = (sid: string, flags = 0x03) => ({ type: 0, flags, sid, mask: 0x1f01ff });
const trusted = (flags = 0x03) => [fullControl("S-1-5-18", flags), fullControl("S-1-5-32-544", flags), fullControl(FIXTURE_USER, flags)];

async function inspectAncestor(answer: Record<string, unknown>) {
  const runTool: typeof runToolProcess = () => Promise.resolve(toolRun(readAnswer({ user: FIXTURE_USER, private: false, realPath: "C:\\scratch\\admin", daclPresent: true, labelProven: true, ancestorLabelProven: true, ...answer })));
  return inspectNativeFile("C:\\scratch\\admin", "directory", { platform: "win32", runTool });
}

const ancestorCases: ReadonlyArray<Readonly<{ name: string; answer: Record<string, unknown>; othersReadOnly: boolean | undefined; safe: boolean }>> = [
  { name: "the Beehive HOME, owned by SYSTEM, with a capability allowed only traverse and synchronize", othersReadOnly: true, safe: true,
    answer: { owner: "S-1-5-18", entries: [...trusted(), { type: 0, flags: 0, sid: FIXTURE_CAPABILITY, mask: 0x100020 }] } },
  { name: "the Beehive .local, owned by Administrators, with inherited entries only", othersReadOnly: true, safe: true,
    answer: { owner: "S-1-5-32-544", entries: trusted(0x13) } },
  { name: "an existing system ancestor owned by the exact TrustedInstaller SID", othersReadOnly: true, safe: true,
    answer: { owner: TRUSTED_INSTALLER, entries: trusted() } },
  { name: "a service SID differing from TrustedInstaller by one subauthority", othersReadOnly: true, safe: false,
    answer: { owner: TRUSTED_INSTALLER.replace("2271478464", "2271478465"), entries: trusted() } },
  { name: "a foreign grant to add subdirectories without changing existing entries", othersReadOnly: false, safe: true,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 0, flags: 0x03, sid: OTHER_USER, mask: 0x1200ad }] } },
  { name: "an ancestor granting another user Modify", othersReadOnly: false, safe: false,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 0, flags: 0x03, sid: OTHER_USER, mask: 0x1301bf }] } },
  { name: "an ancestor owned by another, non-admin user", othersReadOnly: true, safe: false,
    answer: { owner: OTHER_USER, entries: trusted() } },
  { name: "a callback allow entry for another user", othersReadOnly: false, safe: false,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 9, flags: 0, sid: OTHER_USER, mask: 0x1200a9 }] } },
  { name: "a callback allow entry even for a trusted SID", othersReadOnly: true, safe: false,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 9, flags: 0, sid: "S-1-5-18", mask: 0x1200a9 }] } },
  { name: "an effective grant with unproven ACE flags", othersReadOnly: false, safe: false,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 0, flags: 0x40, sid: OTHER_USER, mask: 0x20 }] } },
  { name: "an inherit-only entry granting another user write", othersReadOnly: false, safe: true,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 0, flags: 0x0b, sid: OTHER_USER, mask: 0x2 }] } },
  { name: "an inherit-only foreign Modify entry", othersReadOnly: false, safe: true,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 0, flags: 0x0b, sid: OTHER_USER, mask: 0x1301bf }] } },
  { name: "an inherited but effective foreign Modify entry", othersReadOnly: false, safe: false,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 0, flags: 0x13, sid: OTHER_USER, mask: 0x1301bf }] } },
  { name: "a Temp ancestor with effective foreign Modify and inherited capability FullControl", othersReadOnly: false, safe: false,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 0, flags: 0x03, sid: OTHER_USER, mask: 0x1301bf }, fullControl(FIXTURE_CAPABILITY, 0x10)] } },
  { name: "a plain deny entry for another user", othersReadOnly: true, safe: true,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 1, flags: 0x03, sid: OTHER_USER, mask: 0x1f01ff }] } },
  { name: "an ACE type the reader cannot attach a SID to", othersReadOnly: false, safe: false,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 4, flags: 0, sid: "", mask: 0x20 }] } },
  { name: "an effective allow entry with no SID", othersReadOnly: true, safe: false,
    answer: { owner: FIXTURE_USER, entries: [...trusted(), { type: 0, flags: 0, sid: "", mask: 0x20 }] } },
  { name: "an answer with no entries, from an older reader", othersReadOnly: undefined, safe: false,
    answer: { owner: FIXTURE_USER, entries: undefined } },
  { name: "an unproven mandatory label", othersReadOnly: false, safe: false,
    answer: { owner: FIXTURE_USER, labelProven: false, ancestorLabelProven: false, entries: trusted() } },
  { name: "a label rejected only because it is inherit-only", othersReadOnly: false, safe: true,
    answer: { owner: FIXTURE_USER, labelProven: false, ancestorLabelProven: true, entries: trusted() } },
  { name: "an older answer without ancestor label evidence", othersReadOnly: true, safe: false,
    answer: { owner: FIXTURE_USER, ancestorLabelProven: undefined, entries: trusted() } },
  { name: "no DACL", othersReadOnly: false, safe: false,
    answer: { owner: FIXTURE_USER, daclPresent: false, entries: [] } },
];

for (const ancestorCase of ancestorCases) {
  void test(`the Windows reader judges ${ancestorCase.name}`, async () => {
    const reading = await inspectAncestor(ancestorCase.answer);
    assert.equal(reading.kind, "read");
    assert.equal(reading.kind === "read" ? reading.othersReadOnly : undefined, ancestorCase.othersReadOnly);
    assert.equal(nativeFile.isSafeAncestorNativeReading(reading, "C:\\scratch\\admin"), ancestorCase.safe);
    assert.equal(nativeFile.isPrivateNativeReading(reading, "C:\\scratch\\admin"), false);
  });
}

void test("a safe ancestor must also be reached at its own path", async () => {
  const reading = await inspectAncestor({ owner: "S-1-5-18", entries: trusted(), realPath: "C:\\scratch\\elsewhere" });
  assert.equal(nativeFile.isSafeAncestorNativeReading(reading, "C:\\scratch\\admin"), false);
});

void test("a batch inspection answers each path in order, and a malformed or short batch reads nothing", async () => {
  const requests = [{ path: "C:\\scratch\\store", kind: "directory" }, { path: "C:\\scratch\\store\\approved.json", kind: "file" }] as const;
  const batch = (readings: unknown) => nativeFile.inspectNativeFiles(requests, { platform: "win32", runTool: () => Promise.resolve(toolRun({ status: "read", readings })) });
  const answered = await batch([readAnswer({ realPath: "C:\\scratch\\store" }), { status: "failed", step: "read-security-descriptor", message: "denied" }]);
  assert.deepEqual(answered.map((reading) => reading.kind === "read" ? reading.realPath : reading.reason),
    ["C:\\scratch\\store", "WINDOWS_NATIVE_FILE_FAILED:read-security-descriptor"]);
  const changed = await batch([{ status: "failed", step: "path-identity-recheck", message: "PATH_IDENTITY_CHANGED" }, readAnswer({ owner: "not a sid" })]);
  assert.deepEqual(changed.map((reading) => reading.kind === "unreadable" ? reading.reason : "read"),
    ["WINDOWS_NATIVE_FILE_IDENTITY_CHANGED", "WINDOWS_NATIVE_FILE_MALFORMED"]);
  for (const readings of [[readAnswer()], "not a list", undefined]) {
    assert.deepEqual((await batch(readings)).map((reading) => reading.kind), ["unreadable", "unreadable"]);
  }
  assert.deepEqual(await nativeFile.inspectNativeFiles([], { platform: "win32", runTool: () => Promise.reject(new Error("never runs")) }), []);
});

void test("a private folder is accepted under its 8.3 short spelling and its long spelling, and a different folder or a path through a junction is refused", { skip: process.platform !== "win32" }, async (context) => {
  const root = realpathSync.native(mkdtempSync(join(profileScratchParent(), "cairn-native-short-spelling-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  const parent = join(root, "parent-folder-with-a-long-name");
  const folder = join(parent, "private-folder-with-a-long-name");
  const other = join(root, "another-private-folder-name");
  const junction = join(root, "junction-to-the-parent-folder");
  await secureWindowsDirectories([parent, folder, other]);
  await symlink(parent, junction, "junction");
  const spelling = await runToolProcess("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    `$fso = New-Object -ComObject Scripting.FileSystemObject; $fso.GetFolder(${quote(folder)}).ShortPath; $fso.GetFolder(${quote(junction)}).ShortPath`]);
  assert.equal(spelling.exitCode, 0, `the short-path probe failed: ${spelling.stderr}`);
  const paths = spelling.stdout.split(/\r?\n/u).map((line) => line.trim()).filter((line) => line !== "");
  assert.equal(paths.length, 2, `the short-path probe returned ${JSON.stringify(paths)}`);
  const [short = "", junctionShort = ""] = paths;
  if (short.toLowerCase() === folder.toLowerCase()) {
    // A CI runner has short names on its system drive, so their absence there means the fixture moved.
    assert.ok(!process.env.CI, `no 8.3 short name for ${folder}`);
    context.skip("this volume keeps no 8.3 short names, so a folder has only its long spelling");
    return;
  }
  const accepted = async (path: string, inspected = path) => nativeFile.isPrivateNativeReading(await inspectNativeFile(inspected, "directory"), path);
  assert.equal(await accepted(folder), true, "the long spelling");
  assert.equal(await accepted(short), true, `the short spelling ${short}`);
  assert.equal(await accepted(short, other), false, "a different private folder read under this folder's spelling");
  const throughJunction = join(junctionShort, "private-folder-with-a-long-name");
  const [direct, viaJunction] = [await inspectNativeFile(folder, "directory"), await inspectNativeFile(throughJunction, "directory")];
  assert.ok(direct.kind === "read" && viaJunction.kind === "read", `the folder read through the junction: ${JSON.stringify(viaJunction)}`);
  assert.deepEqual(viaJunction.identity, direct.identity, "the junction path reaches the same folder");
  assert.equal(nativeFile.isPrivateNativeReading(viaJunction, throughJunction), false, `the same folder reached through a junction's short spelling ${throughJunction}`);
});
