import assert from "node:assert/strict";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { runBackupCommand } from "../src/backup/commands.ts";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import * as sqlite from "node:sqlite";
import test from "node:test";
import { backupBranch, gitBlobId, sha256Hex } from "../src/backup/format.ts";
import { createGitRunner, isolatedGitEnvironment } from "../src/backup/git.ts";
import { verifyBackup } from "../src/backup/verify.ts";
import {
  BACKUP_TEST_HANG_CEILING_MILLISECONDS,
  blobAt,
  gitIn,
  jobFor,
  makeSandbox,
  NODE_ID,
  remoteTip,
  runWorker,
  treePaths,
  writeJob,
  type Sandbox,
} from "./support/backup-sandbox.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const BRANCH = backupBranch(NODE_ID, "canonical");

const git = createGitRunner({
  environment: isolatedGitEnvironment(process.env, undefined),
  scheduleAfter: () => () => undefined,
  onBudgetExpired: () => undefined,
});

async function backedUp(): Promise<{ sandbox: Sandbox; commit: string }> {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const run = await runWorker(sandbox, jobPath);
  assert.equal(run.exitCode, 0, run.lines.join("\n"));
  return { sandbox, commit: remoteTip(sandbox, "canonical") ?? assert.fail("nothing pushed") };
}

function verify(sandbox: Sandbox, source: string, extra: { commit?: string; extract?: string } = {}) {
  return verifyBackup(
    { source, branch: BRANCH, commit: extra.commit, extractDirectory: extra.extract ?? join(sandbox.root, `extract-${String(Math.random()).slice(2)}`) },
    git,
    sqlite,
  );
}

/** Builds a commit on the branch from the tip's files after `change`, so a tampered branch can be verified. */
function tamper(sandbox: Sandbox, commit: string, change: (files: Map<string, Buffer>) => void): string {
  const files = new Map(treePaths(sandbox, commit).map((path) => [path, blobAt(sandbox, commit, path)]));
  change(files);
  const gitDirectory = ["--git-dir", sandbox.remote];
  const index = join(sandbox.root, `index-${String(Math.random()).slice(2)}`);
  const records = [...files].map(([path, bytes]) => {
    const blob = execFileSync("git", [...gitDirectory, "hash-object", "-w", "--stdin"], { input: bytes, env: isolatedGitEnvironment(process.env, undefined), encoding: "utf8", windowsHide: true }).trim();
    return `100644 blob ${blob}\t${path}\0`;
  });
  execFileSync("git", [...gitDirectory, "update-index", "-z", "--add", "--index-info"], {
    input: records.join(""),
    env: { ...isolatedGitEnvironment(process.env, undefined), GIT_INDEX_FILE: index },
    windowsHide: true,
  });
  const tree = execFileSync("git", [...gitDirectory, "write-tree"], { env: { ...isolatedGitEnvironment(process.env, undefined), GIT_INDEX_FILE: index }, encoding: "utf8", windowsHide: true }).trim();
  const tampered = gitIn(sandbox.root, [...gitDirectory, "commit-tree", tree, "-p", commit, "-m", "tampered"]).trim();
  gitIn(sandbox.root, [...gitDirectory, "update-ref", `refs/heads/${BRANCH}`, tampered]);
  return tampered;
}

type Manifest = { members: Array<{ path: string; size: number; sha256: string; blob: string }>; stores: Array<{ name: string }> };

function editManifest(files: Map<string, Buffer>, edit: (manifest: Manifest) => void): void {
  const manifest = JSON.parse(files.get("manifest.json")?.toString("utf8") ?? "{}") as Manifest;
  edit(manifest);
  files.set("manifest.json", Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
}

void test("verify passes on a fresh clone and extracts the exact bytes", options, async () => {
  const { sandbox, commit } = await backedUp();
  const clone = join(sandbox.root, "clone");
  gitIn(sandbox.root, ["clone", "--quiet", "--branch", BRANCH, sandbox.remote, clone]);
  const extract = join(sandbox.root, "extract");

  const result = await verify(sandbox, clone, { extract });

  assert.deepEqual(result.problems, []);
  assert.equal(result.commit, commit);
  assert.equal(await readFile(join(extract, "inbox", "first.md"), "utf8"), "# First\n\nstaged before the backup\n");
  assert.deepEqual(await readFile(join(extract, "stores", "corpus-write-lock.db")), blobAt(sandbox, commit, "stores/corpus-write-lock.db"));
  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  const lines: string[] = [];
  const pending = runBackupCommand(["verify", "--source", clone, "--branch", BRANCH, "--extract", join(sandbox.root, "command-extract")], {
    environment: {}, platform: process.platform, clock, print: line => lines.push(line),
    wiring: { nodeProgram: process.execPath, nodeArguments: [], cliEntry: "unused" }, progress: { isTerminal: true, write: text => progress.push(text) },
  });
  clock.step(2_100);
  assert.match(progress.join(""), /verifying backup \(2s\)/u);
  assert.equal(await pending, 0);
  assert.ok(lines[0]?.startsWith(`verified ${commit}`));
  assert.equal(clock.pendingTimers(), 0);
});

void test("verify reads the commit, not a modified checkout", options, async () => {
  const { sandbox } = await backedUp();
  const clone = join(sandbox.root, "clone");
  gitIn(sandbox.root, ["clone", "--quiet", "--branch", BRANCH, sandbox.remote, clone]);
  await writeFile(join(clone, "inbox", "first.md"), "edited in the working tree\n");
  const extract = join(sandbox.root, "extract");

  const result = await verify(sandbox, clone, { extract });

  assert.deepEqual(result.problems, []);
  assert.equal(await readFile(join(extract, "inbox", "first.md"), "utf8"), "# First\n\nstaged before the backup\n");
});

void test("a transforming filter in the source repository changes nothing verify reads", options, async () => {
  const { sandbox } = await backedUp();
  const clone = join(sandbox.root, "clone");
  gitIn(sandbox.root, ["clone", "--quiet", "--branch", BRANCH, sandbox.remote, clone]);
  gitIn(clone, ["config", "filter.mangle.smudge", "sed s/First/Mangled/"]);
  gitIn(clone, ["config", "filter.mangle.clean", "sed s/First/Mangled/"]);
  await mkdir(join(clone, ".git", "info"), { recursive: true });
  await writeFile(join(clone, ".git", "info", "attributes"), "* filter=mangle\n");

  assert.deepEqual((await verify(sandbox, clone)).problems, []);
});

void test("a canonical commit with an empty inbox verifies", options, async () => {
  const sandbox = await makeSandbox();
  await rm(join(sandbox.inbox, "first.md"));
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  assert.equal((await runWorker(sandbox, jobPath)).exitCode, 0);

  const result = await verify(sandbox, sandbox.remote);

  assert.deepEqual(result.problems, []);
  assert.equal(result.members, 1);
});

void test("verify fails when a required store is missing, whatever the manifest lists", options, async () => {
  const { sandbox, commit } = await backedUp();
  tamper(sandbox, commit, (files) => {
    files.delete("stores/corpus-write-lock.db");
    editManifest(files, (manifest) => {
      manifest.members = manifest.members.filter((member) => member.path !== "stores/corpus-write-lock.db");
      manifest.stores = [];
    });
  });

  const result = await verify(sandbox, sandbox.remote);

  assert.ok(result.problems.includes("required member stores/corpus-write-lock.db is missing"), result.problems.join("\n"));
});

void test("verify fails on a manifest path that climbs out with ..", options, async () => {
  const { sandbox, commit } = await backedUp();
  tamper(sandbox, commit, (files) =>
    editManifest(files, (manifest) => {
      const bytes = Buffer.from("x");
      manifest.members.push({ path: "inbox/../escape.md", size: 1, sha256: sha256Hex(bytes), blob: gitBlobId(bytes) });
    }),
  );

  const result = await verify(sandbox, sandbox.remote);

  assert.ok(result.problems.includes("inbox/../escape.md is not a member the canonical role may hold"), result.problems.join("\n"));
});

void test("verify fails on one changed byte in a member", options, async () => {
  const { sandbox, commit } = await backedUp();
  tamper(sandbox, commit, (files) => files.set("inbox/first.md", Buffer.from("# First\n\nstaged before the backuP\n")));

  assert.deepEqual((await verify(sandbox, sandbox.remote)).problems, ["inbox/first.md does not match its manifest entry"]);
});

void test("verify accepts an older commit on the branch and refuses one that is not on it", options, async () => {
  const { sandbox, commit } = await backedUp();
  await writeFile(join(sandbox.inbox, "second.md"), "# Second\n");
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  assert.equal((await runWorker(sandbox, jobPath)).exitCode, 0);

  assert.deepEqual((await verify(sandbox, sandbox.remote, { commit })).problems, []);
  const unrelated = gitIn(sandbox.root, ["--git-dir", sandbox.remote, "commit-tree", gitIn(sandbox.root, ["--git-dir", sandbox.remote, "rev-parse", `${commit}^{tree}`]).trim(), "-m", "elsewhere"]).trim();
  assert.deepEqual((await verify(sandbox, sandbox.remote, { commit: unrelated })).problems, [`${unrelated} is not a commit on ${BRANCH}`]);
});

void test("verify refuses an extract directory that is not empty", options, async () => {
  const { sandbox } = await backedUp();
  const extract = join(sandbox.root, "full");
  await mkdir(extract);
  await writeFile(join(extract, "keep.txt"), "mine\n");

  assert.deepEqual((await verify(sandbox, sandbox.remote, { extract })).problems, [`the extract directory ${extract} is not empty`]);
});
