import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import test, { after, before } from "node:test";
import type { SessionBudget } from "../src/windows-atomic-budget.ts";
import { directoryAbsent } from "../src/windows-atomic-staged.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { acknowledge, authenticate, buildB2Guardian as buildGuardian, feedSecret, sendBudget, startGuardian, within, type BuiltGuardian } from "./support/atomic-session-harness.mts";
import { observeTree, stopLeftBehind } from "./support/process-tree.mts";

const onWindows = { skip: process.platform === "win32" ? false : "needs a Windows job object", timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };
// The longest run, so a worker that nothing ends is still there when the test's own ceiling passes.
const BUDGET: SessionBudget = { runMs: 180_000, callerRemainingMs: 180_000, graceMs: 10_000 };
const WORKER = 'const string WorkerArguments = "/d /c exit 0";';
const BLOCKING = 'const string WorkerArguments = "/d /c ping -n 3600 127.0.0.1";';
const RUN = randomUUID();
const RUN_START = Date.now();
const MARKER = `cleanup-${RUN}`;
const STAND_IN = fileURLToPath(new URL("./support/stand-in-owner.mts", import.meta.url));
const WORKER_KILLED_BY_JOB = 0x4341;
const UNKNOWN_WORKER_EXIT = 0xffffffff;

let blocking: BuiltGuardian | undefined;
let killAt: BuiltGuardian | undefined;
let deadline: BuiltGuardian | undefined;
let unpublished: BuiltGuardian | undefined;
let lateEntry: BuiltGuardian | undefined;
const live = new Set<ChildProcess>();

before(async () => {
  if (process.platform !== "win32") return;
  blocking = await buildGuardian([[WORKER, BLOCKING]]);
  // The kill deadline is already due when it is armed, so no clock decides this test.
  killAt = await buildGuardian([
    [WORKER, `const string WorkerArguments = "/d /c ping -n 3600 127.0.0.1 & rem ${MARKER}";`],
    ["Interlocked.Exchange(ref softUntil, CairnBudget.KillAt(Interlocked.Read(ref watchUntil), Interlocked.Read(ref graceShared)));", "Interlocked.Exchange(ref softUntil, runningSupervisor == IntPtr.Zero ? long.MaxValue : 0);"],
  ]);
  // The guardian holds back until it has seen its owner die, so the supervisor's handle is not yet published when the loss is handled.
  unpublished = await buildGuardian([
    [WORKER, BLOCKING],
    ["      lock (supervisorLock) { runningSupervisor = child.Process;", "      while (!ownerLost) Thread.Sleep(1);\n      lock (supervisorLock) { runningSupervisor = child.Process;"],
  ]);
  // The supervisor reports a job that is still active, and the guardian's clock reads inside the window between the supervisor's cutoff and its kill cutoff.
  lateEntry = await buildGuardian([
    ["uint active = job.Active();", "uint active = 1;"],
    ["long entered = CairnAtomicGuardian.Now;\n              long cleanupUntil", "long entered = CairnAtomicGuardian.Now + 8900;\n              long cleanupUntil"],
  ]);
  // The supervisor finds the run deadline already passed while a worker is still running.
  deadline = await buildGuardian([
    [WORKER, BLOCKING],
    ["false, CairnAtomicGuardian.RemainingAt(state.Cutoff, CairnAtomicGuardian.Now));", "false, 0);"],
    ["if (answer == 0) state.Finish", "if (answer == 258) state.Done(state.Cutoff);\n          if (answer == 0) state.Finish"],
  ]);
});

after(async () => {
  const stopping: Promise<unknown>[] = [];
  for (const child of live) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    stopping.push(new Promise((resolve) => child.once("exit", resolve)));
    child.kill();
  }
  await Promise.all(stopping);
  await blocking?.dispose();
  await killAt?.dispose();
  await deadline?.dispose();
  await unpublished?.dispose();
  await lateEntry?.dispose();
});

function track(built: BuiltGuardian | undefined, options: Parameters<typeof startGuardian>[1] = {}): ReturnType<typeof startGuardian> {
  assert.ok(built, "the guardian was built");
  const guardian = startGuardian(built.executable, options);
  live.add(guardian.child);
  return guardian;
}

void test("the guardian ends the supervisor, removes the run directory and exits when its owner dies mid-run", onWindows, async (context) => {
  const run = randomUUID();
  const secret = randomBytes(32);
  const owner = spawn(process.execPath, [STAND_IN, run, secret.toString("hex")], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  live.add(owner);
  const staged = within(context.signal, new Promise<string>((resolve, reject) => {
    owner.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8").trim()));
    owner.once("exit", () => reject(new Error("the owner ended before it staged")));
  }));
  const guardian = track(blocking, { run, ownerPid: owner.pid ?? 0 });
  feedSecret(guardian, secret);
  const path = await staged;
  const watch = await observeTree(guardian.child.pid ?? 0, context.signal, live);
  assert.equal(await directoryAbsent(path), false, "the directory exists while the owner lives");
  owner.kill();
  watch.release();
  await watch.gone;
  assert.equal(await within(context.signal, guardian.exit), 1);
  assert.equal(await directoryAbsent(path), true, "and is gone after the guardian handled the owner's death");
});

void test("a supervisor that sends nothing by the guardian's kill deadline is ended, and the terminal frame says cleanup is unconfirmed", onWindows, async (context) => {
  const origin = Math.floor(performance.now());
  const guardian = track(killAt);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  const { staged } = await sendBudget(run.link, BUDGET, origin, context.signal);
  assert.ok(staged);
  const terminal = await run.link.receive(context.signal);
  assert.equal(terminal.payload[0], 1, "the guardian cannot see the job, so it cannot confirm the worker ended");
  assert.equal(terminal.payload.readUInt32LE(9), UNKNOWN_WORKER_EXIT);
  assert.equal(await directoryAbsent(staged.path), terminal.payload[13] === 1, "the removal byte matches Node's own look");
  await acknowledge(run.link, terminal);
  assert.equal(await within(context.signal, guardian.exit), 0);
  assert.deepEqual(stopLeftBehind(MARKER, RUN_START, process.pid), [], "no worker is left running");
});

void test("a worker still running at the run deadline is ended by the supervisor and the terminal status is the deadline value", onWindows, async (context) => {
  const origin = Math.floor(performance.now());
  const guardian = track(deadline);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  const { staged } = await sendBudget(run.link, BUDGET, origin, context.signal);
  assert.ok(staged);
  const terminal = await run.link.receive(context.signal);
  assert.equal(terminal.payload[0], 124);
  assert.equal(terminal.payload.readUInt32LE(9), WORKER_KILLED_BY_JOB);
  assert.equal(terminal.payload[13], 1);
  assert.equal(await directoryAbsent(staged.path), true);
  await acknowledge(run.link, terminal);
  assert.equal(await within(context.signal, guardian.exit), 0);
});

void test("an owner that dies while the supervisor is starting, before its handle is published, still ends the supervisor and removes the run directory", onWindows, async (context) => {
  const run = randomUUID();
  const secret = randomBytes(32);
  const owner = spawn(process.execPath, [STAND_IN, run, secret.toString("hex")], { stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  live.add(owner);
  const staged = within(context.signal, new Promise<string>((resolve, reject) => {
    owner.stdout.once("data", (chunk: Buffer) => resolve(chunk.toString("utf8").trim()));
    owner.once("exit", () => reject(new Error("the owner ended before it staged")));
  }));
  const guardian = track(unpublished, { run, ownerPid: owner.pid ?? 0 });
  feedSecret(guardian, secret);
  const path = await staged;
  const watch = await observeTree(guardian.child.pid ?? 0, context.signal, live, "supervisor");
  owner.kill();
  watch.release();
  await watch.gone;
  assert.equal(await within(context.signal, guardian.exit), 1);
  assert.equal(await directoryAbsent(path), true);
});
