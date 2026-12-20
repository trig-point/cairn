import assert from "node:assert/strict";
import { test } from "node:test";
import fc from "fast-check";
import {
  HARNESS_DRIFT_FIELDS,
  HARNESS_DRIFT_STATES,
  HARNESS_UNKNOWN_REASONS,
  classifyHarness,
  type HarnessCliReading,
  type HarnessFieldDrift,
  type HarnessReading,
  type HarnessReport,
  type HarnessRevision,
} from "../src/fleet/harness.ts";

const commitA = "a".repeat(40);
const commitB = "b".repeat(40);

function revision(commit: string, generation: number | null, dirty = false): HarnessReading<HarnessRevision> {
  return { status: "read", value: { commit, generation, dirty } };
}

function version(text: string): HarnessCliReading {
  return { status: "read", value: { version: text }, source: "pane" };
}

const notInstalled = { status: "unknown", reason: "not-installed" } as const;

function report(overrides: Partial<HarnessReport> = {}): HarnessReport {
  return {
    cairn: { status: "read", value: { version: "0.1.0", build: commitA, generation: 900 } },
    claudeConfig: revision(commitA, 712),
    claudeCode: version("2.1.296"),
    codex: version("0.161.0"),
    codexConfig: revision(commitB, 40),
    routing: { claude: { status: "read", value: { kind: "not-set" } }, codex: { status: "read", value: { kind: "endpoint", host: "127.0.0.1", port: 2455 } } },
    ...overrides,
  };
}

// Each row is written out by hand: (reference field, reported field, expected judgement of that field).
const claudeConfigRows: ReadonlyArray<readonly [string, HarnessReading<HarnessRevision>, HarnessReading<HarnessRevision>, HarnessFieldDrift]> = [
  ["same clean commit", revision(commitA, 712), revision(commitA, 712), { state: "current" }],
  ["one commit behind", revision(commitA, 712), revision(commitB, 711), { state: "behind" }],
  ["one commit ahead", revision(commitA, 712), revision(commitB, 713), { state: "ahead" }],
  ["same commit, reported dirty", revision(commitA, 712), revision(commitA, 712, true), { state: "differs", reason: "local-changes" }],
  ["same commit, only the reference dirty", revision(commitA, 712, true), revision(commitA, 712), { state: "current" }],
  ["diverged at one generation", revision(commitA, 712), revision(commitB, 712), { state: "differs" }],
  ["generation not counted", revision(commitA, null), revision(commitB, 712), { state: "differs" }],
  ["reported not a checkout", revision(commitA, 712), { status: "unknown", reason: "not-a-checkout" }, { state: "unknown", reason: "not-a-checkout" }],
  ["reference unreadable", { status: "unknown", reason: "git-missing" }, revision(commitA, 712), { state: "unknown", reason: "reference-unknown" }],
  ["both unreadable", { status: "unknown", reason: "git-missing" }, { status: "unknown", reason: "timed-out" }, { state: "unknown", reason: "timed-out" }],
];

const claudeCodeRows: ReadonlyArray<readonly [string, HarnessCliReading, HarnessCliReading, HarnessFieldDrift]> = [
  ["same version", version("2.1.296"), version("2.1.296"), { state: "current" }],
  ["patch behind", version("2.1.296"), version("2.1.295"), { state: "behind" }],
  ["minor ahead, numeric not text order", version("2.9.0"), version("2.10.0"), { state: "ahead" }],
  ["major behind", version("2.1.296"), version("1.99.999"), { state: "behind" }],
  ["prerelease suffix differs", version("2.1.296"), version("2.1.296-beta.1"), { state: "differs" }],
  ["unreadable version", version("2.1.296"), { status: "unknown", reason: "command-failed" }, { state: "unknown", reason: "command-failed" }],
  ["not installed", version("2.1.296"), notInstalled, { state: "unknown", reason: "not-installed" }],
];

void test("the Claude config judgement matches the hand-written table", () => {
  for (const [name, referenceField, reportedField, expected] of claudeConfigRows) {
    const drift = classifyHarness(report({ claudeConfig: referenceField }), report({ claudeConfig: reportedField, routing: { claude: { status: "unknown", reason: "unparsed" }, codex: { status: "read", value: { kind: "not-set" } } } }));
    assert.deepEqual(drift, { cairn: { state: "current" }, claudeConfig: expected, claudeCode: { state: "current" }, codex: { state: "current" } }, name);
  }
});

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

void test("Codex takes the worse of its CLI version and its config revision", () => {
  const judge = (overrides: Partial<HarnessReport>) => classifyHarness(report(), report(overrides)).codex;
  assert.deepEqual(judge({}), { state: "current" });
  assert.deepEqual(judge({ codex: version("0.160.0") }), { state: "behind" });
  assert.deepEqual(judge({ codexConfig: revision(commitA, 41) }), { state: "ahead" });
  assert.deepEqual(judge({ codex: version("0.162.0"), codexConfig: revision(commitA, 39) }), { state: "behind" });
  assert.deepEqual(judge({ codex: version("0.160.0"), codexConfig: notInstalled }), { state: "behind" });
  assert.deepEqual(judge({ codexConfig: revision(commitB, 40, true) }), { state: "differs", reason: "local-changes" });
});

void test("a machine with no report reads unknown on every field", () => {
  const drift = classifyHarness(report(), undefined);
  for (const field of HARNESS_DRIFT_FIELDS) assert.deepEqual(drift[field], { state: "unknown", reason: "not-reported" });
});

void test("a host with no report leaves every other machine unknown", () => {
  const drift = classifyHarness(undefined, report());
  for (const field of HARNESS_DRIFT_FIELDS) assert.deepEqual(drift[field], { state: "unknown", reason: "reference-unknown" });
});

const unknownReading = fc.constantFrom(...HARNESS_UNKNOWN_REASONS).map((reason) => ({ status: "unknown", reason }) as const);
const commit = fc.constantFrom(commitA, commitB, "c".repeat(40));
const revisionReading: fc.Arbitrary<HarnessReading<HarnessRevision>> = fc.oneof(
  unknownReading,
  fc.record({ commit, generation: fc.option(fc.integer({ min: 0, max: 5 }), { nil: null }), dirty: fc.boolean() })
    .map((value) => ({ status: "read", value }) as const),
);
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
  claudeConfig: revisionReading,
  claudeCode: versionReading,
  codex: versionReading,
  codexConfig: revisionReading,
  routing: fc.constant(report().routing),
});
const maybeReport = fc.option(harnessReport, { nil: undefined });

function hasUnknown(side: HarnessReport | undefined, field: (typeof HARNESS_DRIFT_FIELDS)[number]): boolean {
  if (side === undefined) return true;
  return field === "codex"
    ? side.codex.status === "unknown" || side.codexConfig.status === "unknown"
    : side[field].status === "unknown";
}

void test("an unknown on either side never classifies as current", () => {
  fc.assert(fc.property(maybeReport, maybeReport, (reference, reported) => {
    const drift = classifyHarness(reference, reported);
    for (const field of HARNESS_DRIFT_FIELDS) {
      if (hasUnknown(reference, field) || hasUnknown(reported, field)) assert.notEqual(drift[field].state, "current", field);
      assert.ok(HARNESS_DRIFT_STATES.includes(drift[field].state));
    }
  }));
});
