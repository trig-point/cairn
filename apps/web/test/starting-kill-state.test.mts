import assert from "node:assert/strict";
import test from "node:test";


import { KILL_REFUSAL_WORDS, startingKillState } from "../src/features/agent/surfaceState.ts";



// The defect: the page returned early when the lease was not held, so Kill stayed enabled and the
// click did nothing. The action specifies what a click will do, and "nothing" is not a value.
void test("a non-holder's Kill claims the pane first rather than dropping the click", () => {
  const state = startingKillState(undefined, "occ-1", true, false);
  assert.equal(state.canKill, true);
  assert.equal(state.action, "claim-then-kill");
});

void test("a holder's Kill goes straight to the kill", () => {
  const state = startingKillState(undefined, "occ-1", true, true);
  assert.equal(state.canKill, true);
  assert.equal(state.action, "kill");
});

void test("the refusal words table covers exactly the codes a kill can be refused with", () => {
  const expected: Readonly<Record<string, string>> = {
    "target-has-no-session": "Harborwall could not match this kill to the agent; reload and try again",
    "target-not-found": "the agent is no longer there",
    "already-owned": "the request was refused",
    "no-lease": "the request was refused",
    "stale-owner": "the request was refused",
    "machine-not-connected": "its machine is not connected",
    "feed-unavailable": "its machine is not reporting right now",
    "kill-refused-by-daemon": "the machine would not close the terminal",
    "kill-not-sent": "the kill never reached the machine",
    "validation-failed": "this machine cannot close terminals",
  };
  assert.deepEqual({ ...KILL_REFUSAL_WORDS }, expected);
});

void test("Kill reads as sending only once a kill was sent, not while a confirmation is open", () => {
  const open = startingKillState({ status: "confirming" }, "occ-1", true, true);
  assert.equal(open.busy, false);
  assert.equal(open.canKill, false);
  assert.equal(startingKillState({ status: "ending" }, "occ-1", true, true).busy, true);
});
