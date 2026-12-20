import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import type {
  CapturedPaneProcess,
  ProcessStatusActionResult,
  ReReadProcessRow,
} from "@cairn/contract/fleet";
import {
  isFullyRemoved,
  killReportVerdict,
  reReadEvidenceFrom,
  type CaptureEvidence,
  type ReReadEvidence,
} from "../src/kill/report-verdict.ts";

const startArbitrary = fc.constantFrom(1_000, 2_000);
const stateArbitrary = fc.option(fc.constantFrom("S", "S+", "Z", "Z+", "R"), { nil: undefined });

const memberArbitrary = (pid: number): fc.Arbitrary<CapturedPaneProcess> => fc.record({
  pid: fc.constant(pid),
  parentPid: fc.constant(pid === 10 ? 1 : 10),
  identity: fc.oneof(
    fc.record({
      kind: fc.constant("valid" as const),
      startedAtMs: startArbitrary,
      basename: fc.constantFrom("zsh", "node", "claude"),
    }),
    fc.record({ kind: fc.constant("unread" as const), reason: fc.constant("unreadable start") }),
  ),
  label: fc.constantFrom("agent", "started-by-agent", "other-process-in-pane", "relationship-unknown" as const),
});

const rowArbitrary = (pid: number): fc.Arbitrary<ReReadProcessRow> => fc.oneof(
  fc.constant({ pid, kind: "absent" as const }),
  fc.constant({ pid, kind: "unread" as const, reason: "cut" }),
  fc.record({
    pid: fc.constant(pid),
    kind: fc.constant("valid" as const),
    parentPid: fc.constant(1),
    startedAtMs: startArbitrary,
    basename: fc.constant("node"),
  }).chain((row) => stateArbitrary.map((state) => (state === undefined ? row : { ...row, state }))),
);

const scenarioArbitrary = fc.integer({ min: 1, max: 4 }).chain((extra) => {
  const pids = [10, ...Array.from({ length: extra }, (_, index) => 20 + index)];
  return fc.record({
    captureOk: fc.boolean(),
    members: fc.tuple(...pids.map(memberArbitrary)),
    agentPick: fc.option(fc.constantFrom(...pids), { nil: undefined }),
    rereadKind: fc.constantFrom("ok", "failed", "not-requested", "missing-pid", "extra-pid"),
    rows: fc.tuple(...pids.map(rowArbitrary)),
  });
});

type Scenario = {
  captureOk: boolean;
  members: CapturedPaneProcess[];
  agentPick: number | undefined;
  rereadKind: string;
  rows: ReReadProcessRow[];
};

function evidenceFor(scenario: Scenario): Readonly<{ capture: CaptureEvidence; reread: ReReadEvidence; rereadOk: boolean }> {
  const capture: CaptureEvidence = scenario.captureOk
    ? {
        kind: "ok",
        capture: {
          status: "observed",
          sampledAt: "2026-09-27T21:00:00.000Z",
          shellPid: 10,
          agent: scenario.agentPick === undefined
            ? { kind: "unknown", reason: "no-match" }
            : { kind: "identified", pid: scenario.agentPick },
          processes: scenario.members,
        },
      }
    : { kind: "unobserved", reason: "parent-cycle" };
  const pids = scenario.members.map((member) => member.pid);
  let result: ProcessStatusActionResult;
  if (scenario.rereadKind === "failed") {
    result = { status: "failed", reason: "timeout" };
  } else if (scenario.rereadKind === "missing-pid") {
    result = { status: "read", sampledAt: "t", rows: scenario.rows.slice(1) };
  } else if (scenario.rereadKind === "extra-pid") {
    result = { status: "read", sampledAt: "t", rows: [...scenario.rows, { pid: 999, kind: "absent" }] };
  } else {
    result = { status: "read", sampledAt: "t", rows: scenario.rows };
  }
  const reread: ReReadEvidence = scenario.rereadKind === "not-requested" || !scenario.captureOk
    ? { kind: "not-requested" }
    : reReadEvidenceFrom(pids, result);
  return { capture, reread, rereadOk: reread.kind === "ok" };
}

void test("partial coverage never renders the nothing-running verdict, and nothing running is hidden", () => {
  fc.assert(fc.property(scenarioArbitrary, (generated) => {
    const scenario = generated as Scenario;
    const { capture, reread } = evidenceFor(scenario);
    const verdict = killReportVerdict(capture, reread);
    if (verdict.coverage === "partial") {
      assert.notEqual(verdict.verdict, "none-running");
      assert.equal(isFullyRemoved(verdict, { departure: "pane-closed-seen" }), false);
    }
    const running = [...verdict.classes].filter(([, pidClass]) => pidClass === "running").map(([pid]) => pid);
    const zombies = [...verdict.classes].filter(([, pidClass]) => pidClass === "zombie").map(([pid]) => pid);
    assert.deepEqual(verdict.survivors.map((survivor) => survivor.pid), running);
    assert.deepEqual(verdict.zombies.map((zombie) => zombie.pid), zombies);
    if (running.length > 0) {
      assert.equal(verdict.verdict, "survivors");
    }
  }), { numRuns: 500 });
});

void test("an unread captured child is gone only when the reread confirms its pid absent", () => {
  const capture: CaptureEvidence = { kind: "ok", capture: {
    status: "observed", sampledAt: "2026-11-05T02:29:11.850Z", shellPid: 72375,
    agent: { kind: "identified", pid: 72380 },
    processes: [
      { pid: 72375, parentPid: 68061, identity: { kind: "valid", startedAtMs: 1793845745000, basename: "-zsh" }, label: "other-process-in-pane" },
      { pid: 72380, parentPid: 72375, identity: { kind: "valid", startedAtMs: 1793845746000, basename: "claude" }, label: "agent" },
      { pid: 72412, parentPid: 72380, identity: { kind: "unread", reason: "started-within-resolution-of-capture", basename: "caffeinate" }, label: "started-by-agent" },
    ],
  } };
  for (const child of [
    { pid: 72412, kind: "absent" as const },
    { pid: 72412, kind: "valid" as const, parentPid: 72380, startedAtMs: 1793845751000, basename: "caffeinate" },
    { pid: 72412, kind: "unread" as const, reason: "unreadable" },
  ]) {
    const reread: ReReadEvidence = { kind: "ok", sampledAt: "2026-11-05T02:29:12.786Z", rows: new Map<number, ReReadProcessRow>([
      [72375, { pid: 72375, kind: "absent" }], [72380, { pid: 72380, kind: "absent" }], [72412, child],
    ]) };
    const verdict = killReportVerdict(capture, reread);
    assert.equal(verdict.agentIdentified, true);
    assert.equal(verdict.agentProcess, "gone");
    assert.equal(verdict.verdict, child.kind === "absent" ? "none-running" : "not-fully-observed");
    assert.equal(isFullyRemoved(verdict, { departure: "pane-closed-seen" }), child.kind === "absent");
  }
  assert.equal(killReportVerdict(capture, { kind: "failed", reason: "timeout" }).verdict, "not-fully-observed");
});

void test("a confirmed snapshot absence fully removes an ended process tree", () => {
  const scenario: Scenario = {
    captureOk: true, members: [{ pid: 10, parentPid: 1, identity: { kind: "valid", startedAtMs: 1000, basename: "claude" }, label: "agent" }],
    agentPick: 10, rereadKind: "ok", rows: [{ pid: 10, kind: "absent" }],
  };
  const { capture, reread } = evidenceFor(scenario);
  const verdict = killReportVerdict(capture, reread);
  assert.equal(isFullyRemoved(verdict, { departure: "snapshot-absent" }), true);
  assert.equal(isFullyRemoved(verdict, { departure: "not-confirmed", departureReason: "feed-unavailable" }), false);
  assert.equal(isFullyRemoved(killReportVerdict(capture, { kind: "failed", reason: "timeout" }), { departure: "snapshot-absent" }), false);
});

void test("Windows identity rows distinguish surviving, reused and unobserved processes", () => {
  const capturedStart = 1_790_542_799_123.456;
  const rows: ReReadProcessRow[] = [
    { pid: 10, kind: "identity", startedAtMs: capturedStart },
    { pid: 11, kind: "identity", startedAtMs: 1_790_542_799_123.457 },
    { pid: 12, kind: "absent" },
    { pid: 13, kind: "unread", reason: "access-denied" },
    { pid: 14, kind: "unread", reason: "identity-unreadable" },
    { pid: 15, kind: "identity", startedAtMs: 1_790_542_799_123.455 },
  ];
  const { capture, reread } = evidenceFor({
    captureOk: true, agentPick: 11, rereadKind: "ok", rows,
    members: rows.map(({ pid }) => ({
      pid, parentPid: 1, label: pid === 11 ? "agent" : "other-process-in-pane",
      identity: { kind: "valid", startedAtMs: capturedStart, basename: "claude.exe" },
    })),
  });
  const verdict = killReportVerdict(capture, reread);
  assert.deepEqual([...verdict.classes], [[10, "running"], [11, "gone"], [12, "gone"], [13, "unobserved"], [14, "unobserved"], [15, "unobserved"]]);
  assert.deepEqual(verdict.survivors.map(({ pid }) => pid), [10]);
  assert.equal(verdict.agentProcess, "gone");
  assert.equal(verdict.coverage, "partial");
  assert.equal(isFullyRemoved(verdict, { departure: "pane-closed-seen" }), false);
});
