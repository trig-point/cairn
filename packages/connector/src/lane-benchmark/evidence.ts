import type { TranscriptItem } from "@cairn/contract/fleet";

export const managedLaneProfile = Object.freeze({
  version: "managed-lane-v1",
  repeats: 2,
  sampleMs: 1_000,
  maxSampleGapMs: 3_000,
  freeMemoryFloorBytes: 512 * 1024 * 1024,
  loadPerCpuCeiling: 2,
  buildTimeoutMs: 180_000,
  operationTimeoutMs: 60_000,
  cleanupTimeoutMs: 30_000,
});

export type BenchmarkKind = "claude" | "codex";
export type BenchmarkRuntime = Readonly<{
  kind: BenchmarkKind; version: string; route: string; model: string; standIn: boolean;
}>;
export type BenchmarkAttempt = Readonly<{
  id: string; name: string; requestId: string; workspace: string; kind: BenchmarkKind;
}>;
export type BenchmarkLane = Readonly<{
  paneId: string; sessionId: string; runtime: BenchmarkRuntime;
}>;
export type BenchmarkBuildReceipt = Readonly<{
  attemptId: string; workspace: string; commit: string; sessionId: string;
  startedAt: number; endedAt: number; exitCode: number | null; timedOut: boolean; outputHash: string;
}>;
export type BenchmarkCleanup = Readonly<{
  attemptId: string; name: string; requestId: string; paneId: string | null; dispatchedAt: number | null;
  dispatchSettled: boolean; sessionGone: boolean; paneGone: boolean; buildGone: boolean;
}>;
export type BenchmarkSample = Readonly<{ at: number; load: number; freeBytes: number; swapBytes: number | null }>;
export type BenchmarkCopy = {
  attempt: BenchmarkAttempt;
  lane?: BenchmarkLane;
  build?: BenchmarkBuildReceipt;
  continued?: boolean;
  cleanup?: BenchmarkCleanup;
};
export type BenchmarkRepeat = {
  copies: BenchmarkCopy[]; samples: BenchmarkSample[]; startedAt: number; endedAt: number;
  completedBuildsPerHour: number | null;
};
type BenchmarkLevel = { level: number; repeats: BenchmarkRepeat[] };
export type LaneBenchmarkEvidence = {
  nodeId: string; runId: string; profile: string; commit: string; ceiling: number;
  cpuCount: number; fingerprint: string; measuredAt: number; workspaceRemoved: boolean;
  preflight: readonly BenchmarkRuntime[];
  interrupted: boolean; errors: string[]; levels: BenchmarkLevel[];
};
export type LaneCalibration = Readonly<{
  maxVerifiedLanes: number; stop: "sampled-ceiling" | "witnessed-unsafe";
}>;
type CalibrationIdentity = Readonly<{ nodeId: string; fingerprint: string }>;

const commitPattern = /^[0-9a-f]{40}$/u;
const digestPattern = /^[0-9a-f]{64}$/u;

export function isBenchmarkCommit(value: string): boolean {
  return typeof value === "string" && commitPattern.test(value);
}

function nonempty(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function reading(value: number): boolean {
  return Number.isFinite(value) && value >= 0;
}

export function benchmarkSampleValid(sample: BenchmarkSample): boolean {
  return reading(sample.at) && reading(sample.load) && reading(sample.freeBytes) && (sample.swapBytes === null || reading(sample.swapBytes));
}

export function benchmarkSampleUnsafe(sample: BenchmarkSample, cpuCount: number): boolean {
  return sample.freeBytes < managedLaneProfile.freeMemoryFloorBytes
    || sample.load > cpuCount * managedLaneProfile.loadPerCpuCeiling;
}

export function benchmarkKind(slot: number, repeat: number): BenchmarkKind {
  return (slot + repeat) % 2 === 0 ? "claude" : "codex";
}

function validRuntime(runtime: BenchmarkRuntime): boolean {
  return (runtime.kind === "claude" || runtime.kind === "codex") && nonempty(runtime.version)
    && nonempty(runtime.route) && nonempty(runtime.model) && runtime.standIn === false;
}

function laneMatches(copy: BenchmarkCopy, preflight: readonly BenchmarkRuntime[]): boolean {
  const { attempt, lane } = copy;
  if (lane === undefined || !nonempty(lane.paneId) || !nonempty(lane.sessionId) || !validRuntime(lane.runtime)) return false;
  return preflight.some(runtime => runtime.kind === attempt.kind && runtime.kind === lane.runtime.kind
    && runtime.version === lane.runtime.version && runtime.route === lane.runtime.route && runtime.model === lane.runtime.model);
}

export function cleanupVerified(copy: BenchmarkCopy): boolean {
  const { attempt, cleanup, lane } = copy;
  return cleanup !== undefined && cleanup.attemptId === attempt.id && cleanup.name === attempt.name && cleanup.requestId === attempt.requestId
    && cleanup.dispatchSettled === true && cleanup.sessionGone === true && cleanup.paneGone === true && cleanup.buildGone === true
    && (cleanup.paneId === null || nonempty(cleanup.paneId))
    && (lane === undefined || lane.paneId === cleanup.paneId);
}

function isBuildReceipt(raw: unknown): raw is BenchmarkBuildReceipt {
  if (raw === null || typeof raw !== "object") return false;
  const receipt = raw as BenchmarkBuildReceipt;
  return [receipt.attemptId, receipt.workspace, receipt.sessionId].every(nonempty) && isBenchmarkCommit(receipt.commit)
    && typeof receipt.outputHash === "string" && digestPattern.test(receipt.outputHash)
    && reading(receipt.startedAt) && reading(receipt.endedAt) && receipt.startedAt <= receipt.endedAt
    && (receipt.timedOut === true ? receipt.exitCode === null
      : receipt.timedOut === false && Number.isInteger(receipt.exitCode) && receipt.exitCode! >= 0);
}

export function buildReceiptValid(receipt: unknown, copy: BenchmarkCopy, commit: string): receipt is BenchmarkBuildReceipt {
  return isBuildReceipt(receipt) && receipt.attemptId === copy.attempt.id && receipt.workspace === copy.attempt.workspace
    && receipt.commit === commit && receipt.sessionId === copy.lane?.sessionId;
}

export function buildFailed(receipt: BenchmarkBuildReceipt): boolean {
  return receipt.timedOut || receipt.exitCode !== 0;
}

function samplesCoverRepeat(repeat: BenchmarkRepeat, cpuCount: number): boolean {
  const firstSample = repeat.samples[0]!;
  if (firstSample.at !== repeat.startedAt || benchmarkSampleUnsafe(firstSample, cpuCount)
    || repeat.endedAt - repeat.samples.at(-1)!.at > managedLaneProfile.maxSampleGapMs) return false;
  let previousSampleAt = repeat.startedAt;
  for (const sample of repeat.samples) {
    if (!benchmarkSampleValid(sample) || sample.at < previousSampleAt || sample.at > repeat.endedAt
      || sample.at - previousSampleAt > managedLaneProfile.maxSampleGapMs) return false;
    previousSampleAt = sample.at;
  }
  return true;
}

function classifyRepeat(
  repeat: BenchmarkRepeat, level: number, repeatIndex: number, evidence: LaneBenchmarkEvidence, seen: Set<string>,
): "passed" | "unsafe" | "invalid" {
  if (!reading(repeat.startedAt) || !reading(repeat.endedAt) || repeat.endedAt < repeat.startedAt
    || repeat.endedAt > evidence.measuredAt || repeat.copies.length !== level || repeat.samples.length === 0) return "invalid";
  if (!samplesCoverRepeat(repeat, evidence.cpuCount)
    || new Set(repeat.copies.map(copy => copy.attempt.workspace)).size !== level) return "invalid";
  const panes = repeat.copies.map(copy => copy.cleanup?.paneId).filter(pane => pane != null);
  if (new Set(panes).size !== panes.length) return "invalid";
  return classifyBuilds(repeat, level, repeatIndex, evidence, seen);
}

function classifyBuilds(
  repeat: BenchmarkRepeat, level: number, repeatIndex: number, evidence: LaneBenchmarkEvidence, seen: Set<string>,
): "passed" | "unsafe" | "invalid" {
  const builds: BenchmarkBuildReceipt[] = [];
  for (const [slot, copy] of repeat.copies.entries()) {
    const { attempt, build, cleanup } = copy;
    const identities = [`id:${attempt.id}`, `name:${attempt.name}`, `request:${attempt.requestId}`];
    if (copy.lane !== undefined) identities.push(`session:${copy.lane.sessionId}`);
    if (![attempt.id, attempt.name, attempt.requestId, attempt.workspace].every(nonempty)
      || identities.some(identity => seen.has(identity)) || attempt.kind !== benchmarkKind(slot, repeatIndex)
      || !cleanupVerified(copy) || cleanup?.dispatchedAt === null || cleanup?.dispatchedAt === undefined
      || !reading(cleanup.dispatchedAt) || cleanup.dispatchedAt < repeat.startedAt || cleanup.dispatchedAt > repeat.endedAt
      || (copy.lane !== undefined && !laneMatches(copy, evidence.preflight))) return "invalid";
    for (const identity of identities) seen.add(identity);
    if (build === undefined) continue;
    if (!buildReceiptValid(build, copy, evidence.commit) || build.startedAt < cleanup.dispatchedAt
      || build.endedAt > repeat.endedAt) return "invalid";
    builds.push(build);
  }
  const failed = builds.filter(buildFailed);
  const complete = builds.length === level && failed.length === 0;
  const latestDispatch = Math.max(...repeat.copies.map(copy => copy.cleanup!.dispatchedAt!));
  if (builds.some(build => build.startedAt < latestDispatch)
    || (complete && Math.max(...builds.map(build => build.startedAt)) >= Math.min(...builds.map(build => build.endedAt)))) return "invalid";
  const stopAt = Math.min(...failed.map(build => build.endedAt),
    ...repeat.samples.filter(sample => benchmarkSampleUnsafe(sample, evidence.cpuCount)).map(sample => sample.at));
  if (Number.isFinite(stopAt)) return repeat.copies.every(copy => copy.cleanup!.dispatchedAt! <= stopAt) ? "unsafe" : "invalid";
  return complete && repeat.copies.every(copy => copy.continued === true) ? "passed" : "invalid";
}

function evidenceMatches(evidence: LaneBenchmarkEvidence, expected: CalibrationIdentity): boolean {
  return nonempty(evidence.nodeId) && evidence.nodeId === expected.nodeId && nonempty(evidence.runId)
    && evidence.profile === managedLaneProfile.version && isBenchmarkCommit(evidence.commit)
    && nonempty(evidence.fingerprint) && evidence.fingerprint === expected.fingerprint
    && Number.isSafeInteger(evidence.ceiling) && evidence.ceiling >= 1
    && Number.isSafeInteger(evidence.cpuCount) && evidence.cpuCount >= 1 && reading(evidence.measuredAt)
    && evidence.interrupted === false && evidence.workspaceRemoved === true && Array.isArray(evidence.errors)
    && evidence.errors.length === 0 && Array.isArray(evidence.levels) && Array.isArray(evidence.preflight)
    && evidence.preflight.length === 2 && evidence.preflight.every(validRuntime)
    && new Set(evidence.preflight.map((runtime: BenchmarkRuntime) => runtime.kind)).size === 2;
}

function classifyLevel(
  level: BenchmarkLevel, evidence: LaneBenchmarkEvidence, seen: Set<string>, previousEnd: number, usedWorkspaces: Set<string>,
): "passed" | "unsafe" | "invalid" {
  if (!Array.isArray(level.repeats) || level.repeats.length > managedLaneProfile.repeats) return "invalid";
  const workspaces = level.repeats[0]?.copies.map(copy => copy.attempt.workspace) ?? [];
  if (workspaces.some(workspace => usedWorkspaces.has(workspace))) return "invalid";
  for (const workspace of workspaces) usedWorkspaces.add(workspace);
  for (const [repeatIndex, repeat] of level.repeats.entries()) {
    if (repeat.startedAt < previousEnd || !Array.isArray(repeat.copies) || !Array.isArray(repeat.samples)
      || repeat.copies.some((copy, slot) => copy.attempt.workspace !== workspaces[slot])) return "invalid";
    const result = classifyRepeat(repeat, level.level, repeatIndex, evidence, seen);
    previousEnd = repeat.endedAt;
    if (result === "invalid") return result;
    if (result === "unsafe") return repeatIndex === level.repeats.length - 1 ? result : "invalid";
  }
  return level.repeats.length === managedLaneProfile.repeats ? "passed" : "invalid";
}

export function validateLaneCalibration(raw: unknown, expected: CalibrationIdentity): LaneCalibration | null {
  try {
    const evidence = raw as LaneBenchmarkEvidence;
    if (!evidenceMatches(evidence, expected)) return null;
    let cap = 0;
    let previousEnd = 0;
    const seen = new Set<string>();
    const usedWorkspaces = new Set<string>();
    for (const [index, level] of evidence.levels.entries()) {
      if (level.level !== cap + 1 || level.level > evidence.ceiling) return null;
      const result = classifyLevel(level, evidence, seen, previousEnd, usedWorkspaces);
      if (result === "invalid") return null;
      if (result === "unsafe") {
        return cap > 0 && index === evidence.levels.length - 1
          ? { maxVerifiedLanes: cap, stop: "witnessed-unsafe" } : null;
      }
      previousEnd = level.repeats.at(-1)!.endedAt;
      cap = level.level;
    }
    return cap === evidence.ceiling ? { maxVerifiedLanes: cap, stop: "sampled-ceiling" } : null;
  } catch {
    return null;
  }
}

export const laneBenchmarkBuildMarker = "CAIRN_MANAGED_BUILD ";
const buildCommandPattern = /^node (?:[a-zA-Z0-9_./-]+\/)?lane-benchmark\/build\.js [a-zA-Z0-9_-]+ [a-zA-Z0-9_-]+ [a-f0-9]{40}$/u;

export function readLaneBenchmarkBuildResult(item: TranscriptItem, command: string): BenchmarkBuildReceipt {
  if (item.kind !== "tool" || item.text === null || item.clip.clipped || item.abandoned
    || !["Bash", "shell"].includes(item.toolName) || command.length > 200 || !buildCommandPattern.test(command)
    || item.inputSummary !== command) {
    throw new Error("Expected completed benchmark build tool output");
  }
  const receipts = item.text.split(/\r?\n/u).filter(line => line.startsWith(laneBenchmarkBuildMarker));
  if (receipts.length !== 1) throw new Error("Expected one benchmark build tool receipt");
  const raw: unknown = JSON.parse(receipts[0]!.slice(laneBenchmarkBuildMarker.length));
  if (!isBuildReceipt(raw)) throw new Error("Malformed benchmark build tool receipt");
  return raw;
}
