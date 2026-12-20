import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { createServer } from "node:net";
import test, { after, before, type TestContext } from "node:test";
import type { SessionBudget } from "../src/windows-atomic-budget.ts";
import { encodeFrame } from "../src/windows-atomic-frame.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import {
  acknowledge, authenticate, buildB2Guardian as buildGuardian, feedSecret, PROTOCOL, sendBudget, startGuardian, within,
  type BuiltGuardian, type Guardian,
} from "./support/atomic-session-harness.mts";
import { observeTree } from "./support/process-tree.mts";

const onWindows = { skip: process.platform === "win32" ? false : "needs a Windows job object", timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };
// The longest run, so a worker that nothing ends is still there when the test's own ceiling passes.
const BUDGET: SessionBudget = { runMs: 180_000, callerRemainingMs: 180_000, graceMs: 10_000 };
const WORKER = 'const string WorkerArguments = "/d /c exit 0";';
const worker = (arguments_: string): readonly [string, string] => [WORKER, `const string WorkerArguments = "${arguments_}";`];

let failing: BuiltGuardian | undefined;
let blocking: BuiltGuardian | undefined;
// Its supervisor sends a clean result and then exits 1.
let leaving: BuiltGuardian | undefined;
// The guardian fails with the supervisor still running; the second build also cannot confirm that supervisor's exit.
let thrown: BuiltGuardian | undefined;
let unconfirmed: BuiltGuardian | undefined;
const live = new Set<ChildProcess>();

before(async () => {
  if (process.platform !== "win32") return;
  failing = await buildGuardian([worker("/d /c exit 7")]);
  // The ping is a descendant of the worker, so a job that holds only the worker would show.
  blocking = await buildGuardian([worker("/d /c ping -n 3600 127.0.0.1")]);
  leaving = await buildGuardian([["return active == 0 && drained ? 0 : 1;", "return 1;"]]);
  const fail: readonly [string, string] = ["CairnFrame.Write(pipe, CairnFrame.Budget, runBytes, 1, launch);\n", "CairnFrame.Write(pipe, CairnFrame.Budget, runBytes, 1, launch);\n        throw new Exception(\"scratch\");\n"];
  thrown = await buildGuardian([fail]);
  unconfirmed = await buildGuardian([fail, ["exited = WaitForSingleObject(child.Process, CairnAtomicGuardian.RemainingAt(maxCleanupUntil, CairnAtomicGuardian.Now)) == 0;", "exited = false;"]]);
});

after(async () => {
  const stopping: Promise<unknown>[] = [];
  for (const child of live) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    stopping.push(new Promise((resolve) => child.once("exit", resolve)));
    child.kill();
  }
  await Promise.all(stopping);
  await failing?.dispose();
  await blocking?.dispose();
  await leaving?.dispose();
  await thrown?.dispose();
  await unconfirmed?.dispose();
});

function launch(built: BuiltGuardian | undefined, run?: string): Guardian {
  assert.ok(built, "the guardian was built");
  const guardian = startGuardian(built.executable, run === undefined ? {} : { run });
  live.add(guardian.child);
  return guardian;
}

void test("a healthy worker with piped endpoints exits 0 and its exit status reaches the terminal frame", onWindows, async (context) => {
  const origin = Math.floor(performance.now());
  const guardian = launch(failing);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  await sendBudget(run.link, BUDGET, origin, context.signal);
  const terminal = await run.link.receive(context.signal);
  assert.equal(terminal.kind, "terminal");
  assert.equal(terminal.payload.byteLength, 14);
  assert.equal(terminal.payload[0], 0, "the job drained and the supervisor exited by itself");
  assert.equal(terminal.payload.readUInt32LE(9), 7, "the worker's own exit status");
  await acknowledge(run.link, terminal);
  assert.equal(await within(context.signal, guardian.exit), 0);
});

void test("the worker and its child die with the supervisor, so the worker was created inside the job", onWindows, async (context) => {
  const origin = Math.floor(performance.now());
  const guardian = launch(blocking);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  await sendBudget(run.link, BUDGET, origin, context.signal);
  const watch = await observeTree(guardian.child.pid ?? 0, context.signal, live);
  process.kill(watch.tree.supervisor);
  watch.release();
  await watch.gone;
  assert.equal(await within(context.signal, guardian.exit), 1);
  await assert.rejects(run.link.receive(context.signal), /closed/u, "no terminal frame, so no success path");
});

void test("the supervisor and the worker end when the guardian dies after the worker runs", onWindows, async (context) => {
  const origin = Math.floor(performance.now());
  const guardian = launch(blocking);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  await sendBudget(run.link, BUDGET, origin, context.signal);
  const watch = await observeTree(guardian.child.pid ?? 0, context.signal, live);
  guardian.child.kill();
  watch.release();
  await watch.gone;
});

void test("a supervisor whose pipe server is not the guardian it was started for ends before it creates a worker", onWindows, async (context) => {
  assert.ok(failing, "the guardian was built");
  const standIn = spawn(process.execPath, ["-e", "process.stdin.resume()"], { stdio: ["pipe", "ignore", "ignore"], windowsHide: true });
  live.add(standIn);
  const birth = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${standIn.pid ?? 0}).StartTime.ToFileTimeUtc()`], { encoding: "utf8", windowsHide: true }).stdout.trim();
  assert.match(birth, /^\d+$/u, "the stand-in's creation time was read");
  const run = randomUUID();
  const launchFrame = Buffer.alloc(20);
  launchFrame.writeBigUInt64LE(2n ** 62n, 0);
  launchFrame.writeUInt32LE(100, 8);
  launchFrame.writeBigUInt64LE(2n ** 61n, 12);
  let connected = false;
  let heard = 0;
  const server = createServer((socket) => {
    connected = true;
    socket.on("data", (chunk: Buffer) => { heard += chunk.byteLength; });
    socket.on("error", () => undefined);
    socket.write(encodeFrame({ kind: "budget", runId: run, sequence: 1n, payload: launchFrame }));
  });
  context.after(() => server.close());
  await within(context.signal, new Promise<void>((resolve) => server.listen(`\\\\.\\pipe\\cairn-atomic-${run}-supervisor`, resolve)));
  const supervisor = spawn(failing.executable, ["supervisor", "--protocol", PROTOCOL, "--guardian-pid", String(standIn.pid), "--guardian-birth", birth, "--run", run], { stdio: "ignore", windowsHide: true });
  live.add(supervisor);
  const code = await within(context.signal, new Promise<number | null>((resolve) => supervisor.once("exit", resolve)));
  assert.equal(connected, true, "it reached the pipe, so the identity check is what stopped it");
  assert.equal(code, 1);
  assert.equal(heard, 0, "it never sent a result");
});

void test("a supervisor that sends a clean result and then exits with a failure is not reported as clean", onWindows, async (context) => {
  const origin = Math.floor(performance.now());
  const guardian = launch(leaving);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  await sendBudget(run.link, BUDGET, origin, context.signal);
  const terminal = await run.link.receive(context.signal);
  assert.equal(terminal.payload[0], 1, "the supervisor's own exit status was part of the verdict");
  await acknowledge(run.link, terminal);
  assert.equal(await within(context.signal, guardian.exit), 0);
});

async function failedWithSupervisorRunning(context: TestContext, built: BuiltGuardian | undefined): Promise<number | null> {
  const origin = Math.floor(performance.now());
  const guardian = launch(built);
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  await sendBudget(run.link, BUDGET, origin, context.signal);
  await assert.rejects(run.link.receive(context.signal), /closed/u, "no terminal frame");
  return within(context.signal, guardian.exit);
}

void test("a guardian that fails while its supervisor runs ends the supervisor and reports an ordinary failure", onWindows, async (context) => {
  assert.equal(await failedWithSupervisorRunning(context, thrown), 1);
});
