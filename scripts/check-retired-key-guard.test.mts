import assert from "node:assert/strict";
import test from "node:test";
import {  retiredKeyProblems as productionProblems, retiredKeyFixtureProblems, retiredKeyFixtureSources } from "./check-retired-key-guard.mts";

const baseline = retiredKeyFixtureSources();
const retiredKeyProblems = (overrides: ReadonlyMap<string, string> = new Map(), rows?: Parameters<typeof retiredKeyFixtureProblems>[1]) => retiredKeyFixtureProblems(new Map([...baseline, ...overrides]), rows);

void test("today's exact references pass, including the three presence callers", () => assert.deepEqual(productionProblems(), []));

void test("the scanner's comparison row does not permit a value read beside it", () => {
  const path = "packages/cli/src/member-config-legacy.ts";
  const source = baseline.get(path)!;
  const changed = source.replace("if (memberName === RETIRED_AGENT_CREDENTIALS_KEY)", "if (memberName === ({} as Record<string, unknown>)[RETIRED_AGENT_CREDENTIALS_KEY])");
  assert.notEqual(changed, source);
  const problems = retiredKeyProblems(new Map([[path, changed]]));
  assert.ok(problems.some(problem => problem.startsWith("cli/src/member-config-legacy.ts:") && problem.includes("(forbidden)")));
  assert.ok(problems.some(problem => problem.includes("scanner-name: expected 1 references, found 0")));
});
