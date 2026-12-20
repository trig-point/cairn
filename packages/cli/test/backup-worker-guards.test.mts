import assert from "node:assert/strict";
import { runBackupCommand } from "../src/backup/commands.ts";
import { SteppedAdmissionClock } from "./member-install-fixture.mts";
import { mkdir, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { PINNED_NODE_VERSION } from "@cairn/host-service";
import { readStatus } from "../src/backup/status-file.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS, jobFor, makeSandbox, remoteTip, REPOSITORY, roleDirectory, runWorker, writeJob, type Sandbox } from "./support/backup-sandbox.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };

void test("backup protocol guards and usage do not start foreground progress", options, async () => {
  const clock = new SteppedAdmissionClock();
  const progress: string[] = [];
  const context = { environment: {}, platform: "win32" as const, clock, print: () => undefined,
    progress: { isTerminal: true, write: (text: string) => progress.push(text) },
    wiring: { nodeProgram: process.execPath, nodeArguments: [], cliEntry: "unused" } };
  assert.equal(await runBackupCommand(["worker", "--job", "unused"], context), 1);
  assert.equal(await runBackupCommand(["verify", "--help"], context), 0);
  for (const args of [[], ["controller"], ["run"], ["status"], ["verify"]]) await assert.rejects(runBackupCommand(args, context));
  clock.step(2_100);
  assert.equal(clock.pendingTimers(), 0);
  assert.deepEqual(progress, []);
});

async function lastAttempt(sandbox: Sandbox) {
  const reading = await readStatus(join(roleDirectory(sandbox, "canonical"), "status.json"));
  return reading.kind === "read" ? reading.status.lastAttempt : assert.fail(`no status: ${reading.kind}`);
}

void test("a leftover run directory that cannot be removed fails the run by name, reads nothing and pushes nothing", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const held = "run-00000000000000aa";
  const freed = "run-00000000000000bb";
  for (const name of [held, freed]) await mkdir(join(roleDirectory(sandbox, "canonical"), name));
  const steps: string[] = [];

  const run = await runWorker(sandbox, jobPath, {
    beforeStep: (step) => steps.push(step),
    removeLeftover: async (path) => {
      if (path.endsWith(held)) throw Object.assign(new Error(`EBUSY: resource busy or locked, rmdir '${path}'`), { code: "EBUSY" });
      await rm(path, { recursive: true, force: true });
    },
  });

  assert.equal(run.exitCode, 1);
  const attempt = await lastAttempt(sandbox);
  assert.equal(attempt.outcome, "failed");
  assert.deepEqual(attempt.misses, [`leftover-run-busy ${held}`]);
  assert.deepEqual(steps, ["status"], "no input step ran");
  assert.equal(remoteTip(sandbox, "canonical"), null);
  await assert.rejects(stat(join(roleDirectory(sandbox, "canonical"), freed)), "a leftover that could be removed is gone");
});

void test("a run under any Node release but the pinned one pushes nothing and records the mismatch", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const steps: string[] = [];

  const run = await runWorker(sandbox, jobPath, { runtimeVersion: "v24.19.0", beforeStep: (step) => steps.push(step) });

  assert.equal(run.exitCode, 1);
  assert.deepEqual((await lastAttempt(sandbox)).misses, [`node-version-mismatch this run is on v24.19.0, the job needs ${PINNED_NODE_VERSION}`]);
  assert.deepEqual(steps, ["status"]);
  assert.equal(remoteTip(sandbox, "canonical"), null);
});

void test("a job with a real remote whose key this run cannot open fails as ssh-key-unreadable, names the error code, and makes no git call", options, async () => {
  const sandbox = await makeSandbox();
  const missing = join(sandbox.root, "keys", "absent");
  const locked = join(sandbox.root, "keys", "locked");
  await writeFile(locked, "not read\n", { mode: 0o000 });
  const cases: Array<readonly [string, string]> = [[missing, "ENOENT"]];
  // A mode-000 file still opens for root, and Windows ignores the mode; the Windows host's task run covers Windows.
  if (process.platform !== "win32" && process.getuid?.() !== 0) cases.push([locked, "EACCES"]);
  for (const [keyPath, code] of cases) {
    const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical", { localRemote: null, sshKeyPath: keyPath }));
    const gitCalls: string[][] = [];
    const run = await runWorker(sandbox, jobPath, {
      wrapGit: () => (call) => {
        gitCalls.push([...call.arguments]);
        return Promise.resolve({ exitCode: 1, stdout: Buffer.alloc(0), stderr: "no git call is expected" });
      },
    });

    assert.equal(run.exitCode, 1, keyPath);
    assert.deepEqual((await lastAttempt(sandbox)).misses, [`ssh-key-unreadable "${keyPath}": ${code}`]);
    assert.deepEqual(gitCalls, [], "the run fails before any git call");
  }
});

void test("a job with a real remote and a readable key goes on to git, and git's own failure is recorded unchanged", options, async () => {
  const sandbox = await makeSandbox();
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical", { localRemote: null }));
  const sshDestination = REPOSITORY.slice(0, REPOSITORY.indexOf(":"));
  const listed: string[][] = [];
  const run = await runWorker(sandbox, jobPath, {
    wrapGit: (runner) => (call) => {
      if (!call.arguments.includes("ls-remote")) return runner(call);
      listed.push([...call.arguments]);
      return Promise.resolve({ exitCode: 128, stdout: Buffer.alloc(0), stderr: `${sshDestination}: Permission denied (publickey).\nfatal: Could not read from remote repository.\n` });
    },
  });

  assert.equal(run.exitCode, 1);
  assert.deepEqual((await lastAttempt(sandbox)).misses, [`ssh-auth-failed ${sshDestination}: Permission denied (publickey).`]);
  assert.equal(listed.length, 1, "the run reached the remote listing");
  assert.ok(listed[0]?.includes(REPOSITORY), JSON.stringify(listed));
});
