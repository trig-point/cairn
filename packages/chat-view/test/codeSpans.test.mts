import assert from "node:assert/strict";
import test from "node:test";
import { cairnCommandTerm } from "../src/codeSpans.ts";

void test("a long Cairn command is looked up whole or cut at a word, and nothing else counts as one", () => {
  assert.equal(cairnCommandTerm("cairn lane start x --machine y"), "cairn lane start x --machine y");
  const long = `cairn lane start reviewer --brief ${"folder/".repeat(5)}brief.md --parent orchestrator --bypass`;
  assert.equal(cairnCommandTerm(long), `cairn lane start reviewer --brief ${"folder/".repeat(5)}brief.md`);
  assert.equal(cairnCommandTerm("cairn-move abc --to host now"), undefined);
  assert.equal(cairnCommandTerm("cairn usage\ncairn paths"), undefined);
});
