import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { parse } from "yaml";
import { readPackages, selectPackages, selectionOutputs } from "./ci-package-selection.mts";
import { test } from "node:test";
import { decideRoutes, parseSelfHostedConfig, MATRIX_SHARDS, type ActiveJob, type CiRunnerJob, type SelfHostedConfig, type JobSnapshot } from "./ci-runner.mts";

const SELF_HOSTED_RUNS_ON = ["self-hosted", "cairn", "Linux"];
const CI_JOBS: readonly CiRunnerJob[] = ["build-test-cli", "build-test-sidecar", "build-test-rest"];
const CONFIG: SelfHostedConfig = { slots: 3, windowsSlots: 1, windowsOverflow: "off", runnerPrefix: "self-hosted-cairn", staleSeconds: 180 };
const NOW = new Date("2026-10-05T19:00:00Z");

function secondsAgo(seconds: number): string { return new Date(NOW.getTime() - seconds * 1000).toISOString(); }

function running(runnerName: string, labels: readonly string[] = ["self-hosted", "cairn", "Linux"]): ActiveJob {
  return { runId: 1, name: "build-test-cli", status: "in_progress", labels, runnerName, createdAt: secondsAgo(600) };
}

function queued(waitedSeconds: number, labels: readonly string[] = ["self-hosted", "cairn", "Linux"]): ActiveJob {
  return { runId: 2, name: "build-test-rest", status: "queued", labels, runnerName: null, createdAt: secondsAgo(waitedSeconds) };
}

function snapshot(...jobs: ActiveJob[]): JobSnapshot { return { ok: true, jobs }; }

const windowsLabels = ["self-hosted", "cairn", "Windows"];
const blacksmithWindows = "blacksmith-4vcpu-windows-2025";
const busyWindows = running("windows-runner", windowsLabels);
const unreadable: JobSnapshot = { ok: false, reason: "API unavailable" };
const blacksmithConfig = parseSelfHostedConfig({ SELF_HOSTED_RUNNER_PREFIX: CONFIG.runnerPrefix, CI_WINDOWS_OVERFLOW: "blacksmith" });

for (const [scenario, environment, jobs] of [
  ["unset and full", {}, snapshot(busyWindows)],
  ["empty and full", { CI_WINDOWS_OVERFLOW: "" }, snapshot(busyWindows)],
  ["off and stalled", { CI_WINDOWS_OVERFLOW: "off" }, snapshot(queued(181, windowsLabels))],
  ["off and unreadable", { CI_WINDOWS_OVERFLOW: "off" }, unreadable],
] as const) {
  void test(`Windows auto stays self-hosted with overflow ${scenario}`, () => {
    const config = parseSelfHostedConfig({ SELF_HOSTED_RUNNER_PREFIX: CONFIG.runnerPrefix, ...environment });
    const route = decideRoutes("auto", ["windows"], jobs, config, NOW).windows;
    assert.deepEqual([route?.fleet, route?.runsOn], ["self-hosted", windowsLabels]);
  });
}

void test("Windows auto uses a free slot even when Linux is stalled and Blacksmith is busy", () => {
  const jobs = snapshot(
    queued(181),
    running("blacksmith-runner", [blacksmithWindows]),
    queued(181, ["self-hosted", "Windows", "cairn-windows-install-guest"]),
    queued(181, ["self-hosted", "Windows", "replica"]),
  );
  const routes = decideRoutes("auto", ["windows", "checks"], jobs, blacksmithConfig, NOW);
  assert.deepEqual(routes.windows, { fleet: "self-hosted", runsOn: windowsLabels, reason: "self-hosted: 1 of 1 Windows slots free" });
  assert.equal(routes.checks?.fleet, "ubicloud");
});

void test("Windows auto overflows a full slot without consuming a Linux slot", () => {
  const mixedCaseLabels = ["SELF-HOSTED", "Cairn", "windows", "X64"];
  for (const [scenario, jobs, config, slots] of [
    ["running", snapshot(busyWindows), blacksmithConfig, 1],
    ["mixed case and X64", snapshot(running("windows-runner", mixedCaseLabels)), blacksmithConfig, 1],
    ["queued at the stale threshold", snapshot(queued(180, windowsLabels)), blacksmithConfig, 1],
    ["zero slots", snapshot(), parseSelfHostedConfig({ SELF_HOSTED_RUNNER_PREFIX: CONFIG.runnerPrefix, SELF_HOSTED_WINDOWS_SLOTS: "0", CI_WINDOWS_OVERFLOW: "blacksmith" }), 0],
  ] as const) {
    const routes = decideRoutes("auto", ["windows", "checks"], jobs, config, NOW);
    assert.deepEqual(routes.windows, { fleet: "blacksmith", runsOn: blacksmithWindows, reason: `blacksmith: self-hosted Windows full, 0 of ${slots} slots free` }, scenario);
    assert.equal(routes.checks?.reason, "self-hosted: 3 of 3 slots free", scenario);
  }
});

void test("Windows auto overflows when Windows is stalled despite a spare slot", () => {
  const config = parseSelfHostedConfig({ SELF_HOSTED_RUNNER_PREFIX: CONFIG.runnerPrefix, SELF_HOSTED_WINDOWS_SLOTS: "2", SELF_HOSTED_QUEUE_STALE_SECONDS: "30", CI_WINDOWS_OVERFLOW: "blacksmith" });
  const routes = decideRoutes("auto", ["windows", "checks"], snapshot(queued(31, windowsLabels)), config, NOW);
  assert.deepEqual(routes.windows, { fleet: "blacksmith", runsOn: blacksmithWindows, reason: "blacksmith: self-hosted Windows queue stalled for 31s" });
  assert.equal(routes.checks?.fleet, "self-hosted");
});

void test("Windows auto overflows an unreadable or absent snapshot", () => {
  for (const jobs of [unreadable, undefined]) {
    const route = decideRoutes("auto", ["windows"], jobs, blacksmithConfig, NOW).windows;
    assert.deepEqual([route?.fleet, route?.runsOn], ["blacksmith", blacksmithWindows]);
    assert.match(route?.reason ?? "", /runner query failed/u);
  }
});

void test("Windows accepts a second job when two slots are configured", () => {
  const linuxOnlyConfig = parseSelfHostedConfig({
    SELF_HOSTED_RUNNER_PREFIX: CONFIG.runnerPrefix,
    SELF_HOSTED_WINDOWS_SLOTS: "bad",
    CI_WINDOWS_OVERFLOW: "bad",
  }, false);
  assert.equal(linuxOnlyConfig.windowsSlots, 1);
  assert.equal(linuxOnlyConfig.windowsOverflow, "off");
  const config = parseSelfHostedConfig({ SELF_HOSTED_RUNNER_PREFIX: CONFIG.runnerPrefix, SELF_HOSTED_WINDOWS_SLOTS: "2", CI_WINDOWS_OVERFLOW: "blacksmith" });
  const route = decideRoutes("auto", ["windows"], snapshot(busyWindows), config, NOW).windows;
  assert.deepEqual(route, { fleet: "self-hosted", runsOn: windowsLabels, reason: "self-hosted: 1 of 2 Windows slots free" });
});

void test("Windows self-hosted pin ignores full, stalled, and unreadable snapshots", () => {
  for (const jobs of [snapshot(busyWindows), snapshot(queued(181, windowsLabels)), unreadable]) {
    const route = decideRoutes("self-hosted", ["windows"], jobs, blacksmithConfig, NOW).windows;
    assert.deepEqual(route, { fleet: "self-hosted", runsOn: windowsLabels, reason: "self-hosted: pinned by CI_RUNNER" });
  }
});

void test("Windows Ubicloud pin skips even with a free self-hosted slot", () => {
  const route = decideRoutes("ubicloud", ["windows"], snapshot(), blacksmithConfig, NOW).windows;
  assert.deepEqual(route, { fleet: "skipped", runsOn: windowsLabels, reason: "Windows job skipped: no Ubicloud Windows runner" });
});

type Expected = Readonly<{ fleet: "self-hosted" | "ubicloud"; reason: string }>;
type Row = Readonly<{ name: string; snapshot: JobSnapshot; expected: Readonly<Record<string, Expected>> }>;

const full: Expected = { fleet: "ubicloud", reason: "ubicloud: self-hosted full, 0 of 3 slots free" };

const available: Readonly<Record<string, Expected>> = { "build-test-cli": { fleet: "self-hosted", reason: "self-hosted: 3 of 3 slots free" }, "build-test-sidecar": { fleet: "self-hosted", reason: "self-hosted: 2 of 3 slots free" }, "build-test-rest": { fleet: "self-hosted", reason: "self-hosted: 1 of 3 slots free" } };

const decisionTable: readonly Row[] = [
  {
    name: "three free slots take all three jobs",
    snapshot: snapshot(),
    expected: available,
  },
  {
    name: "one free slot takes the first job and the rest overflow",
    snapshot: snapshot(running("self-hosted-cairn"), running("self-hosted-cairn-3")),
    expected: { "build-test-cli": { fleet: "self-hosted", reason: "self-hosted: 1 of 3 slots free" }, "build-test-sidecar": full, "build-test-rest": full },
  },
  {
    name: "three busy runners send everything to Ubicloud",
    snapshot: snapshot(running("self-hosted-cairn"), running("self-hosted-cairn-2"), running("self-hosted-cairn-3")),
    expected: { "build-test-cli": full, "build-test-sidecar": full, "build-test-rest": full },
  },
  {
    name: "a queued self-hosted job counts against a free slot",
    snapshot: snapshot(running("self-hosted-cairn"), queued(10)),
    expected: { "build-test-cli": { fleet: "self-hosted", reason: "self-hosted: 1 of 3 slots free" }, "build-test-sidecar": full, "build-test-rest": full },
  },
  {
    name: "busy plus queued beyond the slot count leaves no slot",
    snapshot: snapshot(running("self-hosted-cairn"), running("self-hosted-cairn-2"), queued(5), queued(5)),
    expected: { "build-test-cli": full, "build-test-sidecar": full, "build-test-rest": full },
  },
  {
    name: "jobs on other runners or for other labels do not count",
    snapshot: snapshot(
      running("gr1gcvkpp5y62kmfxfmfr81v9w", ["ubicloud-standard-4"]),
      running("mac-cairn", ["self-hosted", "cairn", "macOS"]),
      running("self-hosted-cairn-win", ["self-hosted", "cairn", "Windows"]),
      running("other-linux-box"),
      queued(10, ["ubicloud-standard-4"]),
      queued(10, ["self-hosted", "cairn", "Windows"]),
      queued(10, []),
    ),
    expected: available,
  },
  {
    name: "a running job with no runner name yet does not count as busy",
    snapshot: snapshot({ ...running("self-hosted-cairn"), runnerName: null }),
    expected: available,
  },
  {
    name: "a self-hosted job queued past the threshold marks self-hosted unavailable",
    snapshot: snapshot(queued(181)),
    expected: {
      "build-test-cli": { fleet: "ubicloud", reason: "ubicloud: self-hosted queue stalled for 181s" },
      "build-test-sidecar": { fleet: "ubicloud", reason: "ubicloud: self-hosted queue stalled for 181s" },
      "build-test-rest": { fleet: "ubicloud", reason: "ubicloud: self-hosted queue stalled for 181s" },
    },
  },
  {
    name: "a job queued exactly at the threshold is not stale",
    snapshot: snapshot(queued(180)),
    expected: {
      "build-test-cli": { fleet: "self-hosted", reason: "self-hosted: 2 of 3 slots free" },
      "build-test-sidecar": { fleet: "self-hosted", reason: "self-hosted: 1 of 3 slots free" },
      "build-test-rest": full,
    },
  },
  {
    name: "a long wait for another label set is not a self-hosted stall",
    snapshot: snapshot(queued(900, ["ubicloud-standard-4"])),
    expected: available,
  },
  {
    name: "a failed query sends everything to Ubicloud with the reason",
    snapshot: { ok: false, reason: "timed out after 60s" },
    expected: {
      "build-test-cli": { fleet: "ubicloud", reason: "ubicloud: runner query failed (timed out after 60s)" },
      "build-test-sidecar": { fleet: "ubicloud", reason: "ubicloud: runner query failed (timed out after 60s)" },
      "build-test-rest": { fleet: "ubicloud", reason: "ubicloud: runner query failed (timed out after 60s)" },
    },
  },
];

for (const row of decisionTable) {
  void test(`auto: ${row.name}`, () => {
    const routes = decideRoutes("auto", CI_JOBS, row.snapshot, CONFIG, NOW);
    assert.deepEqual(Object.keys(routes).sort(), [...CI_JOBS].sort());
    for (const job of CI_JOBS) {
      const expected = row.expected[job];
      assert.ok(expected, `row is missing ${job}`);
      assert.deepEqual(routes[job], {
        fleet: expected.fleet,
        runsOn: expected.fleet === "self-hosted" ? SELF_HOSTED_RUNS_ON : "ubicloud-standard-4",
        reason: expected.reason,
      });
    }
  });
}


void test("the ubicloud pin overrides the free-slot check", () => {
  for (const row of decisionTable) {
    const routes = decideRoutes("ubicloud", [...CI_JOBS, "openspec-validate"], row.snapshot, CONFIG, NOW);
    for (const job of CI_JOBS) {
      assert.deepEqual(routes[job], { fleet: "ubicloud", runsOn: "ubicloud-standard-4", reason: "ubicloud: pinned by CI_RUNNER" });
    }
    assert.deepEqual(routes["openspec-validate"], { fleet: "ubicloud", runsOn: "ubicloud-standard-2", reason: "ubicloud: pinned by CI_RUNNER" });
  }
});

void test("ci.yml runs selection and all Linux jobs directly on ubuntu-latest", () => {
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as {
    jobs: Record<string, { "runs-on": string; steps: { id?: string; run?: string }[] }>;
  };
  for (const name of ["route", "build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "storybook", "checks", "coverage", "ci-result", "platform-result"]) {
    assert.equal(workflow.jobs[name]!["runs-on"], "ubuntu-latest", name);
  }
  assert.equal(workflow.jobs.windows!["runs-on"], "windows-latest");
  assert.equal(workflow.jobs.macos!["runs-on"], "macos-latest");
  const steps = workflow.jobs.route!.steps;
  assert.ok(steps.some((step) => step.id === "selection"));
  assert.ok(!steps.some((step) => step.id === "route"));
  const docs = selectionOutputs(["docs/setup.md"], selectPackages(["docs/setup.md"], readPackages(process.cwd())));
  assert.equal(docs.docs_only, "true");
  const paths = ["packages/notify/src/index.ts", "apps/web/src/main.ts"];
  const selected = selectionOutputs(paths, selectPackages(paths, readPackages(process.cwd())));
  assert.deepEqual([selected.web_tests, selected.build_test], ["true", "true"]);
});

void test("auto: one free slot sends web-tests shard 1 to self-hosted and the others to Ubicloud", () => {
  const routes = decideRoutes("auto", ["web-tests", "build-test-rest"], snapshot(running("self-hosted-cairn"), running("self-hosted-cairn-2")), CONFIG, NOW);
  assert.deepEqual(routes["web-tests"]?.shards, {
    "1": { fleet: "self-hosted", runsOn: SELF_HOSTED_RUNS_ON, reason: "self-hosted: 1 of 3 slots free" },
    "2": { fleet: "ubicloud", runsOn: "ubicloud-standard-4", reason: "ubicloud: self-hosted full, 0 of 3 slots free" },
    "3": { fleet: "ubicloud", runsOn: "ubicloud-standard-4", reason: "ubicloud: self-hosted full, 0 of 3 slots free" },
    "4": { fleet: "ubicloud", runsOn: "ubicloud-standard-4", reason: "ubicloud: self-hosted full, 0 of 3 slots free" },
  });
  assert.equal(routes["build-test-rest"]?.reason, "ubicloud: self-hosted full, 0 of 3 slots free", "shard 1 took the only free slot");
});

void test("ci.yml's web-tests matrix matches MATRIX_SHARDS width and runs on ubuntu-latest", () => {
  type MatrixJob = { "runs-on": string; strategy: { matrix: { shard: number[] } }; steps: { name?: string; env?: Record<string, string> }[] };
  const job = (parse(readFileSync(".github/workflows/ci.yml", "utf8")) as { jobs: Record<string, MatrixJob> }).jobs["web-tests"]!;
  const width = MATRIX_SHARDS["web-tests"]!;
  assert.equal(width, 4);
  assert.deepEqual(job.strategy.matrix.shard, Array.from({ length: width }, (_, index) => index + 1));
  assert.equal(job.steps.find((step) => step.name === "Web package tests")?.env?.CAIRN_WEB_TEST_SHARD, "${{ matrix.shard }}/${{ strategy.job-total }}");
  assert.equal(job["runs-on"], "ubuntu-latest");
});
