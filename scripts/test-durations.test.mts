import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { buildDurations, collectNightlyLegs, durationsCommand, linuxFileSeconds, nightlySummary, parseCompletedFiles, type DurationInput } from "./test-durations.mts";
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
  for (const name of ["build-test-cli", "build-test-sidecar", "build-test-sidecar (test, 1)", "build-test-rest"]) {
    const omitted = input(name);
    const job = omitted.runs[0]!.attempts[0]!.jobs.find((entry) => entry.name === name)!;
    job.steps = [];
    omitted.runs[0]!.logs.find((entry) => entry.job_id === job.id)!.text = "No reporter output";
    assert.equal(buildDurations(omitted).durations.provenance.coverage.find((entry) => entry.job === name)!.measurement, "unmeasured");
    assert.equal(await durationsCommand(() => Promise.resolve(omitted), () => {}, (error) => { message = error; }), 1);
    assert.ok(message.includes(name), message);
  }
});
const durationLine = (runner: string, file: string, milliseconds: number) => `2026-12-22T01:00:00Z TEST_FILE_DURATION ${runner} ${file} ms=${String(milliseconds)}\r`;
void test("the nightly summary names the slowest leg and the 10 slowest files with their share and Linux time", () => {
  const nodeFiles = Array.from({ length: 11 }, (_, index) => durationLine("node", `packages/cli/test/f${String(index)}.test.mts`, (index + 1) * 1000));
  const linux = linuxFileSeconds([{ file: "packages/cli/test/f10.test.mts", job: "build-test-cli", seconds: 4 }, { file: "packages/cli/test/f9.test.mts", job: "windows (1)", seconds: 9 }]);
  const { text, complete } = nightlySummary([
    { name: "windows (cli)", conclusion: "success", seconds: 100, log: nodeFiles.join("\n") },
    { name: "windows (rest)", conclusion: "success", seconds: 414, log: durationLine("vitest", "packages/mcp/src/a.test.ts", 110_000) },
  ], linux);
  assert.equal(complete, true);
  assert.match(text, /Slowest leg: windows \(rest\), 414 s \(target 10 min, limit 15 min\)\./u);
  assert.equal(text.split("\n").filter((line) => line.startsWith("| packages/")).length, 10);
  assert.match(text, /\| packages\/mcp\/src\/a\.test\.ts \| windows \(rest\) \| 110\.0 \| limit is per test \| none \|/u);
  assert.match(text, /f10\.test\.mts \| windows \(cli\) \| 11\.0 \| 7% of 150 s \| 4\.0 \|/u);
  assert.match(text, /f9\.test\.mts .*\| none \|/u);
  assert.doesNotMatch(text, /f0\.test|f1\.test/u);
});
void test("the nightly summary says what it could not read and prints no empty table", () => {
  const nothing = nightlySummary([{ name: "windows (cli)", conclusion: "success", seconds: null, log: null }], undefined);
  assert.equal(nothing.complete, false);
  assert.match(nothing.text, /Leg times could not be read\.[\s\S]*missing or incomplete for: windows \(cli\)\.[\s\S]*File times could not be read\./u);
  assert.doesNotMatch(nothing.text, /\| File \|/u);
  assert.equal(nightlySummary([], undefined).complete, false);
  const partial = nightlySummary([{ name: "windows (a)", conclusion: "success", seconds: 1, log: durationLine("node", "scripts/a.test.mts", 5) }, { name: "windows (b)", conclusion: "success", seconds: 2, log: "no times" }], undefined);
  assert.equal(partial.complete, false);
  assert.match(partial.text, /missing or incomplete for: windows \(b\)\./u);
  assert.match(partial.text, /\| not read \|/u);
});
void test("a nightly leg that was cut off or lost a file time is named as incomplete", () => {
  const timed = durationLine("node", "scripts/a.test.mts", 5);
  for (const leg of [
    { conclusion: "cancelled", log: timed },
    { conclusion: "failure", log: timed },
    { conclusion: "success", log: `${timed}\n2026-12-22T01:00:00Z TEST_FILE_DURATION_UNRECORDED scripts/b.test.mts EACCES` },
  ]) {
    const { text, complete } = nightlySummary([{ name: "windows (cli)", seconds: 900, ...leg }], undefined);
    assert.equal(complete, false, leg.conclusion);
    assert.match(text, /missing or incomplete for: windows \(cli\)\.[\s\S]*\| scripts\/a\.test\.mts \|/u);
  }
});
void test("a night that skipped the Windows legs says so and is complete", async () => {
  const skipped = { ...fixture.mainJobs[0]!, id: 1, name: "windows (${{ matrix.leg }})", conclusion: "skipped" };
  const pages = (() => Promise.resolve([skipped])) as Parameters<typeof collectNightlyLegs>[2];
  const legs = await collectNightlyLegs("o/r", "7", pages, () => Promise.reject(new Error("a skipped job has no log")));
  assert.deepEqual(nightlySummary(legs, undefined), { text: "## Nightly Windows legs\n\nThe Windows legs did not run.\n", complete: true });
});
void test("nightly legs are read from the run's jobs, and a log that cannot be read stays unread", async () => {
  const job = (id: number, name: string) => ({ ...fixture.mainJobs[0]!, id, name, conclusion: "success", started_at: "2026-12-22T01:00:00Z", completed_at: "2026-12-22T01:01:30Z" });
  const pages = (() => Promise.resolve([job(1, "windows (cli)"), job(2, "windows (rest)"), job(3, "windows")])) as Parameters<typeof collectNightlyLegs>[2];
  const legs = await collectNightlyLegs("o/r", "7", pages, (endpoint) => endpoint.includes("/2/") ? Promise.reject(new Error("gone")) : Promise.resolve("log"));
  assert.deepEqual(legs, [{ name: "windows (cli)", conclusion: "success", seconds: 90, log: "log" }, { name: "windows (rest)", conclusion: "success", seconds: 90, log: null }]);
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
for (const job of ["build-test-cli", "build-test-sidecar"]) {
  void test(`the typecheck leg of ${job} needs no test file markers`, () => {
    const name = `${job} (typecheck)`;
    assert.equal(measurementOf(withoutMarkers(name), name), "not-a-test-job");
  });
}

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

void test("fewer main runs than asked for are reported", async () => {
  const messages: string[] = [];
  await durationsCommand(() => Promise.resolve(input()), () => {}, (message) => { messages.push(message); });
  assert.ok(messages.includes("Only 1 of 7 main runs found."), messages.join("\n"));
});
