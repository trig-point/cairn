import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { addedTime, checkPackageCoverage, COVERAGE_STEP, main, notMeasuredReasons, rewriteLcov, type Job } from "./coverage-reports.mts";
import { SHARDED_MARKER } from "./ci-test-shard.mts";

const record = (path: string) => `TN:\nSF:${path}\nDA:1,1\nend_of_record\n`;

void test("lcov paths become repository paths, and a record outside the package fails", () => {
  assert.deepEqual(rewriteLcov(record("src/index.ts"), "packages/fleet-settings"), { text: record("packages/fleet-settings/src/index.ts"), records: 1, lines: 1 });
  for (const path of ["../core/src/index.ts", "src/missing.ts"]) assert.throws(() => rewriteLcov(record(path), "packages/fleet-settings"), /is not a file in the package/u);
  assert.throws(() => rewriteLcov(record("test/merge.test.mts"), "packages/fleet-settings"), /is a test file/u);
});

void test("a package run that wrote no lcov file or an empty one fails with its own message", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "coverage-reports-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.throws(() => checkPackageCoverage(directory, "packages/fleet-settings"), /packages\/fleet-settings: its test run wrote no lcov file/u);
  mkdirSync(join(directory, "packages/fleet-settings"), { recursive: true });
  for (const empty of ["", "TN:\nSF:src/version.ts\nend_of_record\n", "DA:1,1\n"]) {
    writeFileSync(join(directory, "packages/fleet-settings/node-test.lcov"), empty);
    assert.throws(() => checkPackageCoverage(directory, "packages/fleet-settings"), /node-test.lcov: the lcov file has no line coverage/u);
  }
  writeFileSync(join(directory, "packages/fleet-settings/node-test.lcov"), record("src/version.ts"));
  assert.equal(checkPackageCoverage(directory, "packages/fleet-settings"), 1);
  assert.equal(readFileSync(join(directory, "packages/fleet-settings/node-test.lcov"), "utf8"), record("packages/fleet-settings/src/version.ts"));
  mkdirSync(join(directory, "packages/core"), { recursive: true });
  writeFileSync(join(directory, "packages/core/node-test.lcov"), record("src/bm25.ts"));
  assert.throws(() => checkPackageCoverage(directory, "packages/core"), /packages\/core: 1 Vitest suites wrote 0 lcov files/u);
});

void test("a shard that held none of a package's files owes it no lcov file, except a package with a Vitest suite", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "coverage-reports-shard-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  assert.equal(checkPackageCoverage(directory, "packages/fleet-settings", true), 0);
  assert.throws(() => checkPackageCoverage(directory, "packages/core", true), /packages\/core: its test run wrote no lcov file/u);
});

void test("one shard's report with no line passes, while a whole run's and a shard's malformed report still fail", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "coverage-reports-empty-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "packages/fleet-settings"), { recursive: true });
  const report = join(directory, "packages/fleet-settings/node-test.lcov");
  writeFileSync(report, "TN:\n");
  assert.throws(() => checkPackageCoverage(directory, "packages/fleet-settings"), /the lcov file has no line coverage/u);
  writeFileSync(join(directory, SHARDED_MARKER), "1/2\n");
  assert.equal(checkPackageCoverage(directory, "packages/fleet-settings"), 0);
  writeFileSync(report, "DA:1,1\n");
  assert.throws(() => checkPackageCoverage(directory, "packages/fleet-settings"), /the lcov file has no line coverage/u);
});

void test("added time compares only with coverage-off main runs of the same job and runner kind", () => {
  const job = (name: string, seconds: number, labels = ["ubuntu-latest"], coverage = false): Job => ({ name, runner_name: "runner", labels, steps: [
    { name: "Test and typecheck selected packages", conclusion: "success", started_at: "2026-11-22T00:00:00Z", completed_at: new Date(Date.parse("2026-11-22T00:00:00Z") + seconds * 1000).toISOString() },
    ...(coverage ? [{ name: COVERAGE_STEP, conclusion: "success", started_at: null, completed_at: null }] : []),
  ] });
  const runs = [
    { id: 1, created_at: "2026-11-22T00:00:00Z", jobs: [job("build-test-cli", 400, undefined, true), job("build-test-rest", 50)] },
    { id: 2, created_at: "2026-11-21T00:00:00Z", jobs: [job("build-test-cli", 200), job("build-test-cli", 20, ["self-hosted"])] },
  ];
  assert.match(addedTime(job("build-test-cli", 0), 300, runs), /^Coverage added 100 s: test step 300 s against a 200 s median on main runs without coverage \(2\)$/u);
  assert.match(addedTime(job("build-test-cli", 0), 300, runs.slice(0, 1)), /^Coverage added time unknown: no github-hosted main run without coverage/u);
});

void test("a not-measured marker stands in for a package's node lcov file, never for a Vitest suite's", (context) => {
  const directory = mkdtempSync(join(tmpdir(), "coverage-reports-marker-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  for (const name of ["fleet-settings", "core"]) {
    mkdirSync(join(directory, "packages", name), { recursive: true });
    writeFileSync(join(directory, "packages", name, "node-test.not-measured"), "cut off\n");
  }
  assert.equal(checkPackageCoverage(directory, "packages/fleet-settings"), 0);
  assert.deepEqual(notMeasuredReasons(directory, "packages/fleet-settings"), ["cut off"]);
  assert.throws(() => checkPackageCoverage(directory, "packages/core"), /packages\/core: its test run wrote no lcov file/u);
});

void test("the job summary names the package that was not measured", async (context) => {
  const directory = mkdtempSync(join(tmpdir(), "coverage-reports-summary-"));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  mkdirSync(join(directory, "packages/fleet-settings"), { recursive: true });
  writeFileSync(join(directory, "packages/fleet-settings/node-test.not-measured"), "cut off\n");
  const summary = join(directory, "summary.md");
  context.mock.method(process.stdout, "write", () => true);
  await main({ CI_SELECTION: JSON.stringify({ mode: "touched", packages: ["@cairn/fleet-settings"] }), CAIRN_COVERAGE_DIR: directory, GITHUB_STEP_SUMMARY: summary });
  assert.match(readFileSync(summary, "utf8"), /^Coverage not measured for @cairn\/fleet-settings: cut off$/mu);
});
