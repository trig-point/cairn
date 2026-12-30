import assert from "node:assert/strict";
import test from "node:test";
import { isMuseReviewSeatId, museEmberReviewSeatId, museReviewSeatId, museReviewSeatIds } from "../src/review-panel.ts";

void test("museReviewSeatIds lists every Muse review seat and matches isMuseReviewSeatId", () => {
  const expected = ["musewonder-1.0", "muse-ember-1.1"] as const;
  assert.deepEqual([museReviewSeatId, museEmberReviewSeatId], expected);
  assert.deepEqual(museReviewSeatIds, expected);
  for (const id of expected) assert.equal(isMuseReviewSeatId(id), true, id);
  for (const other of ["sonnet", "codex-gpt-6.2-sol", "muse-wonder-1.0", "muse-ember", "musewonder-full-1.0", ""]) {
    assert.equal(isMuseReviewSeatId(other), false, other);
  }
});
