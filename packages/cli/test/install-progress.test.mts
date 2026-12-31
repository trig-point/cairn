import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import test from "node:test";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./support/backup-sandbox.mts";
import { installPhase, installPhases, installStep, installTiming, installWait } from "../src/install-progress.ts";
import type { AdmissionClock } from "../src/admission-probe.ts";



void test("real stderr progress survives a closed pipe", { timeout: BACKUP_TEST_HANG_CEILING_MILLISECONDS }, async testContext => {
  const source = [
    'import { once, errorMonitor } from "node:events";',
    `const progressModule = await import(${JSON.stringify(new URL("../src/install-progress.ts", import.meta.url).href)});`,
    'await once(process.stdin, "data");',
    'const progress = progressModule.bindInstallProgress();',
    'process.stderr.on(errorMonitor, error => { process.stdout.write(error.code); });',
    'for (const label of ["checking keys", "preparing keys", "saving configuration"]) progressModule.installStep({ progress }, label);',
  ].join("\n");
  const child = spawn(process.execPath, ["--input-type=module", "--eval", source], { stdio: "pipe", windowsHide: true });
  testContext.after(() => { child.kill("SIGKILL"); });
  let stdout = "";
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; });
  const closed = once(child, "close");
  child.stderr.destroy();
  child.stdin.end("go\n");
  const [exitCode] = await closed as [number | null, NodeJS.Signals | null];
  assert.equal(exitCode, 0);
  assert.equal(stdout, "EPIPE");
});

void test("install phases write start, exit and duration for each marked phase, mark a resolved failure failed, and write nothing when none is open", async () => {
  const lines: string[] = [];
  let now = 0;
  const phases = installPhases("setup host-install:", (line) => lines.push(line), () => now);
  phases.end("0");
  installStep({ phases }, "checking services"); now = 1_500;
  installPhase({ phases }, "inspecting sidecar"); now = 1_600;
  await installWait({ phases }, "waiting for services to start", {} as AdmissionClock, () => { now = 61_600; return Promise.resolve({ ready: false }); }, (result) => result.ready);
  phases.end("error");
  assert.deepEqual(lines, ["[timing] 1970-01-01T00:00:00.000Z exit=0 ms=1500 setup host-install: checking services",
    "[timing] 1970-01-01T00:00:01.500Z exit=0 ms=100 setup host-install: inspecting sidecar",
    "[timing] 1970-01-01T00:00:01.600Z exit=failed ms=60000 setup host-install: waiting for services to start",
    "[timing] 1970-01-01T00:01:01.600Z exit=error ms=0 setup host-install: after waiting for services to start"]);
});

void test("a redirected install gets its timing lines and a terminal gets none", () => {
  const written: string[] = [];
  const write = (text: string) => { written.push(text); return true; };
  assert.equal(installTiming({ isTTY: true, write }), undefined);
  installTiming({ isTTY: false, write })?.("[timing] one");
  assert.deepEqual(written, ["[timing] one\n"]);
});

void test("a redirected wait reports elapsed time while the operation is pending", async () => {
  const output: string[] = [];
  const operation = Promise.withResolvers<string>();
  let now = 0;
  let heartbeat: (() => void) | undefined;
  const clock = { now: () => now, schedule: (callback: () => void) => { heartbeat = callback; return () => { heartbeat = undefined; }; } };
  const running = installWait({ progress: { isTerminal: false, write: text => { output.push(text); } }, elapsed: true, heartbeat: true },
    "reading review model settings", clock, () => operation.promise);
  assert.deepEqual(output, ["cairn: reading review model settings (0s)\n"]);
  now = 2_000;
  assert.ok(heartbeat);
  heartbeat();
  assert.deepEqual(output, ["cairn: reading review model settings (0s)\n", "cairn: reading review model settings (2s)\n"]);
  operation.resolve("done");
  assert.equal(await running, "done");
  assert.equal(heartbeat, undefined);
});

void test("broken progress clocks and output preserve the operation result and error", async () => {
  for (const isTerminal of [true, false]) for (const fault of ["now", "schedule", "cancel", "write", "phase"] as const) {
    const failure = new Error(fault);
    const lines: string[] = [];
    let heartbeat: (() => void) | undefined;
    const clock: Pick<AdmissionClock, "now" | "schedule"> = { now: () => { if (fault === "now") throw failure; return 0; },
      schedule: callback => { if (fault === "schedule") throw failure; heartbeat = callback; return () => { if (fault === "cancel") throw failure; }; } };
    const context = { progress: { isTerminal, write: (text: string) => { if (fault === "write") throw failure; lines.push(text); } },
      phases: { mark: () => { if (fault === "phase") throw failure; }, end: () => { if (fault === "phase") throw failure; } } };
    assert.equal(await installWait(context, "checking tools", clock, () => Promise.resolve("kept")), "kept");
    const count = lines.length;
    heartbeat?.();
    assert.equal(lines.length, count);
    await assert.rejects(installWait(context, "checking tools", clock, () => Promise.reject(failure)), error => error === failure);
  }
  const controller = new AbortController();
  const pending = Promise.withResolvers<string>();
  const timers = new Set<() => void>();
  const lines: string[] = [];
  const clock = { now: () => 0, schedule: (callback: () => void) => { timers.add(callback); return () => { timers.delete(callback); }; } };
  const running = installWait({ progress: { isTerminal: true, write: text => { lines.push(text); } }, signal: controller.signal }, "checking tools", clock, () => pending.promise);
  const stale = [...timers];
  controller.abort(new Error("deadline"));
  assert.equal(timers.size, 0);
  const count = lines.length;
  for (const callback of stale) callback();
  assert.equal(lines.length, count);
  pending.resolve("kept after abort");
  assert.equal(await running, "kept after abort");

  for (const outcome of ["pass", "error", "cancel"] as const) {
    const output: string[] = [];
    const operation = Promise.withResolvers<string>();
    const signal = new AbortController();
    let clockCalls = 0;
    const quietClock = { now: () => { clockCalls += 1; return 0; }, schedule: () => { clockCalls += 1; return () => undefined; } };
    const wait = installWait({ progress: { isTerminal: false, write: text => { output.push(text); } }, signal: signal.signal }, "checking tools", quietClock, () => operation.promise);
    assert.deepEqual(output, ["cairn: checking tools\n"]);
    const failure = new Error(outcome);
    if (outcome === "cancel") signal.abort(failure);
    assert.deepEqual(output, ["cairn: checking tools\n"]);
    if (outcome === "pass") { operation.resolve("kept"); assert.equal(await wait, "kept"); }
    else { operation.reject(failure); await assert.rejects(wait, error => error === failure); }
    assert.deepEqual(output, ["cairn: checking tools\n", "cairn: checking tools: done\n"]);
    assert.equal(clockCalls, 0);
  }

});
