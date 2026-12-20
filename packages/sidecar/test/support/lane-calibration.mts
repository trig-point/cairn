import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { laneEvidenceDigest, managedLaneWorkload, observeLaneCalibration, type LaneBenchmarkEvidence } from "@cairn/connector";
import type { HarnessReport } from "@cairn/contract/fleet";

const unknownHarness = { status: "unknown", reason: "not-tracked" } as const;
export const calibrationHarness: HarnessReport = {
  cairn: unknownHarness, claudeConfig: unknownHarness, codexConfig: unknownHarness,
  claudeCode: { status: "read", value: { version: "2.0" }, source: "pane" },
  codex: { status: "read", value: { version: "3.0" }, source: "pane" },
  routing: { claude: { status: "read", value: { kind: "not-set" } }, codex: { status: "read", value: { kind: "not-set" } } },
};
export const calibrationLaunch = {
  claude: { model: "claude-test", route: laneEvidenceDigest("direct") },
  codex: { model: "codex-test", route: laneEvidenceDigest("gateway/profile-a") },
};
export function calibrationFixture(nodeId: string, measuredAt: number) {
  const observation = observeLaneCalibration(calibrationHarness, calibrationLaunch);
  assert.ok(observation);
  const preflight = (["claude", "codex"] as const).map(kind => ({ kind, ...observation[kind], standIn: false }));
  const workspace = join(tmpdir(), "lane-benchmark-worktree");
  const commit = managedLaneWorkload.commit;
  const evidence: LaneBenchmarkEvidence = {
    nodeId, fingerprint: observation.fingerprint, cpuCount: observation.cpuCount,
    runId: "calibration-test", measuredAt, commit, profile: managedLaneWorkload.version, ceiling: 1,
    errors: [], workspaceRemoved: true, interrupted: false, preflight,
    levels: [{ level: 1, repeats: preflight.map((runtime, index) => {
      const startedAt = measuredAt - 50 + index * 10;
      const id = runtime.kind;
      const attempt = { id, name: id, requestId: id, workspace, kind: runtime.kind };
      const lane = { paneId: id, sessionId: id, runtime };
      const build = { attemptId: id, workspace, commit, sessionId: id, startedAt: startedAt + 1, endedAt: startedAt + 3,
        exitCode: 0, timedOut: false, outputHash: "a".repeat(64) };
      const cleanup = { attemptId: id, name: id, requestId: id, paneId: id, dispatchedAt: startedAt,
        dispatchSettled: true, sessionGone: true, paneGone: true, buildGone: true };
      return { startedAt, endedAt: startedAt + 4, completedBuildsPerHour: null,
        samples: [{ at: startedAt, load: 0, freeBytes: 1024 ** 3, swapBytes: null }],
        copies: [{ attempt, lane, build, cleanup, continued: true }] };
    }) }],
  };
  return { evidence, observation };
}
