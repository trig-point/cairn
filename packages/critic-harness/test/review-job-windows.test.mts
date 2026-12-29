import assert from "node:assert/strict";
import { once } from "node:events";
import { PassThrough, Writable } from "node:stream";
import test, { type TestContext } from "node:test";
import { AtomicOpenError, AtomicSessionError, type AtomicReceiptFacts } from "@cairn/host-service";
import type { WindowsJobToolOptions } from "@cairn/host-service/windows-job-tool";
import { receiptWatch, runWindowsReviewJob } from "../src/review-job-windows.ts";
import { runReviewPreparation, runSeatCli, type SeatProcessGate } from "../src/seat-cli-process.ts";

void test("Windows review job distinguishes a rejected permit, a clean exit and unverified drain", async () => {
  const identity = { runId: "fixture", worker: { pid: 42, birth: 1n, cutoff: 600 }, holder: { pid: 43, birth: 2n } };
  const scenarios = [
    { name: "refused before offer", offer: false, reject: false, acknowledge: false, cleanup: false, records: [undefined], drained: true },
    { name: "clean", offer: true, reject: false, acknowledge: true, cleanup: true, records: [42], drained: true },
    { name: "recheck failed", offer: true, reject: true, acknowledge: true, cleanup: true, records: [42], drained: true },
    { name: "non-clean", offer: true, reject: false, acknowledge: true, cleanup: false, records: [42], drained: false },
    { name: "lost acknowledgement", offer: true, reject: false, acknowledge: false, cleanup: false, records: [42], drained: false },
  ];
  for (const scenario of scenarios) {
    const records: Array<number | undefined> = [];
    let checked = 0;
    let resumed = false;
    const signal = new AbortController().signal;
    const result = await runWindowsReviewJob({
      command: "fixture-node.exe", args: ["--version"], cwd: process.cwd(), env: {}, deadline: 600, now: () => 100,
      record: (pid: number | undefined) => { records.push(pid); },
      checkLaunch: () => {
        checked += 1;
        if (checked === 2 && scenario.reject) throw new Error("Launcher changed");
      },
      capture: ({ stdout, stderr }) => { stdout.resume(); stderr.resume(); },
    }, signal, (options: WindowsJobToolOptions) => {
      assert.equal(options.executable, "fixture-node.exe");
      assert.equal(options.runMs, 500, scenario.name);
      const stdout = new PassThrough(), stderr = new PassThrough();
      const started = Promise.resolve().then(async () => {
        if (!scenario.offer) throw new Error("No worker was offered");
        await options.beforeResume?.(identity, signal);
        resumed = true;
        if (!scenario.acknowledge) throw new Error("Resume acknowledgement lost");
        return identity;
      });
      const exited = started.then(() => undefined, (failure: unknown) => failure).then(failure => {
        stdout.end();
        stderr.end();
        const workerExit = scenario.reject ? 17217 : failure === undefined ? 0 : undefined;
        return { workerExit, cleanup: scenario.cleanup, receipt: undefined, failure };
      });
      return { stdout, stderr, stdin: new PassThrough(), started, exited, channel: undefined, stop() {} };
    });
    assert.deepEqual(records, scenario.records, scenario.name);
    assert.equal(resumed, scenario.offer && !scenario.reject, scenario.name);
    assert.equal(result.drained, scenario.drained, scenario.name);
    assert.equal(result.code, scenario.offer && !scenario.reject && scenario.acknowledge ? 0 : null, scenario.name);
  }
});

void test("Windows job keeps the verified worker exit when its stdin write fails", async () => {
  for (const code of [0, 17]) await verifyInputFailure(code);
});

async function verifyInputFailure(code: number) {
  const signal = new AbortController().signal;
  const identity = { runId: "fixture", worker: { pid: 42, birth: 1n, cutoff: 600 }, holder: { pid: 43, birth: 2n } };
  const receipt: AtomicReceiptFacts = { cleanup: true, active: 0, signaled: true, failure: "Worker refused",
    supervisorSignaled: true, guardianSignaled: true, filesRemoved: true, workerExit: code, runUntil: "600" };
  const failure = code === 0 ? undefined : new AtomicSessionError({ outcome: "worker-failed", exitCode: code, receipt });
  const exit = { workerExit: code, cleanup: true, receipt, failure };
  const workerExited = Promise.withResolvers<typeof exit>();
  const stdin = new Writable({ write(_bytes, _encoding, callback) {
    if (code === 0) workerExited.resolve(exit);
    queueMicrotask(() => callback(new Error("Input pipe closed")));
  } });
  const result = await runWindowsReviewJob({
    command: "fixture-node.exe", args: [], cwd: process.cwd(), env: {}, input: "fixture", deadline: 600, now: () => 100,
    record: pid => assert.equal(pid, identity.worker.pid),
    capture: ({ stdout, stderr }) => { stdout.resume(); stderr.resume(); },
  }, signal, options => {
    const stdout = new PassThrough(), stderr = new PassThrough();
    const started = Promise.resolve().then(async () => {
      await options.beforeResume?.(identity, signal);
      return identity;
    });
    const afterInputError = once(stdin, "error").then(() => {
      stdout.end();
      stderr.end();
      return exit;
    });
    const exited = code === 0 ? workerExited.promise : afterInputError;
    return { stdout, stderr, stdin, started, exited, channel: undefined, stop() {} };
  });
  assert.deepEqual(result, { code, started: true, drained: true, failure: undefined });
}

void test("Windows native job drains after refusing the worker permit", { skip: process.platform !== "win32" }, async context => {
  let checks = 0;
  const records: Array<number | undefined> = [];
  const result = await runWindowsReviewJob({
    command: process.execPath, args: ["--version"], cwd: process.cwd(), deadline: Date.now() + 15_000,
    record: pid => records.push(pid),
    checkLaunch() { if (++checks === 2) throw new Error("Fixture withheld the worker permit"); },
    capture({ stdout, stderr }, fail) {
      for (const stream of [stdout, stderr]) stream.on("data", () => fail(new Error("Refused worker produced output")));
    },
  }, context.signal);
  assert.equal(checks, 2);
  assert.ok(records[0] && records[0] !== process.pid);
  assert.equal(result.code, null);
  assert.equal(result.started, false);
  assert.equal(result.drained, true);
  assert.ok(result.failure instanceof Error);
});

void test("Windows preparation runs inside the admitted job and retains output limits", {
  skip: process.platform !== "win32",
}, async context => {
  const records: Array<number | undefined> = [];
  const start: SeatProcessGate = action => Promise.resolve(action(pid => records.push(pid)));
  let drainUnverified = false;
  const gate = Object.assign(start, { windowsPreparation: {
    deadline: Date.now() + 15_000, unverifiedDrain: () => { drainUnverified = true; },
  } });
  const command = { command: process.execPath, args: ["-e", "process.stderr.write('fixture warning')"], cwd: process.cwd() };
  const output = await runReviewPreparation({ ...command, limit: 100, stderrFallback: true }, context.signal, gate);
  assert.equal(output.toString(), "fixture warning");
  await assert.rejects(runReviewPreparation({ ...command, limit: 4, stderrFallback: true }, context.signal, gate), { code: "ENOBUFS" });
  assert.equal(records.length, 2);
  assert.ok(records.every(pid => pid && pid !== process.pid));
  assert.equal(drainUnverified, false);
});

void test("Windows CLI seat drains the native job and captures output through admission", {
  skip: process.platform !== "win32",
}, async context => {
  const records: Array<number | undefined> = [];
  const lines: string[] = [];
  const gate: SeatProcessGate = start => Promise.resolve(start(pid => records.push(pid)));
  const reading = await runSeatCli({
    command: process.execPath, args: ["-e", "console.log('review fixture')"], cwd: process.cwd(), env: process.env,
    windowsDeadline: Date.now() + 15_000,
  }, context.signal, {
    record: line => lines.push(line),
    finish: ({ code, droppedRow }) => ({ status: "reviewed", text: JSON.stringify({ code, droppedRow, lines }), usage: null }),
  }, gate);
  assert.equal(records.length, 1);
  assert.ok(records[0] && records[0] !== process.pid);
  assert.equal(reading.canRemoveScratch, true);
  assert.deepEqual(reading.outcome, { status: "reviewed", text: '{"code":0,"droppedRow":false,"lines":["review fixture"]}', usage: null });
  const rejected = await runSeatCli({
    command: process.execPath, args: ["-e", "console.error('worker refusal'); process.exitCode = 17"], cwd: process.cwd(), env: process.env,
    windowsDeadline: Date.now() + 15_000,
  }, context.signal, {
    record() {},
    finish: ({ code, diagnostic }) => ({ status: "unavailable", reason: `${code}: ${diagnostic.trim()}` }),
  }, gate);
  assert.equal(rejected.canRemoveScratch, true);
  assert.deepEqual(rejected.outcome, { status: "unavailable", reason: "17: worker refusal" });
});

async function unprovenJob(context: TestContext, failure: unknown, record: (pid: number | undefined) => void = () => {},
  { offered = true, endedAt = 100, gone = undefined as boolean | undefined } = {}) {
  const lines: string[] = [];
  context.mock.method(process.stderr, "write", (line: string) => { lines.push(line); return true; });
  const signal = new AbortController().signal;
  const identity = { runId: "fixture", worker: { pid: 42, birth: 1n, cutoff: 600 }, holder: { pid: 43, birth: 2n } };
  let now = 100;
  const result = await runWindowsReviewJob({
    command: "fixture-node.exe", args: [], cwd: process.cwd(), env: {}, deadline: 600, now: () => now, record,
    capture: ({ stdout, stderr }) => { stdout.resume(); stderr.resume(); },
  }, signal, options => {
    const stdout = new PassThrough(), stderr = new PassThrough();
    const stdin = new Writable({ write(_bytes, _encoding, callback) { callback(); } });
    const started = Promise.resolve().then(async () => {
      if (!offered) throw new Error("No worker was offered");
      await options.beforeResume?.(identity, signal);
      return identity;
    });
    const exited = started.catch(() => undefined).then(() => {
      now = endedAt;
      stdout.end();
      stderr.end();
      if (gone !== undefined) {
        // The look for the processes runs past the job's time; the end was decided before it.
        options.ended?.();
        now = 600;
      }
      return { workerExit: undefined, cleanup: false, receipt: undefined, failure, ...(gone !== undefined && { gone }) };
    });
    return { stdout, stderr, stdin, started, exited, channel: undefined, stop() {} };
  });
  context.mock.restoreAll();
  if (gone !== undefined) return { words: result.drained ? result.lost : result.unverified, lines, drained: result.drained };
  return { words: result.drained ? undefined : result.unverified, lines };
}

void test("an unverified Windows job says what was seen, on stderr too", async context => {
  const receipt: AtomicReceiptFacts = { cleanup: false, active: 1, signaled: false, failure: "Cleanup was not confirmed",
    supervisorSignaled: false, guardianSignaled: true, filesRemoved: false, workerExit: 0, runUntil: "600" };
  const seen = { guardianExitedClean: true, supervisorSignaled: false, pathAbsentBeforeAck: false as boolean | undefined,
    pathAbsentAfterExit: undefined as boolean | undefined, streamsDrained: true as boolean | undefined, terminalAcknowledged: false };
  const error = (unproven: Partial<NonNullable<AtomicSessionError["unproven"]>>) => new AtomicSessionError({ outcome: "unconfirmed",
    exitCode: 1, receipt, unproven: { ended: "unconfirmed", guardian: "unconfirmed", folderRemoved: true, seen, ...unproven } },
  new Error("unknown text --token fixture"));
  const rest = (over: string, drained = "yes") => `guardianExitedClean yes, streamsDrained ${drained}, pathAbsentBeforeAck no, ` +
    `pathAbsentAfterExit not checked, terminalAcknowledged no, ownTimeOver ${over}`;
  const rows = [
    ["folder not removed", error({ folderRemoved: false }), 100,
      `outcome unconfirmed; guardian unconfirmed, folderRemoved no, ${rest("no")}`],
    ["a deadline", error({ ended: "deadline", guardian: "deadline" }), 600,
      `outcome deadline; guardian deadline, folderRemoved yes, ${rest("yes")}`],
    ["no answer", error({ guardian: "no answer", folderRemoved: undefined, seen: { ...seen, streamsDrained: undefined } }), 100,
      `outcome unconfirmed; guardian no answer, folderRemoved not checked, ${rest("no", "not checked")}`],
    ["closed while staging", new AtomicOpenError("closed", "staged"), 100, "outcome atomic open closed; waiting for staged; ownTimeOver no"],
    ["no receipt", new Error("unknown text --token fixture"), 100, "outcome no receipt; ownTimeOver no"],
  ] as const;
  for (const [name, failure, endedAt, words] of rows) {
    assert.deepEqual(await unprovenJob(context, failure, undefined, { endedAt }),
      { words, lines: [`Review job exit unverified: ${words}\n`] }, name);
  }
  assert.deepEqual(await unprovenJob(context, undefined, undefined, { offered: false }),
    { words: undefined, lines: ["Review job exit unverified: outcome no receipt; ownTimeOver no\n"] },
    "a start that was never recorded still writes its line and stays drained");
});

void test("a launch record that cannot be written is not reported as a receipt", async context => {
  const result = await unprovenJob(context, undefined, () => { throw new Error("database is locked"); });
  assert.deepEqual(result, { words: "outcome record failed", lines: [
    "Review job exit unverified: outcome no receipt; ownTimeOver no\n", "Review job exit unverified: outcome record failed\n"] });
});

// A command that is no executable is refused before any process, so only the record decides what is verified.
void test("Windows seat and preparation reasons carry why the exit is unverified", {
  skip: process.platform !== "win32",
}, async context => {
  context.mock.method(process.stderr, "write", () => true);
  const gate: SeatProcessGate = start => Promise.resolve(start(() => { throw new Error("database is locked"); }));
  const command = { command: "fixture.cmd", args: [], cwd: process.cwd(), env: process.env };
  const told: string[] = [];
  const unverifiedDrain = (words: string) => { told.push(words); };
  const seat = await runSeatCli({ ...command, windowsDeadline: Date.now() + 15_000, unverifiedDrain }, context.signal,
    { record() {}, finish: () => assert.fail("An unverified seat was read") }, gate);
  assert.deepEqual([seat.outcome, told], [{ status: "harness_error",
    reason: "CLI process termination could not be verified: outcome record failed" }, ["outcome record failed"]]);
  const preparing = Object.assign(gate, { windowsPreparation: {
    deadline: Date.now() + 15_000, unverifiedDrain: (words: string) => { told.push(`round ${words}`); },
  } });
  await assert.rejects(runReviewPreparation({ ...command, limit: 100, unverifiedDrain }, context.signal, preparing),
    { message: "Review preparation exit unverified: outcome record failed" });
  assert.deepEqual(told.slice(1), ["round outcome record failed", "outcome record failed"]);
});

void test("a lost receipt is the job's own failure only when its processes are shown gone", async context => {
  const words = "outcome no receipt; ownTimeOver no";
  const rows = [
    ["gone", { gone: true }, true, `Review job receipt lost: ${words}\n`, [words]],
    ["still running", { gone: false }, false, `Review job exit unverified: ${words}\n`, []],
    ["still running before its start was recorded", { gone: false, offered: false }, false, `Review job exit unverified: ${words}\n`, []],
  ] as const;
  for (const [name, seen, drained, line, watched] of rows) {
    const told: string[] = [];
    const result = await receiptWatch.run(said => told.push(said), () => unprovenJob(context, new Error("fixture"), undefined, seen));
    assert.deepEqual([result, told], [{ words, lines: [line], drained }, watched], name);
  }
});
