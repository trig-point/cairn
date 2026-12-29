import { FleetConnector } from "../src/connector.ts";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { appendFile, mkdir, mkdtemp, readFile, realpath, rename, rm, rmdir, symlink, writeFile, chmod } from "node:fs/promises";
import { createServer, request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { inspect } from "node:util";
import { GITHUB_HOST } from "@cairn/contract/config";
import { startGitHubGitRelay } from "../src/github-git-relay.ts";
import { fetchBase, type FetchBase } from "../src/lane-copies/fetch-base.ts";
import { copyGit, runGit } from "../src/lane-copies/git.ts";
import { StartAttempts } from "../src/actions/start-attempts.ts";
import { linuxProcessFolders, moveCopy, outsideTerminal, terminalInCopy } from "../src/lane-copies/native.ts";
import { folderIdentity, LANE_COPY_SWEEP_INTERVAL_MS, LaneCopies } from "../src/lane-copies/lane-copies.ts";
import { describeCopies, type Merges } from "../src/lane-copies/list.ts";
import { mergedPullHolding } from "../src/lane-copies/merge-proof.ts";
import type { MergedPullRequest } from "@cairn/contract/fleet";
import { LaneCopyStore, type LaneCopy } from "../src/lane-copies/store.ts";

const environment = { ...process.env, GIT_CONFIG_GLOBAL: join(tmpdir(), "cairn-no-such-gitconfig"), GIT_CONFIG_NOSYSTEM: "1" };
const git = (cwd: string, ...args: string[]): string =>
  execFileSync("git", args, { cwd, env: environment, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true }).trim();

async function fixture(context: { after(run: () => Promise<void>): void }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "cairn-copies-test-")));
  const main = join(base, "main");
  const spawnRoot = join(base, "spawn");
  await mkdir(join(main, "sub"), { recursive: true });
  await mkdir(spawnRoot);
  git(base, "init", "-q", "-b", "trunk", main);
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@example.invalid"], ["core.longpaths", "true"]]) git(main, "config", key!, value!);
  await writeFile(join(main, ".gitignore"), "*.env\n");
  await writeFile(join(main, "sub", "file.txt"), "one\n");
  git(main, "add", ".");
  git(main, "commit", "-qm", "one");
  git(main, "remote", "add", "origin", `https://${GITHUB_HOST}/Owner/Repo.git`);
  const commit = git(main, "rev-parse", "HEAD");
  const store = new LaneCopyStore(join(base, "copies.sqlite"));
  context.after(async () => { store.close(); await rm(base, { recursive: true, force: true }); });
  const copies = (fetch: FetchBase = () => Promise.resolve({ base: "trunk", commit }), root = spawnRoot, merges: Merges = unread) =>
    new LaneCopies({ git: copyGit("git", environment), store, spawnRoot: root, windows: process.platform === "win32", fetchBase: fetch, merges });
  return { base, main, commit, store, copies };
}

const unread: Merges = { pulls: () => Promise.resolve({ kind: "unread" }), fetchPull: () => Promise.reject(new Error("no remote here")) };
/** As on Windows with a program in the folder: Git takes everything in it, and the folder itself stays. */
function heldFolder(store: LaneCopyStore, main: string, root: string, reported: unknown[] = []) {
  const real = copyGit("git", environment);
  return new LaneCopies({ store, spawnRoot: join(main, "..", "spawn"), windows: process.platform === "win32", merges: unread,
    fetchBase: () => Promise.reject(new Error("unused")), report: (_line, error) => reported.push(error),
    git: async (cwd, args, options) => {
      const answer = await real(cwd, args, options);
      if (args[0] !== "worktree" || args[1] !== "remove") return answer;
      await mkdir(root);
      throw new Error("the folder is open");
    } });
}

const unreported = (line: string) => assert.fail(line);

const request1 = (folder: string, attemptId = "attempt-1") => ({ attemptId, lane: "lane-abc-12", ticket: "ABC-12", folder });
const running = () => new AbortController().signal;
const free = () => Promise.resolve(undefined);

async function made(copies: LaneCopies, folder: string, attemptId?: string) {
  const result = await copies.make(request1(folder, attemptId), running(), free);
  assert.equal(result.kind, "copy");
  return (result as { copy: LaneCopy }).copy;
}

void describe("a lane's own copy", () => {
  void test("is a new branch at the fetched commit, in the same subfolder, and a repeat gives it again", async context => {
    const { base, main, commit, store, copies } = await fixture(context);
    assert.deepEqual(store.list(), []);
    assert.equal(existsSync(join(base, "copies.sqlite")), false);
    await writeFile(join(base, "file"), "");
    if (process.platform !== "win32") assert.throws(() => new LaneCopyStore(join(base, "file", "copies.sqlite")).list(), { code: "ENOTDIR" });
    const copy = await made(copies(), join(main, "sub"));
    assert.equal(git(copy.startFolder, "rev-parse", "HEAD", "--abbrev-ref", "HEAD"), `${commit}\n${copy.branch}`);
    assert.equal(copy.startFolder, join(copy.root, "sub"));
    assert.match(copy.branch, /^agent\/lane-abc-12-[0-9a-f]{6}$/u);
    assert.equal(git(main, "for-each-ref", "refs/cairn-copies"), "");
    assert.deepEqual(await made(copies(), join(main, "sub")), copy);
    const second = await made(copies(), main, "attempt-2");
    assert.deepEqual(await copies().others(copy, running(), unreported), [second.startFolder]);
    assert.deepEqual(await copies().others(second, running(), unreported), [copy.startFolder]);
    await copies().remove("attempt-2", free, running());
    assert.deepEqual(store.list(), [copy]);
  });

  void test("is not made outside a main checkout of GitHub, or under a checkout", async context => {
    const { base, main, copies } = await fixture(context);
    assert.equal((await copies().make(request1(base), running(), free)).kind, "as-today");
    git(main, "worktree", "add", "-q", join(base, "linked"));
    assert.equal((await copies().make(request1(join(base, "linked")), running(), free)).kind, "as-today");
    const nested = join(main, "sub");
    await assert.rejects(copies(undefined, nested).make(request1(main), running(), free), /paths\.spawnRoot/u);
    await assert.rejects(copies().make(request1(main), AbortSignal.abort(), free), { name: "AbortError" });
    git(main, "remote", "set-url", "origin", join(base, "elsewhere"));
    assert.equal((await copies().make(request1(main), running(), free)).kind, "as-today");
  });

  void test("is taken away after a failed start only while it holds nothing", async context => {
    const { main, commit, copies } = await fixture(context);
    const kept = async (change: (root: string) => Promise<unknown>, attemptId: string, written = false) => {
      const copy = await made(copies(), main, attemptId);
      await change(copy.root);
      const result = await copies().remove(attemptId, () => Promise.resolve(written ? "An agent may have started there." : undefined), running());
      assert.equal(existsSync(copy.root), !result.removed);
      return result.removed ? git(main, "branch", "--list", copy.branch) : "kept";
    };
    assert.equal(await kept(() => Promise.resolve(), "untouched"), "");
    assert.equal(await kept(root => writeFile(join(root, "local.env"), "x"), "ignored"), "kept");
    await appendFile(join(main, ".git", "info", "exclude"), "node_modules/\n");
    assert.equal(await kept(async root => {
      await mkdir(join(root, "node_modules"));
      await writeFile(join(root, "node_modules", "made.js"), "x");
    }, "rebuildable"), "kept");
    assert.equal(await kept(async root => {
      git(root, "update-index", "--assume-unchanged", "sub/file.txt");
      await appendFile(join(root, "sub", "file.txt"), "two\n");
    }, "assumed"), "kept");
    assert.equal(await kept(root => Promise.resolve(git(root, "commit", "-qm", "two", "--allow-empty")), "committed"), "kept");
    assert.equal(await kept(() => Promise.resolve(), "launched", true), "kept");
    assert.ok(commit);
  });

  void test("is listed with why it is there, and a push line that works from the main checkout once no agent runs in it", async context => {
    const { base, main, store, copies } = await fixture(context);
    assert.deepEqual([await copies().list([], running()), existsSync(join(base, "copies.sqlite"))], [[], false]);
    const first = await made(copies(), main);
    copies().markUsed(first.startFolder);
    const second = await made(copies(), main, "attempt-2");
    await copies().remove("attempt-2", free, running());
    assert.deepEqual(store.list().map(copy => copy.root), [first.root]);
    assert.notEqual(second.root, first.root);
    const line = async (panes: Parameters<LaneCopies["list"]>[0]) => (await copies().list(panes, running()))[0]!;
    const ended = await line([]);
    assert.deepEqual([ended.folder, ended.agent, ended.ticket, ended.branch, ended.why],
      [first.root, "lane-abc-12", "ABC-12", first.branch, "No agent runs there. It holds no work. Merge not read."]);
    const quoted = process.platform === "win32" ? `'${main}'` : `'${main.replaceAll("'", "'\\''")}'`;
    assert.equal(ended.push, `git -C ${quoted} push origin ${first.branch}`);
    assert.equal((await line([{ folders: [join(first.root, "sub")], agent: false }])).why,
      "No agent runs there. It holds no work. A terminal is still open there.");
    git(first.root, "commit", "-qm", "two", "--allow-empty");
    assert.equal((await line([])).why, "No agent runs there. It holds commits that exist nowhere else. Merge not read.");
    const unread = await line(undefined);
    assert.deepEqual([unread.why, unread.push], ["Cannot tell whether its agent runs.", undefined]);
    store.write({ ...first, phase: "adding" });
    const half = await line([]);
    assert.deepEqual([half.why, half.push], ["Half made: its start did not finish making it.", undefined]);
    store.write({ ...first, phase: "adding", kept: "Git could not take it away." });
    assert.equal((await line([])).why, "Half made: its start did not finish making it. Kept: Git could not take it away.");
    store.write({ ...first, kept: "Git could not take it away." });
    assert.match((await line([])).why, / Kept: Git could not take it away\.$/u);
    await rename(first.root, join(base, "gone"));
    assert.match((await line([])).why, /Its folder is away\./u);
  });

  void test("is looked into without locks and not at all while its agent runs, and a slow one costs its own line only", async context => {
    const { main, copies } = await fixture(context);
    const busy = await made(copies(), main);
    const slow = await made(copies(), main, "attempt-2");
    const quick = await made(copies(), main, "attempt-3");
    const calls: { cwd: string; args: readonly string[] }[] = [];
    const real = copyGit("git", environment);
    const limits = [] as AbortController[];
    const listed = await describeCopies([busy, slow, { ...quick, used: true }], (cwd, args, options) => {
      calls.push({ cwd, args });
      if (cwd !== slow.root) return real(cwd, args, options);
      // The slow folder never answers: only its own limit ends the wait.
      for (const limit of limits) {
        limit.abort();
        if (options?.signal?.aborted === true) break;
      }
      return new Promise<string>(() => undefined);
    }, { panes: [{ folders: [busy.root], agent: true }], signal: running(), windows: false,
      limit: () => { const limit = new AbortController(); limits.push(limit); return limit.signal; } });
    assert.deepEqual(listed.map(copy => copy.why), ["Its agent runs.",
      "No agent runs there. Cannot tell what it holds: reading it took too long.", "No agent runs there. It holds no work. Merge not read."]);
    assert.equal(listed[0]!.push, undefined);
    assert.equal(calls.some(call => call.cwd === busy.root), false);
    assert.ok(calls.every(call => call.args[0] === "--no-optional-locks"));
  });

  void test("are read at most four at a time, each limit starting with its own read, and none after the time for all of them", async context => {
    const { main, copies } = await fixture(context);
    const one = await made(copies(), main);
    const all = Array.from({ length: 6 }, () => one);
    const until = new AbortController();
    let limits = 0;
    const started: number[] = [];
    const reading = describeCopies(all, () => {
      started.push(limits);
      // Nothing answers, so only the time for all of them ends the reads.
      if (started.length === 4) setImmediate(() => { until.abort(); });
      return new Promise<string>(() => undefined);
    }, { panes: [], signal: running(), windows: false, until: until.signal, limit: () => { limits += 1; return new AbortController().signal; } });
    assert.deepEqual((await reading).map(copy => copy.why), all.map(() => "No agent runs there. Cannot tell what it holds: reading it took too long."));
    assert.deepEqual(started, [4, 4, 4, 4]);
    assert.equal(limits, 6);
  });

  void test("says no agent runs only when every agent's folder is resolved, and a deleted folder is no doubt", async context => {
    const { base, main, copies } = await fixture(context);
    const copy = await made(copies(), main);
    copies().markUsed(copy.startFolder);
    const link = join(base, "link");
    await symlink(copy.root, link, "junction");
    const why = async (panes: NonNullable<Parameters<LaneCopies["list"]>[0]>) => (await copies().list(panes, running()))[0]!.why;
    assert.equal(await why([{ folders: [link], agent: true }]), "Its agent runs.");
    const reported: string[] = [];
    const gone = [{ folders: [join(base, "nowhere")], agent: false }, { folders: [join(base, "removed")], agent: true }];
    const [deleted] = await copies().list(gone, running(), { report: line => reported.push(line) });
    assert.deepEqual([deleted!.why, reported], ["No agent runs there. It holds no work. Merge not read.", []]);
    // A name with a zero byte fails to resolve on every system, with a code other than ENOENT.
    const broken = join(base, "bad\0folder");
    assert.equal(await why([{ folders: [broken], agent: true }]), "Cannot tell whether its agent runs.");
    assert.equal(await why([{ folders: [broken], agent: false }]), "No agent runs there. It holds no work. Merge not read.");
    assert.equal(await why([{ folders: [], agent: true }]), "Cannot tell whether its agent runs.");
  });

  void test("offers to push the branch that is checked out in it, and none for a detached commit", async context => {
    const { main, copies } = await fixture(context);
    const copy = await made(copies(), main);
    const push = async () => (await copies().list([], running()))[0]!.push;
    git(copy.root, "switch", "-q", "-c", "own-branch");
    assert.match((await push())!, / push origin own-branch$/u);
    git(copy.root, "switch", "-q", "--detach");
    assert.equal(await push(), undefined);
  });

  void test("is an empty list only for a record that is not there, never for one that cannot be looked at", () => {
    assert.throws(() => new LaneCopyStore(join(tmpdir(), "cairn\0copies.sqlite")).list(), { code: "ERR_INVALID_ARG_VALUE" });
  });

  void test("half made is taken away and made new, unless it holds a file", async context => {
    const { main, store, copies } = await fixture(context);
    const copy = await made(copies(), main);
    store.write({ ...copy, phase: "adding" });
    await rm(join(copy.root, "sub", "file.txt"));
    await made(copies(), main);
    assert.equal(await readFile(join(copy.root, "sub", "file.txt"), "utf8"), "one\n");
    store.write({ ...copy, phase: "adding" });
    await writeFile(join(copy.root, "note"), "x");
    await assert.rejects(copies().make(request1(main), running(), free), /half-made copy for this start cannot be taken away/u);
    assert.ok(existsSync(join(copy.root, "note")));
  });

  void test("whose fetch runs past its time refuses and lets the repository's next start run", async context => {
    const { main, commit, copies } = await fixture(context);
    const limit = new AbortController();
    const one = copies(() => {
      if (limit.signal.aborted) return Promise.resolve({ base: "trunk", commit });
      limit.abort();
      return Promise.reject(limit.signal.reason as Error);
    });
    await assert.rejects(one.make(request1(main), limit.signal, free), /Run git fetch there, then repeat/u);
    await made(one, main, "attempt-2");
    const offline = copies(() => Promise.reject(new Error("offline")));
    await assert.rejects(offline.make(request1(main, "attempt-3"), running(), free), /fetch the main branch from GitHub/u);
    git(main, "update-ref", "refs/remotes/origin/trunk", commit);
    await assert.rejects(offline.make(request1(main, "attempt-4"), running(), free), /your checkout itself is fine/u);
  });

  void test("leaves no branch when a checkout filter fails", async context => {
    const { main, copies } = await fixture(context);
    await writeFile(join(main, ".git", "info", "attributes"), "*.txt filter=broken\n");
    git(main, "config", "filter.broken.smudge", "exit 1");
    git(main, "config", "filter.broken.required", "true");
    await assert.rejects(copies().make(request1(main), running(), free), /could not check out/u);
    assert.equal(git(main, "branch", "--list", "agent/*"), "");
  });

  void test("takes no other worktree with it, after a removal or a failed add", async context => {
    const { base, main, copies } = await fixture(context);
    git(main, "worktree", "add", "-q", "-b", "mine", join(base, "mine"));
    await made(copies(), main);
    await rename(join(base, "mine"), join(base, "moved"));
    assert.deepEqual(await copies().remove("attempt-1", free, running()), { removed: true });
    await writeFile(join(main, ".git", "info", "attributes"), "*.txt filter=broken\n");
    git(main, "config", "filter.broken.smudge", "exit 1");
    git(main, "config", "filter.broken.required", "true");
    await assert.rejects(copies().make(request1(main, "attempt-2"), running(), free), /could not check out/u);
    assert.match(git(main, "worktree", "list", "--porcelain"), /branch refs\/heads\/mine/u);
    git(main, "worktree", "repair", join(base, "moved"));
    assert.equal(git(join(base, "moved"), "rev-parse", "--abbrev-ref", "HEAD"), "mine");
  });

  void test("is one copy for calls made at once, and a removal waits for the make before it", async context => {
    const { main, commit, copies } = await fixture(context);
    const fetching = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const one = copies(async () => {
      fetching.resolve();
      await release.promise;
      return { base: "trunk", commit };
    });
    const [first, second] = [made(one, main), made(one, main)];
    await fetching.promise;
    const third = made(one, main);
    release.resolve();
    const [earliest, ...others] = await Promise.all([first, second, third]);
    assert.deepEqual(others, [earliest, earliest]);
    const held = Promise.withResolvers<void>();
    const asked = Promise.withResolvers<void>();
    const slow = copies(async () => {
      asked.resolve();
      await held.promise;
      return { base: "trunk", commit };
    });
    const making = made(slow, main, "attempt-2");
    await asked.promise;
    const removing = slow.remove("attempt-2", free, running());
    held.resolve();
    const copy = await making;
    assert.deepEqual(await removing, { removed: true });
    assert.equal(existsSync(copy.root), false);
  });

  void test("stays when its history says more than its status does", async context => {
    const { main, copies } = await fixture(context);
    const changes: [string, (root: string) => Promise<unknown>][] = [
      ["merge", root => {
        const side = git(main, "commit-tree", "HEAD^{tree}", "-p", "HEAD", "-m", "side");
        return Promise.resolve(git(root, "merge", "-q", "-s", "ours", "--no-commit", side));
      }],
      ["detached", root => {
        const branch = git(root, "rev-parse", "--abbrev-ref", "HEAD");
        git(root, "checkout", "-q", "--detach");
        git(root, "commit", "-qm", "two", "--allow-empty");
        return Promise.resolve(git(root, "checkout", "-q", branch));
      }],
      ["unreadable", async root => {
        const log = join(git(root, "rev-parse", "--absolute-git-dir"), "logs", "HEAD");
        await rm(log);
        await mkdir(log);
      }],
    ];
    for (const [attemptId, change] of changes) {
      const copy = await made(copies(), main, attemptId);
      await change(copy.root);
      assert.equal(git(copy.root, "status", "--porcelain"), "", attemptId);
      assert.partialDeepStrictEqual(await copies().remove(attemptId, free, running()), { removed: false, kept: attemptId === "unreadable" ? "Its history cannot be read." : "It holds changes or files." }, attemptId);
    }
  });

  void test("whose folder is away stays with its history, and goes when that shows nothing", async context => {
    const { base, main, copies } = await fixture(context);
    const copy = await made(copies(), main);
    const branch = git(copy.root, "rev-parse", "--abbrev-ref", "HEAD");
    git(copy.root, "checkout", "-q", "--detach");
    git(copy.root, "commit", "-qm", "two", "--allow-empty");
    git(copy.root, "checkout", "-q", branch);
    await rename(copy.root, join(base, "unmounted"));
    assert.partialDeepStrictEqual(await copies().remove("attempt-1", free, running()), { removed: false, kept: "Its folder is away." });
    assert.match(git(main, "worktree", "list", "--porcelain"), new RegExp(`branch refs/heads/${branch}`, "u"));
    assert.equal(git(main, "branch", "--list", branch) === "", false);
    await rename(join(base, "unmounted"), copy.root);
    assert.match(git(copy.root, "reflog", "--format=%gs"), /commit: two/u);
    const clean = await made(copies(), main, "attempt-2");
    await rename(clean.root, join(base, "gone"));
    assert.deepEqual(await copies().remove("attempt-2", free, running()), { removed: true });
    assert.equal(git(main, "branch", "--list", clean.branch), "");
  });

  void test("half made with a file cut short is taken away, and with other content stays", async context => {
    const { main, store, copies } = await fixture(context);
    for (const [attemptId, content, removed] of [["empty", "", true], ["beginning", "on", true], ["other", "ox", false], ["longer", "one\nmore\n", false]] as const) {
      const copy = await made(copies(), main, attemptId);
      store.write({ ...copy, phase: "adding" });
      await writeFile(join(copy.root, "sub", "file.txt"), content);
      assert.equal((await copies().remove(attemptId, free, running())).removed, removed, attemptId);
    }
    const ready = await made(copies(), main, "ready");
    await writeFile(join(ready.root, "sub", "file.txt"), "");
    assert.equal((await copies().remove("ready", free, running())).removed, false);
    if (process.platform !== "win32") {
      const moded = await made(copies(), main, "attempt-mode");
      store.write({ ...moded, phase: "adding" });
      await chmod(join(moded.root, "sub", "file.txt"), 0o755);
      assert.equal((await copies().remove("attempt-mode", free, running())).removed, false);
    }
  });

  void test("half made without a HEAD log is taken away and made new", async context => {
    const { main, store, copies } = await fixture(context);
    const copy = await made(copies(), main);
    store.write({ ...copy, phase: "adding" });
    await rm(join(git(copy.root, "rev-parse", "--absolute-git-dir"), "logs", "HEAD"));
    assert.equal((await made(copies(), main)).root, copy.root);
    assert.equal(store.read("attempt-1")!.phase, "ready");
  });

  void test("ends a removal's Git calls with its action, and lets the repository go on", async context => {
    const { main, store, commit } = await fixture(context);
    const limit = new AbortController();
    const real = copyGit("git", environment);
    let stuck = false;
    const one = new LaneCopies({ store, spawnRoot: join(main, "..", "spawn"), windows: false, merges: unread,
      fetchBase: () => Promise.resolve({ base: "trunk", commit }),
      git: (cwd, args, options) => {
        if (!stuck || !args.includes("read-tree")) return real(cwd, args, options);
        stuck = false;
        limit.abort();
        return real(cwd, args, options);
      } });
    const copy = await made(one, main);
    stuck = true;
    await assert.rejects(one.remove("attempt-1", free, limit.signal), /Could not take the copy away/u);
    assert.ok(existsSync(copy.root));
    assert.deepEqual(await one.remove("attempt-1", free, running()), { removed: true });
  });

  void test("emptied but not deleted is offered nowhere, says so, and goes with the next removal", async context => {
    const { main, store, copies } = await fixture(context);
    const copy = await made(copies(), main);
    const other = await made(copies(), main, "attempt-2");
    const reported: unknown[] = [];
    const held = heldFolder(store, main, copy.root, reported);
    const line = "The copy is gone; its empty folder is still open in a program:";
    assert.deepEqual(await held.remove("attempt-1", free, running()), { removed: false, kept: line, root: copy.root });
    assert.deepEqual(reported.map(String), ["Error: the folder is open"]);
    assert.deepEqual(await copies().others(other, running(), unreported), []);
    const listed = (await copies().list([{ folders: [copy.root], agent: false }], running()))[0]!;
    assert.deepEqual([listed.why, listed.push], [`The copy is gone; its empty folder is left: ${copy.root} Kept: Its empty folder could not be taken away.`, undefined]);
    assert.deepEqual(await copies().remove("attempt-1", free, running()), { removed: true });
    assert.equal(existsSync(copy.root), false);
    assert.equal(git(main, "branch", "--list", copy.branch), "");
    assert.equal(store.read("attempt-1")!.phase, "removed");
  });

  void test("emptied but not deleted stays once anything is put in it", async context => {
    const { main, store, copies } = await fixture(context);
    const copy = await made(copies(), main);
    await heldFolder(store, main, copy.root).remove("attempt-1", free, running());
    await writeFile(join(copy.root, "note"), "x");
    assert.deepEqual(await copies().remove("attempt-1", free, running()), { removed: false, kept: "Its folder is no longer a checkout.", root: copy.root });
    assert.equal(await readFile(join(copy.root, "note"), "utf8"), "x");
    assert.equal((await copies().list([], running()))[0]!.why, "No agent runs there. Its folder is no longer a checkout. Kept: Its folder is no longer a checkout.");
  });

  void test("emptied down to empty folders is cleared by the next removal", async context => {
    const { main, store, copies } = await fixture(context);
    const copy = await made(copies(), main);
    await heldFolder(store, main, copy.root).remove("attempt-1", free, running());
    await mkdir(join(copy.root, "packages", "one"), { recursive: true });
    assert.deepEqual(await copies().remove("attempt-1", free, running()), { removed: true });
    assert.equal(existsSync(copy.root), false);
    assert.equal(git(main, "branch", "--list", copy.branch), "");
  });

  void test("emptied stays for a file or a junction deep inside", async context => {
    const { main, store, copies } = await fixture(context);
    for (const [attemptId, put] of [
      ["file", (folder: string) => writeFile(join(folder, "note"), "x")],
      ["junction", (folder: string) => symlink(main, join(folder, "link"), "junction")],
    ] as const) {
      const copy = await made(copies(), main, attemptId);
      await heldFolder(store, main, copy.root).remove(attemptId, free, running());
      const deep = join(copy.root, "packages", "one");
      await mkdir(deep, { recursive: true });
      await put(deep);
      assert.deepEqual(await copies().remove(attemptId, free, running()), { removed: false, kept: "Its folder is no longer a checkout.", root: copy.root }, attemptId);
    }
  });

  void test("half made and emptied is listed as gone, not as half made", async context => {
    const { main, store, copies } = await fixture(context);
    const copy = await made(copies(), main);
    store.write({ ...copy, phase: "adding" });
    await heldFolder(store, main, copy.root).remove("attempt-1", free, running());
    assert.equal((await copies().list([], running()))[0]!.why, `The copy is gone; its empty folder is left: ${copy.root} Kept: Its empty folder could not be taken away.`);
  });

  void test("that cannot be checked stays named beside the other copies of its ticket", async context => {
    const { base, main, store, copies } = await fixture(context);
    const copy = await made(copies(), main);
    const second = await made(copies(), main, "attempt-2");
    const third = await made(copies(), main, "attempt-3");
    store.write({ ...second, mainCheckout: join(base, "away") });
    const reported: string[] = [];
    assert.deepEqual(await copies().others(copy, running(), line => reported.push(line)), [second.startFolder, third.startFolder]);
    assert.deepEqual(reported, [`Could not check another copy: ${second.root}`]);
  });

  void test("leaves a branch and a folder that were already there", async context => {
    const { main, store, copies } = await fixture(context);
    const copy = await made(copies(), main);
    await copies().remove("attempt-1", free, running());
    git(main, "branch", copy.branch, copy.commit);
    await assert.rejects(copies().make(request1(main), running(), free), /branch name is already taken/u);
    assert.notEqual(git(main, "branch", "--list", copy.branch), "");
    assert.equal(store.read("attempt-1")!.phase, "removed");
  });

  void test("asks whether it is in use before a half-made one is taken away, and names no Git text", async context => {
    const { base, main, store, copies } = await fixture(context);
    const copy = await made(copies(), main);
    store.write({ ...copy, phase: "adding" });
    await assert.rejects(copies().make(request1(main), running(), () => Promise.resolve("A terminal is still open there.")), /cannot be taken away/u);
    assert.ok(existsSync(copy.root));
    let open = 0;
    const failing = new LaneCopies({ store, spawnRoot: base, windows: false, merges: unread, fetchBase: () => Promise.reject(new Error("unused")),
      git: (cwd, args, options) => {
        if (args.includes("user.name")) return Promise.reject(new Error("Command failed: git config\nfatal: bad config"));
        open += 1;
        return copyGit("git", environment)(cwd, args, options).finally(() => { open -= 1; });
      } });
    await assert.rejects(failing.make(request1(main, "attempt-2"), running(), free), { message: "Could not check Git config." });
    assert.equal(open, 0);
  });

  void test("on Windows ends the whole process tree of a Git step past its limit", async context => {
    const { base } = await fixture(context);
    const limit = new AbortController();
    const ended: number[] = [];
    const run = runGit(process.execPath, ["-e", "setInterval(() => {}, 1000)"], base, environment, limit.signal, "win32", pid => {
      ended.push(pid);
      process.kill(pid);
      return Promise.resolve("killed");
    });
    const rejected = assert.rejects(run);
    limit.abort();
    await rejected;
    assert.equal(ended.length, 1);
  });

  void test("ends a Git process past its limit before it settles", async context => {
    const { base } = await fixture(context);
    const pidFile = join(base, "pid");
    const limit = new AbortController();
    const run = runGit(process.execPath, ["-e", "require('fs').writeFileSync(process.argv[1], String(process.pid)); setInterval(() => {}, 1000)", pidFile],
      base, environment, limit.signal);
    const ended = assert.rejects(run);
    while (!existsSync(pidFile) || await readFile(pidFile, "utf8") === "") await new Promise(resolve => setImmediate(resolve));
    const pid = Number(await readFile(pidFile, "utf8"));
    limit.abort();
    await ended;
    assert.throws(() => process.kill(pid, 0), { code: "ESRCH" });
  });
});

void describe("the fetch for a copy", () => {
  void test("goes through the relay when the owner has a token, and the access stays out of filters and errors", async context => {
    const { base, main, commit, copies } = await fixture(context);
    const served = join(base, "served");
    git(base, "clone", "-q", "--bare", main, join(served, "Owner", "Repo.git"));
    let broken = false;
    const upstream = createServer((input, response) => {
      const url = new URL(input.url!, "http://upstream");
      if (broken) { response.writeHead(500).end(); return; }
      const backend = spawn("git", ["http-backend"], { windowsHide: true, env: { ...environment, GIT_PROJECT_ROOT: served, GIT_HTTP_EXPORT_ALL: "1",
        PATH_INFO: url.pathname, QUERY_STRING: url.search.slice(1), REQUEST_METHOD: input.method, CONTENT_TYPE: input.headers["content-type"] ?? "",
        ...(input.headers["content-encoding"] === undefined ? {} : { HTTP_CONTENT_ENCODING: input.headers["content-encoding"] }) } });
      input.pipe(backend.stdin).on("error", () => response.destroy());
      const chunks: Buffer[] = [];
      backend.stdout.on("data", (chunk: Buffer) => chunks.push(chunk));
      backend.on("close", () => {
        const output = Buffer.concat(chunks);
        const split = output.indexOf("\r\n\r\n");
        const type = /Content-Type: (\S+)/u.exec(output.subarray(0, split).toString())?.[1] ?? "text/plain";
        response.writeHead(200, { "content-type": type }).end(output.subarray(split + 4));
      });
    });
    await once(upstream.listen(0, "127.0.0.1"), "listening");
    const { port } = upstream.address() as { port: number };
    const access = "a".repeat(64);
    const relay = await startGitHubGitRelay(0, () => Promise.resolve({ kind: "available", token: "fake-token" }), { lane: access, scheduler: "b".repeat(64) },
      (options, receive) => request({ ...options, protocol: "http:", hostname: "127.0.0.1", port }, receive));
    context.after(async () => { await relay.close(); upstream.close(); });
    const seen = join(base, "filter-environment");
    await writeFile(join(main, ".git", "info", "attributes"), "*.txt filter=spy\n");
    git(main, "config", "filter.spy.smudge", `env > '${seen.replaceAll("\\", "/")}'; cat`);
    const through = fetchBase(copyGit("git", environment), "git", environment, {
      tokenFor: () => Promise.resolve({ kind: "available", token: "fake-token" }),
      route: () => Promise.resolve({ port: relay.port, access }),
    });
    const copy = await made(copies(through), main);
    assert.equal(copy.commit, commit);
    assert.doesNotMatch(await readFile(seen, "utf8"), new RegExp(access, "u"));
    assert.equal(existsSync(join(main, ".git", "FETCH_HEAD")), false);
    assert.equal(git(main, "for-each-ref", "refs/remotes", "refs/cairn-copies"), "");
    broken = true;
    const refused = await copies(through).make(request1(main, "attempt-2"), running(), free).catch((error: unknown) => error);
    assert.doesNotMatch(inspect(refused, { depth: 6 }), new RegExp(access, "u"));
    assert.match(String(refused), /Could not fetch/u);
  });

  void test("keeps the access out of the error when Git fails quoting its config", { skip: process.platform === "win32" }, async context => {
    const { base, main, copies } = await fixture(context);
    const quoting = join(base, "quoting-git");
    await writeFile(quoting, "#!/bin/sh\ncase \"$*\" in *--symref*) env | grep GIT_CONFIG_VALUE >&2; exit 1;; esac\nexec git \"$@\"\n", { mode: 0o755 });
    const access = "c".repeat(64);
    const through = fetchBase(copyGit("git", environment), quoting, environment, {
      tokenFor: () => Promise.resolve({ kind: "available", token: "fake-token" }),
      route: () => Promise.resolve({ port: 1, access }),
    });
    const refused = await copies(through).make(request1(main), running(), free).catch((error: unknown) => error);
    assert.match(String(refused), /Could not fetch/u);
    assert.doesNotMatch(inspect(refused, { depth: 8 }), new RegExp(access, "u"));
  });
});

const NOWHERE = "It holds commits that exist nowhere else.";

/** A copy whose agent committed one file, and the pull requests GitHub would name for it. */
async function worked(context: { after(run: () => Promise<void>): void }) {
  const made1 = await fixture(context);
  const { main } = made1;
  await appendFile(join(main, ".git", "info", "exclude"), "node_modules/\ndist\n.DS_Store\n");
  const copies = made1.copies();
  const copy = await made(copies, main);
  copies.markUsed(copy.startFolder);
  const commit = async (name: string) => {
    await writeFile(join(copy.root, name), name);
    git(copy.root, "add", name);
    git(copy.root, "commit", "-qm", name);
    return git(copy.root, "rev-parse", "HEAD");
  };
  const tip = await commit("work.txt");
  const pull = (more: Partial<MergedPullRequest> = {}): MergedPullRequest =>
    ({ number: 7, head: tip, base: "trunk", branch: copy.branch, createdAt: new Date(Date.parse(copy.createdAt) + 1000).toISOString(), ...more });
  const asked: string[][] = [];
  const why = async (pulls: readonly MergedPullRequest[] | null = [pull()], fetchPull: Merges["fetchPull"] = unread.fetchPull) => {
    const merges: Merges = { fetchPull, pulls: (_repository, branches) => {
      asked.push([...branches]);
      return Promise.resolve(pulls === null ? { kind: "unread" } : { kind: "read", pulls: [...pulls], truncatedBranches: [] });
    } };
    const [line] = await made1.copies(undefined, undefined, merges).list([], running());
    return line!.why.replace("No agent runs there. ", "");
  };
  return { ...made1, copy, tip, commit, pull, why, asked };
}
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

async function reclaimable(context: { after(run: () => Promise<void>): void }) {
  const work = await worked(context);
  const { copy, main } = work;
  const ended = Date.now();
  const due = ended + LANE_COPY_SWEEP_INTERVAL_MS;
  const logs: string[] = [];
  let lookups = 0;
  let pulls = [work.pull()];
  const copies = work.copies(undefined, undefined, { ...unread, pulls: () => {
    lookups++;
    return Promise.resolve({ kind: "read", pulls, truncatedBranches: [] });
  } });
  copies.recordAgentEnds([], ended, () => undefined);
  const beside = join(copy.root, "..", `.cairn-removing-${copy.id}`);
  const move = async (from: string, to: string) => {
    if (existsSync(to)) throw new Error("Destination exists");
    await rename(from, to);
  };
  const sweep = (options: Partial<Parameters<LaneCopies["sweepAfterMerge"]>[0]> = {}, now = due) =>
    copies.sweepAfterMerge({ inUse: free, move, log: line => logs.push(line), ...options }, now, running());
  const squash = () => {
    git(main, "merge", "-q", "--squash", copy.branch);
    git(main, "commit", "-qm", "squashed");
  };
  return { ...work, createCopies: work.copies, copies, sweep, ended, due, logs, beside, move, squash, lookups: () => lookups,
    mergedHead: (head: string) => { pulls = [work.pull({ head })]; } };
}

void describe("post-merge copy cleanup", () => {
  void test("removes an amended copy after a squash merge and leaves a linked target", async context => {
    const { base, copy, main, store, sweep, squash, mergedHead, copies, logs } = await reclaimable(context);
    git(copy.root, "commit", "-q", "--amend", "-m", "amended");
    const tip = git(copy.root, "rev-parse", "HEAD");
    mergedHead(tip);
    squash();
    git(main, "config", `branch.${copy.branch}.remote`, "origin");
    await mkdir(join(base, "target"));
    await writeFile(join(base, "target", "keep"), "untouched");
    await mkdir(join(copy.root, "node_modules"));
    await symlink(join(base, "target"), join(copy.root, "node_modules", "linked"), process.platform === "win32" ? "junction" : "dir");
    await sweep({ move: moveCopy });
    assert.equal(existsSync(copy.root), false);
    assert.equal(await readFile(join(base, "target", "keep"), "utf8"), "untouched");
    assert.equal(git(main, "branch", "--list", copy.branch), "");
    assert.doesNotMatch(git(main, "config", "--local", "--name-only", "--list"), /branch\.agent\//u);
    assert.equal(store.read(copy.attemptId)?.phase, "removed");
    assert.match(copies.startRefusal(copy.startFolder)!, /removed after the merge/u);
    assert.match(logs[0]!, new RegExp(tip, "u"));
  });

  void test("cleans a merged legacy copy whose record never named used", async context => {
    const { copy, store, copies, ended, squash, sweep } = await reclaimable(context);
    const legacy = Object.fromEntries(Object.entries(copy).filter(([field]) => field !== "used")) as typeof copy;
    store.write(legacy);
    squash();
    copies.recordAgentEnds([], ended, () => undefined);
    assert.equal(store.read(copy.attemptId)?.used, true);
    await sweep();
    assert.equal(existsSync(copy.root), false);
  });

  void test("keeps the failed start reason when observing agent ends", async context => {
    const { copy, store, copies, ended } = await reclaimable(context);
    const kept = "A terminal is still open there.";
    store.write({ ...copy, kept });
    copies.recordAgentEnds([], ended, () => undefined);
    assert.deepEqual(store.read(copy.attemptId), { ...copy, kept });
  });

  void test("lists a merge from another branch and shows the branch mismatch once", async context => {
    const { copy, store, createCopies, pull } = await reclaimable(context);
    git(copy.root, "switch", "-qc", "other");
    store.write({ ...store.read(copy.attemptId)!, kept: "Its recorded branch is not checked out." });
    const copies = createCopies(undefined, undefined, { ...unread, pulls: (_repository, branches) =>
      Promise.resolve({ kind: "read", pulls: branches.includes("other") ? [pull({ branch: "other" })] : [], truncatedBranches: [] }) });
    const why = (await copies.list([], running()))[0]!.why;
    assert.match(why, /Merged, nothing would be lost/u);
    assert.equal(why.match(/Its recorded branch is not checked out\./gu)?.length, 1);
  });

  void test("lists the squash merge during the grace period", async context => {
    const { copies, squash } = await reclaimable(context);
    squash();
    assert.match((await copies.list([], running()))[0]!.why, /Merged, nothing would be lost.*Waiting an hour/u);
  });

  void test("clears an unread observation reason when the agent is seen running", async context => {
    const { copy, copies, store, ended } = await reclaimable(context);
    copies.markUsed(copy.root);
    copies.recordAgentEnds([], ended, () => "The agent list could not be read.");
    copies.recordAgentEnds([copy.root], ended, () => undefined);
    assert.equal(store.read(copy.attemptId)?.kept, undefined);
  });

  void test("a failed restore keeps its reason on the next sweep", async context => {
    const { copy, beside, sweep, move, store } = await reclaimable(context);
    await sweep({ move: async (from, to) => {
      await move(from, to);
      if (to === beside) {
        await mkdir(copy.root);
        await writeFile(join(to, "new.txt"), "new work");
      }
    } });
    const reason = store.read(copy.attemptId)?.kept;
    assert.match(reason ?? "", /Could not put it back/u);
    await sweep();
    assert.equal(store.read(copy.attemptId)?.kept, reason);
    await rmdir(copy.root);
    await sweep();
    assert.equal(await readFile(join(copy.root, "new.txt"), "utf8"), "new work");
    assert.equal(existsSync(beside), false);
    assert.equal(store.read(copy.attemptId)?.removal, undefined);
    assert.equal(store.read(copy.attemptId)?.kept, "It holds changes or files.");
  });

  void test("native move refuses an existing sibling directory", async context => {
    const { copy, beside } = await reclaimable(context);
    await mkdir(beside);
    await assert.rejects(moveCopy(copy.root, beside));
    assert.equal(existsSync(copy.root), true);
    assert.equal(existsSync(beside), true);
  });

  void test("connector cleanup respects live holds before removing a merged copy", async context => {
    for (const hold of ["running agent", "permission switch", "open terminal", "clear"]) {
      await context.test(hold, async row => {
        const { copy, copies, due, squash } = await reclaimable(row);
        squash();
        const link = {};
        let reads = 0;
        const state = {
          options: { laneCopies: copies, credential: { nodeId: "node" },
            daemonClient: { request: () => Promise.resolve({ panes: hold === "open terminal" ? [{ cwd: copy.root }] : [] }) },
            agentIdentities: { hintWriter: { idle: () => Promise.resolve() }, port: { herdrSession: "herdr",
              read: () => Promise.resolve({ kind: "ok", records: hold === "permission switch"
                ? [{ herdrSession: "herdr", switch: { state: "waiting", home: { cwd: copy.root } } }] : [] }) } } },
          startAttempts: { unconfirmedStartInCopy: () => false },
          daemonGeneration: 1, herdrRun: { decided: () => true, missing: new Map() }, controlLink: link,
          listedPanes: [], get latestAgentList() {
            return { agents: ++reads > 1 && hold === "running agent" ? [{ cwd: copy.root }] : [] };
          },
          nextCopyObservation: 0, nextCopyDiagnostic: new Map(), onDiagnostic: () => undefined,
        };
        row.mock.method(Date, "now", () => due);
        const clean: unknown = Reflect.get(FleetConnector.prototype, "cleanMergedCopies");
        assert.equal(typeof clean, "function");
        if (typeof clean !== "function") assert.fail("Cleanup entry point is missing");
        try { await Reflect.apply(clean, state, [link]); }
        finally { row.mock.restoreAll(); }
        assert.equal(existsSync(copy.root), hold !== "clear");
      });
    }
  });

  void test("waits an hour from the persisted end and clears it when an agent returns", async context => {
    const { copy, store, copies, ended, due, sweep, lookups } = await reclaimable(context);
    assert.equal(copies.claimSweep(ended), true);
    store.close();
    assert.equal(copies.claimSweep(due - 1), false);
    assert.equal(copies.claimSweep(due), true);
    await sweep({}, due - 1);
    assert.equal(lookups(), 0);
    assert.equal(store.read(copy.attemptId)?.lastAgentEndedAt, ended);
    copies.markUsed(copy.startFolder);
    await sweep();
    assert.equal(lookups(), 0);
    assert.equal(store.read(copy.attemptId)?.lastAgentEndedAt, undefined);
  });

  void test("keeps a merged copy without its marker", async context => {
    const { copy, sweep, lookups } = await reclaimable(context);
    await rm(join(git(copy.root, "rev-parse", "--absolute-git-dir"), "cairn-copy.json"));
    await sweep();
    assert.equal(lookups(), 1);
    assert.equal(existsSync(copy.root), true);
  });

  void test("leaves manually unregistered copies out of the list", async context => {
    const { copy, copies, main } = await reclaimable(context);
    git(main, "worktree", "remove", copy.root);
    assert.deepEqual(await copies.list([], running()), []);
  });

  void test("keeps copies when the host cannot read the merge", async context => {
    const { copy, createCopies, due, move, store } = await reclaimable(context);
    await createCopies().sweepAfterMerge({ inUse: free, move, log: unreported }, due, running());
    assert.equal(store.read(copy.attemptId)?.removal, undefined);
    assert.equal(existsSync(copy.root), true);
  });

  void test("keeps copies with live agents terminals switches missing agents or unconfirmed starts", async context => {
    const { copy, copies, sweep, lookups } = await reclaimable(context);
    for (const reason of ["Agent active", "Terminal open", "Permission switch open", "Agent missing after restart", "Start unconfirmed"]) {
      await context.test(reason, async () => {
        await sweep({ inUse: () => Promise.resolve(reason) });
        assert.equal(lookups(), ["Agent active", "Terminal open", "Permission switch open", "Agent missing after restart", "Start unconfirmed"].indexOf(reason) + 1);
        assert.match((await copies.list(undefined, running()))[0]!.why, new RegExp(reason, "u"));
        assert.equal(existsSync(copy.root), true);
      });
    }
  });

  void test("looks up fifty ended copies before reading any checkout", async context => {
    const { copy, store, main, createCopies, due, move, pull, ended } = await reclaimable(context);
    const others = Array.from({ length: 49 }, (_, index) => ({
      ...copy, attemptId: `older-${index}`, branch: `agent/older-${index}`, root: join(main, "..", `older-${index}`),
      mainCheckout: join(main, "..", "unavailable"), lastAgentEndedAt: ended,
    }));
    store.write({ ...copy, phase: "removed" });
    for (const other of others) store.write(other);
    store.write({ ...copy, attemptId: "merged-last", lastAgentEndedAt: ended });
    const batches: (readonly string[])[] = [];
    const copies = createCopies(undefined, undefined, { ...unread, pulls: (_repository, branches) => {
      batches.push(branches);
      return Promise.resolve({ kind: "read", pulls: [pull()], truncatedBranches: [] });
    } });
    await copies.sweepAfterMerge({ inUse: free, move, log: () => undefined }, due, running());
    assert.deepEqual(batches, [[...others.map(other => other.branch), copy.branch]]);
    assert.equal(existsSync(copy.root), false);
  });

  void test("an unconfirmed start in another copy keeps only that copy", async context => {
    const { base, copy, createCopies, due, main, move, pull, ended } = await reclaimable(context);
    const attempts = new StartAttempts(base, "node");
    try {
      const bootstrap = createCopies();
      const other = await made(bootstrap, main, "other-attempt");
      bootstrap.markUsed(other.root);
      bootstrap.recordAgentEnds([], ended, () => undefined);
      git(other.root, "commit", "--allow-empty", "-qm", "other work");
      const otherPull = pull({ branch: other.branch, head: git(other.root, "rev-parse", "HEAD") });
      assert.equal(attempts.journalLaunch("other-start", 1, "pane", "lane", undefined, undefined, other.root), "ok");
      attempts.endLaunchWrite("other-start", true);
      const copies = createCopies(undefined, undefined, { ...unread, pulls: () =>
        Promise.resolve({ kind: "read", pulls: [pull(), otherPull], truncatedBranches: [] }) });
      await copies.sweepAfterMerge({ move, log: () => undefined, inUse: record => Promise.resolve(
        attempts.unconfirmedStartInCopy(record.root) ? "Start unconfirmed" : undefined) }, due, running());
      assert.equal(existsSync(copy.root), false);
      assert.equal(existsSync(other.root), true);
    } finally { attempts.close(); }
  });

  void test("uses lsof folders even when it prints a warning", async () => {
    const lsof = () => Promise.resolve({ stdout: "p12\0fcwd\0n/copy/sub\0", stderr: "lsof: WARNING: cannot stat mount" });
    assert.equal(await outsideTerminal("/copy", running(), "darwin", lsof), true);
  });

  void test("an unread repository cannot block cleanup in another repository", async context => {
    const { base, copy, store, createCopies, due, move, pull } = await reclaimable(context);
    const unreadCopy = { ...store.read(copy.attemptId)!, attemptId: "unread", repository: "Owner/Unavailable", root: join(base, "unavailable") };
    const saved = store.read(copy.attemptId)!;
    store.write({ ...saved, phase: "removed" });
    store.write(unreadCopy);
    store.write({ ...saved, attemptId: "readable" });
    const copies = createCopies(undefined, undefined, { ...unread, pulls: repository => Promise.resolve(
      repository === unreadCopy.repository ? { kind: "unread" } : { kind: "read", pulls: [pull()], truncatedBranches: [] }) });
    await copies.sweepAfterMerge({ move, log: () => undefined, inUse: free }, due, running());
    assert.equal(existsSync(copy.root), false);
    assert.match(store.read("unread")?.kept ?? "", /merges could not be read/u);
  });

  void test("Linux process discovery skips an inaccessible working directory", { skip: process.getuid === undefined }, async context => {
    const { base } = await fixture(context);
    await mkdir(join(base, "101"));
    await mkdir(join(base, "102"));
    const folders = await linuxProcessFolders(running(), base, process.getuid?.() ?? 0, path => {
      if (path === join(base, "101", "cwd")) return Promise.reject(Object.assign(new Error("Denied"), { code: "EACCES" }));
      return Promise.resolve("/held");
    });
    assert.deepEqual(folders, ["/held"]);
  });

  void test("a terminal with an unreadable unrelated folder does not hide a held folder", async () => {
    const root = join(tmpdir(), "held-copy");
    const denied = () => Promise.reject(Object.assign(new Error("Denied"), { code: "EACCES" }));
    const unrelated = { cwd: join(tmpdir(), "unrelated") };
    assert.equal(await terminalInCopy(root, [unrelated], running(), denied), undefined);
    assert.equal((await terminalInCopy(root, [unrelated, { cwd: root }], running(), denied))?.kind, "held");
    assert.equal((await terminalInCopy(root, [{ ...unrelated, agent: "claude" }], running(), denied))?.kind, "unread");
  });

  void test("a merged copy on another branch records why it stays", async context => {
    const { copy, copies, store, sweep } = await reclaimable(context);
    git(copy.root, "switch", "-qc", "other");
    assert.match((await copies.list([], running()))[0]!.why, /recorded branch/u);
    await sweep();
    assert.match(store.read(copy.attemptId)?.kept ?? "", /recorded branch/u);
    git(copy.root, "switch", "-q", copy.branch);
    await sweep();
    assert.equal(store.read(copy.attemptId)?.kept, undefined);
    assert.equal(store.read(copy.attemptId)?.removal, undefined);
  });

  void test("saves a blocked agent end and replaces the hold when the agent ends", async context => {
    const { copy, copies, store, ended } = await reclaimable(context);
    copies.markUsed(copy.root);
    const reason = "An agent has not returned.";
    copies.recordAgentEnds([], ended, () => reason);
    assert.equal(store.read(copy.attemptId)?.lastAgentEndedAt, undefined);
    assert.equal(store.read(copy.attemptId)?.kept, reason);
    copies.recordAgentEnds([], ended, () => undefined);
    assert.equal(store.read(copy.attemptId)?.lastAgentEndedAt, ended);
    assert.match(store.read(copy.attemptId)?.kept ?? "", /Waiting an hour/u);
  });

  void test("records why approved cleanup cannot unregister an occupied original path", async context => {
    const { copy, store, sweep, move, beside } = await reclaimable(context);
    const identity = await folderIdentity(copy.root);
    await move(copy.root, beside);
    await mkdir(copy.root);
    store.write({ ...store.read(copy.attemptId)!, removal: { aside: beside, identity, tip: copy.commit, pull: 7, step: "unregistering" } });
    await sweep();
    assert.equal(store.read(copy.attemptId)?.kept, "The original folder is occupied.");
  });

  void test("reports a locked file as open and keeps the merged copy", async context => {
    const { main, copy, store, pull, due, move } = await reclaimable(context);
    const real = copyGit("git", environment);
    const copies = new LaneCopies({ store, spawnRoot: join(main, "..", "spawn"), windows: process.platform === "win32",
      fetchBase: () => Promise.reject(new Error("unused")), merges: { ...unread,
        pulls: () => Promise.resolve({ kind: "read", pulls: [pull()], truncatedBranches: [] }) },
      git: (cwd, args, options) => args.includes("status")
        ? Promise.reject(Object.assign(new Error("Locked file"), { code: "EBUSY" })) : real(cwd, args, options) });
    await copies.sweepAfterMerge({ inUse: free, move, log: () => undefined }, due, running());
    assert.equal(store.read(copy.attemptId)?.kept, "A program has a file open.");
    assert.equal(existsSync(copy.root), true);
  });

  void test("clears the removal intent when a move fails with the original folder intact", async context => {
    const { copy, copies, sweep, store } = await reclaimable(context);
    await sweep({ move: () => Promise.reject(new Error("Move refused")) });
    assert.equal(existsSync(copy.root), true);
    assert.equal(store.read(copy.attemptId)?.removal, undefined);
    assert.equal(copies.startRefusal(copy.root), undefined);
  });

  void test("restores the moved copy when a file appears or a terminal is found at its new path", async context => {
    const { copy, beside, sweep, move, copies } = await reclaimable(context);
    await sweep({ inUse: (_copy, path) => Promise.resolve(path === beside ? "Terminal open" : undefined) });
    assert.equal(existsSync(copy.root), true);
    assert.equal(existsSync(beside), false);
    await sweep({ move: async (from, to) => {
      await move(from, to);
      if (to === beside) {
        assert.match(copies.startRefusal(copy.root)!, /being removed/u);
        await writeFile(join(to, "new.txt"), "new work");
      }
    } });
    assert.equal(await readFile(join(copy.root, "new.txt"), "utf8"), "new work");
    assert.equal(existsSync(beside), false);
  });

  void test("leaves a moved copy aside when its old path has been taken", async context => {
    const { copy, beside, sweep, move, store, copies } = await reclaimable(context);
    await sweep({ move: async (from, to) => {
      await move(from, to);
      if (to === beside) {
        await mkdir(copy.root);
        await writeFile(join(to, "new.txt"), "new work");
      }
    } });
    assert.equal(await readFile(join(beside, "new.txt"), "utf8"), "new work");
    assert.equal(store.read(copy.attemptId)?.removal?.aside, beside);
    assert.match((await copies.list([], running()))[0]!.why, /Could not put it back/u);
  });

  void test("resumes each recorded point of an interrupted removal", async context => {
    for (const step of ["before move", "moving", "deleting", "unregistering", "branch"] as const) {
      await context.test(step, async phase => {
        const { copy, beside, move, main, store, sweep, tip, pull } = await reclaimable(phase);
        const identity = await folderIdentity(copy.root);
        if (step !== "before move") await move(copy.root, beside);
        if (step === "deleting") await rm(join(beside, ".git"));
        if (step === "unregistering" || step === "branch") await rm(beside, { recursive: true });
        if (step === "branch") git(main, "worktree", "remove", copy.root);
        store.write({ ...store.read(copy.attemptId)!, removal: { aside: beside, tip, identity, pull: pull().number,
          step: step === "before move" ? "moving" : step } });
        store.close();
        await sweep();
        assert.equal(existsSync(beside), false);
        const restored = step === "before move" || step === "moving";
        assert.equal(existsSync(copy.root), restored);
        assert.equal(store.read(copy.attemptId)?.phase, restored ? "ready" : "removed");
        if (restored) assert.equal(store.read(copy.attemptId)?.removal, undefined);
        assert.equal(git(main, "for-each-ref", "--format=%(refname:short)", `refs/heads/${copy.branch}`), restored ? copy.branch : "");
      });
    }
  });

  void test("keeps a branch advanced between the last comparison and deletion", async context => {
    const { main, copy, store, tip, pull, due } = await reclaimable(context);
    git(main, "commit", "--allow-empty", "-qm", "independent work");
    const newTip = git(main, "rev-parse", "HEAD");
    const real = copyGit("git", environment);
    const copies = new LaneCopies({ store, spawnRoot: join(main, "..", "spawn"), windows: process.platform === "win32",
      fetchBase: () => Promise.reject(new Error("unused")), merges: unread,
      git: async (cwd, args, options) => {
        if ((args[0] === "update-ref" && args.includes("-d") && args.includes(`refs/heads/${copy.branch}`))
          || args[0] === "branch" && args.includes("-D") && args.includes(copy.branch)) {
          git(main, "update-ref", `refs/heads/${copy.branch}`, newTip);
        }
        return await real(cwd, args, options);
      } });
    await rm(copy.root, { recursive: true });
    git(main, "worktree", "remove", copy.root);
    const aside = join(copy.root, "..", `.cairn-removing-${copy.id}`);
    store.write({ ...store.read(copy.attemptId)!, removal: { aside, tip, identity: "already unregistered", pull: pull().number, step: "branch" } });
    await copies.sweepAfterMerge({ inUse: free, move: rename, log: () => undefined }, due, running());
    assert.equal(git(main, "rev-parse", copy.branch), newTip);
    assert.match(store.read(copy.attemptId)?.kept ?? "", /branch changed/u);
  });

});
