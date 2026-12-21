import assert from "node:assert/strict";
import test from "node:test";

import { paidFailureCost, subscriptionClaimReply } from "../src/judge-history.ts";

function grant(model: string) {
  return {
    ok: true, status: "claimed", operationId: "claim", judgeRunId: "run", subscription: 1,
    round: { roundKey: "round", targetRef: "ref", findings: [] },
    identity: {
      role: "JUDGE_SONNET", model, effort: "high", pool: "claude-cap",
      judgeVersion: "judge:sha256:abc", rulesetVersion: "validity-rules:v2",
    },
  };
}

void test("a subscription judge grant parses for Sonnet 5.5 and 5.6 and is refused for any other model", () => {
  assert.equal(subscriptionClaimReply.safeParse(grant("claude-sonnet-5-5")).success, true);
  assert.equal(subscriptionClaimReply.safeParse(grant("claude-sonnet-5-6")).success, true);
  assert.equal(subscriptionClaimReply.safeParse(grant("claude-sonnet-5-4")).success, false);
  assert.equal(subscriptionClaimReply.safeParse(grant("claude-opus-5-6")).success, false);
});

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
