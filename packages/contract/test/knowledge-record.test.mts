import assert from "node:assert/strict";
import test from "node:test";

import {QUIZ_LEVELS} from "../src/knowledge-record.ts";

void test("the quiz level table holds exactly the two quiz events and their levels", () => {
  assert.deepStrictEqual(QUIZ_LEVELS, {
    "answered-question": ["new", "encountered"],
    "prompted-elaboration": ["encountered", "follows"],
  });
});
