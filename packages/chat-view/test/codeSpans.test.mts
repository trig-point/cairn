import assert from "node:assert/strict";
import test from "node:test";
import { cairnCommandTerm, withoutCairnArguments } from "../src/codeSpans.ts";

void test("only a Cairn command's words are looked up, cut at a word, and nothing else counts as one", () => {
  assert.equal(cairnCommandTerm("cairn lane start x --machine y"), "cairn lane start x");
  assert.equal(cairnCommandTerm("cairn profile --host restore /tmp/backup"), "cairn profile --host restore");
  const long = `cairn lane start ${"reviewer ".repeat(12)}`.trim();
  assert.equal(cairnCommandTerm(long), `cairn lane start${" reviewer".repeat(7)}`);
  assert.equal(cairnCommandTerm("cairn-move abc --to host now"), undefined);
  assert.equal(cairnCommandTerm("cairn usage\ncairn paths"), undefined);
});

void test("a made-up credential on a pasted Cairn line is cut from the text that leaves the page", () => {
  const line = "cairn admit --review-research-host 'host' -- 'member' 'made-up-credential-0123'";
  assert.equal(withoutCairnArguments(`Run this: ${line}\nThen wait.`), "Run this: cairn admit\nThen wait.");
  assert.equal(withoutCairnArguments("cairn is running, then check"), "cairn is running, then check");
});
