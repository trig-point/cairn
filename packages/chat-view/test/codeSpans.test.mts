import assert from "node:assert/strict";
import test from "node:test";
import { cairnCommandTerm } from "../src/codeSpans.ts";

void test("only a Cairn command's words are looked up, cut at a word, and nothing else counts as one", () => {
  assert.equal(cairnCommandTerm("cairn lane start x --machine y"), "cairn lane start x");
  assert.equal(cairnCommandTerm("cairn profile --host restore /tmp/backup"), "cairn profile --host restore");
  const long = `cairn lane start ${"reviewer ".repeat(12)}`.trim();
  assert.equal(cairnCommandTerm(long), `cairn lane start${" reviewer".repeat(7)}`);
  assert.equal(cairnCommandTerm("cairn-move abc --to host now"), undefined);
  assert.equal(cairnCommandTerm("cairn usage\ncairn paths"), undefined);
});
