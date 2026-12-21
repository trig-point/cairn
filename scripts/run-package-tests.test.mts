import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defaultTestConcurrency, main, packageTestOptions, readTestConcurrency } from "./run-package-tests.mts";

const webVariables = ["CAIRN_WEB_TEST_CONCURRENCY", "CAIRN_TEST_CONCURRENCY"];

void test("package test options cap concurrency by default", () => {
  assert.deepEqual(packageTestOptions(["--test"], 150000, 4), ["--test", "--test-timeout=150000", "--test-concurrency=4"]);
  assert.equal(defaultTestConcurrency(undefined, 32), 4);
  assert.equal(readTestConcurrency({}), defaultTestConcurrency());
});

void test("the default cap never exceeds one less than the CPU count", () => {
  for (const [cap, parallelism, expected] of [[4, 32, 4], [4, 5, 4], [4, 4, 3], [4, 2, 1], [4, 1, 1], [2, 4, 2], [2, 2, 1]] as const) {
    assert.equal(defaultTestConcurrency(cap, parallelism), expected, `cap ${cap} on ${parallelism} CPUs`);
  }
});

void test("an explicit --test-concurrency keeps the caller's value", () => {
  for (const explicit of [["--test-concurrency=1"], ["--test-concurrency", "1"]]) {
    assert.deepEqual(packageTestOptions(["--test", ...explicit], 150000, 4), ["--test", ...explicit, "--test-timeout=150000"]);
  }
});

void test("CAIRN_TEST_CONCURRENCY overrides the package default", () => {
  assert.equal(readTestConcurrency({ CAIRN_TEST_CONCURRENCY: "2" }), 2);
});

void test("the web suite defaults to 2 and prefers CAIRN_WEB_TEST_CONCURRENCY", () => {
  assert.equal(readTestConcurrency({}, webVariables, 2), 2);
  assert.equal(readTestConcurrency({ CAIRN_TEST_CONCURRENCY: "3" }, webVariables, 2), 3);
  assert.equal(readTestConcurrency({ CAIRN_WEB_TEST_CONCURRENCY: "1", CAIRN_TEST_CONCURRENCY: "3" }, webVariables, 2), 1);
});

void test("a malformed concurrency override refuses and names the variable", () => {
  for (const value of ["0", "-2", "four", "1.5"]) {
    assert.throws(() => readTestConcurrency({ CAIRN_TEST_CONCURRENCY: value }), new RegExp(`^Error: CAIRN_TEST_CONCURRENCY must be a positive integer, got "${value}"$`, "u"));
    assert.throws(() => readTestConcurrency({ CAIRN_WEB_TEST_CONCURRENCY: value }, webVariables, 2), /^Error: CAIRN_WEB_TEST_CONCURRENCY must be a positive integer/u);
  }
});

void test("a shard runs only its share of the package's files, and a shard with none of them says so and runs nothing", (context) => {
  const root = mkdtempSync(join(tmpdir(), "run-package-tests-shard-"));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const marks = join(root, "marks");
  for (const name of ["first", "second"]) {
    const source = [
      'import { writeFileSync } from "node:fs";',
      'import { join } from "node:path";',
      'import test from "node:test";',
      `void test("${name}", () => { writeFileSync(join(process.env.SHARD_FIXTURE_MARKS ?? "", "${name}"), ""); });`,
    ].join("\n");
    writeFileSync(join(root, `${name}.test.mts`), `${source}\n`);
  }
  const environment: NodeJS.ProcessEnv = { ...process.env, SHARD_FIXTURE_MARKS: marks, RUNNER_TEMP: join(root, "runner"), npm_package_name: "@cairn/shard-fixture" };
  delete environment.NODE_TEST_CONTEXT;
  context.mock.property(process, "env", environment);
  const written: string[] = [];
  const write = process.stdout.write.bind(process.stdout);
  context.mock.method(process.stdout, "write", (chunk: string | Uint8Array) => { written.push(String(chunk)); return write(chunk); });
  const pattern = `${root.replaceAll("\\", "/")}/*.test.mts`;
  const runShard = (shard: string) => {
    rmSync(marks, { recursive: true, force: true });
    mkdirSync(marks);
    written.length = 0;
    const exit = main(["--test", "--test-reporter=dot", pattern], { ...environment, CAIRN_TEST_SHARD: shard });
    return { exit, ran: readdirSync(marks).sort(), printed: written.join("") };
  };
  const first = runShard("1/2");
  assert.deepEqual([first.exit, first.ran], [0, ["first"]]);
  const second = runShard("2/2");
  assert.deepEqual([second.exit, second.ran], [0, ["second"]]);
  const empty = runShard("3/3");
  assert.deepEqual([empty.exit, empty.ran], [0, []]);
  assert.match(empty.printed, /^CAIRN_TEST_SHARD_EMPTY 3\/3$/mu);
  assert.doesNotMatch(first.printed + second.printed, /CAIRN_TEST_SHARD_EMPTY/u);
});
