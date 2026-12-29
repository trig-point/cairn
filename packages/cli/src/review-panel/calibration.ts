import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";
import { loadConfigSync } from "@cairn/contract/config";
import { REVIEW_CALIBRATION_RECOVERY_PREFIX, REVIEW_CALIBRATION_RESULTS_DIRECTORY } from "@cairn/contract/host-state-list";
import { privateCredentialDirectory } from "@cairn/critic-harness";
import { installedAdmissionDirectory, privateReviewFile, ReviewAdmission, type RecoverySample } from "@cairn/critic-harness";
import { verifyReviewAdmissionCutover } from "./activate.ts";
import { evaluateCalibration, type CpuSample, type PanelResult } from "./calibration-evidence.ts";
import { calibrationNow, liveCalibrationSeats, sampleCalibrationHost, seatCpuTimes } from "./calibration-host.ts";
import { loadCalibrationPlan, panelArgs } from "./calibration-plan.ts";
import { superviseReviewCalibration } from "./calibration-supervisor.ts";
import type { CalibrationWorkerInput } from "./calibration-worker.ts";
import { atomicWriteReviewArtifact } from "./run-state.ts";

type LoadedPlan = ReturnType<typeof loadCalibrationPlan>;
type HostSample = Awaited<ReturnType<typeof sampleCalibrationHost>>;
type Result = ReturnType<typeof evaluateCalibration> & {
  step: string; level: number; fingerprint: string; node: string; solo: string; overlap: number;
};
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/u;
const resourceInterval = 15_000;
const safetyInterval = 750;

function isHealthy(sample: HostSample, plan: LoadedPlan["plan"], active: boolean): boolean {
  return Number.isFinite(sample.load) && sample.load <= plan.maxLoad && (!active || sample.load >= plan.minLoad) &&
    sample.freeBytes >= plan.minFreeBytes && sample.swapBytes !== null && sample.swapBytes <= plan.maxSwapBytes &&
    sample.memoryPressure !== null && sample.memoryPressure <= plan.maxMemoryPressure;
}

function priorStep(directory: string, root: string, id: string, fingerprint: string, node: string): Result {
  if (!uuid.test(id)) throw new Error("Expected a calibration step ID");
  const stepDir = join(root, id);
  privateCredentialDirectory(stepDir);
  const resultFile = join(stepDir, "result.json");
  const receiptFile = join(directory, `${REVIEW_CALIBRATION_RECOVERY_PREFIX}${id}.json`);
  for (const file of [receiptFile, resultFile]) privateReviewFile(file);
  const result = JSON.parse(readFileSync(resultFile, "utf8")) as Result;
  const receipt = JSON.parse(readFileSync(receiptFile, "utf8")) as { step: string };
  if (receipt.step !== id || result.step !== id || result.fingerprint !== fingerprint || result.node !== node ||
    result.passed !== true || !Number.isInteger(result.level) || result.level < 0)
    throw new Error("Previous successful step does not match the approved plan");
  return result;
}

function previousSteps(directory: string, root: string, previous: string | undefined, loaded: LoadedPlan) {
  if (previous === undefined) return { level: 0 };
  const prior = priorStep(directory, root, previous, loaded.fingerprint, loaded.plan.node);
  const solo = prior.level === 0 ? prior : priorStep(directory, root, prior.solo, loaded.fingerprint, loaded.plan.node);
  if (solo.level !== 0 || !loaded.panel.seats.every(seat => Number.isFinite(solo.soloP99Ms?.[seat.id])))
    throw new Error("Missing matching solo p99 measurements");
  return { level: prior.level + 1, solo };
}

async function launchPanel(input: CalibrationWorkerInput, run: string, signal: AbortSignal): Promise<PanelResult> {
  const worker = spawn(process.execPath, [fileURLToPath(new URL("./calibration-worker.js", import.meta.url))], {
    stdio: ["ignore", "ignore", "inherit", "ipc"], signal, killSignal: "SIGKILL", windowsHide: true,
  });
  const code = await new Promise<number>(resolve => {
    worker.on("error", error => process.stderr.write(`Calibration worker: ${error.message}\n`));
    worker.once("close", exitCode => resolve(exitCode ?? 2));
    worker.send?.(input, error => { if (error) worker.kill(); });
  });
  try {
    privateReviewFile(input.resultFile);
    return { run, code, envelope: JSON.parse(readFileSync(input.resultFile, "utf8")) as PanelResult["envelope"] & object };
  } catch { return { run, code: 2 }; }
}

function monitor(admission: ReviewAdmission, step: string, options: LoadedPlan["plan"], runtime: CalibrationRuntime) {
  const ready = Promise.withResolvers<boolean>();
  const resources: Array<HostSample & { at: number }> = [];
  const cpu: CpuSample[] = [];
  let overlap = { at: 0, runs: [] as string[] };
  let checkedAt = -Infinity;
  let cpuAt = -Infinity;
  const sampled = new Set<number>();
  const failures: string[] = [];
  async function safe(signal: AbortSignal) {
    const at = calibrationNow();
    if (at - checkedAt >= safetyInterval) {
      checkedAt = at;
      const host = await runtime.host(signal);
      resources.push({ ...host, at });
      if (!isHealthy(host, options, true)) return false;
    }
    signal.throwIfAborted();
    const launches = admission.calibrationLaunches(step);
    const before = liveCalibrationSeats(launches);
    const sampleCpu = before.length > 0 && (at - cpuAt >= resourceInterval || before.some(seat => !sampled.has(seat.id)));
    const times = sampleCpu ? await seatCpuTimes(signal) : new Map<number, string>();
    const after = new Set(liveCalibrationSeats(launches).map(seat => seat.id));
    const stayedLive = before.filter(seat => after.has(seat.id));
    const runs = [...new Set(stayedLive.map(seat => seat.run))];
    if (runs.length > overlap.runs.length) overlap = { at, runs };
    if (sampleCpu) {
      cpuAt = at;
      const seats = stayedLive.flatMap(launch => {
        const cpuTime = times.get(launch.pid!);
        if (!cpuTime) return [];
        sampled.add(launch.id);
        return [{ launch, cpuTime }];
      });
      cpu.push({ at, seats });
    }
    ready.resolve(true);
    return true;
  }
  return { ready, failures, resources, cpu, overlap: () => overlap,
    safe: (signal: AbortSignal) => safe(signal).catch((error: unknown) => {
      signal.throwIfAborted();
      failures.push(error instanceof Error ? error.message : "Host sample failed");
      return false;
    }) };
}

async function recover(options: LoadedPlan["plan"], runtime: CalibrationRuntime) {
  const samples: RecoverySample[] = [];
  const resources: Array<HostSample & { at: number }> = [];
  const deadline = AbortSignal.timeout(options.recoveryMs + 30_000);
  while (true) {
    deadline.throwIfAborted();
    const host = await runtime.host(AbortSignal.any([deadline, AbortSignal.timeout(2_500)]));
    const at = calibrationNow();
    const healthy = isHealthy(host, options, false);
    resources.push({ ...host, at });
    const last = samples.at(-1);
    if (!healthy || (last && at - last.at > 3_000)) samples.length = 0;
    if (healthy) samples.push({ at, healthy });
    if (samples[0] && at - samples[0].at >= options.recoveryMs) return { samples, resources };
    await delay(500, undefined, { signal: deadline });
  }
}

type CalibrationRuntime = { host: typeof sampleCalibrationHost; launch: typeof launchPanel;
  open: (directory: string, node: string) => Promise<ReviewAdmission> };
const nativeRuntime: CalibrationRuntime = { host: sampleCalibrationHost, launch: launchPanel,
  open: (directory, node) => ReviewAdmission.open(directory, undefined, false, node) };

export async function runCalibrationStep(loaded: LoadedPlan, directory: string, previous: string | undefined, signal: AbortSignal,
  overrides: Partial<CalibrationRuntime> = {}) {
  const runtime = { ...nativeRuntime, ...overrides };
  const admission = await runtime.open(directory, loaded.plan.node);
  try {
    return await runAdmittedStep(admission, loaded, directory, previous, signal, runtime);
  } finally { admission.close(); }
}

function ensureResultRoot(directory: string): string {
  const root = join(directory, REVIEW_CALIBRATION_RESULTS_DIRECTORY);
  try { mkdirSync(root, { mode: 0o700 }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  privateCredentialDirectory(root);
  return root;
}

async function runAdmittedStep(admission: ReviewAdmission, loaded: LoadedPlan, directory: string, previous: string | undefined,
  signal: AbortSignal, runtime: CalibrationRuntime) {
  const { plan, panel, prompt, fingerprint } = loaded;
  const root = ensureResultRoot(directory);
  const { level, solo } = previousSteps(directory, root, previous, loaded);
  const concurrency = plan.panels[level];
  if (concurrency === undefined) throw new Error("Approved calibration steps are complete");
  const preflight = await runtime.host(AbortSignal.any([signal, AbortSignal.timeout(2_500)]));
  if (!isHealthy(preflight, plan, true)) throw new Error("Calibration preflight is outside the approved limits");
  const starts = concurrency === 1 ? plan.soloRuns : concurrency;
  const step = await admission.reserveCalibration({ approval: plan.approval, maxConcurrentPanels: concurrency,
    totalStarts: starts, spacingMs: plan.spacingMs, durationMs: plan.durationMs, recoveryMs: plan.recoveryMs }, signal);
  const artifacts = join(root, step);
  const promptFile = join(artifacts, "prompt.txt");
  const stop = new AbortController();
  const workers = new AbortController();
  let finishedWhileAdmitted = false;
  const state = monitor(admission, step, plan, runtime);
  let workerDeadline: ReturnType<typeof setTimeout> | undefined;
  const supervisor = superviseReviewCalibration(admission, step, AbortSignal.any([signal, stop.signal]), state.safe)
    .finally(() => {
      workerDeadline = setTimeout(() => workers.abort(), 5_000).unref();
      state.ready.resolve(false);
    });
  const panels = prepareAndRunPanels();
  const [drain, results] = await Promise.allSettled([supervisor, panels]);
  clearTimeout(workerDeadline);
  const launches = admission.calibrationLaunches(step);
  const measurements = { launches, cpu: state.cpu, resources: state.resources,
    monitorFailures: state.failures, overlap: state.overlap() };
  if (drain.status === "rejected") {
    atomicWriteReviewArtifact(join(artifacts, "evidence.json"), { ...measurements, stoppedBy: "drain unverified" });
    throw new Error(`Calibration ${step} remains fenced`, { cause: drain.reason });
  }
  const stoppedBy = drain.value.stoppedBy === "requested" && !finishedWhileAdmitted
    ? (signal.aborted ? "interrupted" : "expiry") : drain.value.stoppedBy;
  const evidence = { ...measurements, ...drain.value, stoppedBy };
  const recovery = await recover(plan, runtime).catch((error: unknown) => {
    atomicWriteReviewArtifact(join(artifacts, "evidence.json"), evidence);
    throw new Error(`Calibration ${step} remains fenced`, { cause: error });
  });
  const recoveryReceipt = admission.finishCalibration(step, recovery.samples);
  atomicWriteReviewArtifact(join(artifacts, "evidence.json"), evidence);
  atomicWriteReviewArtifact(join(artifacts, "recovery-samples.json"), recovery.resources);
  const scored = evaluateCalibration({ panels: results.status === "fulfilled" ? results.value : [], roster: panel.seats,
    ...(solo && { solo: solo.soloP99Ms }), launches, samples: state.cpu,
    overlap: evidence.overlap.runs.length, concurrency, spacingMs: plan.spacingMs,
    stoppedBy: results.status === "rejected" && stoppedBy !== "monitor failure" ? "panel launch failed" : stoppedBy,
    expectedHead: plan.head });
  const result: Result = { ...scored, step, level, fingerprint, node: plan.node, solo: solo?.step ?? step, overlap: evidence.overlap.runs.length };
  atomicWriteReviewArtifact(join(artifacts, "result.json"), result);
  return { ...result, artifacts, recoveryReceipt };

  async function prepareAndRunPanels(): Promise<PanelResult[]> {
    try {
      mkdirSync(artifacts, { mode: 0o700 });
      writeFileSync(promptFile, prompt, { flag: "wx", mode: 0o600, flush: true });
      atomicWriteReviewArtifact(join(artifacts, "plan.json"), { ...plan, fingerprint, node: admission.node, selectedSeats: panel.seats });
      if (!await state.ready.promise || signal.aborted) return [];
      const children = Array.from({ length: starts }, () => {
        const run = randomUUID();
        return runtime.launch({ args: panelArgs(plan, promptFile, run), identity: panel.identity, directory,
          step, artifactRoot: artifacts, commits: { head: plan.head, base: plan.base },
          resultFile: join(artifacts, `panel-${run}.json`) }, run, workers.signal).catch(() => ({ run, code: 2 }));
      });
      const results = await Promise.all(children);
      finishedWhileAdmitted = admission.renewCalibration(step);
      return results;
    } finally { stop.abort(); }
  }
}

const usage = `usage: cairn review-panel calibrate --plan <json> [--previous <step-id>]
The approved plan sets node, approval, repo, promptFile, head, base, baseRemote, targetBranch,
include, toolCapability, billing, panels, soloRuns, timeoutMs, durationMs, spacingMs, recoveryMs,
minLoad, maxLoad, minFreeBytes, maxSwapBytes, and maxMemoryPressure.
Use increasing panel counts starting at 1. Run each next step with the previous successful step ID.
Keep background work steady within the approved load band. Set times in milliseconds and memory in bytes.
For API seats, use the credential owner with the installed cairn command.
Memory pressure is 100 minus free percent on macOS and full avg10 PSI on Linux.`;

export async function runCalibrationCommand(args: string[], output: (line: string) => void): Promise<number> {
  if (process.platform !== "darwin" && process.platform !== "linux")
    throw new Error("Review calibration requires macOS or Linux");
  const { values } = parseArgs({ args, options: { plan: { type: "string" }, previous: { type: "string" }, help: { type: "boolean" } } });
  if (values.help) { output(usage); return 0; }
  if (!values.plan) throw new Error("--plan is required");
  const loaded = loadCalibrationPlan(values.plan);
  if (loadConfigSync().daemon.nodeId !== loaded.plan.node) throw new Error("Calibration plan belongs to another node");
  if (!loaded.panel.complete) throw new Error("Calibration panel routes or launchers are unavailable");
  await verifyReviewAdmissionCutover();
  const controller = new AbortController();
  const stop = () => controller.abort();
  const signals = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
  const started = calibrationNow();
  const progress = setInterval(() => process.stderr.write(`Calibration step: ${Math.floor((calibrationNow() - started) / 1000)}s elapsed\n`), 2_000).unref();
  for (const signal of signals) process.on(signal, stop);
  try {
    const result = await runCalibrationStep(loaded, installedAdmissionDirectory(), values.previous, controller.signal);
    output(JSON.stringify(result));
    return result.passed ? 0 : 2;
  } finally {
    clearInterval(progress);
    for (const signal of signals) process.removeListener(signal, stop);
  }
}
