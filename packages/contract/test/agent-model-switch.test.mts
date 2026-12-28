import assert from "node:assert/strict";
import test from "node:test";

import { MODEL_SWITCH_NOTICES } from "../src/agent-model-switch.ts";

void test("every switch receipt a person needs has its words", () => {
  assert.deepEqual(MODEL_SWITCH_NOTICES, {
    "default-changed": "Default model changed",
    "default-unchecked": "Default model not checked",
    "not-in-menu": "Not in the model menu",
  });
});
