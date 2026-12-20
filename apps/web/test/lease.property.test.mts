import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";
import {
  LEASE_RENEW_CAPABILITY,
  PROTOCOL_VERSION_MAX,
  PROTOCOL_VERSION_MIN,
  parseClientMessage,
  type LeaseGrantedMessage,
  type LeaseRejectedMessage,
  type LeaseReleasedMessage,
} from "@cairn/contract";

import {
  createUnclaimedLeaseState,
  reduceLeaseState,
  LeaseStateStore,
  type LeaseMessage,
  type LeaseState,
} from "../src/features/lease/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const propertyRunCount = 250;
const leaseOwners = ["owner-a", "owner-b", "owner-c"] as const;
const leaseReasons = ["already-owned", "stale-owner", "no-lease"] as const;
const releaseReasons = ["released", "expired", "disconnected"] as const;

const leaseMessageArbitrary: fc.Arbitrary<LeaseMessage> = fc.oneof(
  fc.record({
    ownerId: fc.constantFrom(...leaseOwners),
    epoch: fc.integer({ min: 0, max: 20 }),
    requestId: fc.constantFrom("claim-a", "claim-b", "claim-c"),
  }).map(({ ownerId, epoch, requestId }): LeaseGrantedMessage => ({
    type: "lease.granted",
    nodeId: "node-property",
    requestId,
    sessionId: "session-property",
    ownerId,
    epoch,
    expiresAt: "2026-09-05T12:05:00.000Z",
  })),
  fc.record({
    reason: fc.constantFrom(...leaseReasons),
    ownerId: fc.constantFrom(...leaseOwners),
    epoch: fc.integer({ min: 0, max: 20 }),
    requestId: fc.constantFrom("claim-a", "claim-b", "claim-c"),
  }).map(({ reason, ownerId, epoch, requestId }): LeaseRejectedMessage => ({
    type: "lease.rejected",
    nodeId: "node-property",
    requestId,
    sessionId: "session-property",
    reason,
    ownerId,
    epoch,
  })),
  fc.record({
    reason: fc.constantFrom(...releaseReasons),
    epoch: fc.integer({ min: 0, max: 20 }),
  }).map(({ reason, epoch }): LeaseReleasedMessage => ({
    type: "lease.released",
    nodeId: "node-property",
    requestId: "release-a",
    sessionId: "session-property",
    reason,
    epoch,
  })),
);

type InterleavingOperation =
  | { readonly kind: "claim" }
  | { readonly kind: "cancel" }
  | { readonly kind: "receive-grant"; readonly ownerId: string; readonly epoch: number }
  | {
      readonly kind: "receive-rejection";
      readonly reason: (typeof leaseReasons)[number];
      readonly ownerId: string;
      readonly epoch: number;
    }
  | { readonly kind: "receive-release"; readonly reason: (typeof releaseReasons)[number]; readonly epoch: number }
  | { readonly kind: "disconnect" }
  | { readonly kind: "release-stale" };

const interleavingOperationArbitrary: fc.Arbitrary<InterleavingOperation> = fc.oneof(
  fc.constant({ kind: "claim" as const }),
  fc.constant({ kind: "cancel" as const }),
  fc.record({
    kind: fc.constant("receive-grant" as const),
    ownerId: fc.constantFrom(...leaseOwners),
    epoch: fc.integer({ min: 0, max: 20 }),
  }),
  fc.record({
    kind: fc.constant("receive-rejection" as const),
    reason: fc.constantFrom(...leaseReasons),
    ownerId: fc.constantFrom(...leaseOwners),
    epoch: fc.integer({ min: 0, max: 20 }),
  }),
  fc.record({
    kind: fc.constant("receive-release" as const),
    reason: fc.constantFrom(...releaseReasons),
    epoch: fc.integer({ min: 0, max: 20 }),
  }),
  fc.constant({ kind: "disconnect" as const }),
  fc.constant({ kind: "release-stale" as const }),
);

const propertyLeaseKey = {
  nodeId: "node-property",
  sessionId: "session-property",
} as const;

interface LeaseInterleavingHarness {
  readonly bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  readonly leaseStore: LeaseStateStore;
  readonly sentPayloads: string[];
}

function createLeaseInterleavingHarness(): LeaseInterleavingHarness {
  const sentPayloads: string[] = [];
  const leaseStore = new LeaseStateStore();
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
  bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  const hello = parseClientMessage(JSON.parse(sentPayloads[0]!));
  assert.equal(hello.type, "hello");
  bridge.callbacks.onMessage({ data: JSON.stringify({
    type: "hello.ack",
    requestId: hello.requestId,
    protocolVersion: PROTOCOL_VERSION_MAX,
    protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
    capabilities: [LEASE_RENEW_CAPABILITY],
    ownerId: leaseOwners[0],
  }) } as MessageEvent);
  return { bridge, leaseStore, sentPayloads };
}

function assertLeaseStateInvariant(
  previousState: LeaseState,
  nextState: LeaseState,
  message: LeaseMessage,
): void {
  assert.ok(nextState.epoch >= previousState.epoch);
  assert.ok(nextState.ownerId === null || typeof nextState.ownerId === "string");
  if (nextState.kind === "yours") {
    assert.equal(nextState.ownerId, "owner-a");
  }
  if (
    nextState !== previousState
    && message.type === "lease.released"
    && (message.reason === "released" || message.reason === "expired")
  ) {
    assert.notEqual(nextState.kind, "yours");
  }
}

function isStaleOwnerWireEvent(message: LeaseMessage): boolean {
  return message.type === "lease.rejected"
    ? message.reason === "stale-owner"
    : message.type === "lease.released"
      && (message.reason === "expired" || message.reason === "disconnected");
}

void test("property: lease event streams keep ownership singular, epochs monotonic, and releases non-owned", () => {
  const details = fc.check(
    fc.property(
      fc.array(leaseMessageArbitrary, { minLength: 1, maxLength: 40 }),
      (messages) => {
        let state = createUnclaimedLeaseState();
        let hasStaleOwnerWireEvent = false;
        for (const [messageIndex, message] of messages.entries()) {
          hasStaleOwnerWireEvent = hasStaleOwnerWireEvent || isStaleOwnerWireEvent(message);
          const nextState = reduceLeaseState(state, message, {
            currentOwnerId: "owner-a",
            observedAt: `2026-09-05T12:00:${String(messageIndex).padStart(2, "0")}.000Z`,
          });
          assertLeaseStateInvariant(state, nextState, message);
          if (nextState.kind === "stale-owner") {
            assert.equal(hasStaleOwnerWireEvent, true);
          }
          state = nextState;
        }
      },
    ),
    { numRuns: propertyRunCount },
  );

  assert.equal(details.failed, false, String(details.errorInstance));
  assert.equal(details.numRuns, propertyRunCount);
  console.log(`lease state property generated cases=${details.numRuns}`);
});

void test("property: store interleavings fence stale releases and clear claim pending on disconnect", () => {
  const details = fc.check(
    fc.property(
      fc.array(interleavingOperationArbitrary, { minLength: 1, maxLength: 40 }),
      (operations) => {
        const harness = createLeaseInterleavingHarness();
        let previousState = harness.leaseStore.get(propertyLeaseKey);
        // A restarted sidecar counts from one again, so the first grant after a disconnect may land lower.
        let floorReset = false;

        for (const [operationIndex, operation] of operations.entries()) {
          const observedAt = `2026-09-05T12:00:${String(operationIndex).padStart(2, "0")}.000Z`;
          switch (operation.kind) {
            case "claim":
              harness.bridge.claimLease(propertyLeaseKey);
              break;
            case "cancel": {
              const requestId = harness.leaseStore.get(propertyLeaseKey).requestId;
              if (requestId !== null) {
                harness.leaseStore.cancelRequest(propertyLeaseKey, requestId);
              }
              break;
            }
            case "receive-grant": {
              const requestId = harness.leaseStore.get(propertyLeaseKey).requestId ?? "wire-grant";
              harness.leaseStore.receive({
                type: "lease.granted",
                nodeId: propertyLeaseKey.nodeId,
                requestId,
                sessionId: propertyLeaseKey.sessionId,
                ownerId: operation.ownerId,
                epoch: operation.epoch,
                expiresAt: "2026-09-05T12:05:00.000Z",
              }, observedAt);
              break;
            }
            case "receive-rejection": {
              const requestId = harness.leaseStore.get(propertyLeaseKey).requestId ?? "wire-rejection";
              harness.leaseStore.receive({
                type: "lease.rejected",
                nodeId: propertyLeaseKey.nodeId,
                requestId,
                sessionId: propertyLeaseKey.sessionId,
                reason: operation.reason,
                ownerId: operation.ownerId,
                epoch: operation.epoch,
              }, observedAt);
              break;
            }
            case "receive-release": {
              const requestId = harness.leaseStore.get(propertyLeaseKey).requestId ?? "wire-release";
              harness.leaseStore.receive({
                type: "lease.released",
                nodeId: propertyLeaseKey.nodeId,
                requestId,
                sessionId: propertyLeaseKey.sessionId,
                reason: operation.reason,
                epoch: operation.epoch,
              }, observedAt);
              break;
            }
            case "disconnect":
              harness.leaseStore.markConnectionLost();
              break;
            case "release-stale": {
              const sentBeforeRelease = harness.sentPayloads.length;
              const currentState = harness.leaseStore.get(propertyLeaseKey);
              const staleEpoch = currentState.epoch - 1;
              assert.equal(harness.bridge.releaseLease(propertyLeaseKey, staleEpoch), false);
              assert.equal(harness.sentPayloads.length, sentBeforeRelease);
              break;
            }
          }

          const nextState = harness.leaseStore.get(propertyLeaseKey);
          if (nextState.epoch < previousState.epoch) {
            assert.ok(floorReset && operation.kind === "receive-grant", `epoch fell on ${operation.kind}`);
          }
          if (operation.kind === "disconnect") {
            floorReset = true;
          } else if (operation.kind === "receive-grant" && nextState !== previousState) {
            floorReset = false;
          }
          if (nextState.kind === "yours") {
            assert.equal(nextState.ownerId, harness.leaseStore.ownerId);
          }
          if (operation.kind === "disconnect") {
            assert.notEqual(nextState.kind, "claim-pending");
          }
          previousState = nextState;
        }
      },
    ),
    { numRuns: propertyRunCount },
  );

  assert.equal(details.failed, false, String(details.errorInstance));
  assert.equal(details.numRuns, propertyRunCount);
  console.log(`lease store interleaving property generated cases=${details.numRuns}`);
});
