import assert from "node:assert/strict";
import test from "node:test";

import {

  type DependencyCruiseRun,
  readDependencyReport,
} from "./depcruise-report.mts";

const reportWithViolation = JSON.stringify({
  modules: [{ source: "fixture.mts", dependencies: [] }],
  summary: {
    violations: [
      {
        from: "fixture.mts",
        rule: { name: "no-missing-deps", severity: "error" },
        to: "missing.mts",
        type: "dependency",
      },
    ],
    error: 1,
    warn: 0,
    info: 0,
    ignore: 0,
  },
});

function dependencyCruiseRun(
  overrides: Partial<DependencyCruiseRun> = {},
): DependencyCruiseRun {
  return {
    signal: null,
    status: 0,
    stderr: "",
    stdout: reportWithViolation,
    ...overrides,
  };
}

void test("accepts a nonzero exit when the report contains findings", () => {
  const report = readDependencyReport(dependencyCruiseRun({ status: 1 }));
  const [violation] = report.summary.violations;
  assert.equal(violation?.rule.name, "no-missing-deps");
  assert.equal(violation?.from, "fixture.mts");
  assert.equal(violation?.to, "missing.mts");
});


void test("rejects a nonzero exit without a parseable report as a tool failure", () => {
  assert.throws(
    () => readDependencyReport(dependencyCruiseRun({ status: 1, stdout: "not JSON" })),
    /dependency-cruiser tool failure: exited 1/u,
  );
});



void test("rejects a zero-status report that analyzed no modules", () => {
  assert.throws(
    () =>
      readDependencyReport(
        dependencyCruiseRun({
          stdout: JSON.stringify({
            modules: [],
            summary: { violations: [], error: 0, warn: 0, info: 0, ignore: 0 },
          }),
        }),
      ),
    /analyzed no modules/u,
  );
});
