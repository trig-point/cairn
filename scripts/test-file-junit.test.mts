import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./run-package-tests.mts";
import { repositoryPath, TEST_REPORT_OPTIONS, TEST_REPORTS_DIRECTORY, withTestReport } from "./test-file-junit.mts";
import { vitestFileReport } from "./test-file-telemetry.mts";

/** Runs the given files through the package runner, as a CI job does. */
function run(context: TestContext, files: Record<string, string>, prepare: (runnerTemp: string) => void = () => undefined) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "test-file-junit-")));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [name, body] of Object.entries(files)) writeFileSync(join(root, name), `import { describe, it, test } from "node:test";\n${body}\n`);
  const runnerTemp = join(root, "runner");
  mkdirSync(runnerTemp);
  prepare(runnerTemp);
  const environment: NodeJS.ProcessEnv = { ...process.env, RUNNER_TEMP: runnerTemp, npm_package_name: "@cairn/junit-probe" };
  for (const name of ["NODE_TEST_CONTEXT", "CAIRN_COVERAGE_DIR", "CAIRN_TEST_SHARD"]) delete environment[name];
  context.mock.property(process, "env", environment);
  const exit = main(["--test", "--test-reporter=dot", `${root.replaceAll("\\", "/")}/*.test.mts`], environment);
  const directory = join(runnerTemp, TEST_REPORTS_DIRECTORY);
  const report = () => readdirSync(directory).map((name) => readFileSync(join(directory, name), "utf8")).join("");
  return { exit, report, path: (name: string) => repositoryPath(join(root, name)) };
}
const red = 'void test("red", () => { throw new Error("red"); });';

void test("each reported test carries its file and the groups above it, inside one suite", (context) => {
  const { exit, report, path } = run(context, {
    "first.test.mts": `void test("same title", () => {}); void describe("one", () => { void it("inner", () => {}); }); void describe("two", () => { void it("inner", () => {}); }); ${red}`,
    "second.test.mts": 'void test("same title", () => {});',
    "third.test.mts": 'throw new Error("crashed before a test");',
  });
  assert.equal(exit, 1);
  const text = report();
  const names = [...text.matchAll(/<testcase name="([^"]*)"/gu)].map(([, name]) => name!.replaceAll("&gt;", ">"));
  assert.deepEqual(names.sort(), [
    `${path("first.test.mts")}: one > inner`, `${path("first.test.mts")}: red`, `${path("first.test.mts")}: same title`, `${path("first.test.mts")}: two > inner`,
    `${path("second.test.mts")}: same title`, `${path("third.test.mts")}: the whole file`,
  ].sort());
  assert.match(text, /<testsuites><testsuite name="node">[\s\S]*<\/testsuite><\/testsuites>\n$/u);
});

void test("a report that cannot be written changes no result", (context) => {
  const blocked = (runnerTemp: string) => { writeFileSync(join(runnerTemp, TEST_REPORTS_DIRECTORY), "a file where the folder belongs"); };
  assert.equal(run(context, { "green.test.mts": 'void test("green", () => {});' }, blocked).exit, 0);
  context.mock.restoreAll();
  assert.equal(run(context, { "red.test.mts": red }, blocked).exit, 1);
});

void test("a run keeps the reporters it had", () => {
  const own = ["--test-reporter=spec", "--test-reporter-destination=stdout"];
  assert.deepEqual(withTestReport(["--test", ...own], false), ["--test", ...own, ...TEST_REPORT_OPTIONS]);
  assert.deepEqual(withTestReport(["--test"], false), ["--test", "--test-reporter=tap", "--test-reporter-destination=stdout", ...TEST_REPORT_OPTIONS]);
});

void test("Vitest puts the package's folder in front of its file names", (context) => {
  context.mock.property(process, "env", { ...process.env, RUNNER_TEMP: tmpdir() });
  const directory = resolve("packages/core");
  context.mock.method(process, "cwd", () => directory);
  const junit = vitestFileReport("unit").reporters?.find((reporter) => Array.isArray(reporter));
  assert.equal(junit?.[1].classnameTemplate, "packages/core/{filename}");
});
