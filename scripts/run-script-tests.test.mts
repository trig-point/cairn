import assert from "node:assert/strict";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { spawnSync } from "node:child_process";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { TEST_REPORTS_DIRECTORY } from "./test-file-junit.mts";
import { defaultTestConcurrency } from "./run-package-tests.mts";
const runnerSourcePath = fileURLToPath(new URL("./run-script-tests.mts", import.meta.url));
const passingTestSource = 'import test from "node:test"; void test("passes", () => {});\n';
function runRunnerFixture(files: Record<string, string>, environment: NodeJS.ProcessEnv = {}) {
  const fixtureRoot = mkdtempSync(join(tmpdir(), "cairn-script-test-runner-"));
  const fixtureScriptsDirectory = join(fixtureRoot, "scripts");
  const fixtureRunnerPath = join(fixtureScriptsDirectory, "run-script-tests.mts");
  mkdirSync(fixtureScriptsDirectory);
  mkdirSync(join(fixtureRoot, "packages/cli/src"), { recursive: true });
  cpSync(fileURLToPath(new URL("../packages/cli/src/command-telemetry.ts", import.meta.url)), join(fixtureRoot, "packages/cli/src/command-telemetry.ts"));
  mkdirSync(join(fixtureRoot, "packages/host-service/src"), { recursive: true });
  cpSync(fileURLToPath(new URL("../packages/host-service/src/windows-child-environment.ts", import.meta.url)), join(fixtureRoot, "packages/host-service/src/windows-child-environment.ts"));
  mkdirSync(join(fixtureRoot, "test-support"));
  cpSync(fileURLToPath(new URL("../test-support/home-variables.mts", import.meta.url)), join(fixtureRoot, "test-support/home-variables.mts"));
  cpSync(fileURLToPath(new URL("../test-support/test-run-temp.mts", import.meta.url)), join(fixtureRoot, "test-support/test-run-temp.mts"));
  cpSync(runnerSourcePath, fixtureRunnerPath);
  cpSync(fileURLToPath(new URL("./ci-nightly-selection.mts", import.meta.url)), join(fixtureScriptsDirectory, "ci-nightly-selection.mts"));
  cpSync(fileURLToPath(new URL("./run-package-tests.mts", import.meta.url)), join(fixtureScriptsDirectory, "run-package-tests.mts"));
  mkdirSync(join(fixtureRoot, "ci"));
  writeFileSync(join(fixtureRoot, "ci/nightly-only.json"), "[]\n");
  writeFileSync(join(fixtureRoot, "ci/targets.json"), '{"testTimeoutMs":150000}\n');
  for (const filename of ["main-module.mts", "source-list-tests.mts", "test-process-guard.mts", "test-file-progress.mts", "test-file-junit.mts", "ci-test-shard.mts"]) cpSync(fileURLToPath(new URL(`./${filename}`, import.meta.url)), join(fixtureScriptsDirectory, filename));
  for (const [relativePath, fileContents] of Object.entries(files)) {
    const fixtureFilePath = join(fixtureScriptsDirectory, relativePath);
    mkdirSync(dirname(fixtureFilePath), { recursive: true });
    writeFileSync(fixtureFilePath, fileContents);
  }
  const fixtureTemp = join(fixtureRoot, "temp");
  mkdirSync(fixtureTemp);
  try {
    const childEnvironment: NodeJS.ProcessEnv = { ...process.env, RUNNER_TEMP: fixtureRoot, TEMP: fixtureTemp, TMP: fixtureTemp, TMPDIR: fixtureTemp, ...environment };
    delete childEnvironment.NODE_TEST_CONTEXT;
    delete childEnvironment.CAIRN_TEST_PROCESS_GUARD_DIR;
    delete childEnvironment.CAIRN_TEST_PROCESS_GUARD_LOG;
    if (!("CAIRN_TEST_CONCURRENCY" in environment)) delete childEnvironment.CAIRN_TEST_CONCURRENCY;
    const result = spawnSync(process.execPath, [fixtureRunnerPath], {
      cwd: fixtureRoot,
      env: childEnvironment,
      encoding: "utf8",
      windowsHide: true,
    });
    const reports = join(fixtureRoot, TEST_REPORTS_DIRECTORY);
    return { ...result, remainingTempEntries: readdirSync(fixtureTemp), reports: existsSync(reports) ? readdirSync(reports) : [] };
  } finally {
    rmSync(fixtureRoot, { force: true, recursive: true });
  }
}
void test("rejects a test-shaped JavaScript module instead of skipping it", () => {
  const runnerResult = runRunnerFixture({
    "passing.test.mts": passingTestSource,
    "renamed.test.mjs": "",
    "renamed.test.tsx": "",
  });
  assert.equal(runnerResult.signal, null);
  assert.equal(runnerResult.status, 1);
  assert.match(runnerResult.stderr, /script tests must use the \.test\.mts suffix: renamed\.test\.mjs, renamed\.test\.tsx/u);
});
void test("runs a nested script test instead of skipping it", () => {
  const runnerResult = runRunnerFixture({
    "passing.test.mts": passingTestSource,
    "nested/failing.test.mts":
      'import assert from "node:assert/strict";\nimport test from "node:test";\nvoid test("nested fixture is executed", () => {\n  assert.equal(process.execArgv[process.execArgv.indexOf("--import") + 1], new URL("../test-process-guard.mts", import.meta.url).href);\n  assert.ok(process.execArgv.includes("--test-timeout=150000"));\n  throw new Error("nested fixture executed");\n});\n',
  });
  const runnerOutput = `${runnerResult.stdout}\n${runnerResult.stderr}`.replaceAll("\\", "/");
  assert.equal(runnerResult.signal, null);
  assert.equal(runnerResult.status, 1, runnerOutput);
  assert.match(runnerOutput, /nested fixture executed/u);
  assert.equal(runnerResult.reports.filter(name => name.endsWith(".xml")).length, 1);
  assert.match(runnerOutput, /TEST_FILE_FINISHED scripts\/nested\/failing.test.mts failed ms=\d+/u); assert.match(runnerOutput, /TEST_FILE_FINISHED scripts\/passing.test.mts passed ms=\d+/u);
});
const concurrencyProbeSource = 'import test from "node:test"; void test("concurrency probe", () => { process.stdout.write(`CONCURRENCY ${process.execArgv.find((argument) => argument.startsWith("--test-concurrency=")) ?? "none"}\\n`); });\n';
const tempProbeSource = `
  import { mkdtempSync } from "node:fs";
  import { tmpdir } from "node:os";
  import { join } from "node:path";
  void test("leaves a fixture for the runner", () => {
    mkdtempSync(join(tmpdir(), "fixture-"));
  });
`;
void test("caps script test concurrency by default and cleans up test temp folders", () => {
  const runnerResult = runRunnerFixture({ "probe.test.mts": concurrencyProbeSource + tempProbeSource });
  assert.equal(runnerResult.status, 0, runnerResult.stderr);
  assert.deepEqual(runnerResult.remainingTempEntries, []);
  assert.match(runnerResult.stdout, new RegExp(`CONCURRENCY --test-concurrency=${defaultTestConcurrency()}\n`, "u"));
});
void test("uses CAIRN_TEST_CONCURRENCY for script tests", () => {
  const runnerResult = runRunnerFixture({ "probe.test.mts": concurrencyProbeSource }, { CAIRN_TEST_CONCURRENCY: "2" });
  assert.equal(runnerResult.status, 0, runnerResult.stderr);
  assert.match(runnerResult.stdout, /CONCURRENCY --test-concurrency=2\n/u);
});
void test("refuses a malformed CAIRN_TEST_CONCURRENCY before running script tests", () => {
  const runnerResult = runRunnerFixture({ "probe.test.mts": concurrencyProbeSource }, { CAIRN_TEST_CONCURRENCY: "0" });
  assert.equal(runnerResult.status, 1);
  assert.equal(runnerResult.stderr, 'CAIRN_TEST_CONCURRENCY must be a positive integer, got "0"\n');
  assert.doesNotMatch(runnerResult.stdout, /CONCURRENCY/u);
});
