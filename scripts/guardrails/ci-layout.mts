#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import { parse } from "yaml";
import { emitHelperRun } from "../../packages/cli/src/command-telemetry.ts";
import { isMainModule } from "../main-module.mts";
import { QUEUE_BRANCH_PREFIX, QUEUE_REF_PREFIX } from "../ci-package-selection.mts";
import { DEFERRED_JOBS, QUICK_CHECK_STEPS, QUICK_RESULT_JOB, QUICK_TESTS_JOB } from "../ci-result.mts";
import { checkMergifyConfig, MERGIFY_CONFIG_PATH } from "./mergify-config.mts";

type GuardrailStep = { id?: string; name?: string; uses?: string; with?: Record<string, unknown>; run?: string; "timeout-minutes"?: number; "continue-on-error"?: unknown };
type TimingTargets = { prMinutes: Record<string, number>; setupMinutes: Record<string, number> };
const targetsPath = "ci/targets.json";
const QUEUE_GLOB = `${QUEUE_BRANCH_PREFIX}**`;
const QUEUE_PUSH = `github.event_name == 'push' && startsWith(github.ref, '${QUEUE_REF_PREFIX}')`;
const PR_CANCEL = "github.event_name == 'pull_request'";
const QUEUE_JOBS = [QUICK_TESTS_JOB, "queue-result"];
const QUEUE_NEEDS_EXCEPTIONS = new Set(["queue-result", "platform-result", "storybook", "coverage", "test-results"]);
const QUEUE_CHECKOUT = ".queue-main";
const BUNDLE_CHECKOUT = "bundle";
const QUICK_TEST_COMMAND = "node scripts/quick-tests.mts";
const READY = "(github.event_name != 'pull_request' || github.event.pull_request.draft == false)";
const ACTIONS_TOKEN = "${{ (needs.route.outputs.form == 'quick' || needs.route.outputs.form == 'queue' || (github.event_name == 'pull_request' && (vars.CI_PILOT == 'on' || needs.route.outputs.nightly_touched != '[]'))) && github.token || '' }}";
const QUEUE_RESULT_COMMAND = `node ../${QUEUE_CHECKOUT}/scripts/ci-result.mts --queue`;
const QUEUE_PUBLISH_COMMAND = `node ../${QUEUE_CHECKOUT}/scripts/queue-result.mts`;
const NEEDS_JSON = "${{ toJSON(needs) }}";
const QUICK_ONLY = "needs.route.outputs.form == 'quick'";
const FULL_ONLY = "needs.route.outputs.form != 'quick'";
const LEGACY_CI_GROUP = "ci-${{ github.event_name }}-${{ github.event.pull_request.number || github.sha }}";
const QUEUE_CI_GROUP = "ci-${{ " + QUEUE_PUSH + " && 'merge-queue' || format('{0}-{1}', github.event_name, github.event.pull_request.number || github.sha) }}";
const CANCEL_FOR_QUEUE = "${{ " + QUEUE_PUSH + " }}";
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

  const additions = Object.fromEntries(QUEUE_JOBS.map(job => [job, proposed.prMinutes?.[job]]));
  const setups = Object.fromEntries(QUEUE_JOBS.map(job => [job, proposed.setupMinutes?.[job]]));
  if (QUEUE_JOBS.every(job => {
    const target = additions[job], setup = setups[job];
    return !Object.hasOwn(previous.prMinutes, job) && !Object.hasOwn(previous.setupMinutes, job)
      && Number.isSafeInteger(target) && Number.isSafeInteger(setup) && setup! >= 0 && setup! < target!
      && target! <= (job === "queue-result" ? 5 : 15);
  }) && isDeepStrictEqual(proposed, { ...previous, prMinutes: { ...previous.prMinutes, ...additions }, setupMinutes: { ...previous.setupMinutes, ...setups } })) return;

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
  const testSteps = new Set(["Test and typecheck selected packages", "Web package tests", "PR browser checks with mocked networking", "Story tests", "Root script tests", "Test by package", "Web boundary red proofs", "Config guard red proof"]);
  const testCommand = /\b(?:pnpm|npm)\s+(?:(?:--filter(?:=|\s+)\S+|-F\s+\S+|-r|--recursive|--[^\s]+)\s+)*(?:run\s+)?test(?::[\w-]+)?(?:\s|$)|\bturbo\s+(?![^\n]*--dry)(?:run\s+)?(?:[\w:-]+\s+)*test\b|\bvitest\b|\bplaywright\s+test\b|\bnode\b[^\n]*--test(?:\s|=|$)|scripts\/ci-test-selection\.mts\s+--run|scripts\/package-task-report\.mts[^\n]*--task\s+test\b|scripts\/check-web-boundary-fixtures\.mts|scripts\/check-config-guard\.mts[^\n]*--prove-red/u;
  return step.id === "touched_nightly" || step.run === QUICK_TEST_COMMAND || testSteps.has(step.name ?? "") || testCommand.test(step.run ?? "");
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
const routedResultName = "${{ github.event_name == 'workflow_dispatch' && github.ref != 'refs/heads/main' && 'ci-result-off-main' || " +
  "needs.route.result == 'cancelled' && 'ci-result-cancelled' || " +
  "(github.event_name == 'pull_request' && github.event.pull_request.draft == false && needs.route.result == 'success' && needs.route.outputs.form == 'quick') && '" +
  QUICK_RESULT_JOB + "' || 'ci-result' }}";
const RESULT_JOBS = ["ci-result", "platform-result"];

function mainCiForm(on: Record<string, unknown>, queue: boolean): MainCiEvent {
  if (queue && isDeepStrictEqual(on.push, { branches: [QUEUE_GLOB] }) && on.workflow_dispatch === null &&
    Object.keys(on).length === 3) return "workflow_dispatch";
  if (queue) throw new Error("Queue CI must start on pull requests, dispatches and the Mergify queue branch");
  for (const event of Object.keys(MAIN_CI_FORMS) as MainCiEvent[]) {
    const others = Object.fromEntries(Object.entries(on).filter(([trigger]) => trigger !== "pull_request"));
    if (isDeepStrictEqual(others, MAIN_CI_FORMS[event].triggers)) return event;
  }
  throw new Error("CI must start on main by push or by workflow_dispatch, and by nothing else beside pull_request");
}

function checkMainCiForm(event: MainCiEvent, jobs: Record<string, WorkflowJob>, queue: boolean): void {
  const otherEvent: MainCiEvent = event === "push" ? "workflow_dispatch" : "push";
  const other = MAIN_CI_FORMS[otherEvent].mainCondition;
  for (const [name, job] of Object.entries(jobs)) {
    if (!queue && [job, ...(job.steps ?? [])].some((part) => part.if?.includes(other))) throw new Error(`${name} mixes the push and dispatch forms of CI`);
  }
  for (const name of RESULT_JOBS) {
    const expected = queue && name === "ci-result" ? routedResultName : event === "push" ? undefined : dispatchJobName(name);
    if (jobs[name]?.name !== expected) throw new Error(`${name} must ${expected === undefined ? "have no name" : `be named ${expected}`}`);
  }
}

type WorkflowJob = { name?: string; steps?: (GuardrailStep & { if?: string; env?: Record<string, unknown>; "continue-on-error"?: unknown; "working-directory"?: string })[]; "continue-on-error"?: unknown; permissions?: Record<string, string> | string; needs?: string | string[]; if?: string; "runs-on"?: string; "timeout-minutes"?: number | string; outputs?: Record<string, unknown>; concurrency?: { group?: string; "cancel-in-progress"?: boolean | string }; strategy?: { matrix?: Record<string, unknown> } };

const windowsGroup = "ci-windows-${{ github.event.pull_request.number || github.sha }}";

/** A sharded Windows job needs the shard in its group, or its shards would queue behind each other. */
function windowsConcurrencyAccepted(job: WorkflowJob | undefined, queue: boolean): boolean {
  const shards = job?.strategy?.matrix?.shard;
  const sharded = Array.isArray(shards) && shards.length > 0;
  const group = queue ? "ci-windows-${{ " + QUEUE_PUSH + " && 'merge-queue' || github.event.pull_request.number || github.sha }}" : windowsGroup;
  const expected = sharded ? group + "-${{ matrix.shard }}" : group;
  return job?.concurrency?.group === expected && job.concurrency["cancel-in-progress"] === (queue ? CANCEL_FOR_QUEUE : false);
}

/** Each shard runs index/job-total of the files, so a matrix that skips, repeats or adds a value leaves files unrun. */
function windowsShardsComplete(job: WorkflowJob | undefined): boolean {
  const matrix = job?.strategy?.matrix;
  if (matrix === undefined) return true;
  const shards = matrix.shard;
  return Object.keys(matrix).length === 1 && Array.isArray(shards) && shards.length > 0 && shards.every((shard, position) => shard === position + 1);
}

function checkWindowsJob(job: WorkflowJob | undefined, queue: boolean): void {
  if (!windowsConcurrencyAccepted(job, queue)) throw new Error("Windows concurrency must queue each PR or push separately");
  if (!windowsShardsComplete(job)) throw new Error("Windows shards must be exactly 1 to N, so every test file runs in one shard");
}

function checkCoverageJob(job: WorkflowJob | undefined, targets: TimingTargets, queue: boolean): void {
  const target = targets.prMinutes.coverage, setup = targets.setupMinutes.coverage;
  if (job === undefined) {
    if (queue) throw new Error("Quick CI requires an explicit coverage deferral");
    if (target !== undefined || setup !== undefined) throw new Error("Coverage timing entries require the coverage job");
    return;
  }
  if (!validReportTiming(target, setup)) throw new Error("Invalid coverage time target or setup allowance");
  if (job.if !== "${{ !cancelled() && github.event_name == 'pull_request' && github.event.pull_request.draft == false && needs.route.result == 'success'" + (queue ? ` && ${FULL_ONLY}` : "") + " }}") throw new Error("coverage must run only on ready pull requests after routing");
  if (job["runs-on"] !== "ubuntu-latest") throw new Error("coverage must run on ubuntu-latest");
  if (!Array.isArray(job.needs) || !isDeepStrictEqual(job.needs.toSorted(), ["build-test-cli", "build-test-rest", "build-test-sidecar", "route"])) throw new Error("coverage must need route and all three coverage producers");
  const timeout = job["timeout-minutes"];
  if (typeof timeout !== "number" || !Number.isSafeInteger(timeout) || timeout <= 0 || timeout > target!) throw new Error("coverage timeout must fit its PR time target");
}

const TEST_RESULTS_ACTIONS = new Set(["actions/download-artifact@v4", "actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093", "Mergifyio/setup-cli@09c0dfea9eb887ea5c3fb36f0c13d42332828598"]);

function grantsIdentity(permissions: unknown): boolean {
  return permissions === "write-all" || (typeof permissions === "object" && permissions !== null && "id-token" in permissions);
}

function checkUploadJob(job: WorkflowJob): void {
  if ("name" in job) throw new Error("test-results may not set a name");
  if ("uses" in job || "container" in job || "services" in job) throw new Error("test-results may not call a workflow or use containers or services");
  for (const step of job.steps ?? []) {
    if (isTestStep(step)) throw new Error("test-results may not run tests");
    if (step.uses !== undefined && (!TEST_RESULTS_ACTIONS.has(step.uses) || step.run !== undefined)) throw new Error("test-results has an unapproved action");
    if (step.run !== undefined && /\b(?:node|pnpm|npm|npx)\b|(?:scripts|packages)[/\\]/u.test(step.run)) throw new Error("test-results may not run repository code");
  }
}

function checkTestResults(workflow: { permissions?: unknown; jobs: Record<string, WorkflowJob> }): void {
  if (grantsIdentity(workflow.permissions)) throw new Error("CI may not give every job an identity token");
  for (const [name, job] of Object.entries(workflow.jobs)) {
    if (name === "test-results") {
      checkUploadJob(job);
      continue;
    }
    if (grantsIdentity(job.permissions)) throw new Error(`${name} runs code of the pull request and may not ask for an identity token`);
    const tests = (job.steps ?? []).filter(isTestStep);
    if (job["continue-on-error"] !== undefined && tests.length > 0) throw new Error(`${name}: a test job may not continue on error`);
    if (tests.some(step => "continue-on-error" in step)) throw new Error(`${name}: a test step may not continue on error`);
  }
}

const QUICK_CHECK_COMMANDS = ["pnpm config:guard", "pnpm depcruise:baseline", "pnpm knip:baseline", "pnpm depcruise:cross-package"];

/** The quick checks save runner time only when they run in route, once, and every other job stays off while route is red. */
function checkQuickChecks(jobs: Record<string, WorkflowJob>): void {
  for (const command of QUICK_CHECK_COMMANDS) {
    const places = Object.entries(jobs).flatMap(([name, job]) => (job.steps ?? []).filter((step) => step.run?.split("\n").includes(command)).map((step) => ({ name, step })));
    if (places.length !== 1 || places[0]!.name !== "route" || "continue-on-error" in places[0]!.step) throw new Error(`${command} must run once, in route, and fail it`);
  }
  for (const [name, job] of Object.entries(jobs)) {
    if (name !== "route" && !RESULT_JOBS.includes(name) && name !== "queue-result" && !job.if?.includes("&& needs.route.result == 'success'")) throw new Error(`${name} must stay off when route is red`);
  }
}

function checkResultCommand(job: WorkflowJob | undefined, command: string, index = -1): void {
  const verdict = job?.steps?.at(index);
  if (job?.["continue-on-error"] !== undefined || verdict?.run !== command || verdict.if !== undefined ||
    verdict["continue-on-error"] !== undefined || verdict.env?.CI_NEEDS !== NEEDS_JSON) throw new Error(`CI must run ${command} as its final verdict`);
}

function checkQueuePublisher(result: WorkflowJob): void {
  checkResultCommand(result, QUEUE_RESULT_COMMAND, -2);
  const final = result.steps?.at(-1);
  if (final?.run !== QUEUE_PUBLISH_COMMAND || final.if !== undefined || final["continue-on-error"] !== undefined ||
    final["working-directory"] !== BUNDLE_CHECKOUT || result.steps?.at(-2)?.["working-directory"] !== BUNDLE_CHECKOUT ||
    final.env?.CI_ACTIONS_TOKEN !== "${{ github.token }}" || final.env.CI_QUEUE_BASE !== "${{ needs.route.outputs.base }}") {
    throw new Error("The queue must publish tested PR checks only after its verdict");
  }
  const steps = result.steps ?? [];
  if (steps.length !== 5 || steps[2]?.uses !== "actions/setup-node@v4" ||
    steps.slice(0, 3).some(step => step.if !== undefined || step["continue-on-error"] !== undefined || step.run !== undefined) ||
    !steps.slice(0, 2).every(step => step.uses === "actions/checkout@v4") ||
    !isDeepStrictEqual(steps.slice(0, 2).map(step => step.with), [
      { path: BUNDLE_CHECKOUT, "fetch-depth": 0, "persist-credentials": false },
      { ref: "refs/heads/main", path: QUEUE_CHECKOUT, "persist-credentials": false },
    ])) throw new Error("The queue must read the full bundle history and use the publisher from main");
}

function checkQueueJobs(jobs: Record<string, WorkflowJob>): void {
  const result = jobs["queue-result"];
  const required = Object.keys(jobs).filter(job => !QUEUE_NEEDS_EXCEPTIONS.has(job)).sort();
  if (result?.if !== "${{ !cancelled() && github.event_name == 'push' }}" ||
    result.name !== "${{ " + QUEUE_PUSH + " && 'queue-result' || 'queue-result-off-queue' }}" ||
    !Array.isArray(result.needs) || !isDeepStrictEqual(result.needs.toSorted(), required)) {
    throw new Error("queue-result must use its reserved name only on a queue push and need all of its result jobs");
  }
  if (!isDeepStrictEqual(result.permissions, { contents: "read", checks: "write" }) ||
    Object.entries(jobs).some(([job, definition]) => job !== "queue-result" &&
      (definition.permissions === "write-all" || (typeof definition.permissions === "object" && definition.permissions.checks === "write")))) {
    throw new Error("Only queue-result can write check runs");
  }
  checkQueuePublisher(result);
  checkResultCommand(jobs["ci-result"], "node scripts/ci-result.mts --routed");
  checkResultCommand(jobs["platform-result"], "node scripts/ci-result.mts --platforms --routed");
  checkBundleRouting(jobs);
  const quick = jobs[QUICK_TESTS_JOB];
  const touched = quick?.steps?.find(step => step.run === QUICK_TEST_COMMAND);
  if (quick?.needs !== "route" || quick["runs-on"] !== "ubuntu-latest" || quick["continue-on-error"] !== undefined ||
    quick.if !== `\${{ !cancelled() && needs.route.result == 'success' && ${READY} && ${QUICK_ONLY} }}` ||
    !touched || touched.if !== undefined || touched["continue-on-error"] !== undefined ||
    touched.env?.CI_QUICK_FILES !== "${{ needs.route.outputs.quick_files }}" || touched.env.CI_SELECTION !== "${{ needs.route.outputs.quick_selection }}" ||
    touched.env.CI_QUICK_NIGHTLY !== "${{ needs.route.outputs.nightly_touched }}") {
    throw new Error("quick-tests must run the touched tests only in quick CI");
  }
  for (const name of ["build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "windows", "macos", "storybook"]) {
    if (!jobs[name]?.if?.includes(` && ${FULL_ONLY} && `)) throw new Error(`${name} must defer to the queue in quick CI`);
  }
  if (!isDeepStrictEqual(jobs.macos?.strategy?.matrix, { shard: [1, 2, 3, 4, 5, 6] })) throw new Error("macOS queue CI must run shards 1 to 6");
}

function checkBundleRouting(jobs: Record<string, WorkflowJob>): void {
  const route = jobs.route!;
  const selection = route.steps?.find(step => step.id === "selection");
  const scanner = route.steps?.find(step => step.name === "Install the import scanner");
  if (scanner?.if !== "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}" ||
    !/^npm install --no-save --no-package-lock --ignore-scripts --prefix "\$RUNNER_TEMP\/selector" typescript@\d+\.\d+\.\d+$/u.test(scanner.run ?? "") ||
    scanner["continue-on-error"] !== undefined || selection?.run !== "node scripts/ci-package-selection.mts --merge-queue" || selection.if !== undefined ||
    selection.env?.MERGE_QUEUE !== "${{ vars.MERGE_QUEUE }}" ||
    selection.env.CAIRN_SELECTOR_TYPESCRIPT !== "${{ format('{0}/selector/node_modules/typescript/lib/typescript.js', runner.temp) }}") {
    throw new Error("CI must install and use the import scanner on queue pushes");
  }
  const selectionOutputs = DEFERRED_JOBS.flatMap(([, reason, selected]) => selected === undefined ? [reason] : [reason, selected]);
  for (const key of ["form", "base", "nightly_touched", "quick_selection", "quick_files", "docs_only", ...selectionOutputs]) {
    if (route.outputs?.[key] !== `\${{ steps.selection.outputs.${key} }}`) throw new Error(`Route must publish its ${key} selection`);
  }
  const quickChecksOutput = JSON.stringify(Object.fromEntries(Object.entries(QUICK_CHECK_STEPS).map(([name, step]) => [name, `\${{ steps.${step}.outcome }}`])));
  if (route.outputs?.quick_checks !== quickChecksOutput) throw new Error("Route must publish its quick_checks outcomes");
  if (jobs["ci-result"]?.steps?.at(-1)?.env?.CI_ACTIONS_TOKEN !== ACTIONS_TOKEN) throw new Error("The CI result must read touched nightly steps on queue pushes");
  for (const platform of ["windows", "macos"]) {
    if (jobs[platform]?.if !== `\${{ !cancelled() && needs.route.result == 'success' && ${FULL_ONLY} && ${READY} && (github.event_name == 'pull_request' || needs.route.outputs.form == 'queue') && needs.route.outputs.${platform} == 'true' }}`) {
      throw new Error(`${platform} must run when selected on the queue and on full pull requests`);
    }
  }
}

function checkQueueBudget(jobs: Record<string, WorkflowJob>, checksTimeout: number): void {
  const budget = (job: string): number => {
    const timeout = jobs[job]?.["timeout-minutes"];
    if (typeof timeout === "number" && Number.isSafeInteger(timeout) && timeout > 0) return timeout;
    if (job === "ci-result" && typeof timeout === "string") {
      const choices = [...timeout.matchAll(/&& ([1-9]\d*)(?= \|\|)|\|\| ([1-9]\d*) \}\}/gu)].map(match => Number(match[1] ?? match[2]));
      if (choices.length === 3 && choices.every(Number.isSafeInteger)) return Math.max(...choices);
    }
    throw new Error(`${job} must have a readable queue CI time limit`);
  };
  const stages = new Set(["route", "ci-result", QUICK_TESTS_JOB]);
  const longest = Math.max(...Object.keys(jobs).filter(job => !stages.has(job) && !QUEUE_NEEDS_EXCEPTIONS.has(job)).map(budget));
  const required = budget("route") + longest + budget("ci-result") + budget("queue-result");
  if (checksTimeout <= required) throw new Error(`Mergify checks_timeout must exceed ${required} minutes (route, longest suite and result jobs)`);
}

function checkCiConcurrency(concurrency: { group: unknown; "cancel-in-progress": unknown }, queue: boolean): void {
  const cancellation = queue ? `${PR_CANCEL} || (${QUEUE_PUSH})` : PR_CANCEL;
  if (concurrency["cancel-in-progress"] !== "${{ " + cancellation + " }}") throw new Error("Only pull requests and superseded queue runs may be cancelled");
  if (concurrency.group !== (queue ? QUEUE_CI_GROUP : LEGACY_CI_GROUP)) throw new Error("CI must group queue runs together and keep the existing groups for all other events");
}

export function checkCiLayout(source: string, guardrailsSource?: string, targetsSource = readFileSync(targetsPath, "utf8"), mergifySource?: string): void {
  checkTestTimeouts(source, targetsSource);
  const workflow = parse(source) as { jobs: Record<string, WorkflowJob>; concurrency: { group: unknown; "cancel-in-progress": unknown }; permissions?: unknown; on: { pull_request: Record<string, unknown> } & Record<string, unknown> };
  const queue = Object.hasOwn(workflow.jobs, "queue-result");
  const expected = ["route", "build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "storybook", "checks", "windows", "macos", "ci-result", "platform-result"];
  if (queue) expected.push(...QUEUE_JOBS);
  expected.push(...REPORT_JOBS.filter(job => Object.hasOwn(workflow.jobs, job)));
  if (JSON.stringify(Object.keys(workflow.jobs).sort()) !== JSON.stringify(expected.sort())) throw new Error("Unexpected CI jobs");
  checkCoverageJob(workflow.jobs.coverage, JSON.parse(targetsSource) as TimingTargets, queue);
  for (const report of REPORT_JOBS) if (Object.values(workflow.jobs).some(({ needs }) => [needs ?? []].flat().includes(report))) throw new Error(`CI jobs must not depend on ${report}`);
  checkTestResults(workflow);
  const form = mainCiForm(workflow.on, queue);
  checkMainCiForm(form, workflow.jobs, queue);
  const ciNeeds = ["route", "build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "checks"];
  const platformNeeds = ["route", "windows", "macos"];
  if (queue) {
    if (!isDeepStrictEqual(workflow.permissions, { contents: "read" })) throw new Error("Queue CI must have read-only workflow defaults");
    ciNeeds.push(QUICK_TESTS_JOB);
    checkQueueJobs(workflow.jobs);
    checkQueueBudget(workflow.jobs, checkMergifyConfig(mergifySource ?? readFileSync(MERGIFY_CONFIG_PATH, "utf8")));
  }
  const draftSkipping = (status: string) => `\${{ ${status} && (${draftCondition(form)}) }}`;
  // GitHub lets a skipped required check pass, so ci-result may carry no second condition that could skip it (CAI-4120).
  // Both forms are accepted until ci.yml has the new one: always() keeps a cancelled run open until its result jobs ran (CAI-7812).
  for (const [job, needs, conditions] of [["ci-result", ciNeeds, queue ? ["${{ !cancelled() }}"] : ["${{ always() }}", "${{ !cancelled() }}"]], ["platform-result", platformNeeds, queue ? [draftSkipping("!cancelled()")] : [draftSkipping("always()"), draftSkipping("!cancelled()")]]] as const) {
    if (JSON.stringify(workflow.jobs[job]?.needs) !== JSON.stringify(needs)) throw new Error(`${job} must need exactly its result jobs`);
    if (!(conditions as readonly string[]).includes(workflow.jobs[job]?.if ?? "")) throw new Error(`${job} must run after failures, with exactly one of these conditions: ${conditions.join(" or ")}`);
  }
  checkCiConcurrency(workflow.concurrency, queue);
  checkWindowsJob(workflow.jobs.windows, queue);
  checkQuickChecks(workflow.jobs);
  if (!Array.isArray(workflow.on.pull_request.types) || !workflow.on.pull_request.types.includes("ready_for_review")) throw new Error("Ready PRs must start CI");
  if (workflow.on.pull_request.types.some((event: unknown) => event === "labeled" || event === "unlabeled")) throw new Error("Label events must not rerun heavy CI");
  if ("paths-ignore" in workflow.on.pull_request) throw new Error("Docs-only PRs must produce a result");
  if (source.includes("node scripts/run-guardrails.mts")) throw new Error("Guardrails must run separately from CI");
  if (guardrailsSource !== undefined) checkGuardrailsLayout(guardrailsSource, queue);
}
export function checkGuardrailsLayout(source: string, queue?: boolean): void {
  const workflow = parse(source) as { on: { pull_request: Record<string, unknown>; push?: unknown }; permissions: Record<string, string>; concurrency: { "cancel-in-progress": boolean }; jobs: Record<string, { if?: unknown; needs?: unknown; permissions?: Record<string, string>; steps: GuardrailStep[] }> };
  const branches = { branches: ["main", QUEUE_GLOB] };
  if (Object.keys(workflow.on).length !== 2 || !(queue !== false && isDeepStrictEqual(workflow.on.push, branches)) &&
    !(queue !== true && isDeepStrictEqual(workflow.on.push, { branches: ["main"] }))) throw new Error("Guardrails must start on main and on the queue when CI does");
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
    process.stdout.write("CI layout and Guardrails triggers passed\n");
  } catch (error) { process.stderr.write(`${String(error)}\n`); process.exitCode = 1; }
  await emitHelperRun("ci-layout.mts", started, Number(process.exitCode ?? 0), process.env);
}
