import assert from "node:assert/strict";
import test from "node:test";

import { LEASE_RENEW_CAPABILITY, PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN } from "@cairn/contract";
import type {
  LeaseGrantedMessage,
  LeaseRejectedMessage,
  LeaseReleasedMessage,
  ServerMessage,
} from "@cairn/contract";

import {
  createUnclaimedLeaseState,
  LeaseStateStore,
  leaseStateKey,
  occurrenceLeaseKey,
  type LeaseKey,
  type LeaseState,
  type LeaseWireMessage,
} from "../src/features/lease/state.ts";
import { sendDisabledReason } from "../src/features/agent/surfaceState.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const leaseKey: LeaseKey = {
  nodeId: "node-a",
  sessionId: "session-a",
};
const firstObservedAt = "2026-09-05T12:00:00.000Z";
const secondObservedAt = "2026-09-05T12:01:00.000Z";

function grantedMessage(overrides: Partial<LeaseGrantedMessage> = {}): LeaseGrantedMessage {
  return {
    type: "lease.granted",
    nodeId: leaseKey.nodeId,
    requestId: "claim-a",
    sessionId: leaseKey.sessionId,
    ownerId: "owner-a",
    epoch: 1,
    expiresAt: "2026-09-05T12:05:00.000Z",
    ...overrides,
  };
}

function rejectedMessage(overrides: Partial<LeaseRejectedMessage> = {}): LeaseRejectedMessage {
  return {
    type: "lease.rejected",
    nodeId: leaseKey.nodeId,
    requestId: "claim-a",
    sessionId: leaseKey.sessionId,
    reason: "already-owned",
    ownerId: "owner-b",
    epoch: 1,
    ...overrides,
  };
}

function releasedMessage(overrides: Partial<LeaseReleasedMessage> = {}): LeaseReleasedMessage {
  return {
    type: "lease.released",
    nodeId: leaseKey.nodeId,
    requestId: "release-a",
    sessionId: leaseKey.sessionId,
    epoch: 1,
    reason: "released",
    ...overrides,
  };
}

const connectionOwnerId = "owner-a";

// Every live store is told its owner id by the handshake before any lease frame arrives, so the
// tests start from that same state.
function createStore(): LeaseStateStore {
  const store = new LeaseStateStore({ now: () => firstObservedAt });
  store.setConnectionIdentity(connectionOwnerId);
  return store;
}

interface LeaseStateStoreInternals {
  readonly states: Map<string, LeaseState>;
  readonly pendingStates: Map<string, LeaseState>;
}

function storeInternals(store: LeaseStateStore): LeaseStateStoreInternals {
  return store as unknown as LeaseStateStoreInternals;
}

function assertStateKind(state: LeaseState, expectedKind: LeaseState["kind"]): void {
  assert.equal(state.kind, expectedKind);
}

function createBridgeForLeaseTests(sentPayloads: string[], capabilities = [LEASE_RENEW_CAPABILITY]): {
  bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  leaseStore: LeaseStateStore;
} {
  const leaseStore = createStore();
  const source = new LiveFleetSource();
  const refs = {
    sendRef: {
      current: (payload: string): boolean => {
        sentPayloads.push(payload);
        return true;
      },
    },
    closeForReconnectRef: { current: (): void => undefined },
  };
  const bridge = createLiveFleetSocketBridge(source, refs, leaseStore);
  bridge.callbacks.onOpen(new Event("open"), () => true, () => undefined);
  const hello = JSON.parse(sentPayloads[0]!) as { requestId: string };
  receiveBridgeMessage(bridge, {
    type: "hello.ack", requestId: hello.requestId, nodeId: leaseKey.nodeId, ownerId: connectionOwnerId,
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities,
  });
  sentPayloads.length = 0;
  return { bridge, leaseStore };
}

function receiveBridgeMessage(
  bridge: ReturnType<typeof createLiveFleetSocketBridge>,
  message: ServerMessage,
): void {
  bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
}

interface TransferOverrides {
  readonly sessionId?: string;
  readonly replacedOccurrenceId?: string;
  readonly replacedSessionId?: string;
  readonly ownerId?: string;
  readonly epoch?: number;
}

function transferredMessage(overrides: TransferOverrides = {}): LeaseWireMessage {
  const replacedKey = overrides.replacedSessionId === undefined
    ? { replacedOccurrenceId: overrides.replacedOccurrenceId ?? "occurrence-a" }
    : { replacedSessionId: overrides.replacedSessionId };
  return {
    type: "lease.transferred",
    nodeId: "node-a",
    sessionId: overrides.sessionId ?? "session-a",
    ...replacedKey,
    ownerId: overrides.ownerId ?? connectionOwnerId,
    epoch: overrides.epoch ?? 1,
    expiresAt: "2026-09-05T12:05:00.000Z",
    expiresInMilliseconds: 300_000,
  };
}

function grantOccurrenceLease(store: LeaseStateStore, occurrenceId: string, ownerId: string): void {
  const occurrenceKey = occurrenceLeaseKey("node-a", occurrenceId);
  assert.equal(store.beginClaim(occurrenceKey, `claim-${occurrenceId}`), true);
  store.receive({
    type: "lease.granted",
    nodeId: "node-a",
    occurrenceId,
    requestId: `claim-${occurrenceId}`,
    ownerId,
    epoch: 1,
    expiresAt: "2026-09-05T12:05:00.000Z",
  }, firstObservedAt);
}

void test("a broadcast grant sharing this tab's request id stays another owner's lease", () => {
  const observer = new LeaseStateStore({ now: () => firstObservedAt });
  observer.setConnectionIdentity("owner-observer");
  assert.equal(observer.beginClaim(leaseKey, "web-lease-claim-3"), true);

  assert.equal(observer.receive(grantedMessage({
    requestId: "web-lease-claim-3",
    ownerId: "owner-winner",
  }), firstObservedAt), true);

  assert.equal(observer.get(leaseKey).kind, "held-by-someone-else");
  assert.equal(observer.get(leaseKey).ownerId, "owner-winner");
  assert.equal(observer.ownerId, "owner-observer");
});

void test("a transfer moves the lease onto the session key and vacates the occurrence key", () => {
  const store = createStore();
  const occurrenceKey = occurrenceLeaseKey("node-a", "occurrence-a");
  const publishedKeys: string[] = [];
  grantOccurrenceLease(store, "occurrence-a", connectionOwnerId);
  store.subscribe((key) => publishedKeys.push(leaseStateKey(key)));

  assert.equal(store.receive(transferredMessage(), secondObservedAt), true);

  const sessionState = store.get(leaseKey);
  assert.equal(sessionState.kind, "yours");
  assert.equal(sessionState.epoch, 1);
  assert.equal(sessionState.expiresInMilliseconds, 300_000);
  const vacatedState = store.get(occurrenceKey);
  assert.equal(vacatedState.kind, "unclaimed");
  assert.equal(vacatedState.supersededBySessionId, "session-a");
  assert.deepEqual(publishedKeys, [leaseStateKey(occurrenceKey), leaseStateKey(leaseKey)]);
  assert.equal(
    sendDisabledReason({
      feed: "live",
      leaseOwner: sessionState.ownerId,
      currentUser: connectionOwnerId,
      leaseState: sessionState,
    }),
    null,
  );
});

void test("the transfer decides ownership whether it arrives before or after agent.state", () => {
  const agentState: ServerMessage = {
    type: "agent.state",
    nodeId: "node-a",
    agentId: "agent-a",
    name: "agent-a",
    sessionId: "session-a",
    paneId: "pane-a",
    parentAgentId: null,
    questionId: null,
    occurrenceId: "occurrence-a",
    state: "running",
  };
  for (const stateFrameComesFirst of [false, true]) {
    const leaseHarness = createBridgeForLeaseTests([]);
    const store = leaseHarness.leaseStore;
    grantOccurrenceLease(store, "occurrence-a", connectionOwnerId);
    const frames: ServerMessage[] = stateFrameComesFirst
      ? [agentState, transferredMessage()]
      : [transferredMessage(), agentState];
    for (const frame of frames) {
      receiveBridgeMessage(leaseHarness.bridge, frame);
    }

    assert.equal(store.get(leaseKey).kind, "yours", `state frame first: ${String(stateFrameComesFirst)}`);
    assert.equal(store.get(occurrenceLeaseKey("node-a", "occurrence-a")).kind, "unclaimed");
  }
});

void test("a contested session start leaves the spawner watching, never claiming", () => {
  const store = createStore();
  const occurrenceKey = occurrenceLeaseKey("node-a", "occurrence-contested");
  const sessionKey: LeaseKey = { nodeId: "node-a", sessionId: "session-contested" };
  grantOccurrenceLease(store, "occurrence-contested", connectionOwnerId);

  // The sidecar sends the loser the same frame, naming the owner that kept the session.
  assert.equal(store.receive(transferredMessage({
    sessionId: sessionKey.sessionId,
    replacedOccurrenceId: "occurrence-contested",
    ownerId: "owner-b",
  }), secondObservedAt), true);

  const sessionState = store.get(sessionKey);
  assert.equal(sessionState.kind, "held-by-someone-else");
  assert.equal(sessionState.ownerId, "owner-b");
  const vacatedState = store.get(occurrenceKey);
  assert.equal(vacatedState.kind, "unclaimed");
  assert.equal(vacatedState.supersededBySessionId, sessionKey.sessionId);
  assert.equal(
    sendDisabledReason({
      feed: "live",
      leaseOwner: sessionState.ownerId,
      currentUser: connectionOwnerId,
      leaseState: sessionState,
    }),
    "input unavailable",
  );
});

void test("a changed session id carries the lease onto the new session key", () => {
  const store = createStore();
  const firstSessionKey: LeaseKey = { nodeId: "node-a", sessionId: "session-first" };
  const secondSessionKey: LeaseKey = { nodeId: "node-a", sessionId: "session-second" };
  grantOccurrenceLease(store, "occurrence-changed", connectionOwnerId);
  assert.equal(store.receive(transferredMessage({
    sessionId: "session-first",
    replacedOccurrenceId: "occurrence-changed",
  }), firstObservedAt), true);

  assert.equal(store.receive(transferredMessage({
    sessionId: "session-second",
    replacedSessionId: "session-first",
    epoch: 1,
  }), secondObservedAt), true);

  assert.equal(store.get(firstSessionKey).kind, "unclaimed");
  assert.equal(store.get(firstSessionKey).supersededBySessionId, "session-second");
  assert.equal(store.get(secondSessionKey).kind, "yours");
  // A viewer still on the occurrence route follows one pointer, so it must lead to the key that
  // currently holds the lease rather than the session it passed through.
  assert.equal(
    store.get(occurrenceLeaseKey("node-a", "occurrence-changed")).supersededBySessionId,
    "session-second",
  );
  assert.equal(store.receive({
    type: "lease.released",
    nodeId: "node-a",
    requestId: "second-session-ended",
    sessionId: "session-second",
    epoch: 1,
    reason: "released",
  }, secondObservedAt), true);
  assert.equal(store.get(secondSessionKey).kind, "unclaimed");
});

void test("correlates a claim grant with the request that asked for it", () => {
  const store = createStore();
  assert.equal(store.beginClaim(leaseKey, "claim-a"), true);
  assertStateKind(store.get(leaseKey), "claim-pending");

  assert.equal(store.receive(grantedMessage(), firstObservedAt), true);

  assert.deepEqual(store.get(leaseKey), {
    kind: "yours",
    ownerId: "owner-a",
    epoch: 1,
    expiresAt: "2026-09-05T12:05:00.000Z",
    reason: null,
    requestId: null,
    asOf: firstObservedAt,
  });
  assert.equal(store.ownerId, "owner-a");
  assert.equal(storeInternals(store).pendingStates.size, 0);
});

void test("turns an already-owned claim rejection into a named held state", () => {
  const store = createStore();
  assert.equal(store.beginClaim(leaseKey, "claim-a"), true);

  assert.equal(store.receive(rejectedMessage(), firstObservedAt), true);
  assert.deepEqual(store.get(leaseKey), {
    kind: "held-by-someone-else",
    ownerId: "owner-b",
    epoch: 1,
    expiresAt: null,
    reason: null,
    requestId: null,
    asOf: firstObservedAt,
  });
});

void test("renders an expired or disconnected owner as stale as of the release event", () => {
  for (const releaseReason of ["expired", "disconnected"] as const) {
    const store = createStore();
    store.receive(grantedMessage(), firstObservedAt);

    assert.equal(store.receive(releasedMessage({
      reason: releaseReason,
      epoch: 2,
    }), secondObservedAt), true);
    assert.deepEqual(store.get(leaseKey), {
      kind: "stale-owner",
      ownerId: "owner-a",
      epoch: 2,
      expiresAt: null,
      reason: releaseReason,
      requestId: null,
      asOf: secondObservedAt,
    });
  }
});

void test("clears a normally released lease while preserving its epoch", () => {
  const store = createStore();
  store.receive(grantedMessage(), firstObservedAt);

  assert.equal(store.receive(releasedMessage({ epoch: 3 }), secondObservedAt), true);
  assert.deepEqual(store.get(leaseKey), createUnclaimedLeaseState(secondObservedAt, 3));
});

void test("ignores older grants and releases without decreasing the epoch", () => {
  const store = createStore();
  store.beginClaim(leaseKey, "claim-a");
  store.receive(grantedMessage({ epoch: 4 }), firstObservedAt);

  assert.equal(store.receive(grantedMessage({
    requestId: "old-claim",
    ownerId: "owner-b",
    epoch: 3,
  }), secondObservedAt), false);
  assert.equal(store.receive(releasedMessage({ epoch: 2 }), secondObservedAt), false);
  assert.equal(store.get(leaseKey).epoch, 4);
  assert.equal(store.get(leaseKey).kind, "yours");
});

void test("restores the prior state when a claim or release cannot be sent", () => {
  const store = createStore();
  store.beginClaim(leaseKey, "claim-a");
  store.receive(grantedMessage(), firstObservedAt);
  assert.equal(store.beginClaim(leaseKey, "claim-b"), true);
  assert.equal(store.cancelRequest(leaseKey, "claim-b"), true);
  assert.equal(store.get(leaseKey).kind, "yours");

  assert.equal(store.beginRelease(leaseKey, "release-a", 1), true);
  assert.equal(store.cancelRequest(leaseKey, "release-a"), true);
  assert.equal(store.get(leaseKey).kind, "yours");
});

void test("does not send a re-entrant claim while a claim or release is pending", () => {
  const sentPayloads: string[] = [];
  const leaseHarness = createBridgeForLeaseTests(sentPayloads);

  assert.equal(leaseHarness.bridge.claimLease(leaseKey), true);
  const sentAfterClaim = sentPayloads.length;
  assert.equal(leaseHarness.bridge.claimLease(leaseKey), false);
  assert.equal(sentPayloads.length, sentAfterClaim);

  const claimPayload = JSON.parse(sentPayloads[0] ?? "null") as { requestId: string };
  leaseHarness.leaseStore.receive(grantedMessage({ requestId: claimPayload.requestId }), firstObservedAt);
  assert.equal(leaseHarness.bridge.releaseLease(leaseKey, 1), true);
  const sentAfterRelease = sentPayloads.length;
  assert.equal(leaseHarness.bridge.claimLease(leaseKey), false);
  assert.equal(sentPayloads.length, sentAfterRelease);
});

void test("occurrence lease claims and releases stay occurrence-addressed on the wire", () => {
  const sentPayloads: string[] = [];
  const leaseHarness = createBridgeForLeaseTests(sentPayloads);
  const occurrenceKey = occurrenceLeaseKey("node-a", "occurrence-a", "agent-a");

  assert.equal(leaseHarness.bridge.claimLease(occurrenceKey), true);
  const claimPayload = JSON.parse(sentPayloads[0] ?? "null") as Record<string, unknown>;
  assert.deepEqual({
    type: claimPayload.type,
    nodeId: claimPayload.nodeId,
    occurrenceId: claimPayload.occurrenceId,
    sessionId: claimPayload.sessionId,
  }, {
    type: "lease.claim",
    nodeId: "node-a",
    occurrenceId: "occurrence-a",
    sessionId: undefined,
  });

  leaseHarness.leaseStore.receive({
    type: "lease.granted",
    requestId: String(claimPayload.requestId),
    nodeId: "node-a",
    occurrenceId: "occurrence-a",
    ownerId: "owner-a",
    epoch: 3,
    expiresAt: "2026-09-05T12:05:00.000Z",
  });
  assert.equal(leaseHarness.bridge.releaseLease(occurrenceKey, 3), true);
  const releasePayload = JSON.parse(sentPayloads[1] ?? "null") as Record<string, unknown>;
  assert.deepEqual({
    type: releasePayload.type,
    nodeId: releasePayload.nodeId,
    occurrenceId: releasePayload.occurrenceId,
    sessionId: releasePayload.sessionId,
    epoch: releasePayload.epoch,
  }, {
    type: "lease.release",
    nodeId: "node-a",
    occurrenceId: "occurrence-a",
    sessionId: undefined,
    epoch: 3,
  });
});

void test("does not send a release for a wrong epoch or a non-yours lease", () => {
  const sentPayloads: string[] = [];
  const leaseHarness = createBridgeForLeaseTests(sentPayloads);

  leaseHarness.leaseStore.receive(grantedMessage(), firstObservedAt);
  const sentBeforeWrongEpoch = sentPayloads.length;
  assert.equal(leaseHarness.bridge.releaseLease(leaseKey, 2), false);
  assert.equal(sentPayloads.length, sentBeforeWrongEpoch);

  leaseHarness.leaseStore.receive(grantedMessage({
    requestId: "wire-grant",
    ownerId: "owner-b",
    epoch: 2,
  }), secondObservedAt);
  const sentBeforeNonYours = sentPayloads.length;
  assert.equal(leaseHarness.bridge.releaseLease(leaseKey, 2), false);
  assert.equal(sentPayloads.length, sentBeforeNonYours);
});

void test("renews only after negotiation and keeps Release pending until its own result", () => {
  const legacyFrames: string[] = [];
  const legacy = createBridgeForLeaseTests(legacyFrames, []);
  legacy.leaseStore.receive(grantedMessage());
  assert.equal(legacy.bridge.renewLease(leaseKey, 1), false);
  assert.equal(legacy.bridge.releaseLease(leaseKey, 1), false);
  assert.deepEqual(legacyFrames, []);

  const frames: string[] = [];
  const { bridge, leaseStore } = createBridgeForLeaseTests(frames);
  leaseStore.receive(grantedMessage());
  assert.equal(bridge.renewLease(leaseKey, 2), false);
  assert.equal(bridge.renewLease(leaseKey, 1), true);
  const renew = JSON.parse(frames[0]!) as { requestId: string };
  assert.deepEqual(renew, { ...leaseKey, type: "lease.renew", requestId: renew.requestId, epoch: 1 });
  assert.equal(bridge.releaseLease(leaseKey, 1), true);
  receiveBridgeMessage(bridge, grantedMessage({ requestId: renew.requestId }));
  assert.equal(leaseStore.get(leaseKey).kind, "release-pending");
  const release = JSON.parse(frames[1]!) as { requestId: string };
  receiveBridgeMessage(bridge, { type: "error", requestId: release.requestId, code: "unauthorized", message: "Sign in again" });
  assert.equal(leaseStore.get(leaseKey).kind, "lease-unknown");
  assert.equal(leaseStore.get(leaseKey).requestId, null);
});

void test("turns a no-lease rejection into unclaimed", () => {
  const store = createStore();
  store.beginClaim(leaseKey, "claim-a");

  assert.equal(store.receive(rejectedMessage({ reason: "no-lease" }), secondObservedAt), true);
  assert.deepEqual(store.get(leaseKey), createUnclaimedLeaseState(secondObservedAt, 1));
});

// Test contract corrected because: a cancelled request used to discard the grant that answered it,
// leaving the browser blind to a lease the sidecar had already given it and with nothing to
// release before the TTL. The grant names this connection's owner id, so the lease is held.
void test("a grant that arrives after the request was cancelled still holds the lease", () => {
  const store = createStore();
  store.beginClaim(leaseKey, "claim-a");
  assert.equal(store.cancelRequest(leaseKey, "claim-a"), true);

  assert.equal(store.receive(grantedMessage(), secondObservedAt), true);
  assert.equal(store.get(leaseKey).kind, "yours");
  assert.equal(store.get(leaseKey).epoch, 1);
  assert.equal(store.ownerId, connectionOwnerId);
});

void test("resets an unresolved claim and marks an owned lease unknown on disconnect", () => {
  const store = createStore();
  assert.equal(store.beginClaim(leaseKey, "claim-a"), true);
  store.markConnectionLost();
  assert.equal(store.get(leaseKey).kind, "unclaimed");
  assert.equal(storeInternals(store).pendingStates.size, 0);

  // A reconnect runs a fresh handshake, which states the owner id the new connection carries.
  store.setConnectionIdentity(connectionOwnerId);
  assert.equal(store.beginClaim(leaseKey, "claim-b"), true);
  store.receive(grantedMessage({ requestId: "claim-b" }), firstObservedAt);
  store.markConnectionLost();
  // Test contract corrected because: a key this tab held now also records that it is waiting on
  // the next acknowledgement, which is what withholds the claim control from its own owner.
  assert.deepEqual(store.get(leaseKey), {
    kind: "lease-unknown",
    ownerId: "owner-a",
    epoch: 1,
    expiresAt: "2026-09-05T12:05:00.000Z",
    reason: "connection-lost",
    requestId: null,
    asOf: firstObservedAt,
    resumePending: true,
  });
  assert.equal(store.ownerId, null);
  assert.equal(storeInternals(store).pendingStates.size, 0);
});

void test("leaves a stale-owner state unchanged when the connection is lost", () => {
  const store = createStore();
  store.beginClaim(leaseKey, "claim-a");
  store.receive(grantedMessage({ requestId: "claim-a" }), firstObservedAt);
  assert.equal(store.beginRelease(leaseKey, "release-a", 1), true);
  store.receive(rejectedMessage({
    requestId: "release-a",
    reason: "stale-owner",
    ownerId: "owner-b",
    epoch: 2,
  }), secondObservedAt);
  const staleState = store.get(leaseKey);

  store.markConnectionLost();

  assert.deepEqual(store.get(leaseKey), staleState);
});

void test("keeps a different owner's held state when a pending claim loses its socket", () => {
  const store = createStore();
  store.receive(grantedMessage({ ownerId: "owner-b" }), firstObservedAt);
  assert.equal(store.beginClaim(leaseKey, "claim-a"), true);
  store.markConnectionLost();

  assert.equal(store.get(leaseKey).kind, "held-by-someone-else");
  assert.equal(store.get(leaseKey).ownerId, "owner-b");
});
