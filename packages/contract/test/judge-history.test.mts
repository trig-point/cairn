import assert from "node:assert/strict";
import { test } from "node:test";
import { paidFailureCost } from "../src/judge-history.ts";

void test("a paid failure reports unknown cost unless the data host's claim reply proves it claimed nothing", () => {
  // Written from the claim handler in packages/review-store/src/write-judge.ts: these refusals come after the
  // operation ledger; the rest come before it, from a conflict, or stand in for a code nobody has listed yet.
  const afterLedger = ["registry_missing", "JUDGE_ROUND_NOT_FOUND", "JUDGE_GRANT_TOO_LARGE"];
  const otherwise = ["OPERATION_CONFLICT", "JUDGE_RUN_CONFLICT", "HISTORY_UNAVAILABLE", "HISTORY_DENIED", "STORE_BUSY",
    "JUDGE_WRITES_DISABLED", "BAD_INPUT", "JUDGE_REFUSAL_ADDED_LATER"];
  const unknown = { status: "unknown" }, none = { status: "known", usd: 0 };
  const observed = [...afterLedger, ...otherwise].map(code =>
    [code, { withoutReceipt: paidFailureCost(code, undefined), withReceipt: paidFailureCost(code, "claim-reply") }]);
  assert.deepEqual(Object.fromEntries(observed), Object.fromEntries([
    ...afterLedger.map(code => [code, { withoutReceipt: unknown, withReceipt: none }]),
    ...otherwise.map(code => [code, { withoutReceipt: unknown, withReceipt: unknown }]),
  ]));
});
