import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { main } from "./run-package-tests.mts";
import testReport, { repositoryPath, TEST_REPORT_OPTIONS, TEST_REPORTS_DIRECTORY, withTestReport } from "./test-file-junit.mts";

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

void test("a partial report write leaves no artifact", async context => {
  const root = mkdtempSync(join(tmpdir(), "cairn-junit-partial-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  context.mock.property(process, "env", { ...process.env, RUNNER_TEMP: root });
  const write = fs.writeFileSync;
  context.mock.method(fs, "writeFileSync", (path: string) => {
    write(path, "<testsuites>");
    throw new Error("disk full");
  });
  syncBuiltinESMExports();
  try {
    const output = await Array.fromAsync(testReport((async function* () {})()));
    assert.match(output.join(""), /TEST_REPORT_UNAVAILABLE disk full/u);
    assert.deepEqual(readdirSync(join(root, TEST_REPORTS_DIRECTORY)), []);
  } finally {
    context.mock.restoreAll();
    syncBuiltinESMExports();
  }
});

void test("a failed test report contains only XML 1.0 characters", context => {
  const { exit, report } = run(context, {
    "colored.test.mts": String.raw`void test("red", () => { throw new Error("\x1b[31mred\0\x1b[0m"); });`,
  });
  assert.equal(exit, 1);
  const xml = report();
  assert.match(xml, /<failure[\s\S]*red/u);
  assert.doesNotMatch(xml, /[^\t\n\r\u0020-\uD7FF\uE000-\uFFFD\u{10000}-\u{10FFFF}]/u);
});
