import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { machineNotTested, machineReady, missingWorkflowInputs, routeMachines } from "../packages/journeys/support/install-preflight.mts";
import { installStages, reduceInstall, type InstallMachine } from "../packages/journeys/support/install-stage-receipts.mts";
import { tmpdir } from "node:os";
import { MAC_HOST_PAIR, PAIR_JOBS, PAIR_STEPS, pairReadiness, pairStepStatus, requirePairDeadline } from "../packages/journeys/support/install-pair.mts";
import { WINDOWS_MEMBER_FINISH_CEILING_MS } from "../packages/journeys/support/install-windows-member.mts";
import { actionlintArgs, changedTargets, checkRoute, lintSelection, lintTargets, readInstallWorkflow, verifyRoutes, type WorkflowJob } from "../ci/install-route-jobs.mts";
import { compatibilitySummary } from "../ci/install-compatibility-result.mts";
import { evaluateCondition, evaluateExpression, evaluateJob } from "../ci/install-workflow-expressions.mts";
import { inputRows } from "./install-workflow-inputs.mts";
import { join } from "node:path";
import { test } from "node:test";
import { runInNewContext } from "node:vm";
import { parse } from "yaml";
import {   selectPlatforms } from "./ci-package-selection.mts";
import { checkCiResult } from "./ci-result.mts";
import { requestedParts, REST_PARTS, turboRuns } from "./ci-test-selection.mts";
import { parseNightlyEntries, readNightlyEntries, selectTestFiles } from "./ci-nightly-selection.mts";
import {   shouldRunNightly } from "./ci-nightly-run.mts";
import { packageTestOptions, readTestConcurrency, readTestTimeout } from "./run-package-tests.mts";
import coreConfig from "../packages/core/vitest.config.ts";
import corpusConfig from "../packages/corpus-core/vitest.config.ts";
import evalConfig from "../packages/corpus-core/eval/vitest.config.ts";
import mcpConfig from "../packages/mcp/vitest.config.ts";
type Step = Readonly<{
  "timeout-minutes"?: number;
  env?: Readonly<Record<string, string>>;
  if?: string; id?: string; name?: string; run?: string; uses?: string;
  "continue-on-error"?: boolean | string;
  with?: Readonly<Record<string, string | boolean>>;
}>;
type Job = Readonly<WorkflowJob & {
  "timeout-minutes"?: number;
  concurrency?: { group: string; "cancel-in-progress": boolean };
  env?: Readonly<Record<string, string>>;
  "continue-on-error"?: boolean;
  environment?: string;
  permissions?: Readonly<Record<string, string>>;
  "runs-on"?: string;
  strategy?: Readonly<{ "fail-fast"?: boolean; matrix?: Readonly<Record<string, unknown>> }>;
  steps: readonly Step[];
}>;
type Workflow = Readonly<{ "run-name"?: string; concurrency: { group: string; "cancel-in-progress": boolean; queue?: string }; env: Record<string, string>; jobs: Record<string, Job>; on: { pull_request?: unknown; schedule: { cron: string }[]; workflow_dispatch: { inputs: Record<string, unknown> }; workflow_call?: { outputs: Record<string, { value: string }> } } }>;
const workflowRoot = process.env.CI_RUNNER_WORKFLOW_DIR ?? join(process.cwd(), ".github", "workflows");
async function readWorkflow(name: string): Promise<{ source: string; workflow: Workflow }> {
  const source = await readFile(join(workflowRoot, name), "utf8");
  const workflow = parse(source) as Workflow;
  assert.ok(workflow.jobs, `${name} must define jobs`);
  return { source, workflow };
}

for (const [filename, id] of [["ci.yml", "windows"], ["nightly.yml", "windows-legs"]] as const) {
  void test(`${filename} runs eligible Windows jobs on windows-latest`, async () => {
    const { workflow: { jobs } } = await readWorkflow(filename);
    const windows = jobs[id]!;
    assert.equal(windows["runs-on"], "windows-latest");
    const enabledContext = {
      github: { event_name: "pull_request", event: { pull_request: { draft: false } } },
      inputs: {},
      vars: { CI_RUNNER: "ubicloud" },
      needs: { route: { result: "success", outputs: { windows: "true" } }, select: { outputs: { run: "true" } } },
    };
    assert.equal(evaluateJob(windows, enabledContext), true);
    const skippedContext = {
      ...enabledContext,
      needs: { route: { result: "success", outputs: { windows: "false" } }, select: { outputs: { run: "false" } } },
    };
    assert.equal(evaluateJob(windows, skippedContext), false);
  });
}

void test("Windows CI gives ordinary and touched nightly-only tests independent steps and shared reporting", async () => {
  const { workflow: { jobs } } = await readWorkflow("ci.yml");
  const windows = jobs.windows!;
  const { steps } = windows;
  const ordinary = steps.find(step => step.id === "tests");
  const nightly = steps.find(step => step.id === "touched_nightly");
  const progress = steps.find(step => step.id === "progress");
  const telemetry = steps.find(step => step.name === "Send test file durations to Grafana");
  assert.ok(ordinary && nightly && progress && telemetry);
  assert.equal(windows.env?.CAIRN_TOUCHED_NIGHTLY_TESTS, undefined);
  assert.equal(ordinary.env?.CAIRN_TOUCHED_NIGHTLY_TESTS, undefined);
  assert.equal(ordinary["timeout-minutes"], 12);
  assert.match(ordinary.run!, /--task test .*--ceiling-minutes 11 --budget-minutes 11\b/u);
  assert.equal(ordinary.env?.CAIRN_TEST_SHARD, "${{ matrix.shard }}/${{ strategy.job-total }}");
  assert.deepEqual(windows.strategy, { "fail-fast": false, matrix: { shard: [1, 2, 3, 4, 5, 6] } });
  assert.equal(nightly["timeout-minutes"], 45);
  assert.match(nightly.run!, /--touched-nightly-only --budget-minutes 44\b/u);
  const route = "${{ needs.route.outputs.nightly_touched }}";
  assert.equal(nightly.env?.CAIRN_TOUCHED_NIGHTLY_TESTS, route);
  assert.equal(progress.env?.CAIRN_TOUCHED_NIGHTLY_TESTS, "${{ matrix.shard == 1 && needs.route.outputs.nightly_touched || '[]' }}");
  assert.equal(progress.if, "always()");
  assert.equal(telemetry.if, "always()");
  assert.equal(telemetry.run, "node scripts/test-file-telemetry.mts");
  assert.ok(steps.indexOf(ordinary) < steps.indexOf(nightly) && steps.indexOf(nightly) < steps.indexOf(progress) && steps.indexOf(progress) < steps.indexOf(telemetry));
});

void test("Windows results require both test steps to pass when the route selected nightly-only files", async () => {
  const { workflow: { jobs } } = await readWorkflow("ci.yml");
  const ordinary = jobs.windows!.steps.find(step => step.id === "tests");
  const nightly = jobs.windows!.steps.find(step => step.id === "touched_nightly");
  const results = jobs.windows!.steps.find(step => step.name === "Windows results");
  assert.ok(ordinary && nightly && results);
  assert.equal(results.if, "always()");
  assert.match(results.run!, /\$env:TESTS\b/u);
  assert.match(results.run!, /\$env:TOUCHED_NIGHTLY_OK -ne 'true'/u);
  // Linux CI typechecks on the PR and on every push to main, so no Windows shard repeats it.
  assert.doesNotMatch(JSON.stringify(jobs.windows!.steps), /typecheck/iu);
  const progress = jobs.windows!.steps.find(step => step.id === "progress");
  assert.ok(progress);
  const cases = [1, 2].flatMap(shard => ["", "[]", '["packages/cli/test/admit.test.mts"]'].flatMap(nightly_touched =>
    ["success", "failure", "cancelled", "skipped"].map(outcome => ({ shard, nightly_touched, outcome }))));
  for (const { shard, nightly_touched, outcome } of cases) {
    const hasFiles = nightly_touched.startsWith('["') && shard === 1;
    const context = { matrix: { shard }, needs: { route: { outputs: { nightly_touched } } }, steps: { build: { outcome: "success" }, tests: { outcome: "failure" }, touched_nightly: { outcome } } };
    assert.equal(evaluateCondition(ordinary.if, context), true);
    assert.equal(evaluateCondition(nightly.if, context), hasFiles);
    assert.equal(evaluateCondition(nightly.if, context, { cancelled: true }), false);
    assert.equal(evaluateExpression(progress.env?.CAIRN_TOUCHED_NIGHTLY_TESTS, context), shard === 1 && nightly_touched !== "" ? nightly_touched : "[]");
    assert.equal(evaluateExpression(results.env?.TESTS, context), "failure");
    assert.equal(evaluateExpression(results.env?.TOUCHED_NIGHTLY_OK, context), outcome === (hasFiles ? "success" : "skipped"));
    context.steps.build.outcome = "failure";
    assert.equal(evaluateCondition(nightly.if, context), false);
  }
});
// Public repository security lock: PR workflows must use only GitHub-hosted runners and no workflow may use Ubicloud.
const ALLOWED_PR_RUNNERS = new Set(["ubuntu-latest", "windows-latest", "macos-latest"]);
const UBICLOUD_RUNNER_PATTERN = /\bubicloud-[a-z0-9-]+/giu;
const FORBIDDEN_PR_TRIGGER_PATTERN = /\b(?:pull_request_target|issue_comment)\b/u;
const SELF_HOSTED_PATTERN = /\bself-hosted\b/u;
const replicaRunnerLabels = new Map([["windows", ["self-hosted", "Windows", "cairn-windows-install-guest"]], ["windows-guest", ["self-hosted", "Windows", "replica"]], ["macos-guest", ["self-hosted", "replica", "macOS"]],
  ["macos-member", ["self-hosted", "replica", "macOS"]], ["windows-approve-macos-member", ["self-hosted", "Windows", "cairn-windows-install-guest"]]]);
const memberRunnerLabels = new Map([["windows-member-guest-reset", ["self-hosted", "Windows", "replica"]], ["windows-member-guest-restore", ["self-hosted", "Windows", "replica"]]]);
const expectedReplicaLabels = (workflow: string, job: string) => workflow === "install-runs.yml" && ["windows-release", "windows-harness"].includes(job) || workflow === "install-windows.yml" && job === "windows-product-release" ? replicaRunnerLabels.get("windows-guest") : workflow === "installed-product.yml" && ["macos", "mac-pair", "macos-reinstall", "macos-previous-release"].includes(job) ? replicaRunnerLabels.get("macos-guest") : workflow === "install-windows-member.yml" ? memberRunnerLabels.get(job)
  : workflow === "nightly.yml" && job === "windows-restart" ? replicaRunnerLabels.get("windows-guest") : ["install-runs.yml", "install-windows.yml"].includes(workflow) && /^(?:windows-(?:install|uninstall)|windows-guest-(?:reset|save)|macos-guest|macos-member|windows-approve-macos-member)$/u.test(job)
    ? replicaRunnerLabels.get(job.replace(/-(?:install|uninstall|reset|save)$/u, "")) : undefined;
function assertWindowsEvidenceBeforeStop(job: Job, role: "host" | "member"): void {
  const stopIndex = job.steps.findIndex(step => step.run?.includes("windows stop"));
  const downloadIndex = job.steps.findIndex(step => step.uses === "actions/download-artifact@v4");
  assert.ok(downloadIndex >= 0 && downloadIndex < stopIndex);
  const teardown = job.steps[stopIndex]!;
  assert.equal(teardown.if, "always()");
  const script = teardown.run!;
  const copy = script.indexOf(`install-windows-evidence-export.mjs" ${role}`);
  const resume = script.indexOf(` maintenance ${role} restore`);
  assert.ok(copy >= 0 && copy < resume && resume < script.indexOf("windows stop"));
  assert.ok(script.includes("$config.vm -isnot [string]") && script.indexOf("ConvertFrom-Json -ErrorAction Stop") < script.indexOf("windows stop"));
  const reset = script.indexOf("windows reset");
  if (role === "member") assert.ok(reset > script.indexOf("windows stop"));
}

function windowsConditions(phase: string, stages: readonly string[]): (string | undefined)[] {
  const uninstall = new Map<string, string | undefined>(stages.map(stage => [stage, "${{ always() && steps.readiness.outputs.ready == 'true' }}"]));
  uninstall.set("uninstall", "${{ always() && steps.readiness.outputs.ready == 'true' && steps.install-started.outputs.started == 'true' }}");
  uninstall.set("uninstall-evidence", "${{ always() && inputs.product-pair == false && steps.readiness.outputs.ready == 'true' }}");
  uninstall.set("verify", "${{ always() && steps.install-started.outputs.started == 'true' }}");
  uninstall.set("release-cloud", "${{ always() && steps.readiness.outputs.ready == 'true' && inputs.machines == 'cloud' }}");
  uninstall.set("check-signins", "${{ always() && (steps.readiness.outputs.ready == 'true' || needs.windows-install.outputs.install-attempt == '' && needs.windows-guest-reset.result == 'success') }}");
  uninstall.set("revoke-evidence", "${{ always() && inputs.macos-member && steps.readiness.outputs.ready == 'true' }}");
  const install = new Map<string, string | undefined>(stages.map(stage => [stage, "${{ steps.inventory.outputs.ready == 'true' }}"]));
  install.set("inventory", "${{ inputs.macos-member && steps.release.outcome == 'success' || !inputs.macos-member && steps.readiness.outputs.ready == 'true' }}");
  install.set("clear-access", "${{ !inputs.files-install && steps.save.outcome == 'success' }}");
  install.set("install", "${{ steps.clear-access.outcome == 'success' }}");
  install.set("health", "${{ env.CAIRN_WINDOWS_REQUIRED_HEALTH == 'true' && steps.install.outcome == 'success' }}");
  install.set("files-install", "${{ inputs.files-install && steps.readiness.outputs.ready == 'true' && steps.save.outcome == 'success' }}");
  install.set("signins", "${{ !cancelled() && (env.CAIRN_PRODUCT_CHECKS == 'true' || inputs.reinstall) && steps.install.outcome == 'success' }}");
  install.set("access", "${{ !cancelled() && steps.browser-dependency.outcome == 'success' }}");
  install.set("browser", "${{ !cancelled() && steps.access.outcome == 'success' && steps.signins.outcome == 'success' }}");
  for (const stage of ["machine-check", "journey"]) install.set(stage, "${{ !cancelled() && env.CAIRN_PRODUCT_CHECKS == 'true' && steps.signins.outcome == 'success' }}");
  install.set("reinstall", "${{ !cancelled() && inputs.reinstall && steps.signins.outcome == 'success' }}");
  install.set("machine-check-reinstall", "${{ !cancelled() && steps.reinstall.outcome == 'success' }}");
  const conditions = phase === "install" ? install : uninstall;
  return stages.map(stage => conditions.get(stage));
}

void test("Windows cleanup distinguishes skipped installers from later failures", async () => {
  const { workflow: { jobs } } = await readWorkflow("install-windows.yml");
  const install = jobs["windows-install"]!;
  const readiness = install.steps.find(step => step.id === "readiness");
  assert.deepEqual([readiness?.env?.CAIRN_WINDOWS_IMAGE_RECORD, readiness?.env?.CAIRN_WINDOWS_READINESS_MACHINE, readiness?.["continue-on-error"]],
    ["${{ inputs.image-record }}", "${{ inputs.receipt-machine }}", undefined]);
  const installer = install.steps.find(step => step.run === 'node "$env:RUNNER_TEMP\\cairn-drivers\\install-windows.mjs" install');
  assert.ok(installer?.id, "The Windows installer step needs an ID");
  assert.equal(install.outputs?.["install-outcome"], `\${{ inputs.files-install && steps.files-install.outcome || steps.${installer.id}.outcome }}`);
  const uninstall = jobs["windows-uninstall"]!;
  for (const failed of ["install", "health"]) for (const machines of ["home", "cloud"]) {
    const needs = { "windows-install": { result: "failure", outputs: { "install-attempt": "1" } }, "windows-uninstall": { result: "failure" },
      "windows-guest-reset": { result: machines === "cloud" ? "skipped" : "success" } };
    const steps = { [failed]: { outcome: "failure" }, readiness: { outputs: { ready: "true" } }, "install-started": { outputs: { started: "true" } } };
    const context = { inputs: { machines }, needs, steps };
    const cleanup = (id: string) => evaluateCondition(uninstall.steps.find(step => step.id === id)?.if, context, { needs: ["windows-install"] });
    assert.deepEqual([evaluateJob(uninstall, context), cleanup("uninstall"), cleanup("verify"), cleanup("release"),
      evaluateJob(jobs["windows-guest-save"], context)], [true, true, true, machines === "cloud", machines === "home"], failed);
  }
  assert.equal(uninstall.steps.find(step => step.run?.endsWith(" restore"))?.if, "${{ always() && steps.readiness.outputs.ready == 'true' }}");
  const capture = uninstall.steps.find(step => step.run?.endsWith(" revoke-evidence"));
  assert.deepEqual([capture?.env?.CAIRN_MEMBER_MACHINE, ...[false, true].map(pair => evaluateExpression(capture?.["continue-on-error"] as string, { inputs: { "product-pair": pair } }))], ["${{ vars.NIGHTLY_MAC_MEMBER_MACHINE || '' }}", true, false]);
});

void test("Windows Install keeps health independent of the browser", async () => {
  const { workflow: install } = await readWorkflow("install-runs.yml");
  const { workflow: { jobs } } = await readWorkflow("install-windows.yml");
  const { steps, env } = jobs["windows-install"]!;
  const call = (install.jobs.windows as Job & { with: Record<string, string> }).with;
  for (const [event_name, slot] of [["schedule", ""], ["workflow_dispatch", "2026-11-26"]]) {
    const inputs = Object.fromEntries(Object.entries(call).map(([key, expression]) => [key, typeof expression !== "string" || !expression.startsWith("${{") ? expression : evaluateExpression(expression,
      { github: { event_name }, inputs: { slot }, vars: {}, needs: {} })]));
    const context = { inputs, env: Object.fromEntries(["CAIRN_WINDOWS_REQUIRED_HEALTH", "CAIRN_PRODUCT_CHECKS"]
      .map(key => [key, String(evaluateExpression(env![key], { inputs }) === true)])),
      steps: { install: { outcome: "success" }, signins: { outcome: "skipped" }, "receipt-selection": { outputs: { machine: "" } } } };
    const gates = ["health", "browser-dependency", "machine-check", "journey", "reinstall"];
    const enabled = (id: string) => Boolean(evaluateCondition(steps.find(step => step.id === id)?.if, context));
    assert.deepEqual([call.reinstall, inputs["install-mode"], ...gates.map(enabled)], [undefined, "current", true, false, false, false, false], event_name);
    context.steps.install.outcome = "skipped";
    assert.equal(enabled("health"), false, event_name);
  }
});

void test("release candidate retries skip all inner Windows jobs", async () => {
  const { workflow: { jobs } } = await readWorkflow("install-windows.yml");
  for (const machines of ["home", "cloud"]) for (const reinstall of [true, false]) {
    const inputs = { machines, reinstall, "install-mode": reinstall ? "current" : "previous-release", "product-browser-failure": "" };
    const needs = { "windows-guest-reset": { result: machines === "home" ? "success" : "skipped" },
      "windows-install": { result: "success", outputs: { "install-attempt": "1" } }, "windows-uninstall": { result: "success" } };
    const names = ["windows-guest-reset", "windows-install", "windows-uninstall", "windows-guest-save", "windows-product-release"];
    const enabled = (attempt: string) => names.filter(name => evaluateJob(jobs[name], { inputs, needs, github: { run_attempt: attempt } }));
    assert.deepEqual(enabled("1"), machines === "home" ? names : ["windows-install", "windows-uninstall"]);
    assert.deepEqual(enabled("2"), [], `${machines}, ${inputs["install-mode"]}`);
  }
});

void test("Mac cleanup admits previous-release after an unreadable reinstall result", async () => {
  const { workflow: { jobs } } = await readWorkflow("installed-product.yml");
  const cleanup = evaluateExpression(jobs["macos-reinstall"]?.outputs?.["fixture-clean"], {
    steps: { run: { outputs: {} }, teardown: { outputs: { fixture_clean: "true" } } },
  });
  const context = { inputs: { "release-candidate": true }, github: { run_attempt: "1" }, needs: {
    prepare: { result: "success" }, "macos-reinstall": { result: "failure", outputs: { "fixture-clean": String(cleanup) } },
  } };
  assert.equal(evaluateJob(jobs["macos-previous-release"], context), true);
});

void test("compatibility summary requires evidence for every passing stage", async () => {
  const completed = { MAC_REINSTALL: "success", MAC_REINSTALL_COMPLETE: "true", MAC_PREVIOUS: "success",
    MAC_PREVIOUS_COMPLETE: "true", WINDOWS_REINSTALL: "success", WINDOWS_REINSTALL_COMPLETE: "true" };
  for (const [result, evidence, expected] of [["success", "true", "passed"], ["failure", "true", "failed"], ["skipped", "true", "not tested"], ["success", "", "not tested"]] as const) {
    const results = { ...completed, WINDOWS_PREVIOUS: result, WINDOWS_PREVIOUS_COMPLETE: evidence };
    assert.deepEqual(compatibilitySummary({ ...results, GITHUB_RUN_ATTEMPT: "1" }), { passed: expected === "passed",
      summary: `Mac reinstall: passed\nMac previous-release uninstall: passed\nWindows reinstall: passed\nWindows previous-release uninstall: ${expected}\n` });
    assert.deepEqual(compatibilitySummary({ ...results, GITHUB_RUN_ATTEMPT: "2" }), { passed: false, summary: "Partial rerun refused\n" });
  }
  assert.deepEqual(compatibilitySummary({
    ...completed, GITHUB_RUN_ATTEMPT: "1",
    MAC_REINSTALL: "failure", MAC_REINSTALL_NOT_TESTED: "true",
    MAC_PREVIOUS: "failure", MAC_PREVIOUS_NOT_TESTED: "false",
    WINDOWS_PREVIOUS: "failure", WINDOWS_PREVIOUS_NOT_TESTED: "true",
  }), {
    passed: false,
    summary: "Mac reinstall: not tested\nMac previous-release uninstall: failed\nWindows reinstall: passed\nWindows previous-release uninstall: not tested\n",
  });
  const { workflow: { jobs } } = await readWorkflow("installed-product.yml");
  const summary = jobs["compatibility-result"]!.steps.find(step => step.run === "node ci/install-compatibility-result.mts")!;
  for (const [job, key] of [["macos-reinstall", "MAC_REINSTALL"], ["macos-previous-release", "MAC_PREVIOUS"]] as const) {
    for (const [teardown, upload, expected] of [
      ["success", "success", "true"], ["success", "skipped", "true"], ["skipped", "skipped", "true"],
      ["failure", "skipped", "false"], ["cancelled", "skipped", "false"],
      ["success", "failure", "false"], ["success", "cancelled", "false"],
    ]) {
      const notTested = evaluateExpression(jobs[job]!.outputs?.["not-tested"], {
        steps: { "not-tested": { outcome: "failure" }, teardown: { outcome: teardown }, "evidence-upload": { outcome: upload } },
      });
      const context = { needs: { [job]: { result: "failure", outputs: { "not-tested": String(notTested) } } } };
      assert.equal(evaluateExpression(summary.env?.[`${key}_NOT_TESTED`], context), expected, `${job}: teardown ${teardown}, upload ${upload}`);
    }
  }
  for (const [job, key] of [["windows-reinstall", "WINDOWS_REINSTALL"], ["windows-previous-release", "WINDOWS_PREVIOUS"]] as const) {
    for (const marker of ["true", "false"]) {
      const context = { needs: { [job]: { result: "failure", outputs: { "not-tested": marker } } } };
      assert.equal(evaluateExpression(summary.env?.[`${key}_NOT_TESTED`], context), marker, `${job}: not-tested ${marker}`);
    }
  }
});

void test("Windows approval stops when the Mac member can no longer upload its handoff", async () => {
  const { workflow } = await readWorkflow("install-windows.yml");
  const script = workflow.jobs["windows-approve-macos-member"]!.steps.find(step => step.id === "handoff")!.with!;
  for (const job of [
    { status: "completed", steps: [] },
    { status: "in_progress", steps: [{ name: "Share the encrypted admit line", status: "completed", conclusion: "failure" }] },
  ]) {
    const listJobs = () => Promise.resolve([{ name: "windows / Mac member guest join", run_attempt: 1, ...job }]);
    const actions = { listWorkflowRunArtifacts: () => Promise.resolve({ data: { artifacts: [] } }), listJobsForWorkflowRunAttempt: listJobs };
    const result = runInNewContext(`(async () => { ${script.script} })()`, {
      github: { rest: { actions }, paginate: listJobs },
      process: { env: { GITHUB_RUN_ID: "123", GITHUB_RUN_ATTEMPT: "1" } },
      context: { repo: {}, runId: 123 },
      core: { info: () => { throw new Error("Approval kept polling"); } },
    }) as Promise<void>;
    await assert.rejects(result, /Mac member stopped before sharing the encrypted admit line/u);
  }
  assert.equal(script.retries, 2);
});

function assertPublicWorkflowSecurity(name: string, source: string, workflow: Workflow): void {
  assert.deepEqual(source.match(UBICLOUD_RUNNER_PATTERN), null, `${name} must not reference Ubicloud runners`);
  assert.equal(FORBIDDEN_PR_TRIGGER_PATTERN.test(source), false, `${name} must not reference pull_request_target or issue_comment`);
  const triggers = workflow.on as Record<string, unknown>;
  assert.equal(Object.hasOwn(triggers, "pull_request_target"), false, `${name} must not trigger on pull_request_target`);
  assert.equal(Object.hasOwn(triggers, "issue_comment"), false, `${name} must not trigger on issue_comment`);
  if (Object.hasOwn(triggers, "pull_request")) {
    assert.equal(SELF_HOSTED_PATTERN.test(source), false, `${name} triggers on pull_request and must never reference self-hosted`);
    for (const [jobName, job] of Object.entries(workflow.jobs)) {
      if ((job as Job & { uses?: string }).uses !== undefined) continue;
      const runsOn: unknown = job["runs-on"];
      assert.ok(typeof runsOn === "string" && ALLOWED_PR_RUNNERS.has(runsOn),
        `${name} ${jobName} triggers on pull_request and must run on ubuntu-latest, windows-latest, or macos-latest (got ${JSON.stringify(runsOn)})`);
    }
    return;
  }
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    const labels: unknown = job["runs-on"];
    if (!Array.isArray(labels) || !labels.includes("self-hosted")) continue;
    const expected = expectedReplicaLabels(name, jobName);
    if (expected !== undefined) { assert.deepEqual(labels, expected); continue; }
    assert.ok(labels.every(label => typeof label === "string" && ["self-hosted", "cairn", "Linux", "Windows", "macOS", "ARM64", "X64", "${{ inputs['runner-probe'] }}"].includes(label)), `${name} ${jobName} requests an unknown runner label: ${JSON.stringify(labels)}`);
  }
}

void test("the public workflow security gate rejects self-hosted PR jobs, forbidden PR triggers, and Ubicloud runners", () => {
  const valid = "on:\n  pull_request: {}\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps: []\n";
  assert.doesNotThrow(() => assertPublicWorkflowSecurity("valid.yml", valid, parse(valid) as Workflow));
  for (const [label, source] of [
    ["self-hosted PR job", valid.replace("ubuntu-latest", "[self-hosted, cairn, macOS]")],
    ["ubicloud runner", valid.replace("ubuntu-latest", "ubicloud-standard-4")],
    ["pull_request_target", valid.replace("pull_request:", "pull_request_target:")],
    ["issue_comment", valid.replace("pull_request:", "issue_comment:")],
    ["non-hosted PR runner", valid.replace("ubuntu-latest", "blacksmith-4vcpu-windows-2025")],
  ] as const) {
    assert.throws(() => assertPublicWorkflowSecurity("bad.yml", source, parse(source) as Workflow), assert.AssertionError, label);
  }
});

void test("pull_request workflows use only GitHub-hosted runners and no workflow references Ubicloud", async () => {
  const { workflow: ci } = await readWorkflow("ci.yml");
  for (const shard of ["cli", "sidecar", "rest"]) {
    const job = ci.jobs[`build-test-${shard}`]!;
    assert.equal(job["runs-on"], "ubuntu-latest");
    assert.equal(job.env?.CI_SELECTION, "${{ needs.route.outputs.selection_" + shard + " }}");
    assert.ok(ci.jobs["ci-result"]!.needs?.includes(`build-test-${shard}`));
    assert.ok(job.if?.includes(shard === "rest" ? "needs.route.outputs.build_test == 'true'" : `needs.route.outputs.${shard}_test == 'true'`));
    assert.equal(job.steps.find((step) => step.name === "Test and typecheck selected packages")?.if, shard === "rest" ? "fromJSON(env.CI_SELECTION).packages[0] != null" : undefined);
    assert.ok(job.steps.some((step) => step.name === "Report unfinished package test files"));
  }
  const workflowNames = (await readdir(workflowRoot)).filter((name) => /\.ya?ml$/u.test(name));
  assert.ok(workflowNames.length >= 4, "every workflow file must be scanned");
  for (const name of workflowNames) {
    const { source, workflow } = await readWorkflow(name);
    assertPublicWorkflowSecurity(name, source, workflow);
  }
});

void test("build-test-rest splits tests and typecheck into two legs without dropping a step or a package", async () => {
  const job = (await readWorkflow("ci.yml")).workflow.jobs["build-test-rest"]!;
  assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { part: [...REST_PARTS] } });
  const gate = job.steps.find(step => step.name === "Test and typecheck selected packages")!;
  assert.equal(gate.run, "node scripts/ci-test-selection.mts --run --only=${{ matrix.part }}");
  const cache = job.steps.find(step => step.name === "Cache Turbo build outputs")!;
  assert.match(String(cache.with?.key), /matrix\.part/u);
  const restoreKeys = String(cache.with?.["restore-keys"]).trim().split("\n");
  assert.deepEqual(restoreKeys.map(key => key.includes("matrix.part")), [true, false, false, true, false, false]);

  const legsRunning = (packages: string[]) => Object.fromEntries(job.steps.map(step => [step.name ?? step.uses!.split("@")[0]!, REST_PARTS.filter(part => {
    const outcome = packages.length === 0 ? "skipped" : "success";
    return evaluateCondition(step.if ?? "${{ true }}", { matrix: { part }, env: { CI_SELECTION: JSON.stringify({ packages }) }, steps: { test_packages: { outcome, outputs: packages.length === 0 ? {} : { mode: "full" } } } });
  }).join(" ")]));
  const selected = legsRunning(["@cairn/web"]);
  for (const name of ["Install", "actions/setup-dotnet", "Build packages before tests", "Test and typecheck selected packages"]) assert.equal(selected[name], "test typecheck", name);
  for (const name of ["Rebuild and compare Windows atomic assets", "Contract generated-artifact drift", "Static web build assertion", "Web boundary red proofs"]) assert.equal(selected[name], "typecheck", name);
  for (const name of ["Check coverage reports", "Upload coverage reports", "Report unfinished package test files", "Send test file durations to Grafana"]) assert.equal(selected[name], "test", name);
  assert.deepEqual(Object.entries(selected).filter(([, legs]) => legs === "").map(([name]) => name), ["Report unselected packages"]);
  const empty = legsRunning([]);
  assert.equal(empty["Report unselected packages"], "test typecheck");
  assert.equal(empty["Test and typecheck selected packages"], "");
});

void test("a package that only typechecks still reaches the typecheck leg", () => {
  const packages = ["@cairn/core", "@cairn/web", "@cairn/journeys"];
  const budget = { packages: 2, filesPerPackage: 2 };
  const runs = (only: string) => turboRuns(packages, requestedParts(["--run", only]), budget).map(run => run.arguments_);
  assert.deepEqual(runs("--only=typecheck"), [["typecheck", ...packages.map(name => `--filter=${name}`)]]);
  assert.deepEqual(runs("--only=test").map(([task]) => task), ["test"]);
  assert.deepEqual(turboRuns(packages, requestedParts(["--run"]), budget).map(run => run.arguments_[0]), ["test", "typecheck"]);
  for (const bad of ["--only=", "--only=lint"]) assert.throws(() => requestedParts(["--run", bad]), /Unknown part/u);
});

for (const part of REST_PARTS) {
  void test(`a failed or cancelled ${part} leg of build-test-rest fails ci-result`, async () => {
    const job = (await readWorkflow("ci.yml")).workflow.jobs["build-test-rest"]!;
    assert.ok((job.strategy?.matrix?.part as string[] | undefined)?.includes(part), `no ${part} leg`);
    assert.equal(job["continue-on-error"], undefined);
    assert.equal(job.steps.find(step => step.name === "Test and typecheck selected packages")!["continue-on-error"], undefined);
    const passed = Object.fromEntries(["route", "build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "checks"].map(name => [name, { result: "success" }]));
    // GitHub reports a matrix job as failed or cancelled when any of its legs is.
    for (const result of ["failure", "cancelled"]) assert.deepEqual(checkCiResult({ ...passed, "build-test-rest": { result } }), [`build-test-rest: ${result} (no skip reason)`]);
  });
}

void test("platform paths select native suites without selecting ordinary PRs", () => {
  assert.deepEqual(selectPlatforms(["apps/web/src/main.ts", "packages/notify/src/index.ts"]), { windows: false, macos: false });
  for (const file of ["packages/host-service/test/job.test.mts", "packages/cli/src/setup/host.ts", "packages/cli/src/setup-tool-windows-process.ts", "packages/connector/src/model-gateway/windows-privacy.ts", "scripts/windows-hide-allowances.json", "ci/nightly-only.json", "packages/cli/test/windows-path.test.mts", "packages/cli/test/member-legacy-snapshots.test.mts", "packages/corpus-core/eval/judge-seats.test.ts", "packages/review-store/test/revision-five.test.mts", "packages/sidecar/src/index.ts", "packages/sidecar/test/compose.test.mts", "packages/review-store/src/index.ts", "packages/review-store/test/writer.test.mts", "packages/cli/src/uninstall-files.ts", "packages/cli/test/uninstall-files.test.mts", "packages/mcp/src/read-root.ts", "packages/movement/src/index.ts"]) {
    assert.equal(selectPlatforms([file]).windows, true, file);
  }
  for (const file of ["packages/host-service/src/launchd.ts", "packages/cli/src/macos-service.ts", "packages/cli/src/darwin-file.ts", "packages/host-service/assets/service.plist", "packages/cli/test/macos-path.test.mts", "packages/host-service/test/launchd.test.mts", "packages/cli/test/darwin-path.test.mts", "packages/critic-harness/test/seat-launcher.test.mts", "packages/cli/test/corpus-launch-mux.test.mts"]) {
    assert.equal(selectPlatforms([file]).macos, true, file);
  }
  assert.deepEqual(selectPlatforms(null), { windows: true, macos: true });
});
void test("nightly inventory filters PR files, preserves nightly files and rejects malformed entries", () => {
  const files = ["scripts/slow.test.mts", "scripts/wiring.test.mts"];
  const entries = parseNightlyEntries([{ file: "scripts/slow.test.mts", prCheck: "scripts/wiring.test.mts" }]);
  assert.deepEqual(parseNightlyEntries([{ ...entries[0], ticket: "CAI-3306" }]), [{ ...entries[0], ticket: "CAI-3306" }]);
  for (const invalid of [{ ...entries[0], ticket: "bad" }, { ...entries[0], ticket: null }, { ...entries[0], unknown: true }, { ...entries[0], platform: "linux" }, { file: "packages/core/src/slow.test.mts", prCheck: "wiring" }]) assert.throws(() => parseNightlyEntries([invalid]), Error);
  for (const [mode, expected] of [["pr", ["scripts/wiring.test.mts"]], ["nightly", files]] as const) assert.deepEqual(selectTestFiles(files, entries, mode), expected);
  const windowsOnly = parseNightlyEntries([{ ...entries[0], platform: "win32" }]); assert.deepEqual([selectTestFiles(files, [], "pr"), selectTestFiles(files, windowsOnly, "pr", "linux"), selectTestFiles(files, windowsOnly, "pr", "win32")], [files, files, ["scripts/wiring.test.mts"]]);
  for (const [file, prCheck, ticket] of [...["install-host", "setup-cloudflare-tunnel"].map(name => [`packages/cli/test/${name}.test.mts`, "build-test-cli", "CAI-3820"]), ["packages/sidecar/test/self-revoke.test.mts", "build-test-sidecar", "CAI-3825"], ...["connector/test/gateway-key-retention", "connector/test/corpus-publication-collector"].map(path => [`packages/${path}.test.mts`, "build-test-rest", "CAI-3825"])] as const) {
    const inventory = readNightlyEntries();
    assert.deepEqual(inventory.find(entry => entry.file === file), { file, prCheck, ticket, platform: "win32" });
    for (const [mode, platform, expected] of [["pr", "win32", []], ["nightly", "win32", [file]], ["pr", "linux", [file]], ["pr", "darwin", [file]]] as const) assert.deepEqual(selectTestFiles([file], inventory, mode, platform), expected, `${file}: ${mode} ${platform}`);
  }
  for (const value of [null, {}, [null], [{ file: "../escape.test.mts", prCheck: "wiring" }], [{ file: files[0], prCheck: "" }], [...entries, ...entries], [{ file: "apps/web/test/file.test.mts", prCheck: "wiring" }]]) assert.throws(() => parseNightlyEntries(value), Error);
  assert.throws(() => selectTestFiles(files, entries, "unknown"), /Unknown/u);
});
void test("nightly skips an unchanged commit and ignores probes, other branches and its current run", async () => {
  const previous = { conclusion: "success", id: 10, head_sha: "old", head_branch: "main", display_title: "Nightly", status: "completed" };
  assert.equal(shouldRunNightly("old", "main", 20, [previous]), false);
  assert.equal(shouldRunNightly("new", "main", 20, [previous]), true);
  assert.equal(shouldRunNightly("new", "main", 20, []), true);
  for (const conclusion of ["failure", "cancelled", "timed_out"]) {
    assert.equal(shouldRunNightly("old", "main", 20, [{ ...previous, conclusion }]), true, conclusion);
  }
  assert.equal(shouldRunNightly("old", "main", 20, [previous, { ...previous, id: 15, conclusion: "failure" }]), true);
  for (const override of [{ id: 20 }, { display_title: "Runner probe" }, { head_branch: "branch" }, { status: "in_progress" }]) {
    assert.equal(shouldRunNightly("old", "main", 20, [{ ...previous, ...override }]), true);
  }
  const select = (await readWorkflow("nightly.yml")).workflow.jobs.select!.steps.find(step => step.id === "select")!;
  assert.equal(select.run, "node scripts/ci-nightly-run.mts");
});

void test("install preflight reports missing workflow settings for the selected jobs", async () => {
  const { workflow: { jobs } } = await readWorkflow("install-runs.yml");
  const step = jobs["harness-preflight"]!.steps.find(item => item.id === "workflow-inputs")!;
  assert.equal(step.run, "node packages/journeys/support/install-preflight.mts workflow-inputs shared");
  assert.deepEqual(step.env, parse(inputRows(workflowRoot).join("\n")) as Record<string, string>, "regenerate settings after changing an install job");
  const macGuestConfigs = ["CAIRN_MACOS_HOST_GUEST_CONFIG", "CAIRN_MACOS_MEMBER_GUEST_CONFIG"];
  const macSettings = [...macGuestConfigs, "NIGHTLY_MAC_MEMBER_MACHINE"];
  const memberSettings = ["CAIRN_WINDOWS_MEMBER_GUEST_CONFIG", "CAIRN_WINDOWS_MEMBER_INPUT", "NIGHTLY_WINDOWS_MEMBER_MACHINE"];
  const hyperV = ["CAIRN_WINDOWS_GUEST_CONFIG", "CAIRN_WINDOWS_GUEST_TOOL"];
  const hostLabels = ["CAIRN_CLOUD_WINDOWS_HOST_LABELS"], memberLabels = ["CAIRN_CLOUD_WINDOWS_MEMBER_LABELS"];
  const defaults = Object.fromEntries(Object.keys(step.env).map(flag => [flag.slice("CAIRN_PREFLIGHT_MISSING_".length), "configured"]));
  const cases: [string[], [InstallInputsCase, string[]][], InstallInputsCase[]][] = [
    [macSettings, [[{}, macGuestConfigs], [{ cron: true }, macGuestConfigs], [{ slot: true }, macGuestConfigs], [{ target: "macos" }, macGuestConfigs]], [{ target: "windows" }]],
    [[...memberSettings, ...memberLabels], [], [{ cron: true, machines: "cloud" }, { slot: true, machines: "cloud" }, { machines: "cloud" }, { machines: "home" }]],
    [[], [], [{}]],
    [hostLabels, [[{ target: "windows", machines: "cloud" }, hostLabels]], [{ target: "windows", machines: "home" }]],
    [hyperV, [[{ target: "windows", machines: "home" }, hyperV], [{ machines: "home" }, hyperV]], [{ target: "windows", machines: "cloud" }]],
  ];
  for (const [absent, reports, ignores] of cases) {
    for (const [{ cron, slot, target = "all", mode = "current", machines, runner }, expected] of [...reports, ...ignores.map(route => [route, []] as const)]) {
      const settings = Object.entries({ ...defaults, CI_RUNNER: runner, CAIRN_INSTALL_MACHINES: machines });
      const vars = Object.fromEntries(settings.filter(([name]) => !absent.includes(name)));
      const values = { vars, inputs: cron ? {} : { "replica-target": target, "install-mode": mode, machines, slot: slot ? "2026-11-26" : "" },
        github: { event_name: cron ? "schedule" : "workflow_dispatch", run_attempt: "1" } };
      const environment: Record<string, string> = Object.fromEntries(Object.entries(step.env).map(([key, source]) => [key, String(evaluateExpression(source, values))]));
      assert.deepEqual(missingWorkflowInputs(environment), expected.map(name => "harness blocked: missing " + name), JSON.stringify({ absent, ...values.inputs, cron }));
    }
  }
});

type InstallInputsCase = { cron?: boolean; slot?: boolean; target?: string; mode?: string; machines?: string; runner?: string };

function assertNightlyConcurrency({ group, "cancel-in-progress": cancel, queue }: Workflow["concurrency"]): void {
  const groupFor = (eventName: string, ref: string) => group.startsWith("${{") ? evaluateExpression(group, { github: { event_name: eventName, ref }, inputs: {} }) : group;
  const main = "refs/heads/main";
  const branch = "refs/heads/agent/nightly-proof";
  const scheduledGroup = groupFor("schedule", main);
  assert.equal(scheduledGroup, "nightly", "scheduled runs must retain the shared group");
  assert.equal(groupFor("workflow_dispatch", main), scheduledGroup, "main dispatch must share the scheduled group");
  const branchGroup = groupFor("workflow_dispatch", branch);
  assert.equal(branchGroup, `nightly-${branch}`, "a PR dispatch must use its ref group");
  assert.notEqual(branchGroup, groupFor("workflow_dispatch", "refs/heads/agent/another-branch"), "different dispatch refs must have different groups");
  assert.equal(cancel, false);
  assert.equal(queue, "max", "pending runs in each group must queue without replacing one another");
}

void test("nightly shares the main queue and gives PR dispatches ref groups", async () => {
  const { workflow } = await readWorkflow("nightly.yml");
  const separateMain = "${{ github.event_name == 'workflow_dispatch' && format('nightly-{0}', github.ref) || 'nightly' }}";
  assert.throws(() => assertNightlyConcurrency({ ...workflow.concurrency, group: separateMain }), /main dispatch must share the scheduled group/u);
  assertNightlyConcurrency(workflow.concurrency);
});

function assertReadinessGate(step: Step | undefined, gate: string, env: Record<string, string> = {}): void {
  const decisions = ["true", "false"].map(ready => evaluateCondition(step?.if, { steps: { [gate]: { outputs: { ready } } }, env }));
  assert.deepEqual(decisions, [true, false]);
}

const configuredInstallRoutes = { result: "success", outputs: { "windows-host": "true" } };
void test("a skipped paired leg makes the run red", async () => {
  const { workflow: { jobs: { "windows-pair-not-tested": result } } } = await readWorkflow("install-runs.yml");
  const { workflow: { jobs: windows } } = await readWorkflow("install-windows.yml");
  const required = windows["windows-install"]!.steps.find(step => step.name === "Require paired installer release")!;
  assert.equal(evaluateJob(result, { github: { event_name: "workflow_dispatch" }, inputs: { "pair-control": "after-install" }, needs: { windows: { result: "skipped" } } }), true);
  assert.match(result!.steps[0]!.run!, /^exit 1$/mu);
  assert.match(required.run!, /^throw \$message$/mu);
  const notTested = { needs: { windows: { result: "failure", outputs: { "not-tested": "true" } } } };
  assert.equal(evaluateJob(result, { ...notTested, github: { event_name: "workflow_dispatch" }, inputs: { "pair-control": "after-install" } }), true, "report untested pair");
  assert.equal(evaluateExpression(result!.steps[0]!.env!.WINDOWS_RESULT, notTested), "success", "retain pair report reason");
  assert.equal(evaluateExpression(result!.steps[0]!.env!.WINDOWS_RESULT, {
    needs: { windows: { result: "failure", outputs: { "not-tested": "false" } } },
  }), "failure", "retain the Windows pair report's real failure");
  for (const [control, release, cleanup, releaseFails, callerFails] of [
    ["none", "skipped", "skipped", true, false], ["after-install", "skipped", "skipped", true, true],
    ["host", "skipped", "skipped", false, false], ["member", "skipped", "skipped", false, false],
    ["host", "skipped", "", false, true], ["none", "success", "success", false, false],
  ] as const) {
    const steps = { "pair-decision": { outputs: { not_tested: release === "skipped" ? "true" : "" } }, release: { outcome: release } };
    assert.equal(evaluateCondition(required.if, { inputs: { "macos-member": true }, env: { CAIRN_PAIR_CONTROL: control }, steps }), releaseFails, `release: ${control}, ${release}`);
    assert.equal(evaluateJob(result, { github: { event_name: "workflow_dispatch" }, inputs: { "pair-control": control },
      needs: { windows: { result: "success", outputs: { "pair-cleanup-outcome": cleanup } } } }), callerFails, `caller: ${control}, ${cleanup}`);
  }
});
void test("the cloud condition admits the member job when pair-clock succeeds", async () => {
  const { workflow: { jobs } } = await readWorkflow("install-windows.yml");
  const context = { inputs: { "macos-member": true, machines: "cloud" }, needs: { "windows-guest-reset": { result: "skipped" }, "pair-clock": { result: "success" } } };
  assert.equal(evaluateCondition(jobs["macos-member"]!.if, context, { needs: Object.keys(context.needs) }), true);
});

void test("paired readiness releases both installers only after both checks pass", async () => {
  const { workflow: { jobs } } = await readWorkflow("install-windows.yml");
  const host = jobs["windows-install"]!, member = jobs["macos-member"]!;
  const inventory = host.steps.find(step => step.id === "inventory")!;
  const release = host.steps.find(step => step.id === "release")!;
  const startMember = member.steps.find(step => step.id === "run")!;
  const observeRelease = member.steps.find(step => step.id === "wait-release")!;
  const acknowledge = member.steps.find(step => step.id === "acknowledge-release")!;
  assert.equal(release.name, PAIR_STEPS.decision);
  assert.equal(acknowledge.name, PAIR_STEPS.memberHeld);
  assert.match(release.run ?? "", / pair-release$/u);
  const pairedInstall = host.steps.find(step => step.id === "install")?.env?.CAIRN_PAIRED_INSTALL;
  for (const paired of [false, true]) assert.equal(evaluateExpression(pairedInstall, { inputs: { "macos-member": paired } }), paired);
  assert.equal(member.steps.find(step => step.id === "ready")?.name, PAIR_STEPS.memberReady);
  requirePairDeadline(100, 99);
  assert.throws(() => requirePairDeadline(100, 100), /release deadline passed/u);
  for (const [hostReady, conclusion, control, allowed] of [
    [true, "success", "none", true], [false, "success", "none", false], [true, "skipped", "none", false],
    [true, null, "none", false], [true, "success", "host", false], [true, "cancelled", "none", false],
  ] as const) {
    const step = { name: PAIR_STEPS.memberReady, status: conclusion === null ? "queued" : "completed", conclusion };
    const current = { name: PAIR_JOBS.member, status: "in_progress", conclusion: null, run_attempt: 2, steps: [step] };
    const prior = { ...current, run_attempt: 1, steps: [{ ...step, status: "completed", conclusion: "success" }] };
    assert.equal(pairStepStatus([prior], PAIR_JOBS.member, step.name, 2), "pending");
    const status = pairStepStatus([prior, current], PAIR_JOBS.member, step.name, 2);
    const context = { inputs: { "macos-member": true }, steps: {
      "pair-decision": { outputs: { ready: pairReadiness(hostReady, status, control) === undefined ? "true" : "" } },
      readiness: { outputs: { ready: "true" } }, release: { outcome: "skipped" },
    } };
    const released = evaluateCondition(release.if, context);
    context.steps.release.outcome = released ? "success" : "skipped";
    const hostReceipt: Parameters<typeof pairStepStatus>[0][number] = { name: PAIR_JOBS.host, status: "in_progress", conclusion: null, run_attempt: 2,
      steps: [{ name: release.name, status: "completed", conclusion: context.steps.release.outcome }] };
    const hostReleased = evaluateCondition(observeRelease.if, { steps: { ready: { outcome: conclusion } } }) === true
      && pairStepStatus([hostReceipt], PAIR_JOBS.host, PAIR_STEPS.decision, 2) === "ready";
    const acknowledged = evaluateCondition(acknowledge.if, { steps: { "wait-release": { outputs: { ready: String(hostReleased) } } } });
    const memberAllowed = evaluateCondition(startMember.if, { steps: { "acknowledge-release": { outcome: acknowledged ? "success" : "skipped" } } });
    assert.deepEqual([evaluateCondition(inventory.if, context), memberAllowed], [allowed, allowed], step.conclusion ?? "queued");
  }
  assert.equal(pairStepStatus([{ name: PAIR_JOBS.host, status: "completed", conclusion: "failure", run_attempt: 2 }], PAIR_JOBS.host, PAIR_STEPS.decision, 2), "refused");
  const reports: string[] = [];
  const refused = await machineReady("Windows host", () => Promise.reject(new Error("Desktop session missing")),
    (machine, reason) => { reports.push(machineNotTested(machine, reason)); return Promise.resolve(); });
  assert.deepEqual([refused, reports], [false, ["Windows host: not tested (Desktop session missing)"]]);
  for (const ready of [true, false]) assert.equal(evaluateCondition(inventory.if, {
    inputs: { "macos-member": false }, steps: { readiness: { outputs: { ready: String(ready) } } },
  }), ready);
});

void test("a readiness refusal on either side stops the Mac host and Windows member before install", async () => {
  const { workflow: { jobs } } = await readWorkflow("installed-product.yml");
  const { workflow: { jobs: memberJobs } } = await readWorkflow("install-windows-member.yml");
  const host = jobs["mac-pair"]!, member = memberJobs["windows-member"]!;
  const hostStep = (id: string) => host.steps.find(step => step.id === id)!, memberStep = (id: string) => member.steps.find(step => step.id === id)!;
  assert.deepEqual([hostStep("release").name, memberStep("ready").name, memberStep("acknowledge-release").name],
    [MAC_HOST_PAIR.steps.decision, MAC_HOST_PAIR.steps.memberReady, MAC_HOST_PAIR.steps.memberHeld]);
  const env = { CAIRN_PAIR_STARTED: "1700000000000" };
  for (const [hostReady, memberReady, allowed] of [[true, "success", true], [false, "success", false], [true, "failure", false]] as const) {
    const readyStep = { name: MAC_HOST_PAIR.steps.memberReady, status: "completed", conclusion: memberReady };
    const memberStatus = pairStepStatus([{ name: MAC_HOST_PAIR.jobs.member, status: "in_progress", conclusion: null, run_attempt: 1, steps: [readyStep] }], MAC_HOST_PAIR.jobs.member, readyStep.name, 1);
    const decided = pairReadiness(hostReady, memberStatus, undefined, MAC_HOST_PAIR.names) === undefined;
    const steps = { readiness: { outputs: { ready: String(hostReady) } }, "pair-decision": { outputs: { ready: decided ? "true" : "" } }, release: { outcome: "skipped" } };
    steps.release.outcome = evaluateCondition(hostStep("release").if, { env, steps }) === true ? "success" : "skipped";
    const hostJob = { name: MAC_HOST_PAIR.jobs.host, status: "in_progress", conclusion: null, run_attempt: 1, steps: [{ name: MAC_HOST_PAIR.steps.decision, status: "completed", conclusion: steps.release.outcome }] };
    const memberSteps = { readiness: { outputs: { ready: "true" } }, ready: { outcome: memberReady },
      "wait-release": { outputs: { ready: "" } }, "acknowledge-release": { outcome: "skipped" } };
    const released = pairStepStatus([hostJob], MAC_HOST_PAIR.jobs.host, MAC_HOST_PAIR.steps.decision, 1) === "ready";
    memberSteps["wait-release"].outputs.ready = evaluateCondition(memberStep("wait-release").if, { steps: memberSteps }) === true && released ? "true" : "";
    memberSteps["acknowledge-release"].outcome = evaluateCondition(memberStep("acknowledge-release").if, { steps: memberSteps }) === true ? "success" : "skipped";
    const paired = { "pair-started": env.CAIRN_PAIR_STARTED };
    assert.deepEqual([evaluateCondition(hostStep("run").if, { env, steps }), evaluateCondition(memberStep("start-member").if, { inputs: paired, steps: memberSteps })],
      [allowed, allowed], `host ready ${hostReady}, member ${memberReady}`);
  }
  assert.equal(pairStepStatus([{ name: MAC_HOST_PAIR.jobs.member, status: "completed", conclusion: "success", run_attempt: 1,
    steps: [{ name: MAC_HOST_PAIR.steps.memberHeld, status: "completed", conclusion: "success" }] }], MAC_HOST_PAIR.jobs.member, MAC_HOST_PAIR.steps.memberHeld, 1), "refused", "a member that left releases no host install");
  assert.equal(evaluateCondition(memberStep("start-member").if, { inputs: { "pair-started": "" }, steps: { readiness: { outputs: { ready: "true" } }, "acknowledge-release": { outcome: "skipped" } } }), true, "an unpaired member keeps its own readiness gate");
});

void test("run-owned cleanup runs after a partial install or a journey failure", async () => {
  const { workflow: { jobs } } = await readWorkflow("install-runs.yml");
  const teardown = jobs["macos-guest"]!.steps.find(step => step.id === "teardown")!;
  for (const [run, notTested] of [["failure", false], ["success", false], ["skipped", true]] as const) {
    const steps = { readiness: { outputs: { ready: "true" } }, run: { outcome: run, outputs: {} } };
    assert.deepEqual([evaluateCondition(teardown.if, { steps, needs: { run: { result: run } } }, { needs: ["run"] }), evaluateExpression(teardown.env!.CAIRN_GUEST_NOT_TESTED, { steps }) === true], [true, notTested], `host run ${run}`);
  }
});

void test("an install machine that was not tested fails its job", async () => {
  for (const [file, job, sources, failedSources] of [
    ["install-runs.yml", "macos-guest", ["readiness", "run"], []],
    ["installed-product.yml", "mac-pair", ["readiness", "pair-decision", "run"], []],
    ["installed-product.yml", "macos", ["readiness", "run"], []],
    ["installed-product.yml", "macos-reinstall", ["readiness", "run"], []],
    ["installed-product.yml", "macos-previous-release", ["readiness", "run"], []],
    ["install-windows.yml", "windows-install", ["readiness"], ["inventory", "save", "clear-access"]],
    ["install-windows.yml", "windows-approve-macos-member", ["readiness"], []],
    ["install-windows-member.yml", "windows-member", ["readiness", "wait-release", "start-member"], []],
  ] as const) {
    const { workflow: { jobs } } = await readWorkflow(file);
    const steps = jobs[job]!.steps;
    const label = `${file}/${job}`;
    const failing = steps.find(step => step.name?.startsWith("Fail when ") && step.name.endsWith(" was not tested"));
    assert.ok(failing, `${label}: the not-tested step exists`);
    assert.match(failing.run ?? "", /::error::/u, label);
    assert.match(failing.run ?? "", /^exit 1$/mu, `${label}: the not-tested step exits non-zero`);
    assert.equal(failing["continue-on-error"], undefined, label);
    assert.equal(jobs[job]!["continue-on-error"], undefined, label);
    const report = steps.find(step => step.name === "Report machine not tested");
    if (file.startsWith("install-windows")) {
      assert.ok(report && steps.indexOf(report) < steps.indexOf(failing), label);
      assert.equal(report.id, "report-not-tested", label);
      assert.equal(report["continue-on-error"], undefined, label);
      assert.doesNotMatch(report.run ?? "", /(?:exit [1-9]|throw )/u, label);
    }
    for (const source of sources) {
      const context = { steps: { readiness: { outputs: { ready: "true" } }, [source]: { outputs: { not_tested: "true" } }, "report-not-tested": { outcome: "success" } } };
      if (report) assert.equal(evaluateCondition(report.if, context), true, `${label}: report ${source} not tested`);
      assert.equal(evaluateCondition(failing.if, context), true, `${label}: ${source} not tested`);
    }
    for (const source of failedSources) {
      const context = { steps: { [source]: { outcome: "failure" }, "report-not-tested": { outcome: "success" } } };
      assert.equal(evaluateCondition(report?.if, context), true, `${label}: report ${source} failure`);
      assert.equal(evaluateCondition(failing.if, context), true, `${label}: ${source} failure`);
    }
    const tested = { steps: Object.fromEntries(sources.map(source => [source, { outputs: { ready: "true" } }])) };
    assert.equal(evaluateCondition(failing.if, tested), false, `${label}: a tested machine`);
    if (!file.startsWith("install-windows")) {
      const teardown = steps.find(step => step.id === "teardown");
      assert.ok(teardown && steps.indexOf(teardown) > steps.indexOf(failing), `${label}: teardown follows the failure`);
    }
    for (const step of steps.slice(steps.indexOf(failing) + 1)) {
      assert.ok(step.if?.includes("always()"), `${label}: ${step.name ?? step.uses} still runs after the failure`);
    }
  }
});

void test("an unavailable Windows host leaves the Mac check running", async testContext => {
  const { workflow: { jobs } } = await readWorkflow("install-runs.yml");
  const directory = await mkdtemp(join(tmpdir(), "install-platform-routes-"));
  testContext.after(() => rm(directory, { recursive: true, force: true }));
  testContext.mock.property(process, "env", { ...process.env, GITHUB_OUTPUT: join(directory, "output"), GITHUB_STEP_SUMMARY: join(directory, "summary") });
  const preflight = jobs["harness-preflight"]!.steps;
  for (const [index, label] of ["", "cairn-cloud-windows-member", "cairn-cloud-windows-host"].entries()) {
    const vars = { CAIRN_INSTALL_MACHINES: "cloud", CAIRN_CLOUD_WINDOWS_HOST_LABELS: label && JSON.stringify(["self-hosted", "Windows", label]), CAIRN_MACOS_HOST_GUEST_CONFIG: "" };
    const context = { inputs: { slot: "2026-11-26" }, vars, github: { event_name: "workflow_dispatch", run_attempt: "1" } };
    const routing = preflight.find(step => step.id === "routing")!.env!;
    const environment = Object.fromEntries(Object.entries(routing).map(([name, expression]) => [name, (evaluateExpression(expression, context) as string | null) ?? ""]));
    Object.assign(process.env, environment, { GITHUB_EVENT_NAME: "workflow_dispatch" });
    assert.equal(await routeMachines(), 0);
    const host = (await readFile(process.env.GITHUB_OUTPUT!, "utf8")).trim().split("\n").at(-1)?.split("=")[1];
    const macFlag = "CAIRN_PREFLIGHT_MISSING_CAIRN_MACOS_HOST_GUEST_CONFIG";
    const missing = { [macFlag]: String(evaluateExpression(preflight.find(step => step.id === "workflow-inputs")!.env![macFlag], context)) };
    assert.deepEqual([missingWorkflowInputs(missing).length, missingWorkflowInputs(missing, true).length], [1, 0]);
    const needs = { "harness-preflight": { result: "success", outputs: { "windows-host": host } }, "macos-guest": { result: "failure" },
      ...Object.fromEntries(["archive", "windows-harness", "select-build", "drivers"].map(name => [name, { result: name === "archive" || name === "windows-harness" ? "skipped" : "success" }])) };
    assert.deepEqual([evaluateJob(jobs.windows, { ...context, needs }), evaluateJob(jobs["macos-guest"], { ...context, needs })], [index === 2, true]);
  }
});

void test("a Windows installer failure remains a product failure", async () => {
  const { workflow: { jobs } } = await readWorkflow("install-windows.yml");
  const { steps } = jobs["windows-install"]!;
  const installer = steps.find(step => step.id === "install")!;
  const report = steps.find(step => step.name === "Report machine not tested")!;
  assert.equal(evaluateCondition(installer.if, { steps: { "clear-access": { outcome: "success" } } }), true);
  assert.equal(installer["continue-on-error"], undefined);
  assert.equal(evaluateCondition(report.if, { steps: { install: { outcome: "failure" } } }), false);
});

void test("a cloud Windows run uses only the cloud runner and skips the Hyper-V jobs", async () => {
  const { workflow } = await readWorkflow("install-runs.yml");
  const { workflow: windows } = await readWorkflow("install-windows.yml");
  const cloudLabels = ["self-hosted", "Windows", "cairn-cloud-windows-host"];
  const vars = { CAIRN_CLOUD_WINDOWS_HOST_LABELS: JSON.stringify(cloudLabels) };
  const succeeded = Object.fromEntries(["harness-preflight", "archive", "select-build", "drivers", "windows", "windows-release", "windows-harness"].map(name => [name, { result: "success", outputs: {} }]));
  const runs = [
    { name: "cloud dispatch", machines: "cloud", inputs: { machines: "cloud", "replica-target": "windows" }, vars, github: { event_name: "workflow_dispatch" } },
    { name: "home schedule with cloud configured", machines: "home", inputs: {}, vars: { ...vars, CAIRN_INSTALL_MACHINES: "cloud" }, github: { event_name: "schedule", event: { schedule: "0 7 * * *" } } },
    { name: "nightly slot", machines: "cloud", inputs: { slot: "2026-11-26", machines: "home" }, vars: { ...vars, CAIRN_INSTALL_MACHINES: "cloud" }, github: { event_name: "workflow_dispatch", ref: "refs/heads/main" } },
    { name: "home all", machines: "home", inputs: { machines: "home", "replica-target": "all" }, vars, github: { event_name: "workflow_dispatch" } },
    { name: "home dispatch", machines: "home", inputs: { machines: "home", "replica-target": "windows" }, vars, github: { event_name: "workflow_dispatch" } },
  ];
  for (const run of runs) {
    const cloud = run.machines === "cloud";
    const nightly = run.github.event_name === "schedule" || Boolean(run.inputs.slot);
    const context = { ...run, github: { ...run.github, run_attempt: "1" }, matrix: { platform: "windows" }, needs: { ...succeeded, archive: { result: nightly ? "skipped" : "success" }, "harness-preflight": configuredInstallRoutes, "windows-harness": { result: cloud ? "skipped" : "success" }, "windows-release": { result: cloud ? "skipped" : "success" } } };
    assert.equal(workflow.jobs["harness-preflight"]!["runs-on"], "ubuntu-latest", run.name);
    for (const name of ["windows-harness", "windows-release"]) assert.equal(evaluateJob(workflow.jobs[name], context), !cloud, `${run.name}: ${name}`);
    assert.equal(evaluateJob(workflow.jobs["macos-guest"], context), run.inputs["replica-target"] !== "windows", `${run.name}: macos-guest`);
    assert.equal(evaluateExpression(workflow["run-name"], context), run.inputs.slot ? "Install runs 2026-11-26" : "Install runs", run.name);
    assert.equal(evaluateJob(workflow.jobs.windows, context), true, run.name);
    const call = (workflow.jobs.windows as Job & { with: Record<string, string> }).with;
    assert.equal(evaluateExpression(call.machines, context), run.machines, run.name);
    const inner = { vars, inputs: { machines: run.machines, "macos-member": evaluateExpression(call["macos-member"], { ...context, inputs: { ...run.inputs, "replica-target": "all" } }) }, needs: { "pair-clock": { result: "success" }, "windows-guest-reset": { result: cloud ? "skipped" : "success" }, "windows-install": { result: "success", outputs: { "install-outcome": "success", "install-attempt": "1" } } } };
    assert.equal(inner.inputs["macos-member"], false, `${run.name}: Mac member`);
    assert.equal(evaluateJob(windows.jobs["windows-guest-reset"], inner), !cloud, run.name);
    for (const name of ["windows-install", "windows-approve-macos-member", "windows-uninstall"]) {
      assert.deepEqual(evaluateExpression(windows.jobs[name]!["runs-on"], inner), cloud ? cloudLabels : ["self-hosted", "Windows", "cairn-windows-install-guest"], `${run.name}: ${name}`);
      assert.equal(evaluateJob(windows.jobs[name], inner), name !== "windows-approve-macos-member", `${run.name}: ${name}`);
    }
  }
  const uninstall = windows.jobs["windows-uninstall"]!;
  const failedEarly = (machines: string, owned = false, started = false) => ({ vars, inputs: { machines }, steps: { readiness: { outputs: { ready: "true" } }, "install-started": { outputs: { started: String(started) } } },
    needs: { "windows-guest-reset": { result: machines === "cloud" ? "skipped" : "success" },
      "windows-install": { result: "failure", outputs: { "install-outcome": "skipped", "install-attempt": owned ? "1" : "" } },
      "macos-member": { result: "skipped" }, "windows-approve-macos-member": { result: "skipped" } } });
  assert.equal(evaluateJob(uninstall, failedEarly("cloud", true)), true, "a cloud run with owned state still cleans up");
  assert.equal(evaluateJob(uninstall, failedEarly("cloud")), false, "a cloud run that claimed no state has nothing to clean up");
  assert.equal(evaluateJob(uninstall, failedEarly("home")), true, "a home run still checks sign-ins for carry-out");
  const productUninstall = uninstall.steps.find(step => step.id === "uninstall")!;
  assert.equal(evaluateCondition(productUninstall.if, failedEarly("cloud", true)), false);
  assert.equal(evaluateCondition(productUninstall.if, failedEarly("cloud", true, true)), true);
  const release = uninstall.steps.findIndex(step => step.run?.endsWith(" release-cloud"));
  assert.ok(release > uninstall.steps.findIndex(step => step.run?.endsWith(" summary")), "state moves aside after the summary has had its chance to mark the run complete");
  assert.equal(uninstall.steps[release]!.if, "${{ always() && steps.readiness.outputs.ready == 'true' && inputs.machines == 'cloud' }}");
  const homeWithoutReset = { vars, inputs: { machines: "home" }, needs: { "windows-guest-reset": { result: "skipped" }, "windows-install": { result: "success", outputs: { "install-outcome": "success", "install-attempt": "1", "member-join-address": "fixture-join" } } } };
  for (const name of ["windows-install", "windows-uninstall"]) assert.equal(evaluateJob(windows.jobs[name], homeWithoutReset), false, `home ${name} still needs its guest reset`);
});

void test("a paired readiness refusal exports skipped only after clean teardown", async () => {
  const { workflow: windows } = await readWorkflow("install-windows.yml");
  const pairOutcome = windows.jobs["pair-result"]!.steps[0]!.env!.PAIR_OUTCOME;
  for (const [readiness, member, cleanup, outcome, notTestedJob] of [
    ["refused", "success", "false", "skipped"], ["ready", "failure", "true", "failure"],
    ["refused", "failure", "false", "failure"], ["unconfirmed", "success", "false", "failure"],
    ["ready", "success", "false", "failure"], ["ready", "success", "true", "success"],
    ["refused", "success", "false", "skipped", "windows-install"],
    ["ready", "success", "true", "success", "windows-approve-macos-member"],
  ]) {
    assert.equal(evaluateExpression(pairOutcome, { inputs: { machines: "cloud" }, needs: {
      "windows-install": { result: notTestedJob === "windows-install" ? "failure" : "success",
        outputs: { "paired-readiness": readiness, "not-tested": String(notTestedJob === "windows-install") } },
      "windows-approve-macos-member": { result: notTestedJob === "windows-approve-macos-member" ? "failure" : readiness === "ready" ? "success" : "skipped",
        outputs: { "not-tested": String(notTestedJob === "windows-approve-macos-member") } },
      "macos-member": { result: member },
      "windows-uninstall": { result: readiness === "ready" ? "success" : "skipped", outputs: { "cleanup-complete": cleanup } },
      "windows-guest-save": { result: "skipped" },
    } }), outcome, notTestedJob ?? readiness);
  }
  for (const [signins, saved, outcome] of [["true", "success", "skipped"], ["false", "success", "failure"], ["true", "failure", "failure"], ["true", "skipped", "failure"]]) {
    assert.equal(evaluateExpression(pairOutcome, { inputs: { machines: "home" }, needs: {
      "windows-install": { result: "success", outputs: { "paired-readiness": "refused" } },
      "windows-approve-macos-member": { result: "skipped" }, "macos-member": { result: "success" },
      "windows-uninstall": { result: "success", outputs: { "signins-ready": signins } }, "windows-guest-save": { result: saved },
    } }), outcome);
  }
  const { workflow } = await readWorkflow("install-runs.yml");
  const release = workflow.jobs["windows-release"]!;
  assert.equal(evaluateExpression(release.env!.HOST_RESULT, { needs: { windows: { result: "failure", outputs: { "not-tested": "true" } } } }),
    "success", "retain host capture decision");
  const final = release.steps.find(step => step.id === "pair-result")!;
  assert.ok(release.steps.indexOf(final) > release.steps.findIndex(step => step.id === "release"));
  assert.doesNotMatch(final.run ?? "", /\bexit\b/u, "pair failure must not fail a successful guest release");
  for (const [released, expected] of [["success", "skipped"], ["failure", "failure"], ["cancelled", "failure"]]) {
    assert.equal(evaluateExpression(final.env!.PAIR_OUTCOME, { steps: { release: { outcome: released } },
      needs: { windows: { outputs: { "pair-cleanup-outcome": "skipped" } } } }), expected);
  }
});

void test("the Installed product Windows member uses the selected runner", async () => {
  const [{ workflow: { jobs } }, { workflow: member }] = await Promise.all([readWorkflow("installed-product.yml"), readWorkflow("install-windows-member.yml")]);
  const labels = ["self-hosted", "Windows", "cairn-cloud-windows-member"];
  const call = (jobs["windows-member"] as Job & { with: Record<string, string> }).with;
  for (const [machines, failedJob, cancelled, pairRuns] of [
    ["cloud", "macos", false, true], ["home", "windows-pair", false, true],
    ["home", "mac-pair-prepare", false, false], ["cloud", undefined, true, false],
  ] as const) {
    const context = { github: { run_attempt: "1" }, needs: Object.fromEntries(["prepare", "macos", "windows", "windows-pair", "mac-pair-prepare"].map(name =>
      [name, { result: name === failedJob ? "failure" : "success", outputs: { "fixture-clean": "true" } }])) };
    assert.deepEqual(["mac-pair", "windows-member"].map(name => evaluateJob(jobs[name], context, { jobs, cancelled })), [pairRuns, pairRuns], failedJob ?? "cancelled");
    const cloud = machines === "cloud", vars = { CAIRN_INSTALL_MACHINES: machines, CAIRN_CLOUD_WINDOWS_MEMBER_LABELS: JSON.stringify(labels) };
    const inner = { vars, inputs: { machines: evaluateExpression(call.machines, { vars }) }, needs: {
      "windows-member-guest-reset": { result: cloud ? "skipped" : "success" }, "windows-member": { result: "success" },
    } };
    assert.deepEqual([inner.inputs.machines, evaluateJob(member.jobs["windows-member"], inner)], [machines, true]);
    assert.deepEqual(["windows-member-guest-reset", "windows-member-guest-restore"].map(name => evaluateJob(member.jobs[name], inner)), [!cloud, !cloud]);
    assert.deepEqual(evaluateExpression(member.jobs["windows-member"]!["runs-on"], inner), cloud ? labels : ["self-hosted", "Windows", "cairn-windows-member-guest"]);
  }
  assert.equal(evaluateJob(member.jobs["windows-member"], { inputs: { machines: "home" }, needs: { "windows-member-guest-reset": { result: "skipped" } } }), false);
});

void test("the cloud Windows member uploads its evidence even after a failure", async () => {
  const { workflow } = await readWorkflow("install-windows-member.yml");
  const steps = workflow.jobs["windows-member"]!.steps;
  const upload = steps.find(step => step.uses === "actions/upload-artifact@v4" && step.with?.name === "windows-member-evidence-${{ github.run_attempt }}");
  const exporter = steps.find(step => step.run?.endsWith('install-windows-evidence-export.mjs" cloud-member'));
  assert.ok(upload && exporter && steps.indexOf(exporter) < steps.indexOf(upload), "export evidence before uploading it");
  assert.deepEqual([upload.if, upload.with?.path, upload.with?.["if-no-files-found"]],
    ["${{ always() && steps.member-evidence.outcome == 'success' }}", "${{ runner.temp }}/cairn-windows-member-evidence-${{ github.run_id }}-${{ github.run_attempt }}/", "warn"]);
  assert.deepEqual([exporter.id, exporter.if], ["member-evidence", "${{ always() && inputs.machines == 'cloud' && steps.start-member.outputs.worker_started == 'true' }}"]);
});

function runSlotAdmission(step: Step, pages: { id: number; number: number; title: string; conclusion?: string }[][], inputs: Record<string, string> = {}): void {
  runInNewContext(step.run!.split("\n").slice(1, -2).join("\n"), {
    process: { env: { SLOT: "2026-11-26", REQUESTED_BUILD: "a".repeat(40), NIGHTLY_OPTIONS: "true", GITHUB_REF: "refs/heads/main",
      GITHUB_REPOSITORY: "trig-point/cairn", GITHUB_RUN_ID: "102", GITHUB_RUN_NUMBER: "42", ...inputs } },
    require: () => ({ execFileSync: (command: string, args: string[]) => {
      assert.deepEqual([command, Array.from(args)], ["gh", ["api", "--paginate", "--jq",
        '.workflow_runs[] | select(.event == "workflow_dispatch" and .head_branch == "main") | [.id, .run_number, .display_title] | @json',
        "repos/trig-point/cairn/actions/workflows/install-runs.yml/runs?per_page=100"]]);
      return pages.flat().map(({ id, number, title }) => JSON.stringify([id, number, title])).join("\n");
    } }),
  });
}

void test("a duplicate Install slot stops before any test machine starts", async () => {
  const { workflow: { jobs } } = await readWorkflow("install-runs.yml"), admit = jobs["admit-slot"]!.steps.find(step => step.id === "admit")!;
  const title = "Install runs 2026-11-26", pageOne = [{ id: 102, number: 42, title }, { id: 103, number: 43, title }, { id: 100, number: 40, title: "Install runs 2026-11-25" }];
  assert.doesNotThrow(() => runSlotAdmission(admit, [pageOne]));
  assert.throws(() => runSlotAdmission(admit, [pageOne, [{ id: 101, number: 41, title, conclusion: "cancelled" }]]), /Duplicate Install slot/u);
  const inputs = { slot: "2026-11-26" }, github = { run_attempt: "1" };
  const needs = Object.fromEntries(Object.keys(jobs).map(name => [name, { result: name === "admit-slot" ? "failure" : "skipped" }]));
  for (const name of ["harness-preflight", "select-build", "drivers", "archive", "windows-harness", "windows", "windows-release", "macos-guest", "install-check-result-macos", "install-check-result-windows"])
    assert.equal(evaluateJob(jobs[name], { inputs, github, needs }, { jobs }), false, name);
  for (const slot of ["2026-02-29", "2026-11-6", "2026-11-26\n"]) assert.throws(() => runSlotAdmission(admit, [], { SLOT: slot }), /Invalid Install slot/u);
  for (const build of ["", "main", "a".repeat(39)]) assert.throws(() => runSlotAdmission(admit, [], { REQUESTED_BUILD: build }), /Invalid Install build commit/u);
});

void test("a partial Install slot retry fails before using test machines", async () => {
  const { workflow: { jobs: { "confirm-slot-attempt": refusal, ...install } } } = await readWorkflow("install-runs.yml");
  const predecessors = new Set(Object.values(install).flatMap(job => job.needs ?? []));
  assert.deepEqual(refusal?.needs, Object.keys(install).filter(name => !predecessors.has(name)));
  const succeeded = Object.fromEntries(Object.keys(install).map(name => [name, { result: "success" }]));
  const needs = { ...succeeded, "harness-preflight": configuredInstallRoutes, archive: { result: "skipped" }, "windows-harness": { result: "skipped" }, "windows-release": { result: "skipped" }, "install-check-result-macos": { result: "failure" }, "install-check-result-windows": { result: "failure" } };
  const context = { inputs: { slot: "2026-11-26" }, github: { run_attempt: "2" }, vars: { CAIRN_INSTALL_MACHINES: "cloud" }, needs };
  const original = { ...context, github: { run_attempt: "1" } };
  assert.deepEqual([evaluateJob(refusal, original), evaluateJob(refusal, context), evaluateJob(refusal, { ...context, inputs: {} })], [true, true, false]);
  const step = refusal.steps[0]!;
  assert.deepEqual([evaluateCondition(step.if, original), evaluateCondition(step.if, context), step.run],
    [false, true, "echo 'Install slot evidence belongs to attempt 1'\nexit 1\n"]);
  for (const [name, job] of Object.entries(install)) assert.equal(evaluateJob(job, context, { jobs: install }), false, name);
});

void test("nightly installs run every platform and manual runs honor their target", async () => {
  const { workflow, workflow: { jobs } } = await readWorkflow("install-runs.yml");
  const runs = [
    { name: "nightly schedule", inputs: {}, github: { event_name: "schedule" }, mac: true },
    { name: "nightly slot", inputs: { slot: "2026-11-26", machines: "home" }, github: { ref: "refs/heads/main" }, mac: true },
    { name: "hand-started Windows", inputs: { "replica-target": "windows" }, mac: false },
    { name: "hand-started all", inputs: { "replica-target": "all", machines: "home" }, mac: true },
    { name: "hand-started macOS", inputs: { "replica-target": "macos", machines: "home" }, mac: true },
    ...["refs/heads/main", "refs/heads/agent/branch"].map(ref => ({ name: ref, inputs: { slot: "" }, github: { ref, run_attempt: "2" }, mac: true })),
  ];
  for (const run of runs) {
    const github = { event_name: "workflow_dispatch", run_attempt: "1", ...run.github };
    const scheduled = github.event_name === "schedule" || Boolean(run.inputs.slot);
    const useWindows = !("replica-target" in run.inputs) || run.inputs["replica-target"] !== "macos";
    const expected = { "admit-slot": Boolean(run.inputs.slot), "harness-preflight": true, "select-build": true, drivers: true,
      archive: !scheduled, "runner-watchdog": !run.inputs.slot, "windows-harness": !run.inputs.slot && useWindows, windows: useWindows, "macos-guest": run.mac };
    const needs = Object.fromEntries(Object.entries(expected).map(([name, enabled]) => [name, { result: enabled ? "success" : "skipped" }]));
    const context = { inputs: run.inputs, github, vars: { CAIRN_INSTALL_MACHINES: scheduled ? "cloud" : "" }, needs: { ...needs, "harness-preflight": configuredInstallRoutes } };
    assert.deepEqual(Object.fromEntries(Object.keys(expected).map(name => [name, evaluateJob(jobs[name], context, { jobs })])), expected, run.name);
    if (scheduled) assert.equal(evaluateJob(jobs["macos-guest"], {
      ...context, vars: { CAIRN_INSTALL_MACHINES: "home" },
      needs: { ...context.needs, windows: { result: "failure", outputs: { "install-outcome": "skipped" } } },
    }, { jobs }), true, `${run.name}: Windows security-state refusal`);
    const windows = jobs.windows as Job & { with: Record<string, string> };
    assert.deepEqual([evaluateExpression(windows.with.machines, context), evaluateExpression(windows.with["macos-member"], context), evaluateExpression(workflow["run-name"], context)],
      [run.inputs.slot ? "cloud" : "home", false, run.inputs.slot ? "Install runs 2026-11-26" : "Install runs"], run.name);
  }
});
function assertWindowsDriverSteps(windows: Workflow): void {
  const prefix = 'node "$env:RUNNER_TEMP\\cairn-drivers\\install-windows.mjs" ';
  const installSteps = windows.jobs["windows-install"]!.steps;
  assert.deepEqual(installSteps.filter(step => ["readiness", "receipt-selection", "inventory"].includes(step.id ?? "")).map(step => step.run), ["receipt-selection", "preflight", "inventory"].map(stage => prefix + stage));
  const uploadIndex = installSteps.findIndex(step => step.name === "Upload Windows install stage receipts"), receiptUpload = installSteps[uploadIndex];
  assert.deepEqual([installSteps[uploadIndex - 1]?.id, installSteps[uploadIndex + 1]?.id, receiptUpload?.with?.name, String(receiptUpload?.with?.path).includes("/machine-ready.json")], ["health", "files-install", "install-stage-receipts-${{ github.run_id }}-${{ github.run_attempt }}-windows-bundle", true]);
  for (const outcome of ["skipped", "failure", "cancelled"])
    assert.equal(evaluateCondition(receiptUpload?.if, { steps: { health: { outcome }, "receipt-selection": { outputs: { machine: "{}" } } } }, { cancelled: outcome === "cancelled" }), true, outcome);
  assert.equal(evaluateCondition(receiptUpload?.if, { steps: { "receipt-selection": { outputs: { machine: "" } } } }), false);
  assert.deepEqual([windows.jobs["windows-install"]?.["timeout-minutes"], ...installSteps.slice(0, uploadIndex + 1).flatMap(step => step["timeout-minutes"] ?? [])], ["${{ inputs.macos-member && 165 || 90 }}", 3, 6, 46, 1, 2]);
  for (const [phase, expected] of [["install", ["inventory", "save", "clear-access", "install", "health", "files-install", "signins", "machine-check", "journey", "access", "browser", "reinstall", "machine-check-reinstall"]], ["uninstall", ["revoke-evidence", "uninstall", "verify", "uninstall-evidence", "restore", "check-signins", "summary", "release-cloud"]]] as const) {
    const job = windows.jobs[`windows-${phase}`]!, steps = job.steps.filter(step => step.run?.startsWith(prefix) && step.run !== `${prefix}pair-release` && !["readiness", "pair-decision", "install-started", "receipt-selection"].includes(step.id ?? "") && (phase === "uninstall" || step.id !== undefined && !["install-evidence", "summary"].includes(step.id)));
    assert.equal(job["runs-on"], "${{ fromJSON(inputs.machines == 'cloud' && vars.CAIRN_CLOUD_WINDOWS_HOST_LABELS || '[\"self-hosted\",\"Windows\",\"cairn-windows-install-guest\"]') }}");
    assert.deepEqual(steps.map(step => [step.run, step.if]), windowsConditions(phase, expected).map((condition, index) => [`${prefix}${expected[index]}`, condition]));
    if (phase === "install") assert.deepEqual(steps.map(step => step.id), expected);
    else assert.deepEqual([job.if?.includes("always()"), job.needs, steps.map(step => step["timeout-minutes"])],
      [true, ["windows-guest-reset", "windows-install", "macos-member", "windows-approve-macos-member"], [2, 18, 5, 2, 8, 2, 1, 1]]);
    const upload = job.steps.find(step => step.uses === "actions/upload-artifact@v4" && String(step.with?.name).startsWith(`windows-${phase === "install" ? "guest" : "uninstall"}-evidence-`));
    const gate = phase === "install" ? "steps.install-evidence.outputs.upload_ready == 'true'" : "steps.uninstall-evidence.outcome == 'success'";
    const suffix = "${{ inputs.install-mode == 'previous-release' && '-previous-release' || '' }}";
    assert.deepEqual([upload?.if, upload?.with?.name, upload?.with?.path], [`\${{ always() && ${gate} }}`, (phase === "install" ? "windows-guest-evidence-${{ github.run_attempt }}" : "windows-uninstall-evidence-${{ github.run_id }}-${{ github.run_attempt }}") + suffix,
      (phase === "install" ? "${{ runner.temp }}/cairn-guest-evidence-${{ github.run_id }}-${{ github.run_attempt }}" : "${{ runner.temp }}/cairn-uninstall-evidence-${{ github.run_id }}-${{ github.run_attempt }}") + suffix + "/"]);
  }
}

void test("Windows nightly publishes disjoint install and uninstall receipts and forwards clean completion", async () => {
  const [{ workflow: windows }, { workflow: install }] = await Promise.all([readWorkflow("install-windows.yml"), readWorkflow("install-runs.yml")]);
  const reset = windows.jobs["windows-guest-reset"]!;
  const producer = windows.jobs["windows-install"]!;
  const uninstall = windows.jobs["windows-uninstall"]!;
  const select = producer.steps.find(step => step.id === "receipt-selection")!;
  const resetContext = { needs: { "windows-guest-reset": { outputs: { checkpoint: "clean-fixture", instance: "host/guest", "reset-attempt": "37-1" } } } };
  assert.equal(reset.outputs?.instance, "${{ steps.reset.outputs.instance }}");
  assert.equal(reset.outputs?.["reset-attempt"], "${{ steps.reset.outputs.attempt }}");
  assert.ok(reset.steps.find(step => step.id === "reset")?.run?.includes("attempt=$env:GITHUB_RUN_ID-$env:GITHUB_RUN_ATTEMPT"));
  assert.equal(evaluateExpression(select.env?.CAIRN_WINDOWS_GUEST_CHECKPOINT, resetContext), "clean-fixture");
  assert.equal(evaluateExpression(select.env?.CAIRN_WINDOWS_GUEST_INSTANCE, resetContext), "host/guest");
  assert.equal(evaluateExpression(select.env?.CAIRN_WINDOWS_GUEST_RESET_ATTEMPT, resetContext), "37-1");
  for (const [machines, requiredHealth, pairControl, explicit, expected] of [
    ["home", "true", "none", "", true], ["cloud", "true", "none", "", false], ["cloud", "true", "none", "aws-selection", true],
    ["home", "false", "none", "", false], ["home", "true", "host", "", false],
  ] as const) {
    assert.equal(evaluateCondition(select.if, { inputs: { machines, "pair-control": pairControl },
      env: { CAIRN_WINDOWS_RECEIPT_MACHINE: explicit, CAIRN_WINDOWS_REQUIRED_HEALTH: requiredHealth } }), expected, machines);
  }
  assert.equal(uninstall.env?.CAIRN_WINDOWS_RECEIPT_MACHINE, "${{ needs.windows-install.outputs.receipt-machine }}");
  const installArtifact = producer.steps.find(step => step.name === "Upload Windows install stage receipts")!;
  const uninstallArtifact = uninstall.steps.find(step => step.id === "uninstall-receipts")!;
  const artifactPrefix = "install-stage-receipts-${{ github.run_id }}-${{ github.run_attempt }}-windows-";
  assert.deepEqual([installArtifact.with?.name, uninstallArtifact.with?.name], [`${artifactPrefix}bundle`, `${artifactPrefix}uninstall`]);
  const paths = (step: Step) => String(step.with?.path).trimEnd().split("\n").map(path => path.slice(path.lastIndexOf("/") + 1));
  assert.deepEqual(paths(installArtifact), ["machine.json", "machine-ready.json", "install.json", "setup.json", "health.json"]);
  assert.deepEqual(paths(uninstallArtifact), ["product-uninstall.json", "nothing-running.json", "keys-removed.json", "owned-files-unchanged.json"]);
  const github = { run_id: "37", run_attempt: "2" };
  for (const [removed, verified, uploaded, expected] of [
    ["success", "success", "success", "37-2"], ["failure", "success", "success", ""],
    ["success", "failure", "success", ""], ["success", "success", "failure", ""], ["skipped", "skipped", "skipped", ""],
  ] as const) {
    const steps = { uninstall: { outcome: removed }, verify: { outcome: verified }, "uninstall-receipts": { outcome: uploaded },
      "install-started": { outputs: { started: String(removed !== "skipped") } } };
    assert.equal(evaluateCondition(uninstallArtifact.if, { steps, env: { CAIRN_WINDOWS_RECEIPT_MACHINE: "selection" } }), removed !== "skipped");
    assert.equal(evaluateCondition(uninstallArtifact.if, { steps, env: { CAIRN_WINDOWS_RECEIPT_MACHINE: "" } }), false);
    assert.equal(evaluateExpression(uninstall.outputs?.["receipt-completed"], { github, steps }), expected);
  }
  assert.equal(windows.on.workflow_call?.outputs["receipt-completed"]?.value, "${{ jobs.windows-uninstall.outputs.receipt-completed }}");
  const result = install.jobs["install-check-result-windows"] as Job & { with: Record<string, string> };
  assert.equal(result.with.completed, "${{ needs.windows.outputs.receipt-completed }}");
});

void test("Install results wait only for their own platform and download per-stage artifacts", async () => {
  const [{ workflow: install }, { workflow: reducer }, { workflow: product }] = await Promise.all([readWorkflow("install-runs.yml"), readWorkflow("install-stage-result.yml"), readWorkflow("installed-product.yml")]);
  for (const [platform, producer] of [["macos", "macos-guest"], ["windows", "windows"]] as const) {
    const job = install.jobs[`install-check-result-${platform}`] as Job & { with: Record<string, string> };
    assert.deepEqual([job?.needs, job?.with.machine], [["admit-slot", "harness-preflight", "select-build", producer], `\${{ needs.${producer}.outputs.receipt-machine }}`]);
    for (const [slot, attempt, result, expected] of [["2026-11-26", "1", "failure", true], ["", "1", "skipped", true], ["2026-11-26", "2", "failure", false]] as const)
      assert.equal(evaluateJob(job, { inputs: { slot }, github: { run_attempt: attempt }, needs: { [producer]: { result }, "admit-slot": { result: slot ? "success" : "skipped" } } }, { jobs: install.jobs }), expected);
  }
  const steps = reducer.jobs.result!.steps;
  const machine: InstallMachine = { platform: "windows", run: "1", attempt: "2", image: "ami-123", instance: "i-456", build: "a".repeat(40) };
  const windows = install.jobs["install-check-result-windows"] as Job & { with: Record<string, string> };
  const producer = evaluateExpression(windows.with["producer-result"], { needs: { windows: { result: "success", outputs: { "desktop-refusal": "1-1:WINDOWS_DESKTOP_NO_SHELL" } } } });
  for (const [marker, expected] of [["true", "success"], ["false", "failure"]]) {
    const notTested = { result: "failure", outputs: { "not-tested": marker } };
    assert.equal(evaluateExpression(windows.with["producer-result"], { needs: { windows: notTested } }), expected, "Windows receipt producer");
    const pair = product.jobs["member-result"]!.steps.find(step => step.env?.PAIR_WINDOWS_HOST_PRODUCERS_PASSED)!;
    assert.equal(evaluateExpression(pair.env!.PAIR_WINDOWS_HOST_PRODUCERS_PASSED, {
      needs: { prepare: { result: "success" }, "windows-pair": notTested },
    }), expected === "success", "Windows pair producer");
    assert.equal(evaluateExpression(pair.env!.PAIR_MACOS_HOST_PRODUCERS_PASSED, {
      vars: { CAIRN_INSTALL_MACHINES: "home" },
      needs: { prepare: { result: "success" }, "mac-pair": { result: "success" }, "windows-member": notTested },
    }), expected === "success", "Mac pair Windows member producer");
  }
  const receipts = installStages.map(stage => ({ ...machine, stage, outcome: "passed" as const }));
  assert.deepEqual([producer, reduceInstall(machine, [{ machine, receipts }], producer === "success").outcome], ["success", "passed"], "earlier desktop refusal");
  assert.deepEqual(["pattern", "merge-multiple"].map(field => steps.find(step => step.id === "receipts")?.with?.[field]), ["install-stage-receipts-${{ github.run_id }}-${{ github.run_attempt }}-${{ inputs.platform }}-*", true]);
  assert.deepEqual([steps.find(step => step.uses === "actions/upload-artifact@v4")?.with?.overwrite, product.jobs.result?.needs], [undefined, ["prepare", "macos", "windows"]]);
});

function assertWindowsNotTestedOutputs(windows: Workflow, member: Workflow) {
  for (const [upload, expected] of [["success", true], ["skipped", true], ["failure", false], ["cancelled", false]]) {
    assert.equal(evaluateExpression(member.jobs["windows-member"]!.outputs?.["not-tested"], { steps: { "not-tested": { outcome: "failure" }, "evidence-upload": { outcome: upload } } }),
      expected, `Windows member evidence upload: ${upload}`);
  }
  for (const step of ["summary", "install-evidence", "evidence-upload"]) {
    const steps = { "not-tested": { outcome: "failure" }, summary: { outcome: "success" },
      "install-evidence": { outcome: "success" }, "evidence-upload": { outcome: "success" } };
    for (const [outcome, expected] of [["success", true], ["skipped", true], ["failure", false], ["cancelled", false]]) {
      assert.equal(evaluateExpression(windows.jobs["windows-install"]!.outputs?.["not-tested"], {
        steps: { ...steps, [step]: { outcome } },
      }), expected, `Windows install ${step}: ${outcome}`);
    }
  }
  for (const [workflow, producers] of [
    [windows, ["windows-install", "windows-approve-macos-member"]], [member, ["windows-member"]],
  ] as const) {
    const result = workflow.jobs["not-tested-result"]!;
    const dependencies = Object.keys(workflow.jobs).filter(job => job !== "not-tested-result");
    assert.deepEqual([...result.needs as string[]].sort(), dependencies.sort());
    assert.equal(evaluateExpression(workflow.on.workflow_call?.outputs["not-tested"]?.value, {
      jobs: { "not-tested-result": { outputs: { "not-tested": "true" } } },
    }), "true", producers[0]);
    const skipped = Object.fromEntries(dependencies.map(job => [job, { result: "skipped" }]));
    for (const producer of producers) {
      const reported = { ...skipped, [producer]: { result: "failure", outputs: { "not-tested": "true" } } };
      assert.equal(evaluateJob(result, { needs: reported }), true, `${producer}: result runs after failure`);
      assert.equal(evaluateExpression(result.steps[0]!.env!.NOT_TESTED, { needs: reported }), true, producer);
      for (const dependency of dependencies.filter(job => job !== producer)) {
        for (const [status, expected] of [["success", true], ["skipped", true], ["failure", false], ["cancelled", false]]) {
          const needs = { ...reported, [dependency]: { result: status } };
          assert.equal(evaluateExpression(result.steps[0]!.env!.NOT_TESTED, { needs }), expected, `${producer} with ${dependency}: ${status}`);
        }
      }
      for (const [status, marker, expected] of [
        ["failure", "false", false], ["skipped", "false", false], ["cancelled", "true", false],
      ]) {
        const needs = { ...skipped, [producer]: { result: status, outputs: { "not-tested": marker } } };
        assert.equal(evaluateExpression(result.steps[0]!.env!.NOT_TESTED, { needs }), expected, `${producer}: ${status}, not-tested ${marker}`);
      }
    }
  }
}

void test("replica install and cleanup preserve platform boundaries and sign-in ordering", async () => {
  const { workflow: nightly } = await readWorkflow("nightly.yml");
  const { workflow } = await readWorkflow("install-runs.yml");
  const { workflow: windows } = await readWorkflow("install-windows.yml");
  assert.deepEqual([workflow.concurrency, workflow.on.schedule], [{ group: "install-runs", "cancel-in-progress": false }, [{ cron: "0 7 * * *" }]]);
  assert.deepEqual([Object.keys(workflow.on).sort(), Object.keys(windows.on)], [["schedule", "workflow_dispatch"], ["workflow_call"]]);
  const { workflow: member } = await readWorkflow("install-windows-member.yml");
  const { workflow: product } = await readWorkflow("installed-product.yml");
  assert.deepEqual([workflow.jobs.windows, workflow.jobs["macos-guest"], product.jobs["windows-member"]].map(job => job!.concurrency),
    ["replica-windows", "replica-machines", "replica-windows-member"].map(group => ({ group, "cancel-in-progress": false })));
  assert.deepEqual([workflow.jobs.windows, product.jobs["windows-member"]].map(job => (job as Job & { uses: string }).uses), ["./.github/workflows/install-windows.yml", "./.github/workflows/install-windows-member.yml"]);
  assert.deepEqual(workflow.jobs["macos-guest"]!.needs, ["harness-preflight", "archive", "select-build", "drivers"]);
  const memberJob = member.jobs["windows-member"]!;
  assert.deepEqual([member.jobs["windows-member-guest-reset"]!.needs, memberJob.needs], [undefined, "windows-member-guest-reset"]);
  assert.deepEqual([memberJob["timeout-minutes"], memberJob.steps.find(step => step.id === "start-member")?.["timeout-minutes"]], [285, 210]);
  const finish = memberJob.steps.find(step => step.run?.endsWith('install-windows-member.mjs" finish'))!;
  assert.equal(finish.if, "${{ !cancelled() && steps.start-member.outputs.worker_started == 'true' }}");
  assert.ok(Number(finish?.["timeout-minutes"]) * 60_000 > WINDOWS_MEMBER_FINISH_CEILING_MS, "the finish step outlasts the member worker");
  const restore = member.jobs["windows-member-guest-restore"]!;
  assert.equal(evaluateExpression(restore.env!.MEMBER_RESULT, { needs: { "windows-member": { result: "failure", outputs: { "not-tested": "true" } } } }),
    "success", "retain Windows member restore decision");
  assert.equal(evaluateExpression(restore.env!.MEMBER_RESULT, { needs: { "windows-member": { result: "failure", outputs: { "not-tested": "false" } } } }),
    "failure", "retain real failure for Windows member restore");
  assertWindowsNotTestedOutputs(windows, member);
  assert.deepEqual([restore.needs, restore.if], [["windows-member-guest-reset", "windows-member"], "${{ always() && (inputs.product-pair == false || github.run_attempt == '1') && needs.windows-member-guest-reset.result != 'skipped' }}"]);
  const stop = restore.steps.find(step => step.run?.includes("windows stop"))!.run!;
  assert.ok(stop.includes("$env:MEMBER_RESULT -ne 'success'"));
  const hostSteps = workflow.jobs["macos-guest"]!.steps;
  assert.ok(Number(workflow.jobs["macos-guest"]!["timeout-minutes"]) > hostSteps.filter(step => step.id !== "capture" && !step.run?.endsWith(" capture-cleanup")).reduce((total, step) => total + (step["timeout-minutes"] ?? 0), 0), "Mac job leaves time to publish receipts after a step timeout");
  assert.equal(hostSteps.find(step => step.id === "teardown")?.["timeout-minutes"], 320);
  const pairSteps = product.jobs["mac-pair"]!.steps;
  const joinUpload = pairSteps.findIndex(step => step.id === "join-upload");
  assert.ok(joinUpload > pairSteps.findIndex(step => String(step.with?.script).includes("'export-join'")) && joinUpload < pairSteps.findIndex(step => step.id === "teardown"));
  assert.equal(pairSteps[joinUpload]?.with?.path, "${{ runner.temp }}/cairn-member-join/join-address.txt");
  assertReadinessGate(pairSteps[joinUpload], "run");
  assertReadinessGate(hostSteps.find(step => step.id === "teardown"), "readiness");
  for (const environment of [memberJob.env, windows.env]) assert.deepEqual([environment?.CAIRN_INSTALL_BUILD, environment?.CAIRN_INSTALL_DOWNLOADS], ["${{ inputs.install-build }}", "${{ inputs.downloads }}"]);
  assert.deepEqual(workflow.jobs.windows!.needs, ["harness-preflight", "archive", "select-build", "drivers", "windows-harness"]);
  const preflight = workflow.jobs["harness-preflight"]!;
  const route = preflight.steps.find(step => step.id === "routing");
  assert.deepEqual([preflight.needs, route?.run, route?.env?.INSTALL_SLOT], ["admit-slot", "node packages/journeys/support/install-preflight.mts route-machines", "${{ inputs.slot }}"]);
  assert.ok(preflight.steps.every(step => !step.run?.includes(" prepare ")));
  assert.deepEqual(Object.entries(workflow.jobs).filter(([name, job]) => !["admit-slot", "harness-preflight", "confirm-slot-attempt"].includes(name) && ![job.needs].flat().includes("harness-preflight")), []);
  for (const [role, reset] of [["host", windows.jobs["windows-guest-reset"]!], ["member", member.jobs["windows-member-guest-reset"]!]] as const) {
    const prepare = reset.steps.findIndex(step => step.run?.includes("windows prepare") && step.run.includes("harness blocked:"));
    const pause = reset.steps.findIndex(step => step.run?.endsWith(` maintenance ${role} pause`));
    assert.ok(prepare >= 0 && prepare < pause);
    assert.equal(reset.steps[pause]?.if, undefined);
  }
  const release = workflow.jobs["windows-release"]!;
  assert.deepEqual(release.needs, ["harness-preflight", "windows"]);
  assert.equal(evaluateJob(release, { github: { event_name: "workflow_dispatch" }, inputs: { machines: "home" }, vars: {}, needs: { "harness-preflight": { result: "success" }, windows: { result: "failure" } } }), true);
  assert.deepEqual([release["runs-on"], release.env?.CAIRN_WINDOWS_GUEST_CONFIG], [["self-hosted", "Windows", "replica"], "${{ vars.CAIRN_WINDOWS_GUEST_CONFIG }}"]);
  const releaseCommand = release.steps.find(step => step.run?.includes("windows stop"))!.run!;
  assertWindowsEvidenceBeforeStop(release, "host");
  assertWindowsEvidenceBeforeStop(restore, "member");
  for (const fragment of ["windows stop $config.vm", "exit $LASTEXITCODE"]) assert.ok(releaseCommand.includes(fragment), fragment);
  const selection = workflow.jobs["select-build"]!.steps.find(step => step.id === "select")!;
  const dispatchBuild = "b".repeat(40), workflowSha = "a".repeat(40);
  const schedule = { github: { event_name: "schedule", sha: workflowSha, run_attempt: "1" }, inputs: { "install-build": dispatchBuild }, vars: { CAIRN_INSTALL_MACHINES: "cloud" } };
  assert.equal(evaluateExpression(selection.env?.REQUESTED_BUILD, schedule), workflowSha);
  const dispatch = { ...schedule, github: { event_name: "workflow_dispatch", sha: workflowSha, token: "test-token" } };
  const slot = { ...dispatch, inputs: { ...dispatch.inputs, slot: "2026-11-26" } };
  for (const [context, expected] of [[slot, [dispatchBuild, "2026-11-26", "test-token"]], [dispatch, [dispatchBuild, null, ""]]] as const)
    assert.deepEqual(["REQUESTED_BUILD", "INSTALL_SLOT", "PUBLISHER_TOKEN"].map(field => evaluateExpression(selection.env?.[field], context)), expected);
  for (const result of ["success", "skipped", "failure"]) {
    const needs = { "harness-preflight": configuredInstallRoutes, archive: { result: "skipped" }, "select-build": { result }, drivers: { result: "success" }, windows: { result: "success" }, "windows-release": { result: "skipped" }, "windows-harness": { result: "success" } };
    for (const name of ["windows", "macos-guest"])
      assert.equal(evaluateJob(workflow.jobs[name], { ...schedule, needs }), result === "success", `${name} with build selection ${result}`);
  }
  assert.deepEqual([selection.if, selection.run], [undefined, "node ci/select-install-build.mts"]);
  assert.deepEqual((workflow.jobs.windows as Job & { with: Record<string, string> }).with, { "install-mode": "current", "install-build": "${{ needs['select-build'].outputs['build'] }}", downloads: "${{ needs.select-build.outputs.downloads }}",
    "macos-member": "${{ (inputs.pair-control || 'none') != 'none' }}", machines: "${{ (github.event_name == 'schedule' && 'home' || !inputs.slot && inputs.machines || vars.CAIRN_INSTALL_MACHINES || 'home') }}",
    "files-install": "${{ inputs.windows-files-install == true }}", "pair-control": "${{ github.event_name == 'workflow_dispatch' && inputs.pair-control || 'none' }}" });
  assert.equal(windows.env?.CAIRN_WINDOWS_CLOUD_ATTEMPT, "${{ inputs.machines == 'cloud' }}");
  assert.deepEqual([windows.jobs["windows-install"]!.outputs?.["install-attempt"], windows.jobs["windows-uninstall"]!.env?.CAIRN_WINDOWS_INSTALL_ATTEMPT, windows.jobs["windows-uninstall"]!.steps.find(step => step.run?.endsWith('" uninstall'))?.id], ["${{ steps.inventory.outputs.install-attempt }}", "${{ needs.windows-install.outputs.install-attempt }}", "uninstall"]);
  assert.deepEqual(["CAIRN_INSTALL_BUILD", "CAIRN_INSTALL_DOWNLOADS"].map(name => workflow.jobs["macos-guest"]!.env?.[name]),
    ["${{ needs['select-build'].outputs['build'] }}", "${{ needs.select-build.outputs.downloads }}"]);
  for (const name of ["archive", "macos-guest", ...Object.keys(windows.jobs)]) {
    assert.equal(nightly.jobs[name], undefined, name);
    for (const reporter of ["guard-catches", "timing-comment", "triage"]) assert.ok(!nightly.jobs[reporter]!.needs?.includes(name), `${reporter}: ${name}`);
  }
  const archive = workflow.jobs.archive as Job & { uses: string };
  assert.deepEqual([evaluateJob(archive, schedule), archive.uses, archive.permissions?.contents], [false, "./.github/workflows/build-archive.yml", "write"]);
  assert.deepEqual(["windows-guest-reset", "windows-install", "windows-guest-save"].map(name => windows.jobs[name]!.needs), [undefined, ["windows-guest-reset", "pair-clock"], ["windows-guest-reset", "windows-uninstall"]]);
  const { workflow: build } = await readWorkflow("build-archive.yml");
  assert.deepEqual([Object.hasOwn(build.on, "workflow_call"), build.concurrency.group, build.jobs.archive!.steps.some(step => step.id === "published")],
    [true, "build-archive-${{ inputs.release-tag && 'release-notes' || github.sha }}", true]);
  const { "macos-member": macMemberJob, ...windowsJobs } = windows.jobs;
  assert.deepEqual(macMemberJob!.concurrency, workflow.jobs["macos-guest"]!.concurrency, "macos-member");
  for (const job of Object.values(windowsJobs)) assert.equal(job.concurrency, undefined);
  assertWindowsDriverSteps(windows);
  assert.ok(windows.jobs["windows-install"]!.steps.find(step => step.id === "journey")?.name?.includes("installed CLI lifecycle"));
  assert.equal(windows.jobs["windows-approve-macos-member"]!.steps.find(step => step.id === "share-join")?.with?.name, "windows-pair-join-${{ github.run_id }}-${{ github.run_attempt }}");
  assert.deepEqual([windows.jobs["macos-member"]!.needs, windows.jobs["windows-approve-macos-member"]!.needs], ["pair-clock", "windows-install"]);
  const reinstall = windows.jobs["windows-approve-macos-member"]!.steps.find(step => String(step.with?.name).startsWith("windows-paired-reinstall-evidence-"));
  assert.deepEqual([reinstall?.if, reinstall?.with?.path], ["${{ always() && steps.reinstall-evidence.outputs.upload_ready == 'true' }}", "${{ runner.temp }}/cairn-guest-evidence-${{ github.run_id }}-${{ github.run_attempt }}/"]);
  assert.deepEqual([workflow.jobs.drivers!.steps.find(step => step.uses === "actions/upload-artifact@v4")?.with?.name, workflow.jobs.drivers!["runs-on"]], ["install-drivers-${{ github.sha }}", "ubuntu-latest"]);
  assert.equal(workflow.jobs["select-build"]!.steps.find(step => step.id === "route"), undefined);
  for (const [name, job] of [["macos-guest", workflow.jobs["macos-guest"]!], ...Object.entries(windows.jobs), ...Object.entries(member.jobs)] as const) {
    assert.ok(!job.steps.some(step => /^(?:actions\/checkout|pnpm\/)/u.test(step.uses ?? "") || /\b(?:pnpm|turbo)\b/u.test(step.run ?? "")), name);
    if (job.steps.some(step => step.run?.includes("cairn-drivers"))) assert.equal(job.steps.find(step => step.uses === "actions/download-artifact@v4")?.with?.name, "install-drivers-${{ github.sha }}", name);
  }
  assert.ok(![windows.jobs["windows-install"]!, ...windows.jobs["windows-install"]!.steps].some(entry => Object.hasOwn(entry.env ?? {}, "CAIRN_BOOTSTRAP_TOKEN")));
  const harness = nightly.jobs.journeys!.steps.find(step => step.name === "Journey harness")!.run!;
  for (const file of ["install-inventory.test.mts", "install-macos.test.mts", "install-macos-host-guest.test.mts", "install-member.test.mts", "install-macos-member.test.mts", "install-windows-member.test.mts"]) assert.ok(harness.includes(`test/${file}`), file);
});

void test("package and Vitest runners share the configured runner timeout", () => {
  const timeout = readTestTimeout(), hang = readTestTimeout(undefined, "hangCeilingMs");
  assert.equal(hang, 120000); assert.ok(hang < timeout);
  for (const value of [undefined, 0, -1, "100", timeout, timeout + 1]) assert.throws(() => readTestTimeout(JSON.stringify({ testTimeoutMs: timeout, hangCeilingMs: value }), "hangCeilingMs"));
  assert.deepEqual(packageTestOptions(["--test", "--test-reporter=spec"], undefined, 4), ["--test", "--test-reporter=spec", `--test-timeout=${timeout}`, "--test-concurrency=4"]);
  assert.equal(readTestTimeout('{"testTimeoutMs":1234}'), 1234);
  for (const source of ["{}", '{"testTimeoutMs":0}', '{"testTimeoutMs":-1}', '{"testTimeoutMs":"100"}', "{"]) assert.throws(() => readTestTimeout(source));
  for (const config of [coreConfig, corpusConfig, evalConfig, mcpConfig]) assert.equal(config.test?.testTimeout, timeout);
  for (const config of [corpusConfig, evalConfig]) assert.equal(config.test?.hookTimeout, hang);
});
void test("the Turbo test task passes both concurrency overrides through to packages", async () => {
  const turbo = JSON.parse(await readFile(new URL("../turbo.json", import.meta.url), "utf8")) as { tasks: { test: { passThroughEnv: string[] } } };
  for (const variable of ["CAIRN_TEST_CONCURRENCY", "CAIRN_WEB_TEST_CONCURRENCY"]) assert.ok(turbo.tasks.test.passThroughEnv.includes(variable), variable);
});
void test("every Vitest config caps its workers with the test concurrency override", async () => {
  for (const config of [coreConfig, corpusConfig, evalConfig, mcpConfig]) assert.equal(config.test?.maxWorkers, readTestConcurrency());
  const saved = process.env.CAIRN_TEST_CONCURRENCY;
  try {
    for (const [index, path] of ["../packages/core/vitest.config.ts", "../packages/corpus-core/vitest.config.ts", "../packages/corpus-core/eval/vitest.config.ts", "../packages/mcp/vitest.config.ts"].entries()) {
      // 5 is above every CPU-bounded default, so only the override can produce it.
      process.env.CAIRN_TEST_CONCURRENCY = "5";
      const loaded = await import(`${new URL(path, import.meta.url).href}?override=${index}`) as { default: typeof coreConfig };
      assert.equal(loaded.default.test?.maxWorkers, 5, path);
      process.env.CAIRN_TEST_CONCURRENCY = "0";
      await assert.rejects(import(`${new URL(path, import.meta.url).href}?malformed=${index}`), /CAIRN_TEST_CONCURRENCY must be a positive integer, got "0"/u, path);
    }
  } finally {
    if (saved === undefined) delete process.env.CAIRN_TEST_CONCURRENCY;
    else process.env.CAIRN_TEST_CONCURRENCY = saved;
  }
});
const DRAFT_CONDITION = "github.event_name == 'push' || github.event.pull_request.draft == false";
const RUNS_ON_DRAFTS = new Set(["ci.yml ci-result"]);
function assertDraftConditions(workflow: Workflow, name: string): void {
  if (!Object.hasOwn(workflow.on, "pull_request")) return;
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    if (RUNS_ON_DRAFTS.has(`${name} ${jobName}`)) continue;
    if (name === "ci.yml" && jobName === "coverage") {
      for (const [event_name, draft] of [["push", false], ["pull_request", true], ["pull_request", false]] as const) {
        assert.equal(evaluateJob(job, { github: { event_name, event: { pull_request: { draft } } }, needs: { route: { result: "success" } } }), event_name === "pull_request" && !draft);
      }
      continue;
    }
    assert.ok(job.if?.includes(DRAFT_CONDITION), `${name} ${jobName} must skip draft pull requests`);
  }
}
void test("only ci-result can run on drafts", async () => {
  const fixture = (condition?: string, jobName = "check") => ({ on: { pull_request: {} }, jobs: { [jobName]: { if: condition } } }) as unknown as Workflow;
  assert.throws(() => assertDraftConditions(fixture(), "fixture"), /must skip draft pull requests/u);
  assert.throws(() => assertDraftConditions(fixture(undefined, "ci-result"), "fixture"), /must skip draft pull requests/u);
  assert.doesNotThrow(() => assertDraftConditions(fixture(undefined, "ci-result"), "ci.yml"));
  assert.doesNotThrow(() => assertDraftConditions(fixture(DRAFT_CONDITION), "fixture"));
  assert.throws(() => assertDraftConditions(fixture(), "fast-ci.yml"), /must skip draft pull requests/u);
  const names = (await readdir(workflowRoot)).filter((name) => /\.ya?ml$/u.test(name));
  assert.ok(names.length > 0, "workflow scan must not be empty");
  for (const name of names) assertDraftConditions((await readWorkflow(name)).workflow, name);
});
void test("ci-result fails on a draft pull request before anything else runs", async () => {
  const job = (await readWorkflow("ci.yml")).workflow.jobs["ci-result"]!;
  const contexts = {
    draft: { event_name: "pull_request", event: { pull_request: { draft: true } } },
    ready: { event_name: "pull_request", event: { pull_request: { draft: false } } },
    push: { event_name: "push", event: {} },
  };
  for (const [name, github] of Object.entries(contexts)) assert.equal(evaluateJob(job, { github }), true, `ci-result must run on ${name}`);
  const [draftStep, ...rest] = job.steps;
  assert.deepEqual(Object.fromEntries(Object.entries(contexts).map(([name, github]) => [name, evaluateCondition(draftStep!.if, { github })])), { draft: true, ready: false, push: false });
  assert.match(draftStep!.run ?? "", /\nexit 1\n?$/u);
  assert.ok(rest.length > 0 && rest.every((step) => step.if === undefined), "later steps must stop after the draft step fails");
});
void test("all boundary guards run exactly once in rest and never in dedicated jobs", async () => {
  const { workflow } = await readWorkflow("ci.yml");
  for (const guard of ["Contract generated-artifact drift", "Static web build assertion", "Web boundary red proofs"]) {
    for (const shard of ["cli", "sidecar", "rest"]) assert.equal(workflow.jobs[`build-test-${shard}`]!.steps.filter((step) => step.name === guard).length, shard === "rest" ? 1 : 0, `${guard}: ${shard}`);
  }
  assert.equal(workflow.jobs.route!.outputs?.selection, undefined);
});

void test("config and install guide checks run once and remain required on docs-only PRs", async () => {
  const { workflow } = await readWorkflow("ci.yml");
  assert.deepEqual(workflow.on.pull_request, { types: ["opened", "synchronize", "reopened", "ready_for_review"] });
  const checks = workflow.jobs.checks!;
  assert.ok(!checks.if?.includes("docs_only"));
  const guard = checks.steps.find((step) => step.name === "Config guard and red proof")!;
  assert.equal(guard.if, undefined);
  assert.equal(guard.run, "pnpm config:guard\nnode scripts/check-config-guard.mts --prove-red scripts/__config_guard_fixtures__\nnode scripts/check-retired-key-guard.mts --prove-red\n");
  assert.equal(Object.values(workflow.jobs).flatMap((job) => job.steps).filter((step) => step.run?.split("\n").includes("pnpm config:guard")).length, 1);
  assert.ok(workflow.jobs["ci-result"]!.needs?.includes("checks"));
  assert.equal(checks.steps.find((step) => step.run === "node --test scripts/install-guide-commands.test.mts")?.if, "needs.route.outputs.docs_only == 'true'");
  const heavySteps = checks.steps.slice(checks.steps.findIndex((step) => step.run === "node --test scripts/install-guide-commands.test.mts") + 1);
  const isSecretScan = (step: Step) => step.name?.toLowerCase().includes("gitleaks") === true;
  assert.ok(heavySteps.some((step) => !isSecretScan(step)));
  assert.ok(heavySteps.filter((step) => !isSecretScan(step)).every((step) => step.if?.startsWith("needs.route.outputs.docs_only == 'false'")));
  // A document can hold a secret too, and no later run scans it.
  for (const steps of [checks.steps, (await readWorkflow("fast-ci.yml")).workflow.jobs["fast-ci"]!.steps]) {
    assert.deepEqual(steps.filter(isSecretScan).map((step) => step.if), Array(2).fill("github.event_name == 'pull_request'"));
  }
  assert.deepEqual(checks.steps.filter((step) => step.env?.DOCS_ONLY).map((step) => [step.env?.DOCS_ONLY, step.run]), [["${{ needs.route.outputs.docs_only }}", 'echo "$SELECTION_MODE"\ncase "$DOCS_ONLY" in\n  true|false) ;;\n  *) echo \'Docs-only selection is missing.\' >&2; exit 1 ;;\nesac\n']]);
  const names = await readdir(workflowRoot);
  assert.ok(!names.includes("config-guard.yml"));
  assert.ok(!names.includes("install-guide.yml"));
  assert.ok(names.includes("powershell-choke-point.yml"));
});

function assertNightlyRunners(workflow: Workflow): void {
  assert.equal(workflow.jobs.route, undefined);
  assert.equal(workflow.jobs.select?.outputs?.run, "${{ steps.select.outputs.run }}");
  for (const name of ["select", "checks", "guard-checks", "guard-catches", "journeys", "nightly-result", "timing-comment", "triage"]) {
    assert.equal(workflow.jobs[name]?.["runs-on"], "ubuntu-latest", name);
  }
  for (const name of ["checks", "guard-checks", "guard-catches", "timing-comment", "triage"]) {
    const job = workflow.jobs[name]!;
    assert.ok(job.needs?.includes("select"), name);
    assert.match(job.if ?? "", /^\$\{\{ (!cancelled\(\)|always\(\)) /u, name);
  }
  assert.equal(workflow.jobs["windows-legs"]?.["runs-on"], "windows-latest");
  assert.equal(workflow.jobs.windows?.["runs-on"], "ubuntu-latest");
  assert.equal(workflow.jobs.macos?.["runs-on"], "macos-latest");
  assert.deepEqual(workflow.jobs["windows-restart"]?.["runs-on"], ["self-hosted", "Windows", "replica"]);
  assert.match(workflow.jobs["windows-legs"]?.if ?? "", /^\$\{\{ !cancelled\(\) /u);
  assert.match(workflow.jobs.windows?.if ?? "", /^\$\{\{ always\(\) /u);
}
void test("nightly runs Linux, Windows, and macOS suites on GitHub-hosted runners and keeps windows-restart on replica", async () => {
  const { workflow } = await readWorkflow("nightly.yml");
  const rejected = structuredClone(workflow);
  rejected.jobs.checks = { ...rejected.jobs.checks!, "runs-on": "self-hosted" };
  assert.throws(() => assertNightlyRunners(rejected), assert.AssertionError);
  assertNightlyRunners(workflow);
});

void test("Windows-only nightly dispatch has its own run title and queue", async () => {
  const { workflow } = await readWorkflow("nightly.yml");
  const github = { event_name: "workflow_dispatch", ref: "refs/tags/build-target" };
  const dispatch = { github, inputs: { "windows-only": true } };
  const probe = { github, inputs: { ...dispatch.inputs, "runner-probe": "runner" } };
  const full = { github, inputs: { "windows-only": false } };
  assert.equal(evaluateExpression(workflow["run-name"], dispatch), "Nightly Windows only");
  assert.equal(evaluateExpression(workflow.concurrency.group, dispatch), "nightly-windows-refs/tags/build-target");
  assert.equal(evaluateExpression(workflow["run-name"], probe), "Runner probe");
  assert.equal(evaluateExpression(workflow.concurrency.group, probe), "nightly-refs/tags/build-target");
  assert.equal(evaluateExpression(workflow["run-name"], full), "Nightly");
  assert.deepEqual(workflow.on.workflow_dispatch.inputs["windows-only"], {
    description: "Run only Windows tests", type: "boolean", default: false,
  });
});

void test("Windows-only nightly bypasses SHA selection", async () => {
  const { workflow: { jobs } } = await readWorkflow("nightly.yml");
  const context = {
    github: { event_name: "workflow_dispatch" },
    inputs: { "windows-only": true, "runner-probe": "" },
    vars: {},
    needs: { select: { result: "skipped", outputs: {} } },
  };
  for (const job of [jobs["windows-legs"], jobs.windows]) {
    assert.equal(evaluateJob(job, context), true);
    assert.equal(evaluateJob(job, { ...context, inputs: { ...context.inputs, "runner-probe": "runner" } }), false);
  }
  assert.equal(evaluateJob(jobs.select, context), false);
});

for (const name of ["macos", "checks", "guard-checks", "guard-catches", "journeys", "timing-comment", "triage"]) {
  void test(`Windows-only nightly disables ${name}`, async () => {
    const { workflow: { jobs } } = await readWorkflow("nightly.yml");
    const context = {
      github: { event_name: "workflow_dispatch", ref: "refs/heads/main" },
      needs: { select: { result: "success", outputs: { run: "true" } } },
    };
    assert.equal(evaluateJob(jobs[name], { ...context, inputs: { "windows-only": true } }), false);
    assert.equal(evaluateJob(jobs[name], { ...context, inputs: { "windows-only": false } }), true);
  });
}

void test("Windows-only nightly result requires a successful Windows job", async () => {
  const { workflow: { jobs } } = await readWorkflow("nightly.yml");
  const aggregate = jobs["nightly-result"]!;
  const failStep = aggregate.steps.find(step => step.run === "exit 1");
  assert.ok(failStep?.if);
  for (const status of ["success", "failure", "cancelled", "skipped"]) {
    const context = {
      github: { event_name: "workflow_dispatch" },
      inputs: { "windows-only": true },
      vars: { CI_RUNNER: "ubicloud" },
      needs: Object.fromEntries((aggregate.needs as string[]).map(name => [name, { result: name === "windows" ? status : "skipped" }])),
    };
    assert.equal(evaluateJob(aggregate, context), true, status);
    assert.equal(evaluateCondition(failStep.if, context), status !== "success", status);
  }
});

void test("the windows job fails unless every leg passed and skips only when no leg was selected", async () => {
  const { workflow: { jobs } } = await readWorkflow("nightly.yml");
  const aggregate = jobs.windows!;
  assert.deepEqual(aggregate.needs, ["select", "windows-legs"]);
  assert.equal(jobs["windows-legs"]!.strategy?.["fail-fast"], false);
  assert.deepEqual(aggregate.steps.map(step => [step.run, step.env?.LEGS]), [['test "$LEGS" = success', "${{ needs['windows-legs'].result }}"]]);
  for (const [windowsOnly, run, result, selected] of [[false, "true", "success", true], [false, "true", "cancelled", true], [false, "true", "failure", true],
    [false, "true", "skipped", true], [true, "", "cancelled", true], [false, "false", "skipped", false]] as const) {
    const context = { inputs: { "windows-only": windowsOnly, "runner-probe": "" }, needs: { select: { result: "success", outputs: { run } }, "windows-legs": { result } } };
    assert.equal(evaluateCondition(aggregate.if, context), selected, result);
    assert.equal(evaluateCondition(aggregate.if, context, { cancelled: true }), selected, result);
    assert.equal(evaluateExpression(aggregate.steps[0]!.env?.LEGS, context), result);
  }
});

type Leg = Readonly<{ leg: string; packages: string; shard?: string; files?: string }>;
const WINDOWS_NEVER = ["@cairn/web", "@cairn/journeys"];

function assertWindowsLegs(legs: readonly Leg[], testPackages: readonly string[]): void {
  const named = (leg: Leg, flag: "--only" | "--exclude") => [...leg.packages.matchAll(new RegExp(`${flag} (\\S+)`, "gu"))].map(match => match[1]!);
  for (const leg of legs) for (const name of named(leg, "--only")) assert.ok(testPackages.includes(name), `${leg.leg}: ${name} has no test task`);
  for (const name of testPackages) {
    const running = legs.filter(leg => named(leg, "--only").length > 0 ? named(leg, "--only").includes(name) : !named(leg, "--exclude").includes(name));
    if (WINDOWS_NEVER.includes(name)) { assert.deepEqual(running, [], name); continue; }
    if (running.length === 1 && running[0]!.shard === undefined) continue;
    const total = running.length;
    assert.ok(total > 0, `${name} runs in no leg`);
    assert.deepEqual(running.map(leg => leg.shard).sort(), Array.from({ length: total }, (unused, index) => `${index + 1}/${total}`), name);
  }
}

void test("every package with tests runs in exactly one Windows leg or one complete set of shards", async () => {
  const testPackages: string[] = [];
  for (const root of ["packages", "apps"]) {
    for (const entry of await readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const manifest = JSON.parse(await readFile(join(root, entry.name, "package.json"), "utf8")) as { name: string; scripts?: { test?: string } };
      if (manifest.scripts?.test) testPackages.push(manifest.name);
    }
  }
  const accepted: Leg[] = [{ leg: "a 1/2", shard: "1/2", packages: "--only a" }, { leg: "a 2/2", shard: "2/2", packages: "--only a" }, { leg: "rest", packages: "--exclude a" }];
  assertWindowsLegs(accepted, ["a", "b"]);
  assert.throws(() => assertWindowsLegs(accepted.slice(1), ["a", "b"]), assert.AssertionError);
  const { workflow: { jobs } } = await readWorkflow("nightly.yml");
  assertWindowsLegs(jobs["windows-legs"]!.strategy!.matrix!.include as readonly Leg[], testPackages);
});

void test("each Windows leg runs its own shard, and only the cli legs run two test files at a time", async () => {
  const legs = (await readWorkflow("nightly.yml")).workflow.jobs["windows-legs"]!;
  assert.deepEqual([legs.env?.CAIRN_TEST_SHARD, legs.env?.CAIRN_TEST_CONCURRENCY], ["${{ matrix.shard }}", "${{ matrix.files }}"]);
  for (const { leg, files } of legs.strategy!.matrix!.include as readonly Leg[]) assert.equal(files, leg.startsWith("cli ") ? "2" : undefined, leg);
});

void test("nightly result depends only on test jobs", async () => {
  const { workflow: { jobs } } = await readWorkflow("nightly.yml");
  const result = jobs["nightly-result"]!;
  assert.deepEqual(result.needs, ["windows", "windows-restart", "macos", "checks", "journeys"]);
  for (const name of ["nightly-result", "windows-restart"]) assert.ok(jobs.triage?.needs?.includes(name), name);
  const fail = (job: string, status: string, runner = "auto") => evaluateCondition(result.steps.find(step => step.run === "exit 1")?.if, {
    github: { event_name: "schedule" }, inputs: {}, vars: { CI_RUNNER: runner },
    needs: Object.fromEntries((result.needs as string[]).map(name => [name, { result: name === job ? status : "success" }])),
  });
  assert.deepEqual(["windows", "macos", "checks", "journeys"].map(job => fail(job, "failure", "ubicloud")), [true, true, true, true]);
  assert.deepEqual([fail("", ""), fail("windows", "skipped"), fail("windows", "skipped", "ubicloud")], [false, true, true]);
  for (const name of ["guard-checks", "guard-catches", "timing-comment", "triage"]) {
    assert.equal(jobs[name]?.["continue-on-error"], true, name);
  }
});
void test("nightly result fails when only the scheduled Windows restart fails", async () => {
  const { workflow: { jobs } } = await readWorkflow("nightly.yml");
  const aggregate = jobs["nightly-result"]!;
  const failStep = aggregate.steps.find(step => step.run === "exit 1");
  const result = (event: string, restart: string, regular: string, runnerProbe = "") => {
    const jobResults = new Map([
      ["windows", regular], ["macos", regular], ["checks", regular], ["journeys", regular], ["windows-restart", restart],
    ]);
    const context = {
      github: { event_name: event }, inputs: { "runner-probe": runnerProbe }, vars: { CI_RUNNER: "auto" },
      needs: Object.fromEntries((aggregate.needs as string[]).map(name => [name, { result: jobResults.get(name) }])),
    };
    if (!evaluateJob(aggregate, context)) return "skipped";
    return evaluateCondition(failStep?.if, context) ? "failure" : "success";
  };
  assert.equal(result("schedule", "failure", "success"), "failure");
  assert.equal(result("schedule", "failure", "skipped"), "failure");
  assert.equal(result("schedule", "skipped", "skipped"), "failure");
  assert.equal(result("schedule", "success", "skipped"), "success");
  assert.equal(result("workflow_dispatch", "skipped", "success"), "success");
  assert.equal(result("workflow_dispatch", "skipped", "skipped", "probe"), "skipped");
});
void test("public download secrets reach only two main-only steps in the environment, on fresh runners with no package cache", async () => {
  const { workflow: build } = await readWorkflow("build-archive.yml");
  assert.deepEqual(Object.keys(build.on).sort(), ["push", "workflow_call", "workflow_dispatch"]);
  for (const name of ["publish", "page"]) {
    const job = build.jobs[name]!;
    assert.deepEqual([job.environment, job["runs-on"], job.env], ["public-downloads", "ubuntu-latest", undefined], name);
    assert.ok(job.if?.includes("github.event_name == 'push'") && job.if.includes("github.ref == 'refs/heads/main'"), name);
    assert.ok(job.steps.every(step => step.with?.cache === undefined), `${name} restores a cache`);
  }
  const secretSteps = Object.entries(build.jobs).flatMap(([name, job]) => [...(job.env ? [{ name: "(job)", env: job.env }] : []), ...job.steps]
    .filter(step => Object.values(step.env ?? {}).some(value => value.includes("secrets."))).map(step => `${name}: ${step.name}`));
  assert.deepEqual(secretSteps, ["publish: Publish build-${{ github.sha }} publicly", "page: Deploy the download page for build-${{ github.sha }} and prune public builds"]);
  const dispatch = { github: { event_name: "workflow_dispatch", ref: "refs/heads/main" },
    inputs: { "release-tag": "v0.24.1" }, vars: { CAIRN_PUBLIC_DOWNLOADS: "on" },
    needs: { archive: { result: "skipped", outputs: {} }, publish: { result: "skipped" }, release: { result: "skipped" } } };
  assert.equal(evaluateJob(build.jobs.page, dispatch), true);
  assert.equal(evaluateJob(build.jobs.page, { ...dispatch, github: { ...dispatch.github, ref: "refs/heads/agent/example" } }), false);
  assert.equal(evaluateJob(build.jobs.page, { ...dispatch, inputs: {} }), false);
  assert.equal(evaluateJob(build.jobs.archive, dispatch), false);
  assert.equal(evaluateJob(build.jobs.archive, { ...dispatch, inputs: {} }), true);
  assert.equal(evaluateJob(build.jobs.publish, dispatch), false);
  assert.equal(evaluateJob(build.jobs.release, dispatch), false);
  const push = { ...dispatch, github: { ...dispatch.github, event_name: "push" }, inputs: {},
    needs: { ...dispatch.needs, publish: { result: "success" }, release: { result: "success" } } };
  assert.equal(evaluateJob(build.jobs.page, push), true);
  assert.equal(evaluateJob(build.jobs.page, { ...push, needs: { ...push.needs, publish: { result: "failure" } } }), false);
});
void test("release publishers use the archive job's artifact ID from the same run", async () => {
  const { workflow: { jobs } } = await readWorkflow("build-archive.yml");
  const archive = jobs.archive!;
  const upload = archive.steps.find(step => step.uses === "actions/upload-artifact@v4");
  assert.equal(upload?.id, "upload", "The archive job must upload its build");
  assert.equal(archive.outputs?.["artifact-id"], "${{ steps.saved.outputs.artifact-id || steps.upload.outputs.artifact-id }}");
  for (const publisher of [jobs.release!, jobs.publish!]) {
    assert.ok([publisher.needs].flat().includes("archive"));
    assert.deepEqual(publisher.steps.find(step => step.uses === "actions/download-artifact@v4")?.with, {
      "artifact-ids": "${{ needs.archive.outputs.artifact-id || 'missing' }}",
      "github-token": "${{ github.token }}",
      "run-id": "${{ github.run_id }}",
      "merge-multiple": true,
      path: "${{ runner.temp }}/archive",
    });
  }
  assert.ok(Object.values(jobs).every(job => job.steps.every(step => !step.run?.includes("gh release download"))));
});
void test("Install route inventory catches jobs skipped through an optional ancestor", () => {
  const readSource = () => `on: {workflow_dispatch: {}}
jobs: {optional: {if: 'false'}, middle: {needs: optional, if: 'always()', outputs: {flag: 'original'}},
  last: &tail {needs: middle, if: '!cancelled()'}, alias: *tail}`;
  const route = { trigger: "workflow_dispatch", run: null, defaultJobResult: "success", expected: ["alias", "last", "middle"],
    outputs: { middle: { flag: { expression: "original", value: "true" } } } } satisfies Parameters<typeof checkRoute>[1];
  assert.equal(checkRoute("fixture", route, readSource), "fixture (run none): alias, last, middle");
  const missing = /fixture: added \[\], missing \[alias, last\]/u;
  for (const [before, after, error] of [
    [", if: '!cancelled()'", "", missing], [", if: '!cancelled()'", `, if: "contains('success()', 'success')"`, missing],
    ["needs: middle", "needs: absent", /install-runs.yml job last:.*job absent: missing dependency/u],
    ["!cancelled()", "unsupported()", /install-runs.yml job last:.*unsupported/u],
    ["workflow_dispatch", "schedule", /fixture: install-runs.yml: missing workflow_dispatch trigger/u],
    ["flag: 'original'", "flag: false", /fixture: install-runs.yml job middle: outputs\.flag expression changed/u],
  ] as const) {
    const readChangedSource = () => readSource().replace(before, after);
    assert.throws(() => checkRoute("fixture", route, readChangedSource), error);
  }
  assert.equal(evaluateJob({ if: "failure()", needs: "middle" }, {}, { cancelled: true,
    jobs: { middle: { needs: "optional" }, optional: {} }, results: { middle: "success", optional: "failure" } }), true);
});
void test("Install route guard runs on scoped pull requests and nightly", async () => {
  const { workflow: { on, jobs } } = await readWorkflow("install-route-guard.yml");
  assert.deepEqual((on.pull_request as { paths: string[] }).paths, [
    ...["build-archive", "install-runs", "install-stage-result", "install-windows", "install-windows-member", "installed-product", "install-route-guard"].map(name => `.github/workflows/${name}.yml`),
    ".github/actionlint.yaml", "ci/install-route-jobs.*", "ci/install-workflow-expressions.mts",
  ]);
  const inventory = jobs.inventory!;
  assert.equal(inventory["runs-on"], "ubuntu-latest");
  assert.ok(on.schedule.length > 0);
  for (const github of [{ event_name: "schedule" }, { event_name: "pull_request", event: { pull_request: { draft: false } } }])
    assert.equal(evaluateJob(inventory, { github }, { jobs }), true, github.event_name);
  assert.deepEqual(inventory.steps.filter(step => step.run?.startsWith("node ci/install-route-jobs.mts")).map(step => [step.run, step.if]),
    [["node ci/install-route-jobs.mts", undefined], ["node ci/install-route-jobs.mts --lint", undefined]]);
});

async function inWorkflowDirectory(work: (root: string) => void) {
  const root = await mkdtemp(join(tmpdir(), "install-workflow-dir-")), original = process.cwd();
  const saved = [process.env.CAIRN_INSTALL_WORKFLOW_DIR, process.env.CI_RUNNER_WORKFLOW_DIR] as const;
  try {
    await mkdir(join(root, "ops", "workflows"), { recursive: true });
    await writeFile(join(root, "ops", "workflows", "install-runs.yml"), "on: {workflow_dispatch: {}}\njobs: {only: {runs-on: '${{ vars.FIXTURE_RUNNER }}', steps: []}}\n");
    process.chdir(root);
    process.env.CAIRN_INSTALL_WORKFLOW_DIR = "ops/workflows";
    delete process.env.CI_RUNNER_WORKFLOW_DIR;
    work(root);
  } finally {
    process.chdir(original);
    for (const [name, value] of [["CAIRN_INSTALL_WORKFLOW_DIR", saved[0]], ["CI_RUNNER_WORKFLOW_DIR", saved[1]]] as const) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
    await rm(root, { recursive: true, force: true });
  }
}
void test("Install route inventory reads workflows from the configured directory", () => inWorkflowDirectory(() => {
  assert.match(readInstallWorkflow("install-runs.yml"), /FIXTURE_RUNNER/u);
}));
void test("the CI_RUNNER_WORKFLOW_DIR test override wins over the configured Install workflow directory", () => inWorkflowDirectory(() => {
  process.env.CI_RUNNER_WORKFLOW_DIR = "missing";
  assert.throws(() => readInstallWorkflow("install-runs.yml"), /ENOENT.*missing/u);
}));
void test("Install workflow inputs are collected from the configured directory", () => inWorkflowDirectory(() => {
  assert.deepEqual(inputRows(), ["          CAIRN_PREFLIGHT_MISSING_FIXTURE_RUNNER: ${{ vars.FIXTURE_RUNNER == '' }}"]);
}));
void test("Install workflow inputs read an absolute configured directory as given", () => inWorkflowDirectory(root => {
  process.env.CAIRN_INSTALL_WORKFLOW_DIR = join(root, "ops", "workflows");
  process.chdir(tmpdir());
  assert.deepEqual(inputRows(), ["          CAIRN_PREFLIGHT_MISSING_FIXTURE_RUNNER: ${{ vars.FIXTURE_RUNNER == '' }}"]);
}));
void test("a configured Install workflow directory supplies the routes, the linted workflows and the actionlint config", () => inWorkflowDirectory(root => {
  const routes = join(root, "ops", "routes.yml"), directory = join(root, "ops", "workflows"), environment = { CAIRN_INSTALL_WORKFLOW_DIR: directory, CAIRN_INSTALL_ROUTES: routes };
  writeFileSync(routes, "only: {trigger: workflow_dispatch, run: null, defaultJobResult: success, expected: [only]}\n");
  writeFileSync(join(directory, "extra.yaml"), "on: {workflow_dispatch: {}}\njobs: {extra: {steps: []}}\n");
  assert.deepEqual(verifyRoutes(undefined, environment), { passed: ["only (run none): only"], failed: [] });
  const real = realpathSync(directory), { paths, config, repository } = lintTargets(environment);
  assert.deepEqual([paths, config, repository], [[join(real, "extra.yaml"), join(real, "install-runs.yml")], join(realpathSync(root), "ops", "actionlint.yaml"), real]);
  assert.deepEqual(actionlintArgs([paths[1]!], config, repository), ["-shellcheck=", "-pyflakes=", "-config-file", config, paths[1]]);
  assert.deepEqual(actionlintArgs([".github/workflows/install-runs.yml"], ".github/actionlint.yaml"), ["-shellcheck=", "-pyflakes=", ".github/workflows/install-runs.yml"]);
  assert.deepEqual(lintSelection(paths, config, []), []);
  assert.deepEqual(lintSelection(paths, config, [config]), paths);
  mkdirSync(join(root, "empty"));
  for (const [missing, reason] of [[join(root, "absent"), "cannot be read"], [join(root, "empty"), "holds no .yml or .yaml file"]] as const) {
    const refused = (error: Error) => error.message === `Install workflow directory ${missing} ${reason}`;
    assert.throws(() => lintTargets({ CAIRN_INSTALL_WORKFLOW_DIR: missing }), refused);
    assert.throws(() => verifyRoutes(undefined, { ...environment, CAIRN_INSTALL_WORKFLOW_DIR: missing }), refused);
  }
}));
void test("a workflow directory reached through a link still matches the files git reports as changed", () => inWorkflowDirectory(root => {
  const link = join(root, "linked");
  symlinkSync(join(root, "ops"), link, "junction");
  const { paths, config } = lintTargets({ CAIRN_INSTALL_WORKFLOW_DIR: join(link, "workflows") });
  const changed = changedTargets("workflows/install-runs.yml\n", realpathSync(join(root, "ops")));
  assert.deepEqual(lintSelection(paths, config, changed), [join(realpathSync(root), "ops", "workflows", "install-runs.yml")]);
}));
