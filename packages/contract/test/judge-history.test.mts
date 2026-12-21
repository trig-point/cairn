import assert from "node:assert/strict";
import test from "node:test";

import { subscriptionClaimReply } from "../src/judge-history.ts";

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
