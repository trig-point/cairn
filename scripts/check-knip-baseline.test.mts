import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  knipBaselineProblems,
} from "./check-knip-baseline.mts";
import {
  knipIssueSignatures,
  readKnipReport,
  type KnipRun,
} from "./knip-report.mts";

const fixturesDirectory = join(import.meta.dirname, "__knip_fixtures__");

function readFixture(fixtureName: string): string {
  return readFileSync(join(fixturesDirectory, fixtureName), "utf8");
}

function currentFixtureSignatures(): string[] {
  const knipRun: KnipRun = {
    signal: null,
    status: 0,
    stderr: "",
    stdout: readFixture("report-with-findings.json"),
  };
  return knipIssueSignatures(readKnipReport(knipRun));
}

void test("red mutation: a reported item absent from the baseline fails by name", () => {
  const currentSignatures = currentFixtureSignatures();
  const missingSignature = "exports:src/entry.ts:unused-export";
  const committedSignatures = currentSignatures.filter(
    (signature) => signature !== missingSignature,
  );

  const problems = knipBaselineProblems(currentSignatures, committedSignatures, {
    kind: "present",
    signatures: committedSignatures,
  });

  assert.ok(problems.includes(`NEW finding: ${missingSignature}`));
});
