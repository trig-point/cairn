#!/usr/bin/env node
import { appendFileSync, readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "./main-module.mts";

import { ciEvent, isQueuePullRequest, isQueuePush, LEFT_FOR_QUEUE, type CiEvent, type CiForm } from "./ci-package-selection.mts";

type EventContext = { eventName?: string | undefined };

export type NeededJob = { result?: string; outputs?: Record<string, string> };
type FastChecks = { expectedHead: string; checkedHead?: string | undefined };
type Platform = "windows" | "macos";
export function parseRequiredPlatforms(source: string): Platform[] {
  const targets: unknown = JSON.parse(source);
  if (targets === null || typeof targets !== "object" || Array.isArray(targets) || !("requiredPlatforms" in targets)
    || !Array.isArray(targets.requiredPlatforms)
    || !targets.requiredPlatforms.every((platform: unknown): platform is Platform => platform === "windows" || platform === "macos")
    || new Set(targets.requiredPlatforms).size !== targets.requiredPlatforms.length) {
    throw new Error("ci/targets.json must define requiredPlatforms as a unique list of windows or macos");
  }
  return targets.requiredPlatforms;
}
/** The route steps that decide whether any other job starts. */
export const QUICK_CHECK_STEPS = {
  "Config guard": "config_guard",
  "Dependency-cruiser shrink-only baseline": "dependency_baseline",
  "Knip shrink-only baseline": "unused_code",
  "Cross-package source-import fence": "import_fence",
};
export const QUICK_CHECKS = Object.keys(QUICK_CHECK_STEPS);
function sourceListFailures(route: NeededJob | undefined): string[] {
  const outcome = route?.outputs?.source_list_tests || "missing";
  const allowed = outcome === "success" || (outcome === "skipped" && route?.outputs?.docs_only === "true");
  return allowed ? [] : [`Source list tests: ${outcome}`];
}

function quickCheckFailures(route: NeededJob | undefined): string[] {
  let outcomes: Map<string, unknown>;
  try { outcomes = new Map(Object.entries(JSON.parse(route?.outputs?.quick_checks ?? "{}") as object)); }
  catch (error) { return [`quick checks: ${String(error)}`]; }
  return QUICK_CHECKS.flatMap((name) => {
    const value = outcomes.get(name), outcome = typeof value === "string" && value !== "" ? value : "missing";
    const allowed = outcome === "success" || (outcome === "skipped" && name !== "Config guard" && route?.outputs?.docs_only === "true");
    return allowed ? [] : [`${name}: ${outcome}`];
  });
}
/** A red route names the quick checks that failed; a green one must have run them all, because GitHub counts a skipped step as passed. */
function routeFailures(route: NeededJob | undefined, needsQuickChecks: boolean): string[] {
  if (route?.result === "success" && !needsQuickChecks) return [];
  const failures = [...quickCheckFailures(route), ...sourceListFailures(route)];
  if (route?.result === "success") return failures.map((failure) => `route: ${failure}`);
  const red = failures.filter((failure) => failure.endsWith(": failure"));
  return [`route: ${route?.result ?? "missing"}${red.length ? ` (${red.join(", ")}), so no test job started` : ""}`];
}
const LINUX_RESULTS: readonly [job: string, reason: string, selected: string][] = [
  ["build-test-cli", "cli_reason", "cli_test"],
  ["build-test-sidecar", "sidecar_reason", "sidecar_test"],
  ["build-test-rest", "build_reason", "build_test"],
  ["web-tests", "web_reason", "web_tests"],
];
const REQUIRED_LINUX_RESULTS = [...LINUX_RESULTS, ["checks", "checks_reason", ""] as const];
const QUEUE_NEEDS = new Set(["route", "ci-result", "quick-tests", "windows", "macos", ...REQUIRED_LINUX_RESULTS.map(([job]) => job)]);
const OTHER_DEFERRED: readonly [job: string, reason: string, selected?: string][] = [
  ["windows", "windows_reason", "windows"], ["macos", "macos_reason", "macos"], ["storybook", "storybook_reason"], ["coverage", "coverage_reason"],
];
export const DEFERRED_JOBS = [...LINUX_RESULTS, ...OTHER_DEFERRED];
export const QUICK_RESULT_JOB = "ci-result-quick";
export const QUICK_TESTS_JOB = "quick-tests";


export function resultForm(event: CiEvent, form: string | undefined): CiForm {
  if (isQueuePush(event) && form === "queue") return "queue";
  if (event.eventName === "pull_request" && !isQueuePullRequest(event) && (form === "full" || form === "quick")) return form;
  if (event.eventName === "workflow_dispatch" && form === "full") return "full";
  throw new Error(`Invalid CI form "${form ?? "missing"}" for ${event.eventName ?? "missing event"} on ${event.headRef || event.ref || "missing ref"}`);
}

function deferredFailures(needs: Record<string, NeededJob | undefined>): string[] {
  return DEFERRED_JOBS.flatMap(([job, key, eligibility]) => {
    const result = needs[job]?.result;
    const reason = needs.route?.outputs?.[key];
    const selected = eligibility === undefined ? "true" : needs.route?.outputs?.[eligibility];
    const allowed = selected === "true" && reason === LEFT_FOR_QUEUE ||
      selected === "false" && (reason === "not-affected" || (reason === "docs-only" && needs.route?.outputs?.docs_only === "true"));
    return result === "skipped" && allowed ? []
      : [`${job}: ${result ?? "missing"} (${reason || "no skip reason"}), invalid quick CI deferral (selected: ${selected ?? "missing"})`];
  });
}

export function checkQuickResult(needs: Record<string, NeededJob | undefined>, pilot = false): string[] {
  const required = ["route", "checks", QUICK_TESTS_JOB];
  const known = new Set([...required, ...DEFERRED_JOBS.map(([job]) => job)]);
  const failures = routeFailures(needs.route, true);
  for (const job of Object.keys(needs)) if (!known.has(job)) failures.push(`${job}: unknown quick CI dependency`);
  if (pilot) failures.push("Quick CI cannot run with CI_PILOT enabled");
  for (const job of required.slice(1)) {
    if (needs[job]?.result !== "success") failures.push(`${job}: ${needs[job]?.result ?? "missing"}`);
  }
  return [...failures, ...deferredFailures(needs)];
}

export function checkCiResult(needs: Record<string, NeededJob | undefined>, fast?: FastChecks, windowsSteps?: StepStates, queue = false): string[] {
  return [...linuxResultFailures(needs, queue, fast), ...touchedNightlyFailures(needs.route, windowsSteps)];
}

function linuxResultFailures(needs: Record<string, NeededJob | undefined>, queue: boolean, fast?: FastChecks): string[] {
  const route = needs.route;
  const failures = routeFailures(route, true);
  if (fast && (!fast.expectedHead || fast.checkedHead !== fast.expectedHead)) failures.push("fast-ci: missing success for the PR head");
  for (const [job, reasonKey, eligibilityKey] of REQUIRED_LINUX_RESULTS) {
    const result = needs[job]?.result;
    if (result === "success" || (job === "checks" && fast && result === "skipped")) continue;
    // Every job stays off behind a red route, which is reported above.
    if (result === "skipped" && route?.result !== "success") continue;
    const reason = route?.outputs?.[reasonKey];
    const allowed = job !== "checks" && (reason === "docs-only" || reason === "not-affected")
      && ((!fast && !queue) || route?.outputs?.[eligibilityKey] === "false");
    if (result === "skipped" && allowed) continue;
    failures.push(`${job}: ${result ?? "missing"} (${reason || "no skip reason"})`);
  }
  return failures;
}
function touchedNightlyFailures(route: NeededJob | undefined, windowsSteps: StepStates | undefined): string[] {
  const touched = touchedNightlyTests(route?.outputs?.nightly_touched);
  if (touched === undefined) return ["windows: route nightly_touched is not a list of test files"];
  if (touched.length === 0 || route?.result !== "success") return [];
  return TOUCHED_NIGHTLY_STEPS.flatMap((step) => {
    const state = windowsSteps?.[step] ?? "missing";
    return state === "success" ? [] : [`${SHARD_ONE_JOB} step "${step}": ${state} (touched nightly-only tests need a Windows pass: ${touched.join(", ")})`];
  });
}
/** Absent means a route without the scan; undefined means a value that is not a list of paths. */
export function touchedNightlyTests(value: string | undefined): string[] | undefined {
  if (value === undefined) return [];
  try {
    const parsed: unknown = JSON.parse(value);
    return Array.isArray(parsed) && parsed.every((file) => typeof file === "string") ? parsed : undefined;
  } catch { return undefined; }
}
export function checkPlatformResult(needs: Record<string, NeededJob | undefined>, event: EventContext, requiredPlatforms: readonly Platform[]): string[] {
  return [...routeFailures(needs.route, false), ...platformFailures(needs, event.eventName === "pull_request" ? requiredPlatforms : [])];
}

function platformFailures(needs: Record<string, NeededJob | undefined>, requiredPlatforms: readonly Platform[]): string[] {
  const route = needs.route;
  return requiredPlatforms.flatMap(platform => {
    const result = needs[platform]?.result;
    const reason = route?.outputs?.[`${platform}_reason`];
    if (result === "success" || (result === "skipped" && route?.result === "success" && route.outputs?.[platform] === "false" && reason === "platform-not-touched")) return [];
    return [`${platform}: ${result ?? "missing"} (${reason || "no skip reason"})`];
  });
}

export function checkQueueResult(needs: Record<string, NeededJob | undefined>, event: CiEvent): string[] {
  if (resultForm(event, needs.route?.outputs?.form) !== "queue") throw new Error("queue-result requires a queue branch push");
  const failures = [...linuxResultFailures(needs, true), ...platformFailures(needs, ["windows", "macos"])];
  for (const job of Object.keys(needs)) if (!QUEUE_NEEDS.has(job)) failures.push(`${job}: unknown queue CI dependency`);
  if (needs["ci-result"]?.result !== "success") failures.push(`ci-result: ${needs["ci-result"]?.result ?? "missing"}`);
  if (needs[QUICK_TESTS_JOB]?.result !== "skipped") failures.push(`${QUICK_TESTS_JOB}: expected skipped in the queue`);
  const nightly = needs.route?.outputs?.nightly_touched;
  const touched = touchedNightlyTests(nightly);
  if (nightly === undefined || touched === undefined) failures.push("route: missing or malformed nightly_touched");
  if (touched && touched.length > 0 && needs.windows?.result !== "success") {
    failures.push("windows: touched nightly-only tests require a successful Windows job");
  }
  for (const [job, key] of DEFERRED_JOBS) {
    if (needs.route?.outputs?.[key] === LEFT_FOR_QUEUE) failures.push(`${job}: ${LEFT_FOR_QUEUE} is invalid in the queue`);
  }
  return failures;
}

export function successReason(needs: Record<string, NeededJob | undefined>): string {
  const skipped = [["build-test-cli", "cli_reason"], ["build-test-sidecar", "sidecar_reason"], ["build-test-rest", "build_reason"], ["web-tests", "web_reason"], ["checks", "checks_reason"], ["windows", "windows_reason"], ["macos", "macos_reason"]]
    .filter(([job]) => needs[job!]?.result === "skipped")
    .filter(([, key]) => needs.route?.outputs?.[key!])
    .map(([job, key]) => `${job}: ${needs.route?.outputs?.[key!]}`);
  return skipped.length ? skipped.join(", ") : "all passed";
}
type FastRun = { id: number; run_attempt: number; display_title: string; head_sha: string; status: string; conclusion: string | null };
type FastLookupOptions = {
  request?: (url: string, options: RequestInit) => Promise<Response>;
  now?: () => number;
  wait?: (milliseconds: number) => Promise<void>;
  progress?: (elapsedSeconds: number) => void;
};

export async function findFastChecks(
  env = process.env,
  { request = fetch, now = () => performance.now(), wait = delay, progress }: FastLookupOptions = {},
): Promise<FastChecks> {
  const { CI_PR_HEAD, CI_PR_NUMBER, CI_ACTIONS_TOKEN, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_SHA } = env;
  if (!CI_PR_HEAD || !CI_PR_NUMBER || !CI_ACTIONS_TOKEN || !GITHUB_API_URL || !GITHUB_REPOSITORY
    || !GITHUB_SHA || !/^[0-9a-f]{40}$/u.test(GITHUB_SHA)) {
    throw new Error("fast-ci: missing GitHub Actions context");
  }
  const api = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions`;
  const options = () => ({ headers: { Authorization: `Bearer ${CI_ACTIONS_TOKEN}` }, signal: AbortSignal.timeout(15_000) });
  const query = new URLSearchParams({ event: "pull_request", head_sha: CI_PR_HEAD, per_page: "100" });
  const title = `Fast CI for PR #${CI_PR_NUMBER} at ${GITHUB_SHA}`;
  const started = now();
  const deadline = started + 40 * 60_000;
  while (now() < deadline) {
    const runsResponse = await request(`${api}/workflows/fast-ci.yml/runs?${query}`, options());
    if (!runsResponse.ok) throw new Error(`fast-ci: workflow lookup failed (HTTP ${runsResponse.status})`);
    const { workflow_runs: runs } = await runsResponse.json() as { workflow_runs: FastRun[] };
    const run = runs.find(candidate => candidate.head_sha === CI_PR_HEAD && candidate.display_title === title);
    if (run?.status === "completed") {
      if (run.conclusion !== "success") throw new Error(`fast-ci: workflow concluded ${run.conclusion ?? "without a result"}`);
      const jobsResponse = await request(`${api}/runs/${run.id}/attempts/${run.run_attempt}/jobs`, options());
      if (!jobsResponse.ok) throw new Error(`fast-ci: job lookup failed (HTTP ${jobsResponse.status})`);
      const { jobs } = await jobsResponse.json() as { jobs: { name: string; conclusion: string | null }[] };
      const checkedHead = jobs.some(job => job.name === "fast-ci" && job.conclusion === "success") ? run.head_sha : undefined;
      return { expectedHead: CI_PR_HEAD, checkedHead };
    }
    progress?.(Math.floor((now() - started) / 1_000));
    await wait(Math.max(0, Math.min(15_000, deadline - now())));
  }
  throw new Error(`fast-ci: timed out waiting for Fast CI on the tested merge commit ${GITHUB_SHA}`);
}

/** The only shard that runs the touched files; the other shards cannot say anything about them. */
const SHARD_ONE_JOB = "windows (1)";
const UNSHARDED_JOB = "windows";
export const TOUCHED_NIGHTLY_STEPS = ["Install", "Build packages before tests", "Test touched nightly-only files"] as const;
type StepStates = Record<string, string>;
type JobsReply = { jobs: { name: string; status: string; conclusion: string | null; steps?: { name: string; status: string; conclusion: string | null }[] }[] };

function currentRunJobs(env: NodeJS.ProcessEnv, request: NonNullable<FastLookupOptions["request"]>) {
  const { CI_ACTIONS_TOKEN, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = env;
  if (!CI_ACTIONS_TOKEN || !GITHUB_API_URL || !GITHUB_REPOSITORY || !GITHUB_RUN_ID || !GITHUB_RUN_ATTEMPT) throw new Error("CI is missing GitHub Actions context");
  const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs?per_page=100`;
  return async (): Promise<JobsReply["jobs"]> => {
    const response = await request(url, { headers: { Authorization: `Bearer ${CI_ACTIONS_TOKEN}` }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`Job lookup failed (HTTP ${response.status})`);
    return (await response.json() as JobsReply).jobs;
  };
}

export async function readDeferredJobs(env = process.env,
  { request = fetch, now = () => performance.now(), progress = elapsed => process.stdout.write(`Reading deferred CI jobs (${elapsed}s elapsed)\n`) }:
  Pick<FastLookupOptions, "request" | "now" | "progress"> = {},
): Promise<Record<string, NeededJob>> {
  const started = now();
  const timer = setTimeout(() => progress(Math.floor((now() - started) / 1_000)), 2_000);
  let jobs: JobsReply["jobs"];
  try {
    jobs = await currentRunJobs(env, request)();
  } finally {
    clearTimeout(timer);
  }
  return Object.fromEntries(OTHER_DEFERRED.flatMap(([name]) => {
    const found = jobs.filter(job => job.name === name || job.name.startsWith(`${name} (`));
    if (found.length === 0) return [];
    const running = found.find(job => job.status !== "completed");
    const unexpected = found.find(job => job.conclusion !== "skipped");
    return [[name, { result: running ? running.status : unexpected ? unexpected.conclusion ?? "missing" : "skipped" }]];
  }));
}

/** Each required step's conclusion in this run's shard 1, or its running state, or "missing". Waits until none is still running. */
export async function findTouchedNightlySteps(
  env = process.env,
  { request = fetch, now = () => performance.now(), wait = delay, progress }: FastLookupOptions = {},
): Promise<StepStates> {
  const readJobs = currentRunJobs(env, request);
  const started = now();
  const deadline = started + 155 * 60_000;
  let waitingOn = SHARD_ONE_JOB;
  while (now() < deadline) {
    const jobs = await readJobs();
    const shardOne = jobs.find(job => job.name === SHARD_ONE_JOB);
    // A matrix job that was skipped as a whole is reported under the plain name and never gets a shard 1.
    const skippedAsWhole = shardOne === undefined && jobs.some(job => job.name === UNSHARDED_JOB && job.status === "completed");
    const states: StepStates = {};
    for (const name of TOUCHED_NIGHTLY_STEPS) {
      const step = shardOne?.steps?.find(candidate => candidate.name === name);
      states[name] = step === undefined ? "missing" : step.status === "completed" ? step.conclusion ?? "missing" : step.status;
    }
    const unsettled = TOUCHED_NIGHTLY_STEPS.filter(name => ["queued", "in_progress", "pending"].includes(states[name]!)
      || (states[name] === "missing" && shardOne?.status !== "completed"));
    if (skippedAsWhole || (shardOne !== undefined && unsettled.length === 0)) return states;
    waitingOn = shardOne === undefined || unsettled[0] === undefined ? SHARD_ONE_JOB : `${SHARD_ONE_JOB} step "${unsettled[0]}" (${states[unsettled[0]]!})`;
    progress?.(Math.floor((now() - started) / 1_000));
    await wait(Math.max(0, Math.min(15_000, deadline - now())));
  }
  throw new Error(`windows: timed out waiting for ${waitingOn}, which touched nightly-only tests need`);
}

/** Fast CI's checks for a pilot pull request. Behind a red route it isn't asked, so the red quick check shows at once. */
export async function pilotFastChecks(needs: Record<string, NeededJob | undefined>, env = process.env, options: FastLookupOptions = {}): Promise<FastChecks | undefined> {
  return env.CI_PILOT_PR === "true" && needs.route?.result === "success" ? findFastChecks(env, options) : undefined;
}

async function linuxVerdict(needs: Record<string, NeededJob | undefined>, form: CiForm): Promise<string[]> {
  if (form === "quick") return checkQuickResult({ ...needs, ...await readDeferredJobs() }, process.env.CI_PILOT_PR === "true");
  const touched = touchedNightlyTests(needs.route?.outputs?.nightly_touched);
  const windowsSteps = needs.route?.result === "success" && touched && touched.length > 0
    ? await findTouchedNightlySteps(process.env, { progress: elapsedSeconds => process.stdout.write(`Waiting for ${SHARD_ONE_JOB} (${elapsedSeconds}s elapsed)\n`) })
    : undefined;
  const fast = await pilotFastChecks(needs, process.env, {
    progress: elapsedSeconds => process.stdout.write(`Waiting for Fast CI (${elapsedSeconds}s elapsed)\n`),
  });
  return checkCiResult(needs, fast, windowsSteps, form === "queue");
}

function reportSuccess(needs: Record<string, NeededJob | undefined>, quick: boolean, queue: boolean): void {
  const summary = quick ? "Quick checks passed, the full set is left for the queue" : `${queue ? "Queue CI" : "CI"} passed: ${successReason(needs)}`;
  process.stdout.write(`${summary}\n`);
  if (process.env.GITHUB_STEP_SUMMARY) {
    const details = quick ? "\nDeferred: Linux package and web suites, Windows and macOS suites, Storybook and coverage.\n" : "";
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${summary}\n${details}`);
  }
}

async function main(): Promise<void> {
  const needs = JSON.parse(process.env.CI_NEEDS ?? "null") as Record<string, NeededJob | undefined>;
  const event = ciEvent();
  const platforms = process.argv.includes("--platforms");
  const queue = process.argv.includes("--queue");
  const routed = process.argv.includes("--routed") || queue;
  if (routed && needs.route?.result !== "success") throw new Error(routeFailures(needs.route, !platforms).join("\n"));
  const form = routed ? resultForm(event, needs.route?.outputs?.form) : "full";
  const requiredPlatforms = parseRequiredPlatforms(readFileSync(new URL("../ci/targets.json", import.meta.url), "utf8"));
  const failures = queue ? checkQueueResult(needs, event)
    : platforms ? checkPlatformResult(needs, event, form === "quick" ? [] : requiredPlatforms)
    : await linuxVerdict(needs, form);
  if (routed && needs.route?.outputs?.nightly_touched === undefined) failures.push("route: missing nightly_touched");
  if (failures.length) { process.stderr.write(failures.join("\n") + "\n"); process.exitCode = 1; return; }
  reportSuccess(needs, form === "quick" && !platforms, queue);
}

if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { await main(); }
  catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
  finally { await emitHelperRun("ci-result.mts", started, Number(process.exitCode ?? 0), process.env); }
}
