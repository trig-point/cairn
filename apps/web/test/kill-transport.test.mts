import assert from "node:assert/strict";
import test from "node:test";
import { PROTOCOL_VERSION_MIN } from "@cairn/contract";

import { confirmKill } from "../src/app/pages/killConfirmation.ts";

import { KillStateStore, renderedKillState } from "../src/features/kill/state.ts";
import { LeaseStateStore } from "../src/features/lease/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const leaseKey = {
  nodeId: "machine-a",
  sessionId: "session-invoice-retry",
} as const;
const killTarget = {
  agentId: "invoice-retry",
  occurrenceId: "occurrence-7",
  paneId: "pane-invoice-retry",
} as const;

interface BridgeFixture {
  readonly bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  readonly sentPayloads: string[];
  readonly killStore: KillStateStore;
  readonly leaseStore: LeaseStateStore;
  readonly source: LiveFleetSource;
  /** The kill the operator confirmed; the bridge sends only under a confirmed confirmation. */
  readonly killRequest: typeof killTarget & { readonly confirmationId: string };
}

function createBridgeFixture(socketAccepts = true): BridgeFixture {
  const sentPayloads: string[] = [];
  const source = new LiveFleetSource();
  const leaseStore = new LeaseStateStore();
  leaseStore.setConnectionIdentity("operator");
  leaseStore.beginClaim(leaseKey, "claim-request");
  leaseStore.receive({
    type: "lease.granted",
    nodeId: leaseKey.nodeId,
    requestId: "claim-request",
    sessionId: leaseKey.sessionId,
    ownerId: "operator",
    epoch: 4,
    expiresAt: "2026-09-09T12:05:00.000Z",
  });
  const killStore = new KillStateStore({ now: () => "2026-09-09T12:00:00.000Z" });
  // Test contract corrected because: a kill now starts only from a confirmed confirmation (CAI-1948).
  const confirmationId = killStore.beginConfirm({ ...leaseKey, ...killTarget }) ?? "";
  killStore.confirm(killTarget.occurrenceId, confirmationId);
  const bridge = createLiveFleetSocketBridge(
    source,
    {
      sendRef: {
        current: (payload: string): boolean => {
          sentPayloads.push(payload);
          return socketAccepts;
        },
      },
      closeForReconnectRef: { current: (): void => undefined },
    },
    leaseStore,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    killStore,
  );
  return { bridge, sentPayloads, killStore, leaseStore, source, killRequest: { ...killTarget, confirmationId } };
}

function deliverMessage(fixture: BridgeFixture, message: Record<string, unknown>): void {
  fixture.bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
}

function sentKillPayload(fixture: BridgeFixture, index = 0): Record<string, unknown> {
  return JSON.parse(fixture.sentPayloads[index] ?? "null") as Record<string, unknown>;
}

void test("a kill against a stale epoch is refused before it reaches the socket", () => {
  const fixture = createBridgeFixture();

  assert.equal(fixture.bridge.sendKill(leaseKey, 3, fixture.killRequest), false);
  assert.equal(fixture.sentPayloads.length, 0);
  // Test contract corrected because: the fixture opens a confirmation first, which a refused send leaves standing.
  assert.equal(renderedKillState(fixture.killStore.get(killTarget.occurrenceId), true), "confirming");
});

void test("a socket that refuses the frame reports the kill rather than leaving it ending", () => {
  const fixture = createBridgeFixture(false);

  assert.equal(fixture.bridge.sendKill(leaseKey, 4, fixture.killRequest), false);
  const record = fixture.killStore.get(killTarget.occurrenceId);
  assert.equal(renderedKillState(record, true), "idle");
  assert.equal(record?.errorMessage, "socket was not ready");
});

void test("the dispatch correlates the acknowledgement and the stalled report to the kill", () => {
  const fixture = createBridgeFixture();
  fixture.bridge.sendKill(leaseKey, 4, fixture.killRequest);
  const requestId = sentKillPayload(fixture).requestId;

  deliverMessage(fixture, {
    type: "agent.kill.ack",
    requestId,
    nodeId: leaseKey.nodeId,
    agentId: killTarget.agentId,
    occurrenceId: killTarget.occurrenceId,
    sessionId: leaseKey.sessionId,
    paneId: killTarget.paneId,
    daemonResult: "accepted",
  });
  assert.equal(renderedKillState(fixture.killStore.get(killTarget.occurrenceId), true), "ending");

  deliverMessage(fixture, {
    type: "agent.kill.stalled",
    requestId,
    nodeId: leaseKey.nodeId,
    agentId: killTarget.agentId,
    occurrenceId: killTarget.occurrenceId,
    sessionId: leaseKey.sessionId,
    paneId: killTarget.paneId,
    waitedMs: 30_000,
    evidence: "departure-timeout",
  });
  assert.equal(
    renderedKillState(fixture.killStore.get(killTarget.occurrenceId), true),
    "did-not-take",
  );
});

void test("a departure reaches both the kill store and the board", () => {
  const fixture = createBridgeFixture();
  fixture.bridge.sendKill(leaseKey, 4, fixture.killRequest);

  deliverMessage(fixture, {
    type: "agent.gone",
    nodeId: leaseKey.nodeId,
    agentId: killTarget.agentId,
    sessionId: leaseKey.sessionId,
    paneId: killTarget.paneId,
    occurrenceId: killTarget.occurrenceId,
    reason: "pane-closed",
  });

  assert.equal(renderedKillState(fixture.killStore.get(killTarget.occurrenceId), true), "departed");
  const snapshot = fixture.source.snapshot();
  assert.equal(
    snapshot.departures.some((departure) => departure.occurrenceId === killTarget.occurrenceId),
    true,
  );
});

void test("a refusal carrying the kill request settles that kill with its typed code", () => {
  const fixture = createBridgeFixture();
  fixture.bridge.sendKill(leaseKey, 4, fixture.killRequest);
  const requestId = sentKillPayload(fixture).requestId;

  deliverMessage(fixture, {
    type: "error",
    requestId,
    code: "no-lease",
    message: "the session lease is held elsewhere",
  });

  const record = fixture.killStore.get(killTarget.occurrenceId);
  assert.equal(renderedKillState(record, true), "idle");
  assert.equal(record?.errorCode, "no-lease");
});

void test("a lost connection reports a kill that was still in flight", () => {
  const fixture = createBridgeFixture();
  fixture.bridge.sendKill(leaseKey, 4, fixture.killRequest);

  fixture.bridge.callbacks.onClose({} as CloseEvent);

  const record = fixture.killStore.get(killTarget.occurrenceId);
  assert.equal(renderedKillState(record, true), "idle");
  assert.equal(record?.errorMessage, "connection lost while the kill was in flight");
});

void test("confirmed Kill takes over a held session when this tab has no grant", () => {
  const fixture = createBridgeFixture();
  const { bridge, leaseStore, killStore, sentPayloads } = fixture;
  bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  const hello = JSON.parse(sentPayloads[0] ?? "null") as { requestId: string };
  deliverMessage(fixture, {
    type: "hello.ack",
    requestId: hello.requestId,
    protocolVersion: PROTOCOL_VERSION_MIN,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN },
    capabilities: [],
    ownerId: "another-tab",
    nodeId: leaseKey.nodeId,
  });
  deliverMessage(fixture, {
    type: "lease.granted",
    ...leaseKey,
    requestId: "other-tab-grant",
    ownerId: "operator",
    epoch: 5,
    expiresAt: "2026-09-09T12:05:00.000Z",
  });
  assert.equal(leaseStore.get(leaseKey).kind, "held-by-someone-else");
  killStore.cancel(killTarget.occurrenceId, fixture.killRequest.confirmationId);
  const confirmationId = killStore.beginConfirm({ ...leaseKey, ...killTarget });
  assert.ok(confirmationId);
  const sentBeforeConfirm = sentPayloads.length;

  assert.equal(confirmKill({
    target: { ...leaseKey, ...killTarget },
    leaseKey,
    killTransport: {
      store: killStore,
      sendKill: bridge.sendKill,
      takeoverAvailable: bridge.killTakeoverAvailable,
    },
    leaseTransport: { claimLease: bridge.claimLease, store: leaseStore },
  }, confirmationId), "sent");
  const request = sentKillPayload(fixture, sentBeforeConfirm);
  assert.deepEqual(request, {
    ...leaseKey, ...killTarget, requestId: request.requestId,
    type: "agent.kill", takeover: true, epoch: 5,
  });
  assert.equal(sentPayloads.length, sentBeforeConfirm + 1);
});
