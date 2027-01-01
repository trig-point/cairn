import assert from "node:assert/strict";
import test from "node:test";
import { museEmberReviewSeatId, museReviewSeatId, museReviewSeatIds } from "../src/review-panel.ts";

void test("museReviewSeatIds lists every Muse review seat", () => {
  const expected = ["musewonder-1.0", "muse-ember-1.1"] as const;
  assert.deepEqual([museReviewSeatId, museEmberReviewSeatId], expected);
  assert.deepEqual(museReviewSeatIds, expected);
});
