import assert from "node:assert/strict";
import { test } from "node:test";
import { JudgeBudgetExhaustedError, JudgePhaseTimer, JudgeSeatFailure } from "../src/judge-execution.ts";

void test("a budget failure names the phase and score it cut off, and each phase reports its elapsed time", () => {
  let now = 1_000;
  const lines: string[] = [];
  const timer = new JudgePhaseTimer(() => now, "Subscription judge run, 11 findings", line => lines.push(line));
  timer.enter("paid reserve");
  now = 1_400;
  timer.enter("score 3 of 11");
  now = 19_400;
  const explained = timer.explain(new JudgeSeatFailure("budget_exhausted", "budget_exhausted"));
  assert.ok(explained instanceof JudgeSeatFailure && explained.code === "budget_exhausted", "the failure lost its budget code");
  assert.equal(explained.message,
    "budget_exhausted during score 3 of 11 after 18000 ms (18400 ms into the round; Subscription judge run, 11 findings)");
  assert.ok(timer.explain(new JudgeBudgetExhaustedError()) instanceof JudgeBudgetExhaustedError, "a pre-claim refusal changed class");
  const other = new JudgeSeatFailure("transport_failed", "Subscription judge seat unavailable");
  assert.equal(timer.explain(other), other, "a failure that is not a budget failure was rewritten");
  timer.close("failed");
  assert.deepEqual(lines, [
    "Subscription judge run, 11 findings: paid reserve ok in 400 ms",
    "Subscription judge run, 11 findings: score 3 of 11 failed in 18000 ms",
    "Subscription judge run, 11 findings: seat part of round failed in 18400 ms",
  ]);
});
