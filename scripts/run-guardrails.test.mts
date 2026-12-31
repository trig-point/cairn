import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { stringify, parse } from "yaml";
import { runGuardrails } from "./run-guardrails.mts";
import { checkCiLayout, checkGuardrailsLayout, checkNightlyLegLimits, nightlyLegCheckApplies, checkTestTimeouts, checkTargetEdits, dispatchJobName, MAIN_CI_FORMS } from "./guardrails/ci-layout.mts";
import { evaluateExpression } from "../ci/install-workflow-expressions.mts";
void test("guardrail runner reports rejection and still runs every file", () => {
  const files = ["ci-layout.mts", "pr-tests-lines.mts", "sibling-tests.mts"];
  for (const failing of [...files, undefined]) {
    const visited: string[] = [];
    const passed = runGuardrails(files, (file) => { visited.push(file); return file !== failing; });
    assert.equal(passed, failing === undefined, failing);
    assert.deepEqual(visited, files);
  }
  assert.throws(() => runGuardrails([], () => true), /No repository guardrails found/u);
});
void test("CI layout accepts the configured workflow and rejects missing result needs", () => {
  const source = readFileSync(".github/workflows/ci.yml", "utf8");
  checkCiLayout(source);
  const workflow = parse(source) as { jobs: Record<string, { needs: string[]; "timeout-minutes": number; steps: { run?: string; name?: string; uses?: string; with?: Record<string, unknown> }[] }> };
  assert.ok(!workflow.jobs.checks!.steps.some((step) => step.run === "node scripts/run-guardrails.mts"));
  assert.equal(workflow.jobs.checks!["timeout-minutes"], 35);
  assert.equal(workflow.jobs.route!.steps.find((step) => step.uses === "actions/checkout@v4")?.with?.["fetch-depth"], 0);
  for (const job of ["build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "checks"]) assert.ok(workflow.jobs[job]!.steps.some((step) => step.name === "Selection mode: ${{ needs.route.outputs.mode }}"));
  workflow.jobs["ci-result"]!.needs.push("windows");
  assert.throws(() => checkCiLayout(stringify(workflow)), /must need exactly its result jobs/u);
});
void test("CI layout accepts only !cancelled() for the result jobs and refuses a second condition on ci-result", () => {
  const source = stringify(ciInForm("workflow_dispatch"));
  const withCondition = (job: string, condition: string) => { const workflow = parse(source) as { jobs: Record<string, { if?: string }> }; workflow.jobs[job]!.if = condition; return stringify(workflow); };
  const ready = "(github.event_name != 'pull_request' || github.event.pull_request.draft == false)";
  for (const [job, condition] of [["ci-result", "${{ !cancelled() }}"], ["platform-result", `\${{ !cancelled() && ${ready} }}`]] as const) {
    assert.doesNotThrow(() => checkCiLayout(withCondition(job, condition)), `${job}: ${condition}`);
  }
  for (const [job, condition] of [["ci-result", "${{ always() }}"], ["platform-result", `\${{ always() && ${ready} }}`], ["ci-result", `\${{ !cancelled() && ${ready} }}`], ["ci-result", `\${{ always() && ${ready} }}`], ["ci-result", "${{ success() }}"], ["platform-result", "${{ always() }}"], ["platform-result", "${{ !cancelled() }}"]] as const) {
    assert.throws(() => checkCiLayout(withCondition(job, condition)), /must run after failures and end with a cancelled run/u, `${job}: ${condition}`);
  }
});
void test("CI layout accepts a shard in the Windows group only when the Windows job has a shard matrix", () => {
  const source = stringify(ciInForm("workflow_dispatch"));
  const variant = (group: string, shards?: unknown) => {
    const workflow = parse(source) as { jobs: Record<string, { concurrency: { group: string }; strategy?: unknown }> };
    workflow.jobs.windows!.concurrency.group = group;
    if (shards === undefined) delete workflow.jobs.windows!.strategy;
    else workflow.jobs.windows!.strategy = { "fail-fast": false, matrix: { shard: shards } };
    return stringify(workflow);
  };
  const plain = "ci-windows-${{ github.event.pull_request.number || github.sha }}";
  const sharded = `${plain}-${"${{ matrix.shard }}"}`;
  assert.doesNotThrow(() => checkCiLayout(variant(sharded, [1, 2, 3])));
  for (const [group, shards] of [[plain, [1, 2, 3]], [sharded, undefined], [sharded, []], ["ci-windows-${{ matrix.shard }}", [1, 2]]] as const) {
    assert.throws(() => checkCiLayout(variant(group, shards)), /Windows concurrency must queue each PR or push separately/u, `${group} ${JSON.stringify(shards)}`);
  }
});
void test("CI layout accepts a Windows shard matrix only when it lists every shard from 1 to N and nothing else", () => {
  const source = stringify(ciInForm("workflow_dispatch"));
  const variant = (matrix: Record<string, unknown>) => {
    const workflow = parse(source) as { jobs: Record<string, { concurrency: { group: string }; strategy?: unknown }> };
    workflow.jobs.windows!.concurrency.group = `ci-windows-${"${{ github.event.pull_request.number || github.sha }}"}-${"${{ matrix.shard }}"}`;
    workflow.jobs.windows!.strategy = { "fail-fast": false, matrix };
    return stringify(workflow);
  };
  assert.doesNotThrow(() => checkCiLayout(source));
  for (const shard of [[1], [1, 2, 3, 4, 5, 6]]) assert.doesNotThrow(() => checkCiLayout(variant({ shard })), JSON.stringify(shard));
  for (const matrix of [{ shard: [1, 2, 4] }, { shard: [2, 3] }, { shard: [1, 1, 2] }, { shard: [1, "2"] }, { shard: [2, 1] }, { shard: [1, 2], node: [22, 24] }, { shard: [1, 2], include: [{ shard: 3 }] }]) {
    assert.throws(() => checkCiLayout(variant(matrix)), /Windows shards must be exactly 1 to N, so every test file runs in one shard/u, JSON.stringify(matrix));
  }
});
void test("guardrails workflow uses the base runner without event filters", () => {
  const source = readFileSync(".github/workflows/guardrails.yml", "utf8");
  checkGuardrailsLayout(source);
  const rejected = [
    source.replace(", labeled, unlabeled", ""), source + "\n  extra-job: { steps: [] }\n", source.replace("  guardrails:\n", "  guardrails:\n    needs: route\n"),
    source.replace("node .guardrails-base/scripts/run-guardrails.mts", "node scripts/run-guardrails.mts"),
    source.replace("issues: read", "issues: write"), source.replace("cancel-in-progress: false", "cancel-in-progress: true"),
    source.replace("    runs-on:", "    permissions:\n      packages: write\n    runs-on:"),
  ];
  for (const fixture of rejected) assert.throws(() => checkGuardrailsLayout(fixture));
});
void test("CI test-step ceilings accept matching timeouts and reject drift or target edits", () => {
  const targets = JSON.stringify({ prMinutes: { "build-test": 10 }, setupMinutes: { "build-test": 2 } });
  const fixture = (run: string, timeout?: number) => stringify({ jobs: { "build-test": { steps: [{ name: "Different label", run, "timeout-minutes": timeout }] } } });
  for (const command of ["node scripts/ci-test-selection.mts --run", "pnpm turbo run test", "pnpm turbo test", "pnpm turbo run build test", "pnpm turbo run typecheck test --filter=@cairn/core", "pnpm exec vitest", "npx vitest", "pnpm -F @cairn/core test", "pnpm -r test", "pnpm exec vitest --run", "pnpm exec playwright test"]) {
    checkTestTimeouts(fixture(command, 8), targets);
    for (const timeout of [9, undefined]) assert.throws(() => checkTestTimeouts(fixture(command, timeout), targets), /timeout must equal/u);
  }
  for (const command of ["pnpm turbo run test --dry=json", "pnpm config:guard"]) checkTestTimeouts(fixture(command), targets);
});

void test("CI layout enforces the separate Windows nightly-only step and package ceilings", () => {
  const targets = JSON.stringify({ prMinutes: { windows: 10 }, setupMinutes: { windows: 2 } });
  const checkPair = (timeout: number, options: string) => checkTestTimeouts(stringify({ jobs: { windows: { steps: [
    { id: "tests", name: "Test by package", "timeout-minutes": 8, run: "node scripts/package-task-report.mts --task test --ceiling-minutes 7" },
    { id: "touched_nightly", name: "Test touched nightly-only files", "timeout-minutes": timeout, run: `node scripts/package-task-report.mts --touched-nightly-only ${options}` },
  ] } } }), targets);

  assert.doesNotThrow(() => checkPair(45, "--budget-minutes 44"));
  const budgetError = { message: /^The touched_nightly step in the Windows job requires node scripts\/package-task-report\.mts --touched-nightly-only --budget-minutes 44 with a timeout of 45 minutes$/u };
  assert.throws(() => checkPair(15, "--ceiling-minutes 14"), budgetError);
  assert.throws(() => checkPair(45, "--ceiling-minutes 14"), budgetError);
  assert.throws(() => checkPair(15, "--budget-minutes 44"), budgetError);
  assert.throws(() => checkPair(45, "--budget-minutes 45"), budgetError);
  assert.throws(() => checkPair(46, "--budget-minutes 44"), budgetError);
});
const coverage = {
  if: "${{ !cancelled() && github.event_name == 'pull_request' && github.event.pull_request.draft == false && needs.route.result == 'success' }}",
  "runs-on": "ubuntu-latest",
  needs: ["route", "build-test-cli", "build-test-sidecar", "build-test-rest"], "timeout-minutes": 5, steps: [],
};
const timing = (target?: number, setup?: number, job = "coverage") => JSON.stringify({ prMinutes: { checks: 10, [job]: target }, setupMinutes: { checks: 2, [job]: setup } });
const windowsTiming = (target: number, setup = 2) => JSON.stringify({
  prMinutes: { windows: target, checks: 10, coverage: 5 },
  setupMinutes: { windows: setup, checks: 2, coverage: 1 },
});

void test("CI layout accepts raising the Windows PR target from 10 to 14", () => {
  assert.doesNotThrow(() => checkTargetEdits(windowsTiming(10), windowsTiming(14)));
});

void test("CI layout rejects raising the Windows PR target from 10 to 15", () => {
  assert.throws(() => checkTargetEdits(windowsTiming(10), windowsTiming(15)), /may only add bounded/u);
});

void test("CI layout rejects a Windows PR target raise with a setup change", () => {
  assert.throws(() => checkTargetEdits(windowsTiming(10), windowsTiming(14, 3)), /may only add bounded/u);
});

function coverageLayout(job: typeof coverage | undefined, consumer?: string): void {
  const workflow = ciInForm("workflow_dispatch");
  const targets = JSON.parse(readFileSync("ci/targets.json", "utf8")) as { prMinutes: Record<string, number>; setupMinutes: Record<string, number> };
  const timing = { prMinutes: { ...targets.prMinutes, coverage: job && 5 }, setupMinutes: { ...targets.setupMinutes, coverage: job && 1 } };
  if (consumer) workflow.jobs[consumer]!.needs = ["route", "coverage"];
  checkCiLayout(stringify({ ...workflow, jobs: { ...workflow.jobs, coverage: job } }), undefined, JSON.stringify({ ...targets, ...timing }));
}
void test("CI layout accepts the coverage report and its first timing entries", () => {
  for (const job of [undefined, coverage]) assert.doesNotThrow(() => coverageLayout(job));
  assert.doesNotThrow(() => checkTargetEdits(timing(), timing(5, 1)));
});
void test("CI layout rejects coverage jobs and timings outside the allowed shape", () => {
  for (const edit of [{ needs: ["route"] }, { if: coverage.if.replace(" && github.event.pull_request.draft == false", "") }, { "runs-on": "self-hosted" }, { "timeout-minutes": 6 }]) assert.throws(() => coverageLayout({ ...coverage, ...edit }), /coverage/u);
  for (const consumer of ["ci-result", "checks"]) assert.throws(() => coverageLayout(coverage, consumer), /must not depend on coverage/u);
  for (const proposed of [timing(11, 2), timing(5, 3), timing(2, 2), timing(5.5, 0), timing(5), timing(5, 1).replace('"checks":10', '"checks":9')]) assert.throws(() => checkTargetEdits(timing(), proposed), /may only add bounded/u);
  assert.throws(() => checkTargetEdits(timing(5, 1), timing(5, 0)), /may only add bounded/u);
});
type UploadLayout = { permissions: Record<string, string>; jobs: Record<string, { if?: string; name?: string; container?: string; services?: object; "continue-on-error"?: boolean; needs?: string | string[]; permissions?: Record<string, string> | string | null; uses?: string; steps: Record<string, unknown>[] }> };
/** Today's ci.yml with the upload job, then changed by `edit`. */
function uploadLayout(edit: (workflow: UploadLayout) => void = () => undefined): void {
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as UploadLayout;
  const targets = JSON.parse(readFileSync("ci/targets.json", "utf8")) as { prMinutes: Record<string, number>; setupMinutes: Record<string, number> };
  workflow.jobs["test-results"] = { if: "${{ !cancelled() && needs.route.result == 'success' }}", needs: ["route", "checks"], permissions: { contents: "read", "id-token": "write" }, steps: [{ uses: "actions/download-artifact@v4", "continue-on-error": true }] };
  edit(workflow);
  checkCiLayout(stringify(workflow), undefined, JSON.stringify({ ...targets, prMinutes: { ...targets.prMinutes, "test-results": 10 }, setupMinutes: { ...targets.setupMinutes, "test-results": 2 } }));
}
void test("CI layout accepts the test-results upload job and its first timing entries", () => {
  assert.doesNotThrow(() => uploadLayout());
  assert.doesNotThrow(() => checkTargetEdits(timing(undefined, undefined, "test-results"), timing(10, 2, "test-results")));
});
void test("CI layout accepts the pinned report download and refuses an unapproved version", () => {
  const download = (uses: string) => uploadLayout(({ jobs }) => { jobs["test-results"]!.steps[0]!.uses = uses; });
  assert.doesNotThrow(() => download("actions/download-artifact@d3f86a106a0bac45b974a628896c90dbdf5c8093"));
  assert.throws(() => download("actions/download-artifact@v5"), /unapproved action/u);
});
void test("CI layout keeps the upload of test results apart from every result", () => {
  const testStep = (workflow: UploadLayout, job: string) => workflow.jobs[job]!.steps.find((step) => step.name === "Root script tests")!;
  const cases: [string, (workflow: UploadLayout) => void, RegExp][] = [
    ["the upload job takes a result name", ({ jobs }) => { jobs["test-results"]!.name = "coverage"; }, /may not set a name/u],
    ["ci-result has a single dependency on the upload", ({ jobs }) => { jobs["ci-result"]!.needs = "test-results"; }, /must not depend on test-results/u],
    ["the upload job starts a container", ({ jobs }) => { jobs["test-results"]!.container = "node"; }, /may not call a workflow or use containers/u],
    ["the upload job starts services", ({ jobs }) => { jobs["test-results"]!.services = {}; }, /may not call a workflow or use containers/u],
    ["a test job asks for write-all", ({ jobs }) => { jobs.checks!.permissions = "write-all"; }, /checks runs code of the pull request/u],
    ...["pnpm exec tool", "npm exec tool", "npx tool", "sh scripts/probe", "sh packages/probe"].map((run): [string, (workflow: UploadLayout) => void, RegExp] =>
      [run, ({ jobs }) => { jobs["test-results"]!.steps.push({ run }); }, /may not run repository code/u]),
    ["ci-result waits for it", ({ jobs }) => { jobs["ci-result"]!.needs = [...(jobs["ci-result"]!.needs as string[]), "test-results"]; }, /must not depend on test-results/u],
    ["a test job continues on error", ({ jobs }) => { jobs.checks!["continue-on-error"] = true; }, /test job may not continue on error/u],
    ["a test step continues on error", (workflow) => { testStep(workflow, "checks")["continue-on-error"] = true; }, /may not continue on error/u],
    ["a test job asks for the token", ({ jobs }) => { jobs.checks!.permissions = { contents: "read", "id-token": "write" }; }, /checks runs code of the pull request/u],
    ["every job gets the token", ({ permissions }) => { permissions["id-token"] = "write"; }, /may not give every job/u],
    ["the touched nightly test continues on error", ({ jobs }) => { jobs.windows!.steps.find(step => step.id === "touched_nightly")!["continue-on-error"] = true; }, /may not continue on error/u],
    ["null job permissions are handled", ({ jobs }) => { jobs.checks!.permissions = null; testStep({ jobs, permissions: {} }, "checks")["continue-on-error"] = true; }, /may not continue on error/u],
    ["the upload job calls a workflow", ({ jobs }) => { jobs["test-results"]!.uses = "./.github/workflows/example.yml"; }, /may not call a workflow/u],
    ["the upload job checks out repository code", ({ jobs }) => { jobs["test-results"]!.steps.push({ uses: "actions/checkout@v4" }); }, /unapproved action/u],
    ["the upload job runs a local action", ({ jobs }) => { jobs["test-results"]!.steps.push({ uses: "./.github/actions/install-tools" }); }, /unapproved action/u],
    ["the upload job runs another action", ({ jobs }) => { jobs["test-results"]!.steps.push({ uses: "actions/setup-node@v4" }); }, /unapproved action/u],
    ["the upload job runs Node", ({ jobs }) => { jobs["test-results"]!.steps.push({ run: "node helper.mts" }); }, /may not run repository code/u],
    ["the upload job runs tests", (workflow) => { workflow.jobs["test-results"]!.steps.push(testStep(workflow, "checks")); }, /may not run tests/u],
  ];
  for (const [name, edit, expected] of cases) assert.throws(() => uploadLayout(edit), expected, name);
  assert.throws(() => checkTargetEdits(timing(10, 2, "test-results"), timing(9, 2, "test-results")), /may only add bounded/u);
});
void test("CI layout holds each nightly Windows leg to its limit", () => {
  const source = readFileSync(".github/workflows/nightly.yml", "utf8");
  checkNightlyLegLimits(source);
  type Nightly = { jobs: Record<string, { "timeout-minutes"?: unknown; steps: { name?: string; "timeout-minutes"?: unknown }[] }> };
  const variant = (change: (workflow: Nightly, legs: Nightly["jobs"][string]) => void) => {
    const workflow = parse(source) as Nightly;
    change(workflow, workflow.jobs["windows-legs"]!);
    return stringify(workflow);
  };
  const testStep = (legs: Nightly["jobs"][string]) => legs.steps.find((step) => step.name === "Test by package")!;
  checkNightlyLegLimits(variant((_, legs) => { legs["timeout-minutes"] = 15; testStep(legs)["timeout-minutes"] = 12; }));
  for (const [change, refusal] of [
    [(workflow) => { delete workflow.jobs["windows-legs"]; }, /must have the windows-legs job/u],
    [(_, legs) => { delete legs["timeout-minutes"]; }, /needs a timeout-minutes of at most/u],
    [(_, legs) => { legs["timeout-minutes"] = "${{ matrix.minutes }}"; }, /needs a timeout-minutes of at most/u],
    [(_, legs) => { legs["timeout-minutes"] = 16; }, /needs a timeout-minutes of at most/u],
    [(_, legs) => { testStep(legs)["timeout-minutes"] = 13; }, /Test by package timeout must be/u],
    [(_, legs) => { delete testStep(legs)["timeout-minutes"]; }, /Test by package timeout must be/u],
    [(_, legs) => { legs.steps.splice(legs.steps.indexOf(testStep(legs)), 1); }, /must have the Test by package step/u],
  ] as [Parameters<typeof variant>[0], RegExp][]) assert.throws(() => checkNightlyLegLimits(variant(change)), refusal);
});
void test("CI layout judges the nightly leg limits on a PR only when the PR changes nightly.yml", () => {
  assert.equal(nightlyLegCheckApplies("pull_request", ["ci/targets.json", "scripts/a.mts"]), false);
  assert.equal(nightlyLegCheckApplies("pull_request", []), false);
  assert.equal(nightlyLegCheckApplies("pull_request", [".github/workflows/nightly.yml"]), true);
  assert.equal(nightlyLegCheckApplies("push", []), true);
  assert.equal(nightlyLegCheckApplies(undefined, []), true);
});

type CiSource = {
  on: Record<string, unknown>;
  jobs: Record<string, { name?: string; if?: string; needs?: string | string[]; concurrency?: unknown; steps?: { if?: string }[] }>;
  concurrency: unknown;
};
// Written out here so a wrong string in the guard cannot agree with itself.
const CI_FORMS = {
  push: { triggers: { push: { branches: ["main"] } }, condition: "github.event_name == 'push'" },
  workflow_dispatch: { triggers: { workflow_dispatch: null }, condition: "github.event_name != 'pull_request'" },
};
function removeQueueLayout(workflow: CiSource): void {
  for (const job of ["queue-result", "quick-tests"]) delete workflow.jobs[job];
  workflow.concurrency = {
    group: "ci-${{ github.event_name }}-${{ github.event.pull_request.number || github.sha }}",
    "cancel-in-progress": "${{ github.event_name == 'pull_request' }}",
  };
  workflow.jobs.windows!.concurrency = { group: "ci-windows-${{ github.event.pull_request.number || github.sha }}-${{ matrix.shard }}", "cancel-in-progress": false };
  workflow.jobs["ci-result"]!.needs = (workflow.jobs["ci-result"]!.needs as string[]).filter(name => !name.startsWith("quick-tests"));
  for (const job of Object.values(workflow.jobs)) {
    for (const step of job.steps ?? []) {
      if (step.if === "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}") step.if = "${{ github.event_name == 'pull_request' }}";
    }
    if (job.if) job.if = job.if.replace(" && needs.route.outputs.form != 'quick'", "")
      .replace("(github.event_name == 'pull_request' || needs.route.outputs.form == 'queue')", "github.event_name == 'pull_request'");
  }

}

/** The real ci.yml rewritten into one form, whichever form it is in now. */
function ciInForm(event: keyof typeof CI_FORMS): CiSource {
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as CiSource;
  workflow.on = { pull_request: workflow.on.pull_request, ...CI_FORMS[event].triggers };
  if (workflow.jobs["queue-result"]) removeQueueLayout(workflow);
  for (const [name, job] of Object.entries(workflow.jobs)) {
    for (const form of Object.values(CI_FORMS)) if (job.if !== undefined) job.if = job.if.replaceAll(form.condition, CI_FORMS[event].condition);
    if (name === "ci-result" || name === "platform-result") {
      if (event === "push") delete job.name;
      else job.name = dispatchJobName(name);
    }
  }
  return workflow;
}
void test("CI layout accepts the push form and the dispatch form of ci.yml", () => {
  for (const event of ["push", "workflow_dispatch"] as const) assert.doesNotThrow(() => checkCiLayout(stringify(ciInForm(event))), event);
});
void test("CI layout refuses a ci.yml between the push and dispatch forms", () => {
  for (const [event, other] of [["push", "workflow_dispatch"], ["workflow_dispatch", "push"]] as const) {
    const refused = (change: (workflow: CiSource) => void, message: RegExp) => {
      const workflow = ciInForm(event);
      change(workflow);
      assert.throws(() => checkCiLayout(stringify(workflow)), message, event);
    };
    refused((workflow) => { Object.assign(workflow.on, CI_FORMS[other].triggers); }, /by push or by workflow_dispatch/u);
    refused((workflow) => { workflow.on = { pull_request: workflow.on.pull_request }; }, /by push or by workflow_dispatch/u);
    refused((workflow) => { workflow.jobs.route!.if = `\${{ ${CI_FORMS[other].condition} || github.event.pull_request.draft == false }}`; }, /route mixes/u);
    refused((workflow) => { workflow.jobs["ci-result"]!.name = event === "push" ? dispatchJobName("ci-result") : "ci-result"; }, /ci-result must/u);
    refused((workflow) => { workflow.jobs["platform-result"]!.name = event === "push" ? dispatchJobName("platform-result") : "platform-result"; }, /platform-result must/u);
    refused((workflow) => { workflow.jobs.checks!.steps![0]!.if = CI_FORMS[other].condition; }, /checks mixes/u);
  }
});
void test("the guard's two CI forms are the ones written here", () => {
  assert.deepEqual(MAIN_CI_FORMS, {
    push: { triggers: { push: { branches: ["main"] } }, mainCondition: "github.event_name == 'push'" },
    workflow_dispatch: { triggers: { workflow_dispatch: null }, mainCondition: "github.event_name != 'pull_request'" },
  });
});
void test("a dispatch off main reports no required check name", () => {
  const name = ciInForm("workflow_dispatch").jobs["ci-result"]!.name!;
  const reported = (event_name: string, ref: string) => evaluateExpression(name, { github: { event_name, ref } });
  assert.equal(reported("workflow_dispatch", "refs/heads/main"), "ci-result");
  assert.equal(reported("pull_request", "refs/pull/1/merge"), "ci-result");
  assert.equal(reported("workflow_dispatch", "refs/heads/agent/example"), "ci-result-off-main");
});
void test("CI layout keeps the quick checks in route and every other job behind it", () => {
  type Layout = { jobs: Record<string, { if: string; steps: { run?: string; "continue-on-error"?: boolean }[] }> };
  const refused = (change: (jobs: Layout["jobs"]) => void, expected: RegExp) => {
    const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as Layout;
    change(workflow.jobs);
    assert.throws(() => checkCiLayout(stringify(workflow)), expected);
  };
  const knip = (jobs: Layout["jobs"]) => jobs.route!.steps.findIndex((step) => step.run === "pnpm knip:baseline");
  refused((jobs) => { jobs.checks!.steps.push(...jobs.route!.steps.splice(knip(jobs), 1)); }, /pnpm knip:baseline must run once, in route, and fail it/u);
  refused((jobs) => { jobs.checks!.steps.push(jobs.route!.steps[knip(jobs)]!); }, /pnpm knip:baseline must run once/u);
  refused((jobs) => { jobs.route!.steps[knip(jobs)]!["continue-on-error"] = true; }, /pnpm knip:baseline must run once/u);
  refused((jobs) => { jobs["web-tests"]!.if = jobs["web-tests"]!.if.replace(" && needs.route.result == 'success'", ""); }, /web-tests must stay off when route is red/u);
});

const mergeQueueGlob = "mergify/merge-queue/**";
const queuePush = "github.event_name == 'push' && startsWith(github.ref, 'refs/heads/mergify/merge-queue/')";
const onlyReady = "(github.event_name != 'pull_request' || github.event.pull_request.draft == false)";
const queueTargets = { "quick-tests": 15, "queue-result": 5 };
const queueSetup = { "quick-tests": 5, "queue-result": 0 };
const deferredReasons = ["cli_reason", "sidecar_reason", "build_reason", "web_reason", "windows_reason", "macos_reason", "storybook_reason", "coverage_reason"];
const eligibilityOutputs = ["cli_test", "sidecar_test", "build_test", "web_tests", "windows", "macos", "docs_only"];
const quickChecksOutput = '{"Config guard":"${{ steps.config_guard.outcome }}","Dependency-cruiser shrink-only baseline":"${{ steps.dependency_baseline.outcome }}","Knip shrink-only baseline":"${{ steps.unused_code.outcome }}","Cross-package source-import fence":"${{ steps.import_fence.outcome }}"}';

function queueLayoutFixture() {
  const workflow = {
    permissions: { contents: "read" },
    on: { pull_request: { types: ["ready_for_review"] }, workflow_dispatch: null, push: { branches: [mergeQueueGlob] } },
    concurrency: {
      group: `ci-\${{ ${queuePush} && 'merge-queue' || format('{0}-{1}', github.event_name, github.event.pull_request.number || github.sha) }}`,
      "cancel-in-progress": `\${{ github.event_name == 'pull_request' || (${queuePush}) }}`,
    },
    jobs: {
      route: { "timeout-minutes": 5,
        outputs: {
          ...Object.fromEntries(["form", "base", "nightly_touched", "quick_selection", "quick_files", ...deferredReasons, ...eligibilityOutputs]
            .map(key => [key, `\${{ steps.selection.outputs.${key} }}`])),
          quick_checks: quickChecksOutput,
        },
        steps: [
          { name: "Install the import scanner", if: "${{ github.event_name == 'pull_request' || github.event_name == 'push' }}", run: 'npm install --no-save --no-package-lock --ignore-scripts --prefix "$RUNNER_TEMP/selector" typescript@5.8.3' },
          { id: "selection", run: "node scripts/ci-package-selection.mts --merge-queue", env: { MERGE_QUEUE: "${{ vars.MERGE_QUEUE }}", CAIRN_SELECTOR_TYPESCRIPT: "${{ format('{0}/selector/node_modules/typescript/lib/typescript.js', runner.temp) }}" } },
          ...["config:guard", "depcruise:baseline", "knip:baseline", "depcruise:cross-package"].map(command => ({ run: "pnpm " + command })),
        ] },
      ...Object.fromEntries(["build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "storybook", "checks", "windows", "macos", "coverage"].map(job => [
        job, {
          if: ["windows", "macos"].includes(job)
            ? `\${{ !cancelled() && needs.route.result == 'success' && needs.route.outputs.form != 'quick' && ${onlyReady} && (github.event_name == 'pull_request' || needs.route.outputs.form == 'queue') && needs.route.outputs.${job} == 'true' }}`
            : "${{ !cancelled() && needs.route.result == 'success' && needs.route.outputs.form != 'quick' && true }}",
          "timeout-minutes": ["windows", "macos"].includes(job) ? 150 : 35, steps: [],
        },
      ])),
    } as Record<string, unknown>,
  };
  const jobs = workflow.jobs;
  jobs.windows = { ...jobs.windows as object, concurrency: {
    group: `ci-windows-\${{ ${queuePush} && 'merge-queue' || github.event.pull_request.number || github.sha }}-${"${{ matrix.shard }}"}`,
    "cancel-in-progress": `\${{ ${queuePush} }}`,
  }, steps: [{ id: "touched_nightly", run: "node scripts/package-task-report.mts --touched-nightly-only --budget-minutes 44", "timeout-minutes": 45 }], strategy: { matrix: { shard: [1] } } };
  jobs.macos = { ...jobs.macos as object, strategy: { matrix: { shard: [1, 2, 3, 4, 5, 6] } } };
  jobs.coverage = { ...coverage, if: coverage.if.replace(" }}", " && needs.route.outputs.form != 'quick' }}") };
  jobs["quick-tests"] = {
    needs: "route", "runs-on": "ubuntu-latest",
    if: `\${{ !cancelled() && needs.route.result == 'success' && ${onlyReady} && needs.route.outputs.form == 'quick' }}`,
    steps: [{ run: "node scripts/quick-tests.mts", "timeout-minutes": 10, env: {
      CI_QUICK_FILES: "${{ needs.route.outputs.quick_files }}", CI_QUICK_NIGHTLY: "${{ needs.route.outputs.nightly_touched }}",
      CI_SELECTION: "${{ needs.route.outputs.quick_selection }}",
    } }],
  };
  const ci = ["route", "build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "checks", "quick-tests"];
  const platforms = ["route", "windows", "macos"];
  const verdict = (args: string) => [{ run: "node scripts/ci-result.mts " + args, env: { CI_NEEDS: "${{ toJSON(needs) }}" } }];
  const token = "${{ (needs.route.outputs.form == 'quick' || needs.route.outputs.form == 'queue' || (github.event_name == 'pull_request' && (vars.CI_PILOT == 'on' || needs.route.outputs.nightly_touched != '[]'))) && github.token || '' }}";
  jobs["ci-result"] = { if: "${{ !cancelled() }}",
    name: "${{ github.event_name == 'workflow_dispatch' && github.ref != 'refs/heads/main' && 'ci-result-off-main' || needs.route.result == 'cancelled' && 'ci-result-cancelled' || (github.event_name == 'pull_request' && github.event.pull_request.draft == false && needs.route.result == 'success' && needs.route.outputs.form == 'quick') && 'ci-result-quick' || 'ci-result' }}",
    needs: ci, "timeout-minutes": "${{ needs.route.outputs.nightly_touched != '[]' && 160 || vars.CI_PILOT == 'on' && 45 || 5 }}",
    steps: verdict("--routed").map(step => ({ ...step, env: { ...step.env, CI_ACTIONS_TOKEN: token } })) };
  jobs["platform-result"] = { if: `\${{ !cancelled() && ${onlyReady} }}`, name: dispatchJobName("platform-result"), needs: platforms, steps: verdict("--platforms --routed") };
  jobs["queue-result"] = { if: "${{ !cancelled() && github.event_name == 'push' }}", name: `\${{ ${queuePush} && 'queue-result' || 'queue-result-off-queue' }}`,
    needs: [...ci, "windows", "macos", "ci-result"], "timeout-minutes": 5, permissions: { contents: "read", checks: "read", statuses: "write" },
    steps: [
      { uses: "actions/checkout@v4", with: { path: "bundle", "fetch-depth": 0, "persist-credentials": false } },
      { uses: "actions/checkout@v4", with: { ref: "refs/heads/main", path: ".queue-main", "persist-credentials": false } },
      { uses: "actions/setup-node@v4", with: { "node-version": "22.23.4" } },
      { run: "node ../.queue-main/scripts/ci-result.mts --queue", "working-directory": "bundle", env: { CI_NEEDS: "${{ toJSON(needs) }}" } },
      { run: "node ../.queue-main/scripts/queue-result.mts", "working-directory": "bundle", env: { CI_ACTIONS_TOKEN: "${{ github.token }}", CI_QUEUE_BASE: "${{ needs.route.outputs.base }}" } },
    ],
  };
  const previous = JSON.parse(readFileSync("ci/targets.json", "utf8")) as { prMinutes: Record<string, number>; setupMinutes: Record<string, number> };
  const targets = { ...previous, prMinutes: { ...previous.prMinutes, ...queueTargets }, setupMinutes: { ...previous.setupMinutes, ...queueSetup } };
  const guardrails = readFileSync(".github/workflows/guardrails.yml", "utf8").replace(/branches: \[main(?:, [^\]]+)?\]/u, `branches: [main, '${mergeQueueGlob}']`);
  return { workflow, guardrails, targets };
}

void test("the queue CI guard requires both triggers and permits one cancellable bundle at a time", () => {
  const { workflow, guardrails, targets } = queueLayoutFixture();
  const check = (guard = guardrails, config?: string) => checkCiLayout(stringify(workflow), guard, JSON.stringify(targets), config);
  assert.doesNotThrow(() => check());
  const verdict = workflow.jobs["queue-result"] as { name: string; if: string; needs: string[] };
  const context = { github: { event_name: "pull_request", ref: "refs/pull/7/merge", sha: "head", event: { pull_request: { number: 7 } } } };
  const queueContext = { github: { ...context.github, event_name: "push", ref: "refs/heads/mergify/merge-queue/example" } };
  assert.equal(evaluateExpression(verdict.name, context), "queue-result-off-queue");
  assert.equal(evaluateExpression(verdict.if, context), false);
  assert.equal(evaluateExpression(verdict.name, queueContext), "queue-result");
  assert.equal(evaluateExpression(verdict.if, queueContext), true);
  assert.equal(evaluateExpression(verdict.if, queueContext, { cancelled: true }), false);
  const group = (when: typeof context) => workflow.concurrency.group.replace(/\$\{\{.*?\}\}/gu, match => String(evaluateExpression(match, when)));
  assert.equal(group(context), "ci-pull_request-7");
  assert.equal(group(queueContext), "ci-merge-queue");
  assert.equal(group({ github: { ...queueContext.github, ref: "refs/heads/mergify/merge-queue/rebuilt", sha: "new-head" } }), "ci-merge-queue");
  assert.throws(() => check(guardrails.replace(`, '${mergeQueueGlob}'`, "")), /Guardrails must start/u);
  const mergify = readFileSync(".mergify.yml", "utf8").replace("max_parallel_checks: 1", "max_parallel_checks: 2");
  assert.throws(() => check(guardrails, mergify), /one bundle at a time/u);
  const publisher = workflow.jobs["queue-result"] as {
    env?: Record<string, string>;
    steps: { env?: Record<string, string>; if?: string; run?: string }[];
    permissions: { statuses?: string };
  };
  for (const location of [publisher, ...publisher.steps]) {
    const previousEnv = location.env;
    location.env = { ...previousEnv, NODE_OPTIONS: "--require ./unexpected.cjs" };
    assert.throws(() => check(), /queue-result must use only its expected environment/u);
    if (previousEnv === undefined) delete location.env;
    else location.env = previousEnv;
  }
  const last = publisher.steps.at(-1)!;
  last.if = "always()";
  assert.throws(() => check(), /only after its verdict/u);
  delete last.if;
  delete publisher.permissions.statuses;
  assert.throws(() => check(), /Only queue-result can write/u);
  publisher.permissions.statuses = "write";
  const setup = publisher.steps[2]!;
  publisher.steps[2] = { ...setup, run: "echo unexpected" };
  assert.throws(() => check(), /use the publisher from main/u);
  publisher.steps[2] = setup;
  const original = workflow.concurrency.group;
  workflow.concurrency.group = "ci-all-runs";
  assert.throws(() => check(), /keep the existing groups/u);
  workflow.concurrency.group = original;
  const windows = workflow.jobs.windows as { concurrency: { "cancel-in-progress": string | boolean } };
  const windowsCancel = windows.concurrency["cancel-in-progress"];
  windows.concurrency["cancel-in-progress"] = true;
  assert.throws(() => check(), /Windows concurrency/u);
  windows.concurrency["cancel-in-progress"] = windowsCancel;
  const result = workflow.jobs["queue-result"] as { if: string; needs: string[] };
  result.needs = result.needs.filter(name => name !== "windows");
  assert.throws(() => check(), /need all of its result jobs/u);
  result.needs.push("windows");
  workflow.on.push.branches = ["main"];
  assert.throws(() => check(), /Mergify queue branch/u);
});

void test("queue-result rejects the transitional check-write permissions", () => {
  const { workflow, guardrails, targets } = queueLayoutFixture();
  const publisher = workflow.jobs["queue-result"] as { permissions: Record<string, string> };
  const check = () => checkCiLayout(stringify(workflow), guardrails, JSON.stringify(targets));
  assert.doesNotThrow(check);
  publisher.permissions = { contents: "read", checks: "write" };
  assert.throws(check, /Only queue-result can write/u);
});

void test("queue-result rejects an extra permission scope", () => {
  const { workflow, guardrails, targets } = queueLayoutFixture();
  const publisher = workflow.jobs["queue-result"] as { permissions: Record<string, string> };
  publisher.permissions.issues = "read";
  assert.throws(() => checkCiLayout(stringify(workflow), guardrails, JSON.stringify(targets)), /Only queue-result can write/u);
});

void test("queue-result rejects both write permissions together", () => {
  const { workflow, guardrails, targets } = queueLayoutFixture();
  const publisher = workflow.jobs["queue-result"] as { permissions: Record<string, string> };
  publisher.permissions = { contents: "read", checks: "write", statuses: "write" };
  assert.throws(() => checkCiLayout(stringify(workflow), guardrails, JSON.stringify(targets)), /Only queue-result can write/u);
});

void test("queue-result requires contents read with status writes", () => {
  const { workflow, guardrails, targets } = queueLayoutFixture();
  const publisher = workflow.jobs["queue-result"] as { permissions: Record<string, string> };
  publisher.permissions = { checks: "read", statuses: "write" };
  assert.throws(() => checkCiLayout(stringify(workflow), guardrails, JSON.stringify(targets)), /Only queue-result can write/u);
});

void test("CI layout rejects status writes outside queue-result", () => {
  const { workflow, guardrails, targets } = queueLayoutFixture();
  const checks = workflow.jobs.checks as { permissions?: Record<string, string> };
  checks.permissions = { statuses: "write" };
  assert.throws(() => checkCiLayout(stringify(workflow), guardrails, JSON.stringify(targets)), /Only queue-result can write/u);
});

void test("CI layout rejects check writes and write-all outside queue-result", () => {
  const { workflow, guardrails, targets } = queueLayoutFixture();
  const route = workflow.jobs.route as { permissions?: Record<string, string> | string };
  route.permissions = { checks: "write" };
  const check = () => checkCiLayout(stringify(workflow), guardrails, JSON.stringify(targets));
  assert.throws(check, /Only queue-result can write/u);
  route.permissions = "write-all";
  assert.throws(check, /route runs code of the pull request/u);
});

void test("CI layout allows only the bounded new result and quick test timing entries", () => {
  const { targets } = queueLayoutFixture();
  const previous = structuredClone(targets);
  for (const name of Object.keys(queueTargets)) {
    delete previous.prMinutes[name as keyof typeof queueTargets];
    delete previous.setupMinutes[name as keyof typeof queueSetup];
  }
  assert.doesNotThrow(() => checkTargetEdits(JSON.stringify(previous), JSON.stringify(targets)));
  const tooLong = { ...targets, prMinutes: { ...targets.prMinutes, "quick-tests": 16 } };
  assert.throws(() => checkTargetEdits(JSON.stringify(previous), JSON.stringify(tooLong)), /may only add bounded/u);
});


void test("Mergify waits longer than the longest suite plus routing and result jobs", () => {
  const { workflow, guardrails, targets } = queueLayoutFixture();
  const config = readFileSync(".mergify.yml", "utf8");
  const source = stringify(workflow);
  const timings = JSON.stringify(targets);
  const withQueueBudget = (minutes: number) => config.replace(/checks_timeout: \d+ minutes/u, `checks_timeout: ${minutes} minutes`);
  assert.doesNotThrow(() => checkCiLayout(source, guardrails, timings, withQueueBudget(321)));
  for (const minutes of [120, 320]) assert.throws(() => checkCiLayout(source, guardrails, timings, withQueueBudget(minutes)), /must exceed 320 minutes/u);
});


void test("the layout guard protects the scanner, result token, platforms and quick selections on bundles", () => {
  for (const [job, replace, message] of [
    ["route", "github.event_name == 'pull_request' || github.event_name == 'push'", /install and use the import scanner/u],
    ["ci-result", "CI_ACTIONS_TOKEN:", /read touched nightly steps/u],
    ["windows", " || needs.route.outputs.form == 'queue'", /windows must run when selected/u],
    ["macos", " || needs.route.outputs.form == 'queue'", /macos must run when selected/u],
    ["route", "steps.selection.outputs.quick_files", /publish its quick_files selection/u],
    ["route", "steps.selection.outputs.quick_selection", /publish its quick_selection selection/u],
  ] as const) {
    const { workflow, guardrails, targets } = queueLayoutFixture();
    const rendered = stringify(workflow.jobs[job]);
    assert.ok(rendered.includes(replace), job);
    const altered = replace.endsWith(":") ? "MODIFIED:" : "modified";
    workflow.jobs[job] = parse(rendered.replace(replace, altered)) as object;
    assert.throws(() => checkCiLayout(stringify(workflow), guardrails, JSON.stringify(targets)), message, job);
  }
});

void test("the layout guard requires every deferred job's route reason to come from selection", () => {
  const { workflow, guardrails, targets } = queueLayoutFixture();
  const route = workflow.jobs.route as { outputs: Record<string, string> };
  const check = () => checkCiLayout(stringify(workflow), guardrails, JSON.stringify(targets));
  assert.doesNotThrow(check);
  for (const reason of deferredReasons) {
    const original = route.outputs[reason]!;
    const message = { message: `Route must publish its ${reason} selection` };
    delete route.outputs[reason];
    assert.throws(check, message, `missing ${reason}`);
    route.outputs[reason] = "${{ steps.selection.outputs.form }}";
    assert.throws(check, message, `miswired ${reason}`);
    route.outputs[reason] = original;
  }
});

void test("the layout guard requires every quick result eligibility and step outcome", () => {
  const { workflow, guardrails, targets } = queueLayoutFixture();
  const { outputs } = workflow.jobs.route as { outputs: Record<string, string> };
  const check = () => checkCiLayout(stringify(workflow), guardrails, JSON.stringify(targets));
  assert.doesNotThrow(check);
  for (const key of [...eligibilityOutputs, "quick_checks"]) {
    const original = outputs[key]!;
    const expected = { message: key === "quick_checks" ? "Route must publish its quick_checks outcomes" : `Route must publish its ${key} selection` };
    delete outputs[key];
    assert.throws(check, expected, `missing ${key}`);
    outputs[key] = key === "quick_checks" ? quickChecksOutput.replace("steps.unused_code.outcome", "steps.config_guard.outcome") : "${{ steps.selection.outputs.form }}";
    assert.throws(check, expected, `miswired ${key}`);
    outputs[key] = original;
  }
});
