import assert from "node:assert/strict";
import test from "node:test";
import { checkPrTests } from "./pr-tests-lines.mts";

const path = "packages/example/test/example.test.mts";
const closest = "scripts/guardrails/lib/test-cases.test.mts";
const original = 'import test from "node:test"; test("kept", () => {});';
const added = `${original}\ntest("new case", () => {});`;
const evidence = (name: string, nearest = closest) => `- ${name}; rejects malformed input; validation regression; ${nearest}; existing case covers valid input only; remove the validation branch`;
const body = (lines: string) => `Tests:\n${lines}\n\nSource-growth:\n- CAI-3333`;
const file = (after: string, before = "") => [{ path, before, after }];
const exists = (candidate: string) => candidate === closest;

void test("accepts complete evidence and rejects missing evidence for added cases", () => {
  const accepted = [
    { files: file(added, original), text: body(evidence("new case")) },
  ];
  for (const fixture of accepted) assert.deepEqual(checkPrTests(fixture.files, fixture.text, exists), [], fixture.text);
  const rejected = ["",
    ];
  for (let index = 1; index < 6; index += 1) {
    const fields = evidence("new case").split(";");
    fields[index] = "";
    rejected.push(body(fields.join(";")));
  }
  for (const text of rejected) assert.match(checkPrTests(file(added, original), text, exists).join("\n"), /example.test.mts:2: new case: missing complete Tests: line/u, text);
});
