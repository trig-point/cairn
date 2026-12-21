import assert from "node:assert/strict";
import test from "node:test";

import {SUBJECT_LEVEL_SCALE} from "../src/index.ts";

void test("the subject level scale holds exactly the hand-listed bands, ranks and descriptions", () => {
  assert.deepEqual(SUBJECT_LEVEL_SCALE, {
    new: {rank: 0, description: "never encountered"},
    encountered: {rank: 1, description: "met it, has not landed"},
    follows: {rank: 2, description: "can follow an explanation using the field's normal vocabulary"},
    fluent: {rank: 3, description: "works in it; skip the basics"},
  });
});
