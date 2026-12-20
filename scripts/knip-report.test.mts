import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  knipIssueSignatures,
  readKnipReport,
  type KnipRun,
} from "./knip-report.mts";

const fixturesDirectory = join(import.meta.dirname, "__knip_fixtures__");

function readFixture(fixtureName: string): string {
  return readFileSync(join(fixturesDirectory, fixtureName), "utf8");
}

function knipRun(
  stdout: string,
  overrides: Partial<KnipRun> = {},
): KnipRun {
  return {
    signal: null,
    status: 0,
    stderr: "",
    stdout,
    ...overrides,
  };
}

void test("accepts findings when Knip exits nonzero with a JSON report", () => {
  const report = readKnipReport(
    knipRun(readFixture("report-with-findings.json"), { status: 1 }),
  );

  assert.equal(knipIssueSignatures(report).length, 6);
});
