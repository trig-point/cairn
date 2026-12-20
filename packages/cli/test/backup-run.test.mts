import assert from "node:assert/strict";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { runBackupCommand } from "../src/backup/commands.ts";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { linkDirectory } from "../../../test-support/symlink.mts";
import { backupBranch, gitBlobId } from "../src/backup/format.ts";
import type { GitRunner } from "../src/backup/git.ts";
import { readStatus } from "../src/backup/status-file.ts";
import {
  BACKUP_TEST_HANG_CEILING_MILLISECONDS,
  blobAt,
  createAppStore,
  everyBlob,
  gitIn,
  jobFor,
  makeSandbox,
  NODE_ID,
  remoteTip,
  roleDirectory,
  runWorker,
  sandboxEnvironment,
  sentinelToken,
  treePaths,
  writeJob,
  type Sandbox,
} from "./support/backup-sandbox.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

void test("foreground backup run reports elapsed time and preserves controller exit and Windows lock refusal", options, async () => {
  for (const platform of ["darwin", "win32"] as const) {
    const clock = new SteppedAdmissionClock();
    const progress: string[] = [];
    const lines: string[] = [];
    const pending = runBackupCommand(["run", "--job", "unused"], {
      environment: {}, platform, clock, print: line => lines.push(line), progress: { isTerminal: true, write: text => progress.push(text) },
      wiring: { nodeProgram: process.execPath, nodeArguments: ["-e", "process.exit(7)"], cliEntry: "unused" },
      windowsRun: { wrapPorts: ports => ({ ...ports, takeRunLock: () => Promise.resolve({ kind: "busy" }) }) },
    });
    clock.step(2_100);
    assert.match(progress.join(""), /running backup \(2s\)/u);
    assert.equal(await pending, platform === "win32" ? 1 : 7);
    assert.equal(clock.pendingTimers(), 0);
    if (platform === "win32") assert.deepEqual(lines, ["already-running"]);
    else assert.deepEqual(lines, []);
  }
});

async function statusOf(sandbox: Sandbox, role: "canonical" | "app-store") {
  const reading = await readStatus(join(roleDirectory(sandbox, role), "status.json"));
  assert.equal(reading.kind, "read");
  return reading.kind === "read" ? reading.status : assert.fail("no status");
}

function storeRows(bytes: Buffer, directory: string, query: string): Promise<unknown[]> {
  const path = join(directory, `extracted-${String(Math.random()).slice(2)}.db`);
  return writeFile(path, bytes).then(() => {
    const database = new DatabaseSync(path, { readOnly: true });
    try {
      return database.prepare(query).all().map((row) => ({ ...row }));
    } finally {
      database.close();
    }
  });
}

void test("a canonical run pushes the inbox and the write-lock store, and an unchanged second run pushes nothing", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const first = await runWorker(sandbox, jobPath);

  assert.equal(first.exitCode, 0, first.lines.join("\n"));
  const commit = remoteTip(sandbox, "canonical");
  assert.ok(commit !== null);
  assert.deepEqual(treePaths(sandbox, commit).sort(), [".gitattributes", "RESTORE.md", "inbox/first.md", "manifest.json", "stores/corpus-write-lock.db"]);
  assert.equal(blobAt(sandbox, commit, "inbox/first.md").toString("utf8"), "# First\n\nstaged before the backup\n");
  const status = await statusOf(sandbox, "canonical");
  assert.equal(status.lastAttempt.outcome, "pushed");
  assert.deepEqual(status.lastSuccess, { at: status.lastAttempt.finishedAt, commit, outcome: "pushed" });

  const second = await runWorker(sandbox, jobPath);

  assert.equal(second.exitCode, 0, second.lines.join("\n"));
  assert.match(second.lines.join("\n"), /unchanged/u);
  assert.equal(remoteTip(sandbox, "canonical"), commit, "no new commit for unchanged sources");
  assert.equal((await statusOf(sandbox, "canonical")).lastAttempt.outcome, "unchanged");
});

void test("rows that exist only in the WAL reach the pushed store", options, async () => {
  const sandbox = await makeSandbox();
  const writer = createAppStore(sandbox.appStore);
  writer.exec("PRAGMA wal_autocheckpoint = 0");
  for (const note of ["wal one", "wal two", "wal three"]) writer.prepare("INSERT INTO audit_entries (note) VALUES (?)").run(note);
  assert.ok((await stat(`${sandbox.appStore}-wal`)).size > 0, "the rows sit in the WAL");
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "app-store"));

  let run: Awaited<ReturnType<typeof runWorker>>;
  try {
    run = await runWorker(sandbox, jobPath);
  } finally {
    writer.close();
  }

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  const commit = remoteTip(sandbox, "app-store") ?? assert.fail("nothing pushed");
  const notes = await storeRows(blobAt(sandbox, commit, "stores/aidb-hub.db"), sandbox.root, "SELECT note FROM audit_entries WHERE note LIKE 'wal %' ORDER BY id");
  assert.deepEqual(notes, [{ note: "wal one" }, { note: "wal two" }, { note: "wal three" }]);
});

void test("a deleted row's bytes never reach the pushed store", options, async () => {
  const sandbox = await makeSandbox();
  const marker = "DELETED-ROW-MARKER-5c1e9a";
  const writer = new DatabaseSync(sandbox.appStore);
  writer.prepare("INSERT INTO audit_entries (note) VALUES (?)").run(marker);
  writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  writer.prepare("DELETE FROM audit_entries WHERE note = ?").run(marker);
  writer.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  writer.close();
  assert.ok((await readFile(sandbox.appStore)).includes(marker), "control: the source file still holds the deleted bytes");
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "app-store"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  const commit = remoteTip(sandbox, "app-store") ?? assert.fail("nothing pushed");
  assert.equal(everyBlob(sandbox, commit).includes(marker), false);
});

void test("the live store keeps Litestream's tables and the pushed copy has neither", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "app-store"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  const tablesQuery = "SELECT name FROM sqlite_schema WHERE type = 'table' AND name LIKE '_litestream%' ORDER BY name";
  const live = new DatabaseSync(sandbox.appStore, { readOnly: true });
  try {
    assert.deepEqual(live.prepare(tablesQuery).all().map((row) => ({ ...row })), [{ name: "_litestream_lock" }, { name: "_litestream_seq" }]);
  } finally {
    live.close();
  }
  const commit = remoteTip(sandbox, "app-store") ?? assert.fail("nothing pushed");
  assert.deepEqual(await storeRows(blobAt(sandbox, commit, "stores/aidb-hub.db"), sandbox.root, tablesQuery), []);
  const manifest = JSON.parse(blobAt(sandbox, commit, "manifest.json").toString("utf8")) as { stores: Array<{ migrationVersion: number }> };
  assert.equal(manifest.stores[0]?.migrationVersion, 3);
});

void test("a credential in a store value fails the run by name and pushes nothing", options, async () => {
  const sandbox = await makeSandbox();
  const writer = new DatabaseSync(sandbox.appStore);
  writer.prepare("INSERT INTO audit_entries (id, note) VALUES (7, ?)").run(`pasted ${sentinelToken()} by mistake`);
  writer.close();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "app-store"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 1);
  assert.equal(remoteTip(sandbox, "app-store"), null);
  const status = await statusOf(sandbox, "app-store");
  assert.deepEqual(status.lastAttempt.misses, ["store-secret aidb-hub.db audit_entries.note row 2 GitHub personal access token"]);
  assert.equal(JSON.stringify(status).includes(sentinelToken()), false, "the status never carries the value");
});

void test("a credential in a BLOB value is found through the latin1 decode", options, async () => {
  const sandbox = await makeSandbox();
  const blob = Buffer.concat([Buffer.from([0xff, 0x00]), Buffer.from(sentinelToken())]);
  assert.throws(() => new TextDecoder("utf-8", { fatal: true }).decode(blob), "control: the BLOB is not valid UTF-8, so only the latin1 reading can see it");
  const writer = new DatabaseSync(sandbox.appStore);
  writer.prepare("INSERT INTO meta (key, value) VALUES ('raw', ?)").run(blob);
  writer.close();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "app-store"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 1);
  assert.match((await statusOf(sandbox, "app-store")).lastAttempt.misses.join("\n"), /^store-secret aidb-hub\.db meta\.value row 1 GitHub/mu);
});

/** Distinctive enough that its presence anywhere in a diagnostic means the value leaked. */
const VALUE_FRAGMENT = "qzvbnm";

function assignment(space = " "): string {
  return `password${space}= "${VALUE_FRAGMENT.repeat(4)}"`;
}

function utf16be(text: string): Buffer {
  return Buffer.from(text, "utf16le").swap16();
}

/** Seeded, so the false-positive control reads the same bytes on every run. */
function seededBytes(seed: number, length: number): Buffer {
  let state = seed >>> 0;
  const bytes = Buffer.alloc(length);
  for (let index = 0; index < length; index += 1) {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    bytes[index] = (mixed ^ (mixed >>> 14)) & 0xff;
  }
  return bytes;
}

async function runAppStoreWith(setup: (store: DatabaseSync) => void): Promise<{ sandbox: Sandbox; run: Awaited<ReturnType<typeof runWorker>> }> {
  const sandbox = await makeSandbox();
  const writer = new DatabaseSync(sandbox.appStore);
  try {
    setup(writer);
  } finally {
    writer.close();
  }
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "app-store"));
  return { sandbox, run: await runWorker(sandbox, jobPath) };
}

async function assertRefusedWithoutTheValue(sandbox: Sandbox, role: "canonical" | "app-store", run: Awaited<ReturnType<typeof runWorker>>, misses: readonly string[]): Promise<void> {
  assert.equal(run.exitCode, 1, run.lines.join("\n"));
  assert.equal(remoteTip(sandbox, role), null, "nothing is pushed");
  assert.deepEqual((await statusOf(sandbox, role)).lastAttempt.misses, misses);
  const statusText = await readFile(join(roleDirectory(sandbox, role), "status.json"), "utf8");
  assert.equal(statusText.includes(VALUE_FRAGMENT), false, "the status file carries no part of the value");
  assert.equal(run.lines.join("\n").includes(VALUE_FRAGMENT), false, "stdout carries no part of the value");
}

void test("an inbox entry written in UTF-16LE with its byte order mark is scanned in that encoding and nothing is pushed", options, async () => {
  const sandbox = await makeSandbox();
  await writeFile(join(sandbox.inbox, "wide.md"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(`# Wide\n\n${assignment()}\n`, "utf16le")]));
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const run = await runWorker(sandbox, jobPath);

  await assertRefusedWithoutTheValue(sandbox, "canonical", run, ["inbox-secret wide.md credential assignment line 3"]);
});

for (const [name, blob] of [
  ["64 KiB of seeded random bytes", seededBytes(20260929, 64 * 1024)],
  ["clean UTF-16LE text with its byte order mark", Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("meeting notes: the rollout moves to Tuesday\n", "utf16le")])],
  ["clean UTF-16BE text", utf16be("meeting notes: the rollout moves to Tuesday\n")],
] as const) {
  void test(`control: a BLOB of ${name} raises no miss under any reading`, options, async () => {
    const { sandbox, run } = await runAppStoreWith((store) => {
      store.prepare("INSERT INTO meta (key, value) VALUES ('raw', ?)").run(blob);
    });

    assert.equal(run.exitCode, 0, run.lines.join("\n"));
    assert.ok(remoteTip(sandbox, "app-store") !== null, "the run pushed");
    assert.deepEqual((await statusOf(sandbox, "app-store")).lastAttempt.misses, []);
  });
}

void test("a clean run beside a credential file in the store's directory succeeds and the tree lacks it", options, async () => {
  const sandbox = await makeSandbox();
  await writeFile(join(sandbox.stateHome, "cairn", "agent-auth.json"), JSON.stringify({ token: sentinelToken() }));
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  const commit = remoteTip(sandbox, "canonical") ?? assert.fail("nothing pushed");
  assert.equal(everyBlob(sandbox, commit).includes(sentinelToken()), false);
  assert.equal(treePaths(sandbox, commit).some((path) => path.includes("agent-auth")), false);
});

void test("an established corpus with its required store removed refuses backup and preserves its last success", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  assert.equal((await runWorker(sandbox, jobPath)).exitCode, 0);
  const previousTip = remoteTip(sandbox, "canonical");
  const previousSuccess = (await statusOf(sandbox, "canonical")).lastSuccess;
  assert.ok(previousTip);
  assert.ok(previousSuccess);
  await rm(sandbox.writeLockStore);

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 1);
  assert.equal(remoteTip(sandbox, "canonical"), previousTip);
  assert.deepEqual((await statusOf(sandbox, "canonical")).lastSuccess, previousSuccess);
  assert.deepEqual((await statusOf(sandbox, "canonical")).lastAttempt.misses, ["store-missing corpus-write-lock.db"]);
  assert.equal(existsSync(sandbox.writeLockStore), false);
});

void test("a store that cannot be snapshotted fails the run naming it, and the previous backup stays the branch tip", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  assert.equal((await runWorker(sandbox, jobPath)).exitCode, 0);
  const complete = remoteTip(sandbox, "canonical");
  await rm(`${sandbox.writeLockStore}-wal`, { force: true });
  await rm(`${sandbox.writeLockStore}-shm`, { force: true });
  await writeFile(sandbox.writeLockStore, "this is not a database");
  await writeFile(join(sandbox.inbox, "second.md"), "# Second\n");

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 1);
  assert.match((await statusOf(sandbox, "canonical")).lastAttempt.misses.join("\n"), /^store-snapshot-failed corpus-write-lock\.db /u);
  assert.equal(remoteTip(sandbox, "canonical"), complete, "no partial snapshot is pushed as if complete");
});

void test("an inbox that is itself a symlink fails the run by name", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  await rm(sandbox.inbox, { recursive: true });
  await mkdir(join(sandbox.root, "real-inbox"));
  await linkDirectory(join(sandbox.root, "real-inbox"), sandbox.inbox);

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 1);
  assert.deepEqual((await statusOf(sandbox, "canonical")).lastAttempt.misses, ["inbox-entry-not-regular ."]);
});

void test("a writer's temporary file mid-write is left out and the run stays clean", options, async () => {
  const sandbox = await makeSandbox();
  await writeFile(join(sandbox.inbox, ".0123456789abcdef.tmp"), "half a document");
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  const commit = remoteTip(sandbox, "canonical") ?? assert.fail("nothing pushed");
  assert.equal(treePaths(sandbox, commit).some((path) => path.endsWith(".tmp")), false);
  assert.ok(treePaths(sandbox, commit).includes("inbox/first.md"), "the staged entry beside it is backed up");
  assert.equal(blobAt(sandbox, commit, "inbox/first.md").toString("utf8"), "# First\n\nstaged before the backup\n");
  assert.deepEqual((await statusOf(sandbox, "canonical")).lastAttempt.excluded, []);
});

void test("a non-markdown file is left out and named in the status", options, async () => {
  const sandbox = await makeSandbox();
  await writeFile(join(sandbox.inbox, "scratch.txt"), "not an entry\n");
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  assert.deepEqual((await statusOf(sandbox, "canonical")).lastAttempt.excluded, ["scratch.txt"]);
});

void test("an entry added between the two listings is picked up by one redo from empty staging", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  let calls = 0;

  const run = await runWorker(sandbox, jobPath, {
    betweenInboxListings: async () => {
      calls += 1;
      if (calls === 1) await writeFile(join(sandbox.inbox, "late.md"), "# Late\n");
    },
  });

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  assert.equal(calls, 2);
  const commit = remoteTip(sandbox, "canonical") ?? assert.fail("nothing pushed");
  assert.deepEqual(treePaths(sandbox, commit).filter((path) => path.startsWith("inbox/")).sort(), ["inbox/first.md", "inbox/late.md"]);
});

void test("an inbox root swapped for a symlink to an outside directory between the listings fails by name and pushes nothing", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const outside = join(sandbox.root, "outside");
  await mkdir(outside);
  await writeFile(join(outside, "outside.md"), "# Not the inbox\n");
  let calls = 0;

  const run = await runWorker(sandbox, jobPath, {
    betweenInboxListings: async () => {
      calls += 1;
      if (calls !== 1) return;
      await rename(sandbox.inbox, join(sandbox.root, "inbox-moved"));
      await linkDirectory(outside, sandbox.inbox);
    },
  });

  assert.equal(run.exitCode, 1);
  assert.deepEqual((await statusOf(sandbox, "canonical")).lastAttempt.misses, ["inbox-entry-not-regular ."]);
  assert.equal(remoteTip(sandbox, "canonical"), null);
});

void test("an inbox that changes during both listings fails inbox-changing and pushes nothing", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  let calls = 0;

  const run = await runWorker(sandbox, jobPath, {
    betweenInboxListings: async () => {
      calls += 1;
      await writeFile(join(sandbox.inbox, `late-${String(calls)}.md`), "# Late\n");
    },
  });

  assert.equal(run.exitCode, 1);
  assert.deepEqual((await statusOf(sandbox, "canonical")).lastAttempt.misses, ["inbox-changing"]);
  assert.equal(remoteTip(sandbox, "canonical"), null);
});

void test("a credential in an inbox entry fails the run naming the entry, kind and line", options, async () => {
  const sandbox = await makeSandbox();
  await writeFile(join(sandbox.inbox, "leak.md"), `# Leak\n\n${sentinelToken()}\n`);
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 1);
  assert.deepEqual((await statusOf(sandbox, "canonical")).lastAttempt.misses, ["inbox-secret leak.md GitHub personal access token line 3"]);
  assert.equal(remoteTip(sandbox, "canonical"), null);
});

void test("a hostile global git config changes no blob", options, async () => {
  const sandbox = await makeSandbox();
  const crlf = Buffer.from("# Windows\r\nline two\r\n", "utf8");
  await writeFile(join(sandbox.inbox, "crlf.md"), crlf);
  const hooks = join(sandbox.home, "hooks");
  await mkdir(hooks);
  await writeFile(join(hooks, "pre-push"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
  await writeFile(join(sandbox.home, "ignore-everything"), "*.md\n*.db\n*\n");
  const hostile = [
    "[core]",
    `  excludesFile = ${JSON.stringify(join(sandbox.home, "ignore-everything").replaceAll("\\", "/"))}`,
    "  autocrlf = true",
    `  hooksPath = ${JSON.stringify(hooks.replaceAll("\\", "/"))}`,
    "[filter \"hostile\"]",
    "  clean = sed s/line/LINE/",
    "  required = true",
    "[commit]",
    "  gpgSign = true",
    "[user]",
    "  email =",
    "",
  ].join("\n");
  await writeFile(join(sandbox.home, ".gitconfig"), hostile);
  await mkdir(join(sandbox.home, ".config", "git"), { recursive: true });
  await writeFile(join(sandbox.home, ".config", "git", "config"), hostile);
  await writeFile(join(sandbox.home, ".config", "git", "attributes"), "* filter=hostile\n");
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const underHostileConfig = execFileSync("git", ["hash-object", "--path", "crlf.md", join(sandbox.inbox, "crlf.md")], {
    env: sandboxEnvironment(sandbox),
    encoding: "utf8",
    windowsHide: true,
  }).trim();
  assert.notEqual(underHostileConfig, gitBlobId(crlf), "control: without isolation the hostile config changes the blob");

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  const commit = remoteTip(sandbox, "canonical") ?? assert.fail("nothing pushed");
  assert.deepEqual(blobAt(sandbox, commit, "inbox/crlf.md"), crlf);
  assert.deepEqual(treePaths(sandbox, commit).sort(), [".gitattributes", "RESTORE.md", "inbox/crlf.md", "inbox/first.md", "manifest.json", "stores/corpus-write-lock.db"]);
});

void test("a name with a space and a decomposed accent keeps its exact bytes in the tree", options, async () => {
  const sandbox = await makeSandbox();
  const decomposed = "café notes.md";
  await writeFile(join(sandbox.inbox, decomposed), "# Cafe\n");
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  const commit = remoteTip(sandbox, "canonical") ?? assert.fail("nothing pushed");
  assert.ok(treePaths(sandbox, commit).includes(`inbox/${decomposed}`), treePaths(sandbox, commit).join(", "));
});

void test("a remote that reports another commit after the push is push-unverified", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const lying = (runner: GitRunner): GitRunner => async (call) => {
    const result = await runner(call);
    if (call.step !== "verify-push") return result;
    return { ...result, stdout: Buffer.from(`${"0".repeat(40)}\trefs/heads/${backupBranch(NODE_ID, "canonical")}\n`) };
  };

  const run = await runWorker(sandbox, jobPath, { wrapGit: lying });

  assert.equal(run.exitCode, 1);
  const status = await statusOf(sandbox, "canonical");
  assert.match(status.lastAttempt.misses.join("\n"), /^push-unverified /u);
  assert.equal(status.lastSuccess, null);
});

void test("a push onto a branch that moved since the fetch is push-rejected and the other commit stays", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  assert.equal((await runWorker(sandbox, jobPath)).exitCode, 0);
  const tip = remoteTip(sandbox, "canonical") ?? assert.fail("nothing pushed");
  await writeFile(join(sandbox.inbox, "second.md"), "# Second\n");
  const branch = backupBranch(NODE_ID, "canonical");
  let interloper: string | undefined;
  const racing = (runner: GitRunner): GitRunner => async (call) => {
    if (call.step === "push" && interloper === undefined) {
      const tree = gitIn(sandbox.root, ["--git-dir", sandbox.remote, "rev-parse", `${tip}^{tree}`]).trim();
      interloper = gitIn(sandbox.root, ["--git-dir", sandbox.remote, "commit-tree", tree, "-p", tip, "-m", "another writer"]).trim();
      gitIn(sandbox.root, ["--git-dir", sandbox.remote, "update-ref", `refs/heads/${branch}`, interloper, tip]);
    }
    return runner(call);
  };

  const run = await runWorker(sandbox, jobPath, { wrapGit: racing });

  assert.equal(run.exitCode, 1);
  assert.match((await statusOf(sandbox, "canonical")).lastAttempt.misses.join("\n"), /^push-rejected /u);
  assert.equal(remoteTip(sandbox, "canonical"), interloper);
});

void test("a public or unknown visibility answer refuses the run before any git call", options, async () => {
  for (const [answer, miss] of [["public", "repository-public"], ["unknown", "visibility-unknown"]] as const) {
    const sandbox = await makeSandbox();
    const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

    const run = await runWorker(sandbox, jobPath, { classifyVisibility: () => Promise.resolve(answer) });

    assert.equal(run.exitCode, 1);
    assert.deepEqual((await statusOf(sandbox, "canonical")).lastAttempt.misses, [miss]);
    assert.equal(remoteTip(sandbox, "canonical"), null, "the remote's refs are unchanged");
    assert.equal(run.steps.includes("fetch"), false);
  }
});

void test("a machine that is not the canonical node pushes nothing for the canonical role", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const run = await runWorker(sandbox, jobPath, { readNodeIdentity: () => Promise.resolve({ nodeId: NODE_ID, canonicalNodeId: "jetliner" }) });

  assert.equal(run.exitCode, 1);
  assert.match((await statusOf(sandbox, "canonical")).lastAttempt.misses.join("\n"), /^not-canonical /u);
  assert.equal(remoteTip(sandbox, "canonical"), null);
});

void test("both Mac roles run twice each, and each branch holds only its own role's members", options, async () => {
  const sandbox = await makeSandbox();
  const canonical = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const appStore = await writeJob(sandbox, jobFor(sandbox, "app-store"));

  for (let round = 0; round < 2; round += 1) {
    await writeFile(join(sandbox.inbox, `round-${String(round)}.md`), `# Round ${String(round)}\n`);
    const writer = new DatabaseSync(sandbox.appStore);
    writer.prepare("INSERT INTO audit_entries (note) VALUES (?)").run(`round ${String(round)}`);
    writer.close();
    assert.equal((await runWorker(sandbox, canonical)).exitCode, 0);
    assert.equal((await runWorker(sandbox, appStore)).exitCode, 0);
  }

  const canonicalTip = remoteTip(sandbox, "canonical") ?? assert.fail("no canonical branch");
  const appTip = remoteTip(sandbox, "app-store") ?? assert.fail("no app-store branch");
  assert.equal(treePaths(sandbox, canonicalTip).some((path) => path === "stores/aidb-hub.db"), false);
  assert.deepEqual(treePaths(sandbox, appTip).sort(), [".gitattributes", "RESTORE.md", "manifest.json", "stores/aidb-hub.db"]);
  assert.equal(gitIn(sandbox.root, ["--git-dir", sandbox.remote, "rev-list", "--count", canonicalTip]).trim(), "2");
  assert.equal(gitIn(sandbox.root, ["--git-dir", sandbox.remote, "rev-list", "--count", appTip]).trim(), "2");
});

void test("the canonical role on a new node starts its own branch and leaves the old one untouched", options, async () => {
  const sandbox = await makeSandbox();
  const oldJob = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  assert.equal((await runWorker(sandbox, oldJob)).exitCode, 0);
  const oldTip = remoteTip(sandbox, "canonical");
  const newJob = await writeJob(sandbox, jobFor(sandbox, "canonical", { nodeId: "jetliner" }));

  const run = await runWorker(sandbox, newJob, { readNodeIdentity: () => Promise.resolve({ nodeId: "jetliner", canonicalNodeId: "jetliner" }) });

  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  assert.equal(remoteTip(sandbox, "canonical"), oldTip);
  assert.ok(remoteTip(sandbox, "canonical", "jetliner") !== null);
});

void test("a branch whose tip is not this role's backup is remote-not-a-backup", options, async () => {
  const sandbox = await makeSandbox();
  const appJob = await writeJob(sandbox, jobFor(sandbox, "app-store"));
  assert.equal((await runWorker(sandbox, appJob)).exitCode, 0);
  const appTip = remoteTip(sandbox, "app-store") ?? assert.fail("nothing pushed");
  gitIn(sandbox.root, ["--git-dir", sandbox.remote, "update-ref", `refs/heads/${backupBranch(NODE_ID, "canonical")}`, appTip]);
  const canonicalJob = await writeJob(sandbox, jobFor(sandbox, "canonical"));

  const run = await runWorker(sandbox, canonicalJob);

  assert.equal(run.exitCode, 1);
  assert.match((await statusOf(sandbox, "canonical")).lastAttempt.misses.join("\n"), /^remote-not-a-backup /u);
  assert.equal(remoteTip(sandbox, "canonical"), appTip);
});

void test("a remote that cannot be reached is fetch-failed, not an absent branch", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical", { localRemote: join(sandbox.root, "no-such-remote.git") }));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 1);
  assert.match((await statusOf(sandbox, "canonical")).lastAttempt.misses.join("\n"), /^fetch-failed /u);
});

void test("a status that cannot be written after a verified push exits non-zero while the commit stands", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  await mkdir(join(roleDirectory(sandbox, "canonical"), "status.json"));

  const run = await runWorker(sandbox, jobPath);

  assert.equal(run.exitCode, 1);
  assert.match(run.lines.join("\n"), /status-write-failed/u);
  assert.ok(remoteTip(sandbox, "canonical") !== null);
});
