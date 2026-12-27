import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import {
  HARNESS_DRIFT_STATES,
  HARNESS_UNKNOWN_REASONS,
  classifyAgentConfig,
  classifyHarness,
  HARNESS_DRIFT_FIELDS,
  type HarnessCliReading,
  type HarnessFieldDrift,
  type HarnessReading,
  type HarnessReport,
  type HarnessAgentConfig,
} from "../src/fleet/harness.ts";

const commitA = "a".repeat(40);
const commitB = "b".repeat(40);

function version(text: string): HarnessCliReading {
  return { status: "read", value: { version: text }, source: "pane" };
}

const notInstalled = { status: "unknown", reason: "not-installed" } as const;

function report(overrides: Partial<HarnessReport> = {}): HarnessReport {
  return {
    cairn: { status: "read", value: { version: "0.1.0", build: commitA, generation: 900 } },
    agentConfig: { status: "read", value: { result: "success", commit: commitA, time: "2026-12-26T21:00:00.000Z", reason: "" } },
    claudeCode: version("2.1.296"),
    codex: version("0.161.0"),
    routing: { claude: { status: "read", value: { kind: "not-set" } }, codex: { status: "read", value: { kind: "endpoint", host: "127.0.0.1", port: 2455 } } },
    ...overrides,
  };
}

// Each row is written out by hand: (reference field, reported field, expected judgement of that field).
const claudeCodeRows: ReadonlyArray<readonly [string, HarnessCliReading, HarnessCliReading, HarnessFieldDrift]> = [
  ["same version", version("2.1.296"), version("2.1.296"), { state: "current" }],
  ["patch behind", version("2.1.296"), version("2.1.295"), { state: "behind" }],
  ["minor ahead, numeric not text order", version("2.9.0"), version("2.10.0"), { state: "ahead" }],
  ["major behind", version("2.1.296"), version("1.99.999"), { state: "behind" }],
  ["prerelease suffix differs", version("2.1.296"), version("2.1.296-beta.1"), { state: "differs" }],
  ["unreadable version", version("2.1.296"), { status: "unknown", reason: "command-failed" }, { state: "unknown", reason: "command-failed" }],
  ["not installed", version("2.1.296"), notInstalled, { state: "unknown", reason: "not-installed" }],
];

void test("the Claude Code judgement matches the hand-written table", () => {
  for (const [name, referenceField, reportedField, expected] of claudeCodeRows) {
    const drift = classifyHarness(report({ claudeCode: referenceField }), report({ claudeCode: reportedField }));
    assert.deepEqual(drift.claudeCode, expected, name);
  }
});

void test("Cairn compares by release build and orders by generation", () => {
  const release = (build: string, generation: number | null) => ({ status: "read", value: { version: "0.1.0", build, generation } }) as const;
  const judge = (reference: HarnessReport["cairn"], reported: HarnessReport["cairn"]) =>
    classifyHarness(report({ cairn: reference }), report({ cairn: reported })).cairn;
  assert.deepEqual(judge(release(commitA, 900), release(commitA, 900)), { state: "current" });
  assert.deepEqual(judge(release(commitA, 900), release(commitB, 880)), { state: "behind" });
  assert.deepEqual(judge(release(commitA, 900), release(commitB, null)), { state: "differs" });
  assert.deepEqual(judge(release(commitA, 900), { status: "unknown", reason: "not-a-release" }), { state: "unknown", reason: "not-a-release" });
});

const SYNCED = Date.parse("2026-12-26T21:00:00.000Z");
const HOUR = 60 * 60_000;
function judgeRun(run: Partial<HarnessAgentConfig> | "missing" | "unparsed", input: Readonly<{ fresh?: boolean; head?: string | null; requestedAt?: number; now?: number }> = {}) {
  const agentConfig: HarnessReport["agentConfig"] = run === "missing" ? notInstalled
    : run === "unparsed" ? { status: "unknown", reason: "unparsed" }
      : { status: "read", value: { result: "success", commit: commitA, time: new Date(SYNCED).toISOString(), reason: "", ...run } };
  return classifyAgentConfig({ report: report({ agentConfig }), fresh: input.fresh ?? true, now: input.now ?? SYNCED + HOUR,
    head: input.head === null ? undefined : { commit: input.head ?? commitA, requestedAt: input.requestedAt ?? SYNCED + 1 } });
}

void test("the Agent config row takes the first state that matches", () => {
  const failed = { result: "failed" } as const;
  const rows: ReadonlyArray<readonly [string, HarnessFieldDrift, HarnessFieldDrift]> = [
    ["a report that is not fresh", judgeRun(failed, { fresh: false }), { state: "unknown", reason: "report-stale" }],
    ["no outcome file", judgeRun("missing"), { state: "unknown", reason: "not-installed" }],
    ["an unreadable outcome file", judgeRun("unparsed"), { state: "unknown", reason: "unparsed" }],
    ["a failed run of any age, before the head was read", judgeRun({ ...failed, commit: null }, { head: null, now: SYNCED + 100 * HOUR }), { state: "failed" }],
    ["no head", judgeRun({}, { head: null }), { state: "unknown", reason: "head-unknown" }],
    ["another commit, however old the run", judgeRun({ skipped: ["a"] }, { head: commitB, now: SYNCED + 100 * HOUR }), { state: "behind" }],
    ["the same commit, installed after the head was asked for", judgeRun({}, { requestedAt: SYNCED - 1 }), { state: "current" }],
    ["installed after the head was asked for", judgeRun({}, { head: commitB, requestedAt: SYNCED - 1 }), { state: "unknown", reason: "head-older" }],
    ["paths left as they were", judgeRun({ skipped: ["codex/AGENTS.md"] }, { now: SYNCED + 100 * HOUR }), { state: "differs", reason: "local-changes" }],
    ["a run older than two hours", judgeRun({}, { now: SYNCED + 2 * HOUR + 1 }), { state: "unknown", reason: "sync-old" }],
    ["a run two hours old with nothing skipped", judgeRun({ skipped: [] }, { now: SYNCED + 2 * HOUR }), { state: "current" }],
  ];
  for (const [name, actual, expected] of rows) assert.deepEqual(actual, expected, name);
  assert.deepEqual(classifyAgentConfig({ report: undefined, fresh: true, head: undefined, now: SYNCED }), { state: "unknown", reason: "not-reported" });
});

void test("Codex is judged by its CLI version alone", () => {
  assert.deepEqual(classifyHarness(report(), report({ agentConfig: notInstalled })).codex, { state: "current" });
  assert.deepEqual(classifyHarness(report(), report({ codex: version("0.160.0") })).codex, { state: "behind" });
});

const COMPARED_WITH_HOST = HARNESS_DRIFT_FIELDS.filter((field) => field !== "agentConfig");

void test("a machine with no report reads unknown on every field", () => {
  const drift = classifyHarness(report(), undefined);
  for (const field of COMPARED_WITH_HOST) assert.deepEqual(drift[field], { state: "unknown", reason: "not-reported" });
});

void test("a host with no report leaves every other machine unknown", () => {
  const drift = classifyHarness(undefined, report());
  for (const field of COMPARED_WITH_HOST) assert.deepEqual(drift[field], { state: "unknown", reason: "reference-unknown" });
});

const unknownReading = fc.constantFrom(...HARNESS_UNKNOWN_REASONS).map((reason) => ({ status: "unknown", reason }) as const);
const commit = fc.constantFrom(commitA, commitB, "c".repeat(40));
const versionReading: fc.Arbitrary<HarnessReading<{ version: string }>> = fc.oneof(
  unknownReading,
  fc.tuple(fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 }), fc.integer({ min: 0, max: 3 }), fc.constantFrom("", "-beta"))
    .map(([major, minor, patch, suffix]) => ({ status: "read", value: { version: `${String(major)}.${String(minor)}.${String(patch)}${suffix}` } }) as const),
);
const releaseReading: fc.Arbitrary<HarnessReport["cairn"]> = fc.oneof(
  unknownReading,
  fc.record({ build: commit, generation: fc.option(fc.integer({ min: 0, max: 5 }), { nil: null }) })
    .map(({ build, generation }) => ({ status: "read", value: { version: "0.1.0", build, generation } }) as const),
);
const harnessReport: fc.Arbitrary<HarnessReport> = fc.record({
  cairn: releaseReading,
  agentConfig: fc.constant(report().agentConfig),
  claudeCode: versionReading,
  codex: versionReading,
  routing: fc.constant(report().routing),
});
const maybeReport = fc.option(harnessReport, { nil: undefined });

function hasUnknown(side: HarnessReport | undefined, field: (typeof COMPARED_WITH_HOST)[number]): boolean {
  return side === undefined || side[field].status === "unknown";
}

void test("an unknown on either side never classifies as current", () => {
  fc.assert(fc.property(maybeReport, maybeReport, (reference, reported) => {
    const drift = classifyHarness(reference, reported);
    for (const field of COMPARED_WITH_HOST) {
      if (hasUnknown(reference, field) || hasUnknown(reported, field)) assert.notEqual(drift[field].state, "current", field);
      assert.ok(HARNESS_DRIFT_STATES.includes(drift[field].state));
    }
  }));
});
