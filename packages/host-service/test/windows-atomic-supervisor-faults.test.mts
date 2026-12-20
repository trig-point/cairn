import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import test, { after, before, type TestContext } from "node:test";
import type { SessionBudget } from "../src/windows-atomic-budget.ts";
import { HOST_SERVICE_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { encodeBudgetPayload } from "../src/windows-atomic-frame.ts";
import { decodeStaged, directoryAbsent } from "../src/windows-atomic-staged.ts";
import { stopLeftBehind } from "./support/process-tree.mts";
import { authenticate, buildB2Guardian as buildGuardian, feedSecret, sendBudget, startGuardian, within, type BuiltGuardian, type Guardian } from "./support/atomic-session-harness.mts";

const onWindows = { skip: process.platform === "win32" ? false : "needs a Windows job object", timeout: HOST_SERVICE_TEST_HANG_CEILING_MS };
const BUDGET: SessionBudget = { runMs: 20_000, callerRemainingMs: 20_000, graceMs: 10_000 };
const WORKER_ARGUMENTS = 'const string WorkerArguments = "/d /c exit 0";';
const WORKER_PROGRAM = 'Path.Combine(Environment.SystemDirectory, "cmd.exe")';
const VERIFY = "job.Verify(child);";
const SPAWN_IN_JOB = "return Spawn(executable, command, directory, job, true, endpoints);";
const HANDLE_LIST = '      Check(UpdateProcThreadAttribute(list, 0, new IntPtr(0x20002), handles, new IntPtr(3 * IntPtr.Size), IntPtr.Zero, IntPtr.Zero), "UpdateProcThreadAttribute HANDLE_LIST");';

/** A marker in a worker's command line, unique to this run, is how a test finds a worker that was left behind. */
const RUN = randomUUID();
const RUN_START = Date.now();
const markerOf = (name: string): string => `fault-${name}-${RUN}`;
const marked = (name: string): readonly [string, string] => [WORKER_ARGUMENTS, `const string WorkerArguments = "/d /c exit 0 & rem ${markerOf(name)}";`];

const builds = new Map<string, BuiltGuardian>();
const live = new Set<ChildProcess>();

before(async () => {
  if (process.platform !== "win32") return;
  // The guardian fails while its supervisor runs and cannot confirm that supervisor's exit.
  builds.set("unconfirmed", await buildGuardian([
    ["CairnFrame.Write(pipe, CairnFrame.Budget, runBytes, 1, launch);\n", "CairnFrame.Write(pipe, CairnFrame.Budget, runBytes, 1, launch);\n        throw new Exception(\"scratch\");\n"],
    ["exited = WaitForSingleObject(child.Process, CairnAtomicGuardian.RemainingAt(maxCleanupUntil, CairnAtomicGuardian.Now)) == 0;", "exited = false;"],
  ]));
  // The acknowledgement deadline is already due when it is read, so no clock decides this one.
  builds.set("withheld", await buildGuardian([["long ackBy = bootstrapUntil - Math.Min(250, (bootstrapUntil - CairnAtomicGuardian.Now) / 4);", "long ackBy = 0;"]]));
  builds.set("production", await buildGuardian());
  builds.set("creation", await buildGuardian([marked("creation"), [WORKER_PROGRAM, 'Path.Combine(Environment.SystemDirectory, "missing-worker.exe")']]));
  builds.set("membership", await buildGuardian([marked("membership")], [[SPAWN_IN_JOB, "return Spawn(executable, command, directory, IntPtr.Zero, true);"]]));
  builds.set("holder", await buildGuardian([marked("holder"), [VERIFY, `${VERIFY} job.Extra();`]], [
    ["  public uint Active() {", "  IntPtr extra;\n  public void Extra() { Check(DuplicateHandle(GetCurrentProcess(), job, GetCurrentProcess(), out extra, 0, false, 2), \"duplicate job handle\"); }\n  public uint Active() {"],
  ]));
  // Without a handle list the worker inherits whatever is inheritable, so an inheritable job handle leaks into it.
  builds.set("inherited", await buildGuardian([marked("inherited")], [
    [HANDLE_LIST, '      if (memberJob != IntPtr.Zero) Check(SetHandleInformation(memberJob, 1, 1), "make the job inheritable");'],
    ["  public static Child Launch(", '  [DllImport("kernel32.dll", SetLastError=true)] static extern bool SetHandleInformation(IntPtr handle, uint mask, uint flags);\n  public static Child Launch('],
  ]));
});

after(async () => {
  const stopping: Promise<unknown>[] = [];
  for (const child of live) {
    if (child.exitCode !== null || child.signalCode !== null) continue;
    stopping.push(new Promise((resolve) => child.once("exit", resolve)));
    child.kill();
  }
  await Promise.all(stopping);
  for (const built of builds.values()) await built.dispose();
});

function launch(built: BuiltGuardian | undefined): Guardian {
  assert.ok(built, "the guardian was built");
  const guardian = startGuardian(built.executable);
  live.add(guardian.child);
  return guardian;
}

/** Runs a session to the point the supervisor refuses, and checks nothing reports success or stays behind. */
async function refused(context: TestContext, name: string): Promise<void> {
  const origin = Math.floor(performance.now());
  const guardian = launch(builds.get(name));
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  const { staged } = await sendBudget(run.link, BUDGET, origin, context.signal);
  assert.ok(staged, "the run directory was staged first");
  assert.equal(await within(context.signal, guardian.exit), 1);
  assert.equal(await directoryAbsent(staged.path), true, "the guardian removed the run directory on its way out");
  await assert.rejects(run.link.receive(context.signal), /closed/u, "no terminal frame, so no success path");
  assert.deepEqual(stopLeftBehind(markerOf(name), RUN_START, process.pid), [], "no worker image is left running");
}

void test("a worker that cannot be created ends the session with a failure exit and no terminal frame", onWindows, (context) => refused(context, "creation"));

void test("a worker created outside the private job is refused and terminated through its own handle", onWindows, (context) => refused(context, "membership"));

void test("the guardian reports the creation time of the live process that owns it", onWindows, async (context) => {
  const guardian = launch(builds.get("creation"));
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const { hello } = await authenticate(guardian, secret, context.signal);
  const own = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", `(Get-Process -Id ${process.pid}).StartTime.ToFileTimeUtc()`], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
  live.add(own);
  let birth = "";
  own.stdout.on("data", (chunk: Buffer) => { birth += chunk.toString("utf8"); });
  await within(context.signal, new Promise<void>((resolve) => own.once("exit", () => resolve())));
  assert.equal(hello.ownerBirth, BigInt(birth.trim()));
  guardian.child.kill();
});

/** Brings a session to the staged frame and keeps the acknowledgement from the guardian; returns the directory it named. */
async function withholdAcknowledgement(context: TestContext, name: string, bootstrapRemaining: number, expectPresent: boolean): Promise<Readonly<{ guardian: Guardian; path: string }>> {
  const guardian = launch(builds.get(name));
  const secret = randomBytes(32);
  feedSecret(guardian, secret);
  const run = await authenticate(guardian, secret, context.signal);
  run.link.send("budget", encodeBudgetPayload({ runRemaining: 20_000, callerRemaining: 20_000, bootstrapRemaining, graceMs: 10_000 }));
  assert.equal((await run.link.receive(context.signal)).kind, "budget-bound");
  const staged = await run.link.receive(context.signal);
  assert.equal(staged.kind, "staged");
  const { path } = decodeStaged(staged.payload);
  if (expectPresent) assert.equal(await directoryAbsent(path), false, "the directory exists while the guardian waits for the acknowledgement");
  return { guardian, path };
}

void test("an owner that never acknowledges the staged frame ends the guardian with the run directory removed", onWindows, async (context) => {
  const { guardian, path } = await withholdAcknowledgement(context, "withheld", 20_000, false);
  assert.equal(await within(context.signal, guardian.exit), 1);
  assert.equal(await directoryAbsent(path), true, "the guardian unwound through its removal");
});
