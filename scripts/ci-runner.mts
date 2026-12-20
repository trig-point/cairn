#!/usr/bin/env node
import { appendFile } from "node:fs/promises";
import { isMainModule } from "./main-module.mts";

export const SELF_HOSTED_LABELS = ["self-hosted", "cairn", "Linux"] as const;

export const CI_RUNNER_MAPPING = {
  "build-test-cli": { ubicloud: "ubicloud-standard-4", "self-hosted": SELF_HOSTED_LABELS },
  "build-test-sidecar": { ubicloud: "ubicloud-standard-4", "self-hosted": SELF_HOSTED_LABELS },
  "build-test-rest": { ubicloud: "ubicloud-standard-4", "self-hosted": SELF_HOSTED_LABELS },
  "web-tests": { ubicloud: "ubicloud-standard-4", "self-hosted": SELF_HOSTED_LABELS },
  checks: { ubicloud: "ubicloud-standard-4", "self-hosted": SELF_HOSTED_LABELS },
  storybook: { ubicloud: "ubicloud-standard-4", "self-hosted": SELF_HOSTED_LABELS },
  "journeys": { ubicloud: "ubicloud-standard-4", "self-hosted": SELF_HOSTED_LABELS },
  "guard-checks": { ubicloud: "ubicloud-standard-4", "self-hosted": SELF_HOSTED_LABELS },
  "guard-catches": { ubicloud: "ubicloud-standard-2", "self-hosted": SELF_HOSTED_LABELS },
  "timing-comment": { ubicloud: "ubicloud-standard-2", "self-hosted": SELF_HOSTED_LABELS },
  "triage": { ubicloud: "ubicloud-standard-2", "self-hosted": SELF_HOSTED_LABELS },
  "openspec-validate": { ubicloud: "ubicloud-standard-2", "self-hosted": SELF_HOSTED_LABELS },
  "ci-result": { ubicloud: "ubicloud-standard-2", "self-hosted": SELF_HOSTED_LABELS },
  coverage: { ubicloud: "ubicloud-standard-2", "self-hosted": SELF_HOSTED_LABELS },
  "platform-result": { ubicloud: "ubicloud-standard-2", "self-hosted": SELF_HOSTED_LABELS },
  drivers: { ubicloud: "ubicloud-standard-2", "self-hosted": SELF_HOSTED_LABELS },
} as const;

/** Jobs that run as a matrix of shards, with their width; ci.yml's matrix must match (ci-runner-route.test.mts checks it). */
export const MATRIX_SHARDS: Readonly<Partial<Record<CiRunnerJob, number>>> = { "web-tests": 2 };

export const WINDOWS_RUNNER_LABELS = ["self-hosted", "cairn", "Windows"] as const;
export const BLACKSMITH_WINDOWS_RUNNER = "blacksmith-4vcpu-windows-2025";
export const WINDOWS_SKIPPED_REASON = "Windows job skipped: no Ubicloud Windows runner";
export const WINDOWS_JOB = "windows";

export type CiRunnerJob = keyof typeof CI_RUNNER_MAPPING;
export type RoutedJob = CiRunnerJob | typeof WINDOWS_JOB;
export type CiRunnerSetting = "auto" | "self-hosted" | "ubicloud";

/** A job from another run that is queued or in progress, as the Actions jobs API reports it. */
export type ActiveJob = Readonly<{
  runId: number;
  name: string;
  status: "queued" | "in_progress";
  labels: readonly string[];
  runnerName: string | null;
  createdAt: string;
}>;

export type JobSnapshot =
  | Readonly<{ ok: true; jobs: readonly ActiveJob[] }>
  | Readonly<{ ok: false; reason: string }>;

type WindowsOverflow = "off" | "blacksmith";
export type SelfHostedConfig = Readonly<{ slots: number; windowsSlots: number; windowsOverflow: WindowsOverflow; runnerPrefix: string; staleSeconds: number }>;

export type JobRoute = Readonly<{
  fleet: "self-hosted" | "ubicloud";
  runsOn: string | readonly string[];
  reason: string;
  /** For a matrix job, each shard's own route keyed by shard number ("1", "2"); the top-level fields copy shard 1. */
  shards?: Readonly<Record<string, JobRoute>>;
}>;

export type WindowsRoute = Readonly<{
  fleet: "self-hosted" | "blacksmith" | "skipped";
  runsOn: string | readonly string[];
  reason: string;
}>;

type MutableRoutes = Partial<Record<CiRunnerJob, JobRoute>> & { windows?: WindowsRoute };
export type JobRoutes = Readonly<MutableRoutes>;

export const DEFAULT_SELF_HOSTED_CONFIG: SelfHostedConfig = { slots: 3, windowsSlots: 1, windowsOverflow: "off", runnerPrefix: "", staleSeconds: 180 };
export const DEFAULT_QUERY_BUDGET_MS = 60_000;

export function isCiRunnerJob(value: string): value is CiRunnerJob {
  return Object.hasOwn(CI_RUNNER_MAPPING, value);
}

export function isRoutedJob(value: string): value is RoutedJob {
  return value === WINDOWS_JOB || isCiRunnerJob(value);
}

export function parseCiRunnerSetting(value: string | undefined): CiRunnerSetting {
  if (value === undefined || value === "" || value === "auto") return "auto";
  if (value === "self-hosted" || value === "ubicloud") return value;
  throw new Error(`Invalid CI_RUNNER value '${value}'. Valid values are 'auto', 'self-hosted' and 'ubicloud'.`);
}

function parseWholeNumber(name: string, value: string | undefined, fallback: number): number {
  if (value === undefined || value === "") return fallback;
  if (!/^\d+$/u.test(value)) throw new Error(`Invalid ${name} value '${value}'. Use a whole number.`);
  return Number(value);
}

function parseWindowsOverflow(value: string | undefined): WindowsOverflow {
  if (value === undefined || value === "") return DEFAULT_SELF_HOSTED_CONFIG.windowsOverflow;
  if (value === "off" || value === "blacksmith") return value;
  throw new Error(`Invalid CI_WINDOWS_OVERFLOW value ${JSON.stringify(value)}. Use "off" or "blacksmith".`);
}

/** Auto routing requires a runner prefix; numeric limits default when unset. */
export function parseSelfHostedConfig(environment: Readonly<Record<string, string | undefined>>, routesWindows = true): SelfHostedConfig {
  const prefix = environment.SELF_HOSTED_RUNNER_PREFIX;
  if (prefix === undefined || prefix.trim() === "") throw new Error("SELF_HOSTED_RUNNER_PREFIX is required for auto routing");
  return {
    slots: parseWholeNumber("SELF_HOSTED_SLOTS", environment.SELF_HOSTED_SLOTS, DEFAULT_SELF_HOSTED_CONFIG.slots),
    windowsSlots: routesWindows
      ? parseWholeNumber("SELF_HOSTED_WINDOWS_SLOTS", environment.SELF_HOSTED_WINDOWS_SLOTS, DEFAULT_SELF_HOSTED_CONFIG.windowsSlots)
      : DEFAULT_SELF_HOSTED_CONFIG.windowsSlots,
    windowsOverflow: routesWindows ? parseWindowsOverflow(environment.CI_WINDOWS_OVERFLOW) : DEFAULT_SELF_HOSTED_CONFIG.windowsOverflow,
    runnerPrefix: prefix,
    staleSeconds: parseWholeNumber(
      "SELF_HOSTED_QUEUE_STALE_SECONDS",
      environment.SELF_HOSTED_QUEUE_STALE_SECONDS,
      DEFAULT_SELF_HOSTED_CONFIG.staleSeconds,
    ),
  };
}

function selfHostedRoute(job: CiRunnerJob, reason: string): JobRoute {
  return { fleet: "self-hosted", runsOn: [...CI_RUNNER_MAPPING[job]["self-hosted"]], reason };
}

function ubicloudRoute(job: CiRunnerJob, reason: string): JobRoute {
  return { fleet: "ubicloud", runsOn: CI_RUNNER_MAPPING[job].ubicloud, reason };
}

// Each shard of a matrix job is a job of its own on a runner, so each one routes, and takes a slot, separately.
function routeShards(job: CiRunnerJob, routeOne: () => JobRoute): JobRoute {
  const width = MATRIX_SHARDS[job];
  if (width === undefined) return routeOne();
  const shards = Array.from({ length: width }, routeOne);
  return { ...shards[0]!, shards: Object.fromEntries(shards.map((route, index) => [String(index + 1), route])) };
}

const SELF_HOSTED_RUNNER_LABELS = new Set([...SELF_HOSTED_LABELS, "X64"].map((label) => label.toLowerCase()));

// Labels distinguish Linux jobs from Windows jobs with the same runner prefix.
function targetsSelfHosted(job: ActiveJob): boolean {
  return job.labels.length > 0 && job.labels.every((label) => SELF_HOSTED_RUNNER_LABELS.has(label.toLowerCase()));
}

type SelfHostedLoad = Readonly<{ free: number; staleForSeconds: number | undefined }>;

function selfHostedLoad(jobs: readonly ActiveJob[], slots: number, staleSeconds: number, now: Date, occupiesSlot: (job: ActiveJob) => boolean): SelfHostedLoad {
  const busy = jobs.filter((job) => job.status === "in_progress" && occupiesSlot(job)).length;
  const queued = jobs.filter((job) => job.status === "queued");
  const oldestWaitSeconds = Math.max(
    -1,
    ...queued.map((job) => Math.floor((now.getTime() - Date.parse(job.createdAt)) / 1000)),
  );
  return {
    free: Math.max(0, slots - busy - queued.length),
    staleForSeconds: oldestWaitSeconds > staleSeconds ? oldestWaitSeconds : undefined,
  };
}

const WINDOWS_LABELS = WINDOWS_RUNNER_LABELS.map(label => label.toLowerCase());

function targetsSelfHostedWindows(job: ActiveJob): boolean {
  const labels = job.labels.map(label => label.toLowerCase());
  return WINDOWS_LABELS.every(label => labels.includes(label)) &&
    labels.every(label => label === "x64" || WINDOWS_LABELS.includes(label));
}

function windowsRoute(setting: CiRunnerSetting, snapshot: JobSnapshot, config: SelfHostedConfig, now: Date): WindowsRoute {
  const runsOn = [...WINDOWS_RUNNER_LABELS];
  // A skipped route keeps valid labels because the workflow's if-condition checks the fleet.
  if (setting === "ubicloud") return { fleet: "skipped", runsOn, reason: WINDOWS_SKIPPED_REASON };
  if (setting === "self-hosted") return { fleet: "self-hosted", runsOn, reason: "self-hosted: pinned by CI_RUNNER" };
  if (config.windowsOverflow === "off") return { fleet: "self-hosted", runsOn, reason: "self-hosted: Windows overflow off" };
  const overflow = { fleet: "blacksmith", runsOn: BLACKSMITH_WINDOWS_RUNNER } as const;
  if (!snapshot.ok) return { ...overflow, reason: `blacksmith: runner query failed (${snapshot.reason})` };
  const slots = config.windowsSlots;
  const load = selfHostedLoad(snapshot.jobs.filter(targetsSelfHostedWindows), slots, config.staleSeconds, now, () => true);
  if (load.staleForSeconds !== undefined) return { ...overflow, reason: `blacksmith: self-hosted Windows queue stalled for ${load.staleForSeconds}s` };
  if (load.free === 0) return { ...overflow, reason: `blacksmith: self-hosted Windows full, 0 of ${slots} slots free` };
  return { fleet: "self-hosted", runsOn, reason: `self-hosted: ${load.free} of ${slots} Windows slots free` };
}

/** Routes each job: pins are exact, auto gives self-hosted only the slots free at decision time. */
export function decideRoutes(
  setting: CiRunnerSetting,
  requestedJobs: readonly RoutedJob[],
  snapshot: JobSnapshot | undefined,
  config: SelfHostedConfig,
  now: Date,
): JobRoutes {
  const routes: MutableRoutes = {};
  const readable = snapshot ?? { ok: false, reason: "job state not read" };
  if (requestedJobs.includes(WINDOWS_JOB)) routes.windows = windowsRoute(setting, readable, config, now);
  const jobs = requestedJobs.filter((job): job is CiRunnerJob => job !== WINDOWS_JOB);
  if (setting !== "auto") {
    for (const job of jobs) {
      routes[job] = routeShards(job, () =>
        setting === "self-hosted"
          ? selfHostedRoute(job, "self-hosted: pinned by CI_RUNNER")
          : ubicloudRoute(job, "ubicloud: pinned by CI_RUNNER"));
    }
    return routes;
  }

  if (!readable.ok) {
    for (const job of jobs) routes[job] = routeShards(job, () => ubicloudRoute(job, `ubicloud: runner query failed (${readable.reason})`));
    return routes;
  }

  const load = selfHostedLoad(readable.jobs.filter(targetsSelfHosted), config.slots, config.staleSeconds, now,
    job => job.runnerName?.startsWith(config.runnerPrefix) === true);
  let free = load.staleForSeconds === undefined ? load.free : 0;
  for (const job of jobs) {
    routes[job] = routeShards(job, () => {
      if (load.staleForSeconds !== undefined) return ubicloudRoute(job, `ubicloud: self-hosted queue stalled for ${load.staleForSeconds}s`);
      if (free <= 0) return ubicloudRoute(job, `ubicloud: self-hosted full, 0 of ${config.slots} slots free`);
      free -= 1;
      return selfHostedRoute(job, `self-hosted: ${free + 1} of ${config.slots} slots free`);
    });
  }
  return routes;
}

export type FetchLike = (
  url: string,
  init: Readonly<{ headers: Readonly<Record<string, string>>; signal: AbortSignal }>,
) => Promise<Readonly<{ ok: boolean; status: number; json: () => Promise<unknown> }>>;

export type SnapshotRequest = Readonly<{
  apiUrl: string;
  repository: string;
  currentRunId: number | undefined;
  token: string | undefined;
  budgetMs?: number;
  fetchJson?: FetchLike;
  clock?: () => number;
  timeoutSignal?: (milliseconds: number) => AbortSignal;
}>;

class QueryFailure extends Error {}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringLabels(value: unknown, what: string): string[] {
  if (!Array.isArray(value)) throw new QueryFailure(`${what} has no labels array`);
  return value.map((label: unknown) => {
    if (typeof label !== "string") throw new QueryFailure(`${what} has a label that is not a string`);
    return label;
  });
}

const PAGE_SIZE = 100;

type QueryContext = Readonly<{
  request: SnapshotRequest;
  token: string;
  deadline: number;
  clock: () => number;
}>;

function isAbort(error: unknown): boolean {
  return error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError");
}

async function listAll(context: QueryContext, path: string, collectionKey: string, what: string): Promise<unknown[]> {
  const { request } = context;
  const fetchJson: FetchLike = request.fetchJson ?? fetch;
  const timeoutSignal = request.timeoutSignal ?? ((milliseconds: number) => AbortSignal.timeout(milliseconds));
  const budgetSeconds = Math.round((request.budgetMs ?? DEFAULT_QUERY_BUDGET_MS) / 1000);
  const items: unknown[] = [];
  for (let page = 1; ; page += 1) {
    const remaining = context.deadline - context.clock();
    if (remaining <= 0) throw new QueryFailure(`timed out after ${budgetSeconds}s`);
    const separator = path.includes("?") ? "&" : "?";
    const url = `${request.apiUrl}/repos/${request.repository}/${path}${separator}per_page=${PAGE_SIZE}&page=${page}`;
    let body: unknown;
    try {
      const response = await fetchJson(url, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${context.token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: timeoutSignal(remaining),
      });
      if (!response.ok) throw new QueryFailure(`${what} returned HTTP ${response.status}`);
      body = await response.json();
    } catch (error) {
      if (isAbort(error)) throw new QueryFailure(`timed out after ${budgetSeconds}s`);
      throw error;
    }
    if (!isRecord(body) || !Array.isArray(body[collectionKey]) || typeof body.total_count !== "number") {
      throw new QueryFailure(`${what} returned an unexpected body`);
    }
    const pageItems = body[collectionKey] as unknown[];
    items.push(...pageItems);
    if (items.length >= body.total_count || pageItems.length === 0) {
      if (items.length < body.total_count) throw new QueryFailure(`${what} stopped before total_count`);
      return items;
    }
  }
}

function parseActiveJob(runId: number, candidate: unknown): ActiveJob | undefined {
  const what = `job list for run ${runId}`;
  if (!isRecord(candidate) || typeof candidate.name !== "string" || typeof candidate.status !== "string") {
    throw new QueryFailure(`${what} has a malformed job`);
  }
  if (candidate.status !== "queued" && candidate.status !== "in_progress") return undefined;
  if (typeof candidate.created_at !== "string" || Number.isNaN(Date.parse(candidate.created_at))) {
    throw new QueryFailure(`${what} has a job with no created_at`);
  }
  const runnerName = candidate.runner_name;
  if (runnerName !== null && runnerName !== undefined && typeof runnerName !== "string") {
    throw new QueryFailure(`${what} has a job with a malformed runner_name`);
  }
  return {
    runId,
    name: candidate.name,
    status: candidate.status,
    labels: stringLabels(candidate.labels, `job ${candidate.name}`),
    runnerName: runnerName ?? null,
    createdAt: candidate.created_at,
  };
}

/** Reads queued and running jobs from other runs with GITHUB_TOKEN; every failure becomes a reason. */
export async function readJobSnapshot(request: SnapshotRequest): Promise<JobSnapshot> {
  if (request.token === undefined || request.token === "") return { ok: false, reason: "no GITHUB_TOKEN" };
  const clock = request.clock ?? Date.now;
  const context: QueryContext = {
    request,
    token: request.token,
    deadline: clock() + (request.budgetMs ?? DEFAULT_QUERY_BUDGET_MS),
    clock,
  };
  try {
    const runIds = new Set<number>();
    for (const status of ["queued", "in_progress"]) {
      const runs = await listAll(context, `actions/runs?status=${status}`, "workflow_runs", `${status} run list`);
      for (const run of runs) {
        if (!isRecord(run) || typeof run.id !== "number") throw new QueryFailure(`${status} run list has a run with no id`);
        if (run.id !== request.currentRunId) runIds.add(run.id);
      }
    }
    const jobs: ActiveJob[] = [];
    for (const runId of runIds) {
      const runJobs = await listAll(context, `actions/runs/${runId}/jobs?filter=latest`, "jobs", `job list for run ${runId}`);
      for (const candidate of runJobs) {
        const job = parseActiveJob(runId, candidate);
        if (job !== undefined) jobs.push(job);
      }
    }
    return { ok: true, jobs };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value === "") throw new Error(`${name} is required.`);
  return value;
}

async function routeCommand(jobArguments: readonly string[]): Promise<void> {
  if (jobArguments.length === 0) throw new Error("Usage: node scripts/ci-runner.mts route <job>...");
  const jobs = jobArguments.map((job) => {
    if (!isRoutedJob(job)) throw new Error(`Unknown CI workflow job '${job}'.`);
    return job;
  });
  const setting = parseCiRunnerSetting(process.env.CI_RUNNER);
  const summaryPath = requireEnv("GITHUB_STEP_SUMMARY");
  const outputPath = requireEnv("GITHUB_OUTPUT");

  // A pin must route exactly as before, so the auto-only variables are never read under one.
  let config = DEFAULT_SELF_HOSTED_CONFIG;
  let snapshot: JobSnapshot | undefined;
  if (setting === "auto") {
    config = parseSelfHostedConfig(process.env, jobs.includes(WINDOWS_JOB));
    const runId = Number(process.env.GITHUB_RUN_ID);
    snapshot = await readJobSnapshot({
      apiUrl: requireEnv("GITHUB_API_URL"),
      repository: requireEnv("GITHUB_REPOSITORY"),
      currentRunId: Number.isInteger(runId) ? runId : undefined,
      token: process.env.GITHUB_TOKEN,
    });
  }
  const routes = decideRoutes(setting, jobs, snapshot, config, new Date());

  const lines = [`CI_RUNNER=${setting}`];
  if (snapshot !== undefined && !snapshot.ok) lines.push(`Runner query failed: ${snapshot.reason}`);
  for (const job of jobs) {
    const shards = job === WINDOWS_JOB ? undefined : routes[job]?.shards;
    if (shards === undefined) lines.push(`- ${job}: ${routes[job]?.reason ?? "unrouted"}`);
    else for (const [shard, route] of Object.entries(shards)) lines.push(`- ${job} (${shard}): ${route.reason}`);
  }
  await appendFile(summaryPath, `${lines.join("\n")}\n`);
  await appendFile(outputPath, `routes=${JSON.stringify(routes)}\n`);
}

function routeReason(job: RoutedJob, routesJson: string | undefined, shard: string | undefined): string {
  // The Windows job's workflow fallback is its self-hosted runner; every other job falls back to Ubicloud.
  const fallback = job === WINDOWS_JOB ? "self-hosted" : "ubicloud";
  if (routesJson === undefined || routesJson === "") return `${fallback}: route job failed, using the fallback`;
  const routes: unknown = JSON.parse(routesJson);
  const jobRoute = isRecord(routes) ? routes[job] : undefined;
  const route = shard !== undefined && shard !== "" && isRecord(jobRoute) && isRecord(jobRoute.shards) ? jobRoute.shards[shard] : jobRoute;
  if (!isRecord(route) || typeof route.reason !== "string") return `${fallback}: no route for this job, using the fallback`;
  return route.reason;
}

async function reportCommand(): Promise<void> {
  const job = requireEnv("GITHUB_JOB");
  if (!isRoutedJob(job)) throw new Error(`Unknown CI workflow job '${job}'.`);
  const summaryPath = requireEnv("GITHUB_STEP_SUMMARY");
  const reason = routeReason(job, process.env.CI_RUNNER_ROUTES, process.env.CI_RUNNER_SHARD);
  await appendFile(summaryPath, `CI runner: ${reason} (runner ${process.env.RUNNER_NAME ?? "unknown"})\n`);
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  if (command === "route") return routeCommand(rest);
  if (command === "report" && rest.length === 0) return reportCommand();
  throw new Error("Usage: node scripts/ci-runner.mts route <job>... | report");
}

if (isMainModule(process.argv[1], import.meta.url)) {
  await main().catch((error: unknown) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
