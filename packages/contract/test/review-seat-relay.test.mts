import assert from "node:assert/strict";
import test from "node:test";
import { MAX_REVIEW_SEAT_FOCUS_BYTES, MAX_REVIEW_SEAT_REPLY_BYTES, MAX_REVIEW_SEAT_REQUEST_BYTES, parseConnectorFrame,
  parseSidecarFrame, REVIEW_SEAT_BUDGET_MS, REVIEW_SEAT_REQUEST, reviewSeatReply, serializeFrame,
  type ReviewSeatStart } from "../src/fleet.ts";

const start: ReviewSeatStart = {
  type: REVIEW_SEAT_REQUEST, kind: "start", attempt: "a5f5dcb1-0402-4f67-81c6-87205d662f97", requestId: "panel123:codex",
  fingerprint: "a".repeat(64), repository: "cairn", pr: 1, head: "b".repeat(40), baseTip: "c".repeat(40), mergeBase: "d".repeat(40),
  baseBranch: "main", focus: "lens", budgetMs: REVIEW_SEAT_BUDGET_MS,
};

void test("accepts exactly 128 KiB of focus and refuses the next UTF-8 byte", () => {
  const focus = "é".repeat(MAX_REVIEW_SEAT_FOCUS_BYTES / 2);
  const valid = { ...start, focus };
  assert.deepEqual(parseConnectorFrame(serializeFrame(valid)), valid);
  assert.throws(() => serializeFrame({ ...valid, focus: focus + "!" }), /request-too-large/u);
});

void test("rejects padding above the serialized request cap", () => {
  const text = JSON.stringify(start);
  assert.deepEqual(parseConnectorFrame(text.padEnd(MAX_REVIEW_SEAT_REQUEST_BYTES)), start);
  assert.throws(() => parseConnectorFrame(text.padEnd(MAX_REVIEW_SEAT_REQUEST_BYTES + 1)), /request-too-large/u);
});

void test("rejects request fields and repository keys outside the seat contract", () => {
  for (const invalid of [{ ...start, prompt: "assembled prompt" }, { ...start, path: "/tmp/fake" },
    { ...start, url: "https://" + ["example", "invalid"].join(".") }, { ...start, repository: "other" }, { ...start, credential: "fixture" },
    { ...start, argv: [] }, { ...start, diff: "fixture diff" }]) {
    assert.throws(() => parseConnectorFrame(JSON.stringify(invalid)), /invalid-request/u);
  }
});

void test("replaces oversized and invalid replies with closed refusals", () => {
  const big = reviewSeatReply(start, { outcome: "reviewed", text: "z".repeat(MAX_REVIEW_SEAT_REPLY_BYTES) });
  const expected = reviewSeatReply(start, { outcome: "refused", code: "reply-too-large" });
  assert.deepEqual(parseSidecarFrame(serializeFrame(big)), expected);
  assert.deepEqual(parseConnectorFrame(JSON.stringify(big)), expected);
  const invalid = { ...big, result: { outcome: "refused", code: "free-form worker text" } };
  assert.deepEqual(parseConnectorFrame(JSON.stringify(invalid)), reviewSeatReply(start, { outcome: "refused", code: "invalid-reply" }));
});
