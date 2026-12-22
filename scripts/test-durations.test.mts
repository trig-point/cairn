import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildDurations, durationsCommand, parseCompletedFiles, type DurationInput } from "./test-durations.mts";
import type { ActionJob, ActionRun } from "./ci-timing.mts";

const fixture = JSON.parse(readFileSync(new URL("./__ci_timing_fixtures__/nightly-measurement.json", import.meta.url), "utf8")) as { mainRun: ActionRun; mainJobs: ActionJob[] };
const logs = JSON.parse(readFileSync(new URL("./__ci_timing_fixtures__/completed-file-logs.json", import.meta.url), "utf8")) as { endpoint: string; lines: string[] }[];
function input(name = "build-test-rest"): DurationInput {
  const jobs = fixture.mainJobs.map((job) => job.name === "build-test" ? { ...job, name } : job);
  return structuredClone({ captured_at: "2026-10-27T05:03:00.267Z", repository: "trig-point/cairn", runs: [{ run: fixture.mainRun,
    attempts: [{ attempt: 1, endpoint: "actions/runs/40429858482/attempts/1/jobs", jobs }],
    logs: jobs.filter((job) => job.conclusion !== "skipped").map((job) => ({ job_id: job.id, endpoint: `actions/jobs/${job.id}/logs`,
      text: job.name === name ? logs[0]!.lines.join("\n") : job.name === "web-tests" ? logs[1]!.lines.join("\n") : "No reporter output" })) }] });
}
void test("output without completed test files exits nonzero without publishing data", async () => {
  const source = input(); source.runs[0]!.logs.forEach((log) => { log.text = "TEST_FILE_STARTED test/pending.test.mts"; });
  let written = false;
  let message = "";
  assert.equal(await durationsCommand(() => Promise.resolve(source), () => { written = true; }, (error) => { message = error; }), 1);
  assert.equal(written, false);
  assert.match(message, /No completed test files/u);
  for (const name of ["build-test-cli", "build-test-sidecar", "build-test-rest"]) {
    const omitted = input(name);
    const job = omitted.runs[0]!.attempts[0]!.jobs.find((entry) => entry.name === name)!;
    job.steps = [];
    omitted.runs[0]!.logs.find((entry) => entry.job_id === job.id)!.text = "No reporter output";
    assert.equal(buildDurations(omitted).durations.provenance.coverage.find((entry) => entry.job === name)!.measurement, "unmeasured");
    assert.equal(await durationsCommand(() => Promise.resolve(omitted), () => {}, (error) => { message = error; }), 1);
    assert.ok(message.includes(name), message);
  }
});
void test("captured package and web markers preserve owning jobs and measured seconds", () => {
  for (const name of ["build-test-cli", "build-test-sidecar", "build-test-rest", "build-test"]) {
    const report = buildDurations(input(name));
    assert.equal(report.durations.files.length, 6);
    const packageFile = report.durations.files.find((entry) => entry.file === "packages/fleet-settings/test/record.test.mts")!;
    assert.equal(packageFile.job, name);
    assert.equal(packageFile.seconds, 0.331);
    assert.equal(packageFile.samples[0]!.outcome, "passed");
    const webFile = report.durations.files.find((entry) => entry.file === "apps/web/test/agent-slash-commands.test.mts")!;
    assert.equal(webFile.job, "web-tests");
    assert.equal(webFile.seconds, 0.251109093);
    assert.equal(webFile.samples[0]!.outcome, "unavailable");
    assert.deepEqual(report.durations.provenance.run_ids, [40429858482]);
    assert.equal(report.durations.provenance.coverage.find((entry) => entry.job === "checks")!.completed_files, 0);
    assert.equal(parseCompletedFiles(logs[0]!.lines[0]!.replace("passed", "failed"))[0]!.outcome, "failed");
    assert.deepEqual(parseCompletedFiles(`##[group]@cairn/fleet-settings test\n${logs[0]!.lines[0]!.replace("@cairn/fleet-settings:test: ", "")}`), parseCompletedFiles(logs[0]!.lines[0]!));
  }
});
function withoutMarkers(name: string): DurationInput {
  const source = input(name);
  const job = source.runs[0]!.attempts[0]!.jobs.find((entry) => entry.name === name)!;
  source.runs[0]!.logs.find((entry) => entry.job_id === job.id)!.text = "No reporter output";
  return source;
}
const measurementOf = (source: DurationInput, name: string) => buildDurations(source).durations.provenance.coverage.find((entry) => entry.job === name)!.measurement;
void test("the typecheck leg of build-test-rest needs no test file markers", async () => {
  const name = "build-test-rest (typecheck)";
  assert.equal(measurementOf(withoutMarkers(name), name), "not-a-test-job");
  let message = "";
  await durationsCommand(() => Promise.resolve(withoutMarkers(name)), () => {}, (error) => { message = error; });
  assert.ok(!message.includes(name), message);
});
void test("the test leg of build-test-rest without test file markers stays unmeasured", async () => {
  const name = "build-test-rest (test)";
  assert.equal(measurementOf(withoutMarkers(name), name), "unmeasured");
  let message = "";
  assert.equal(await durationsCommand(() => Promise.resolve(withoutMarkers(name)), () => {}, (error) => { message = error; }), 1);
  assert.ok(message.includes(name), message);
});
