import assert from "node:assert/strict";
import test from "node:test";
import { pageUpScrollRows, wheelScrollRows } from "../src/features/terminal/reducer.ts";

void test("pixel wheels retain fractional rows and reverse direction", () => {
  assert.equal(wheelScrollRows(-51, 0, 24, 17), 3);
  assert.equal(wheelScrollRows(51, 0, 24, 17), -3);
  assert.equal(wheelScrollRows(-2, 0, 24, 17), 2 / 17);
  assert.equal(Math.abs(wheelScrollRows(0, 0, 24, 17)), 0);
});

void test("line and page wheels use their native units without a measured row height", () => {
  assert.equal(wheelScrollRows(-2, 1, 24), 2);
  assert.equal(wheelScrollRows(2, 1, 24, 0), -2);
  assert.equal(wheelScrollRows(-2, 2, 24), 48);
  assert.equal(wheelScrollRows(2, 2, 24, 0), -48);
});

void test("Shift+PageUp moves one screen less a row and other keys carry no distance", () => {
  assert.equal(pageUpScrollRows("PageUp", true, 24), 23);
  assert.equal(pageUpScrollRows("PageUp", true, 1), 1);
  assert.equal(pageUpScrollRows("PageUp", false, 24), 0);
  assert.equal(pageUpScrollRows("PageDown", true, 24), 0);
});
