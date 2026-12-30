import assert from "node:assert/strict";
import test from "node:test";
import { CAIRN_GUIDE_TERMS } from "@cairn/contract";
import { cairnCommandTerm, isGlossaryTerm } from "../src/codeSpans.ts";

void test("glossary candidates include technical terms but leave ordinary words and identifiers plain", () => {
  for (const term of ["EBUSY", "HTTP", "Go", "React", "go test", "go build", "TypeScript", "WebSocket", "worktree", "idempotent", "race condition", "race  condition", "sha256", "git rebase", "npm ci", "useEffect", "--strict", "waits-for-task"]) {
    assert.equal(isGlossaryTerm(term), true, term);
  }
  for (const term of ["A", "I", "AFA4298", "go", "go ahead", "react", "react now", "Stalled", "worked", "In Review", "No lane or PR", "reviewer", "result", "randomVariable", "", "foo-bar"]) {
    assert.equal(isGlossaryTerm(term), false, term);
  }
  for (const term of CAIRN_GUIDE_TERMS.keys()) assert.equal(isGlossaryTerm(term), true, term);
});

void test("only a Cairn command's words are looked up, cut at a word, and nothing else counts as one", () => {
  assert.equal(cairnCommandTerm("cairn lane start x --machine y"), "cairn lane start x");
  assert.equal(cairnCommandTerm("cairn profile --host restore /tmp/backup"), "cairn profile --host restore");
  const long = `cairn lane start ${"reviewer ".repeat(12)}`.trim();
  assert.equal(cairnCommandTerm(long), `cairn lane start${" reviewer".repeat(7)}`);
  assert.equal(cairnCommandTerm("cairn-move abc --to host now"), undefined);
  assert.equal(cairnCommandTerm("cairn usage\ncairn paths"), undefined);
});
