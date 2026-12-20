import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { appendFile, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { RUN_DIRECTORY_PATTERN } from "../src/backup/job-file.ts";
import { tryTakeRunLock } from "../src/backup/run-lock.ts";
import { readStatus } from "../src/backup/status-file.ts";
import {
  BACKUP_TEST_HANG_CEILING_MILLISECONDS,
  gitIn,
  jobFor,
  makeSandbox,
  remoteTip,
  roleDirectory,
  runWorker,
  writeJob,
  type Sandbox,
} from "./support/backup-sandbox.mts";
import { endOwnedGroups, isAlive, processRecord, stopOwnedChild, waitFor, type OwnedProcess } from "./support/processes.mts";

const options = { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS };
const posixOptions = { ...options, skip: process.platform === "win32" ? "Requires POSIX process groups and signals" : false };
const FIXTURE = fileURLToPath(new URL("./fixtures/backup-cli.mts", import.meta.url));

const cleanups = new WeakMap<Sandbox, Array<() => Promise<void>>>();
const manifests: string[] = [];
async function sandboxFor(context: TestContext): Promise<Sandbox> {
  const sandbox = await makeSandbox();
  const pending: Array<() => Promise<void>> = [];
  cleanups.set(sandbox, pending);
  context.after(async () => {
    const results = await Promise.allSettled(pending.map(cleanup => cleanup()));
    const failed = results.filter(result => result.status === "rejected");
    if (failed.length > 0) throw new AggregateError(failed.map(result => result.reason as unknown), "fixture process cleanup failed");
    await rm(sandbox.root, { recursive: true, force: true });
    assert.equal(existsSync(sandbox.root), false);
    context.diagnostic(`Removed fixture ${sandbox.root}`);
  });
  return sandbox;
}

type Started = Readonly<{
  exited: Promise<{ code: number | null; signal: NodeJS.Signals | null }>;
  output: () => string;
  kill: (signal: NodeJS.Signals) => void;
  blocked: () => Promise<{ worker: number; sleeper: number; group: number }>;
  marker: string;
  control: string;
}>;

async function startRun(sandbox: Sandbox, jobPath: string, environment: Record<string, string>): Promise<Started> {
  const marker = join(sandbox.root, `marker-${String(Math.random()).slice(2)}`);
  const control = environment.CAIRN_TEST_CONTROL ?? "";
  const manifest = `${marker}.owners`;
  manifests.push(manifest);
  const held: { child?: ChildProcess } = {};
  let closed = Promise.resolve();
  cleanups.get(sandbox)!.push(async () => {
    if (held.child !== undefined) await stopOwnedChild(held.child, closed, async () => {
      if (process.platform !== "win32") {
        const text = await readFile(manifest, "utf8");
        assert.notEqual(text.trim(), "", "fixture process identities were not recorded");
        await endOwnedGroups(text.split("\n").filter(Boolean).map(line => JSON.parse(line) as OwnedProcess));
      }
    });
  });
  await writeFile(marker, "");
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", FIXTURE, "backup", "run", "--job", jobPath], {
    env: { ...process.env, HOME: sandbox.home, CAIRN_TEST_MARKER: marker, CAIRN_TEST_OWNERS: manifest, ...environment },
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });
  held.child = child;
  closed = new Promise<void>((resolveClosed) => child.once("close", () => resolveClosed()));
  let output = "";
  child.stdout.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (output += chunk.toString("utf8")));
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((settle) => child.on("exit", (code, signal) => settle({ code, signal })));
  return {
    exited,
    output: () => output,
    kill: (signal) => child.kill(signal),
    marker,
    control,
    blocked: async () => {
      const [worker, sleeper] = await waitFor(async () => {
        const match = /^blocked (\d+) (\d+)$/mu.exec(await readFile(marker, "utf8"));
        return match === null ? undefined : [Number(match[1]), Number(match[2])];
      }, "the worker to block");
      const group = Number(execFileSync("ps", ["-o", "pgid=", "-p", String(worker)], { encoding: "utf8" }).trim());
      return { worker: worker ?? 0, sleeper: sleeper ?? 0, group };
    },
  };
}

async function ownedRecords(): Promise<OwnedProcess[]> {
  const texts = await Promise.all(manifests.map(path => readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return "";
  })));
  return texts.flatMap(text => text.split("\n").filter(Boolean).map(line => JSON.parse(line) as OwnedProcess));
}

async function killProcess(processId: number): Promise<void> {
  if (!isAlive(processId)) return;
  const current = processRecord(processId, "member");
  assert.ok((await ownedRecords()).some(record => record.pid === processId && record.identity === current.identity && record.group === current.group));
  process.kill(processId, "SIGKILL");
}

async function killGroup(group: number): Promise<void> {
  const records = (await ownedRecords()).filter(record => record.group === group);
  assert.ok(records.some(record => record.role === "controller"));
  await endOwnedGroups(records);
}

async function statusOf(sandbox: Sandbox) {
  const reading = await readStatus(join(roleDirectory(sandbox, "canonical"), "status.json"));
  return reading.kind === "read" ? reading.status : assert.fail(`no status: ${reading.kind}`);
}

// CLI refusal is covered separately; repeated process startup can hit the hang ceiling.
async function assertRunLockBusy(sandbox: Sandbox): Promise<void> {
  const attempt = await tryTakeRunLock(join(roleDirectory(sandbox, "canonical"), "run-lock.db"));
  if (attempt.kind === "held") attempt.lock.release();
  assert.equal(attempt.kind, "busy", "another run cannot take the controller's lock");
}

async function runNextWorker(sandbox: Sandbox, jobPath: string) {
  const attempt = await tryTakeRunLock(join(roleDirectory(sandbox, "canonical"), "run-lock.db"));
  if (attempt.kind !== "held") assert.fail(`the next run could not take the lock: ${attempt.kind}`);
  try {
    return await runWorker(sandbox, jobPath);
  } finally {
    attempt.lock.release();
  }
}

void test("a supervisor killed mid-run leaves its controller holding the lock, and the next run waits for that run's group to be gone", posixOptions, async (context) => {
  const sandbox = await sandboxFor(context);
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const first = await startRun(sandbox, jobPath, { CAIRN_TEST_BLOCK_AT: "push" });
  const { worker, sleeper, group } = await first.blocked();
  try {
    first.kill("SIGKILL");
    await first.exited;
    assert.equal(isAlive(worker), true, "the worker outlives its supervisor");
    assert.equal(isAlive(sleeper), true);

    await assertRunLockBusy(sandbox);

    await killGroup(group);
    await waitFor(() => Promise.resolve(isAlive(group) || isAlive(worker) || isAlive(sleeper) ? undefined : true), "the first run's group to end");
    const next = await runNextWorker(sandbox, jobPath);

    assert.equal(next.exitCode, 0, next.lines.join("\n"));
    const tip = remoteTip(sandbox, "canonical") ?? assert.fail("nothing pushed");
    assert.equal(gitIn(sandbox.root, ["--git-dir", sandbox.remote, "rev-list", "--count", tip]).trim(), "1", "only the second run's commit is on the branch");
    assert.equal((await statusOf(sandbox)).lastAttempt.commit, tip);
  } finally {
    await killGroup(group);
  }
});

void test("a worker killed mid-run with no other member left ends its controller, which frees the lock, and the next run removes the leftover staging", posixOptions, async (context) => {
  const sandbox = await sandboxFor(context);
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const first = await startRun(sandbox, jobPath, { CAIRN_TEST_BLOCK_AT: "config" });
  const { worker, sleeper, group } = await first.blocked();
  try {
    await killProcess(worker);
    await killProcess(sleeper);
    assert.notEqual((await first.exited).signal, "SIGKILL", "the controller ended normally, not by the deadline");
    const leftovers = (await readdir(roleDirectory(sandbox, "canonical"))).filter((name) => RUN_DIRECTORY_PATTERN.test(name));
    assert.equal(leftovers.length, 1, "control: the killed worker left its staging behind");

    const next = await runWorker(sandbox, jobPath, {
      beforeStep: (step) => {
        if (step !== "config") return;
        const present = readdirSync(roleDirectory(sandbox, "canonical"));
        assert.equal(present.includes(leftovers[0] ?? ""), false, "the leftover is gone before the new run reads its inputs");
      },
    });

    assert.equal(next.exitCode, 0, next.lines.join("\n"));
  } finally {
    await killGroup(group);
  }
});

void test("a second run while the lock is held prints already-running and leaves the status alone", options, async (context) => {
  const sandbox = await sandboxFor(context);
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  assert.equal((await runWorker(sandbox, jobPath)).exitCode, 0);
  const statusPath = join(roleDirectory(sandbox, "canonical"), "status.json");
  const before = await readFile(statusPath, "utf8");
  const held = await tryTakeRunLock(join(roleDirectory(sandbox, "canonical"), "run-lock.db"));
  if (held.kind !== "held") assert.fail(`control: the test could not take the lock: ${held.kind}`);
  try {
    const run = await startRun(sandbox, jobPath, {});

    assert.equal((await run.exited).code, 1, run.output());
    assert.equal(run.output(), "already-running\n");
    assert.equal(await readFile(statusPath, "utf8"), before);
  } finally {
    held.lock.release();
  }
});

void test("a run past the deadline gets SIGTERM then SIGKILL on its whole group, and the status names the step", posixOptions, async (context) => {
  const sandbox = await sandboxFor(context);
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  assert.equal((await runWorker(sandbox, jobPath)).exitCode, 0);
  const lastSuccess = (await statusOf(sandbox)).lastSuccess;
  const stepped = await startSteppedRun(sandbox, jobPath);
  const { worker, sleeper, group } = await stepped.blocked();
  try {
    await waitFor(async () => ((await readFile(stepped.marker, "utf8")).includes("scheduled deadline") ? true : undefined), "the deadline to be scheduled");
    await appendFile(stepped.control, "fire deadline\n");
    await waitFor(() => Promise.resolve(isAlive(worker) || isAlive(sleeper) ? undefined : true), "SIGTERM to end the worker and its sleep child");
    assert.equal(isAlive(group), true, "the controller waits out the grace in its group");

    await appendFile(stepped.control, "fire grace\n");
    const exit = await stepped.exited;

    assert.equal(exit.code, 1);
    assert.equal(isAlive(group), false);
    assert.match(stepped.output(), /timed-out store corpus-write-lock\.db/u);
    const status = await statusOf(sandbox);
    assert.equal(status.lastAttempt.outcome, "timed-out");
    assert.deepEqual(status.lastAttempt.misses, ["timed-out store corpus-write-lock.db"]);
    assert.deepEqual(status.lastSuccess, lastSuccess, "a timed-out run leaves the last success alone");
  } finally {
    await killGroup(group);
  }
});

void test("a worker SIGKILLed while its SIGTERM-ignoring grandchild runs leaves the deadline to end the group, and the run records the timeout", posixOptions, async (context) => {
  const sandbox = await sandboxFor(context);
  const jobPath = await writeJob(sandbox, jobFor(sandbox, "canonical"));
  const stepped = await startSteppedRun(sandbox, jobPath, "witness");
  const { worker, sleeper: witness, group } = await stepped.blocked();
  try {
    await waitFor(async () => ((await readFile(stepped.marker, "utf8")).includes("scheduled deadline") ? true : undefined), "the deadline to be scheduled");
    let ended = false;
    void stepped.exited.then(() => (ended = true));
    await killProcess(worker);
    const next = await waitFor(async () => {
      if (ended) return "the run ended";
      return (await readFile(stepped.marker, "utf8")).includes("scheduled after-") ? "the controller polls its group" : undefined;
    }, "the run to end or its controller to poll the group");
    assert.equal(next, "the controller polls its group", "a dead worker is not completion while its grandchild runs");
    assert.equal(isAlive(witness), true, "the grandchild outlives the worker");
    assert.equal(isAlive(group), true, "the controller still holds the group");

    await appendFile(stepped.control, "fire deadline\n");
    await appendFile(stepped.control, "fire grace\n");
    const exit = await stepped.exited;
    await waitFor(() => Promise.resolve(isAlive(witness) ? undefined : true), "the grandchild to be ended by the group SIGKILL");

    assert.equal(exit.code, 1);
    const status = await statusOf(sandbox);
    assert.equal(status.lastAttempt.outcome, "timed-out");
    assert.deepEqual(status.lastAttempt.misses, ["timed-out store corpus-write-lock.db"]);
  } finally {
    await killGroup(group);
  }
});




async function startSteppedRun(sandbox: Sandbox, jobPath: string, child: "sleep" | "witness" = "sleep"): Promise<Started> {
  const control = join(sandbox.root, `stepped-control-${String(Math.random()).slice(2)}`);
  await writeFile(control, "");
  return startRun(sandbox, jobPath, { CAIRN_TEST_BLOCK_AT: "store corpus-write-lock.db", CAIRN_TEST_CONTROL: control, CAIRN_TEST_CHILD: child });
}
