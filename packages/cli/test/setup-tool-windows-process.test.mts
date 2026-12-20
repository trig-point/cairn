import { BACKUP_TEST_HANG_CEILING_MILLISECONDS as ceiling } from "./support/backup-hang-ceiling.mts";
import assert from "node:assert/strict";
import { type ChildProcessWithoutNullStreams, type spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { PassThrough } from "node:stream";
import test from "node:test";
import { captureWindowsCooperativeToolProcess as capture } from "../src/setup-tool-windows-process.ts";
import type { ToolProcessResult } from "../src/setup-tool-process-types.ts";
import { SteppedClock } from "./support/setup-clock.mts";

function fixture(grace = 6000) {
  const clock = new SteppedClock(); const controller = new AbortController();
  const child = Object.assign(new EventEmitter(), { pid: 42, exitCode: null as number | null, signalCode: null as NodeJS.Signals | null,
    stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), kill: (): boolean => true });
  const ready = Promise.withResolvers<void>();
  const requests: Parameters<typeof spawnSync>[] = []; const results: ToolProcessResult[] = [];
  let fallback = false; let confirmed = true; let fallbackRuns = 0; let preparationFailure = false;
  let callbackError = false; let fallbackError = false; let fallbackWaits = false; let fallbackSignal: AbortSignal | undefined;
  const fallbackReady = Promise.withResolvers<void>(); const preparation = Promise.withResolvers<void>();
  let delayPreparation = false; let callbackUndefined = false; let abortAtSettlement = false; let settlements = 0; let disposals = 0; let markerAbsent = false;
  const job = { start: () => { ready.resolve(); return child as unknown as ChildProcessWithoutNullStreams; },
    settle: () => { settlements++; if (abortAtSettlement) controller.abort(); return Promise.resolve({ fallbackAllowed: fallback, cleanupConfirmed: confirmed, contained: { kind: fallback || markerAbsent ? "absent" : "present" } }); }, dispose: () => { disposals++; return Promise.resolve(); } };
  const run = () => capture({ platform: "win32", architecture: "x64", environment: {}, signal: controller.signal }, "C:\\node.exe", [], { SystemRoot: "C:\\Windows" },
    { clock, timeoutMs: 50, killGraceMs: grace, onResult: result => { results.push(result); if (callbackUndefined) throw new Map<string, unknown>().get("missing"); if (callbackError) throw new Error("callback failed"); } }, clock,
    async (signal, save) => {
      fallbackRuns++; fallbackSignal = signal; fallbackReady.resolve();
      const output = { exitCode: fallbackError ? 8 : 0, stdout: "fallback output", stderr: "fallback diagnostic" };
      save(output);
      if (fallbackWaits) { const waiting = Promise.withResolvers<void>(); signal.addEventListener("abort", () => waiting.reject(signal.reason), { once: true }); await waiting.promise; }
      if (fallbackError) throw new Error("fallback failed"); return output;
    }, async () => { if (delayPreparation) await preparation.promise; if (preparationFailure) throw new Error("asset refused"); return job; },
    ((...request: Parameters<typeof spawnSync>) => { requests.push(request); return { status: 0 }; }) as typeof spawnSync)
    .then(value => ({ value, error: undefined }), (error: Error & ToolProcessResult) => ({ value: undefined, error }));
  const close = () => { child.exitCode = 0; child.emit("close", 0, null); };
  return { clock, controller, child, ready: ready.promise, requests, results, run, close, fallbackReady: fallbackReady.promise, preparation,
    settlements: () => settlements, disposals: () => disposals, fallbackRuns: () => fallbackRuns, fallbackSignal: () => fallbackSignal,
    configure: (values: { fallback?: boolean; confirmed?: boolean; preparationFailure?: boolean; callbackError?: boolean; fallbackError?: boolean; fallbackWaits?: boolean; delayPreparation?: boolean; callbackUndefined?: boolean; abortAtSettlement?: boolean; markerAbsent?: boolean }) => {
      fallback = values.fallback ?? false; confirmed = values.confirmed ?? true; preparationFailure = values.preparationFailure ?? false;
      callbackError = values.callbackError ?? false; fallbackError = values.fallbackError ?? false; fallbackWaits = values.fallbackWaits ?? false; delayPreparation = values.delayPreparation ?? false; callbackUndefined = values.callbackUndefined ?? false; abortAtSettlement = values.abortAtSettlement ?? false; markerAbsent = values.markerAbsent ?? false;
    } };
}

for (const behaviour of ["false", "throw"] as const) await test(`condition 3: kill() ${behaviour} against a running wrapper uses hidden taskkill without /T`, { timeout: ceiling }, async () => {
  const run = fixture(); let calls = 0;
  run.child.kill = () => { calls++; if (behaviour === "throw") throw new Error("kill refused"); return false; };
  const pending = run.run(); await run.ready; run.controller.abort(); run.clock.advance(5999); assert.equal(calls, 0);
  run.clock.advance(1); assert.equal(calls, 1); assert.equal(run.requests.length, 1);
  assert.equal(run.requests[0]![0], "C:\\Windows\\System32\\taskkill.exe");
  assert.deepEqual(run.requests[0]![1], ["/PID", "42", "/F"]); assert.equal(run.requests[0]![2]!.windowsHide, true);
  run.close(); await pending;
});

for (const kind of ["success", "failure", "cancel", "callback"] as const) await test(`condition 4: fallback ${kind} keeps output, containment and diagnostics and publishes once`, { timeout: ceiling }, async () => {
  const run = fixture(); run.configure({ preparationFailure: true, fallbackError: kind === "failure", callbackError: kind === "callback", fallbackWaits: kind === "cancel" });
  const pending = run.run(); await run.fallbackReady;
  if (kind === "cancel") run.controller.abort();
  const result = await pending;
  assert.equal(run.fallbackRuns(), 1); assert.equal(run.results.length, 1); assert.equal(run.results[0]!.containment, "taskkill");
  assert.match(run.results[0]!.terminationDiagnostics!.join(" "), /Tool process containment unavailable: Error: asset refused/u);
  assert.equal(run.results[0]!.stdout, "fallback output");
  if (kind === "success") assert.equal(result.value!.containment, "taskkill");
  else { assert.ok(result.error); assert.equal(result.error.containment, "taskkill"); }
});

await test("condition 6: a launcher that cannot confirm cleanup rejects even after exit 0", { timeout: ceiling }, async () => {
    const run = fixture(); run.configure({ confirmed: false }); const pending = run.run(); await run.ready; run.close();
    const result = await pending; assert.match(result.error!.message, /Tool process cleanup unconfirmed/u);
    assert.equal(run.results[0]!.containment, "job"); assert.match(run.results[0]!.terminationDiagnostics!.join(" "), /cleanup unconfirmed/u);
    assert.equal(run.fallbackRuns(), 0);
});

await test("normal contained exit publishes a job result once and disposes all deadline timers", { timeout: ceiling }, async () => {
  const run = fixture(); const pending = run.run(); await run.ready; run.child.stdout.write("normal output"); run.close();
  const result = await pending; assert.equal(result.error, undefined); assert.equal(result.value.containment, "job");
  assert.equal(result.value.stdout, "normal output"); assert.equal(run.results.length, 1); assert.equal(run.clock.callbacks.size, 0);
});
