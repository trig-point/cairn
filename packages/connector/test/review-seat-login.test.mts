import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { defaultReviewModelSettings } from "@cairn/contract";
import { resolveReviewRoster } from "@cairn/critic-harness";
import { reviewersSetUp } from "../src/review-seat-login.ts";
import { preProcessFile } from "typescript";

void test("The shared seat module imports only connector, contract, harness and Node modules", () => {
  const source = new URL("../src/review-seat-login.ts", import.meta.url);
  const imports = preProcessFile(readFileSync(source, "utf8"), true, true).importedFiles;
  assert.ok(imports.length > 0, "The parser must see the seat module's imports");
  for (const { fileName } of imports) {
    assert.ok(/^node:|^@cairn\/(?:contract|critic-harness)(?:\/|$)/u.test(fileName)
      || (fileName.startsWith("./") && new URL(fileName, source).href.startsWith(new URL("./", source).href)),
    `Disallowed seat module import: ${fileName}`);
  }
});

void test("a Gemini model on the generic gateway has neither a route nor a setup company", () => {
  const roster = resolveReviewRoster(
    [{ provider: "gateway", model: "gemini-helium", effort: "high", on: true }], defaultReviewModelSettings().conventions);
  const [row] = roster;
  assert.ok(row);
  assert.match(row.seat.unavailableReason ?? "", /No review gateway route/u);
  assert.equal(row.company, undefined);
  assert.deepEqual(reviewersSetUp([row.seat], {}, undefined, { CAIRN_REVIEW_GATEWAY_BASE_URL: "http://localhost" }),
    [{ seatId: row.seat.id, state: "not-set-up" }]);
});

void test("an unroutable reviewer stays not set up even when the config is unreadable", () => {
  const roster = resolveReviewRoster(
    [{ provider: "gateway", model: "fixture-unknown-model", effort: "high", on: true }], defaultReviewModelSettings().conventions);
  const seat = roster[0]?.seat;
  assert.ok(seat?.unavailableReason);
  assert.deepEqual(reviewersSetUp([seat], { unreadable: "Unreadable config" }), [{ seatId: seat.id, state: "not-set-up" }]);
});
