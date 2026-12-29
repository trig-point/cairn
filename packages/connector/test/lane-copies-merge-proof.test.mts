import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, test } from "node:test";
import type { MergedPullRequest } from "@cairn/contract/fleet";
import { copyGit, runGit } from "../src/lane-copies/git.ts";
import { describeCopies } from "../src/lane-copies/list.ts";
import { mergedPullHolding } from "../src/lane-copies/merge-proof.ts";
import { environment, fixture, free, git, made, running, unread, worked } from "./support/lane-copies-fixture.mts";

const NOWHERE = "It holds commits that exist nowhere else.";
const SAFE = "Merged, nothing would be lost.";

void describe("what would be lost with a lane's copy", () => {
  void test("is nothing after a squash merge, rebuildable folders and system junk included", async context => {
    const { main, copy, why, asked } = await worked(context);
    git(main, "merge", "-q", "--squash", copy.branch);
    git(main, "commit", "-qm", "squashed");
    await mkdir(join(copy.root, "node_modules", "a"), { recursive: true });
    await writeFile(join(copy.root, "node_modules", "a", "index.js"), "x");
    await writeFile(join(copy.root, ".DS_Store"), "x");
    assert.equal(await why(), SAFE);
    assert.deepEqual(asked, [[copy.branch]]);
  });

  const holds = "It holds changes or files.";
  const checkout = "It holds another checkout or repository.";
  const cases: readonly (readonly [string, string, (made2: Awaited<ReturnType<typeof worked>>) => Promise<unknown>])[] = [
    ["a changed file", holds, ({ copy }) => appendFile(join(copy.root, "work.txt"), "more")],
    ["an untracked file", holds, ({ copy }) => writeFile(join(copy.root, "new.txt"), "x")],
    ["an ignored file outside the rebuildable folders", holds, ({ copy }) => writeFile(join(copy.root, "local.env"), "x")],
    ["a change Git is told to hide", holds, async ({ copy }) => {
      git(copy.root, "update-index", "--assume-unchanged", "work.txt");
      await appendFile(join(copy.root, "work.txt"), "more");
    }],
    ["an operation under way", holds, async ({ copy, tip }) =>
      writeFile(join(git(copy.root, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD"), `${tip}\n`)],
    ["a repository inside an ignored folder", checkout, async ({ copy }) => {
      await mkdir(join(copy.root, "node_modules", "dep"), { recursive: true });
      git(copy.root, "init", "-q", join("node_modules", "dep", "nested"));
    }],
    ["a bare repository inside an ignored folder", checkout, async ({ copy }) => {
      await mkdir(join(copy.root, "node_modules"), { recursive: true });
      git(copy.root, "init", "-q", "--bare", join("node_modules", "nested.git"));
    }],
    ["a submodule's history", checkout, async ({ copy }) => {
      const kept = join(git(copy.root, "rev-parse", "--absolute-git-dir"), "modules", "dep");
      await mkdir(kept, { recursive: true });
    }],
  ];
  for (const [name, expected, change] of cases) {
    void test(`is ${name}, merged or not, and GitHub is not asked`, async context => {
      const made2 = await worked(context);
      await change(made2);
      assert.equal(await made2.why(), expected);
      assert.deepEqual(made2.asked, []);
    });
  }

  void test("is a commit that no merged pull request, other branch, tag or remote ref holds", async context => {
    const { main, tip, commit, why } = await worked(context);
    assert.equal(await why([]), `${NOWHERE} No merged pull request holds it.`);
    assert.equal(await why(null), `${NOWHERE} Merge not read.`);
    const later = await commit("after-merge.txt");
    assert.equal(await why(), `${NOWHERE} No merged pull request holds it.`);
    for (const ref of ["refs/heads/other", "refs/tags/kept", "refs/remotes/origin/pushed"]) {
      git(main, "update-ref", ref, later);
      assert.equal(await why([]), "It holds no work. No merged pull request holds it.", ref);
      git(main, "update-ref", "-d", ref);
    }
    assert.ok(tip);
  });

  void test("is not an amended commit, but is a commit left by a checkout from a detached head", async context => {
    const { copy, pull, why } = await worked(context);
    git(copy.root, "commit", "-q", "--amend", "-m", "amended");
    const amended = git(copy.root, "rev-parse", "HEAD");
    assert.equal(await why([pull({ head: amended })]), SAFE);
    git(copy.root, "switch", "-q", "--detach");
    git(copy.root, "commit", "-qm", "aside", "--allow-empty");
    git(copy.root, "switch", "-q", copy.branch);
    assert.equal(await why([pull({ head: amended })]), `Merged, but it holds commits that exist nowhere else.`);
  });

  void test("is proved only by a pull request into the base branch, made after the copy, from one of its branches", async context => {
    const { copy, commit, pull, why } = await worked(context);
    const none = `${NOWHERE} No merged pull request holds it.`;
    assert.equal(await why([pull({ base: "other" })]), none);
    assert.equal(await why([pull({ createdAt: new Date(Date.parse(copy.createdAt) - 1000).toISOString() })]), none);
    assert.equal(await why([pull({ branch: "somebody-else" })]), none);
    await commit("unpushed.txt");
    assert.equal(await why([pull()]), none);
  });

  void test("is compared with a head fetched from the pull request when the checkout lacks it", async context => {
    const { base, main, copy, tip, pull, why } = await worked(context);
    const remote = join(base, "remote");
    git(base, "clone", "-q", main, remote);
    git(remote, "fetch", "-q", "origin", copy.branch);
    git(remote, "switch", "-qc", "review", tip);
    git(remote, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-qm", "on GitHub", "--allow-empty");
    const head = git(remote, "rev-parse", "HEAD");
    assert.equal(await why([pull({ head })], (checkout, _repository, _number, ref) =>
      Promise.resolve(void git(checkout, "fetch", "-q", remote, `+review:${ref}`))), SAFE);
    assert.equal(git(main, "for-each-ref", "refs/cairn-copies"), "");
    assert.equal(await why([pull({ head: "0".repeat(40) })]), `${NOWHERE} Merge not read.`);
  });

  void test("forgives an ignored file only below a folder the commit holds nothing in", async context => {
    const { main, copy, tip, commit, pull, why } = await worked(context);
    await appendFile(join(main, ".git", "info", "exclude"), "*.env\ndist/*\n");
    await mkdir(join(copy.root, "dist", "sub"), { recursive: true });
    await writeFile(join(copy.root, "dist", "out.js"), "x");
    await writeFile(join(copy.root, "dist", "sub", "out.js"), "x");
    assert.equal(await why(), SAFE);
    await mkdir(join(copy.root, "build"));
    const script = await commit(join("build", "run.sh"));
    await writeFile(join(copy.root, "build", ".env"), "x");
    assert.equal(await why([pull({ head: script })]), "It holds changes or files.");
    assert.notEqual(script, tip);
  });

  void test("leaves no fetched ref behind, and keeps the error, when the time for the proof runs out", async context => {
    const { main, copy, pull } = await worked(context);
    const real = copyGit("git", environment);
    const ends = new AbortController();
    const limited: typeof real = (cwd, args, options) => real(cwd, args, { ...options, signal: ends.signal });
    await assert.rejects(mergedPullHolding(limited, real, copy, [pull({ head: "1".repeat(40) })], [], (checkout, _repository, _number, ref) => {
      git(checkout, "update-ref", ref, "HEAD");
      ends.abort();
      return Promise.reject(new Error("the fetch was cut"));
    }, ends.signal), /the fetch was cut/u);
    assert.equal(git(main, "for-each-ref", "refs/cairn-copies"), "");
  });


  void test("a successful Git status with stderr cannot prove the copy empty", async context => {
    const { copy, store } = await worked(context);
    const real = copyGit("git", environment);
    const injected: typeof real = (cwd, args, options) => {
      if (!args.includes("status")) return real(cwd, args, options);
      return runGit(process.execPath, ["-e", "process.stderr.write('cannot read\\n')"], cwd, environment,
        undefined, undefined, undefined, undefined, options?.rejectStderr);
    };
    const errors: unknown[] = [];
    const [line] = await describeCopies([store.read(copy.attemptId)!], injected, { panes: [], signal: running(), windows: false,
      report: (_line, error) => { errors.push(error); } });
    assert.match(String(errors[0]), /cannot read/u);
    assert.match(line!.why, /could not be read/u);
  });

  void test("a failed operation marker read keeps the copy and reports the error", {
    skip: process.platform === "win32",
  }, async context => {
    const { copy, copies } = await worked(context);
    const marker = join(git(copy.root, "rev-parse", "--absolute-git-dir"), "MERGE_HEAD");
    await symlink(marker, marker);
    const errors: unknown[] = [];
    const [line] = await copies().list([], running(), { report: (_line, error) => { errors.push(error); } });
    assert.match(line!.why, /could not be read \(ELOOP\)/u);
    assert.match(String(errors[0]), /ELOOP/u);
  });

  void test("an unreadable folder keeps the copy even when Git exits successfully", {
    skip: process.platform === "win32" || process.getuid?.() === 0,
  }, async context => {
    const { copy, why } = await worked(context);
    const locked = join(copy.root, "private");
    await mkdir(locked);
    await writeFile(join(locked, "file"), "work");
    await chmod(locked, 0);
    try {
      assert.equal(git(copy.root, "status", "--porcelain"), "");
      assert.match(await why(), /could not be read/u);
    } finally {
      await chmod(locked, 0o700);
    }
  });

  void test("a copy used by an agent still gets its merge answer after removal was refused", async context => {
    const { copy, copies, why } = await worked(context);
    const removed = await copies().remove(copy.attemptId, free, running());
    assert.equal(removed.removed, false);
    assert.equal(await why(), `${SAFE} Kept: ${removed.kept}`);
    assert.equal(await why(null), `${NOWHERE} Merge not read. Kept: ${removed.kept}`);
  });

  void test("a copy whose pane never opened keeps ignored files", async context => {
    const { main, copies } = await fixture(context);
    const copy = await made(copies(), main);
    await mkdir(join(copy.root, "node_modules"));
    await writeFile(join(copy.root, "node_modules", "cached.env"), "work");
    await appendFile(join(main, ".git", "info", "exclude"), "node_modules/\n");
    const [line] = await copies().list([], running());
    assert.match(line!.why, /It holds changes or files/u);
  });

  void test("a truncated merge read applies only to its branches and still accepts a matching pull", async context => {
    const { main, copies, copy, pull } = await worked(context);
    const second = await made(copies(), main, "attempt-2");
    copies().markUsed(second.startFolder);
    const list = async (pulls: MergedPullRequest[]) => copies(undefined, undefined, {
      ...unread,
      pulls: () => Promise.resolve({ kind: "read", pulls, truncatedBranches: [copy.branch] }),
    }).list([], running());
    const [first, other] = await list([]);
    assert.match(first!.why, /Merge not read/u);
    assert.match(other!.why, /No merged pull request holds it/u);
    const [proved] = await list([pull()]);
    assert.match(proved!.why, /Merged, nothing would be lost/u);
  });

  void test("a failed ref deletion preserves proof or fetch error and is retried on the next proof", async context => {
    const { main, copy, tip, pull } = await worked(context);
    const remoteHead = git(main, "commit-tree", `${tip}^{tree}`, "-p", tip, "-m", "remote");
    const real = copyGit("git", environment);
    const firstError = new Error("fetch failed");
    const cleanupError = new Error("deletion failed");
    const failDelete = () => Promise.reject(cleanupError);
    const errors: unknown[] = [];
    const report = (_line: string, error: unknown) => { errors.push(error); };
    const ref = `refs/cairn-copies/${copy.id}-pull`;
    const missing = pull({ head: "1".repeat(40) });
    const present = pull({ head: remoteHead });
    await assert.rejects(mergedPullHolding(real, failDelete, copy, [missing], [tip], async () => {
      await real(main, ["update-ref", ref, remoteHead]);
      throw firstError;
    }, running(), report), firstError);
    assert.deepEqual(errors, [cleanupError]);
    const proved = await mergedPullHolding(real, real, copy, [present], [tip], unread.fetchPull, running(), report);
    assert.equal(await proved?.holds(tip), true);
    assert.equal(git(main, "for-each-ref", "refs/cairn-copies"), "");
    const withoutHead: typeof real = (cwd, args, options) => args.at(-1) === `${remoteHead}^{commit}`
      ? Promise.reject(Object.assign(new Error("missing"), { code: 1 }))
      : real(cwd, args, options);
    const fetched = await mergedPullHolding(withoutHead, failDelete, copy, [present], [tip],
      async () => { await real(main, ["update-ref", ref, remoteHead]); }, running(), report);
    assert.equal(await fetched?.holds(tip), true);
    assert.deepEqual(errors, [cleanupError, cleanupError]);
  });

  void test("asks GitHub once for a repository, whatever the number of its copies", async context => {
    const { main, copies, why, asked } = await worked(context);
    const second = await made(copies(), main, "attempt-2");
    copies().markUsed(second.startFolder);
    await why();
    assert.equal(asked.length, 1);
    assert.equal(asked[0]!.includes(second.branch), true);
  });
});
