import assert from "node:assert/strict";
import test from "node:test";

import {
  composerRequestsSubmit,
  composerRequestsStop,
  keyboardOutcomeNotice,
} from "../src/features/agent/stopControl.ts";

void test("only Ctrl+C on a literally empty composer requests Stop", () => {
  const ctrlC = { altKey: false, ctrlKey: true, key: "c", metaKey: false } as const;
  assert.equal(composerRequestsStop("", ctrlC), true);
  assert.equal(composerRequestsStop("copy this", ctrlC), false);
  assert.equal(composerRequestsStop(" ", ctrlC), false);
  assert.equal(composerRequestsStop("", { ...ctrlC, key: "Escape" }), false);
  assert.equal(composerRequestsStop("", { ...ctrlC, metaKey: true }), false);
});

void test("Stop shows the machine's short dialog and uncertainty messages", () => {
  const at = "2026-12-25T00:00:00.000Z";
  for (const reason of ["A question is open", "An approval is open", "A menu is open", "Not sent", "Stop unconfirmed"]) {
    assert.equal(keyboardOutcomeNotice({ kind: "refused", at, reason: `validation-failed: ${reason}` }), reason);
  }
  assert.equal(keyboardOutcomeNotice({ kind: "accepted", at, notice: "A question is open" }), "A question is open");
});

void test("only a plain Enter requests prompt submission", () => {
  const enter = {
    altKey: false,
    ctrlKey: false,
    isComposing: false,
    key: "Enter",
    metaKey: false,
    shiftKey: false,
  } as const;

  assert.equal(composerRequestsSubmit(enter), true);
  assert.equal(composerRequestsSubmit({ ...enter, shiftKey: true }), false);
  assert.equal(composerRequestsSubmit({ ...enter, ctrlKey: true }), false);
  assert.equal(composerRequestsSubmit({ ...enter, altKey: true }), false);
  assert.equal(composerRequestsSubmit({ ...enter, metaKey: true }), false);
  assert.equal(composerRequestsSubmit({ ...enter, isComposing: true }), false);
  assert.equal(composerRequestsSubmit({ ...enter, key: "a" }), false);
});
