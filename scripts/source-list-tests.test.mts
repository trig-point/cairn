import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { parse } from "yaml";
import { loadImportScanner, repositoryRoot, type ImportScanner } from "./ci-nightly-selection.mts";
import { readPackages } from "./ci-package-selection.mts";
import { checkCiResult, QUICK_CHECKS } from "./ci-result.mts";
import { checkCiLayout } from "./guardrails/ci-layout.mts";
import { planQuickTests } from "./quick-tests.mts";
import { main as runPackageTests, vitestShard } from "./run-package-tests.mts";
import { excludeSourceListTests, runSourceListTests, SOURCE_LIST_CHECK_COMMAND, SOURCE_LIST_TESTS, type SourceListTest } from "./source-list-tests.mts";

type WorkflowStep = { id?: string; name?: string; if?: string; run?: string; "timeout-minutes"?: number; "continue-on-error"?: unknown };
type WorkflowJob = { env?: Record<string, unknown>; outputs?: Record<string, string>; steps?: WorkflowStep[] };
type WorkflowDoc = { env?: Record<string, unknown>; jobs: Record<string, WorkflowJob> };

const PR_PACKAGE_JOBS = ["build-test-cli", "build-test-sidecar", "build-test-rest", "windows", "macos"] as const;
const NIGHTLY_OS_JOBS = ["windows-legs", "macos"] as const;

function validateSourceListTests(
  tests: readonly SourceListTest[],
  readText: (file: string) => string,
  scanImports: ImportScanner,
  fileExists: (file: string) => boolean = (file) => existsSync(join(repositoryRoot, file)),
): void {
  assert.ok(tests.length > 0, "SOURCE_LIST_TESTS must not be empty");
  const seen = new Set<string>();
  for (const { file, runner } of tests) {
    assert.ok(!seen.has(file), `Duplicate SOURCE_LIST_TESTS entry: ${file}`);
    seen.add(file);
    assert.ok(fileExists(file), `Missing SOURCE_LIST_TESTS file: ${file}`);
    assert.ok(runner === "node" || runner === "vitest", `Unknown runner for ${file}: ${String(runner)}`);
    const internal = scanImports(readText(file)).filter((specifier) =>
      specifier.startsWith("./") || specifier.startsWith("../") || specifier.startsWith("@cairn/"),
    );
    assert.deepEqual(internal, [], `${file} must not import workspace or relative modules (needs no build): ${internal.join(", ")}`);
  }
}

function effectiveSelection(workflow: WorkflowDoc, jobName: string): unknown {
  const job = workflow.jobs[jobName];
  assert.ok(job !== undefined, `Missing workflow job: ${jobName}`);
  return job.env && Object.hasOwn(job.env, "CAIRN_TEST_SELECTION")
    ? job.env.CAIRN_TEST_SELECTION
    : workflow.env?.CAIRN_TEST_SELECTION;
}

function validateSourceListWorkflows(ciSource: string, nightlySource: string): void {
  const ci = parse(ciSource) as WorkflowDoc;
  const places = Object.entries(ci.jobs).flatMap(([name, job]) =>
    (job.steps ?? [])
      .filter((step) => step.run?.includes(SOURCE_LIST_CHECK_COMMAND))
      .map((step) => ({ name, step })),
  );
  assert.equal(places.length, 1, `${SOURCE_LIST_CHECK_COMMAND} must run in exactly one place in ci.yml (found ${String(places.length)})`);
  const [{ name: ownerJob, step }] = places as [{ name: string; step: WorkflowStep }];
  assert.equal(ownerJob, "route", `${SOURCE_LIST_CHECK_COMMAND} must run in route, not ${ownerJob}`);
  assert.equal("continue-on-error" in step, false, `${SOURCE_LIST_CHECK_COMMAND} must fail route`);
  assert.equal(step.if, "${{ !cancelled() && steps.install.outcome == 'success' && steps.selection.outputs.docs_only == 'false' }}");
  const targets = JSON.parse(readRepoFile("ci/targets.json")) as { prMinutes: { route: number }; setupMinutes: { route: number } };
  assert.equal(step["timeout-minutes"], targets.prMinutes.route - targets.setupMinutes.route);

  for (const jobName of PR_PACKAGE_JOBS) {
    assert.equal(
      effectiveSelection(ci, jobName),
      "pr",
      `${jobName} must have CAIRN_TEST_SELECTION=pr so SOURCE_LIST_TESTS do not run twice`,
    );
  }

  const nightly = parse(nightlySource) as WorkflowDoc;
  for (const jobName of NIGHTLY_OS_JOBS) {
    assert.equal(
      effectiveSelection(nightly, jobName),
      "nightly",
      `nightly.yml ${jobName} must keep CAIRN_TEST_SELECTION=nightly so source-list tests still run on that OS`,
    );
  }
}

const scan = await loadImportScanner();
const readRepoFile = (file: string) => readFileSync(join(repositoryRoot, file), "utf8");

void test("every SOURCE_LIST_TESTS entry exists and imports nothing internal, and internal imports are refused", () => {
  validateSourceListTests(SOURCE_LIST_TESTS, readRepoFile, scan);

  const synthetic = "packages/sidecar/test/fake-needs-build.test.mts";
  for (const badImport of ['import { x } from "@cairn/contract";', 'import { y } from "../src/foo.ts";', 'import { z } from "./helper.mts";']) {
    assert.throws(
      () => validateSourceListTests(
        [...SOURCE_LIST_TESTS, { file: synthetic, runner: "node" }],
        (file) => (file === synthetic ? badImport : readRepoFile(file)),
        scan,
        (file) => file === synthetic || existsSync(join(repositoryRoot, file)),
      ),
      /must not import workspace or relative modules/u,
    );
  }
});

void test("ci.yml runs source-list tests once in route, leaves them out of PR jobs via CAIRN_TEST_SELECTION=pr, and nightly keeps them on Windows and macOS", () => {
  const ciSource = readRepoFile(".github/workflows/ci.yml");
  const nightlySource = readRepoFile(".github/workflows/nightly.yml");
  validateSourceListWorkflows(ciSource, nightlySource);

  // Fails when the step runs nowhere.
  assert.throws(
    () => validateSourceListWorkflows(ciSource.replace(SOURCE_LIST_CHECK_COMMAND, "echo skipped"), nightlySource),
    /must run in exactly one place/u,
  );
  // Fails when the step runs in two places.
  assert.throws(
    () => validateSourceListWorkflows(ciSource.replace("run: pnpm config:guard", `run: pnpm config:guard && ${SOURCE_LIST_CHECK_COMMAND}`), nightlySource),
    /must run in exactly one place/u,
  );
  // Fails when CAIRN_TEST_SELECTION is missing from ci.yml (jobs would run the files twice).
  assert.throws(
    () => validateSourceListWorkflows(ciSource.replaceAll("CAIRN_TEST_SELECTION: pr", "OTHER_VAR: pr"), nightlySource),
    /must have CAIRN_TEST_SELECTION=pr/u,
  );
  // Fails when a job overrides CAIRN_TEST_SELECTION away from pr.
  assert.throws(
    () => validateSourceListWorkflows(ciSource.replace("    env:\n      CAIRN_TEST_SELECTION: pr\n      TURBO_SCM_BASE: ${{ needs.route.outputs.base }}\n      TURBO_SCM_HEAD:", "    env:\n      CAIRN_TEST_SELECTION: nightly\n      TURBO_SCM_BASE: ${{ needs.route.outputs.base }}\n      TURBO_SCM_HEAD:"), nightlySource),
    /must have CAIRN_TEST_SELECTION=pr/u,
  );
  // Fails when nightly stops running them on Windows or macOS.
  assert.throws(
    () => validateSourceListWorkflows(ciSource, nightlySource.replace("      CAIRN_TEST_SELECTION: nightly\n      CAIRN_TEST_SHARD:", "      CAIRN_TEST_SELECTION: pr\n      CAIRN_TEST_SHARD:")),
    /must keep CAIRN_TEST_SELECTION=nightly/u,
  );
  assert.throws(
    () => validateSourceListWorkflows(ciSource, nightlySource.replace("    env:\n      CAIRN_TEST_SELECTION: nightly\n    steps:", "    env:\n      CAIRN_TEST_SELECTION: pr\n    steps:")),
    /must keep CAIRN_TEST_SELECTION=nightly/u,
  );
});

void test("the source list runner rejects a missing Vitest file by path", () => {
  const listed = SOURCE_LIST_TESTS.find(({ runner }) => runner === "vitest");
  assert.ok(listed);
  const missing = `${listed.file}.missing`;
  assert.throws(
    () => runSourceListTests([listed, { file: missing, runner: "vitest" }]),
    { message: `Missing source list test: ${missing}` },
  );
});

void test("PR runners exclude every SOURCE_LIST_TESTS file while local and nightly runs keep them", () => {
  const allListed = SOURCE_LIST_TESTS.map(({ file }) => file);
  const kept = "packages/cli/test/bin.test.mts";
  assert.deepEqual(excludeSourceListTests([...allListed, kept], "pr"), [kept]);
  assert.deepEqual(excludeSourceListTests([...allListed, kept], undefined), [...allListed, kept]);
  assert.deepEqual(excludeSourceListTests([...allListed, kept], "nightly"), [...allListed, kept]);

  const nodeListed = SOURCE_LIST_TESTS.filter(({ runner }) => runner === "node").map(({ file }) => file);
  assert.ok(nodeListed.length > 0);
  assert.equal(runPackageTests(nodeListed, { CAIRN_TEST_SELECTION: "pr", CAIRN_TEST_SHARD: "invalid" }), 0);

  const corpusDirectory = resolve(repositoryRoot, "packages/corpus-core");
  const corpusListed = SOURCE_LIST_TESTS
    .filter(({ file }) => file.startsWith("packages/corpus-core/"))
    .map(({ file }) => file.slice("packages/corpus-core/".length));
  assert.ok(corpusListed.length > 0);
  const prVitest = vitestShard(["src/**/*.test.ts"], { CAIRN_TEST_SELECTION: "pr" }, corpusDirectory);
  const shardedPrVitest = vitestShard(["src/**/*.test.ts"], { CAIRN_TEST_SELECTION: "pr", CAIRN_TEST_SHARD: "1/1" }, corpusDirectory);
  for (const selection of [prVitest, shardedPrVitest]) {
    for (const file of corpusListed) assert.ok(!selection.include.includes(file), `vitestShard PR mode should exclude ${file}`);
    assert.ok(selection.include.length > 0);
  }
  assert.deepEqual(vitestShard(["src/**/*.test.ts"], {}, corpusDirectory), { include: ["src/**/*.test.ts"] });
  assert.deepEqual(vitestShard(["src/**/*.test.ts"], { CAIRN_TEST_SELECTION: "nightly" }, corpusDirectory), { include: ["src/**/*.test.ts"] });

  const workspace = readPackages(repositoryRoot);
  const scriptsFor = (directory: string) => (JSON.parse(readRepoFile(`${directory}/package.json`)) as { scripts: Record<string, string> }).scripts;
  const quickPlan = planQuickTests([...allListed, kept], workspace, scriptsFor);
  assert.deepEqual(quickPlan.launches.flatMap(({ args }) => args.filter((arg) => arg.endsWith(".test.mts"))), ["test/bin.test.mts"]);
  assert.deepEqual([...quickPlan.deferred], [...new Set(allListed)].map(file => [file, "source list tests in route"]));
});

void test("CI layout accepts the source-list step and ci-result reports a route failure", () => {
  const ciSource = readRepoFile(".github/workflows/ci.yml");
  const { jobs } = parse(ciSource) as WorkflowDoc;
  const sourceListStep = jobs.route?.steps?.find(({ id }) => id === "source_list_tests");
  assert.equal(sourceListStep?.run, SOURCE_LIST_CHECK_COMMAND);
  assert.equal(jobs.route?.outputs?.source_list_tests, "${{ steps.source_list_tests.outcome }}");
  const guardrailsSource = readRepoFile(".github/workflows/guardrails.yml");
  assert.doesNotThrow(() => checkCiLayout(ciSource, guardrailsSource));

  const allQuickGreen = JSON.stringify(Object.fromEntries(QUICK_CHECKS.map((name) => [name, "success"])));
  const failures = checkCiResult({
    route: { result: "failure", outputs: { docs_only: "false", source_list_tests: "success", quick_checks: allQuickGreen } },
    "build-test-cli": { result: "skipped" },
    "build-test-sidecar": { result: "skipped" },
    "build-test-rest": { result: "skipped" },
    "web-tests": { result: "skipped" },
    checks: { result: "skipped" },
  });
  assert.deepEqual(failures, ["route: failure"]);
});
