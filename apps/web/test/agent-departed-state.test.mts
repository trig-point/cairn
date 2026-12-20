import assert from "node:assert/strict";
import test from "node:test";

import {
  resolveKillState,
  sendDisabledReason,
} from "../src/features/agent/surfaceState.ts";
import type { DepartedAgent } from "../src/shared/fleet/model.ts";

const departure: DepartedAgent = {
  machine: "orbit",
  sessionId: "session-docs-gardener",
  agentId: "docs-gardener",
  occurrenceId: "occurrence-docs-gardener",
  name: "docs-gardener",
  reason: "pane-closed",
};

void test("send is disabled by the departure ahead of every lease and feed reason", () => {
  assert.equal(
    sendDisabledReason({
      feed: "live",
      leaseOwner: "operator",
      currentUser: "operator",
      departed: "pane-closed",
    }),
    "pane closed",
  );
  assert.equal(
    sendDisabledReason({
      feed: "unreachable",
      leaseOwner: null,
      currentUser: "operator",
      departed: "snapshot-absent",
    }),
    "gone from the machine's snapshot",
  );
});

void test("a kill in flight resolves to departed when the feed confirms the death", () => {
  assert.equal(resolveKillState("ending", departure), "departed");
  assert.equal(resolveKillState("confirming", departure), "departed");
  assert.equal(resolveKillState("idle", departure), "departed");
});
