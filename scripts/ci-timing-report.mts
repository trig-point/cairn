#!/usr/bin/env node
import { spawn } from "node:child_process";
import { CAIRN_SOURCE_REPOSITORY, GITHUB_API_ORIGIN } from "../packages/contract/src/config-values.ts";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { isCiRunnerJob, MATRIX_SHARDS } from "./ci-runner.mts";
import { REST_PARTS } from "./ci-test-selection.mts";
import { isMainModule } from "./main-module.mts";

export type WorkflowName = "CI" | "OpenSpec";
export type RunnerKind = "github-hosted" | "ubicloud" | "blacksmith" | "self-hosted" | "other";
export type JobMode = "affected" | "full" | "root-scripts" | "root-scripts-skipped" | "other";

export type WorkflowJob = Readonly<{
  name: string;
  conclusion: string | null;
  runner_name: string | null;
  labels: readonly string[];
  created_at: string;
  started_at: string | null;
  completed_at: string | null;
  steps: readonly Readonly<{ name: string; conclusion: string | null }>[];
}>;

export type WorkflowAttempt = Readonly<{
  workflow: WorkflowName;
  run_id: number;
  run_attempt: number;
  run_number: number;
  pull_requests?: readonly Readonly<{ number: number }>[];
  jobs: readonly WorkflowJob[];
}>;

type TimedJob = Readonly<{
  workflow: WorkflowName;
  run_id: number;
  run_attempt: number;
  run_number: number;
  pull_requests: readonly number[];
  name: string;
  runner: RunnerKind;
  runner_name: string | null;
  runner_size: string | null;
  mode: JobMode;
  conclusion: string | null;
  wait_seconds: number | null;
  run_seconds: number | null;
  total_seconds: number | null;
}>;

type RunTiming = Readonly<{
  workflow: WorkflowName;
  run_id: number;
  run_attempt: number;
  run_number: number;
  pull_requests: readonly number[];
  runner: RunnerKind;
  runner_name: string | null;
  jobs: number;
  conclusion_counts: Readonly<Record<string, number>>;
  elapsed_seconds: number | null;
}>;

export type TimingReport = Readonly<{
  since: string;
  jobs: readonly TimedJob[];
  groups: readonly Readonly<{
    runner: RunnerKind;
    runner_name: string;
    mode: JobMode;
    count: number;
    wait_seconds: Readonly<{ median: number | null; p90: number | null }>;
    run_seconds: Readonly<{ median: number | null; p90: number | null }>;
    total_seconds: Readonly<{ median: number | null; p90: number | null }>;
    conclusions: Readonly<Record<string, number>>;
  }>[];
  runs: readonly RunTiming[];
  reruns: Readonly<{ attempts: number; run_ids: readonly number[] }>;
}>;

const apiBase = `repos/${CAIRN_SOURCE_REPOSITORY}/actions`;
const workflows: readonly Readonly<{ name: WorkflowName; id: number }>[] = [
  { name: "CI", id: 346332834 },
  { name: "OpenSpec", id: 358788302 },
];

function parseDate(value: string): string {
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(value)) {
    throw new Error(`Invalid --since date '${value}'; use YYYY-MM-DD.`);
  }
  const parsedDate = new Date(`${value}T00:00:00.000Z`);
  if (!Number.isFinite(parsedDate.valueOf()) || parsedDate.toISOString().slice(0, 10) !== value) {
    throw new Error(`Invalid --since date '${value}'; use a real YYYY-MM-DD date.`);
  }
  return value;
}

function parseArguments(args: readonly string[], today = new Date()): Readonly<{ since: string; json: boolean }> {
  let since: string | null = null;
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const argument = args[index];
    if (argument === "--json") {
      json = true;
      continue;
    }
    if (argument === "--since") {
      const dateArgument = args[index + 1];
      if (dateArgument === undefined || dateArgument.startsWith("--")) {
        throw new Error("--since requires a date in YYYY-MM-DD format.");
      }
      since = parseDate(dateArgument);
      index += 1;
      continue;
    }
    throw new Error(`Unknown argument '${argument}'. Usage: pnpm ci:timing [--since YYYY-MM-DD] [--json] (requires a gh login that can read Actions).`);
  }
  const defaultSince = new Date(today.valueOf() - 14 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
  return { since: since ?? defaultSince, json };
}

export function classifyRunner(job: Pick<WorkflowJob, "labels" | "runner_name">): Readonly<{
  kind: RunnerKind;
  name: string;
  size: string | null;
}> {
  const githubHostedLabel = job.labels.find((label) => /^(?:ubuntu|windows|macos)-/iu.test(label));
  if (githubHostedLabel !== undefined) {
    return { kind: "github-hosted", name: githubHostedLabel, size: githubHostedLabel };
  }
  const cloudLabel = job.labels.find((label) => /^ubicloud-/u.test(label));
  if (cloudLabel !== undefined) {
    return { kind: "ubicloud", name: cloudLabel, size: cloudLabel.slice("ubicloud-".length) };
  }
  const blacksmithLabel = job.labels.find(label => label.startsWith("blacksmith-"));
  if (blacksmithLabel !== undefined) {
    return { kind: "blacksmith", name: blacksmithLabel, size: blacksmithLabel.slice("blacksmith-".length) };
  }
  if (job.labels.includes("self-hosted") || (!!process.env.SELF_HOSTED_RUNNER_PREFIX?.trim() && job.runner_name?.startsWith(process.env.SELF_HOSTED_RUNNER_PREFIX.trim()) === true)) {
    return { kind: "self-hosted", name: job.runner_name ?? "self-hosted", size: null };
  }
  return { kind: "other", name: job.runner_name ?? "runner unavailable", size: null };
}

function formatRunnerLabel(job: Pick<TimedJob, "runner" | "runner_name" | "runner_size">): string {
  if (job.runner === "other") return job.runner_name ?? "runner unavailable";
  if (job.runner === "github-hosted") return job.runner_size ?? "github-hosted";
  if (job.runner === "ubicloud" || job.runner === "blacksmith") return `${job.runner}-${job.runner_size ?? "size-unknown"}`;
  return "self-hosted";
}

export function classifyMode(job: WorkflowJob): JobMode {
  const selectedMode = selectionMode(job);
  if (selectedMode !== null) return selectedMode;
  if (job.name === "build-test") {
    const affectedStep = job.steps.find((step) => step.name === "Test and typecheck");
    const fullStep = job.steps.find((step) => step.name === "Test and typecheck full workspace");
    if (fullStep?.conclusion !== undefined && fullStep.conclusion !== null && fullStep.conclusion !== "skipped") {
      return "full";
    }
    if (affectedStep?.conclusion !== undefined && affectedStep.conclusion !== null && affectedStep.conclusion !== "skipped") {
      return "affected";
    }
    return "other";
  }
  if (job.name === "root-scripts") {
    if (job.conclusion === "skipped") return "root-scripts-skipped";
    const ranStep = job.steps.find((step) => step.name === "Root script tests");
    const skippedStep = job.steps.find((step) => step.name === "Root script tests skipped");
    if (ranStep?.conclusion !== undefined && ranStep.conclusion !== null && ranStep.conclusion !== "skipped") {
      return "root-scripts";
    }
    if (skippedStep?.conclusion !== undefined && skippedStep.conclusion !== null && skippedStep.conclusion !== "skipped") {
      return "root-scripts-skipped";
    }
  }
  return "other";
}

/** A matrix leg is named "<job> (<shard>)" by the jobs API, for a shard within the job's MATRIX_SHARDS width. */
export function isCiTestJob(name: string): boolean {
  const leg = /^(?<job>[\w-]+) \((?<shard>[1-9]\d*)\)$/u.exec(name)?.groups;
  const width = leg === undefined || !isCiRunnerJob(leg.job!) ? undefined : MATRIX_SHARDS[leg.job];
  const job = width !== undefined && Number(leg!.shard) <= width ? leg!.job! : name;
  // A sharded test leg adds its shard number after the part.
  if (REST_PARTS.some((part) => name === `build-test-rest (${part})`) || ["build-test-cli", "build-test-sidecar"].some((jobName) => name === `${jobName} (${REST_PARTS[1]})`) || /^build-test-(?:cli|sidecar|rest) \(test, [1-9]\d*\)$/u.test(name)) return true;
  return ["build-test", "build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "checks"].includes(job);
}
function selectionMode(job: WorkflowJob): "affected" | "full" | null {
  if (!isCiTestJob(job.name)) return null;
  for (const mode of ["affected", "full"] as const) {
    if (job.steps.some((step) => step.name === `Selection mode: ${mode}` && step.conclusion !== null && step.conclusion !== "skipped")) return mode;
  }
  return null;
}

function elapsedSeconds(start: string | null, end: string | null): number | null {
  if (start === null || end === null) return null;
  const startTime = Date.parse(start);
  const endTime = Date.parse(end);
  if (!Number.isFinite(startTime) || !Number.isFinite(endTime) || endTime < startTime) return null;
  return (endTime - startTime) / 1000;
}

export function percentile(values: readonly number[], quantile: number): number | null {
  if (values.length === 0) return null;
  const sortedValues = [...values].sort((leftValue, rightValue) => leftValue - rightValue);
  if (quantile === 0.5 && sortedValues.length % 2 === 0) {
    const middleIndex = sortedValues.length / 2;
    return ((sortedValues[middleIndex - 1] ?? 0) + (sortedValues[middleIndex] ?? 0)) / 2;
  }
  const selectedIndex = Math.max(0, Math.ceil(quantile * sortedValues.length) - 1);
  return sortedValues[selectedIndex] ?? null;
}

function durationSummary(jobs: readonly TimedJob[], field: "wait_seconds" | "run_seconds" | "total_seconds") {
  const values = jobs.map((job) => job[field]).filter((value): value is number => value !== null);
  return { median: percentile(values, 0.5), p90: percentile(values, 0.9) };
}

function incrementCount(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

export function buildTimingReport(attempts: readonly WorkflowAttempt[], since: string): TimingReport {
  const jobs: TimedJob[] = [];
  for (const attempt of attempts) {
    for (const job of attempt.jobs) {
      const runner = classifyRunner(job);
      const durationAvailable = job.conclusion !== "skipped";
      const waitSeconds = durationAvailable ? elapsedSeconds(job.created_at, job.started_at) : null;
      const runSeconds = durationAvailable ? elapsedSeconds(job.started_at, job.completed_at) : null;
      jobs.push({
        workflow: attempt.workflow,
        run_id: attempt.run_id,
        run_attempt: attempt.run_attempt,
        run_number: attempt.run_number,
        pull_requests: (attempt.pull_requests ?? []).map((pullRequest) => pullRequest.number),
        name: job.name,
        runner: runner.kind,
        runner_name: job.runner_name,
        runner_size: runner.size,
        mode: classifyMode(job),
        conclusion: job.conclusion,
        wait_seconds: waitSeconds,
        run_seconds: runSeconds,
        total_seconds: waitSeconds === null || runSeconds === null ? null : waitSeconds + runSeconds,
      });
    }
  }

  const groupKeys = new Map<string, TimedJob[]>();
  for (const job of jobs) {
    const runnerLabel = formatRunnerLabel(job);
    const key = `${job.runner}\u0000${runnerLabel}\u0000${job.mode}`;
    const group = groupKeys.get(key) ?? [];
    group.push(job);
    groupKeys.set(key, group);
  }
  const groups = [...groupKeys.entries()].map(([key, groupJobs]) => {
    const [runner, runnerName, mode] = key.split("\u0000") as [RunnerKind, string, JobMode];
    const conclusions: Record<string, number> = {};
    for (const job of groupJobs) incrementCount(conclusions, job.conclusion ?? "in_progress");
    return {
      runner,
      runner_name: runnerName,
      mode,
      count: groupJobs.length,
      wait_seconds: durationSummary(groupJobs, "wait_seconds"),
      run_seconds: durationSummary(groupJobs, "run_seconds"),
      total_seconds: durationSummary(groupJobs, "total_seconds"),
      conclusions,
    };
  }).sort((leftGroup, rightGroup) =>
    leftGroup.runner.localeCompare(rightGroup.runner)
    || leftGroup.runner_name.localeCompare(rightGroup.runner_name)
    || leftGroup.mode.localeCompare(rightGroup.mode));

  const runGroups = new Map<string, TimedJob[]>();
  for (const job of jobs) {
    const key = `${job.run_id}\u0000${job.run_attempt}\u0000${job.runner}`;
    const group = runGroups.get(key) ?? [];
    group.push(job);
    runGroups.set(key, group);
  }
  const runs = [...runGroups.values()].map((runJobs) => {
    const firstJob = runJobs[0];
    if (firstJob === undefined) throw new Error("run group unexpectedly had no jobs");
    const attempt = attempts.find((candidate) => candidate.run_id === firstJob.run_id && candidate.run_attempt === firstJob.run_attempt);
    const attemptJobs = attempt?.jobs ?? [];
    const measuredJobs = runJobs.filter((job) => job.conclusion !== "skipped");
    const queuedTimes = measuredJobs.map((job) => Date.parse(attemptJobs.find((candidate) => candidate.name === job.name)?.created_at ?? ""));
    const completedAtValues = measuredJobs.map((job) => attemptJobs.find((candidate) => candidate.name === job.name)?.completed_at ?? null);
    const finishedTimes = completedAtValues.map((completedAt) => Date.parse(completedAt ?? ""));
    const validQueuedTimes = queuedTimes.filter(Number.isFinite);
    const validFinishedTimes = finishedTimes.filter(Number.isFinite);
    const conclusions: Record<string, number> = {};
    for (const job of runJobs) incrementCount(conclusions, job.conclusion ?? "in_progress");
    return {
      workflow: firstJob.workflow,
      run_id: firstJob.run_id,
      run_attempt: firstJob.run_attempt,
      run_number: firstJob.run_number,
      pull_requests: firstJob.pull_requests,
      runner: firstJob.runner,
      runner_name: firstJob.runner_name,
      jobs: runJobs.length,
      conclusion_counts: conclusions,
      elapsed_seconds: measuredJobs.length === 0
        || completedAtValues.some((completedAt) => completedAt === null)
        || validQueuedTimes.length !== measuredJobs.length
        || validFinishedTimes.length !== measuredJobs.length
        ? null
        : Math.max(...validFinishedTimes) < Math.min(...validQueuedTimes)
          ? null
          : (Math.max(...validFinishedTimes) - Math.min(...validQueuedTimes)) / 1000,
    };
  }).sort((leftRun, rightRun) => leftRun.run_number - rightRun.run_number || leftRun.run_attempt - rightRun.run_attempt || leftRun.runner.localeCompare(rightRun.runner));

  const attemptsByRun = new Map<number, Set<number>>();
  for (const attempt of attempts) {
    const runAttempts = attemptsByRun.get(attempt.run_id) ?? new Set<number>();
    runAttempts.add(attempt.run_attempt);
    attemptsByRun.set(attempt.run_id, runAttempts);
  }
  const rerunIds = [...attemptsByRun.entries()].filter(([, values]) => Math.max(...values) > 1).map(([runId]) => runId).sort((leftId, rightId) => leftId - rightId);
  return {
    since,
    jobs,
    groups,
    runs,
    reruns: { attempts: jobs.filter((job) => job.run_attempt > 1).length, run_ids: rerunIds },
  };
}

type ApiRun = Readonly<{ id: number; run_attempt: number; run_number: number; pull_requests?: readonly Readonly<{ number: number }>[] }>;

export async function readEveryPage<TValue>(fetchPage: (page: number) => Promise<readonly TValue[]>): Promise<readonly TValue[]> {
  const collected: TValue[] = [];
  for (let page = 1; ; page += 1) {
    const values = await fetchPage(page);
    collected.push(...values);
    if (values.length < 100) return collected;
  }
}

export async function ghApiJson<TValue>(endpoint: string, args: readonly string[] = []): Promise<TValue> {
  const stdout = await ghApiText(endpoint, args);
  try { return JSON.parse(stdout) as TValue; }
  catch (error) { throw new Error(`Actions ${endpoint} returned invalid JSON: ${error instanceof Error ? error.message : String(error)}`, { cause: error }); }
}

export async function ghApiText(endpoint: string, args: readonly string[] = [], options: { allowEscapeSequences?: boolean } = {}): Promise<string> {
  // Actions supplies GITHUB_API_URL; token-only developer shells need a default.
  if (process.env.GITHUB_TOKEN) {
    const apiUrl = process.env.GITHUB_API_URL?.trim() || GITHUB_API_ORIGIN;
    const target = new URL(`${apiUrl.replace(/\/+$/u, "")}/${endpoint}`);
    for (let index = 0; index < args.length; index += 2) {
      const field = args[index + 1];
      if (args[index] !== "-f" || field === undefined || !field.includes("=")) throw new Error("Unsupported Actions query field");
      const separator = field.indexOf("=");
      target.searchParams.append(field.slice(0, separator), field.slice(separator + 1));
    }
    const request = () => fetch(target, { headers: { Authorization: `Bearer ${process.env.GITHUB_TOKEN}`, Accept: "application/vnd.github+json" }, signal: AbortSignal.timeout(60_000) });
    let response = await request();
    for (let attempt = 1; attempt < 3 && [502, 503].includes(response.status); attempt += 1) response = await request();
    if (!response.ok) throw new Error(`Actions unavailable: ${endpoint} HTTP ${response.status}`);
    return response.text();
  }
  return new Promise((resolve, reject) => {
    const child = spawn("gh", ["api", ...(options.allowEscapeSequences ? ["--allow-escape-sequences"] : []), "-X", "GET", endpoint, ...args], { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    child.stdout.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => stderrChunks.push(chunk));
    child.once("error", reject);
    child.once("close", (exitCode) => {
      const stdout = Buffer.concat(stdoutChunks).toString("utf8");
      const stderr = Buffer.concat(stderrChunks).toString("utf8").trim();
      if (exitCode !== 0) {
        reject(new Error(`gh api ${endpoint} failed with status ${exitCode}: ${stderr || "no error text"}`));
        return;
      }
      resolve(stdout);
    });
  });
}

export async function readPages<TValue>(endpoint: string, collectionName: string, filters: readonly string[] = []): Promise<readonly TValue[]> {
  return readEveryPage(async (page) => {
    const result = await ghApiJson<Readonly<Record<string, unknown>>>(endpoint, [...filters, "-f", "per_page=100", "-f", `page=${page}`]);
    const values = result[collectionName];
    if (!Array.isArray(values)) throw new Error(`${endpoint} page ${page} omitted ${collectionName}; response is not usable.`);
    return values as TValue[];
  });
}

async function readAttemptJobs(runId: number, runAttempt: number): Promise<readonly WorkflowJob[]> {
  return readPages<WorkflowJob>(`${apiBase}/runs/${runId}/attempts/${runAttempt}/jobs`, "jobs");
}

async function mapWithConcurrency<TInput, TOutput extends object>(inputs: readonly TInput[], concurrency: number, transform: (input: TInput) => Promise<TOutput>): Promise<readonly TOutput[]> {
  const outputs = Array.from({ length: inputs.length }, (): TOutput | undefined => undefined);
  let nextIndex = 0;
  const workers = Array.from({ length: Math.min(concurrency, inputs.length) }, async () => {
    while (nextIndex < inputs.length) {
      const inputIndex = nextIndex;
      nextIndex += 1;
      const input = inputs[inputIndex];
      if (input === undefined) throw new Error("API request queue contained a missing item");
      outputs[inputIndex] = await transform(input);
    }
  });
  await Promise.all(workers);
  return outputs.map((output) => {
    if (output === undefined) throw new Error("API request queue did not complete every item");
    return output;
  });
}

export async function readWorkflowAttempts(since: string): Promise<readonly WorkflowAttempt[]> {
  const runLists = await Promise.all(workflows.map((workflow) =>
    readPages<ApiRun>(`${apiBase}/workflows/${workflow.id}/runs`, "workflow_runs", ["-f", `created=>=${since}`])
      .then((workflowRuns) => workflowRuns.map((run) => ({ workflow, run }))),
  ));
  const runAttempts = runLists.flat().flatMap(({ workflow, run }) =>
    Array.from({ length: run.run_attempt }, (_, attemptIndex) => ({ workflow, run, runAttempt: attemptIndex + 1 })),
  );
  return mapWithConcurrency(runAttempts, 8, async ({ workflow, run, runAttempt }) => ({
          workflow: workflow.name,
          run_id: run.id,
          run_attempt: runAttempt,
          run_number: run.run_number,
          ...(run.pull_requests === undefined ? {} : { pull_requests: run.pull_requests }),
          jobs: await readAttemptJobs(run.id, runAttempt),
        }));
}

function formatSeconds(value: number | null): string {
  if (value === null) return "n/a";
  const totalSeconds = Math.round(value);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes}m${String(seconds).padStart(2, "0")}s`;
}

export function formatReport(report: TimingReport): string {
  if (report.jobs.length === 0) return `No CI workflow runs found since ${report.since}.`;
  const lines = [
    `CI job timing since ${report.since} (UTC date, job rows include every attempt).`,
    "Job timing by runner and mode (n, median, p90):",
    "Runner | Mode | n | Wait median/p90 | Run median/p90 | Total median/p90 | Conclusions",
  ];
  for (const group of report.groups) {
    lines.push(`${group.runner_name} (${group.runner}) | ${group.mode} | ${group.count} | ${formatSeconds(group.wait_seconds.median)}/${formatSeconds(group.wait_seconds.p90)} | ${formatSeconds(group.run_seconds.median)}/${formatSeconds(group.run_seconds.p90)} | ${formatSeconds(group.total_seconds.median)}/${formatSeconds(group.total_seconds.p90)} | ${Object.entries(group.conclusions).map(([name, count]) => `${name}=${count}`).join(", ")}`);
  }
  lines.push("", "Run elapsed time (first job queued to last job completed, by runner):", "Workflow # | Attempt | Runner | Jobs | Elapsed | Conclusions");
  for (const run of report.runs) {
    const pullRequestLabel = run.pull_requests.map((number) => `PR #${number}`).join(", ") || "no PR";
    lines.push(`${pullRequestLabel}, ${run.workflow} run ${run.run_number} (${run.run_id}) | ${run.run_attempt} | ${run.runner_name ?? "runner unavailable"} (${run.runner}) | ${run.jobs} | ${formatSeconds(run.elapsed_seconds)} | ${Object.entries(run.conclusion_counts).map(([name, count]) => `${name}=${count}`).join(", ")}`);
  }
  lines.push("", `Reruns: ${report.reruns.run_ids.length} run(s) had a rerun; ${report.reruns.attempts} job row(s) came from attempts above 1. Run IDs: ${report.reruns.run_ids.join(", ") || "none"}.`);
  return lines.join("\n");
}

export function reportExitCode(report: TimingReport): 0 | 1 {
  return report.jobs.length === 0 ? 1 : 0;
}

async function main(): Promise<void> {
  const options = parseArguments(process.argv.slice(2));
  const attempts = await readWorkflowAttempts(options.since);
  const report = buildTimingReport(attempts, options.since);
  if (reportExitCode(report) !== 0) {
    process.stderr.write(`${formatReport(report)}\n`);
    process.exitCode = 1;
    return;
  }
  process.stdout.write(options.json ? `${JSON.stringify(report, null, 2)}\n` : `${formatReport(report)}\n`);
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  await main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
  await emitHelperRun("ci-timing-report.mts", started, Number(process.exitCode ?? 0), process.env);
}
