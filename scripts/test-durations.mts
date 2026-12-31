#!/usr/bin/env node
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { CAIRN_SOURCE_REPOSITORY } from "../packages/contract/src/config-values.ts";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { ghApiText, isCiTestJob, percentile, readPages } from "./ci-timing-report.mts";
import { commandOptions, latestJobs, recentRuns, runEvidence, timestamp, type ActionJob, type RunEvidence } from "./ci-timing.mts";
import { NIGHTLY_LEG_LIMIT_MINUTES, NIGHTLY_LEG_TARGET_MINUTES } from "./guardrails/ci-layout.mts";
import { readTestTimeout } from "./run-package-tests.mts";
import { isMainModule } from "./main-module.mts";
import { REST_PARTS } from "./ci-test-selection.mts";
import { isMainCiRun } from "./main-ci-runs.mts";

type JobLog = { job_id: number; endpoint: string; text: string };
export type DurationInput = { captured_at: string; repository: string; runs: (RunEvidence & { logs: JobLog[] })[] };
type FileObservation = { file: string; seconds: number; outcome: "passed" | "failed" | "unavailable"; format: "package" | "web" };
type Stage = "setup" | "install" | "build" | "typecheck";
const stages: Stage[] = ["setup", "install", "build", "typecheck"];

export function parseCompletedFiles(text: string): FileObservation[] {
  const files: FileObservation[] = [];
  let packageName: string | undefined;
  for (const line of text.split(/\r?\n/u)) {
    const clean = line.replace(new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, "gu"), "");
    const group = /(?:##\[group\]|::group::)@cairn\/([a-z0-9-]+) test\s*$/u.exec(clean);
    if (group) packageName = group[1];
    if (/(?:##\[endgroup\]|::endgroup::)/u.test(clean)) packageName = undefined;
    const web = /(?:^|\s)WEB_TEST_FILE_FINISHED (.+) ms=(\d+(?:\.\d+)?)\s*$/u.exec(clean);
    const packageFile = /(?:^|\s)(?:@cairn\/([a-z0-9-]+):test: )?TEST_FILE_FINISHED (.+) (passed|failed) ms=(\d+)\s*$/u.exec(clean);
    if (!web && !packageFile) {
      if (/(?:^|\s)(?:WEB_)?TEST_FILE_FINISHED\s/u.test(clean)) throw new Error("Malformed completed-file marker");
      continue;
    }
    const file = resolvedFile(web?.[1] ?? packageFile![2]!, !!web, packageFile?.[1] ?? packageName);
    const milliseconds = Number(web ? web[2] : packageFile![4]);
    if (!Number.isFinite(milliseconds)) throw new Error("Invalid completed-file duration");
    files.push({ file, seconds: milliseconds / 1000, outcome: web ? "unavailable" : packageFile![3] as "passed" | "failed", format: web ? "web" : "package" });
  }
  return files;
}
function resolvedFile(original: string, web: boolean, packageName: string | undefined): string {
  const normalized = original.replaceAll("\\", "/");
  const webRoot = normalized.lastIndexOf("/apps/web/");
  const file = web && webRoot >= 0 ? normalized.slice(webRoot + 1) : packageName ? `packages/${packageName}/${normalized}` : normalized;
  if (/^(?:[A-Za-z]:|\/)|(?:^|\/)\.\.(?:\/|$)/u.test(file) || !file.trim()) throw new Error(`Unresolved test file path: ${original}`);
  return file;
}
function stageFor(name: string): Stage | undefined {
  if (/^(?:Set up job$|Set up Node\.js$|Run (?:actions\/(?:checkout|setup-node|setup-dotnet)|pnpm\/action-setup)@)/u.test(name)) return "setup";
  if (name === "Install" || /^Run pnpm install\b/u.test(name)) return "install";
  if (/^(?:Build (?:packages|web|lint)|Run pnpm turbo run build\b)/u.test(name)) return "build";
  if (name === "Strict TypeScript" || /^Typecheck\b|^Run pnpm typecheck/u.test(name)) return "typecheck";
  return undefined;
}
function stageSample(job: ActionJob, stage: Stage) {
  const steps = job.steps.filter((step) => stageFor(step.name) === stage);
  const measured = steps.length > 0 && steps.every((step) => step.conclusion === "success");
  const seconds = measured ? steps.reduce((sum, step) => {
    const duration = (timestamp(step.completed_at) - timestamp(step.started_at)) / 1000;
    if (duration < 0) throw new Error("Actions step completed before it started");
    return sum + duration;
  }, 0) : null;
  const outcome = measured ? "measured" : steps.length === 0 ? "unavailable" : steps.every((step) => step.conclusion === "skipped") ? "skipped" : "failed";
  return { outcome, seconds, steps };
}
type FileGroup = { file: string; job: string; samples: (FileObservation & { run_id: number; run_attempt: number; job_id: number })[] };
type JobSample = { run_id: number; run_attempt: number; job_id: number; stages: Record<Stage, ReturnType<typeof stageSample>> };
type Coverage = { run_id: number; run_attempt: number; job_id: number; job: string; conclusion: string | null; log: string; measurement: string; completed_files: number; formats: string[] };
const TYPECHECK_LEGS = new Set(["build-test-cli", "build-test-sidecar", "build-test-rest"].map((job) => `${job} (${REST_PARTS[1]})`));
function measurementOutcome(job: ActionJob, text: string | undefined, completedFiles: number): string {
  if (job.conclusion === "skipped") return "skipped";
  if (job.status !== "completed") return "unmeasured";
  if (completedFiles > 0) return "measured";
  // A typecheck leg runs no tests, so it has no markers to measure.
  if (TYPECHECK_LEGS.has(job.name)) return "not-a-test-job";
  if (job.steps.some((step) => step.name === "Root script tests skipped" && step.conclusion === "success")
    || text?.includes("No package has a test task in the selection.")) return "no-tests-selected";
  const testSteps = new Set(["Root script tests", "Web package tests", "Test by package", "Test and typecheck selected packages", "Test and typecheck", "Test and typecheck full workspace"]);
  // Known CI test jobs need measurements even when Actions omits their steps.
  return isCiTestJob(job.name) || job.steps.some((step) => testSteps.has(step.name) && step.conclusion !== "skipped") ? "unmeasured" : "not-a-test-job";
}
function collectJob(evidence: DurationInput["runs"][number], job: ActionJob, fileGroups: Map<string, FileGroup>, jobGroups: Map<string, JobSample[]>, coverage: Coverage[]): void {
  const samples = jobGroups.get(job.name) ?? [];
  samples.push({ run_id: evidence.run.id, run_attempt: job.run_attempt, job_id: job.id,
    stages: Object.fromEntries(stages.map((stage) => [stage, stageSample(job, stage)])) as Record<Stage, ReturnType<typeof stageSample>> });
  jobGroups.set(job.name, samples);
  const log = evidence.logs.find((entry) => entry.job_id === job.id);
  if (!log && job.conclusion !== "skipped" && job.status === "completed") throw new Error(`Unavailable log for job ${job.id}`);
  const observations = log ? parseCompletedFiles(log.text) : [];
  coverage.push({ run_id: evidence.run.id, run_attempt: job.run_attempt, job_id: job.id, job: job.name, conclusion: job.conclusion,
    log: log ? "available" : job.conclusion === "skipped" ? "skipped" : "unavailable", completed_files: observations.length,
    measurement: measurementOutcome(job, log?.text, observations.length),
    formats: [...new Set(observations.map((entry) => entry.format))] });
  for (const observation of observations) {
    const key = `${job.name}\u0000${observation.file}`;
    const group = fileGroups.get(key) ?? { file: observation.file, job: job.name, samples: [] };
    group.samples.push({ ...observation, run_id: evidence.run.id, run_attempt: job.run_attempt, job_id: job.id });
    fileGroups.set(key, group);
  }
}
export function buildDurations(input: DurationInput) {
  if (!input || !Array.isArray(input.runs) || input.runs.length === 0) throw new Error("Empty main-run duration window");
  const fileGroups = new Map<string, FileGroup>();
  const jobGroups = new Map<string, JobSample[]>();
  const coverage: Coverage[] = [];
  for (const evidence of input.runs.slice(0, 7)) {
    if (!isMainCiRun(evidence.run) || evidence.run.status !== "completed") throw new Error("Duration source is not a completed main run");
    const jobs = latestJobs(evidence);
    if (!Array.isArray(evidence.logs)) throw new Error("Missing job logs");
    for (const job of jobs) collectJob(evidence, job, fileGroups, jobGroups, coverage);
  }
  if (fileGroups.size === 0) throw new Error("No completed test files in main-run output");
  const provenance = { captured_at: input.captured_at, repository: input.repository, requested_main_runs: 7,
    run_ids: input.runs.slice(0, 7).map(({ run }) => run.id), coverage,
    note: "Only completed-file markers are measured. Web markers do not report pass/fail. Missing files have no inferred duration." };
  const files = [...fileGroups.values()].sort((left, right) => left.file.localeCompare(right.file) || left.job.localeCompare(right.job)).map((group) => {
    const runIds = [...new Set(group.samples.map((sample) => sample.run_id))];
    const perRun = runIds.map((runId) => percentile(group.samples.filter((sample) => sample.run_id === runId).map((sample) => sample.seconds), 0.5)!);
    return { ...group, seconds: percentile(perRun, 0.5) };
  });
  const jobs = [...jobGroups.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([job, samples]) => ({ job,
    medians: Object.fromEntries(stages.map((stage) => [stage, { seconds: percentile(samples.flatMap((sample) => sample.stages[stage].seconds === null ? [] : [sample.stages[stage].seconds]), 0.5),
      measured_runs: samples.filter((sample) => sample.stages[stage].outcome === "measured").length }])), samples }));
  return { durations: { version: 1, provenance, files }, steps: { version: 1, provenance,
    interpretation: "Each run contributes one stage sum per job. Setup includes job initialization, checkout, pnpm and runtime setup. Combined test/typecheck steps are unavailable for typecheck alone.", jobs } };
}
export async function collectDurations(repository: string, listRuns: typeof recentRuns = recentRuns): Promise<DurationInput> {
  const runs = (await listRuns(repository, "ci.yml", ["branch=main", "status=completed"], 100)).filter(isMainCiRun).slice(0, 7);
  const evidence: DurationInput["runs"] = [];
  for (const run of runs) {
    const source = await runEvidence(repository, run);
    const logs: JobLog[] = [];
    for (const job of latestJobs(source)) {
      if (job.status !== "completed" || job.conclusion === "skipped") continue;
      const endpoint = `repos/${repository}/actions/jobs/${job.id}/logs`;
      logs.push({ job_id: job.id, endpoint, text: await ghApiText(endpoint) });
    }
    evidence.push({ ...source, logs });
  }
  return { captured_at: new Date().toISOString(), repository, runs: evidence };
}
export async function durationsCommand(load: () => Promise<DurationInput>, write: (report: ReturnType<typeof buildDurations>) => void, error: (message: string) => void): Promise<0 | 1> {
  try {
    const report = buildDurations(await load());
    write(report);
    const found = report.durations.provenance.run_ids.length;
    if (found < report.durations.provenance.requested_main_runs) error(`Only ${String(found)} of ${String(report.durations.provenance.requested_main_runs)} main runs found.`);
    const unmeasured = [...new Set(report.durations.provenance.coverage.filter((entry) => entry.measurement === "unmeasured").map((entry) => entry.job))];
    if (unmeasured.length > 0) { error(`Unmeasured test jobs: ${unmeasured.join(", ")}. Root script completion markers: CAI-3440.`); return 1; }
    return 0;
  }
  catch (failure) { error(`Test durations unavailable: ${failure instanceof Error ? failure.message : String(failure)}`); return 1; }
}
export function committedFiles(report: ReturnType<typeof buildDurations>): { durations: string; steps: string } {
  const rows = (key: string, values: unknown[]) => `{"version":1,"provenance":{"run_ids":${JSON.stringify(report.durations.provenance.run_ids)}},"${key}":[\n${values.map((value) => JSON.stringify(value)).join(",\n")}\n]}\n`;
  return {
    durations: rows("files", report.durations.files.map(({ file, job, seconds }) => ({ file, job, seconds }))),
    steps: rows("jobs", report.steps.jobs.map(({ job, medians }) => ({ job, medians: Object.fromEntries(stages.map((stage) => [stage, { seconds: medians[stage]!.seconds }])) }))),
  };
}
export type NightlyLeg = { name: string; conclusion: string | null; seconds: number | null; log: string | null };

export async function collectNightlyLegs(repository: string, runId: string, pages: typeof readPages = readPages, text: typeof ghApiText = ghApiText): Promise<NightlyLeg[]> {
  const jobs = await pages<ActionJob>(`repos/${repository}/actions/runs/${runId}/jobs`, "jobs");
  // A matrix skipped as a whole is listed under its unexpanded name, which the pattern also matches.
  return Promise.all(jobs.filter((job) => /^windows \(.+\)$/u.test(job.name)).map(async (job) => ({
    name: job.name,
    conclusion: job.conclusion,
    seconds: job.started_at && job.completed_at ? (timestamp(job.completed_at) - timestamp(job.started_at)) / 1000 : null,
    log: job.conclusion === "skipped" ? null : await text(`repos/${repository}/actions/jobs/${job.id}/logs`, [], { allowEscapeSequences: true }).catch(() => null),
  })));
}

// A cut-off leg or a lost row leaves files out, so the times it did log are not the whole leg.
function legIncomplete({ conclusion, log }: NightlyLeg, timedFiles: number): boolean {
  return conclusion !== "success" || timedFiles === 0 || /TEST_FILE_DURATIONS_UNREADABLE \d+|TEST_FILE_DURATION_UNRECORDED /u.test(log ?? "");
}

type NightlyFile = { leg: string; runner: string; file: string; seconds: number };

function slowestFileRows(files: readonly NightlyFile[], linux: ReadonlyMap<string, number> | undefined): string[] {
  if (files.length === 0) return ["File times could not be read."];
  const limit = readTestTimeout() / 1000;
  const rows = files.toSorted((left, right) => right.seconds - left.seconds).slice(0, 10).map(({ leg, runner, file, seconds }) => {
    const share = runner === "vitest" ? "limit is per test" : `${String(Math.round((100 * seconds) / limit))}% of ${String(limit)} s`;
    const measured = linux?.get(file);
    return `| ${file} | ${leg} | ${seconds.toFixed(1)} | ${share} | ${linux === undefined ? "not read" : measured === undefined ? "none" : measured.toFixed(1)} |`;
  });
  return ["| File | Leg | Seconds | Share of file limit | Linux seconds |", "| --- | --- | --- | --- | --- |", ...rows];
}

/** `linux` is undefined when main's runs could not be read, which the table says instead of "none". */
export function nightlySummary(legs: readonly NightlyLeg[], linux: ReadonlyMap<string, number> | undefined): { text: string; complete: boolean } {
  if (legs.length > 0 && legs.every((leg) => leg.conclusion === "skipped")) return { text: "## Nightly Windows legs\n\nThe Windows legs did not run.\n", complete: true };
  const unread: string[] = [];
  const files: NightlyFile[] = [];
  for (const leg of legs) {
    const { name, log } = leg;
    const found = [...(log ?? "").matchAll(/(?:^|\s)TEST_FILE_DURATION (node|vitest) (.+) ms=(\d+)\s*$/gmu)];
    if (legIncomplete(leg, found.length)) unread.push(name);
    files.push(...found.map(([, runner, file, milliseconds]) => ({ leg: name, runner: runner!, file: file!, seconds: Number(milliseconds) / 1000 })));
  }
  const slowest = legs.filter((leg) => leg.seconds !== null).toSorted((left, right) => right.seconds! - left.seconds!)[0];
  const lines = ["## Nightly Windows legs", "", slowest
    ? `Slowest leg: ${slowest.name}, ${String(Math.round(slowest.seconds!))} s (target ${String(NIGHTLY_LEG_TARGET_MINUTES)} min, limit ${String(NIGHTLY_LEG_LIMIT_MINUTES)} min).`
    : "Leg times could not be read.", ""];
  if (unread.length > 0) lines.push(`File times are missing or incomplete for: ${unread.join(", ")}.`, "");
  lines.push(...slowestFileRows(files, linux));
  return { text: `${lines.join("\n")}\n`, complete: slowest !== undefined && unread.length === 0 && files.length > 0 };
}

export function linuxFileSeconds(files: readonly { file: string; job: string; seconds: number | null }[]): Map<string, number> {
  return new Map(files.flatMap((entry) => /^(?:build-test|checks)/u.test(entry.job) && entry.seconds !== null ? [[entry.file, entry.seconds] as const] : []));
}

async function writeNightlySummary(repository: string, runId: string, output: string, linux: ReadonlyMap<string, number> | undefined): Promise<boolean> {
  try {
    const summary = nightlySummary(await collectNightlyLegs(repository, runId), linux);
    appendFileSync(output, summary.text);
    return summary.complete;
  } catch (error) {
    appendFileSync(output, `## Nightly Windows legs\n\nLeg and file times could not be read: ${error instanceof Error ? error.message : String(error)}\n`);
    return false;
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try {
    const options = commandOptions(process.argv.slice(2));
    let linux: Map<string, number> | undefined;
    process.exitCode = await durationsCommand(async () => {
      const input = options["--input"] ? JSON.parse(readFileSync(options["--input"], "utf8")) as DurationInput : await collectDurations(process.env.GITHUB_REPOSITORY ?? CAIRN_SOURCE_REPOSITORY);
      if (options["--capture"]) writeFileSync(options["--capture"], `${JSON.stringify(input)}\n`);
      return input;
    }, (report) => {
      mkdirSync(options["--output"]!, { recursive: true });
      const files = committedFiles(report);
      linux = linuxFileSeconds(report.durations.files);
      writeFileSync(join(options["--output"]!, "test-durations.json"), files.durations);
      writeFileSync(join(options["--output"]!, "step-medians.json"), files.steps);
      writeFileSync(join(options["--output"]!, "test-duration-evidence.json"), `${JSON.stringify(report, null, 2)}\n`);
      process.stdout.write(`Measured file/job rows: ${report.durations.files.length}; source runs: ${report.durations.provenance.run_ids.join(", ")}\n`);
    }, (message) => {
      process.stderr.write(`::error::${message}\n`);
      if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${message}\n`);
    });
    const { GITHUB_RUN_ID: runId, GITHUB_STEP_SUMMARY: summaryPath, GITHUB_REPOSITORY: repository = CAIRN_SOURCE_REPOSITORY } = process.env;
    if (runId && summaryPath && !await writeNightlySummary(repository, runId, summaryPath, linux)) process.exitCode = 1;
  } catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  await emitHelperRun("test-durations.mts", started, Number(process.exitCode ?? 0), process.env);
}
