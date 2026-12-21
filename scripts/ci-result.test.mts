import assert from "node:assert/strict";
import { test } from "node:test";
import { checkCiResult, checkPlatformResult, findFastChecks, findWindowsResult, successReason } from "./ci-result.mts";
import { readPackages, selectPackages, selectionOutputs } from "./ci-package-selection.mts";

const passed = () => ({ route: { result: "success", outputs: {} }, "build-test-cli": { result: "success" }, "build-test-sidecar": { result: "success" }, "build-test-rest": { result: "success" }, "web-tests": { result: "success" }, checks: { result: "success" } });
void test("all required jobs passed", () => assert.deepEqual(checkCiResult(passed()), []));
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
    const needs = { ...passed(), route: { result: "success", outputs: { [key]: reason } }, [job]: { result: "skipped" } };
    assert.equal(checkCiResult(needs).length === 0, accepted, `${job}: ${reason}`);
  }
});
void test("required touched platforms reject every non-success result", () => {
  for (const platform of ["windows", "macos"] as const) {
    for (const result of ["failure", "cancelled", "skipped", undefined, "unknown"]) {
      const needs = { ...passed(), route: { result: "success", outputs: { [platform]: "true", [`${platform}_reason`]: "" } }, [platform]: result === undefined ? {} : { result } };
      assert.deepEqual(checkPlatformResult(needs, { eventName: "pull_request" }, [platform]), [`${platform}: ${result ?? "missing"} (no skip reason)`]);
      assert.deepEqual(checkPlatformResult({ ...needs, [platform]: { result: "success" } }, { eventName: "pull_request" }, [platform]), []);
      assert.deepEqual(checkCiResult(needs), []);
    }
  }
});

void test("notify-only selection skips dedicated jobs and reports their reasons", () => {
  const selection = selectPackages(["packages/notify/test/notify.test.mts"], readPackages(process.cwd()));
  const outputs = selectionOutputs(null, selection);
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
  const needs = { ...pilotNeeds(), route: { result: "success", outputs: { web_tests: "false", web_reason: "not-affected" } }, "web-tests": { result: "skipped" } };
  assert.deepEqual(checkCiResult(needs, pilotFast), []);
});

void test("pilot rejects an eligible heavy job deferred despite a skip reason", () => {
  const needs = { ...pilotNeeds(), route: { result: "success", outputs: { web_tests: "true", web_reason: "not-affected" } }, "web-tests": { result: "skipped" } };
  assert.deepEqual(checkCiResult(needs, pilotFast), ["web-tests: skipped (not-affected)"]);
});

void test("pilot rejects missing or stale fast results", () => {
  for (const checkedHead of [undefined, "b".repeat(40)]) {
    assert.deepEqual(checkCiResult(pilotNeeds(), { expectedHead: pilotFast.expectedHead, checkedHead }), ["fast-ci: missing success for the PR head"]);
  }
});

void test("touched nightly-only tests make ci-result require a successful Windows result", () => {
  const touched = (windows?: string, nightly = `["packages/cli/test/setup.test.mts"]`) =>
    checkCiResult({ ...passed(), route: { result: "success", outputs: { nightly_touched: nightly } }, ...(windows === undefined ? {} : { windows: { result: windows } }) });
  for (const windows of ["skipped", "failure", "cancelled", undefined]) {
    assert.equal(touched(windows).length, 1, windows ?? "missing");
    assert.match(touched(windows)[0]!, /^windows: .*packages\/cli\/test\/setup\.test\.mts\)$/u);
  }
  assert.deepEqual(touched("success"), []);
  for (const windows of ["skipped", "failure", undefined]) assert.deepEqual(touched(windows, "[]"), [], `untouched ${windows ?? "missing"}`);
  for (const nightly of ["", "skipped", `{"file":"x"}`]) assert.deepEqual(touched("success", nightly), ["windows: route nightly_touched is not a list of test files"], nightly);
});

void test("the Windows lookup waits for this run's Windows job and returns its conclusion", async () => {
  const context = { CI_ACTIONS_TOKEN: "fixture", GITHUB_API_URL: "http://127.0.0.1", GITHUB_REPOSITORY: "example/cairn", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "2" };
  for (const conclusion of ["skipped", "failure", "success"]) {
    let elapsed = 0;
    const urls: string[] = [];
    const replies = [[{ name: "windows", status: "queued", conclusion: null }], [{ name: "checks", status: "completed", conclusion: "success" }, { name: "windows", status: "completed", conclusion }]];
    const result = await findWindowsResult(context, {
      now: () => elapsed, wait: (milliseconds) => { elapsed += milliseconds; return Promise.resolve(); },
      request: (url) => { urls.push(url); return Promise.resolve(Response.json({ jobs: replies[urls.length - 1] })); },
    });
    assert.equal(result, conclusion);
    assert.deepEqual(urls, Array(2).fill("http://127.0.0.1/repos/example/cairn/actions/runs/7/attempts/2/jobs?per_page=100"));
  }
  await assert.rejects(findWindowsResult({ ...context, GITHUB_RUN_ID: "" }), /missing GitHub Actions context/u);
  await assert.rejects(findWindowsResult(context, { request: () => Promise.resolve(new Response("", { status: 502 })) }), /HTTP 502/u);
  let clock = 0;
  await assert.rejects(findWindowsResult(context, { now: () => clock, wait: (milliseconds) => { clock += milliseconds; return Promise.resolve(); },
    request: () => Promise.resolve(Response.json({ jobs: [{ name: "windows", status: "queued", conclusion: null }] })) }), /timed out/u);
});

void test("the Windows lookup waits for every shard leg and passes only when all of them succeeded", async () => {
  const context = { CI_ACTIONS_TOKEN: "fixture", GITHUB_API_URL: "http://127.0.0.1", GITHUB_REPOSITORY: "example/cairn", GITHUB_RUN_ID: "7", GITHUB_RUN_ATTEMPT: "2" };
  const legs = (status: (shard: number) => [string, string | null]) => [1, 2, 3, 4, 5, 6].map(shard => {
    const [state, conclusion] = status(shard);
    return { name: `windows (${String(shard)})`, status: state, conclusion };
  });
  const decoy = { name: "windows-guest", status: "queued", conclusion: null };
  const allPassed = legs(() => ["completed", "success"]);
  const cases: [string, unknown[][], string, number][] = [
    ["six legs all success", [[decoy, ...allPassed]], "success", 1],
    ["one failed leg", [legs(shard => ["completed", shard === 4 ? "failure" : "success"])], "failure", 1],
    ["a pending leg", [legs(shard => shard === 6 ? ["in_progress", null] : ["completed", "success"]), allPassed], "success", 2],
    ["no legs yet", [[{ name: "checks", status: "completed", conclusion: "success" }, decoy], allPassed], "success", 2],
    ["the plain job name", [[{ name: "windows", status: "completed", conclusion: "success" }]], "success", 1],
  ];
  for (const [name, replies, expected, requests] of cases) {
    let elapsed = 0;
    let calls = 0;
    const result = await findWindowsResult(context, {
      now: () => elapsed, wait: (milliseconds) => { elapsed += milliseconds; return Promise.resolve(); },
      request: () => { calls += 1; return Promise.resolve(Response.json({ jobs: replies[Math.min(calls, replies.length) - 1] })); },
    });
    assert.deepEqual([result, calls], [expected, requests], name);
  }
});
