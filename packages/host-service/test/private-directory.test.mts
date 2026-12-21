import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import test from "node:test";
import { readAnswer, toolRun } from "@cairn/host-service/native-file/testing";
import { inspectNativeFile, type NativeAccessEntry, type NativeFileReading } from "../src/native-file.ts";
import {
  childControlRefusal, inheritsForeignWriteAccess, planPrivateDirectory, protectedAccessEntries, protectPrivateDirectory, PrivateDirectoryRefusal,
} from "../src/private-directory.ts";
import type { ToolRun } from "../src/launchd.ts";

/**
 * The live AIDB\.git list at 2026-10-22T07:05Z (cairn-orchestration reports, 2026-10-22-deploy-de0b29ba/
 * metadata-acl.json): three Codex sandbox SIDs with inherited Modify and Synchronize (0x1301BF), beside the inherited
 * full control (0x1F01FF) of SYSTEM, Administrators and the user. Inherited "ContainerInherit, ObjectInherit" is 0x13.
 */
const USER = "S-1-5-21-1111111111-2222222222-3333333333-1001";
const SANDBOX_SIDS = [
  "S-1-5-21-818880822-2565181608-2996003065-2505249232",
  "S-1-5-21-3421817861-3143355183-583508283-353002098",
  "S-1-5-21-322884682-3379882345-1142937206-3329245971",
];
const OTHER_USER = "S-1-5-21-1111111111-2222222222-3333333333-1002";
const PATH = "C:\\scratch\\Developer\\AIDB\\.git";
const fullControl = (sid: string, flags: number): NativeAccessEntry => ({ type: 0, flags, sid, mask: 0x1f01ff });
const inheritedTrusted = [fullControl("S-1-5-18", 0x13), fullControl("S-1-5-32-544", 0x13), fullControl(USER, 0x13)];
const sandboxGrants = SANDBOX_SIDS.map((sid): NativeAccessEntry => ({ type: 0, flags: 0x13, sid, mask: 0x1301bf }));

// Readings go through the real answer parser, so `private` is the value the sync reporter would see.
async function reading(entries: readonly NativeAccessEntry[], overrides: Record<string, unknown> = {}): Promise<NativeFileReading> {
  const answer = readAnswer({ owner: USER, user: USER, realPath: PATH, volume: "0A00004F", fileId: "00000000004295A5",
    daclPresent: true, daclProtected: false, labelProven: true, ancestorLabelProven: true, entries, ...overrides });
  return inspectNativeFile(PATH, "directory", { platform: "win32", runTool: () => Promise.resolve(toolRun(answer)) });
}

function scriptText(argumentList: readonly string[]): string {
  return readFileSync(argumentList.at(-1) ?? "", "utf8").replace(/^\uFEFF/u, "");
}

void test("the live sandboxed list fails the reporter's private check even when the script reports private", async () => {
  const sandboxed = await reading([...sandboxGrants, ...inheritedTrusted], { private: true });
  assert.equal(sandboxed.kind === "read" && sandboxed.private, false);
  assert.equal(inheritsForeignWriteAccess(sandboxed), true);
});

void test("an inherit-only grant, or an explicit foreign entry beside the inherited one, is not parent folder write access", async () => {
  const inheritOnly = await reading([...inheritedTrusted, { type: 0, flags: 0x1b, sid: SANDBOX_SIDS[0]!, mask: 0x1301bf }]);
  const withExplicit = await reading([...sandboxGrants, ...inheritedTrusted, { type: 0, flags: 0x03, sid: OTHER_USER, mask: 0x1200a9 }]);
  assert.deepEqual([inheritOnly, withExplicit].map(inheritsForeignWriteAccess), [false, false]);
  assert.equal(inheritsForeignWriteAccess(await reading([...sandboxGrants, ...inheritedTrusted])), true);
});

void test("a protected list of the written entries that still reads not private is refused, not left unchanged", async () => {
  const labelled = await reading(protectedAccessEntries(USER), { daclProtected: true, private: false });
  assert.deepEqual(planPrivateDirectory(labelled), { kind: "refuse", reason: "its security label is not one Cairn can prove private", refusal: "unsafe" });
  let runs = 0;
  const failure = await protectPrivateDirectory(PATH, { platform: "win32", inspect: () => Promise.resolve(labelled),
    runTool: () => { runs += 1; return Promise.resolve(toolRun({ status: "protected" })); } }).catch((error: unknown) => error);
  assert.ok(failure instanceof PrivateDirectoryRefusal);
  assert.equal(runs, 0);
});

void test("an inspection that cannot read the list is refused as unreadable, apart from an unsafe list", async () => {
  const unreadable = await inspectNativeFile(PATH, "directory", { platform: "win32", runTool: () => Promise.resolve(toolRun({ status: "failed", step: "open", message: "ACCESS_DENIED" }, 1)) });
  const unreadablePlan = planPrivateDirectory(unreadable);
  assert.equal(unreadablePlan.kind === "refuse" && unreadablePlan.refusal, "unreadable");
  const failure = await protectPrivateDirectory(PATH, { platform: "win32", inspect: () => Promise.resolve(unreadable) }).catch((error: unknown) => error);
  assert.ok(failure instanceof PrivateDirectoryRefusal);
  assert.equal(failure.kind, "unreadable");
  const explicit = planPrivateDirectory(await reading([...inheritedTrusted, fullControl(OTHER_USER, 0)]));
  assert.equal(explicit.kind === "refuse" && explicit.refusal, "unsafe");
});

const DELETE_CHILD = 0x40;
const WRITE_DAC = 0x4_0000;
const WRITE_OWNER = 0x8_0000;
const GENERIC_ALL = 0x1000_0000;

void test("the folder holding the scratch directory passes with the sandbox's inherited Modify grant", async () => {
  assert.equal(childControlRefusal(await reading([...sandboxGrants, ...inheritedTrusted])), undefined);
});

for (const [name, mask] of [["delete child", DELETE_CHILD], ["write DAC", WRITE_DAC], ["write owner", WRITE_OWNER], ["generic all", GENERIC_ALL]] as const) {
  void test(`the folder holding the scratch directory is refused when another account has ${name}`, async () => {
    const refusal = childControlRefusal(await reading([...inheritedTrusted, { type: 0, flags: 0x13, sid: OTHER_USER, mask }]));
    assert.equal(refusal, `it lets another account remove or take over what it holds: allow ${OTHER_USER} access 0x${mask.toString(16)} flags 0x13`);
  });
}

void test("the scratch folder check skips inherit-only and trusted entries and refuses another owner or an unreadable list", async () => {
  assert.equal(childControlRefusal(await reading([...inheritedTrusted, { type: 0, flags: 0x1b, sid: OTHER_USER, mask: GENERIC_ALL }])), undefined);
  assert.equal(childControlRefusal(await reading([fullControl(USER, 0), fullControl("S-1-5-18", 0), fullControl("S-1-5-32-544", 0)])), undefined);
  assert.match(childControlRefusal(await reading(inheritedTrusted, { owner: OTHER_USER })) ?? "", new RegExp(`owned by ${OTHER_USER}`, "u"));
  assert.match(childControlRefusal(await reading([], { daclPresent: false })) ?? "", /no access list/u);
  assert.match(childControlRefusal(await reading(inheritedTrusted, { daclProtected: undefined })) ?? "", /did not report its access list/u);
});

void test("an inherited foreign grant from a parent folder plans a protect", async () => {
  const plan = planPrivateDirectory(await reading([...sandboxGrants, ...inheritedTrusted], { private: false }));
  assert.deepEqual(plan, { kind: "protect" });
});

void test("a fresh directory with only inherited user, SYSTEM and Administrators entries is still protected", async () => {
  assert.deepEqual(planPrivateDirectory(await reading(inheritedTrusted)), { kind: "protect" });
});

const refusals: ReadonlyArray<Readonly<{ name: string; entries: readonly NativeAccessEntry[]; overrides?: Record<string, unknown>; reason: RegExp }>> = [
  { name: "an explicit foreign allow, named by SID and access", entries: [...inheritedTrusted, { type: 0, flags: 0x03, sid: OTHER_USER, mask: 0x1301bf }],
    reason: new RegExp(`explicit entry Cairn did not write: allow ${OTHER_USER} access 0x1301bf flags 0x3$`, "u") },
  { name: "an explicit foreign deny", entries: [...inheritedTrusted, { type: 1, flags: 0, sid: OTHER_USER, mask: 0x10000 }],
    reason: new RegExp(`explicit entry Cairn did not write: deny ${OTHER_USER} access 0x10000$`, "u") },
  { name: "an explicit foreign grant on a list already protected", entries: [...protectedAccessEntries(USER), fullControl(OTHER_USER, 0)],
    overrides: { daclProtected: true }, reason: new RegExp(`allow ${OTHER_USER} access 0x1f01ff$`, "u") },
  { name: "an explicit audited entry for the user", entries: [fullControl(USER, 0x43)], reason: /flags 0x43$/u },
  { name: "an entry type the inspection cannot name", entries: [{ type: 5, flags: 0, sid: "", mask: 0x20 }], reason: /type 5 \(no account\) access 0x20$/u },
  { name: "another owner", entries: inheritedTrusted, overrides: { owner: OTHER_USER }, reason: new RegExp(`owned by ${OTHER_USER}`, "u") },
  { name: "no access list at all", entries: [], overrides: { daclPresent: false }, reason: /no access list/u },
  { name: "a reparse point", entries: inheritedTrusted, overrides: { reparse: true }, reason: /WINDOWS_REPARSE_POINT/u },
  { name: "an older inspection without the protected flag", entries: inheritedTrusted, overrides: { daclProtected: undefined }, reason: /did not report its access list/u },
];

for (const refusal of refusals) {
  void test(`refuses ${refusal.name}`, async () => {
    const plan = planPrivateDirectory(await reading(refusal.entries, refusal.overrides));
    assert.equal(plan.kind, "refuse");
    assert.match(plan.kind === "refuse" ? plan.reason : "", refusal.reason);
  });
}

const ADMINISTRATORS = "S-1-5-32-544";
const elevationRows: ReadonlyArray<Readonly<{ name: string; owner: string; elevated: unknown; refusal: RegExp | undefined }>> = [
  { name: "an Administrators owner in an elevated process", owner: ADMINISTRATORS, elevated: true, refusal: undefined },
  { name: "an Administrators owner in a process that is not elevated", owner: ADMINISTRATORS, elevated: false, refusal: /owned by S-1-5-32-544, not this account/u },
  { name: "an Administrators owner from an inspection that reports no elevation", owner: ADMINISTRATORS, elevated: undefined, refusal: /owned by S-1-5-32-544, not this account/u },
  { name: "an Administrators owner with elevation reported as the string true", owner: ADMINISTRATORS, elevated: "true", refusal: /WINDOWS_NATIVE_FILE_MALFORMED/u },
  { name: "an Administrators owner with elevation reported as 1", owner: ADMINISTRATORS, elevated: 1, refusal: /WINDOWS_NATIVE_FILE_MALFORMED/u },
  { name: "a SYSTEM owner in an elevated process", owner: "S-1-5-18", elevated: true, refusal: /owned by S-1-5-18, not this account/u },
  { name: "another user's owner in an elevated process", owner: OTHER_USER, elevated: true, refusal: new RegExp(`owned by ${OTHER_USER}, not this account`, "u") },
];

for (const row of elevationRows) {
  void test(`the protect plan and the scratch folder check judge ${row.name}`, async () => {
    const before = await reading(inheritedTrusted, { owner: row.owner, elevated: row.elevated });
    const plan = planPrivateDirectory(before);
    if (row.refusal === undefined) {
      assert.deepEqual(plan, { kind: "protect" });
      assert.equal(childControlRefusal(before), undefined);
    } else {
      assert.match(plan.kind === "refuse" ? plan.reason : "", row.refusal);
      assert.match(childControlRefusal(before) ?? "", row.refusal);
    }
  });
}

void test("a user-only folder owned by Administrators is refused even in an elevated process", async () => {
  const plan = planPrivateDirectory(await reading([fullControl(USER, 0x03)], { owner: ADMINISTRATORS, elevated: true, daclProtected: true }), true);
  assert.match(plan.kind === "refuse" ? plan.reason : "", /owned by S-1-5-32-544, not this account/u);
  assert.equal(planPrivateDirectory(await reading([fullControl(USER, 0x03)], { owner: USER, elevated: true, daclProtected: true }), true).kind, "unchanged");
});

void test("protecting an Administrators-owned folder in an elevated process checks that the owner it read is unchanged", async () => {
  const before = await reading(inheritedTrusted, { owner: ADMINISTRATORS, elevated: true });
  const after = await reading(protectedAccessEntries(USER), { owner: ADMINISTRATORS, elevated: true, daclProtected: true });
  const readings = [before, after];
  const scripts: string[] = [];
  const outcome = await protectPrivateDirectory(PATH, { platform: "win32", inspect: () => Promise.resolve(readings.shift()!),
    runTool: (_executable, argumentList) => { scripts.push(scriptText(argumentList)); return Promise.resolve(toolRun({ status: "protected" })); } });
  assert.equal(outcome, "protected");
  assert.ok(scripts[0]!.includes(`if ([string]$raw.Owner.Value -ne '${ADMINISTRATORS}') { throw 'OWNER_CHANGED' }`));
});

const listKey = (isProtected: boolean, entries: readonly NativeAccessEntry[]) => createHash("sha256")
  .update(`${isProtected ? "P" : "U"}|${entries.map((entry) => `${String(entry.type)}:${String(entry.flags)}:${entry.sid}:${String(entry.mask)}`).join(";")}`, "utf8").digest("hex").toUpperCase();
const changedList = { status: "failed", step: "compare-access-list", message: "ACCESS_LIST_CHANGED" };
const explicitTrusted = [fullControl("S-1-5-18", 0x03), fullControl(ADMINISTRATORS, 0x03), fullControl(USER, 0x03)];

void test("a list that changes between the plan and the write is planned once more and written against the list read then", async () => {
  const elevated = { owner: ADMINISTRATORS, elevated: true };
  const readings = [await reading(explicitTrusted, elevated), await reading(inheritedTrusted, elevated),
    await reading(protectedAccessEntries(USER), { ...elevated, daclProtected: true })];
  const scripts: string[] = [];
  const answers = [toolRun(changedList, 1), toolRun({ status: "protected" })];
  const outcome = await protectPrivateDirectory(PATH, { platform: "win32", inspect: () => Promise.resolve(readings.shift()!),
    runTool: (_executable, argumentList) => { scripts.push(scriptText(argumentList)); return Promise.resolve(answers.shift()!); } });
  assert.equal(outcome, "protected");
  assert.equal(scripts.length, 2);
  assert.ok(scripts[0]!.includes(`if ($key -ne '${listKey(false, explicitTrusted)}') { throw 'ACCESS_LIST_CHANGED' }`));
  assert.ok(scripts[1]!.includes(`if ($key -ne '${listKey(false, inheritedTrusted)}') { throw 'ACCESS_LIST_CHANGED' }`));
});

void test("a list that changes again before the second write is refused, and no third write is tried", async () => {
  const lists = [explicitTrusted, inheritedTrusted];
  let scripts = 0;
  const failure = await protectPrivateDirectory(PATH, { platform: "win32", inspect: async () => await reading(lists.shift() ?? inheritedTrusted),
    runTool: () => { scripts += 1; return Promise.resolve(toolRun(changedList, 1)); } }).catch((error: unknown) => error);
  assert.ok(failure instanceof PrivateDirectoryRefusal);
  assert.match(failure.message, /compare-access-list: ACCESS_LIST_CHANGED/u);
  assert.equal(scripts, 2);
});

void test("protect writes once with a compare-and-set key and proves the result by reading it back", async () => {
  const readings = [await reading([...sandboxGrants, ...inheritedTrusted]), await reading(protectedAccessEntries(USER), { daclProtected: true })];
  const scripts: string[] = [];
  const runTool = (_executable: string, argumentList: readonly string[]): Promise<ToolRun> => {
    scripts.push(scriptText(argumentList));
    return Promise.resolve(toolRun({ status: "protected" }));
  };
  const outcome = await protectPrivateDirectory(PATH, { platform: "win32", inspect: () => Promise.resolve(readings.shift()!), runTool });
  assert.equal(outcome, "protected");
  assert.equal(scripts.length, 1);
  const listText = `U|${[...sandboxGrants, ...inheritedTrusted].map((entry) => `${String(entry.type)}:${String(entry.flags)}:${entry.sid}:${String(entry.mask)}`).join(";")}`;
  const expectedKey = createHash("sha256").update(listText, "utf8").digest("hex").toUpperCase();
  assert.ok(scripts[0]!.includes(`if ($key -ne '${expectedKey}') { throw 'ACCESS_LIST_CHANGED' }`));
  assert.ok(scripts[0]!.includes("-ne '0A00004F'") && scripts[0]!.includes("-ne '00000000004295A5'"));
  assert.ok(scripts[0]!.includes(`@('${USER}', 'S-1-5-18', 'S-1-5-32-544')`));
  assert.ok(scripts[0]!.includes("::Protect($handle, $bytes)"));
});

void test("a rerun on a protected private list changes nothing and runs no script", async () => {
  const protectedReading = await reading(protectedAccessEntries(USER), { daclProtected: true });
  let runs = 0;
  const outcome = await protectPrivateDirectory(PATH, { platform: "win32", inspect: () => Promise.resolve(protectedReading),
    runTool: () => { runs += 1; return Promise.resolve(toolRun({ status: "protected" })); } });
  assert.equal(outcome, "unchanged");
  assert.equal(runs, 0);
});

void test("a script that reports success without a protected read-back is refused", async () => {
  const before = await reading([...sandboxGrants, ...inheritedTrusted]);
  const failure = await protectPrivateDirectory(PATH, { platform: "win32", inspect: () => Promise.resolve(before),
    runTool: () => Promise.resolve(toolRun({ status: "protected" })) }).catch((error: unknown) => error);
  assert.ok(failure instanceof PrivateDirectoryRefusal);
  assert.match(failure.message, /did not read back protected and private/u);
});
