import { strict as assert } from "node:assert";
import { test } from "node:test";

import { freeTextDraftMatches } from "../src/answer/index.ts";
import { readPromptFixture } from "./feed-question-harness.mts";

/** The field's rows and width as the capture paints them: text from column 5, up to the rule's end. */
function capturedField(fileName: string, firstRow: string): Readonly<{ rows: string[]; width: number }> {
  const lines = readPromptFixture(fileName).split("\n");
  const start = lines.findIndex((line) => line.startsWith(firstRow));
  const ruleIndex = lines.findIndex((line, lineIndex) => lineIndex > start && line.startsWith("───"));
  const rows = lines.slice(start, ruleIndex)
    .filter((line) => line.trim().length > 0)
    .map((line) => line.slice(5).trimEnd());
  return { rows, width: (lines[ruleIndex] ?? "").length - 5 };
}

const WRAPPED = capturedField("claude-free-text-wrapped-draft-plain.txt", "❯ 3. LONGSTART");
/** The text typed for the wrapped capture, its carriage return already turned into a newline. */
const WRAPPED_DRAFT_TEXT = `LONGSTART ${"word ".repeat(60)}\nsecond line ${"more ".repeat(60)}\nthird line LONGEND\n`;

void test("the wrapped capture's draft rows match the typed text only across its wrap points", () => {
  assert.equal(WRAPPED.rows.length, 11);
  assert.equal(WRAPPED.width, 70);
  assert.equal(freeTextDraftMatches(WRAPPED.rows, WRAPPED_DRAFT_TEXT, WRAPPED.width), true);
  assert.equal(freeTextDraftMatches(WRAPPED.rows, WRAPPED_DRAFT_TEXT.replace("second line", "secondline"), WRAPPED.width), false);
  assert.equal(freeTextDraftMatches(WRAPPED.rows, WRAPPED_DRAFT_TEXT.replace("LONGEND", "LONG END"), WRAPPED.width), false);
  assert.equal(freeTextDraftMatches(WRAPPED.rows, WRAPPED_DRAFT_TEXT.replace("word word", "wordword"), WRAPPED.width), false);
  assert.equal(freeTextDraftMatches(WRAPPED.rows, `${WRAPPED_DRAFT_TEXT}extra`, WRAPPED.width), false);
});
