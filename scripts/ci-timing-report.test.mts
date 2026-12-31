import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { MATRIX_SHARDS } from "./ci-runner.mts";
import {
  buildTimingReport,
  classifyMode,
  classifyRunner,
  ghApiText,
  isCiTestJob,
  type WorkflowAttempt,
} from "./ci-timing-report.mts";

const fixtureDirectory = fileURLToPath(new URL("./__ci_timing_fixtures__", import.meta.url));

function readFixture(fileName: string): WorkflowAttempt {
  return JSON.parse(readFileSync(`${fixtureDirectory}/${fileName}`, "utf8")) as WorkflowAttempt;
}

void test("classifies build and root script modes from captured step conclusions", () => {
  const ubicloudAttempt = readFixture("ubicloud.json");
  const buildTest = ubicloudAttempt.jobs.find((job) => job.name === "build-test");
  const rootScripts = ubicloudAttempt.jobs.find((job) => job.name === "root-scripts");
  assert.ok(buildTest);
  assert.ok(rootScripts);
  assert.equal(classifyMode(buildTest), "affected");
  assert.equal(classifyMode(rootScripts), "root-scripts");
  const ubicloudReport = buildTimingReport([ubicloudAttempt], "2026-09-15");
  assert.ok(ubicloudReport.runs.some((run) => run.pull_requests.includes(557) && run.runner === "ubicloud"));
  assert.ok(ubicloudReport.groups.some((group) => group.runner_name === "ubicloud-standard-2"));

  const skippedAttempt = readFixture("skipped.json");
  const skippedRootScripts = skippedAttempt.jobs.find((job) => job.name === "root-scripts");
  assert.ok(skippedRootScripts);
  assert.equal(classifyMode(skippedRootScripts), "root-scripts-skipped");
  const fullWorkspaceJob = {
    ...buildTest,
    steps: buildTest.steps.map((step) => step.name === "Test and typecheck full workspace"
      ? { ...step, conclusion: "success" }
      : { ...step, conclusion: "skipped" }),
  };
  assert.equal(classifyMode(fullWorkspaceJob), "full");
  for (const name of ["build-test-cli", "build-test-sidecar", "build-test-rest"]) {
    assert.equal(isCiTestJob(name), true);
    assert.equal(classifyMode({ ...buildTest, name, steps: [] }), "other");
    for (const mode of ["affected", "full"] as const) assert.equal(classifyMode({ ...buildTest, name, steps: [{ name: `Selection mode: ${mode}`, conclusion: "success" }] }), mode);
  }
});

void test("classifies GitHub-hosted ubuntu, windows, and macos labels", () => {
  for (const label of ["ubuntu-latest", "windows-latest", "macos-latest"]) {
    assert.deepEqual(classifyRunner({ labels: [label], runner_name: "GitHub Actions 1" }), {
      kind: "github-hosted", name: label, size: label,
    });
  }
  const attempt = readFixture("ubicloud.json");
  const hosted = { ...attempt.jobs[0]!, name: "checks", labels: ["ubuntu-latest"], runner_name: "GitHub Actions 1" };
  const report = buildTimingReport([{ ...attempt, jobs: [hosted] }], "2026-09-15");
  assert.deepEqual(report.groups.map(group => [group.runner, group.runner_name]), [["github-hosted", "ubuntu-latest"]]);
});

void test("classifies a Blacksmith Windows job by its runner label", () => {
  const label = "blacksmith-4vcpu-windows-2025";
  assert.deepEqual(classifyRunner({ labels: [label], runner_name: "ephemeral-runner" }), {
    kind: "blacksmith", name: label, size: "4vcpu-windows-2025",
  });
  const attempt = readFixture("ubicloud.json");
  const windows = { ...attempt.jobs[0]!, name: "windows", labels: [label], runner_name: "ephemeral-runner" };
  const report = buildTimingReport([{ ...attempt, jobs: [windows] }], "2026-09-15");
  assert.deepEqual(report.groups.map(group => [group.runner, group.runner_name]), [["blacksmith", label]]);
});

void test("counts the Linux package job matrix legs", () => {
  assert.equal(isCiTestJob("build-test-rest (test)"), true);
  for (const job of ["build-test-cli", "build-test-sidecar", "build-test-rest"]) {
    for (const leg of ["test, 1", "test, 2", "typecheck"]) {
      const name = `${job} (${leg})`;
      assert.equal(isCiTestJob(name), true, name);
    }
  }
  for (const name of ["build-test-rest (lint)", "build-test-cli (test)"]) assert.equal(isCiTestJob(name), false, name);
});

void test("counts each web-tests matrix leg as a web test job, and only legs within the matrix width", () => {
  const width = MATRIX_SHARDS["web-tests"];
  assert.ok(width !== undefined && width > 0);
  assert.equal(isCiTestJob("web-tests"), true);
  for (let shard = 1; shard <= width; shard += 1) {
    const name = `web-tests (${shard})`;
    assert.equal(isCiTestJob(name), true, name);
  }
  for (const name of [`web-tests (${width + 1})`, "web-tests (0)", "storybook (1)", "web-tests(1)"]) {
    assert.equal(isCiTestJob(name), false, name);
  }
});

void test("Actions requests retry HTTP 502 and 503 up to three attempts", async () => {
  const realFetch = globalThis.fetch;
  const previousToken = process.env.GITHUB_TOKEN;
  process.env.GITHUB_TOKEN = "test-token";
  try {
    const scenarios = [502, 503].flatMap(status => [[status, 200], [status, status, status]]);
    for (const statuses of scenarios) {
      let calls = 0;
      globalThis.fetch = () => Promise.resolve(new Response("ok", { status: statuses[calls++]! }));
      const terminalStatus = statuses.at(-1);
      if (terminalStatus === 200) assert.equal(await ghApiText("jobs"), "ok");
      else await assert.rejects(ghApiText("jobs"), { message: `Actions unavailable: jobs HTTP ${terminalStatus}` });
      assert.equal(calls, statuses.length);
    }
  } finally {
    globalThis.fetch = realFetch;
    if (previousToken === undefined) delete process.env.GITHUB_TOKEN;
    else process.env.GITHUB_TOKEN = previousToken;
  }
});
