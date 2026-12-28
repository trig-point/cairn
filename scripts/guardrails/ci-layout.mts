#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { emitHelperRun } from "../../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "../main-module.mts";

type GuardrailStep = { id?: string; name?: string; uses?: string; with?: Record<string, unknown>; run?: string; "timeout-minutes"?: number; "continue-on-error"?: unknown };
type TimingTargets = { prMinutes: Record<string, number>; setupMinutes: Record<string, number> };
const targetsPath = "ci/targets.json";
const nightlyPath = ".github/workflows/nightly.yml";

// Guardrails runs main's copy of this file, so one PR cannot raise a limit and use it.
export const NIGHTLY_LEG_TARGET_MINUTES = 10;
export const NIGHTLY_LEG_LIMIT_MINUTES = 15;
const NIGHTLY_LEG_SETUP_MINUTES = 3;

/** Jobs that only report on the others, so no result may depend on them. */
const REPORT_JOBS = ["coverage", "test-results"] as const;

function validReportTiming(target: number | undefined, setup: number | undefined): boolean {
  return target !== undefined && setup !== undefined && Number.isSafeInteger(target) && Number.isSafeInteger(setup)
    && target > 0 && target <= 10 && setup >= 0 && setup <= 2 && setup < target;
}

export function checkTargetEdits(previousSource: string, proposedSource: string): void {
  const previous = JSON.parse(previousSource) as TimingTargets;
  const proposed = JSON.parse(proposedSource) as TimingTargets;
  const windowsTarget = proposed.prMinutes?.windows;
  if (previous.prMinutes?.windows === 10 && windowsTarget !== undefined
    && Number.isSafeInteger(windowsTarget) && windowsTarget > 10 && windowsTarget <= 14
    && isDeepStrictEqual(proposed, { ...previous, prMinutes: { ...previous.prMinutes, windows: windowsTarget } })) {
    return;
  }

  const added = REPORT_JOBS.some((job) => {
    const target = proposed.prMinutes?.[job], setup = proposed.setupMinutes?.[job];
    const allowed = { ...previous, prMinutes: { ...previous.prMinutes, [job]: target }, setupMinutes: { ...previous.setupMinutes, [job]: setup } };
    return !Object.hasOwn(previous.prMinutes, job) && !Object.hasOwn(previous.setupMinutes, job)
      && validReportTiming(target, setup) && isDeepStrictEqual(proposed, allowed);
  });
  if (!added) throw new Error("ci/targets.json may only add bounded timing entries for one report job, once");
}

function checkTouchedNightlyStep(job: string, step: GuardrailStep): void {
  const allowedPairs = [
    { timeout: 45, run: "node scripts/package-task-report.mts --touched-nightly-only --budget-minutes 44" },
  ];
  if (job !== "windows" || step.id !== "touched_nightly" ||
    !allowedPairs.some(({ timeout, run }) => step["timeout-minutes"] === timeout && step.run === run)) {
    const expected = allowedPairs.map(({ timeout, run }) => `${run} with a timeout of ${String(timeout)} minutes`);
    throw new Error(`The touched_nightly step in the Windows job requires ${expected.join(" or ")}`);
  }
}

function isTestStep(step: GuardrailStep): boolean {
  const testSteps = new Set(["Test and typecheck selected packages", "Web package tests", "PR browser checks with mocked networking", "Story tests", "Root script tests", "Test by package", "Web boundary red proofs", "Config guard and red proof"]);
  const testCommand = /\b(?:pnpm|npm)\s+(?:(?:--filter(?:=|\s+)\S+|-F\s+\S+|-r|--recursive|--[^\s]+)\s+)*(?:run\s+)?test(?::[\w-]+)?(?:\s|$)|\bturbo\s+(?![^\n]*--dry)(?:run\s+)?(?:[\w:-]+\s+)*test\b|\bvitest\b|\bplaywright\s+test\b|\bnode\b[^\n]*--test(?:\s|=|$)|scripts\/ci-test-selection\.mts\s+--run|scripts\/package-task-report\.mts[^\n]*--task\s+test\b|scripts\/check-web-boundary-fixtures\.mts|scripts\/check-config-guard\.mts[^\n]*--prove-red/u;
  return testSteps.has(step.name ?? "") || testCommand.test(step.run ?? "");
}

export function checkTestTimeouts(source: string, targetsSource: string): void {
  const targets = JSON.parse(targetsSource) as TimingTargets;
  const workflow = parse(source) as { jobs: Record<string, { steps: GuardrailStep[] }> };
  const windowsSteps = workflow.jobs.windows?.steps;
  if (windowsSteps && windowsSteps.filter(step => step.id === "touched_nightly").length !== 1) throw new Error("Windows CI must have one touched nightly-only test step");
  for (const [job, details] of Object.entries(workflow.jobs)) {
    const target = targets.prMinutes[job];
    const setup = targets.setupMinutes[job];
    if (!Number.isSafeInteger(target) || !Number.isSafeInteger(setup) || target! <= 0 || setup! < 0 || setup! >= target!) throw new Error(`Invalid time target or setup allowance: ${job}`);
    for (const step of details.steps) {
      if (step.id === "touched_nightly" || step.run?.includes("--touched-nightly-only")) checkTouchedNightlyStep(job, step);
      else if (isTestStep(step) && step["timeout-minutes"] !== target! - setup!) throw new Error(`${job}: ${step.name} timeout must equal target minus setup allowance (${target! - setup!} minutes)`);
    }
  }
}

export function checkNightlyLegLimits(source: string): void {
  const job = (parse(source) as { jobs: Record<string, { "timeout-minutes"?: unknown; steps: GuardrailStep[] } | undefined> }).jobs["windows-legs"];
  if (job === undefined) throw new Error("Nightly must have the windows-legs job");
  const timeout = job["timeout-minutes"];
  if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > NIGHTLY_LEG_LIMIT_MINUTES) {
    throw new Error(`windows-legs needs a timeout-minutes of at most ${String(NIGHTLY_LEG_LIMIT_MINUTES)}, written as a number`);
  }
  if (!job.steps.some(step => step.name === "Test by package")) throw new Error("windows-legs must have the Test by package step");
  const expected = NIGHTLY_LEG_LIMIT_MINUTES - NIGHTLY_LEG_SETUP_MINUTES;
  for (const step of job.steps.filter(isTestStep)) {
    if (step["timeout-minutes"] !== expected) throw new Error(`windows-legs: ${String(step.name)} timeout must be ${String(expected)} minutes, the leg limit minus setup`);
  }
}

// Main's copy judges a PR's checkout, which can predate a limit; only a PR that edits nightly.yml answers for it.
export function nightlyLegCheckApplies(event: string | undefined, changed: readonly string[]): boolean {
  return event !== "pull_request" || changed.includes(nightlyPath);
}

/** The two forms of ci.yml: main's CI starts by push or by workflow_dispatch. Each names "not a pull request" its own way. */
export const MAIN_CI_FORMS = {
  push: { triggers: { push: { branches: ["main"] } }, mainCondition: "github.event_name == 'push'" },
  workflow_dispatch: { triggers: { workflow_dispatch: null }, mainCondition: "github.event_name != 'pull_request'" },
} as const;
export type MainCiEvent = keyof typeof MAIN_CI_FORMS;
export const draftCondition = (event: MainCiEvent): string => `${MAIN_CI_FORMS[event].mainCondition} || github.event.pull_request.draft == false`;
// A dispatch on another branch reports under another name, so it cannot stand in for a pull request's required check.
export const dispatchJobName = (job: string): string =>
  `\${{ github.event_name == 'workflow_dispatch' && github.ref != 'refs/heads/main' && '${job}-off-main' || '${job}' }}`;
const RESULT_JOBS = ["ci-result", "platform-result"];

function mainCiForm(on: Record<string, unknown>): MainCiEvent {
  for (const event of Object.keys(MAIN_CI_FORMS) as MainCiEvent[]) {
    const others = Object.fromEntries(Object.entries(on).filter(([trigger]) => trigger !== "pull_request"));
    if (isDeepStrictEqual(others, MAIN_CI_FORMS[event].triggers)) return event;
  }
  throw new Error("CI must start on main by push or by workflow_dispatch, and by nothing else beside pull_request");
}

function checkMainCiForm(event: MainCiEvent, jobs: Record<string, WorkflowJob>): void {
  const otherEvent: MainCiEvent = event === "push" ? "workflow_dispatch" : "push";
  const other = MAIN_CI_FORMS[otherEvent].mainCondition;
  for (const [name, job] of Object.entries(jobs)) {
    if ([job, ...(job.steps ?? [])].some((part) => part.if?.includes(other))) throw new Error(`${name} mixes the push and dispatch forms of CI`);
  }
  for (const name of RESULT_JOBS) {
    const expected = event === "push" ? undefined : dispatchJobName(name);
    if (jobs[name]?.name !== expected) throw new Error(`${name} must ${expected === undefined ? "have no name" : `be named ${expected}`}`);
  }
}

type WorkflowJob = { name?: string; steps?: { if?: string }[]; needs?: string | string[]; if?: string; "runs-on"?: string; "timeout-minutes"?: number; permissions?: Record<string, string>; concurrency?: { group?: string; "cancel-in-progress"?: boolean }; strategy?: { matrix?: Record<string, unknown> } };

const windowsGroup = "ci-windows-${{ github.event.pull_request.number || github.sha }}";

/** A sharded Windows job needs the shard in its group, or its shards would queue behind each other. */
function windowsConcurrencyAccepted(job: WorkflowJob | undefined): boolean {
  const shards = job?.strategy?.matrix?.shard;
  const sharded = Array.isArray(shards) && shards.length > 0;
  const expected = sharded ? `${windowsGroup}-${"${{ matrix.shard }}"}` : windowsGroup;
  return job?.concurrency?.group === expected && job.concurrency["cancel-in-progress"] === false;
}

/** Each shard runs index/job-total of the files, so a matrix that skips, repeats or adds a value leaves files unrun. */
function windowsShardsComplete(job: WorkflowJob | undefined): boolean {
  const matrix = job?.strategy?.matrix;
  if (matrix === undefined) return true;
  const shards = matrix.shard;
  return Object.keys(matrix).length === 1 && Array.isArray(shards) && shards.length > 0 && shards.every((shard, position) => shard === position + 1);
}

function checkWindowsJob(job: WorkflowJob | undefined): void {
  if (!windowsConcurrencyAccepted(job)) throw new Error("Windows concurrency must queue each PR or push separately");
  if (!windowsShardsComplete(job)) throw new Error("Windows shards must be exactly 1 to N, so every test file runs in one shard");
}

function checkCoverageJob(job: WorkflowJob | undefined, targets: TimingTargets): void {
  const target = targets.prMinutes.coverage, setup = targets.setupMinutes.coverage;
  if (job === undefined) {
    if (target !== undefined || setup !== undefined) throw new Error("Coverage timing entries require the coverage job");
    return;
  }
  if (!validReportTiming(target, setup)) throw new Error("Invalid coverage time target or setup allowance");
  if (job.if !== "${{ !cancelled() && github.event_name == 'pull_request' && github.event.pull_request.draft == false && needs.route.result == 'success' }}") throw new Error("coverage must run only on ready pull requests after routing");
  if (job["runs-on"] !== "ubuntu-latest") throw new Error("coverage must run on ubuntu-latest");
  if (!Array.isArray(job.needs) || !isDeepStrictEqual(job.needs.toSorted(), ["build-test-cli", "build-test-rest", "build-test-sidecar", "route"])) throw new Error("coverage must need route and all three coverage producers");
  const timeout = job["timeout-minutes"];
  if (timeout === undefined || !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > target!) throw new Error("coverage timeout must fit its PR time target");
}

/** The upload to Test Engine may not decide a result, and only its job, which runs no test code, may ask for an identity token. */
function checkTestResults(workflow: { permissions?: Record<string, string>; jobs: Record<string, WorkflowJob> }): void {
  if (workflow.permissions?.["id-token"] !== undefined) throw new Error("CI may not give every job an identity token");
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name !== "test-results" && job.permissions?.["id-token"] !== undefined) throw new Error(`${name} runs code of the pull request and may not ask for an identity token`);
    const steps = (job.steps ?? []) as GuardrailStep[];
    if (name === "test-results" ? steps.some(isTestStep) : steps.some((step) => isTestStep(step) && "continue-on-error" in step)) throw new Error(`${name}: ${name === "test-results" ? "the upload job may not run tests" : "a test step decides its job's result, so it may not continue on error"}`);
  }
}

export function checkCiLayout(source: string, guardrailsSource?: string, targetsSource = readFileSync(targetsPath, "utf8")): void {
  checkTestTimeouts(source, targetsSource);
  const workflow = parse(source) as { permissions?: Record<string, string>; jobs: Record<string, WorkflowJob>; concurrency: { group: unknown; "cancel-in-progress": unknown }; on: { pull_request: Record<string, unknown> } & Record<string, unknown> };
  const expected = ["route", "build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "storybook", "checks", "windows", "macos", "ci-result", "platform-result"];
  expected.push(...REPORT_JOBS.filter((job) => Object.hasOwn(workflow.jobs, job)));
  if (JSON.stringify(Object.keys(workflow.jobs).sort()) !== JSON.stringify(expected.sort())) throw new Error("Unexpected CI jobs");
  checkCoverageJob(workflow.jobs.coverage, JSON.parse(targetsSource) as TimingTargets);
  for (const report of REPORT_JOBS) if (Object.values(workflow.jobs).some(({ needs }) => [needs ?? []].flat().includes(report))) throw new Error(`CI jobs must not depend on ${report}`);
  checkTestResults(workflow);
  const form = mainCiForm(workflow.on);
  checkMainCiForm(form, workflow.jobs);
  const draftSkipping = (status: string) => `\${{ ${status} && (${draftCondition(form)}) }}`;
  // GitHub lets a skipped required check pass, so ci-result may carry no second condition that could skip it (CAI-4120).
  // Both forms are accepted until ci.yml has the new one: always() keeps a cancelled run open until its result jobs ran (CAI-7812).
  for (const [job, needs, conditions] of [["ci-result", ["route", "build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "checks"], ["${{ always() }}", "${{ !cancelled() }}"]], ["platform-result", ["route", "windows", "macos"], [draftSkipping("always()"), draftSkipping("!cancelled()")]]] as const) {
    if (JSON.stringify(workflow.jobs[job]?.needs) !== JSON.stringify(needs)) throw new Error(`${job} must need exactly its result jobs`);
    if (!(conditions as readonly string[]).includes(workflow.jobs[job]?.if ?? "")) throw new Error(`${job} must run after failures, with exactly one of these conditions: ${conditions.join(" or ")}`);
  }
  if (workflow.concurrency["cancel-in-progress"] !== "${{ github.event_name == 'pull_request' }}") throw new Error("Main runs must not cancel each other");
  if (workflow.concurrency.group !== "ci-${{ github.event_name }}-${{ github.event.pull_request.number || github.sha }}") throw new Error("Main concurrency groups must include github.sha");
  checkWindowsJob(workflow.jobs.windows);
  if (!Array.isArray(workflow.on.pull_request.types) || !workflow.on.pull_request.types.includes("ready_for_review")) throw new Error("Ready PRs must start CI");
  if (workflow.on.pull_request.types.some((event: unknown) => event === "labeled" || event === "unlabeled")) throw new Error("Label events must not rerun heavy CI");
  if ("paths-ignore" in workflow.on.pull_request) throw new Error("Docs-only PRs must produce a result");
  if (source.includes("node scripts/run-guardrails.mts")) throw new Error("Guardrails must run separately from CI");
  if (guardrailsSource !== undefined) checkGuardrailsLayout(guardrailsSource);
}
export function checkGuardrailsLayout(source: string): void {
  const workflow = parse(source) as { on: { pull_request: Record<string, unknown> }; permissions: Record<string, string>; concurrency: { "cancel-in-progress": boolean }; jobs: Record<string, { if?: unknown; needs?: unknown; permissions?: Record<string, string>; steps: GuardrailStep[] }> };
  const trigger = workflow.on.pull_request;
  const required = ["opened", "synchronize", "reopened", "ready_for_review", "edited", "labeled", "unlabeled"];
  if (Object.keys(trigger).length !== 1 || !Array.isArray(trigger.types) || JSON.stringify((trigger.types as unknown[]).map(String).sort()) !== JSON.stringify(required.sort())) throw new Error("Guardrails must run for every PR event without filters");
  if (JSON.stringify(Object.keys(workflow.jobs)) !== JSON.stringify(["guardrails"])) throw new Error("Guardrails must have one independent check");
  const job = workflow.jobs.guardrails!;
  if (job.if !== "${{ github.event_name == 'push' || github.event.pull_request.draft == false }}" || job.needs !== undefined || job.steps.some((step) => "if" in step || "continue-on-error" in step)) throw new Error("Guardrails must not be conditional");
  for (const permission of ["contents", "issues", "pull-requests", "actions"]) if (workflow.permissions[permission] !== "read") throw new Error("Guardrails require explicit read permissions");
  if (Object.values(workflow.permissions).some((value) => value !== "read")) throw new Error("Guardrails workflow defaults must be read-only");
  if (job.permissions !== undefined && Object.values(job.permissions).some((permission) => permission !== "read")) throw new Error("Guardrails job permissions must be read-only");
  if (workflow.concurrency?.["cancel-in-progress"] !== false) throw new Error("Guardrails runs must finish without cancellation");
  const trusted = job.steps.find((step) => step.uses === "actions/checkout@v4" && step.with?.path === ".guardrails-base");
  if (trusted?.with?.ref !== "${{ steps.trusted-ref.outputs.result }}" || trusted.with["persist-credentials"] !== false) throw new Error("Guardrails must use a trusted base checkout");
  const runner = job.steps.find((step) => step.run === "node .guardrails-base/scripts/run-guardrails.mts");
  if (runner === undefined) throw new Error("Guardrails trusted runner is missing");
}
if (isMainModule(process.argv[1], import.meta.url)) {
  const started = process.hrtime.bigint();
  try {
    const targetsSource = readFileSync(targetsPath, "utf8");
    const event = process.env.GITHUB_EVENT_NAME;
    let changed: string[] = [];
    if (event === "pull_request") {
      changed = execFileSync("git", ["diff", "--no-renames", "--name-only", "-z", "HEAD^1", "HEAD", "--", targetsPath, nightlyPath], { encoding: "utf8", windowsHide: true }).split("\0");
      if (changed.includes(targetsPath)) {
        const previous = execFileSync("git", ["show", `HEAD^1:${targetsPath}`], { encoding: "utf8", windowsHide: true });
        checkTargetEdits(previous, targetsSource);
      }
    }
    checkCiLayout(readFileSync(".github/workflows/ci.yml", "utf8"), readFileSync(".github/workflows/guardrails.yml", "utf8"), targetsSource);
    if (nightlyLegCheckApplies(event, changed)) checkNightlyLegLimits(readFileSync(nightlyPath, "utf8"));
  } catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  await emitHelperRun("ci-layout.mts", started, Number(process.exitCode ?? 0), process.env);
}
