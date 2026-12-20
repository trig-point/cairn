import assert from "node:assert/strict";
import test from "node:test";

import { HARNESS_FIELD_LABELS, HARNESS_REASON_LABELS, HARNESS_STATE_LABELS } from "../src/shared/fleet/harness.ts";

void test("the field label table holds exactly the compared fields", () => {
  const expected = { cairn: "Cairn", claudeConfig: "Claude config", claudeCode: "Claude Code", codex: "Codex" };
  assert.deepEqual({ ...HARNESS_FIELD_LABELS }, expected);
});

void test("the state label table holds exactly the five states", () => {
  const expected = { current: "Current", behind: "Behind", ahead: "Ahead", differs: "Differs", unknown: "Unknown" };
  assert.deepEqual({ ...HARNESS_STATE_LABELS }, expected);
});

void test("the reason label table holds exactly the eleven reason codes", () => {
  const expected = {
    "not-installed": "Not installed",
    "not-a-checkout": "Not a checkout",
    "not-tracked": "Not tracked",
    "not-a-release": "Not a release",
    "git-missing": "Git missing",
    "command-failed": "Could not read",
    "timed-out": "Timed out",
    unparsed: "Unreadable",
    "not-reported": "Not reported",
    "reference-unknown": "Host not reported",
    "local-changes": "Local changes",
  };
  assert.deepEqual(Object.fromEntries(HARNESS_REASON_LABELS), expected);
});
