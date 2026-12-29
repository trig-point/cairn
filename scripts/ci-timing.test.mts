import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildCiTiming, platformStreak, timingCommand, timingMarkdown, type ActionRun, type ActionJob, type RunEvidence, type TimingInput } from "./ci-timing.mts";

const fixture = JSON.parse(readFileSync(new URL("./__ci_timing_fixtures__/nightly-measurement.json", import.meta.url), "utf8")) as {
  mainRun: ActionRun; prRun: ActionRun; mainJobs: ActionJob[]; firstJobs: ActionJob[]; latestJobs: ActionJob[] };
function evidence(run: ActionRun, jobs: ActionJob[]): RunEvidence {
  return structuredClone({ run, attempts: [{ attempt: run.run_attempt, endpoint: `actions/runs/${run.id}/attempts/${run.run_attempt}/jobs`, jobs }] });
}
function input(): TimingInput {
  const pr = evidence(fixture.prRun, fixture.latestJobs);
  pr.attempts.unshift({ attempt: 1, endpoint: `actions/runs/${pr.run.id}/attempts/1/jobs`, jobs: structuredClone(fixture.firstJobs) });
  return { captured_at: "2026-10-27T05:03:00.267Z", repository: "trig-point/cairn", pr: [pr], main: [evidence(fixture.mainRun, fixture.mainJobs)], nightly: [] };
}
void test("empty Actions windows exit nonzero without writing a timing report", async () => {
  let written = false;
  let message = "";
  assert.equal(await timingCommand(() => Promise.resolve({ ...input(), pr: [] }), () => { written = true; }, (error) => { message = error; }), 1);
  assert.equal(written, false);
  assert.match(message, /Empty Actions run window/u);
});
void test("failed runs cannot enter the successful p90", () => {
  const source = input();
  const failed = evidence(fixture.prRun, fixture.latestJobs);
  failed.run.id += 1;
  failed.attempts.forEach((attempt) => attempt.jobs.forEach((job) => { job.run_id = failed.run.id; }));
  failed.run.conclusion = "failure";
  failed.run.created_at = "2026-10-26T00:00:00Z";
  failed.attempts[0]!.jobs.find((job) => job.name === "ci-result")!.conclusion = "failure";
  source.pr.push(failed);
  const report = buildCiTiming(source);
  assert.equal(report.pr.summary.success!.p90_seconds, 2878);
  assert.equal(report.pr.summary.failure!.count, 1);
  assert.equal(report.pr.summary.failure!.p50_seconds, 72480);
});
void test("captured reruns measure from the original trigger to the latest merge gate", () => {
  const report = buildCiTiming(input());
  assert.equal(report.pr.samples[0]!.seconds, 2878);
  assert.equal(report.main.samples[0]!.seconds, 1588);
  assert.equal(report.pr.samples[0]!.attempts[0]!.jobs.find((job) => job.name === "ci-result")!.conclusion, "failure");
  assert.equal(report.pr.samples[0]!.checks[0]!.run_attempt, 2);
  assert.equal(report.required_check.enforcement, "absent");
  assert.match(timingMarkdown(report), /enforcement on main is absent/u);
  assert.match(timingMarkdown(report), /ET/u);
});
void test("no-op nightly skips are neutral while failures and cancellations break streaks", () => {
  function nightly(day: number, outcome: string, noOp = false): RunEvidence {
    const source = evidence(fixture.mainRun, fixture.mainJobs);
    source.run.created_at = `2026-10-${String(day)}T07:00:00Z`;
    source.run.display_title = "Nightly";
    source.run.conclusion = outcome;
    source.attempts[0]!.jobs = ["select", "windows", "macos", "checks", "journeys"].map((name) => ({ ...fixture.mainJobs[0]!, name,
      conclusion: name === "select" ? "success" : noOp ? "skipped" : outcome }));
    return source;
  }
  const history = [nightly(26, "success"), nightly(25, "success", true), nightly(24, "success"), nightly(23, "failure"), nightly(22, "success")];
  assert.equal(platformStreak(history, "windows").count, 2);
  assert.equal(platformStreak(history, "windows").last_skipped_at, "2026-10-25T07:00:00Z");
  assert.equal(platformStreak([nightly(27, "cancelled"), ...history], "macos").count, 0);
  const missing = nightly(27, "success"); missing.attempts[0]!.jobs = [];
  assert.equal(platformStreak([missing, ...history], "windows").count, null);
  const probe = nightly(27, "success"); probe.run.display_title = "Runner probe";
  assert.equal(platformStreak([probe, ...history], "windows").count, 2);
  assert.equal(platformStreak([], "windows").evidence, "empty");
});

void test("quick CI success cannot enter the full pull request timing window", () => {
  const source = input();
  const quick = evidence(fixture.prRun, fixture.latestJobs);
  quick.run.id += 1;
  const jobs = quick.attempts[0]!.jobs;
  for (const job of jobs) job.run_id = quick.run.id;
  jobs.push({ ...jobs[0]!, name: "quick-tests", conclusion: "success" });
  source.pr.push(quick);
  assert.deepEqual(buildCiTiming(source).pr.samples.map(sample => sample.run_id), [fixture.prRun.id]);
  jobs.at(-1)!.conclusion = "skipped";
  assert.equal(buildCiTiming(source).pr.observed, 2);
});
