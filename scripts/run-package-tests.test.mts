import assert from "node:assert/strict";
import test from "node:test";

import { ciTestBudget, defaultTestConcurrency, packageTestOptions, readTestConcurrency } from "./run-package-tests.mts";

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

void test("the CI test budget keeps package tasks times files at the CPU count", () => {
  for (const [cpus, packages, filesPerPackage] of [[1, 1, 1], [2, 2, 1], [3, 3, 1], [4, 2, 2], [5, 2, 2], [7, 2, 3], [8, 2, 4], [16, 4, 4], [32, 8, 4]] as const) {
    assert.deepEqual(ciTestBudget(cpus, {}), { packages, filesPerPackage }, `${cpus} CPUs`);
  }
});

void test("the CI test budget never plans more package tasks than the run tests, and a lone package keeps the usual default", () => {
  for (const [cpus, packageCount, packages, filesPerPackage] of [[4, 1, 1, 3], [32, 1, 1, 4], [2, 1, 1, 1], [32, 2, 2, 4], [32, 16, 8, 4]] as const) {
    assert.deepEqual(ciTestBudget(cpus, {}, packageCount), { packages, filesPerPackage }, `${packageCount} packages on ${cpus} CPUs`);
  }
});

void test("the CI test budget keeps a set CAIRN_TEST_CONCURRENCY and fits the package count around it", () => {
  assert.deepEqual(ciTestBudget(4, { CAIRN_TEST_CONCURRENCY: "1" }), { packages: 4, filesPerPackage: 1 });
  assert.deepEqual(ciTestBudget(4, { CAIRN_TEST_CONCURRENCY: "8" }), { packages: 1, filesPerPackage: 8 });
  assert.throws(() => ciTestBudget(4, { CAIRN_TEST_CONCURRENCY: "0" }), /CAIRN_TEST_CONCURRENCY must be a positive integer, got "0"/u);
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
