import assert from "node:assert/strict";
import test from "node:test";
import {
  WEBSOCKET_CLOSE_REASON_LIMIT_BYTES,
  boundCloseReason,
} from "../src/fleet.ts";

void test("a longer reason is cut to the byte limit rather than the character count", () => {
  const reason = `machine control connection lost: ${"r".repeat(200)}`;
  const bounded = boundCloseReason(reason);
  assert.equal(Buffer.byteLength(bounded, "utf8"), WEBSOCKET_CLOSE_REASON_LIMIT_BYTES);
  assert.ok(reason.startsWith(bounded), "what survives is the head of the original");
});

void test("a multi-byte character is never cut in half", () => {
  // 122 ASCII bytes then a three-byte snowman, so the limit falls on that snowman's first byte and
  // the whole character has to go. An aligned input proves nothing here: 41 snowmen are exactly
  // 123 bytes, so a cut there lands on a boundary whether or not the helper looks for one.
  const reason = `${"r".repeat(122)}☃${"☃".repeat(60)}`;
  const bounded = boundCloseReason(reason);
  assert.equal(bounded, "r".repeat(122), "the character straddling the limit is dropped whole");
  assert.equal(Buffer.byteLength(bounded, "utf8"), 122, "which leaves one byte of the limit unused");
  assert.ok(!bounded.includes("�"), "no replacement character stands in for half a character");
});
