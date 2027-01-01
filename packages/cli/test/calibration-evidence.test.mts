import assert from "node:assert/strict";
import test from "node:test";
import { reviewSeatIdentity } from "@cairn/contract";
import { evaluateCalibration, type PanelResult } from "../src/review-panel/calibration-evidence.ts";
import type { CalibrationLaunch } from "@cairn/critic-harness";
import { buildPanelEnvelope } from "../src/review-panel/panel-envelope.ts";

const head = "e".repeat(40);
const host = { id: reviewSeatIdentity("review", "codex", "test-model", "max").id, route: "host" } as const;
const gateway = { id: "gateway-fixture", route: "gateway" } as const;

function panel(run: string, durationMs: number, id = host.id, error?: string): PanelResult {
  const seat = { id, displayName: id, model: "fixture", metered: false, transport: "cli" as const };
  const envelope = buildPanelEnvelope([{
    seat, startedAt: "2026-01-01T00:00:00.000Z", durationMs, durationSource: "measured", timedOut: false,
    outcome: error ? { status: "harness_error", reason: error }
      : { status: "reviewed", text: "The implementation verifies cleanup before releasing admission.", usage: null },
  }], {
    targetBranch: "main", baseRef: "main", snapshot: { headSha: head, treeClean: true },
    billing: { detected: "personal", requested: "personal", overridden: false, useGateway: false, chargedPools: [], warnings: [] },
    selectedSeatIds: [id], expectedSeats: 1,
  });
  return { run, code: 0, envelope };
}

function measurements(panels: PanelResult[], overlap: number, roster: ReadonlyArray<typeof host | typeof gateway> = [host]) {
  const launches: CalibrationLaunch[] = panels.map(({ run, envelope }, index) => ({
    id: index + 1, run, pid: index + 100, birth: `fixture:${index}`, stamp: index * 20, role: "seat", seat: envelope!.seats[0]!.id,
  }));
  return { panels, launches, overlap, roster, samples: [{ at: 50, seats: launches.map(launch => ({ launch, cpuTime: "0:00.03" })) }],
    expectedHead: head, spacingMs: 20, stoppedBy: "requested" };
}

void test("uses the matching solo seat durations as the nearest-rank p99", () => {
  const control = measurements([panel("first", 60), panel("second", 100), panel("third", 80)], 1);
  const result = evaluateCalibration({ ...control, concurrency: 1 });
  assert.equal(result.passed, true);
  assert.deepEqual(result.soloP99Ms, { [host.id]: 100 });
  const overlap = measurements([panel("first", 100), panel("second", 101)], 2);
  assert.deepEqual(evaluateCalibration({ ...overlap, concurrency: 2, solo: result.soloP99Ms }).readings.map(seat => seat.broken), [false, true]);
});

void test("requires live overlap, measured spacing and seat CPU for a passing step", () => {
  const overlap = measurements([panel("first", 90), panel("second", 95)], 2);
  assert.equal(evaluateCalibration({ ...overlap, concurrency: 2 }).passed, true);
  const partial = evaluateCalibration({ ...overlap, overlap: 1, concurrency: 2, spacingMs: 21, samples: [] });
  assert.deepEqual(partial.reasons, ["overlap unproven", "start spacing unproven", "seat CPU samples missing"]);
});

void test("scores safety stops and provider errors independently of slot count", () => {
  const stopped = measurements([panel("first", 90, gateway.id, "Seat provider returned an error")], 1, [gateway]);
  const result = evaluateCalibration({ ...stopped, concurrency: 1, stoppedBy: "safety" });
  assert.deepEqual(result.reasons, ["safety", "seat failed or exceeded solo p99"]);
  assert.deepEqual(result.errors, { gateway: 1, direct: 0, codexLoadBalancer: 0 });
  const reviewers = ["codex-gpt-6.2-sol", host.id, "sonnet"].map(id => ({ id, route: "host" as const }));
  const failures = measurements(reviewers.map(({ id }) => panel(id, 90, id, "Codex load balancer unavailable")), 1, reviewers);
  const checked = evaluateCalibration({ ...failures, concurrency: 1 });
  assert.equal(checked.errors.codexLoadBalancer, 2);
  assert.deepEqual(checked.readings.filter(seat => seat.codexLoadBalancerError).map(seat => seat.id), ["codex-gpt-6.2-sol", host.id]);
});

void test("counts a gateway's error answer as a gateway error and its rejected request as none", () => {
  const counted = [["unavailable", 429], ["config_error", 400]].map(([status, http]) => {
    const control = measurements([panel("first", 90, gateway.id)], 1, [gateway]);
    Object.assign(control.panels[0]!.envelope!.seats[0]!.outcome, { status, reason: `Gateway answered HTTP ${http} for model fixture` });
    return evaluateCalibration({ ...control, concurrency: 1 }).errors.gateway;
  });
  assert.deepEqual(counted, [1, 0]);
});
