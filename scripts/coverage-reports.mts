#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, globSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { repositoryRoot } from "./ci-nightly-selection.mts";
import { readPackages } from "./ci-package-selection.mts";
import { classifyRunner, ghApiJson, percentile, readPages } from "./ci-timing-report.mts";
import { SHARDED_MARKER } from "./ci-test-shard.mts";
import { emptyShardPackages, NOT_MEASURED_SUFFIX } from "./test-file-progress.mts";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "./main-module.mts";
import { isMainCiRun } from "./main-ci-runs.mts";

export const COVERAGE_STEP = "Check coverage reports";
const TEST_STEP = "Test and typecheck selected packages";
const REFERENCE_MS = 14 * 24 * 60 * 60 * 1000;
const REFERENCE_COUNT = 5;
const REFERENCE_RUN_LIMIT = 100;
type Step = { name: string; conclusion: string | null; started_at: string | null; completed_at: string | null };
export type Job = { name: string; runner_name: string | null; labels: string[]; steps: Step[] };
export type ReferenceRun = { id: number; created_at: string; jobs: Job[] };

/** Node and Vitest write SF: paths relative to the package; diff-cover matches repository paths. */
export function rewriteLcov(text: string, packageDirectory: string, pathsAreRepositoryRelative = false): { text: string; records: number; lines: number } {
  let records = 0;
  let lines = 0;
  const rewritten = text.split("\n").map((line) => {
    if (line.startsWith("DA:")) lines += 1;
    if (!line.startsWith("SF:")) return line;
    records += 1;
    const path = relative(repositoryRoot, resolve(repositoryRoot, pathsAreRepositoryRelative ? "" : packageDirectory, line.slice(3))).replaceAll("\\", "/");
    if (/\.test\.[^/]+$/u.test(path)) throw new Error(`${packageDirectory}: coverage record ${line.slice(3)} is a test file`);
    const isFile = statSync(resolve(repositoryRoot, path), { throwIfNoEntry: false })?.isFile() === true;
    if (!path.startsWith(`${packageDirectory}/`) || !isFile) throw new Error(`${packageDirectory}: coverage record ${line.slice(3)} is not a file in the package`);
    return `SF:${path}`;
  });
  return { text: rewritten.join("\n"), records, lines };
}

export function checkPackageCoverage(coverageDirectory: string, packageDirectory: string, emptyShard = false): number {
  const files = globSync(`${packageDirectory}/**/*.lcov`, { cwd: coverageDirectory });
  const suites = globSync(["vitest.config.ts", "*/vitest.config.ts"], { cwd: resolve(repositoryRoot, packageDirectory) }).length;
  const unmeasured = notMeasuredReasons(coverageDirectory, packageDirectory).length > 0;
  // A shard that holds none of a package's files has nothing to report for it; another shard does.
  if (files.length === 0 && (emptyShard || unmeasured) && suites === 0) return 0;
  if (files.length === 0) throw new Error(`${packageDirectory}: its test run wrote no lcov file`);
  const sharded = existsSync(join(coverageDirectory, SHARDED_MARKER));
  const vitestReports = files.filter((file) => basename(file).startsWith("vitest-")).length;
  if (vitestReports < suites) throw new Error(`${packageDirectory}: ${suites} Vitest suites wrote ${vitestReports} lcov files`);
  let total = 0;
  for (const file of files) {
    const { text, records, lines } = rewriteLcov(readFileSync(join(coverageDirectory, file), "utf8"), packageDirectory);
    // A shard whose files load no source writes an empty report; the coverage job fails a package no shard measured.
    if (sharded && records === 0 && lines === 0) continue;
    if (records === 0 || lines === 0) throw new Error(`${file}: the lcov file has no line coverage`);
    writeFileSync(join(coverageDirectory, file), text);
    total += records;
  }
  return total;
}

export function notMeasuredReasons(coverageDirectory: string, packageDirectory: string): string[] {
  return globSync(`${packageDirectory}/**/*${NOT_MEASURED_SUFFIX}`, { cwd: coverageDirectory })
    .map((file) => readFileSync(join(coverageDirectory, file), "utf8").trim());
}

function testSeconds(job: Job): number | null {
  const step = job.steps.find((entry) => entry.name === TEST_STEP && entry.conclusion === "success");
  return step?.started_at && step.completed_at ? (Date.parse(step.completed_at) - Date.parse(step.started_at)) / 1000 : null;
}

function referenceTimes(current: Job, runs: ReferenceRun[]): { run: ReferenceRun; seconds: number }[] {
  const kind = classifyRunner(current).kind;
  return runs.flatMap((run) => run.jobs
    .filter((job) => job.name === current.name && classifyRunner(job).kind === kind && !job.steps.some((step) => step.name === COVERAGE_STEP))
    .flatMap((job) => { const seconds = testSeconds(job); return seconds === null ? [] : [{ run, seconds }]; })).slice(0, REFERENCE_COUNT);
}

/** Compares the test step time this job recorded with main runs of the same job without coverage, on the same kind of runner. */
export function addedTime(current: Job, seconds: number, runs: ReferenceRun[]): string {
  const references = referenceTimes(current, runs);
  const median = percentile(references.map((entry) => entry.seconds), 0.5);
  if (median === null) return `Coverage added time unknown: no ${classifyRunner(current).kind} main run without coverage among the ${runs.length} checked before coverage started`;
  return `Coverage added ${Math.round(seconds - median)} s: test step ${Math.round(seconds)} s against a ${Math.round(median)} s median on main runs without coverage (${references.map((entry) => entry.run.id).join(", ")})`;
}

function recordedSeconds(environment: NodeJS.ProcessEnv): number | null {
  const path = environment.RUNNER_TEMP ? join(environment.RUNNER_TEMP, "test-step-seconds") : undefined;
  if (path === undefined || !existsSync(path)) return null;
  const text = readFileSync(path, "utf8").trim();
  const seconds = Number(text);
  return text !== "" && Number.isFinite(seconds) ? seconds : null;
}

async function readAddedTime(environment: NodeJS.ProcessEnv): Promise<string> {
  const seconds = recordedSeconds(environment);
  if (seconds === null) return "Coverage added time unknown: the test step recorded no time";
  const started = spawnSync("git", ["log", "--reverse", "--format=%cI", "-S", `name: ${COVERAGE_STEP}`, "--", ".github/workflows/ci.yml"], { cwd: repositoryRoot, encoding: "utf8", windowsHide: true });
  const cutoverMs = Date.parse(started.status === 0 ? started.stdout.split("\n")[0]! : "");
  if (Number.isNaN(cutoverMs)) return "Coverage added time unknown: git history does not show when coverage started";
  if (Date.now() - cutoverMs > REFERENCE_MS) return `Coverage added time unknown: no main run without coverage in the last ${REFERENCE_MS / 86_400_000} days`;
  const [since, cutover] = [cutoverMs - REFERENCE_MS, cutoverMs].map((value) => new Date(value).toISOString().replace(/\.\d{3}Z$/u, "Z"));
  const actions = `repos/${environment.GITHUB_REPOSITORY}/actions`;
  const current = (await readPages<Job>(`${actions}/runs/${environment.GITHUB_RUN_ID}/attempts/${environment.GITHUB_RUN_ATTEMPT}/jobs`, "jobs")).find((job) => job.name === environment.GITHUB_JOB);
  if (!current) return `Coverage added time unknown: job ${environment.GITHUB_JOB} is missing from this run`;
  const listed = await ghApiJson<{ workflow_runs?: (Omit<ReferenceRun, "jobs"> & { event: string; head_branch: string })[] }>(`${actions}/workflows/ci.yml/runs`,
    ["-f", "branch=main", "-f", "status=success", "-f", `created=${since}..${cutover}`, "-f", `per_page=${REFERENCE_RUN_LIMIT}`]);
  if (!Array.isArray(listed.workflow_runs)) throw new Error("the workflow runs response has no workflow_runs");
  const runs: ReferenceRun[] = [];
  for (const run of listed.workflow_runs.filter(isMainCiRun)) {
    runs.push({ ...run, jobs: [...await readPages<Job>(`${actions}/runs/${run.id}/jobs`, "jobs")] });
    if (referenceTimes(current, runs).length === REFERENCE_COUNT) break;
  }
  return addedTime(current, seconds, runs);
}

export async function main(environment: NodeJS.ProcessEnv): Promise<void> {
  const selection = JSON.parse(environment.CI_SELECTION ?? "null") as { mode: string; packages: string[] } | null;
  const coverageDirectory = environment.CAIRN_COVERAGE_DIR;
  if (!selection || !Array.isArray(selection.packages) || !coverageDirectory) throw new Error("CI_SELECTION and CAIRN_COVERAGE_DIR are required");
  const directories = new Map(readPackages(repositoryRoot).map((entry) => [entry.name, entry.directory]));
  const failures: string[] = [];
  const unmeasured: string[] = [];
  let records = 0;
  const empty = emptyShardPackages(environment.RUNNER_TEMP);
  for (const name of selection.packages.filter((entry) => entry !== "@cairn/web" && entry !== "@cairn/journeys")) {
    try {
      const directory = directories.get(name);
      if (directory === undefined) throw new Error(`${name}: not a workspace package`);
      records += checkPackageCoverage(coverageDirectory, directory, empty.has(name));
      unmeasured.push(...notMeasuredReasons(coverageDirectory, directory).map((reason) => `Coverage not measured for ${name}: ${reason}`));
    } catch (error) { failures.push(error instanceof Error ? error.message : String(error)); }
  }
  const timing = selection.mode !== "full" ? "Coverage added time is measured on full runs only" : await readAddedTime(environment).catch((error: unknown) => `Coverage added time unknown: ${error instanceof Error ? error.message : String(error)}`);
  const summary = [`Coverage: ${records} lcov records.`, timing, ...unmeasured, ...failures].join("\n");
  process.stdout.write(`${summary}\n`);
  if (environment.GITHUB_STEP_SUMMARY) appendFileSync(environment.GITHUB_STEP_SUMMARY, `${summary}\n`);
  if (failures.length > 0) process.exitCode = 1;
  // A shard with no lcov file still uploads its artifact, so the coverage job can tell it from a shard that never ran.
  else {
    mkdirSync(coverageDirectory, { recursive: true });
    writeFileSync(join(coverageDirectory, "checked.txt"), "checked\n");
  }
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { await main(process.env); } catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
  await emitHelperRun("coverage-reports.mts", started, Number(process.exitCode ?? 0), process.env);
}
