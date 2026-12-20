import assert from "node:assert/strict";
import test from "node:test";

import { markdownBudgetExceeded } from "../src/features/chat/markdownBudget.ts";

function table(columns: number, bodyRows: number): string {
  const row = (cell: string): string => `|${` ${cell} |`.repeat(columns)}`;
  return [row("h"), row("---"), ...Array.from({ length: bodyRows }, () => row("x"))].join("\n");
}

void test("nesting at the bound passes and one more level is over", () => {
  assert.equal(markdownBudgetExceeded(`${"> ".repeat(20)}x`), false);
  assert.equal(markdownBudgetExceeded(`${"> ".repeat(21)}x`), true);
  assert.equal(markdownBudgetExceeded(`${">".repeat(21)} x`), true);
  assert.equal(markdownBudgetExceeded(`${"- ".repeat(21)}x`), true);
  assert.equal(markdownBudgetExceeded(`${"1. ".repeat(21)}x`), true);
  assert.equal(markdownBudgetExceeded(`${"  ".repeat(20)}- x`), true);
  assert.equal(markdownBudgetExceeded(`${"  ".repeat(19)}- x`), false);
});

void test("a table at the cell bound passes and one more row is over", () => {
  assert.equal(markdownBudgetExceeded(table(50, 99)), false);
  assert.equal(markdownBudgetExceeded(table(50, 100)), true);
  assert.equal(markdownBudgetExceeded(`${table(50, 60)}\n\n${table(50, 60)}`), true, "cells add up across tables");
});

void test("lines inside a fenced code block do not count toward nesting", () => {
  const fenced = ["```", `${">".repeat(40)} x`, `${"  ".repeat(40)}- x`, "```"].join("\n");
  assert.equal(markdownBudgetExceeded(fenced), false);
  assert.equal(markdownBudgetExceeded(fenced.replaceAll("```", "~~~")), false);
});
