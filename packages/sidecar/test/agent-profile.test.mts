import assert from "node:assert/strict";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ProfileConfirmations, withSharedPowerShell, type NativeFileReading } from "@cairn/host-service";
import { profileStoreSeparation } from "../src/agent-profile.ts";
import { icacls } from "./support/windows-acl.mts";

const OWNER_RIGHTS = "S-1-3-4";

void test("the profile store is not isolated from lanes that run as its owner", { skip: process.platform === "win32" }, async (context) => {
  const root = await mkdtemp(join(tmpdir(), "cairn-profile-separation-"));
  context.after(() => rm(root, { recursive: true, force: true }));
  const owner = process.getuid!();
  assert.equal(await profileStoreSeparation(root, owner), "not-isolated");
  assert.equal(await profileStoreSeparation(root, owner + 1), "isolated");
  await assert.rejects(profileStoreSeparation(root, undefined), /Profile lane user is unknown/u);
  await assert.rejects(profileStoreSeparation(join(root, "absent"), owner), { code: "ENOENT" });
});

void test("on Windows a readable root owner is never isolated and an unreadable one refuses confirmation", async () => {
  const read = { kind: "read", identity: { volume: "00000001", fileId: "0000000000000002" }, owner: "S-1-5-32-544", user: "S-1-5-21-1",
    reparse: false, private: false, realPath: "C:\\corpus" } as const;
  const windows = (reading: NativeFileReading) => ({ platform: "win32" as const, readOwner: () => Promise.resolve(reading) });
  assert.equal(await profileStoreSeparation("C:\\corpus", undefined, windows(read)), "not-isolated");
  assert.equal(await profileStoreSeparation("C:\\corpus", 501, windows({ ...read, owner: read.user })), "not-isolated");
  const unreadable = windows({ kind: "unreadable", reason: "WINDOWS_NATIVE_FILE_FAILED:read-security-descriptor" });
  await assert.rejects(profileStoreSeparation("C:\\corpus", undefined, unreadable), /Profile storage owner is unreadable/u);
  const confirmations = new ProfileConfirmations(async () => await profileStoreSeparation("C:\\corpus", undefined, unreadable) === "isolated"
    ? "isolated" : "accepted-gap");
  await assert.rejects(confirmations.requireSeparation(), /Profile storage isolation is unverified/u);
});

void test("a Windows root whose access list this user cannot read refuses separation", { skip: process.platform === "win32" ? false : "needs Windows access lists" }, async (context) => {
  await withSharedPowerShell(async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "cairn-profile-separation-")));
    context.after(() => rm(root, { recursive: true, force: true }));
    assert.equal(await profileStoreSeparation(root, undefined), "not-isolated");
    // OWNER RIGHTS replaces the owner's implicit read-control, so the deny below takes it away; deleting still works.
    await icacls(root, "/deny", `*${OWNER_RIGHTS}:(RC)`, `${userInfo().username}:(RC)`);
    await assert.rejects(profileStoreSeparation(root, undefined), /Profile storage owner is unreadable/u);
  });
});
