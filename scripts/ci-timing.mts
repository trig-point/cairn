#!/usr/bin/env node
import { readFileSync, writeFileSync } from "node:fs";
import { CAIRN_SOURCE_REPOSITORY } from "../packages/contract/src/config-values.ts";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { ghApiJson, percentile, readPages } from "./ci-timing-report.mts";
import { isMainModule } from "./main-module.mts";
import { QUICK_RESULT_JOB, QUICK_TESTS_JOB } from "./ci-result.mts";
import { isMainCiRun } from "./main-ci-runs.mts";

export type ActionRun = { id: number; run_attempt: number; created_at: string; run_started_at: string; updated_at: string;
  status: string; conclusion: string | null; event: string; head_branch: string; head_sha: string; display_title: string };
export type ActionStep = { name: string; conclusion: string | null; started_at: string | null; completed_at: string | null };
export type ActionJob = { id: number; run_id: number; run_attempt: number; name: string; status: string; conclusion: string | null;
  created_at: string; started_at: string | null; completed_at: string | null; steps: ActionStep[] };
export type RunEvidence = { run: ActionRun; attempts: { attempt: number; endpoint: string; jobs: ActionJob[] }[] };
export type TimingInput = { captured_at: string; repository: string; pr: RunEvidence[]; main: RunEvidence[]; nightly: RunEvidence[]; current?: RunEvidence };
export const requiredCheckInterpretation = {
  names: ["ci-result"], enforcement: "absent",
  basis: "ci-result is the orchestrator merge gate; main has no protected required checks (parent ruling, 2026-10-27).",
};

export function timestamp(value: unknown): number {
  if (typeof value !== "string" || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?Z$/u.test(value) || !Number.isFinite(Date.parse(value))) throw new Error(`Invalid Actions timestamp: ${String(value)}`);
  return Date.parse(value);
}
export function validateRun(run: ActionRun): void {
  if (!run || !Number.isSafeInteger(run.id) || run.id <= 0 || !Number.isSafeInteger(run.run_attempt) || run.run_attempt < 1
    || typeof run.status !== "string" || (run.conclusion !== null && typeof run.conclusion !== "string")
    || typeof run.event !== "string" || typeof run.head_branch !== "string" || typeof run.head_sha !== "string") throw new Error("Malformed Actions run");
  timestamp(run.created_at);
}
export function latestJobs(evidence: RunEvidence): ActionJob[] {
  validateRun(evidence.run);
  if (!Array.isArray(evidence.attempts)) throw new Error("Missing Actions attempts");
  const attempt = evidence.attempts.find((entry) => entry.attempt === evidence.run.run_attempt);
  if (!attempt || !Array.isArray(attempt.jobs)) throw new Error(`Missing latest attempt for run ${evidence.run.id}`);
  for (const job of attempt.jobs) {
    if (job.run_id !== evidence.run.id || !Number.isSafeInteger(job.id) || !Number.isSafeInteger(job.run_attempt)
      || job.run_attempt < 1 || job.run_attempt > evidence.run.run_attempt || typeof job.name !== "string"
      || typeof job.status !== "string" || (job.conclusion !== null && typeof job.conclusion !== "string") || !Array.isArray(job.steps)) throw new Error("Malformed Actions job");
  }
  return attempt.jobs;
}
export async function recentRuns(repository: string, workflow: string, filters: string[], limit: number): Promise<ActionRun[]> {
  const result = await ghApiJson<{ workflow_runs: ActionRun[] }>(`repos/${repository}/actions/workflows/${workflow}/runs`,
    [...filters.flatMap((field) => ["-f", field]), "-f", `per_page=${limit}`]);
  if (!Array.isArray(result.workflow_runs)) throw new Error("Actions response omitted workflow_runs");
  result.workflow_runs.forEach(validateRun);
  return result.workflow_runs.slice(0, limit);
}
export async function runEvidence(repository: string, run: ActionRun): Promise<RunEvidence> {
  const attempts: RunEvidence["attempts"] = [];
  for (let attempt = 1; attempt <= run.run_attempt; attempt += 1) {
    const endpoint = `repos/${repository}/actions/runs/${run.id}/attempts/${attempt}/jobs`;
    attempts.push({ attempt, endpoint, jobs: [...await readPages<ActionJob>(endpoint, "jobs")] });
  }
  const evidence = { run, attempts };
  latestJobs(evidence);
  return evidence;
}
async function collectTiming(repository: string): Promise<TimingInput> {
  const pr = await recentRuns(repository, "ci.yml", ["event=pull_request"], 30);
  const main = (await recentRuns(repository, "ci.yml", ["branch=main"], 100)).filter(isMainCiRun).slice(0, 20);
  const nightly = await recentRuns(repository, "nightly.yml", ["branch=main"], 100);
  const collect = async (runs: ActionRun[]) => {
    const evidence: RunEvidence[] = [];
    for (const run of runs) evidence.push(await runEvidence(repository, run));
    return evidence;
  };
  let current: RunEvidence | undefined;
  if (process.env.GITHUB_RUN_ID) {
    const run = await ghApiJson<ActionRun>(`repos/${repository}/actions/runs/${process.env.GITHUB_RUN_ID}`);
    validateRun(run);
    if (String(run.id) !== process.env.GITHUB_RUN_ID) throw new Error("Current nightly run identity mismatch");
    current = await runEvidence(repository, run);
  }
  return { captured_at: new Date().toISOString(), repository, pr: await collect(pr), main: await collect(main), ...(current ? { current } : {}),
    nightly: await collect(nightly.filter((run) => run.display_title === "Nightly" && run.status === "completed")) };
}
function measure(evidence: RunEvidence) {
  const jobs = latestJobs(evidence);
  const checks = jobs.filter((job) => requiredCheckInterpretation.names.includes(job.name));
  const complete = checks.length === requiredCheckInterpretation.names.length && checks.every((job) => job.status === "completed" && job.completed_at !== null);
  const finish = complete ? Math.max(...checks.map((job) => timestamp(job.completed_at))) : null;
  const start = timestamp(evidence.run.created_at);
  if (finish !== null && finish < start) throw new Error(`Run ${evidence.run.id} completed before its trigger`);
  const seconds = finish === null ? null : (finish - start) / 1000;
  const outcome = evidence.run.status !== "completed" ? "incomplete" : evidence.run.conclusion ?? "unavailable";
  const usable = outcome !== "success" || checks.every((job) => job.conclusion === "success");
  return { run_id: evidence.run.id, run_attempt: evidence.run.run_attempt, head_sha: evidence.run.head_sha,
    created_at: evidence.run.created_at, run_started_at: evidence.run.run_started_at, updated_at: evidence.run.updated_at,
    status: evidence.run.status, conclusion: evidence.run.conclusion, outcome, seconds: usable ? seconds : null,
    unavailable: !complete || !usable, checks, attempts: evidence.attempts };
}
function windowReport(evidence: RunEvidence[], limit: number, fullPullRequestsOnly = false) {
  if (!Array.isArray(evidence) || evidence.length === 0) throw new Error("Empty Actions run window");
  const candidates = evidence.slice(0, limit);
  const samples = candidates.filter(run => {
    if (!fullPullRequestsOnly) return true;
    latestJobs(run);
    return !run.attempts.some(attempt => attempt.jobs.some(job => job.name === QUICK_RESULT_JOB || (job.name === QUICK_TESTS_JOB && job.conclusion !== "skipped")));
  }).map(measure);
  const outcomes = [...new Set(["success", "failure", "cancelled", "skipped", "incomplete", "unavailable", ...samples.map((sample) => sample.outcome)])];
  const summary = Object.fromEntries(outcomes.map((outcome) => {
    const selected = samples.filter((sample) => sample.outcome === outcome);
    const durations = selected.flatMap((sample) => sample.seconds === null ? [] : [sample.seconds]);
    return [outcome, { count: selected.length, measured: durations.length, unavailable: selected.filter((sample) => sample.unavailable).length,
      p50_seconds: percentile(durations, 0.5), p90_seconds: outcome === "success" ? percentile(durations, 0.9) : null }];
  }));
  return { requested: limit, observed: samples.length, summary, samples };
}
export function platformStreak(history: RunEvidence[], platform: string, current?: RunEvidence) {
  let count = 0;
  let lastSkipped: string | null = null;
  let counting = true;
  const sources = current ? [...history.filter(({ run }) => run.id !== current.run.id), current] : history;
  const samples = sources.filter(({ run }) => run.head_branch === "main" && run.display_title === "Nightly" && (run.id === current?.run.id || run.status === "completed"))
    .sort((left, right) => timestamp(right.run.created_at) - timestamp(left.run.created_at)).map((evidence) => {
      const jobs = latestJobs(evidence);
      const job = jobs.find((entry) => entry.name === platform);
      const noOp = (evidence.run.conclusion === "success" || evidence.run.id === current?.run.id) && jobs.some((entry) => entry.name === "select" && entry.conclusion === "success")
        && ["windows", "macos", "checks", "journeys"].every((name) => jobs.some((entry) => entry.name === name && entry.conclusion === "skipped"));
      const outcome = noOp ? "skipped" : job?.status === "completed" ? job.conclusion ?? "unavailable" : "unavailable";
      if (outcome === "skipped" && noOp) lastSkipped ??= evidence.run.created_at;
      else if (counting && outcome === "success") count += 1;
      else if (counting) counting = false;
      return { run_id: evidence.run.id, run_attempt: evidence.run.run_attempt, created_at: evidence.run.created_at, outcome, no_op: noOp, job_id: job?.id ?? null, current: evidence.run.id === current?.run.id };
    });
  const newest = samples.find((sample) => !sample.no_op);
  return { count: newest?.outcome === "unavailable" || newest?.outcome === "skipped" ? null : count,
    lower_bound: count > 0 && !samples.some((sample) => ["failure", "cancelled"].includes(sample.outcome)),
    evidence: samples.length === 0 ? "empty" : "available", last_skipped_at: lastSkipped, history_truncated_at: history.length >= 100 ? history.at(-1)?.run.id : null, samples };
}
export function buildCiTiming(input: TimingInput) {
  if (!input || !Array.isArray(input.nightly)) throw new Error("Missing timing input");
  const pr = windowReport(input.pr, 30, true);
  const main = windowReport(input.main, 20);
  if (![...pr.samples, ...main.samples].some((sample) => sample.seconds !== null)) throw new Error("No completed required-check timing rows");
  return { version: 1, captured_at: input.captured_at, repository: input.repository, required_check: requiredCheckInterpretation,
    trigger: "Actions run created_at (includes queueing and earlier rerun attempts)", pr, main,
    current_nightly: input.current?.run.head_branch === "main" ? { run_id: input.current.run.id, run_attempt: input.current.run.run_attempt, branch: input.current.run.head_branch } : null,
    streaks: Object.fromEntries(["windows", "macos"].map((platform) => [platform, platformStreak(input.nightly, platform, input.current)])) };
}
export function timingMarkdown(report: ReturnType<typeof buildCiTiming>): string {
  const seconds = (value: number | null) => value === null ? "unavailable" : `${(value / 60).toFixed(2)} min`;
  const eastern = (value: string) => `${new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric", hour: "numeric", minute: "2-digit" }).format(new Date(value))} ET`;
  const lines = ["CI timing", "", `Captured ${eastern(report.captured_at)}.`, "", "Merge gate: ci-result. Required-check enforcement on main is absent in the Oct 27 parent capture.",
    "Measured from workflow created_at to ci-result completion, including queueing and previous attempts.", "",
    "Window | Outcome | Runs | Measured | Median | p90", "--- | --- | ---: | ---: | --- | ---"];
  for (const [name, window] of [["PR", report.pr], ["main", report.main]] as const) {
    for (const [outcome, summary] of Object.entries(window.summary)) lines.push(`${name} (${window.observed}/${window.requested}) | ${outcome} | ${summary.count} | ${summary.measured} | ${seconds(summary.p50_seconds)} | ${outcome === "success" ? seconds(summary.p90_seconds) : "n/a"}`);
  }
  lines.push("", "Platform | Green streak | Last skipped nightly", "--- | ---: | ---");
  for (const [platform, streak] of Object.entries(report.streaks)) lines.push(`${platform} | ${streak.evidence === "empty" ? "empty history" : streak.count === null ? "unavailable" : `${streak.lower_bound ? "at least " : ""}${streak.count}`} | ${streak.last_skipped_at === null ? "none observed" : eastern(streak.last_skipped_at)}`);
  lines.push("", report.current_nightly ? `Includes finished platform jobs from current nightly ${report.current_nightly.run_id}, attempt ${report.current_nightly.run_attempt}, branch ${report.current_nightly.branch}.` : "Completed main history only; no current main nightly included.",
    "No-op skips are neutral; each platform's failures and cancellations break its own streak.",
    `Source CI runs: ${[...report.pr.samples, ...report.main.samples].map((sample) => `${sample.run_id}/attempts/${sample.run_attempt}`).join(", ")}.`,
    "The timing JSON artifact preserves source timestamps, job IDs and attempt evidence.");
  return `${lines.join("\n")}\n`;
}
export function commandOptions(argumentsList: string[]): Record<string, string> {
  const options = Object.create(null) as Record<string, string>;
  for (let index = 0; index < argumentsList.length; index += 2) {
    const key = argumentsList[index];
    const value = argumentsList[index + 1];
    if (!key || !["--input", "--output", "--capture", "--markdown"].includes(key) || !value || value.startsWith("--") || options[key]) throw new Error("Usage: --output <path> [--input <capture>] [--capture <path>] [--markdown <path>]");
    options[key] = value;
  }
  if (!options["--output"]) throw new Error("--output is required");
  return options;
}
export async function timingCommand(load: () => Promise<TimingInput>, write: (report: ReturnType<typeof buildCiTiming>) => void, error: (message: string) => void): Promise<0 | 1> {
  try { write(buildCiTiming(await load())); return 0; }
  catch (failure) { error(`CI timing unavailable: ${failure instanceof Error ? failure.message : String(failure)}`); return 1; }
}
if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try {
    const options = commandOptions(process.argv.slice(2));
    process.exitCode = await timingCommand(async () => {
      const input = options["--input"] ? JSON.parse(readFileSync(options["--input"], "utf8")) as TimingInput : await collectTiming(process.env.GITHUB_REPOSITORY ?? CAIRN_SOURCE_REPOSITORY);
      if (options["--capture"]) writeFileSync(options["--capture"], `${JSON.stringify(input)}\n`);
      return input;
    }, (report) => {
      writeFileSync(options["--output"]!, `${JSON.stringify(report, null, 2)}\n`);
      if (options["--markdown"]) writeFileSync(options["--markdown"], timingMarkdown(report));
      process.stdout.write(`Timing recorded: PR ${report.pr.observed}, main ${report.main.observed}\n`);
    }, (message) => process.stderr.write(`${message}\n`));
  } catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  await emitHelperRun("ci-timing.mts", started, Number(process.exitCode ?? 0), process.env);
}
