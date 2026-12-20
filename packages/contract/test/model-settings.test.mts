import assert from "node:assert/strict";
import test from "node:test";
import { validateModelValues, parseFleetDefaults, parseFleetSettings } from "../src/fleet/model-settings.ts";

void test("the models allowlist rejects unknown keys, names carrying credentials and credential-shaped values without echoing them", () => {
  const secret = ["sk", "ant", "abcdefghijklmnopqrstuvwxyz"].join("-");
  for (const values of [{ UNKNOWN: "x" }, { MODEL_API_KEY: "gpt-6.2-sol" }, { MODEL_PASSWORD: "gpt-6.2-sol" }, { MODEL_LANE_X: secret }, { EFFORT_LANE_X: "huge" }, { POOL_LANE_X: secret }, { MODEL_LANE_X: "eyJhbGciOi.secret" }, { MODEL_LANE_X: "a".repeat(40) }]) {
    assert.throws(() => validateModelValues(values), (error) => error instanceof Error && error.message === "invalid models entry");
  }
  assert.deepEqual(validateModelValues({ MODEL_REVIEW_MIMO: "primalabs-ai/MiMo-V2.6-Pro-RL", EFFORT_LANE_X: "xhigh", POOL_JUDGE: "gateway-budget" }),
    { MODEL_REVIEW_MIMO: "primalabs-ai/MiMo-V2.6-Pro-RL", EFFORT_LANE_X: "xhigh", POOL_JUDGE: "gateway-budget" });
  assert.deepEqual(validateModelValues({}), {});
  assert.throws(() => parseFleetDefaults({ family: "models", version: "a".repeat(64), values: {}, other: true }));
  assert.throws(() => parseFleetSettings({ family: "models", appliedVersion: null, pinned: ["MODEL_SECRET"], recordState: "absent", freshness: "current" }));
});
