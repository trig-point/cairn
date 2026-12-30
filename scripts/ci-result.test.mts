import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { checkCiResult, checkPlatformResult, checkQueueResult, checkQuickResult, resultForm, type NeededJob, findFastChecks, findTouchedNightlySteps, pilotFastChecks, QUICK_CHECKS, readDeferredJobs, successReason, TOUCHED_NIGHTLY_STEPS } from "./ci-result.mts";
import { readPackages, selectPackages, selectionOutputs } from "./ci-package-selection.mts";

const quickChecks = (outcomes: Record<string, string> = {}): Record<string, string> => ({ docs_only: "false", source_list_tests: "success", quick_checks: JSON.stringify({ ...Object.fromEntries(QUICK_CHECKS.map((name) => [name, "success"])), ...outcomes }) });
const passed = () => ({ route: { result: "success", outputs: quickChecks() }, "build-test-cli": { result: "success" }, "build-test-sidecar": { result: "success" }, "build-test-rest": { result: "success" }, "web-tests": { result: "success" }, checks: { result: "success" } });
void test("all required jobs passed", () => assert.deepEqual(checkCiResult(passed()), []));
const behindRoute = Object.fromEntries(["build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "checks"].map((job) => [job, { result: "skipped" }]));
void test("a red quick check is named with what it stopped, in both results", () => {
  const cases: [Record<string, string>, string][] = [
    [{ "Knip shrink-only baseline": "failure" }, "Knip shrink-only baseline: failure"],
    [{ "Config guard": "failure" }, "Config guard: failure"],
    [{ "Config guard": "failure", "Cross-package source-import fence": "failure" }, "Config guard: failure, Cross-package source-import fence: failure"],
  ];
  for (const [outcomes, named] of cases) {
    const needs = { ...behindRoute, route: { result: "failure", outputs: quickChecks(outcomes) } };
    const expected = [`route: failure (${named}), so no test job started`];
    assert.deepEqual(checkCiResult(needs), expected);
    assert.deepEqual(checkPlatformResult(needs, { eventName: "pull_request" }, []), expected);
  }
});
void test("a route that was cancelled or failed before its quick checks fails ci-result without blaming one", () => {
  const notRun = Object.fromEntries(QUICK_CHECKS.map((name) => [name, "skipped"]));
  for (const result of ["cancelled", "failure"]) assert.deepEqual(checkCiResult({ ...behindRoute, route: { result, outputs: quickChecks(notRun) } }), [`route: ${result}`]);
});
void test("a green route fails ci-result when a quick check did not run, except on docs-only changes", () => {
  const skipped = { "Dependency-cruiser shrink-only baseline": "skipped", "Knip shrink-only baseline": "skipped", "Cross-package source-import fence": "skipped" };
  const verdict = (outputs: Record<string, string>) => checkCiResult({ ...passed(), route: { result: "success", outputs } });
  assert.deepEqual(verdict(quickChecks({ "Knip shrink-only baseline": "skipped" })), ["route: Knip shrink-only baseline: skipped"]);
  assert.deepEqual(verdict({ ...quickChecks(skipped), docs_only: "true" }), []);
  assert.deepEqual(verdict({ ...quickChecks({ ...skipped, "Config guard": "skipped" }), docs_only: "true" }), ["route: Config guard: skipped"]);
  assert.deepEqual(verdict({ docs_only: "false" }), [...QUICK_CHECKS.map((name) => `route: ${name}: missing`), "route: Source list tests: missing"]);
});
void test("a green route requires source list tests to pass unless they skipped for docs-only changes", () => {
  const verdict = (outputs: Record<string, string>) =>
    checkCiResult({ ...passed(), route: { result: "success", outputs } });
  const { source_list_tests: ignored, ...withoutSourceList } = quickChecks();
  assert.equal(ignored, "success");
  assert.deepEqual(verdict(withoutSourceList), ["route: Source list tests: missing"]);
  for (const outcome of ["", "skipped", "failure", "cancelled"]) {
    assert.deepEqual(
      verdict({ ...quickChecks(), source_list_tests: outcome }),
      [`route: Source list tests: ${outcome || "missing"}`],
    );
  }
  assert.deepEqual(verdict({ ...quickChecks(), source_list_tests: "skipped", docs_only: "true" }), []);
});

void test("ci-result names a source list test failure on a red route", () => {
  const route = { result: "failure", outputs: { ...quickChecks(), source_list_tests: "failure" } };
  assert.deepEqual(checkCiResult({ ...behindRoute, route }), ["route: failure (Source list tests: failure), so no test job started"]);
});

for (const result of ["failure", "cancelled", undefined]) {
  void test(`required job ${result ?? "missing"} fails closed`, () => {
    for (const job of ["route", "build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "checks"]) {
      assert.ok(checkCiResult({ ...passed(), [job]: result === undefined ? undefined : { result } }).length > 0);
    }
    assert.deepEqual(checkPlatformResult({ route: result === undefined ? undefined : { result } }, { eventName: "pull_request" }, []), [`route: ${result ?? "missing"}`]);
  });
}
const skipCases: [string, string, string, boolean][] = [
  ["build-test-cli", "cli_reason", "docs-only", true], ["build-test-sidecar", "sidecar_reason", "docs-only", true], ["build-test-rest", "build_reason", "docs-only", true],
  ["build-test-cli", "cli_reason", "not-affected", true], ["build-test-sidecar", "sidecar_reason", "not-affected", true], ["build-test-rest", "build_reason", "not-affected", true],
  ["web-tests", "web_reason", "docs-only", true],
  ["web-tests", "web_reason", "not-affected", true],
  ["web-tests", "web_reason", "unlisted", false],
  ["web-tests", "web_reason", "", false],
  ["checks", "checks_reason", "docs-only", false],
];
void test("skip outcomes follow the required job contract", () => {
  for (const [job, key, reason, accepted] of skipCases) {
    const needs = { ...passed(), route: { result: "success", outputs: { ...quickChecks(), [key]: reason } }, [job]: { result: "skipped" } };
    assert.equal(checkCiResult(needs).length === 0, accepted, `${job}: ${reason}`);
  }
});
void test("required touched platforms reject every non-success result", () => {
  for (const platform of ["windows", "macos"] as const) {
    for (const result of ["failure", "cancelled", "skipped", undefined, "unknown"]) {
      const needs = { ...passed(), route: { result: "success", outputs: { ...quickChecks(), [platform]: "true", [`${platform}_reason`]: "" } }, [platform]: result === undefined ? {} : { result } };
      assert.deepEqual(checkPlatformResult(needs, { eventName: "pull_request" }, [platform]), [`${platform}: ${result ?? "missing"} (no skip reason)`]);
      assert.deepEqual(checkPlatformResult({ ...needs, [platform]: { result: "success" } }, { eventName: "pull_request" }, [platform]), []);
      assert.deepEqual(checkCiResult(needs), []);
    }
  }
});

void test("notify-only selection skips dedicated jobs and reports their reasons", () => {
  const selection = selectPackages(["packages/notify/test/notify.test.mts"], readPackages(process.cwd()));
  const outputs = { ...quickChecks(), ...selectionOutputs(null, selection) };
  assert.equal(outputs.cli_test, "false"); assert.equal(outputs.sidecar_test, "false"); assert.equal(outputs.build_test, "true");
  assert.equal(outputs.cli_reason, "not-affected"); assert.equal(outputs.sidecar_reason, "not-affected");
  const needs = { ...passed(), route: { result: "success", outputs }, "build-test-cli": { result: "skipped" }, "build-test-sidecar": { result: "skipped" } };
  assert.deepEqual(checkCiResult(needs), []);
  assert.equal(successReason(needs), "build-test-cli: not-affected, build-test-sidecar: not-affected");
  for (const job of ["build-test-cli", "build-test-sidecar", "build-test-rest"]) {
    for (const result of ["failure", "cancelled", undefined]) assert.ok(checkCiResult({ ...needs, [job]: result === undefined ? undefined : { result } }).some((failure) => failure.startsWith(job + ":")));
  }
});

const pilotFast = { expectedHead: "a".repeat(40), checkedHead: "a".repeat(40) };
const pilotNeeds = () => ({ ...passed(), checks: { result: "skipped" } });

const mergeSha = "c".repeat(40);
const fastContext = {
  CI_PR_HEAD: pilotFast.expectedHead,
  CI_PR_NUMBER: "2595",
  CI_ACTIONS_TOKEN: "fixture",
  GITHUB_API_URL: "http://127.0.0.1",
  GITHUB_REPOSITORY: "example/cairn",
  GITHUB_SHA: mergeSha,
};

function fastChecksFixture(replies: { status: string; merge?: string; conclusion?: string }[]) {
  let elapsed = 0;
  let lookup = 0;
  return {
    now: () => elapsed,
    wait: (milliseconds: number) => {
      elapsed += milliseconds;
      return Promise.resolve();
    },
    request: (url: string) => {
      if (url.endsWith("/runs/1/attempts/1/jobs")) {
        return Promise.resolve(Response.json({ jobs: [{ name: "fast-ci", conclusion: "success" }] }));
      }
      assert.match(url, /workflows\/fast-ci\.yml\/runs\?/u);
      const reply = replies[Math.min(lookup++, replies.length - 1)]!;
      const run = {
        id: 1, run_attempt: 1, head_sha: fastContext.CI_PR_HEAD,
        display_title: `Fast CI for PR #2595${reply.merge ? ` at ${reply.merge}` : ""}`,
        status: reply.status, conclusion: reply.conclusion ?? null,
      };
      return Promise.resolve(Response.json({ workflow_runs: [run] }));
    },
  };
}

void test("pilot picks up Fast CI success after polling starts", async () => {
  const fixture = fastChecksFixture([{ status: "in_progress", merge: mergeSha }, { status: "completed", merge: mergeSha, conclusion: "success" }]);
  assert.deepEqual(checkCiResult(pilotNeeds(), await findFastChecks(fastContext, fixture)), []);
  assert.ok(fixture.now() > 0);
});

void test("pilot names a red quick check at once, without asking Fast CI", async () => {
  const pilot = { ...fastContext, CI_PILOT_PR: "true" };
  const red = { ...behindRoute, route: { result: "failure", outputs: quickChecks({ "Config guard": "failure" }) } };
  const unasked = { request: () => Promise.reject(new Error("Fast CI was asked")) };
  assert.deepEqual(checkCiResult(red, await pilotFastChecks(red, pilot, unasked)), ["route: failure (Config guard: failure), so no test job started"]);
  await assert.rejects(pilotFastChecks(pilotNeeds(), pilot, unasked), /Fast CI was asked/u);
});

void test("pilot fails with a named timeout while Fast CI is pending", async () => {
  const fixture = fastChecksFixture([{ status: "queued", merge: mergeSha }]);
  await assert.rejects(findFastChecks(fastContext, fixture), /fast-ci: timed out waiting for Fast CI on the tested merge commit/u);
  assert.equal(fixture.now(), 40 * 60_000);
});

void test("pilot rejects Fast CI on a different merge commit with the same PR head", async () => {
  for (const merge of [undefined, "d".repeat(40)]) {
    const fixture = fastChecksFixture([{ status: "completed", ...(merge ? { merge } : {}), conclusion: "success" }]);
    await assert.rejects(findFastChecks(fastContext, fixture), /fast-ci: timed out waiting for Fast CI on the tested merge commit/u);
  }
});

void test("pilot accepts an eligible skip with exact-head fast checks", () => {
  const needs = { ...pilotNeeds(), route: { result: "success", outputs: { ...quickChecks(), web_tests: "false", web_reason: "not-affected" } }, "web-tests": { result: "skipped" } };
  assert.deepEqual(checkCiResult(needs, pilotFast), []);
});

void test("pilot rejects an eligible heavy job deferred despite a skip reason", () => {
  const needs = { ...pilotNeeds(), route: { result: "success", outputs: { ...quickChecks(), web_tests: "true", web_reason: "not-affected" } }, "web-tests": { result: "skipped" } };
  assert.deepEqual(checkCiResult(needs, pilotFast), ["web-tests: skipped (not-affected)"]);
});

void test("pilot rejects missing or stale fast results", () => {
  for (const checkedHead of [undefined, "b".repeat(40)]) {
    assert.deepEqual(checkCiResult(pilotNeeds(), { expectedHead: pilotFast.expectedHead, checkedHead }), ["fast-ci: missing success for the PR head"]);
  }
});

const TOUCHED = `["packages/cli/test/setup.test.mts"]`;
type Step = { name: string; status: string; conclusion: string | null };
const done = (name: string, conclusion: string): Step => ({ name, status: "completed", conclusion });
const shardJob = (shard: number, steps: Step[], status = "completed") => ({ name: `windows (${String(shard)})`, status, conclusion: null, steps });
const allSteps = (overrides: Record<string, Step> = {}) => [...TOUCHED_NIGHTLY_STEPS, "Windows results"].map(name => overrides[name] ?? done(name, "success"));
const lookupContext = { CI_ACTIONS_TOKEN: "fixture", GITHUB_API_URL: "http://127.0.0.1", GITHUB_REPOSITORY: "example/cairn", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "2" };
const JOBS_URL = "http://127.0.0.1/repos/example/cairn/actions/runs/7/attempts/2/jobs?per_page=100";
/** Canned job lists (the last repeats) that reject any request other than the exact jobs URL with the bearer token. */
function cannedActions(replies: unknown[][]): (url: string, options: RequestInit) => Promise<Response> {
  let calls = 0;
  return (url, options) => {
    assert.equal(url, JOBS_URL);
    assert.deepEqual(options.headers, { Authorization: "Bearer fixture" });
    calls += 1;
    return Promise.resolve(Response.json({ jobs: replies[Math.min(calls, replies.length) - 1] }));
  };
}
/** Runs the real lookup against canned job lists, then the real check. */
async function touchedVerdict(replies: unknown[][], nightly = TOUCHED): Promise<string[]> {
  let elapsed = 0;
  const steps = await findTouchedNightlySteps(lookupContext, {
    now: () => elapsed, wait: (milliseconds) => { elapsed += milliseconds; return Promise.resolve(); }, request: cannedActions(replies),
  });
  return checkCiResult({ ...passed(), route: { result: "success", outputs: { ...quickChecks(), nightly_touched: nightly } } }, undefined, steps);
}

void test("touched nightly-only tests pass ci-result on shard 1's steps alone, whatever the other shards did", async () => {
  const otherShardsFailed = [shardJob(1, allSteps()), shardJob(2, allSteps({ "Build packages before tests": done("Build packages before tests", "failure") })), shardJob(3, allSteps({ "Test touched nightly-only files": done("Test touched nightly-only files", "failure") }))];
  assert.deepEqual(await touchedVerdict([otherShardsFailed]), []);
});

void test("touched nightly-only tests fail ci-result naming the shard 1 step and its state", async () => {
  const touchedStep = "Test touched nightly-only files";
  const reason = "touched nightly-only tests need a Windows pass: packages/cli/test/setup.test.mts";
  const cases: [string, unknown[][], string[]][] = [
    ["the touched step failed", [[shardJob(1, allSteps({ [touchedStep]: done(touchedStep, "failure") }))]], [`windows (1) step "${touchedStep}": failure (${reason})`]],
    ["the touched step was cancelled", [[shardJob(1, allSteps({ [touchedStep]: done(touchedStep, "cancelled") }))]], [`windows (1) step "${touchedStep}": cancelled (${reason})`]],
    ["the touched step is missing", [[shardJob(1, allSteps().filter(step => step.name !== touchedStep))]], [`windows (1) step "${touchedStep}": missing (${reason})`]],
    ["the build step was skipped", [[shardJob(1, allSteps({ "Build packages before tests": done("Build packages before tests", "skipped") }))]], [`windows (1) step "Build packages before tests": skipped (${reason})`]],
    ["the install step failed", [[shardJob(1, allSteps({ Install: done("Install", "failure") }))]], [`windows (1) step "Install": failure (${reason})`]],
    ["a pending step finishes later", [[shardJob(1, allSteps({ [touchedStep]: { name: touchedStep, status: "in_progress", conclusion: null } }), "in_progress")], [shardJob(1, allSteps({ [touchedStep]: done(touchedStep, "failure") }))]], [`windows (1) step "${touchedStep}": failure (${reason})`]],
    ["the whole matrix was skipped", [[{ name: "windows", status: "completed", conclusion: "skipped" }]], TOUCHED_NIGHTLY_STEPS.map(name => `windows (1) step "${name}": missing (${reason})`)],
  ];
  for (const [name, replies, expected] of cases) assert.deepEqual(await touchedVerdict(replies), expected, name);
  const noLookup = checkCiResult({ ...passed(), route: { result: "success", outputs: { ...quickChecks(), nightly_touched: TOUCHED } } });
  assert.deepEqual(noLookup, TOUCHED_NIGHTLY_STEPS.map(name => `windows (1) step "${name}": missing (${reason})`), "no step states at all");
});

void test("the shard 1 lookup waits while the job or a step is unfinished and names it at the timeout", async () => {
  const clockedLookup = (jobs: unknown[]) => {
    let clock = 0;
    return findTouchedNightlySteps(lookupContext, { now: () => clock, wait: (milliseconds) => { clock += milliseconds; return Promise.resolve(); }, request: cannedActions([jobs]) });
  };
  await assert.rejects(clockedLookup([shardJob(2, allSteps())]), /timed out waiting for windows \(1\), which/u);
  await assert.rejects(clockedLookup([shardJob(1, [], "queued")]), /timed out waiting for windows \(1\) step "Install" \(missing\)/u);
  await assert.rejects(clockedLookup([shardJob(1, allSteps({ Install: { name: "Install", status: "in_progress", conclusion: null } }), "in_progress")]), /timed out waiting for windows \(1\) step "Install" \(in_progress\)/u);
  await assert.rejects(findTouchedNightlySteps({ ...lookupContext, GITHUB_RUN_ID: "" }), /missing GitHub Actions context/u);
  await assert.rejects(findTouchedNightlySteps(lookupContext, { request: () => Promise.resolve(new Response("", { status: 502 })) }), /HTTP 502/u);
});

void test("without touched nightly-only tests ci-result ignores Windows, and a bad list still fails", () => {
  const route = (nightly: string) => ({ ...passed(), route: { result: "success", outputs: { ...quickChecks(), nightly_touched: nightly } } });
  assert.deepEqual(checkCiResult(route("[]")), []);
  for (const nightly of ["", "skipped", `{"file":"x"}`]) assert.deepEqual(checkCiResult(route(nightly)), ["windows: route nightly_touched is not a list of test files"], nightly);
});

void test("ci.yml gives the ci-result job the touched list and the Actions token the step lookup reads", () => {
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  const job = workflow.slice(workflow.indexOf("\n  ci-result:"), workflow.indexOf("\n  platform-result:"));
  assert.match(job, /needs: \[route,/u);
  assert.match(job, /CI_NEEDS: \$\{\{ toJSON\(needs\) \}\}/u);
  assert.match(job, /permissions:\n {6}actions: read/u);
  assert.match(job, /CI_ACTIONS_TOKEN: .*needs\.route\.outputs\.nightly_touched != '\[\]'.*github\.token/u);
  const windowsJob = workflow.slice(workflow.indexOf("\n  windows:"), workflow.indexOf("\n  macos:"));
  for (const step of TOUCHED_NIGHTLY_STEPS) assert.ok(windowsJob.includes(`      - name: ${step}\n`), step);
});

const pull = { eventName: "pull_request", ref: "refs/pull/10/merge", headRef: "agent/work" };
const bundle = { eventName: "push", ref: "refs/heads/mergify/merge-queue/bundle" };

void test("a pull request can pass quick CI but cannot report a queue result", () => {
  const needs = { ...passed(), "ci-result": { result: "success" }, "quick-tests": { result: "skipped" }, windows: { result: "success" }, macos: { result: "success" } };
  assert.equal(resultForm(pull, "quick"), "quick");
  assert.equal(resultForm(pull, "full"), "full");
  for (const form of ["queue", "quick", "full"]) {
    const route = { ...needs.route, outputs: { ...needs.route.outputs, form, nightly_touched: "[]" } };
    assert.throws(() => checkQueueResult({ ...needs, route }, pull), /Invalid CI form|queue-result requires/u);
  }
  assert.throws(() => resultForm({ ...pull, headRef: "mergify/merge-queue/draft" }, "full"), /Invalid CI form/u);
});

void test("result routing refuses unknown events and absent or unexpected forms", () => {
  for (const form of [undefined, "", "QUICK", "unknown"]) assert.throws(() => resultForm(pull, form), /Invalid CI form/u);
  for (const event of [{}, { eventName: "schedule" }, { eventName: "push", ref: "refs/heads/main" }, { eventName: "push", ref: "refs/heads/another/queue" }]) {
    assert.throws(() => resultForm(event, "full"), /Invalid CI form/u);
    assert.throws(() => resultForm(event, "queue"), /Invalid CI form/u);
  }
  assert.equal(resultForm(bundle, "queue"), "queue");
  assert.throws(() => resultForm(bundle, "quick"), /Invalid CI form/u);
  assert.equal(resultForm({ eventName: "workflow_dispatch" }, "full"), "full");
  assert.throws(() => resultForm({ eventName: "workflow_dispatch" }, "quick"), /Invalid CI form/u);
});

void test("quick CI requires its jobs and explicit queue deferrals", () => {
  const jobs = ["build-test-cli", "build-test-sidecar", "build-test-rest", "web-tests", "windows", "macos", "storybook", "coverage"];
  const reasons = ["cli_reason", "sidecar_reason", "build_reason", "web_reason", "windows_reason", "macos_reason", "storybook_reason", "coverage_reason"];
  const needs: Record<string, NeededJob | undefined> = {
    ...passed(), ...Object.fromEntries(jobs.map(job => [job, { result: "skipped" }])),
    route: { result: "success", outputs: {
      ...passed().route.outputs, cli_test: "true", sidecar_test: "true", build_test: "true", web_tests: "true", windows: "true", macos: "true",
      ...Object.fromEntries(reasons.map(key => [key, "left-for-queue"])),
    } },
    "quick-tests": { result: "success" },
  };
  assert.deepEqual(checkQuickResult(needs), []);
  assert.match(checkQuickResult(needs, true).join("\n"), /CI_PILOT/u);
  for (const job of ["route", "checks", "quick-tests"]) {
    for (const result of ["failure", "cancelled", "skipped", "unknown", undefined]) {
      assert.match(checkQuickResult({ ...needs, [job]: result ? { result } : undefined }).join("\n"), new RegExp(job, "u"), `${job} ${result}`);
    }
  }
  for (const [index, job] of jobs.entries()) {
    for (const result of ["failure", "cancelled", "success", "unknown", undefined]) {
      assert.match(checkQuickResult({ ...needs, [job]: result ? { result } : undefined }).join("\n"), new RegExp(job, "u"), `${job} ${result}`);
    }
    const outputs = { ...needs.route!.outputs, [reasons[index]!]: "not-affected" };
    assert.match(checkQuickResult({ ...needs, route: { result: "success", outputs } }).join("\n"), /invalid quick CI deferral/u);
  }
  const route = { ...needs.route, result: "success", outputs: {
    ...needs.route!.outputs, cli_test: "false", cli_reason: "not-affected", web_tests: "false", web_reason: "docs-only", docs_only: "true",
  } };
  assert.deepEqual(checkQuickResult({ ...needs, route }), []);
  assert.match(checkQuickResult({ ...needs, "unknown-job": { result: "success" } }).join("\n"), /unknown quick CI dependency/u);
  assert.match(checkQuickResult({ ...needs, route: { ...route, outputs: { ...route.outputs, cli_test: "true" } } }).join("\n"), /invalid quick CI deferral/u);
});

void test("queue CI requires upstream results and accepts only confirmed unaffected platforms", () => {
  const outputs = { ...passed().route.outputs, form: "queue", nightly_touched: "[]", windows: "false", windows_reason: "platform-not-touched", macos: "true" };
  const needs = { ...passed(), route: { result: "success", outputs }, "ci-result": { result: "success" }, "quick-tests": { result: "skipped" }, windows: { result: "skipped" }, macos: { result: "success" } };
  assert.deepEqual(checkQueueResult(needs, bundle), []);
  for (const job of ["ci-result", "build-test-cli", "checks", "macos"]) {
    for (const result of ["failure", "cancelled", "skipped", "unknown", undefined]) {
      assert.match(checkQueueResult({ ...needs, [job]: result ? { result } : undefined }, bundle).join("\n"), new RegExp(job, "u"), `${job} ${result}`);
    }
  }
  assert.match(checkQueueResult({ ...needs, windows: { result: "failure" } }, bundle).join("\n"), /windows: failure/u);
  assert.match(checkQueueResult({ ...needs, "unknown-job": { result: "success" } }, bundle).join("\n"), /unknown queue CI dependency/u);
  for (const output of [{ windows_reason: "left-for-queue" }, { nightly_touched: '["packages/cli/test/nightly.test.mts"]' }, { nightly_touched: "" }]) {
    assert.notDeepEqual(checkQueueResult({ ...needs, route: { ...needs.route, outputs: { ...outputs, ...output } } }, bundle), []);
  }
});

void test("reading deferred jobs reports elapsed time while a jobs response is pending", async context => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  let clock = 0;
  const report: number[] = [];
  const pending = Promise.withResolvers<Response>();
  const jobs = readDeferredJobs(lookupContext, {
    request: (url) => { assert.equal(url, JOBS_URL); return pending.promise; },
    now: () => clock,
    progress: seconds => report.push(seconds),
  });
  try {
    clock = 1_999;
    context.mock.timers.tick(1_999);
    assert.deepEqual(report, []);
    clock = 2_000;
    context.mock.timers.tick(1);
    assert.deepEqual(report, [2]);
  } finally {
    pending.resolve(Response.json({ jobs: [{ name: "windows", status: "completed", conclusion: "skipped" }] }));
    assert.deepEqual(await jobs, { windows: { result: "skipped" } });
  }
  context.mock.timers.tick(20_000);
  assert.deepEqual(report, [2]);
});
