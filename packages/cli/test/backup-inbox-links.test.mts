import assert from "node:assert/strict";
import { mkdir, mkdtemp, open, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { fileSymlinkSkip, linkDirectory } from "../../../test-support/symlink.mts";
import fc from "fast-check";
import { copyInbox, sameFileIdentity, type InboxAccess } from "../src/backup/inbox-copy.ts";
import { readStatus } from "../src/backup/status-file.ts";
import {
  BACKUP_TEST_HANG_CEILING_MILLISECONDS,
  jobFor,
  makeSandbox,
  remoteTip,
  roleDirectory,
  runWorker,
  writeJob,
  type Sandbox,
} from "./support/backup-sandbox.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

/** Windows as the copy sees it on any host: no O_NOFOLLOW, so an entry opens with a plain read that follows a link. */
function windowsAccess(beforeOpen: (path: string) => Promise<void> = () => Promise.resolve()): InboxAccess {
  return {
    platform: "win32",
    noFollowFlag: undefined,
    open: async (path, flags) => {
      await beforeOpen(path);
      return open(path, flags);
    },
  };
}

async function missesOf(sandbox: Sandbox): Promise<readonly string[]> {
  const reading = await readStatus(join(roleDirectory(sandbox, "canonical"), "status.json"));
  return reading.kind === "read" ? reading.status.lastAttempt.misses : assert.fail(`no status: ${reading.kind}`);
}

type EntryKind = "regular" | "file-link" | "directory-link" | "junction";

void test("the inbox copy refuses every link or junction entry by name and copies every regular file, for any mix of entry kinds", options, async (context) => {
  const scratch = await mkdtemp(join((await makeSandbox()).root, "mixes-"));
  if (fileSymlinkSkip && process.env.CAIRN_REQUIRE_FILE_SYMLINKS === "1") assert.fail("this host must allow file symlinks, and it refused one with EPERM");
  const kinds: EntryKind[] = fileSymlinkSkip ? ["regular", "directory-link", "junction"] : ["regular", "file-link", "directory-link", "junction"];
  if (fileSymlinkSkip) context.diagnostic(`${fileSymlinkSkip}; directory junction cases still run`);
  const outside = join(scratch, "outside");
  await mkdir(join(outside, "directory"), { recursive: true });
  await writeFile(join(outside, "secret.md"), "outside the inbox\n");
  await writeFile(join(outside, "directory", "secret.md"), "outside the inbox\n");
  let caseNumber = 0;
  await fc.assert(
    fc.asyncProperty(fc.array(fc.constantFrom(...kinds), { minLength: 1, maxLength: 6 }), async (mix) => {
      caseNumber += 1;
      const inbox = join(scratch, `inbox-${String(caseNumber)}`);
      const staging = join(scratch, `staging-${String(caseNumber)}`);
      await mkdir(inbox);
      const regular = new Map<string, string>();
      const links: string[] = [];
      for (const [index, kind] of mix.entries()) {
        const name = kind === "regular" || kind === "file-link" ? `entry-${String(index)}.md` : `folder-${String(index)}`;
        const path = join(inbox, name);
        if (kind === "regular") {
          const text = `# entry ${String(index)}\n`;
          await writeFile(path, text);
          regular.set(name, text);
        } else {
          if (kind === "file-link") await symlink(join(outside, "secret.md"), path, "file");
          else await linkDirectory(join(outside, "directory"), path);
          links.push(name);
        }
      }
      const result = await copyInbox(inbox, staging);
      assert.deepEqual([...result.misses].sort(), links.map((name) => `inbox-entry-not-regular ${name}`).sort());
      assert.deepEqual(result.copied.map((entry) => entry.relativePath).sort(), [...regular.keys()].sort());
      for (const entry of result.copied) assert.equal(await readFile(entry.stagedPath, "utf8"), regular.get(entry.relativePath));
    }),
    { numRuns: 40 },
  );
});

void test("an inbox junction, and on a host that allows it a file symlink, fails the run by name and nothing is pushed", options, async () => {
  const sandbox = await makeSandbox();
  await mkdir(join(sandbox.root, "elsewhere"));
  await writeFile(join(sandbox.root, "elsewhere", "note.md"), "outside\n");
  await linkDirectory(join(sandbox.root, "elsewhere"), join(sandbox.inbox, "joined"));
  const expected = ["inbox-entry-not-regular joined"];
  if (!fileSymlinkSkip) {
    await symlink(join(sandbox.root, "elsewhere", "note.md"), join(sandbox.inbox, "linked.md"), "file");
    expected.push("inbox-entry-not-regular linked.md");
  }
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 1);
  assert.deepEqual([...(await missesOf(sandbox))].sort(), expected.sort());
  assert.equal(remoteTip(sandbox, "canonical"), null);
});

void test("on Windows a link to a different file swapped in after the listing is a change, and the redo refuses it by name", { ...options, skip: fileSymlinkSkip }, async () => {
  const sandbox = await makeSandbox();
  await writeFile(join(sandbox.root, "outside.md"), "outside the inbox\n");
  const entryPath = join(sandbox.inbox, "first.md");
  let swapped = false;
  const access = windowsAccess(async (path) => {
    if (swapped || path !== entryPath) return;
    swapped = true;
    await rm(entryPath);
    await symlink(join(sandbox.root, "outside.md"), entryPath, "file");
  });
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const run = await runWorker(sandbox, jobPath, { inboxAccess: access });

  assert.equal(swapped, true, "the swap ran between the listing and the open");
  assert.equal(run.exitCode, 1);
  assert.deepEqual(await missesOf(sandbox), ["inbox-entry-not-regular first.md"]);
  assert.equal(remoteTip(sandbox, "canonical"), null);
});

void test("file IDs that differ only above 2^53 are different files, though they are equal as numbers", () => {
  const listed = 2n ** 53n;
  const opened = 2n ** 53n + 1n;
  assert.equal(Number(listed), Number(opened), "the control: as numbers the two IDs collide");
  assert.equal(sameFileIdentity({ inode: listed, device: 7n }, { ino: opened, dev: 7n }), false);
  assert.equal(sameFileIdentity({ inode: listed, device: 7n }, { ino: listed, dev: 7n }), true);
  assert.equal(sameFileIdentity({ inode: listed, device: 7n }, { ino: listed, dev: 8n }), false);
});
