import assert from "node:assert/strict";
import test from "node:test";

import {
  decidePushGate,
} from "./push-ref-updates.mts";

const ABSENT_SHA = "0000000000000000000000000000000000000000";
const PRESENT_SHA = "3143cd7addc3961e629c3c8df7bf613969eb3603";
const REMOTE_SHA = "f694588400000000000000000000000000000000";

function contentPush(branch = "topic"): string {
  return `refs/heads/${branch} ${PRESENT_SHA} refs/heads/${branch} ${REMOTE_SHA}\n`;
}

function deletionPush(branch = "topic"): string {
  return `(delete) ${ABSENT_SHA} refs/heads/${branch} ${REMOTE_SHA}\n`;
}







void test("a push that only deletes refs skips the gate", () => {
  const decision = decidePushGate(deletionPush("cai-1853"));
  assert.equal(decision.runGate, false);
  assert.match(decision.reason, /refs\/heads\/cai-1853/);
});


void test("a push carrying commits runs the gate", () => {
  assert.equal(decidePushGate(contentPush()).runGate, true);
});


// The three not-knowing branches. Each has to run the gate, because a hook that cannot tell what is
// being pushed reporting "nothing to check" is the failure this whole change exists to remove.




// A gate run triggered by unreadable refs looked identical to an ordinary one,
// the silent degradation this module exists to prevent.
