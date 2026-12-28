import assert from "node:assert/strict";
import { test } from "node:test";
import { RECEIPT_EXIT_CODES } from "../src/design-decision.ts";
import { comparedQuote, quoteHasGap, quoteStandsIn } from "../src/receipt.ts";

const message = "I said  “Muse goes through\r\nthe gateway”, like Gemini. Give it 12 hours, not 1.5 days. Don't cache.";

void test("a quote differs by a word and never by form, quote marks, case, spaces or punctuation at its end", () => {
  for (const same of ["muse goes through the gateway", "\"Muse goes through the gateway\"", "like GEMINI!", "don\u2019t cache..."]) {
    assert.equal(quoteStandsIn(same, message), true, same);
  }
  assert.equal(quoteStandsIn("cafe\u0301", "the caf\u00e9 is shut"), true);
  for (const different of ["Muse goes past the gateway", "like, Gemini", "like Gemini. Give it 12 hours, not 2 days"]) {
    assert.equal(quoteStandsIn(different, message), false, different);
  }
});

void test("only whole words count, so a number or a word inside another is not found", () => {
  for (const part of ["2 hours", "5 days", "Don", "cach", "ike Gemini"]) assert.equal(quoteStandsIn(part, message), false, part);
  assert.equal(quoteStandsIn("12 hours", message), true);
});

void test("a quote with a part left out is named as one, and punctuation alone is no words", () => {
  assert.deepEqual(["Muse [...] gateway", "Muse [\u2026] gateway", "Muse [the] gateway"].map(quoteHasGap), [true, true, false]);
  assert.equal(comparedQuote(" ?! "), "");
  assert.equal(quoteStandsIn("...", message), false);
});

void test("a quote stands only as whole words, whatever is written around or between them", () => {
  const rows: [string, string, boolean][] = [
    ["blocking calls only", "Non-blocking calls only", false], ["ship it at 2", "ship it at 2:30", false], ["2 days", "give it 1-2 days", false],
    ["5 degrees", "set -5 degrees", false], ["5", "cut 5%", false], ["use c", "use C\uFF03", false], ["5", "cut 5\u066A", false], ["5", "cut 5\uFF05", false], ["5", "cut 5\u2030", false], ["5", "cut 5\u2031", false], ["-", "one - two", false], ["don", "don't", false], ["2", "1.2", false],
    ["yes", "yes/no", false], ['"like Gemini"', "like Gemini.", true], ["the gateway", '"the gateway", like Gemini', true],
    ["use it", "use it\u3002", true], ["it now", "ship it\u2014now", true], ["Ship it (Recommended).", "Ship it (Recommended)", true],
    ["Ship (Recommended)", "Ship", false],
  ];
  for (const [words, text, found] of rows) assert.equal(quoteStandsIn(words, text), found, `${words} in ${text}`);
});

void test("every result and every way of ending has its own exit code", () => {
  assert.deepEqual(RECEIPT_EXIT_CODES,
    { found: 0, "not-in-words": 1, usage: 2, "not-from-operator": 3, unreadable: 4, "not-checked": 5, refused: 6, unreachable: 7 });
});
