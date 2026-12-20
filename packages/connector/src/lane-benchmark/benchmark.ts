import { randomUUID } from "node:crypto";
import { availableParallelism } from "node:os";
import { errorText } from "../durable-write.ts";
import {
  benchmarkKind, benchmarkSampleUnsafe, benchmarkSampleValid, buildFailed, buildReceiptValid,
  cleanupVerified, isBenchmarkCommit, managedLaneProfile, type BenchmarkAttempt, type BenchmarkBuildReceipt,
  type BenchmarkCleanup, type BenchmarkLane, type BenchmarkRepeat, type BenchmarkRuntime, type BenchmarkSample,
  type LaneBenchmarkEvidence,
} from "./evidence.ts";

export type LaneBenchmarkSession = Readonly<{
  preflight(signal: AbortSignal): Promise<readonly BenchmarkRuntime[]>;
  start(attempt: BenchmarkAttempt, signal: AbortSignal): Promise<BenchmarkLane>;
  build(attempt: BenchmarkAttempt, lane: BenchmarkLane, commit: string, signal: AbortSignal): Promise<BenchmarkBuildReceipt>;
  continue(attempt: BenchmarkAttempt, lane: BenchmarkLane, receipt: BenchmarkBuildReceipt, signal: AbortSignal): Promise<boolean>;
  reconcile(attempt: BenchmarkAttempt, signal: AbortSignal): Promise<BenchmarkCleanup>;
  fingerprint(signal: AbortSignal): Promise<string>;
}>;
export type BenchmarkWorkspaces = Readonly<{
  prepare(level: number, signal: AbortSignal): Promise<readonly string[]>;
  remove(signal: AbortSignal): Promise<boolean>;
}>;
export type LaneBenchmarkRequest = Readonly<{ nodeId: string; runId: string; commit: string; ceiling: number; signal: AbortSignal }>;
type LaneBenchmarkPorts = Readonly<{
  session: LaneBenchmarkSession;
  workspaces: BenchmarkWorkspaces;
  sample(signal: AbortSignal): Promise<Omit<BenchmarkSample, "at">>;
  now?: () => number; cpuCount?: number;
}>;
type RunContext = Readonly<{
  request: LaneBenchmarkRequest; ports: LaneBenchmarkPorts; evidence: LaneBenchmarkEvidence;
  watchdog: ReturnType<typeof startWatchdog>;
}>;

function startWatchdog(ports: LaneBenchmarkPorts, evidence: LaneBenchmarkEvidence, now: () => number) {
  const stop = new AbortController();
  let active: BenchmarkRepeat | undefined;
  let sampling: Promise<void> | undefined;
  const read = async (repeat: BenchmarkRepeat): Promise<void> => {
    const at = now();
    const deadline = AbortSignal.timeout(managedLaneProfile.sampleMs);
    const sample = { at, ...await during(deadline, () => ports.sample(deadline)) };
    if (!benchmarkSampleValid(sample)) throw new Error("OS resource sample unavailable");
    repeat.samples.push(sample);
    if (benchmarkSampleUnsafe(sample, evidence.cpuCount)) {
      if (repeat.samples.length === 1) evidence.errors.push("Unsafe resources before dispatch");
      stop.abort(new Error("Resource limit reached"));
    }
  };
  const sampleRepeat = (repeat: BenchmarkRepeat): Promise<void> => {
    const pending = read(repeat).catch((error: unknown) => {
      evidence.errors.push(errorText(error));
      stop.abort(error);
    }).finally(() => { if (sampling === pending) sampling = undefined; });
    sampling = pending;
    return pending;
  };
  const interval = setInterval(() => {
    if (active !== undefined && sampling === undefined && !stop.signal.aborted) void sampleRepeat(active);
  }, managedLaneProfile.sampleMs).unref();
  return {
    signal: stop.signal,
    async begin(repeat: BenchmarkRepeat): Promise<void> {
      active = repeat;
      await sampleRepeat(repeat);
      repeat.startedAt = repeat.samples[0]?.at ?? repeat.startedAt;
    },
    async finish(): Promise<void> { active = undefined; await sampling; },
    dispose(): void { clearInterval(interval); },
  };
}

function operationSignal(signal: AbortSignal): AbortSignal {
  return AbortSignal.any([signal, AbortSignal.timeout(managedLaneProfile.operationTimeoutMs)]);
}

export function during<Value>(signal: AbortSignal, work: () => Promise<Value>): Promise<Value> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const aborted = (): void => reject(signal.reason instanceof Error ? signal.reason : new Error(errorText(signal.reason)));
    signal.addEventListener("abort", aborted, { once: true });
    void Promise.resolve().then(() => {
      signal.throwIfAborted();
      return work();
    }).then(resolve, reject).finally(() => signal.removeEventListener("abort", aborted));
  });
}

async function runRepeat(context: RunContext, repeat: BenchmarkRepeat, signal: AbortSignal): Promise<void> {
  const { request, ports, evidence, watchdog } = context;
  const now = ports.now ?? Date.now;
  const failedBuild = new AbortController();
  const trial = AbortSignal.any([signal, failedBuild.signal]);
  const recordError = (error: unknown): void => {
    if (!trial.aborted || error !== trial.reason) {
      evidence.errors.push(errorText(error));
      failedBuild.abort(error);
    }
  };
  try {
    await during(operationSignal(trial), () => watchdog.begin(repeat));
    await Promise.all(repeat.copies.map(async copy => {
      try {
        const operation = operationSignal(trial);
        copy.lane = await during(operation, () => ports.session.start(copy.attempt, operation));
      } catch (error: unknown) { recordError(error); }
    }));
    if (evidence.errors.length > 0 || trial.aborted || repeat.copies.some(copy => copy.lane === undefined)) return;
    await Promise.all(repeat.copies.map(async copy => {
      try {
        const buildSignal = AbortSignal.any([trial, AbortSignal.timeout(managedLaneProfile.buildTimeoutMs + managedLaneProfile.operationTimeoutMs)]);
        const receipt = await during(buildSignal, () => ports.session.build(copy.attempt, copy.lane!, request.commit, buildSignal));
        if (!buildReceiptValid(receipt, copy, request.commit)) throw new Error("Build tool receipt does not match the lane");
        copy.build = receipt;
        if (buildFailed(receipt)) failedBuild.abort(new Error("Build failed"));
      } catch (error: unknown) { recordError(error); }
    }));
    if (trial.aborted || evidence.errors.length > 0) return;
    const windows = repeat.copies.map(copy => copy.build!);
    if (Math.max(...windows.map(window => window.startedAt)) >= Math.min(...windows.map(window => window.endedAt))) {
      evidence.errors.push("Lane builds did not overlap");
      return;
    }
    await Promise.all(repeat.copies.map(async copy => {
      try {
        const operation = operationSignal(trial);
        copy.continued = await during(operation, () => ports.session.continue(copy.attempt, copy.lane!, copy.build!, operation));
        if (!copy.continued) throw new Error("Continued work was not verified");
      } catch (error: unknown) { recordError(error); }
    }));
  } catch (error: unknown) {
    recordError(error);
  } finally {
    await watchdog.finish();
    repeat.endedAt = now();
    const duration = repeat.endedAt - repeat.startedAt;
    const completedBuilds = repeat.copies.filter(copy => copy.build !== undefined && !buildFailed(copy.build)).length;
    repeat.completedBuildsPerHour = duration > 0 ? completedBuilds * 3_600_000 / duration : null;
    const cleanup = AbortSignal.timeout(managedLaneProfile.cleanupTimeoutMs);
    await Promise.all(repeat.copies.map(async copy => {
      try {
        copy.cleanup = await during(cleanup, () => ports.session.reconcile(copy.attempt, cleanup));
        if (!cleanupVerified(copy)) throw new Error("Dispatch, session or pane still unresolved");
      } catch (error: unknown) { evidence.errors.push(`Cleanup ${copy.attempt.name}: ${errorText(error)}`); }
    }));
  }
}

async function runLevels(context: RunContext, signal: AbortSignal): Promise<void> {
  const { request, ports, evidence } = context;
  const usedWorkspaces = new Set<string>();
  for (let level = 1; level <= request.ceiling; level += 1) {
    signal.throwIfAborted();
    const setupBudget = Math.min(2_147_483_647, managedLaneProfile.operationTimeoutMs * (level + 1));
    const setup = AbortSignal.any([signal, AbortSignal.timeout(setupBudget)]);
    const workspaces = await during(setup, () => ports.workspaces.prepare(level, setup));
    if (workspaces.length !== level || new Set(workspaces).size !== level || workspaces.some(workspace => usedWorkspaces.has(workspace))) {
      throw new Error("Incomplete isolated workspaces");
    }
    for (const workspace of workspaces) usedWorkspaces.add(workspace);
    const result = { level, repeats: [] as BenchmarkRepeat[] };
    evidence.levels.push(result);
    for (let index = 0; index < managedLaneProfile.repeats; index += 1) {
      signal.throwIfAborted();
      const repeat: BenchmarkRepeat = {
        samples: [], startedAt: 0, endedAt: 0, completedBuildsPerHour: null,
        copies: workspaces.map((workspace, slot) => {
          const id = randomUUID();
          return { attempt: { id, name: `bench-${id.replaceAll("-", "").slice(0, 24)}`, requestId: id, workspace, kind: benchmarkKind(slot, index) } };
        }),
      };
      result.repeats.push(repeat);
      await runRepeat(context, repeat, signal);
      if (evidence.errors.length > 0 || signal.aborted
        || repeat.copies.some(copy => copy.build === undefined || buildFailed(copy.build) || copy.continued !== true)) return;
    }
  }
}

const claimedWorkspaces = new WeakSet<BenchmarkWorkspaces>();

export async function runLaneBenchmark(request: LaneBenchmarkRequest, ports: LaneBenchmarkPorts): Promise<LaneBenchmarkEvidence> {
  const now = ports.now ?? Date.now;
  const evidence: LaneBenchmarkEvidence = {
    nodeId: request.nodeId, runId: request.runId, commit: request.commit, ceiling: request.ceiling,
    profile: managedLaneProfile.version, cpuCount: ports.cpuCount ?? availableParallelism(),
    fingerprint: "", measuredAt: 0, workspaceRemoved: false, preflight: [], interrupted: false, errors: [], levels: [],
  };
  if (claimedWorkspaces.has(ports.workspaces)) {
    evidence.errors.push("Benchmark workspaces already assigned to a run");
    evidence.measuredAt = now();
    return evidence;
  }
  claimedWorkspaces.add(ports.workspaces);
  const watchdog = startWatchdog(ports, evidence, now);
  const signal = AbortSignal.any([request.signal, watchdog.signal]);
  try {
    if (!isBenchmarkCommit(request.commit) || !Number.isSafeInteger(request.ceiling) || request.ceiling < 1
      || !Number.isSafeInteger(evidence.cpuCount) || evidence.cpuCount < 1) throw new Error("Invalid benchmark request");
    const setup = operationSignal(signal);
    evidence.preflight = await during(setup, () => ports.session.preflight(setup));
    if (evidence.preflight.length !== 2 || new Set(evidence.preflight.map(runtime => runtime.kind)).size !== 2)
      throw new Error("Provider route preflight incomplete");
    await runLevels({ request, ports, evidence, watchdog }, signal);
  } catch (error: unknown) {
    if (!request.signal.aborted) evidence.errors.push(errorText(error));
  } finally {
    watchdog.dispose();
    try {
      if (evidence.levels.every(level => level.repeats.every(repeat => repeat.copies.every(cleanupVerified)))) {
        evidence.workspaceRemoved = await ports.workspaces.remove(AbortSignal.timeout(managedLaneProfile.cleanupTimeoutMs));
        if (!evidence.workspaceRemoved) evidence.errors.push("Workspace cleanup not verified");
      }
      const cleanup = AbortSignal.timeout(managedLaneProfile.cleanupTimeoutMs);
      evidence.fingerprint = await during(cleanup, () => ports.session.fingerprint(cleanup));
    } catch (error: unknown) { evidence.errors.push(`Final cleanup: ${errorText(error)}`); }
    evidence.interrupted = request.signal.aborted;
    evidence.measuredAt = now();
  }
  return evidence;
}
