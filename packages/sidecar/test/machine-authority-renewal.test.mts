/**
 * CAI-2205: the browser keeps its hold alive by re-claiming it, which the lease store answers with
 * `granted` at the unchanged epoch. A clean release and the next fresh grant reuse the same fence.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { Deadline } from "@cairn/herdr-client";
import { UplinkActionDispatcher } from "../src/connector-uplink/action-dispatcher.ts";
import { MachineAuthorityRegistry } from "../src/connector-uplink/machine-authority.ts";
import { LeaseRegistry, type LeaseKey } from "../src/lease/index.ts";

const NODE_ID = "node-renewal";
const SESSION: LeaseKey = { nodeId: NODE_ID, sessionId: "session-renewal" };

type RenewalWorld = Readonly<{
  authority: MachineAuthorityRegistry;
  leases: LeaseRegistry;
  leg: { nodeId: string; credentialGeneration: number };
  sentFences: number[];
}>;

function renewalWorld(): RenewalWorld {
  const sentFences: number[] = [];
  const authority = new MachineAuthorityRegistry({
    sendOnControlLeg: (_nodeId, frame) => {
      sentFences.push(frame.fence);
      return true;
    },
  });
  const leases = new LeaseRegistry({
    ttlMs: 60_000,
    schedule: () => () => undefined,
    onListenerError: () => undefined,
  });
  const leg = { nodeId: NODE_ID, credentialGeneration: 1 };
  authority.observeLeases(leases);
  authority.controlAdmitted(NODE_ID, leg);
  const acknowledgeCurrentFence = (): void => {
    const verdict = authority.fenceAcknowledged(NODE_ID, leg, {
      type: "connector.fence.ack",
      fence: authority.inspect(NODE_ID).fence,
      legId: "renewal-leg",
      daemonGeneration: 1,
    });
    assert.equal(verdict.accepted, true);
  };
  acknowledgeCurrentFence();
  sentFences.length = 0;
  return { authority, leases, leg, sentFences };
}

function grantedEpoch(leases: LeaseRegistry, ownerId: string, requestId: string): number {
  const reply = leases.claim(SESSION, ownerId, requestId);
  assert.equal(reply.type, "lease.granted", `${requestId} was granted`);
  return reply.type === "lease.granted" ? reply.epoch : Number.NaN;
}

void test("fresh grants and clean releases keep the acknowledged fence", () => {
  const world = renewalWorld();
  const fenceBefore = world.authority.inspect(NODE_ID).fence;

  const epochA = grantedEpoch(world.leases, "owner-a", "claim-a");
  assert.equal(world.leases.release(SESSION, "owner-a", epochA, "release-a").type, "lease.released");
  const epochB = grantedEpoch(world.leases, "owner-b", "claim-b");
  assert.equal(world.leases.release(SESSION, "owner-b", epochB, "release-b").type, "lease.released");
  const reclaimedEpoch = grantedEpoch(world.leases, "owner-b", "reclaim-b");

  assert.equal(reclaimedEpoch > epochB, true, "the holder's own claim after a release is a new epoch");
  assert.deepEqual(world.sentFences, []);
  assert.equal(world.authority.inspect(NODE_ID).fence, fenceBefore);
});

void test("a holderless unknown write raises on an unrelated grant and survives release and renewal", async () => {
  const { authority, leases, leg, sentFences } = renewalWorld();
  const dispatcher = new UplinkActionDispatcher({
    resolveControlLeg: () => leg,
    trySend: (_leg, _frame, beforeSend) => {
      const reason = beforeSend?.();
      return reason === undefined ? { sent: true } : { sent: false, reason };
    },
    initialTransitAllowanceMs: 0,
    maxPendingActions: 4,
    now: () => 0,
    schedule: () => ({ cancel: () => undefined }),
  });
  authority.bindDispatcher(dispatcher);
  dispatcher.controlAdmitted(leg, ["pane.resize"]);
  const epoch = grantedEpoch(leases, "owner-a", "claim-a");
  const fence = authority.announcedFence(NODE_ID);
  const unheldSession = { nodeId: NODE_ID, sessionId: "unheld-session" };
  const resize = authority.dispatch(
    NODE_ID,
    { sessionKey: unheldSession, ownerId: "owner-resize", epoch: 0 },
    "pane.resize",
    { paneId: "pane-resize", rows: 24, columns: 80 },
    { deadline: Deadline.after(1_000, () => 0), mutation: true, holderKeys: [unheldSession.sessionId] },
  );
  assert.equal(resize.kind, "dispatched");
  const [write] = dispatcher.unresolvedMutations(NODE_ID);
  assert.ok(write?.leaseAuthority?.holderless);
  dispatcher.replyReceived(leg, {
    type: "connector.action.reply", requestId: write.requestId, action: "pane.resize", outcome: "unknown",
  });
  assert.equal((await resize.settled).settlement.outcome, "unknown");
  assert.equal(grantedEpoch(leases, "owner-a", "renew-a"), epoch);
  assert.deepEqual(sentFences, []);

  assert.equal(leases.release(SESSION, "owner-a", epoch, "release-a").type, "lease.released");
  assert.deepEqual(sentFences, []);
  assert.deepEqual(dispatcher.unresolvedMutations(NODE_ID), [write]);

  grantedEpoch(leases, "owner-b", "claim-b");
  assert.deepEqual(sentFences, [fence + 1]);
});
