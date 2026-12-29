import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, rmdir, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import { StartAttempts } from "../src/actions/start-attempts.ts";
import { FleetConnector } from "../src/connector.ts";
import { copyGit } from "../src/lane-copies/git.ts";
import { folderIdentity, LANE_COPY_SWEEP_INTERVAL_MS, LaneCopies } from "../src/lane-copies/lane-copies.ts";
import { linuxProcessFolders, moveCopy, outsideTerminal, terminalInCopy } from "../src/lane-copies/native.ts";
import { environment, fixture, free, git, made, running, unread, unreported, worked } from "./support/lane-copies-fixture.mts";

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
