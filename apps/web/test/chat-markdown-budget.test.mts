import assert from "node:assert/strict";
import test from "node:test";

import { markdownBudgetExceeded } from "../src/features/chat/markdownBudget.ts";
import { referenceRules } from "../src/features/chat/references.ts";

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

// Long enough that a scan restarting at every character never ends inside the file's hang limit.
void test("a long unbroken token is scanned for links once, not from each of its characters", () => {
  const rules = referenceRules({ githubRepo: "example/repo", teamKeys: { incomplete: null, teams: [] } });
  const length = 1_000_000;
  const found = ["a".repeat(length), "A".repeat(length), `${"a".repeat(length)} #1`].flatMap((run) =>
    rules.flatMap((rule) => (rule.kind === "parts" ? rule.find(run, false, { before: "", after: "" }) : [])));
  assert.deepEqual(found.map((part) => part.start), [length + 1]);
});
