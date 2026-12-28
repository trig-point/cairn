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
  assert.equal(workflow.jobs.route!.steps.find((step) => step.uses === "actions/checkout@v4")?.with?.["fetch-depth"], "${{ github.event_name == 'pull_request' && 2 || 1 }}");
  for (const job of ["build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "checks"]) assert.ok(workflow.jobs[job]!.steps.some((step) => step.name === "Selection mode: ${{ needs.route.outputs.mode }}"));
  workflow.jobs["ci-result"]!.needs.push("windows");
  assert.throws(() => checkCiLayout(stringify(workflow)), /must need exactly its result jobs/u);
});
void test("CI layout accepts always() and !cancelled() for the result jobs and refuses a second condition on ci-result", () => {
  const source = readFileSync(".github/workflows/ci.yml", "utf8");
  const withCondition = (job: string, condition: string) => { const workflow = parse(source) as { jobs: Record<string, { if?: string }> }; workflow.jobs[job]!.if = condition; return stringify(workflow); };
  const ready = "(github.event_name != 'pull_request' || github.event.pull_request.draft == false)";
  for (const [job, condition] of [["ci-result", "${{ always() }}"], ["ci-result", "${{ !cancelled() }}"], ["platform-result", `\${{ always() && ${ready} }}`], ["platform-result", `\${{ !cancelled() && ${ready} }}`]] as const) {
    assert.doesNotThrow(() => checkCiLayout(withCondition(job, condition)), `${job}: ${condition}`);
  }
  for (const [job, condition] of [["ci-result", `\${{ !cancelled() && ${ready} }}`], ["ci-result", `\${{ always() && ${ready} }}`], ["ci-result", "${{ success() }}"], ["platform-result", "${{ always() }}"], ["platform-result", "${{ !cancelled() }}"]] as const) {
    assert.throws(() => checkCiLayout(withCondition(job, condition)), /must run after failures, with exactly one of these conditions/u, `${job}: ${condition}`);
  }
});
void test("CI layout accepts a shard in the Windows group only when the Windows job has a shard matrix", () => {
  const source = readFileSync(".github/workflows/ci.yml", "utf8");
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
  const source = readFileSync(".github/workflows/ci.yml", "utf8");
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
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as { jobs: Record<string, { needs: string | string[] }> };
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
type UploadLayout = { permissions: Record<string, string>; jobs: Record<string, { needs?: string[]; permissions?: Record<string, string>; steps: Record<string, unknown>[] }> };
/** Today's ci.yml with the upload job, then changed by `edit`. */
function uploadLayout(edit: (workflow: UploadLayout) => void = () => undefined): void {
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as UploadLayout;
  const targets = JSON.parse(readFileSync("ci/targets.json", "utf8")) as { prMinutes: Record<string, number>; setupMinutes: Record<string, number> };
  workflow.jobs["test-results"] = { needs: ["route", "checks"], permissions: { contents: "read", "id-token": "write" }, steps: [{ uses: "Mergifyio/gha-mergify-ci@v53", "continue-on-error": true }] };
  edit(workflow);
  checkCiLayout(stringify(workflow), undefined, JSON.stringify({ ...targets, prMinutes: { ...targets.prMinutes, "test-results": 10 }, setupMinutes: { ...targets.setupMinutes, "test-results": 2 } }));
}
void test("CI layout accepts the test-results upload job and its first timing entries", () => {
  assert.doesNotThrow(() => uploadLayout());
  assert.doesNotThrow(() => checkTargetEdits(timing(undefined, undefined, "test-results"), timing(10, 2, "test-results")));
});
void test("CI layout keeps the upload of test results apart from every result", () => {
  const testStep = (workflow: UploadLayout, job: string) => workflow.jobs[job]!.steps.find((step) => step.name === "Root script tests")!;
  const cases: [string, (workflow: UploadLayout) => void, RegExp][] = [
    ["ci-result waits for it", ({ jobs }) => { jobs["ci-result"]!.needs!.push("test-results"); }, /must not depend on test-results/u],
    ["a test step continues on error", (workflow) => { testStep(workflow, "checks")["continue-on-error"] = true; }, /may not continue on error/u],
    ["a test job asks for the token", ({ jobs }) => { jobs.checks!.permissions = { contents: "read", "id-token": "write" }; }, /checks runs code of the pull request/u],
    ["every job gets the token", ({ permissions }) => { permissions["id-token"] = "write"; }, /may not give every job/u],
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

type CiSource = { on: Record<string, unknown>; jobs: Record<string, { name?: string; if?: string; steps?: { if?: string }[] }> };
// Written out here so a wrong string in the guard cannot agree with itself.
const CI_FORMS = {
  push: { triggers: { push: { branches: ["main"] } }, condition: "github.event_name == 'push'" },
  workflow_dispatch: { triggers: { workflow_dispatch: null }, condition: "github.event_name != 'pull_request'" },
};
/** The real ci.yml rewritten into one form, whichever form it is in now. */
function ciInForm(event: keyof typeof CI_FORMS): CiSource {
  const workflow = parse(readFileSync(".github/workflows/ci.yml", "utf8")) as CiSource;
  workflow.on = { pull_request: workflow.on.pull_request, ...CI_FORMS[event].triggers };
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
