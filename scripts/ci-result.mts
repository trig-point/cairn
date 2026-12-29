#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { emitHelperRun } from "../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "./main-module.mts";

type EventContext = { eventName?: string | undefined };

type NeededJob = { result?: string; outputs?: Record<string, string> };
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
/** The steps of the route job that decide whether any other job starts, by their names in ci.yml. */
export const QUICK_CHECKS = ["Config guard", "Dependency-cruiser shrink-only baseline", "Knip shrink-only baseline", "Cross-package source-import fence"] as const;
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
  if (route?.result === "success") return needsQuickChecks ? quickCheckFailures(route).map((failure) => `route: ${failure}`) : [];
  const red = quickCheckFailures(route).filter((failure) => failure.endsWith(": failure"));
  return [`route: ${route?.result ?? "missing"}${red.length ? ` (${red.join(", ")}), so no test job started` : ""}`];
}
export function checkCiResult(needs: Record<string, NeededJob | undefined>, fast?: FastChecks, windowsSteps?: StepStates): string[] {
  const route = needs.route;
  const failures = routeFailures(route, true);
  if (fast && (!fast.expectedHead || fast.checkedHead !== fast.expectedHead)) failures.push("fast-ci: missing success for the PR head");
  for (const [job, reasonKey, eligibilityKey] of [
    ["build-test-cli", "cli_reason", "cli_test"],
    ["build-test-sidecar", "sidecar_reason", "sidecar_test"],
    ["build-test-rest", "build_reason", "build_test"],
    ["web-tests", "web_reason", "web_tests"],
    ["checks", "checks_reason", ""],
  ] as const) {
    const result = needs[job]?.result;
    if (result === "success" || (job === "checks" && fast && result === "skipped")) continue;
    // Every job stays off behind a red route, which is reported above.
    if (result === "skipped" && route?.result !== "success") continue;
    const reason = route?.outputs?.[reasonKey];
    const allowed = job !== "checks" && (reason === "docs-only" || reason === "not-affected")
      && (!fast || route?.outputs?.[eligibilityKey] === "false");
    if (result === "skipped" && allowed) continue;
    failures.push(`${job}: ${result ?? "missing"} (${reason || "no skip reason"})`);
  }
  return [...failures, ...touchedNightlyFailures(route, windowsSteps)];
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
  const route = needs.route;
  const failures = routeFailures(route, false);
  if (event.eventName === "pull_request") {
    for (const platform of requiredPlatforms) {
      const result = needs[platform]?.result;
      if (result === "success") continue;
      const reason = route?.outputs?.[`${platform}_reason`];
      if (result === "skipped" && route?.result === "success" && route.outputs?.[platform] === "false" && reason === "platform-not-touched") continue;
      failures.push(`${platform}: ${result ?? "missing"} (${reason || "no skip reason"})`);
    }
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

/** Each required step's conclusion in this run's shard 1, or its running state, or "missing". Waits until none is still running. */
export async function findTouchedNightlySteps(
  env = process.env,
  { request = fetch, now = () => performance.now(), wait = delay, progress }: FastLookupOptions = {},
): Promise<StepStates> {
  const { CI_ACTIONS_TOKEN, GITHUB_API_URL, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } = env;
  if (!CI_ACTIONS_TOKEN || !GITHUB_API_URL || !GITHUB_REPOSITORY || !GITHUB_RUN_ID || !GITHUB_RUN_ATTEMPT) throw new Error("windows: missing GitHub Actions context");
  const url = `${GITHUB_API_URL}/repos/${GITHUB_REPOSITORY}/actions/runs/${GITHUB_RUN_ID}/attempts/${GITHUB_RUN_ATTEMPT}/jobs?per_page=100`;
  const started = now();
  const deadline = started + 155 * 60_000;
  let waitingOn = SHARD_ONE_JOB;
  while (now() < deadline) {
    const response = await request(url, { headers: { Authorization: `Bearer ${CI_ACTIONS_TOKEN}` }, signal: AbortSignal.timeout(15_000) });
    if (!response.ok) throw new Error(`windows: job lookup failed (HTTP ${response.status})`);
    const { jobs } = await response.json() as JobsReply;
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

async function main(): Promise<void> {
  const requiredPlatforms = parseRequiredPlatforms(readFileSync(new URL("../ci/targets.json", import.meta.url), "utf8"));
  const needs = JSON.parse(process.env.CI_NEEDS ?? "null") as Record<string, NeededJob | undefined>;
  const event = { eventName: process.env.GITHUB_EVENT_NAME };
  const touched = touchedNightlyTests(needs.route?.outputs?.nightly_touched);
  const windowsSteps = !process.argv.includes("--platforms") && needs.route?.result === "success" && touched !== undefined && touched.length > 0
    ? await findTouchedNightlySteps(process.env, { progress: elapsedSeconds => process.stdout.write(`Waiting for ${SHARD_ONE_JOB} (${elapsedSeconds}s elapsed)\n`) })
    : undefined;
  const failures = process.argv.includes("--platforms")
    ? checkPlatformResult(needs, event, requiredPlatforms)
    : checkCiResult(needs, await pilotFastChecks(needs, process.env, {
      progress: elapsedSeconds => process.stdout.write(`Waiting for Fast CI (${elapsedSeconds}s elapsed)\n`),
    }), windowsSteps);
  if (failures.length) { process.stderr.write(failures.join("\n") + "\n"); process.exitCode = 1; }
  else process.stdout.write(`CI passed: ${successReason(needs)}\n`);
}
if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try { await main(); }
  catch (error) { process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`); process.exitCode = 1; }
  finally { await emitHelperRun("ci-result.mts", started, Number(process.exitCode ?? 0), process.env); }
}
