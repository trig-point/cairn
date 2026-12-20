import assert from "node:assert/strict";
import test from "node:test";
import { baselineProblems } from "./baseline-utils.mts";

void test("baseline rejects new warnings and accepts matching warnings in full and affected modes", () => {
  const baseline: [string, string] = ["changed.ts :: rule :: warning", "unrelated.ts :: rule :: warning"];
  const base = { kind: "present", signatures: baseline } as const;
  const files = new Set(["changed.ts"]);
  assert.deepEqual(baselineProblems([], [], { kind: "absent" }), []);
  assert.deepEqual(baselineProblems([baseline[0]], baseline, base, files), []);
  assert.deepEqual(baselineProblems([baseline[0], "changed.ts :: rule :: new"], baseline, base, files), ["NEW finding: changed.ts :: rule :: new"]);
  assert.deepEqual(baselineProblems([baseline[0]], [], { kind: "absent" }), [`NEW finding: ${baseline[0]}`]);
});
