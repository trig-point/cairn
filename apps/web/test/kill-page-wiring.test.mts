import assert from "node:assert/strict";
import test from "node:test";

import { killTargetForAgent } from "../src/app/pages/agentSend.ts";
import {
  cancelKillConfirmation,
  confirmKill,
  openKillConfirmation,
  settleClaimedKill,
  type KillConfirmationContext,
} from "../src/app/pages/killConfirmation.ts";
import { startingKillState } from "../src/features/agent/surfaceState.ts";
import { KillStateStore, renderedKillState, type KillTarget } from "../src/features/kill/state.ts";
import {
  LeaseStateStore,
  occurrenceLeaseKey,
  type LeaseKey,
} from "../src/features/lease/state.ts";
import type { SessionAgentRow } from "../src/shared/fleet/model.ts";

const agent: SessionAgentRow = {
  id: "invoice-retry",
  name: "invoice-retry",
  machine: "orbit",
  parentId: "atlas-orch",
  sessionId: "session-invoice-retry",
  paneId: "pane-invoice-retry",
  questionId: null,
  liveness: "live",
  assignment: "waiting",
  quietSeconds: 12,
  asOf: null,
  feed: "live",
  occurrenceId: "occurrence-7",
};
const now = (): string => "2026-09-09T12:00:00.000Z";

interface StepFixture {
  readonly context: KillConfirmationContext;
  readonly kills: KillStateStore;
  readonly leases: LeaseStateStore;
  readonly sent: { readonly sessionId: string; readonly epoch: number }[];
  readonly claims: LeaseKey[];
  readonly grant: (epoch: number) => void;
  readonly reject: () => void;
}

/** Real stores, and a kill transport that sends as the live bridge does: at the held epoch, once the store accepts. */
function stepFixture(target: KillTarget, leaseKey: LeaseKey, options: { claimSends?: boolean } = {}): StepFixture {
  const kills = new KillStateStore({ now });
  const leases = new LeaseStateStore({ now });
  leases.setConnectionIdentity("operator");
  const sent: { sessionId: string; epoch: number }[] = [];
  const claims: LeaseKey[] = [];
  const occurrenceField = leaseKey.occurrenceId === undefined ? { sessionId: leaseKey.sessionId } : { occurrenceId: leaseKey.occurrenceId };
  const context: KillConfirmationContext = {
    target,
    leaseKey,
    killTransport: {
      store: kills,
      sendKill: (key, epoch, request) => {
        const lease = leases.get(key);
        if (lease.kind !== "yours" || lease.epoch !== epoch) {
          return false;
        }
        if (!kills.beginKill({ ...key, ...request, requestId: `kill-${String(sent.length + 1)}` })) {
          return false;
        }
        sent.push({ sessionId: key.sessionId, epoch });
        return true;
      },
    },
    leaseTransport: {
      store: leases,
      claimLease: (key) => {
        claims.push(key);
        return options.claimSends !== false && leases.beginClaim(key, "claim-1");
      },
    },
  };
  return {
    context,
    kills,
    leases,
    sent,
    claims,
    grant: (epoch) => {
      if (leases.get(leaseKey).kind !== "claim-pending") {
        leases.beginClaim(leaseKey, "claim-1");
      }
      leases.receive({
        type: "lease.granted",
        nodeId: leaseKey.nodeId,
        requestId: "claim-1",
        ownerId: "operator",
        epoch,
        expiresAt: "2026-09-09T12:05:00.000Z",
        ...occurrenceField,
      });
    },
    reject: () => {
      leases.receive({
        type: "lease.rejected",
        nodeId: leaseKey.nodeId,
        requestId: "claim-1",
        reason: "already-owned",
        ownerId: "another-operator",
        epoch: 3,
        ...occurrenceField,
      });
    },
  };
}

const sessionTarget = killTargetForAgent(agent) as KillTarget;
const sessionKey: LeaseKey = { nodeId: agent.machine, sessionId: agent.sessionId };
const occurrenceKey = occurrenceLeaseKey("jetliner", "occ-1", "term-1");
const occurrenceTarget: KillTarget = {
  nodeId: "jetliner",
  sessionId: occurrenceKey.sessionId,
  agentId: "term-1",
  occurrenceId: "occ-1",
  paneId: "wJ1:p2",
};

void test("asking to kill opens a confirmation and sends nothing", () => {
  const fixture = stepFixture(sessionTarget, sessionKey);
  fixture.grant(4);
  assert.notEqual(openKillConfirmation(fixture.context), null);
  assert.equal(renderedKillState(fixture.kills.get("occurrence-7"), true), "confirming");
  assert.deepEqual(fixture.sent, []);
});

void test("a non-holder's confirm claims the lease once and sends nothing yet", () => {
  const fixture = stepFixture(sessionTarget, sessionKey);
  const confirmationId = openKillConfirmation(fixture.context) ?? "";
  assert.equal(confirmKill(fixture.context, confirmationId), "claiming");
  assert.deepEqual(fixture.claims, [sessionKey]);
  assert.deepEqual(fixture.sent, []);
});

void test("an occurrence kill claims and kills under the occurrence lease key", () => {
  const fixture = stepFixture(occurrenceTarget, occurrenceKey);
  const confirmationId = openKillConfirmation(fixture.context) ?? "";
  confirmKill(fixture.context, confirmationId);
  fixture.grant(6);
  assert.equal(settleClaimedKill(fixture.context, confirmationId), "sent");
  assert.deepEqual(fixture.claims, [{ nodeId: "jetliner", sessionId: "occurrence/occ-1", occurrenceId: "occ-1", agentId: "term-1" }]);
  assert.deepEqual(fixture.sent, [{ sessionId: "occurrence/occ-1", epoch: 6 }]);
});

void test("the kill after a claim waits while it is pending and carries the granted epoch", () => {
  const fixture = stepFixture(sessionTarget, sessionKey);
  const confirmationId = openKillConfirmation(fixture.context) ?? "";
  confirmKill(fixture.context, confirmationId);
  assert.equal(settleClaimedKill(fixture.context, confirmationId), "claiming");
  assert.deepEqual(fixture.sent, []);
  fixture.grant(5);
  assert.equal(settleClaimedKill(fixture.context, confirmationId), "sent");
  assert.deepEqual(fixture.sent, [{ sessionId: agent.sessionId, epoch: 5 }]);
});

void test("a claim rejected as already owned ends the confirmation with plain words and Kill enabled", () => {
  const fixture = stepFixture(occurrenceTarget, occurrenceKey);
  const confirmationId = openKillConfirmation(fixture.context) ?? "";
  confirmKill(fixture.context, confirmationId);
  fixture.reject();
  assert.equal(settleClaimedKill(fixture.context, confirmationId), "failed");
  const reading = startingKillState(fixture.kills.get("occ-1"), "occ-1", true, false);
  assert.equal(reading.canKill, true);
  assert.equal(reading.notice, "kill did not go through: the request was refused");
  assert.deepEqual(fixture.sent, []);
});

void test("an open confirmation nobody confirmed is never sent, whatever the lease says", () => {
  const fixture = stepFixture(sessionTarget, sessionKey);
  const confirmationId = openKillConfirmation(fixture.context) ?? "";
  fixture.grant(5);
  assert.equal(settleClaimedKill(fixture.context, confirmationId), "claiming");
  assert.deepEqual(fixture.sent, []);
});

void test("a confirmation cancelled while its claim was in flight is not sent on the grant", () => {
  const fixture = stepFixture(sessionTarget, sessionKey);
  const confirmationId = openKillConfirmation(fixture.context) ?? "";
  confirmKill(fixture.context, confirmationId);
  cancelKillConfirmation(fixture.context, confirmationId);
  assert.equal(fixture.kills.get("occurrence-7"), undefined);
  fixture.grant(5);
  assert.equal(settleClaimedKill(fixture.context, confirmationId), "not-ours");
  assert.deepEqual(fixture.sent, []);
});

void test("the holder can retry a kill that did not take, and the retry is sent", () => {
  const fixture = stepFixture(occurrenceTarget, occurrenceKey);
  fixture.grant(6);
  confirmKill(fixture.context, openKillConfirmation(fixture.context) ?? "");
  fixture.kills.receive({
    type: "agent.kill.stalled",
    requestId: "kill-1",
    nodeId: "jetliner",
    agentId: "term-1",
    occurrenceId: "occ-1",
    sessionId: "occurrence/occ-1",
    paneId: "wJ1:p2",
    waitedMs: 10_000,
    evidence: "departure-timeout",
  });
  assert.equal(startingKillState(fixture.kills.get("occ-1"), "occ-1", true, true).canKill, true);

  const retryId = openKillConfirmation(fixture.context) ?? "";
  assert.equal(confirmKill(fixture.context, retryId), "sent");
  assert.equal(fixture.sent.length, 2);
  assert.equal(startingKillState(fixture.kills.get("occ-1"), "occ-1", true, true).notice, "kill sent; waiting for the pane to close");
});
