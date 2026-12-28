import assert from "node:assert/strict";
import { test } from "node:test";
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
