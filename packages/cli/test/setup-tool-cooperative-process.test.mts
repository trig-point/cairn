import assert from "node:assert/strict";
import childProcess from "node:child_process";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";
import { captureLoggedToolProcess, captureToolProcess } from "../src/setup-tool-process.ts";
import type { ToolProcessOptions, ToolProcessResult } from "../src/setup-tool-process-types.ts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS as ceiling } from "./support/backup-sandbox.mts";
import { setupProcessTree, type ProcessTreeMode } from "./support/setup-process-tree.mts";
import { SteppedClock } from "./support/setup-clock.mts";
import { isAlive, waitFor } from "./support/processes.mts";

const posixOnly = process.platform === "win32" ? "Process-group fixtures are POSIX only; Windows cooperative runs use setup-tool-windows-runner-native.test.mts" : false;
const options = { timeout: ceiling, skip: posixOnly };
const scope = (signal: AbortSignal, platform = process.platform) => ({ platform, architecture: process.arch, environment: process.env, signal });
// Stands in for taskkill: records the request and stops the pid a real Windows would.
function mockTaskkill(context: TestContext) {
  const requests: { pid: number; executable: string; argumentsList: string[]; timeoutMs: number }[] = [];
  context.mock.method(childProcess, "spawnSync", (executable: string, argumentsList: string[], spawnOptions: { timeout: number }) => {
    assert.ok(executable.endsWith("taskkill.exe"));
    const pid = Number(argumentsList[1]); requests.push({ pid, executable, argumentsList, timeoutMs: spawnOptions.timeout });
    if (isAlive(pid)) process.kill(pid, "SIGKILL");
    return { status: 0 };
  });
  syncBuiltinESMExports();
  context.after(() => { context.mock.restoreAll(); syncBuiltinESMExports(); });
  return requests;
}
async function start(context: TestContext, mode: ProcessTreeMode = "cleanup", platform = process.platform, overrides: ToolProcessOptions = {}, logged = false) {
  const fixture = await setupProcessTree(context, { mode });
  const controller = new AbortController(); const clock = new SteppedClock();
  const captures: ToolProcessResult[] = [];
  const requests = platform === "win32" ? mockTaskkill(context) : [];
  let settled = false;
  const pending = (logged ? captureLoggedToolProcess : captureToolProcess)(scope(controller.signal, platform), process.execPath, ["--input-type=module", "-e", fixture.program], { ...process.env, SystemRoot: "C:\\Windows" }, {
    cancelViaStdin: true, clock, killGraceMs: 100, timeoutMs: 500,
    onResult: result => { assert.equal(settled, false); captures.push(result); }, ...overrides, ...(logged ? { limitMs: 500 } : {}),
  });
  const result = pending.then(value => { settled = true; return { value }; }, (error: Error) => { settled = true; return { error }; });
  const ready = await fixture.next("ready");
  context.after(() => { controller.abort(); clock.advance(10_000); });
  return { fixture, controller, clock, captures, requests, result, ready, settled: () => settled };
}

await test("logged cooperative cancellation keeps the ceiling, EOF cleanup and final output", options, async context => {
  for (const stop of ["abort", "deadline"] as const) {
    const run = await start(context, "cleanup", "darwin", {}, true);
    if (stop === "abort") run.controller.abort(); else run.clock.advance(500);
    await run.fixture.next("eof");
    assert.equal(run.settled(), false);
    run.fixture.send("finish");
    await waitFor(() => Promise.resolve(!isAlive(run.ready.pid) ? true : undefined), "logged root to exit");
    assert.equal(run.settled(), false);
    run.clock.advance(100);
    const result = await run.result;
    assert.match((result as { error: Error }).error.message, stop === "abort" ? /cancelled/u : /stopped at 500 ms/u);
    assert.equal(run.captures.length, 1);
    assert.match(run.captures[0]!.stdout, /final-report/u);
    assert.equal(run.captures[0]!.stdinCancelSent, true);
  }
});

for (const stop of ["abort", "deadline"] as const) {
  await test(`cooperative ${stop} holds stdin open and retains cleanup before rejecting`, options, async context => {
    const run = await start(context, "cleanup", "darwin");
    assert.equal((await run.fixture.noSignals()).eof, false);
    if (stop === "abort") run.controller.abort(); else run.clock.advance(500);
    await run.fixture.next("eof"); await run.fixture.noSignals();
    assert.equal(run.settled(), false);
    run.fixture.send("finish");
    await waitFor(() => Promise.resolve(!isAlive(run.ready.pid) ? true : undefined), "cooperative root to exit");
    assert.equal(run.settled(), false); run.clock.advance(100);
    const result = await run.result;
    assert.match((result as { error: Error }).error.message, stop === "abort" ? /cancelled/u : /timed out/u);
    assert.equal(run.captures.length, 1); assert.match(run.captures[0]!.stdout, /final-report/u);
    assert.equal(run.captures[0]!.stdinCancelSent, true);
  });
}

await test("ignored EOF preserves one grace and forces at its deadline", options, async context => {
  const run = await start(context, "ignore", "darwin", { timeoutMs: 50 });
  run.controller.abort(); await run.fixture.next("eof"); await run.fixture.noSignals();
  run.clock.advance(99); await run.fixture.noSignals(); assert.ok(isAlive(run.ready.pid));
  run.controller.abort(); run.clock.advance(1);
  const result = await run.result; assert.match((result as { error: Error }).error.message, /cancelled/u);
  assert.equal(run.captures.length, 1);
  await waitFor(() => Promise.resolve(!isAlive(run.ready.pid) ? true : undefined), "forced root to exit");
});

for (const cooperative of [false]) await test(`Windows plain calls keep immediate tree termination and no stdin cancellation (cancelViaStdin=${cooperative})`, { timeout: ceiling }, async context => {
  const run = await start(context, "ignore", "win32", { cancelViaStdin: cooperative });
  run.controller.abort(); await run.result;
  assert.deepEqual(run.requests, [{ pid: run.ready.pid, executable: "C:\\Windows\\System32\\taskkill.exe", argumentsList: ["/PID", String(run.ready.pid), "/T", "/F"], timeoutMs: 30_000 }]);
  assert.equal(run.captures.length, 1);
  assert.deepEqual(Object.keys(run.captures[0]!).sort(), ["exitCode", "stderr", "stdout"]);
});
