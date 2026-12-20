import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  inheritsForeignWriteAccess, inspectNativeFile, isPrivateNativeReading, planPrivateDirectory, protectedAccessEntries,
  type NativeAccessEntry,
} from "@cairn/host-service";
import { readAnswer, toolRun } from "@cairn/host-service/native-file/testing";

// Lives in the cli package, which has fast-check, beside the corpus init and sync init that act on these plans. CAI-3129.
const USERS = ["S-1-5-21-1111111111-2222222222-3333333333-1001", "S-1-5-21-1111111111-2222222222-3333333333-1003"];
const OTHER_USER = "S-1-5-21-1111111111-2222222222-3333333333-1002";
const SANDBOX = "S-1-5-21-818880822-2565181608-2996003065-2505249232";
const SYSTEM = "S-1-5-18";
const ADMINISTRATORS = "S-1-5-32-544";
const INHERITED = 0x10;
const UNPROVEN_FLAGS = 0xe0;
const FLAGS = [0x00, 0x03, 0x08, 0x10, 0x13, 0x1b, 0x43, 0x53, 0x83];
const MASKS = [0x1f01ff, 0x1301bf, 0x100020, 0x120089, 0x40];

const realPath = fc.constantFrom("C:\\scratch\\Developer\\AIDB\\.git", "C:\\cairn-state\\cairn\\corpus-sync", "D:\\corpus\\.cairn-corpus-sync-x");
const volume = fc.stringMatching(/^[0-9A-F]{8}$/u);
const fileId = fc.stringMatching(/^[0-9A-F]{16}$/u);

function entry(sids: readonly string[], flags: readonly number[] = FLAGS): fc.Arbitrary<NativeAccessEntry> {
  return fc.record({ type: fc.constantFrom(0, 1, 5, 9), flags: fc.constantFrom(...flags), sid: fc.constantFrom(...sids), mask: fc.constantFrom(...MASKS) });
}

const anyEntry = (user: string) => entry([user, SYSTEM, ADMINISTRATORS, SANDBOX, OTHER_USER, ""]);

/** A plain allow for this user, SYSTEM or Administrators with no unproven flag, written out apart from the code under test. */
function isPlainPrivate(candidate: NativeAccessEntry, user: string): boolean {
  return candidate.type === 0 && [user, SYSTEM, ADMINISTRATORS].includes(candidate.sid) && (candidate.flags & UNPROVEN_FLAGS) === 0;
}

const plainPrivateEntry = (user: string) => entry([user, SYSTEM, ADMINISTRATORS], FLAGS.filter((flags) => (flags & UNPROVEN_FLAGS) === 0))
  .map((candidate) => ({ ...candidate, type: 0 }));

/** Leans each check toward passing, so a fair share of answers reach the unchanged plan. */
const mostly = <Value,>(passing: Value, failing: Value) => fc.oneof({ arbitrary: fc.constant(passing), weight: 3 }, { arbitrary: fc.constant(failing), weight: 1 });

/** Any inspection answer, with the user, path and identity generated too. */
const anyAnswer = fc.constantFrom(...USERS).chain((user) => fc.record({
  user: fc.constant(user),
  owner: mostly(user, OTHER_USER),
  entries: fc.oneof(fc.array(anyEntry(user), { maxLength: 6 }), fc.array(plainPrivateEntry(user), { maxLength: 4 }), fc.constant(protectedAccessEntries(user))),
  daclProtected: mostly(true, false),
  daclPresent: mostly(true, false),
  private: mostly(true, false),
  reparse: mostly(false, true),
  realPath,
  volume,
  fileId,
}));

async function reading(answer: Record<string, unknown>) {
  const tool = toolRun(readAnswer({ labelProven: true, ancestorLabelProven: true, ...answer }));
  return inspectNativeFile(String(answer.realPath), "directory", { platform: "win32", runTool: () => Promise.resolve(tool) });
}

/** Swaps the case of every letter: Windows paths compare without case, so the reporter must still match. */
function swapCase(path: string): string {
  return [...path].map((character) => character === character.toUpperCase() ? character.toLowerCase() : character.toUpperCase()).join("");
}

void test("a directory is planned unchanged exactly when it is readable, owned, protected, plainly private and labelled private", async () => {
  let unchangedRuns = 0;
  await fc.assert(fc.asyncProperty(anyAnswer, async (answer) => {
    const current = await reading(answer);
    const expected = !answer.reparse && answer.owner === answer.user && answer.daclPresent && answer.daclProtected && answer.private
      && answer.entries.every((candidate) => isPlainPrivate(candidate, answer.user));
    const plan = planPrivateDirectory(current);
    assert.equal(plan.kind === "unchanged", expected);
    if (plan.kind !== "unchanged") return;
    unchangedRuns += 1;
    assert.equal(isPrivateNativeReading(current, swapCase(answer.realPath), { volume: answer.volume, fileId: answer.fileId }), true);
  }), { numRuns: 500 });
  assert.ok(unchangedRuns >= 25, `only ${String(unchangedRuns)} of 500 runs planned unchanged`);
});

/** A list a parent folder reached: plain private entries, plus inherited foreign entries of which one lets the account change things. */
const parentFolderAnswer = fc.constantFrom(...USERS).chain((user) => fc.record({
  user: fc.constant(user),
  owner: fc.constant(user),
  privateEntries: fc.array(plainPrivateEntry(user), { maxLength: 4 }),
  writeGrant: fc.record({ type: fc.constant(0), flags: fc.constantFrom(0x10, 0x13), sid: fc.constantFrom(SANDBOX, OTHER_USER, ""), mask: fc.constantFrom(0x1f01ff, 0x1301bf, 0x40) }),
  otherInherited: fc.array(entry([SANDBOX, OTHER_USER, ""]).map((candidate) => ({ ...candidate, flags: candidate.flags | INHERITED })), { maxLength: 3 }),
  private: fc.boolean(),
  realPath,
  volume,
  fileId,
}).chain((parts) => fc.shuffledSubarray([...parts.privateEntries, parts.writeGrant, ...parts.otherInherited], { minLength: parts.privateEntries.length + parts.otherInherited.length + 1 })
  .map((entries) => ({ ...parts, entries, daclPresent: true, daclProtected: false, reparse: false }))));

void test("a parent folder grant the reporter names is always one init can protect", async () => {
  await fc.assert(fc.asyncProperty(parentFolderAnswer, async (answer) => {
    const current = await reading(answer);
    assert.equal(inheritsForeignWriteAccess(current), true);
    assert.deepEqual(planPrivateDirectory(current), { kind: "protect" });
  }), { numRuns: 500 });
});

/** An explicit entry that is not a plain allow for this user, SYSTEM or Administrators. */
const foreignExplicitEntry = (user: string) => anyEntry(user)
  .map((candidate) => ({ ...candidate, flags: candidate.flags & ~INHERITED }))
  .filter((candidate) => !isPlainPrivate(candidate, user));

void test("a directory with an explicit entry Cairn did not write is always refused", async () => {
  await fc.assert(fc.asyncProperty(anyAnswer.chain((answer) => fc.tuple(foreignExplicitEntry(answer.user), fc.nat())
    .map(([foreign, position]) => {
      const entries = [...answer.entries];
      entries.splice(position % (entries.length + 1), 0, foreign);
      return { ...answer, entries, foreign };
    })), async (answer) => {
    const plan = planPrivateDirectory(await reading(answer));
    assert.equal(plan.kind, "refuse");
    if (!answer.reparse && answer.owner === answer.user && answer.daclPresent) {
      assert.match(plan.kind === "refuse" ? plan.reason : "", /^it has an explicit entry Cairn did not write: /u);
    }
  }), { numRuns: 500 });
});
