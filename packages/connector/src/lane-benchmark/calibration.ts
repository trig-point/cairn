import { createHash } from "node:crypto";
import { arch, availableParallelism, cpus, platform, release, totalmem } from "node:os";
import {
  MAX_LANE_EVIDENCE_BYTES, parseLaneCalibrationSample,
  type HarnessReport, type LaneCalibrationObservation, type LaneCalibrationSample,
} from "@cairn/contract/fleet";
import { managedLaneProfile, validateLaneCalibration, type BenchmarkRuntime, type LaneBenchmarkEvidence } from "./evidence.ts";

export const managedLaneWorkload = Object.freeze({
  version: managedLaneProfile.version,
  commit: "40ad02334a8651ab2d95aa4409344fcd14b5f10c",
});

const validityMs = 30 * 24 * 60 * 60 * 1000;
export const laneCalibrationClockSkewMs = 5 * 60 * 1000;
const token = /^[A-Za-z0-9][A-Za-z0-9 ._:-]{0,127}$/u;

type Identity = Pick<LaneCalibrationObservation, "claude" | "codex">;
export type LaneCalibrationLaunch = Readonly<Record<keyof Identity, Pick<Identity["claude"], "route" | "model">>>;
export type LaneCalibrationRecord = Readonly<{
  nodeId: string;
  workload: typeof managedLaneWorkload;
  fingerprint: string;
  cpuCount: number;
  runtime: Identity;
  measuredAt: number;
  expiresAt: number;
  maxVerifiedLanes: number;
  evidenceRunId: string;
}>;

export type LaneCalibrationMismatch = "workload-changed" | "machine-changed" | "runtime-changed" | "expired";
type Verification = Readonly<{ kind: "verified"; record: LaneCalibrationRecord }> |
  Readonly<{ kind: "refused"; reason: LaneCalibrationMismatch | "wrong-node" | "invalid-evidence" }>;

export function laneEvidenceDigest(body: string): string {
  return createHash("sha256").update(body).digest("hex");
}

export function laneCalibrationHardware(): Pick<LaneCalibrationObservation, "fingerprint" | "cpuCount"> | undefined {
  const model = cpus()[0]?.model.trim();
  const cpuCount = availableParallelism();
  const memory = totalmem();
  const osRelease = release();
  if (!model || !osRelease || cpuCount < 1 || memory <= 0) return undefined;
  const fingerprint = laneEvidenceDigest(JSON.stringify([1, platform(), arch(), osRelease, model, cpuCount, memory]));
  return { fingerprint, cpuCount };
}

export function observeLaneCalibration(harness: HarnessReport | undefined, launch: LaneCalibrationLaunch | undefined): LaneCalibrationObservation | undefined {
  const hardware = laneCalibrationHardware();
  if (hardware === undefined || harness === undefined || launch === undefined ||
    harness.claudeCode.status !== "read" || harness.codex.status !== "read"
    // A service-PATH version may be a copy no lane runs, so it never calibrates a lane.
    || harness.claudeCode.source !== "pane" || harness.codex.source !== "pane") return undefined;
  return {
    ...hardware,
    claude: { version: harness.claudeCode.value.version, route: launch.claude.route, model: launch.claude.model },
    codex: { version: harness.codex.value.version, route: launch.codex.route, model: launch.codex.model },
  };
}

function sameRuntime(expected: Identity["claude"], observed: Identity["claude"]): boolean {
  return expected.version === observed.version && expected.route === observed.route && expected.model === observed.model;
}

export function laneCalibrationMismatch(
  record: LaneCalibrationRecord, observation: LaneCalibrationObservation, now: number, workload: Readonly<{ version: string; commit: string }> = managedLaneWorkload,
): LaneCalibrationMismatch | undefined {
  if (record.workload.version !== workload.version || record.workload.commit !== workload.commit) return "workload-changed";
  if (record.fingerprint !== observation.fingerprint || record.cpuCount !== observation.cpuCount) return "machine-changed";
  if (now >= record.expiresAt) return "expired";
  if (!sameRuntime(record.runtime.claude, observation.claude) || !sameRuntime(record.runtime.codex, observation.codex)) return "runtime-changed";
  return undefined;
}

function measuredRuntime(runtime: BenchmarkRuntime) {
  return { version: runtime.version, route: runtime.route, model: runtime.model };
}

export function verifyLaneEvidence(raw: unknown, nodeId: string, observation: LaneCalibrationObservation, now: number, skewMs = 0): Verification {
  const evidence = raw as LaneBenchmarkEvidence | null;
  if (evidence === null || typeof evidence !== "object" || (typeof evidence.runId !== "string" || !token.test(evidence.runId))) return { kind: "refused", reason: "invalid-evidence" };
  if (evidence.nodeId !== nodeId) return { kind: "refused", reason: "wrong-node" };
  if (evidence.profile !== managedLaneWorkload.version || evidence.commit !== managedLaneWorkload.commit) {
    return { kind: "refused", reason: "workload-changed" };
  }
  if (evidence.fingerprint !== observation.fingerprint || evidence.cpuCount !== observation.cpuCount) {
    return { kind: "refused", reason: "machine-changed" };
  }
  const expiresAt = evidence.measuredAt + validityMs;
  if (!Number.isSafeInteger(evidence.measuredAt) || evidence.measuredAt <= 0 ||
    !Number.isSafeInteger(expiresAt) || evidence.measuredAt > now + skewMs) return { kind: "refused", reason: "invalid-evidence" };
  if (now >= expiresAt) return { kind: "refused", reason: "expired" };
  const verdict = validateLaneCalibration(evidence, { nodeId, fingerprint: observation.fingerprint });
  if (verdict === null) return { kind: "refused", reason: "invalid-evidence" };
  const runtime = {
    claude: measuredRuntime(evidence.preflight.find(entry => entry.kind === "claude")!),
    codex: measuredRuntime(evidence.preflight.find(entry => entry.kind === "codex")!),
  };
  if (!sameRuntime(runtime.claude, observation.claude) || !sameRuntime(runtime.codex, observation.codex)) {
    return { kind: "refused", reason: "runtime-changed" };
  }
  return { kind: "verified", record: {
    nodeId, workload: managedLaneWorkload, fingerprint: observation.fingerprint, cpuCount: observation.cpuCount,
    runtime, measuredAt: evidence.measuredAt, expiresAt, maxVerifiedLanes: verdict.maxVerifiedLanes, evidenceRunId: evidence.runId,
  } };
}

function wireRuntime(runtime: BenchmarkRuntime): BenchmarkRuntime {
  return { kind: runtime.kind, ...measuredRuntime(runtime), standIn: runtime.standIn };
}

export function laneEvidenceBody(evidence: LaneBenchmarkEvidence, wire = false): string {
  if (evidence.errors.length !== 0) throw new Error("Failed benchmark cannot publish");
  const identifiers = new Map<string, string>();
  const opaque = (value: string): string => {
    if (wire) {
      if (!/^ref-[1-9][0-9]*$/u.test(value)) throw new Error("Invalid calibration reference");
      return value;
    }
    const existing = identifiers.get(value);
    if (existing !== undefined) return existing;
    const id = `ref-${identifiers.size + 1}`;
    identifiers.set(value, id);
    return id;
  };
  const { nodeId, runId, profile, commit, ceiling, cpuCount, fingerprint, measuredAt, workspaceRemoved, interrupted } = evidence;
  return JSON.stringify({
    nodeId, runId, profile, commit, ceiling, cpuCount, fingerprint, measuredAt, workspaceRemoved, interrupted,
    errors: [],
    preflight: evidence.preflight.map(wireRuntime),
    levels: evidence.levels.map(level => ({
      level: level.level,
      repeats: level.repeats.map(repeat => ({
        startedAt: repeat.startedAt, endedAt: repeat.endedAt, completedBuildsPerHour: null,
        samples: repeat.samples.map(({ at, load, freeBytes, swapBytes }) => ({ at, load, freeBytes, swapBytes })),
        copies: repeat.copies.map(({ attempt, lane, build, continued, cleanup }) => ({
          attempt: { id: opaque(attempt.id), name: opaque(attempt.name), requestId: opaque(attempt.requestId), workspace: opaque(attempt.workspace), kind: attempt.kind },
          lane: lane === undefined ? undefined : { paneId: opaque(lane.paneId), sessionId: opaque(lane.sessionId), runtime: wireRuntime(lane.runtime) },
          continued: continued === undefined ? undefined : continued === true,
          build: build === undefined ? undefined : {
            attemptId: opaque(build.attemptId), workspace: opaque(build.workspace), commit: build.commit, sessionId: opaque(build.sessionId),
            startedAt: build.startedAt, endedAt: build.endedAt, exitCode: build.exitCode, timedOut: build.timedOut, outputHash: build.outputHash,
          },
          cleanup: cleanup === undefined ? undefined : {
            attemptId: opaque(cleanup.attemptId), name: opaque(cleanup.name), requestId: opaque(cleanup.requestId),
            paneId: cleanup.paneId === null ? null : opaque(cleanup.paneId), dispatchedAt: cleanup.dispatchedAt,
            dispatchSettled: cleanup.dispatchSettled, sessionGone: cleanup.sessionGone, paneGone: cleanup.paneGone, buildGone: cleanup.buildGone,
          },
        })),
      })),
    })),
  });
}

export function boundedLaneEvidence(body: string): boolean {
  return Buffer.byteLength(body) <= MAX_LANE_EVIDENCE_BYTES;
}

export function calibrationSample(observation: LaneCalibrationObservation, digest: string, body?: string): LaneCalibrationSample {
  return parseLaneCalibrationSample({ kind: "evidence", digest, observation, ...(body === undefined ? {} : { body }) }) ?? { kind: "unavailable" };
}
