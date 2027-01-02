import assert from "node:assert/strict";
import { globSync, mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { machineNotTested, machineReady, missingWorkflowInputs, routeMachines } from "../packages/journeys/support/install-preflight.mts";
import { tmpdir } from "node:os";
import { MAC_HOST_PAIR, PAIR_JOBS, PAIR_STEPS, pairReadiness, pairStepStatus, requirePairDeadline } from "../packages/journeys/support/install-pair.mts";
import { actionlintArgs, changedTargets, checkRoute, lintPathspec, lintSelection, lintTargets, readInstallWorkflow, verifyRoutes, type WorkflowJob } from "../ci/install-route-jobs.mts";
import { compatibilitySummary } from "../ci/install-compatibility-result.mts";
import { evaluateCondition, evaluateExpression, evaluateJob } from "../ci/install-workflow-expressions.mts";
import { inputRows } from "./install-workflow-inputs.mts";
import { draftCondition, type MainCiEvent } from "./guardrails/ci-layout.mts";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { NON_WORKSPACE_APPS, readPackages, selectCiForm, selectPlatforms } from "./ci-package-selection.mts";
import { checkCiResult, checkPlatformResult, QUICK_CHECKS } from "./ci-result.mts";
import { markShardedRun, requestedParts, REST_PARTS, REST_TEST_SHARDS, turboRuns } from "./ci-test-selection.mts";
import { parseNightlyEntries, readNightlyEntries, selectTestFiles } from "./ci-nightly-selection.mts";
import { selectShardFiles } from "./ci-test-shard.mts";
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
  name?: string;
  "timeout-minutes"?: number;
  concurrency?: { group: string; "cancel-in-progress": boolean; queue?: string };
  env?: Readonly<Record<string, string>>;
  "continue-on-error"?: boolean;
  environment?: string;
  permissions?: Readonly<Record<string, string>>;
  "runs-on"?: string;
  strategy?: Readonly<{ "fail-fast"?: boolean; matrix?: Readonly<Record<string, unknown>> }>;
  steps: readonly Step[];
}>;
type Workflow = Readonly<{ "run-name"?: string; concurrency: { group: string; "cancel-in-progress": boolean; queue?: string }; env: Record<string, string>; jobs: Record<string, Job>; on: { pull_request?: unknown; push?: unknown; schedule: { cron: string }[]; workflow_dispatch: { inputs: Record<string, unknown> }; workflow_call?: { outputs: Record<string, { value: string }> } } }>;
/** Every required job green, with route's quick checks as ci-result reads them. */
const allGreen = () => ({
  ...Object.fromEntries(["build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "checks"].map(name => [name, { result: "success" }])),
  route: { result: "success", outputs: { docs_only: "false", source_list_tests: "success", quick_checks: JSON.stringify(Object.fromEntries(QUICK_CHECKS.map(name => [name, "success"]))) } },
});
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
  assert.deepEqual(windows.strategy, { "fail-fast": false, matrix: { shard: [1, 2, 3, 4, 5, 6, 7] } });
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
// Public repository security lock: every workflow runs on GitHub-hosted runners only.
const HOSTED_RUNNERS = new Set(["ubuntu-latest", "windows-latest", "macos-latest"]);
const UBICLOUD_RUNNER_PATTERN = /\bubicloud-[a-z0-9-]+/giu;
const FORBIDDEN_PR_TRIGGER_PATTERN = /\b(?:pull_request_target|issue_comment)\b/u;
const SELF_HOSTED_PATTERN = /\bself-hosted\b/iu;

void test("compatibility summary requires evidence for every passing stage", () => {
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
});

function assertPublicWorkflowSecurity(name: string, source: string, workflow: Workflow): void {
  assert.deepEqual(source.match(UBICLOUD_RUNNER_PATTERN), null, `${name} must not reference Ubicloud runners`);
  assert.equal(FORBIDDEN_PR_TRIGGER_PATTERN.test(source), false, `${name} must not reference pull_request_target or issue_comment`);
  const triggers = workflow.on as Record<string, unknown>;
  assert.equal(Object.hasOwn(triggers, "pull_request_target"), false, `${name} must not trigger on pull_request_target`);
  assert.equal(Object.hasOwn(triggers, "issue_comment"), false, `${name} must not trigger on issue_comment`);
  assert.equal(SELF_HOSTED_PATTERN.test(source), false, `${name} must never reference self-hosted`);
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    if (job.uses !== undefined) {
      assert.ok(job.uses.startsWith("./.github/workflows/"), `${name} ${jobName} must call a workflow in this repository (got ${job.uses})`);
      continue;
    }
    // Only literal names: a variable, input or expression could resolve to a self-hosted runner.
    const runsOn: unknown = job["runs-on"];
    assert.ok(typeof runsOn === "string" && HOSTED_RUNNERS.has(runsOn),
      `${name} ${jobName} must run on ubuntu-latest, windows-latest, or macos-latest (got ${JSON.stringify(runsOn)})`);
  }
}

void test("the public workflow security gate rejects self-hosted runners in every workflow, expression labels, forbidden PR triggers, and Ubicloud runners", () => {
  const valid = "on:\n  pull_request: {}\njobs:\n  ci:\n    runs-on: ubuntu-latest\n    steps: []\n";
  const scheduled = valid.replace("pull_request: {}", "schedule: []");
  for (const source of [valid, scheduled, valid.replace("runs-on: ubuntu-latest", "uses: ./.github/workflows/called.yml")]) {
    assert.doesNotThrow(() => assertPublicWorkflowSecurity("valid.yml", source, parse(source) as Workflow));
  }
  for (const [label, source] of [
    ["self-hosted PR job", valid.replace("ubuntu-latest", "[self-hosted, cairn, macOS]")],
    ["self-hosted scheduled job", scheduled.replace("ubuntu-latest", "[self-hosted, Windows]")],
    ["differently cased label", scheduled.replace("ubuntu-latest", "Self-Hosted")],
    ["custom runner label", scheduled.replace("ubuntu-latest", "replica")],
    ["variable label", scheduled.replace("ubuntu-latest", "${{ vars.RUNNER }}")],
    ["input label", scheduled.replace("ubuntu-latest", "\"${{ inputs.runner }}\"")],
    ["expression list", scheduled.replace("ubuntu-latest", "${{ fromJSON(vars.LABELS) }}")],
    ["called workflow elsewhere", scheduled.replace("runs-on: ubuntu-latest", "uses: owner/repository/.github/workflows/called.yml@main")],
    ["ubicloud runner", valid.replace("ubuntu-latest", "ubicloud-standard-4")],
    ["pull_request_target", valid.replace("pull_request:", "pull_request_target:")],
    ["issue_comment", valid.replace("pull_request:", "issue_comment:")],
    ["non-hosted PR runner", valid.replace("ubuntu-latest", "blacksmith-4vcpu-windows-2025")],
  ] as const) {
    assert.throws(() => assertPublicWorkflowSecurity("bad.yml", source, parse(source) as Workflow), assert.AssertionError, label);
  }
});

void test("every workflow runs only on GitHub-hosted runners and none references Ubicloud", async () => {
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
  const shards = Array.from({ length: REST_TEST_SHARDS }, (_, index) => ({ part: REST_PARTS[0], shard: index + 1 }));
  assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { include: [...shards, { part: REST_PARTS[1] }] } });
  const gate = job.steps.find(step => step.name === "Test and typecheck selected packages")!;
  assert.equal(gate.run, "node scripts/ci-test-selection.mts --run --only=${{ matrix.part }}");
  const cache = job.steps.find(step => step.name === "Cache Turbo build outputs")!;
  assert.match(String(cache.with?.key), /matrix\.part/u);
  const restoreKeys = String(cache.with?.["restore-keys"]).trim().split("\n");
  assert.deepEqual(restoreKeys.map(key => key.includes("matrix.part")), [true, false, false, true, false, false]);

  const legsRunning = (packages: string[]) => Object.fromEntries(job.steps.map(step => [step.name ?? step.uses!.split("@")[0]!, REST_PARTS.filter(part => {
    const outcome = packages.length === 0 ? "skipped" : "success";
    return evaluateCondition(step.if ?? "${{ true }}", { github: sameRepoPullRequest(false), matrix: { part }, env: { CI_SELECTION: JSON.stringify({ packages }) }, steps: { test_packages: { outcome, outputs: packages.length === 0 ? {} : { mode: "full" } } } });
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

void test("each build-test-rest test shard runs its own share of the files and uploads its own coverage", async () => {
  const job = (await readWorkflow("ci.yml")).workflow.jobs["build-test-rest"]!;
  const gate = job.steps.find(step => step.name === "Test and typecheck selected packages")!;
  assert.equal(gate.env?.CAIRN_TEST_SHARD, `\${{ matrix.shard && format('{0}/${String(REST_TEST_SHARDS)}', matrix.shard) || '' }}`);
  const upload = job.steps.find(step => step.name === "Upload coverage reports")!;
  assert.match(String(upload.with?.name), /-shard\$\{\{ matrix\.shard \}\}-/u);
  assert.match(String(job.steps.find(step => step.name === "Cache Turbo build outputs")!.with?.key), /matrix\.shard/u);
  const turbo = JSON.parse(await readFile("turbo.json", "utf8")) as { tasks: { test: { passThroughEnv: string[] } } };
  assert.ok(turbo.tasks.test.passThroughEnv.includes("CAIRN_TEST_SHARD"), "Turbo would drop the shard and run every file twice");
});

void test("only a sharded test step marks its coverage folder", async (context) => {
  const directory = await mkdtemp(join(tmpdir(), "sharded-marker-"));
  context.after(() => rm(directory, { recursive: true, force: true }));
  const coverage = join(directory, "coverage");
  markShardedRun({ CAIRN_COVERAGE_DIR: coverage, CAIRN_TEST_SHARD: "" });
  await assert.rejects(readdir(coverage), /ENOENT/u);
  markShardedRun({ CAIRN_COVERAGE_DIR: coverage, CAIRN_TEST_SHARD: "2/2" });
  assert.deepEqual(await readdir(coverage), ["test-shard.txt"]);
});

void test("the macOS job splits its test files into shards, names a cut-off run's files, and a platform that is required fails on a failed shard", async () => {
  const { workflow } = await readWorkflow("ci.yml");
  const job = workflow.jobs.macos!;
  const shards = workflow.jobs["queue-result"] ? [1, 2, 3, 4, 5, 6] : [1, 2, 3, 4, 5];
  assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { shard: shards } });
  assert.equal(job["continue-on-error"], undefined);
  const tests = job.steps.find(step => step.id === "tests")!;
  assert.equal(tests.env?.CAIRN_TEST_SHARD, "${{ matrix.shard }}/${{ strategy.job-total }}");
  assert.equal(tests["timeout-minutes"], 8);
  assert.equal(job.steps.find(step => step.name === "Typecheck by package")!.if, "matrix.shard == 1");
  const report = job.steps.find(step => step.name === "Report unfinished package test files")!;
  assert.ok(job.steps.indexOf(report) > job.steps.indexOf(tests));
  assert.equal(report.if, "always() && steps.tests.outcome != 'skipped'");
  assert.match(report.run!, /test-file-progress\.mts --selection/u);
  for (const result of ["failure", "cancelled", undefined]) {
    const needs = { route: { result: "success" }, macos: result === undefined ? undefined : { result } };
    assert.deepEqual(checkPlatformResult(needs, { eventName: "pull_request" }, ["macos"]), [`macos: ${result ?? "missing"} (no skip reason)`]);
  }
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
    assert.ok((job.strategy?.matrix?.include as { part: string }[] | undefined)?.some(leg => leg.part === part), `no ${part} leg`);
    assert.equal(job["continue-on-error"], undefined);
    assert.equal(job.steps.find(step => step.name === "Test and typecheck selected packages")!["continue-on-error"], undefined);
    const passed = allGreen();
    // GitHub reports a matrix job as failed or cancelled when any of its legs is.
    for (const result of ["failure", "cancelled"]) assert.deepEqual(checkCiResult({ ...passed, "build-test-rest": { result } }), [`build-test-rest: ${result} (no skip reason)`]);
  });
}

for (const producer of ["cli", "sidecar"]) {
  const jobName = `build-test-${producer}`;
  void test(`build-test-${producer} runs its tests in two shards beside a typecheck leg, each shard with its own coverage`, async () => {
    const { workflow } = await readWorkflow("ci.yml");
    const job = workflow.jobs[jobName]!;
    const shards = Array.from({ length: REST_TEST_SHARDS }, (_, index) => ({ part: REST_PARTS[0], shard: index + 1 }));
    assert.deepEqual(job.strategy, { "fail-fast": false, matrix: { include: [...shards, { part: REST_PARTS[1] }] } });
    const gate = job.steps.find(step => step.name === "Test and typecheck selected packages")!;
    assert.equal(gate.run, "node scripts/ci-test-selection.mts --run --only=${{ matrix.part }}");
    assert.equal(gate.env?.CAIRN_TEST_SHARD, `\${{ matrix.shard && format('{0}/${String(REST_TEST_SHARDS)}', matrix.shard) || '' }}`);
    for (const name of ["Check coverage reports", "Upload coverage reports", "Report unfinished package test files", "Send test file durations to Grafana"]) {
      const condition = job.steps.find(step => step.name === name)!.if!;
      const runs = REST_PARTS.filter(part => evaluateCondition(condition, { matrix: { part }, env: {}, steps: { test_packages: { outcome: "success", outputs: {} } } }));
      assert.deepEqual(runs, ["test"], name);
    }
    assert.match(String(job.steps.find(step => step.name === "Upload coverage reports")!.with?.name), /-shard\$\{\{ matrix\.shard \}\}-/u);
    assert.match(String(job.steps.find(step => step.name === "Cache Turbo build outputs")!.with?.key), /matrix\.part.*matrix\.shard/u);
    const coverage = workflow.jobs.coverage!;
    const artifactScript = String(coverage.steps.find(step => step.id === "artifacts")!.with?.script);
    for (const { shard } of shards) assert.ok(artifactScript.includes(`'${producer}-shard${String(shard)}'`), `the coverage job does not collect shard ${String(shard)}`);
  });

  void test(`a failed or cancelled leg of build-test-${producer} fails ci-result`, async () => {
    const { workflow } = await readWorkflow("ci.yml");
    const job = workflow.jobs[jobName]!;
    assert.ok(workflow.jobs["ci-result"]!.needs?.includes(jobName));
    assert.equal(job.strategy?.["fail-fast"], false);
    assert.equal(job["continue-on-error"], undefined);
    assert.equal(job.steps.find(step => step.name === "Test and typecheck selected packages")!["continue-on-error"], undefined);
    const passed = allGreen();
    for (const result of ["failure", "cancelled"]) assert.deepEqual(checkCiResult({ ...passed, [jobName]: { result } }), [`${jobName}: ${result} (no skip reason)`]);
    assert.deepEqual(checkCiResult({ ...passed, [jobName]: undefined }), [`${jobName}: missing (no skip reason)`]);
  });
}

void test("platform paths select native suites without selecting ordinary PRs", () => {
  assert.deepEqual(selectPlatforms(["apps/web/src/main.ts", "packages/notify/src/index.ts"]), { windows: false, macos: false });
  for (const file of ["packages/host-service/test/job.test.mts", "packages/cli/src/setup/host.ts", "packages/cli/src/setup-tool-windows-process.ts", "packages/connector/src/model-gateway/windows-privacy.ts", "scripts/windows-hide-allowances.json", "ci/nightly-only.json", "packages/cli/test/windows-path.test.mts", "packages/cli/test/member-legacy-snapshots.test.mts", "packages/corpus-core/eval/judge-seats.test.ts", "packages/review-store/test/revision-five.test.mts", "packages/sidecar/src/index.ts", "packages/sidecar/test/compose.test.mts", "packages/review-store/src/index.ts", "packages/review-store/test/writer.test.mts", "packages/cli/src/uninstall-files.ts", "packages/cli/test/uninstall-files.test.mts", "packages/mcp/src/read-root.ts", "packages/movement/src/index.ts"]) {
    assert.equal(selectPlatforms([file]).windows, true, file);
  }
  for (const file of ["packages/host-service/src/launchd.ts", "packages/cli/src/macos-service.ts", "packages/cli/src/darwin-file.ts", "packages/host-service/assets/service.plist", "packages/cli/test/macos-path.test.mts", "packages/host-service/test/launchd.test.mts", "packages/cli/test/darwin-path.test.mts", "packages/critic-harness/test/seat-launcher.test.mts", "packages/critic-harness/test/judge-subscription-seat.test.mts", "packages/cli/test/corpus-launch-mux.test.mts"]) {
    assert.equal(selectPlatforms([file]).macos, true, file);
  }
  // The macOS job tests only packages with changed files, so it would start for these and test nothing.
  for (const file of ["scripts/test-process-guard.mts", "test-support/home-variables.mts", "test-support/remove-scratch.mts"]) assert.deepEqual(selectPlatforms([file]), { windows: true, macos: false }, file);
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

void test("install preflight reports missing workflow settings for the selected jobs", () => {
  const environment = { CAIRN_PREFLIGHT_MISSING_CAIRN_DOWNLOADS_HOST: "true", CAIRN_PREFLIGHT_MISSING_CAIRN_MACOS_HOST_GUEST_CONFIG: "true",
    CAIRN_PREFLIGHT_MISSING_CAIRN_WINDOWS_GUEST_TOOL: "false", UNRELATED: "true" };
  assert.deepEqual(missingWorkflowInputs(environment), ["harness blocked: missing CAIRN_DOWNLOADS_HOST", "harness blocked: missing CAIRN_MACOS_HOST_GUEST_CONFIG"]);
  assert.deepEqual(missingWorkflowInputs(environment, true), ["harness blocked: missing CAIRN_DOWNLOADS_HOST"]);
  assert.throws(() => missingWorkflowInputs({}), /workflow input checks are absent/u);
});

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

void test("the home route writes the legs its target selects, and a hand run with no machines is refused", async testContext => {
  const directory = await mkdtemp(join(tmpdir(), "install-host-route-"));
  testContext.after(() => rm(directory, { recursive: true, force: true }));
  const output = join(directory, "output"), summary = join(directory, "summary");
  testContext.mock.property(process, "env", { ...process.env, MACHINES: "home", INSTALL_MODE: "current", GITHUB_OUTPUT: output, GITHUB_STEP_SUMMARY: summary });
  for (const [target, legs] of [["windows", "host=true\n"], ["macos", ""], ["all", "host=true\nmember=true\n"]] as const) {
    process.env.REPLICA_TARGET = target;
    await Promise.all([writeFile(output, ""), writeFile(summary, "")]);
    assert.deepEqual([await routeMachines(), await readFile(output, "utf8"), await readFile(summary, "utf8")], [0, legs, "Machines: home\n"], target);
  }
  process.env.MACHINES = "";
  assert.equal(await routeMachines(), 1);
});

void test("nightly shares the main queue and gives PR dispatches ref groups", async () => {
  const { workflow } = await readWorkflow("nightly.yml");
  const separateMain = "${{ github.event_name == 'workflow_dispatch' && format('nightly-{0}', github.ref) || 'nightly' }}";
  assert.throws(() => assertNightlyConcurrency({ ...workflow.concurrency, group: separateMain }), /main dispatch must share the scheduled group/u);
  assertNightlyConcurrency(workflow.concurrency);
});

void test("paired readiness releases both installers only after both checks pass", async () => {
  requirePairDeadline(100, 99);
  assert.throws(() => requirePairDeadline(100, 100), /release deadline passed/u);
  for (const [hostReady, conclusion, control, refusal] of [
    [true, "success", "none", undefined], [false, "success", "none", "Windows host readiness refused"],
    [true, "skipped", "none", "Mac member readiness refused"], [true, null, "none", "Mac member readiness deadline passed"],
    [true, "success", "host", "Windows host readiness refused (forced)"], [true, "cancelled", "none", "Mac member readiness refused"],
  ] as const) {
    const step = { name: PAIR_STEPS.memberReady, status: conclusion === null ? "queued" : "completed", conclusion };
    const current = { name: PAIR_JOBS.member, status: "in_progress", conclusion: null, run_attempt: 2, steps: [step] };
    const prior = { ...current, run_attempt: 1, steps: [{ ...step, status: "completed", conclusion: "success" }] };
    assert.equal(pairStepStatus([prior], PAIR_JOBS.member, step.name, 2), "pending");
    const status = pairStepStatus([prior, current], PAIR_JOBS.member, step.name, 2);
    assert.equal(pairReadiness(hostReady, status, control), refusal, conclusion ?? "queued");
  }
  assert.equal(pairStepStatus([{ name: PAIR_JOBS.host, status: "completed", conclusion: "failure", run_attempt: 2 }], PAIR_JOBS.host, PAIR_STEPS.decision, 2), "refused");
  const reports: string[] = [];
  const refused = await machineReady("Windows host", () => Promise.reject(new Error("Desktop session missing")),
    (machine, reason) => { reports.push(machineNotTested(machine, reason)); return Promise.resolve(); });
  assert.deepEqual([refused, reports], [false, ["Windows host: not tested (Desktop session missing)"]]);
});

void test("a readiness refusal on either side stops the Mac host and Windows member before install", () => {
  for (const [hostReady, memberReady, refusal] of [[true, "success", undefined], [false, "success", "Mac host readiness refused"],
    [true, "failure", "Windows member readiness refused"]] as const) {
    const readyStep = { name: MAC_HOST_PAIR.steps.memberReady, status: "completed", conclusion: memberReady };
    const memberStatus = pairStepStatus([{ name: MAC_HOST_PAIR.jobs.member, status: "in_progress", conclusion: null, run_attempt: 1, steps: [readyStep] }], MAC_HOST_PAIR.jobs.member, readyStep.name, 1);
    assert.equal(pairReadiness(hostReady, memberStatus, undefined, MAC_HOST_PAIR.names), refusal);
  }
  assert.equal(pairStepStatus([{ name: MAC_HOST_PAIR.jobs.member, status: "completed", conclusion: "success", run_attempt: 1,
    steps: [{ name: MAC_HOST_PAIR.steps.memberHeld, status: "completed", conclusion: "success" }] }], MAC_HOST_PAIR.jobs.member, MAC_HOST_PAIR.steps.memberHeld, 1), "refused", "a member that left releases no host install");
});

void test("the nightly runs every install harness test and the archive build stays callable", async () => {
  const { workflow: nightly } = await readWorkflow("nightly.yml");
  const harness = nightly.jobs.journeys!.steps.find(step => step.name === "Journey harness")!.run!;
  for (const file of ["install-inventory.test.mts", "install-macos.test.mts", "install-macos-host-guest.test.mts", "install-member.test.mts", "install-macos-member.test.mts", "install-guests.test.mts", "install-windows-member.test.mts"]) assert.ok(harness.includes(`test/${file}`), file);
  const { workflow: build } = await readWorkflow("build-archive.yml");
  assert.deepEqual([Object.hasOwn(build.on, "workflow_call"), build.concurrency.group, build.jobs.archive!.steps.some(step => step.id === "published")],
    [true, "build-archive-${{ inputs.release-tag && 'release-notes' || github.sha }}", true]);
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
// Only ci.yml has a dispatch form; every other workflow with pull_request keeps the push one.
const mainCiEvent = (workflow: Workflow, name: string): MainCiEvent =>
  name === "ci.yml" && "workflow_dispatch" in workflow.on ? "workflow_dispatch" : "push";
const sameRepoPullRequest = (draft: boolean) => ({
  event_name: "pull_request", repository: "trig-point/cairn",
  event: { pull_request: { draft, head: { repo: { full_name: "trig-point/cairn" } } } },
});
const RUNS_ON_DRAFTS = new Set(["ci.yml ci-result"]);
function assertDraftConditions(workflow: Workflow, name: string): void {
  if (!Object.hasOwn(workflow.on, "pull_request")) return;
  for (const [jobName, job] of Object.entries(workflow.jobs)) {
    if (RUNS_ON_DRAFTS.has(`${name} ${jobName}`)) continue;
    if (name === "ci.yml" && jobName === "queue-result") {
      assert.equal(evaluateJob(job, { github: { event_name: "pull_request", event: { pull_request: { draft: true } } } }), false);
      continue;
    }
    if (name === "ci.yml" && jobName === "test-results") {
      const github = sameRepoPullRequest(true);
      const route = workflow.jobs.route;
      const message = `${name} ${jobName} must skip draft pull requests`;
      assert.ok([job.needs ?? []].flat().includes("route"), message);
      assert.equal(evaluateJob(route, { github }), false, message);
      const needs = Object.fromEntries([job.needs ?? []].flat().map(dependency => [dependency, { result: dependency === "route" ? "skipped" : "success" }]));
      assert.equal(evaluateJob(job, { github, needs }), false, message);
      continue;
    }
    if (name === "ci.yml" && jobName === "coverage") {
      for (const [event_name, draft] of [[mainCiEvent(workflow, name), false], ["pull_request", true], ["pull_request", false]] as const) {
        assert.equal(evaluateJob(job, { github: { event_name, event: { pull_request: { draft } } }, needs: { route: { result: "success" } } }), event_name === "pull_request" && !draft);
      }
      continue;
    }
    assert.ok(job.if?.includes(draftCondition(mainCiEvent(workflow, name))), `${name} ${jobName} must skip draft pull requests`);
  }
}
void test("the upload draft guard requires both a skipped route and a condition that respects it", () => {
  const fixture = (route: string, upload: string) => ({ on: { pull_request: {} }, jobs: {
    route: { if: route }, "test-results": { needs: ["route"], if: upload },
  } }) as unknown as Workflow;
  const gated = "!cancelled() && needs.route.result == 'success'";
  assert.doesNotThrow(() => assertDraftConditions(fixture(draftCondition("push"), gated), "ci.yml"));
  assert.throws(() => assertDraftConditions(fixture(draftCondition("push"), "!cancelled()"), "ci.yml"), /must skip draft pull requests/u);
  assert.throws(() => assertDraftConditions(fixture("true", gated), "ci.yml"), /must skip draft pull requests/u);
});
void test("only ci-result can run on drafts", async () => {
  const fixture = (condition?: string, jobName = "check") => ({ on: { pull_request: {} }, jobs: { [jobName]: { if: condition } } }) as unknown as Workflow;
  assert.throws(() => assertDraftConditions(fixture(), "fixture"), /must skip draft pull requests/u);
  assert.throws(() => assertDraftConditions(fixture(undefined, "ci-result"), "fixture"), /must skip draft pull requests/u);
  assert.doesNotThrow(() => assertDraftConditions(fixture(undefined, "ci-result"), "ci.yml"));
  assert.doesNotThrow(() => assertDraftConditions(fixture(draftCondition("push")), "fixture"));
  assert.throws(() => assertDraftConditions(fixture(), "fast-ci.yml"), /must skip draft pull requests/u);
  const names = (await readdir(workflowRoot)).filter((name) => /\.ya?ml$/u.test(name));
  assert.ok(names.length > 0, "workflow scan must not be empty");
  for (const name of names) assertDraftConditions((await readWorkflow(name)).workflow, name);
});
void test("ci-result fails on a draft pull request before anything else runs", async () => {
  const { workflow } = await readWorkflow("ci.yml");
  const job = workflow.jobs["ci-result"]!;
  const contexts = {
    draft: { event_name: "pull_request", event: { pull_request: { draft: true } } },
    ready: { event_name: "pull_request", event: { pull_request: { draft: false } } },
    main: { event_name: mainCiEvent(workflow, "ci.yml"), ref: "refs/heads/main", event: {} },
  };
  for (const [name, github] of Object.entries(contexts)) assert.equal(evaluateJob(job, { github }), true, `ci-result must run on ${name}`);
  const [draftStep, ...rest] = job.steps;
  assert.deepEqual(Object.fromEntries(Object.entries(contexts).map(([name, github]) => [name, evaluateCondition(draftStep!.if, { github })])), { draft: true, ready: false, main: false });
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
  const guard = workflow.jobs.route!.steps.find((step) => step.name === "Config guard")!;
  assert.deepEqual([guard.if, guard.run], [undefined, "pnpm config:guard"]);
  const redProof = checks.steps.find((step) => step.name === "Config guard red proof")!;
  assert.equal(redProof.if, undefined);
  assert.equal(redProof.run, "node scripts/check-config-guard.mts --prove-red scripts/__config_guard_fixtures__\nnode scripts/check-retired-key-guard.mts --prove-red\n");
  assert.equal(Object.values(workflow.jobs).flatMap((job) => job.steps).filter((step) => step.run?.split("\n").includes("pnpm config:guard")).length, 1);
  assert.ok(workflow.jobs["ci-result"]!.needs?.includes("checks"));
  assert.equal(checks.steps.find((step) => step.run === "node --test scripts/install-guide-commands.test.mts")?.if, "needs.route.outputs.docs_only == 'true'");
  const heavySteps = checks.steps.slice(checks.steps.findIndex((step) => step.run === "node --test scripts/install-guide-commands.test.mts") + 1);
  const isSecretScan = (step: Step) => step.name?.toLowerCase().includes("gitleaks") === true;
  assert.ok(heavySteps.some((step) => !isSecretScan(step)));
  assert.ok(heavySteps.filter((step) => !isSecretScan(step) && step.name !== "Save test reports").every((step) => step.if?.startsWith("needs.route.outputs.docs_only == 'false'")));
  // A document can hold a secret too, and no later run scans it.
  for (const steps of [checks.steps, (await readWorkflow("fast-ci.yml")).workflow.jobs["fast-ci"]!.steps]) {
    const scanners = steps.filter(isSecretScan);
    assert.equal(scanners.length, 2);
    for (const step of scanners) {
      assert.equal(evaluateCondition(step.if, { github: { event_name: "pull_request" } }), true);
      assert.equal(evaluateCondition(step.if, { github: { event_name: "workflow_dispatch" }, needs: { route: { outputs: { form: "full" } } } }), false);
    }
  }
  assert.deepEqual(checks.steps.filter((step) => step.env?.DOCS_ONLY).map((step) => [step.env?.DOCS_ONLY, step.run]), [["${{ needs.route.outputs.docs_only }}", 'echo "$SELECTION_MODE"\ncase "$DOCS_ONLY" in\n  true|false) ;;\n  *) echo \'Docs-only selection is missing.\' >&2; exit 1 ;;\nesac\n']]);
  const names = await readdir(workflowRoot);
  assert.ok(!names.includes("config-guard.yml"));
  assert.ok(!names.includes("install-guide.yml"));
  assert.ok(names.includes("powershell-choke-point.yml"));
});

void test("route runs the quick checks after the selection, and hands ci-result each one's outcome", async () => {
  const { workflow: { jobs } } = await readWorkflow("ci.yml");
  const route = jobs.route!;
  const outcomes: Record<string, string> = { config_guard: "success", dependency_baseline: "failure", unused_code: "cancelled", import_fence: "skipped" };
  const steps = Object.fromEntries(Object.entries(outcomes).map(([id, outcome]) => [id, { outcome }]));
  const filled = route.outputs!.quick_checks!.replace(/\$\{\{.*?\}\}/gu, (expression) => String(evaluateExpression(expression, { steps })));
  assert.deepEqual(JSON.parse(filled), Object.fromEntries(Object.entries(outcomes).map(([id, outcome]) => [route.steps.find((step) => step.id === id)!.name, outcome])));
  assert.deepEqual(Object.keys(JSON.parse(filled) as object), [...QUICK_CHECKS]);
  const order = ["selection", "install", ...Object.keys(outcomes)].map((id) => route.steps.findIndex((step) => step.id === id));
  assert.deepEqual(order, order.toSorted((left, right) => left - right));
  for (const id of ["dependency_baseline", "unused_code", "import_fence"]) {
    const { if: condition } = route.steps.find((step) => step.id === id)!;
    const runs = (docs_only: string, install = "success", cancelled = false) => evaluateCondition(condition, { steps: { selection: { outputs: { docs_only } }, install: { outcome: install }, config_guard: { outcome: "failure" } } }, { cancelled });
    assert.deepEqual([runs("false"), runs("true"), runs("false", "failure"), runs("false", "success", true)], [true, false, false, false], id);
  }
});

void test("no job but the results starts behind a red route, on a pull request and on main", async () => {
  const { workflow: { jobs } } = await readWorkflow("ci.yml");
  const starts = (event_name: string, result: string) => Object.keys(jobs).filter((name) => name !== "route" && evaluateJob(jobs[name], {
    github: { event_name, ref: "refs/heads/main", event: { pull_request: { draft: false } } }, inputs: {}, vars: {},
    needs: { route: { result, outputs: Object.fromEntries(["cli_test", "sidecar_test", "build_test", "web_tests", "windows", "macos"].map((name) => [name, "true"])) } },
  }));
  for (const event of ["pull_request", "workflow_dispatch"]) assert.deepEqual(starts(event, "failure"), ["ci-result", "platform-result"], event);
  assert.deepEqual(starts("pull_request", "success"), Object.keys(jobs).filter((name) => !["route", "quick-tests", "queue-result"].includes(name)));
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
  assert.match(workflow.jobs["windows-legs"]?.if ?? "", /^\$\{\{ !cancelled\(\) /u);
  assert.match(workflow.jobs.windows?.if ?? "", /^\$\{\{ always\(\) /u);
}
void test("nightly runs Linux, Windows, and macOS suites on GitHub-hosted runners", async () => {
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
  const full = { github, inputs: { "windows-only": false } };
  assert.equal(evaluateExpression(workflow["run-name"], dispatch), "Nightly Windows only");
  assert.equal(evaluateExpression(workflow.concurrency.group, dispatch), "nightly-windows-refs/tags/build-target");
  assert.equal(evaluateExpression(workflow["run-name"], full), "Nightly");
  assert.deepEqual(workflow.on.workflow_dispatch.inputs["windows-only"], {
    description: "Run only Windows tests", type: "boolean", default: false,
  });
});

void test("Windows-only nightly bypasses SHA selection", async () => {
  const { workflow: { jobs } } = await readWorkflow("nightly.yml");
  const context = {
    github: { event_name: "workflow_dispatch" },
    inputs: { "windows-only": true },
    vars: {},
    needs: { select: { result: "skipped", outputs: {} } },
  };
  for (const job of [jobs["windows-legs"], jobs.windows]) {
    assert.equal(evaluateJob(job, context), true);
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
    const context = { inputs: { "windows-only": windowsOnly }, needs: { select: { result: "success", outputs: { run } }, "windows-legs": { result } } };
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
      if (!entry.isDirectory() || NON_WORKSPACE_APPS.includes(`${root}/${entry.name}/`)) continue;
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
  assert.deepEqual(result.needs, ["windows", "macos", "checks", "journeys"]);
  assert.ok(jobs.triage?.needs?.includes("nightly-result"));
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
void test("a scheduled nightly result is green when every test job passed and red when Windows failed", async () => {
  const { workflow: { jobs } } = await readWorkflow("nightly.yml");
  const aggregate = jobs["nightly-result"]!;
  const failStep = aggregate.steps.find(step => step.run === "exit 1");
  const result = (windows: string, others: string) => {
    const context = { github: { event_name: "schedule" }, inputs: {}, vars: {},
      needs: Object.fromEntries((aggregate.needs as string[]).map(name => [name, { result: name === "windows" ? windows : others }])) };
    if (!evaluateJob(aggregate, context)) return "skipped";
    return evaluateCondition(failStep?.if, context) ? "failure" : "success";
  };
  assert.equal(result("success", "success"), "success");
  assert.equal(result("failure", "success"), "failure");
  // An unchanged main skips every test job and stays green.
  assert.equal(result("skipped", "skipped"), "success");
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
void test("main's CI starter asks on each merge, not only by timer, and can start nothing but CI on main", async () => {
  const { workflow } = await readWorkflow("main-ci-schedule.yml"), job = workflow.jobs.dispatch!;
  assert.deepEqual(workflow.on.push, { branches: ["main"] });
  assert.equal(workflow.on.schedule.length, 1);
  assert.deepEqual([Object.keys(workflow.jobs), job.steps.length, job.if], [["dispatch"], 1, undefined]);
  assert.deepEqual(job.steps[0]!.run!.match(/gh workflow run .*/gu), ["gh workflow run ci.yml --ref main"]);
});
void test("the proof job runs only on main in its environment, where one step reads the private token, and takes no result from outside", async () => {
  const { source, workflow } = await readWorkflow("build-proof.yml"), job = workflow.jobs.prove!;
  assert.deepEqual(Object.keys(workflow.on).sort(), ["schedule", "workflow_dispatch"]);
  assert.deepEqual(Object.keys(workflow.on.workflow_dispatch.inputs), ["commit"]);
  assert.deepEqual([workflow.on.schedule, job["timeout-minutes"]], [[{ cron: "23 * * * *" }], 15]);
  // This job holds a private token: it runs main's own code and actions that can't change under their name.
  const [checkout, node, prove] = job.steps;
  assert.deepEqual(checkout!.with, { "persist-credentials": false });
  for (const step of [checkout, node]) assert.match(step!.uses!, /^actions\/[a-z-]+@[0-9a-f]{40}$/u);
  assert.equal(prove!.env!.BUILD_COMMIT, "${{ inputs.commit }}");
  assert.deepEqual([Object.keys(workflow.jobs), job.environment, job.permissions], [["prove"], "build-proof", { actions: "read", contents: "write" }]);
  // A clean-up may wait or be replaced; a proof waits only for another proof and is never dropped.
  assert.deepEqual([job.concurrency, (await readWorkflow("build-archive.yml")).workflow.jobs.clean!.concurrency],
    [{ group: "build-proof", "cancel-in-progress": false, queue: "max" }, { group: "clean-builds", "cancel-in-progress": false }]);
  const on = (ref: string) => evaluateJob(job, { github: { event_name: "workflow_dispatch", ref } });
  assert.deepEqual([on("refs/heads/main"), on("refs/heads/agent/example")], [true, false]);
  assert.deepEqual(job.steps.filter(step => Object.values(step.env ?? {}).some(value => value.includes("secrets."))).map(step => step.run), ['node scripts/build-proof.mts --commit "$BUILD_COMMIT"']);
  assert.equal(source.match(/secrets\./gu)?.length, 1);
});
void test("the release job confirms a published build on a rerun, and the clean-up follows a failed release but no skipped one", async () => {
  const { workflow: { jobs } } = await readWorkflow("build-archive.yml");
  const needs = (published: string, release = "success") => ({ github: { event_name: "push", ref: "refs/heads/main" }, inputs: {}, vars: {},
    needs: { archive: { result: "success", outputs: { "already-published": published } }, publish: { result: "skipped" }, release: { result: release } } });
  assert.deepEqual(["true", "false"].map(published => evaluateJob(jobs.release, needs(published))), [true, true]);
  const download = jobs.release!.steps.find(step => step.uses === "actions/download-artifact@v4");
  assert.deepEqual(["true", "false"].map(published => evaluateCondition(download?.if, needs(published))), [false, true]);
  assert.deepEqual(["success", "failure", "skipped"].map(result => evaluateJob(jobs.clean, needs("false", result))), [true, true, false]);
  assert.deepEqual(jobs.clean!.permissions, { contents: "write" });
  // Neither job installs packages, so each command must run from a bare checkout.
  const commands = [jobs.archive!.steps.find(step => step.id === "published")!, jobs.release!.steps.at(-1)!, jobs.clean!.steps.at(-1)!].map(step => step.run!.split(" ").slice(0, 3).join(" "));
  assert.deepEqual(commands, ["find", "publish", "clean"].map(command => `node scripts/release-builds.mts ${command}`));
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
    ...["build-archive", "build-proof", "install-hosted", "install-route-guard"].map(name => `.github/workflows/${name}.yml`),
    ".github/actionlint.yaml", "ci/install-route-jobs.*", "ci/install-workflow-expressions.mts",
  ]);
  const inventory = jobs.inventory!;
  assert.equal(inventory["runs-on"], "ubuntu-latest");
  assert.ok(on.schedule.length > 0);
  for (const github of [{ event_name: "schedule" }, { event_name: "pull_request", event: { pull_request: { draft: false } } }])
    assert.equal(evaluateJob(inventory, { github }, { jobs }), true, github.event_name);
  assert.deepEqual(inventory.steps.filter(step => step.run?.startsWith("node ci/install-route-jobs.mts")).map(step => [step.run, step.if]),
    [["node ci/install-route-jobs.mts --lint", undefined]]);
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
  const own = lintTargets({});
  for (const source of ["ci/install-route-jobs.mts", "ci/install-workflow-expressions.mts"]) {
    assert.ok(lintPathspec(own.paths, own.config, own.repository).includes(source), source);
    assert.deepEqual(lintSelection(own.paths, own.config, [source]), own.paths, source);
  }
  assert.deepEqual(lintPathspec(paths, config, repository), [...paths, config]);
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

void test("a ready PR keeps the full job set when either quick switch is off", async () => {
  const { workflow } = await readWorkflow("ci.yml");
  const { jobs } = workflow;
  const full = ["route", "build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "storybook", "checks", "windows", "macos", "coverage", "ci-result", "platform-result", "test-results"];
  const paths = ["packages/cli/test/bin.test.mts", "packages/cli/test/macos-path.test.mts"];
  const start = (form: string, event_name = "pull_request") => {
    const github = { ...sameRepoPullRequest(false), event_name, ref: "refs/heads/mergify/merge-queue/example" };
    const outputs = { cli_test: "true", sidecar_test: "true", build_test: "true", web_tests: "true", windows: "true", macos: "true", form };
    const context = { github, vars: {}, needs: { route: { result: "success", outputs } } };
    return Object.keys(jobs).filter(job => evaluateJob(jobs[job], context)).sort();
  };
  const event = { eventName: "pull_request" };
  const queueSettings = JSON.parse(await readFile("ci/merge-queue.json", "utf8")) as object;
  const settings = (enabled: boolean) => JSON.stringify({ ...queueSettings, quickPullRequests: enabled });
  const on = settings(true);
  for (const [variable, file] of [["off", on], ["on", settings(false)]]) {
    assert.deepEqual(start(selectCiForm(event, variable, paths, () => file!)), full.toSorted());
  }
  if (jobs["queue-result"]) {
    const quick = selectCiForm(event, "on", paths, () => on);
    const quickJobs = ["route", "checks", "quick-tests", "ci-result", "platform-result", "test-results"];
    assert.deepEqual(start(quick), quickJobs.toSorted());
    assert.deepEqual(start("queue", "push"), [...full.filter(job => job !== "coverage" && job !== "test-results"), "queue-result"].sort());
    const context = (form: string, event_name: string, ref: string) => ({
      github: { event_name, ref, event: { pull_request: { draft: false } } }, needs: { route: { result: "success", outputs: { form } } },
    });
    assert.equal(evaluateExpression(jobs["ci-result"]!.name, context("quick", "pull_request", "refs/pull/7/merge")), "ci-result-quick");
    assert.equal(evaluateExpression(jobs["ci-result"]!.name, context("full", "pull_request", "refs/pull/7/merge")), "ci-result");
    assert.equal(evaluateExpression(jobs["ci-result"]!.name, context("queue", "push", "refs/heads/mergify/merge-queue/bundle")), "ci-result");
    assert.equal(evaluateExpression(jobs["queue-result"].name, context("quick", "pull_request", "refs/pull/7/merge")), "queue-result-off-queue");
  }
});

void test("test-results skips fork pull requests", async () => {
  const { workflow } = await readWorkflow("ci.yml");
  const github = sameRepoPullRequest(false);
  github.event.pull_request.head.repo.full_name = "fork/cairn";
  assert.equal(evaluateJob(workflow.jobs["test-results"], { github, needs: { route: { result: "success" } } }), false);
});

async function testResultsOnDispatch(branch: string): Promise<unknown> {
  const { workflow } = await readWorkflow("ci.yml");
  const github = { event_name: "workflow_dispatch", ref: `refs/heads/${branch}`, event: {} };
  return evaluateJob(workflow.jobs["test-results"], { github, needs: { route: { result: "success" } } });
}

void test("test-results runs on a manual main run", async () => {
  assert.equal(await testResultsOnDispatch("main"), true);
});

void test("test-results skips a manual run off main", async () => {
  assert.equal(await testResultsOnDispatch("feature"), false);
});

void test("six macOS shards partition the package test files exactly once", () => {
  const suites = readPackages(process.cwd()).filter(({ directory }) => directory.startsWith("packages/") && directory !== "packages/journeys")
    .map(({ directory }) => globSync("{src,test,build,eval}/**/*.test.{mts,ts}", { cwd: directory }));
  assert.ok(suites.flat().length > 100);
  for (const files of suites) {
    const assignment = [1, 2, 3, 4, 5, 6].flatMap(index => selectShardFiles(files, { index, total: 6 }));
    assert.deepEqual(assignment.sort(), files.toSorted());
  }
});


void test("only a ready pull request with a successful quick route gets the quick result name", async () => {
  const { workflow } = await readWorkflow("ci.yml");
  if (!workflow.jobs["queue-result"]) return;
  const job = workflow.jobs["ci-result"]!;
  for (const [label, event_name, draft, result, form, expected] of [
    ["draft", "pull_request", true, "skipped", "", "ci-result"],
    ["red PR route", "pull_request", false, "failure", "quick", "ci-result"],
    ["red main route", "workflow_dispatch", false, "failure", "", "ci-result"],
    ["cancelled route", "pull_request", false, "cancelled", "", "ci-result-cancelled"],
    ["unknown form", "pull_request", false, "success", "unknown", "ci-result"],
    ["quick", "pull_request", false, "success", "quick", "ci-result-quick"],
    ["full", "pull_request", false, "success", "full", "ci-result"],
    ["queue", "push", false, "success", "queue", "ci-result"],
  ] as const) {
    const github = { event_name, ref: event_name === "push" ? "refs/heads/mergify/merge-queue/example" : "refs/heads/main", event: { pull_request: { draft } } };
    const context = { github, needs: { route: { result, outputs: { form } } } };
    assert.equal(evaluateExpression(job.name, context), expected, label);
    assert.equal(evaluateJob(job, context, { cancelled: true }), false, label);
    if (result !== "cancelled") assert.equal(evaluateJob(job, context), true, label);
  }
});
