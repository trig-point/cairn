import assert from "node:assert/strict";
import test from "node:test";
import { CODEX_APP_SERVER_FLOOR, CODEX_PROFILE_VERSION, MANAGED_CODEX_VERSION, REVIEW_CODEX_FLOOR, codexVersionRefusalLine } from "../src/fleet.ts";
import { cliVersionAtLeast } from "../src/managed-cli.ts";

void test("every Codex floor and the profile pin sit at or below the lane pin, compared as numbers", () => {
  for (const floor of [CODEX_PROFILE_VERSION, REVIEW_CODEX_FLOOR, CODEX_APP_SERVER_FLOOR]) {
    assert.ok(cliVersionAtLeast(MANAGED_CODEX_VERSION, floor), `${floor} is above ${MANAGED_CODEX_VERSION}`);
  }
  assert.deepEqual([["0.10.0", "0.9.9"], ["0.9.9", "0.10.0"], ["1.0.0-beta", "1.0.0"], ["0.175.0", "0.175.0"]]
    .map(([version, floor]) => cliVersionAtLeast(version!, floor!)), [true, false, true, true]);
});

void test("the Codex refusal line names the required version and one found state", () => {
  assert.deepEqual(["0.174.0", "none", "unreadable"].map(found => codexVersionRefusalLine("0.175.0", found)), [
    "Codex 0.175.0 or newer required, found 0.174.0.",
    "Codex 0.175.0 or newer required, found none.",
    "Codex 0.175.0 or newer required, found an unreadable version.",
  ]);
});
