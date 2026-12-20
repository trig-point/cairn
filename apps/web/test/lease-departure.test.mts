import assert from "node:assert/strict";
import test from "node:test";

import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN } from "@cairn/contract";

import { LeaseKeepaliveController } from "../src/features/lease/keepalive.ts";
import { LeaseStateStore, type LeaseKey } from "../src/features/lease/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/index.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const NODE_ID = "node-a";
const OWNER_ID = "owner-a";
const DEPARTED_SESSION = "session-departed";
const LISTED_SESSION = "session-listed";
const DEPARTED_KEY: LeaseKey = { nodeId: NODE_ID, sessionId: DEPARTED_SESSION };
const LISTED_KEY: LeaseKey = { nodeId: NODE_ID, sessionId: LISTED_SESSION };
const LEASE_LIFETIME_MS = 30_000;

interface ScheduledRenewal {
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
  fired: boolean;
}

class SteppedClock {
  public nowMs = 0;
  readonly #scheduled: ScheduledRenewal[] = [];

  public readonly schedule = (delayMs: number, callback: () => void): (() => void) => {
    const scheduledRenewal: ScheduledRenewal = {
      dueAt: this.nowMs + delayMs,
      callback,
      cancelled: false,
      fired: false,
    };
    this.#scheduled.push(scheduledRenewal);
    return () => {
      scheduledRenewal.cancelled = true;
    };
  };

  public advanceBy(delayMs: number): void {
    const targetMs = this.nowMs + delayMs;
    for (;;) {
      const due = this.#scheduled
        .filter((renewal) => !renewal.cancelled && !renewal.fired && renewal.dueAt <= targetMs)
        .sort((left, right) => left.dueAt - right.dueAt)[0];
      if (due === undefined) {
        this.nowMs = targetMs;
        return;
      }
      this.nowMs = due.dueAt;
      due.fired = true;
      due.callback();
    }
  }
}

interface BridgeHarness {
  readonly clock: SteppedClock;
  readonly leaseStore: LeaseStateStore;
  readonly sentPayloads: string[];
  readonly bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  readonly deliver: (frame: Record<string, unknown>) => void;
  readonly claimFrames: () => Array<{ requestId: string; sessionId?: string }>;
  readonly connect: () => void;
  readonly stop: () => void;
}

/** The page's transport and per-lease controllers share a stepped clock. */
function openBridgeHarness(): BridgeHarness {
  const clock = new SteppedClock();
  const leaseStore = new LeaseStateStore({ now: () => new Date(clock.nowMs).toISOString() });
  const sentPayloads: string[] = [];
  const refs = {
    sendRef: {
      current: (payload: string): boolean => {
        sentPayloads.push(payload);
        return true;
      },
    },
    closeForReconnectRef: { current: (): void => undefined },
  };
  const source = new LiveFleetSource({ onProtocolError: () => undefined });
  const bridge = createLiveFleetSocketBridge(source, refs, leaseStore);
  const deliver = (frame: Record<string, unknown>): void => {
    bridge.callbacks.onMessage({ data: JSON.stringify(frame) } as MessageEvent);
  };
  const keepalives = [DEPARTED_KEY, LISTED_KEY].map((key) => new LeaseKeepaliveController({
    key,
    store: leaseStore,
    now: () => clock.nowMs,
    schedule: clock.schedule,
    renewLease: (key, epoch) => {
      const currentState = leaseStore.get(key);
      return currentState.kind === "yours" && currentState.epoch === epoch
        ? bridge.claimLease(key)
        : false;
    },
  }));
  for (const keepalive of keepalives) keepalive.start();
  const connect = (): void => {
    bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
    const hello = JSON.parse(sentPayloads.at(-1) ?? "null") as { requestId: string };
    deliver({
      type: "hello.ack",
      requestId: hello.requestId,
      protocolVersion: PROTOCOL_VERSION_MAX,
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      ownerId: OWNER_ID,
    });
  };
  return {
    clock,
    leaseStore,
    sentPayloads,
    bridge,
    deliver,
    claimFrames: () => sentPayloads
      .map((payload) => JSON.parse(payload) as { type: string; requestId: string; sessionId?: string })
      .filter((frame) => frame.type === "lease.claim"),
    connect,
    stop: () => {
      for (const keepalive of keepalives) keepalive.stop();
    },
  };
}

function replayedGrant(sessionId: string): Record<string, unknown> {
  return {
    type: "lease.granted",
    nodeId: NODE_ID,
    requestId: "lease-replay",
    sessionId,
    ownerId: OWNER_ID,
    epoch: 1,
    expiresAt: new Date(LEASE_LIFETIME_MS).toISOString(),
    expiresInMilliseconds: LEASE_LIFETIME_MS,
  };
}

function agentState(sessionId: string, occurrenceId: string): Record<string, unknown> {
  return {
    type: "agent.state",
    nodeId: NODE_ID,
    occurrenceId,
    agentId: `terminal-${occurrenceId}`,
    name: `agent-${occurrenceId}`,
    sessionId,
    paneId: `pane-${occurrenceId}`,
    parentAgentId: null,
    questionId: null,
    state: "running",
  };
}

function agentGone(sessionId: string, occurrenceId: string): Record<string, unknown> {
  return {
    type: "agent.gone",
    nodeId: NODE_ID,
    agentId: `terminal-${occurrenceId}`,
    sessionId,
    paneId: `pane-${occurrenceId}`,
    occurrenceId,
    reason: "snapshot-absent",
  };
}

const FEED_AVAILABLE = { type: "agent.feed.status", nodeId: NODE_ID, status: "feed-available" };

/** The subscription a page opens with, in the sidecar's order: held leases, roster, status last. */
function replayWithRoster(harness: BridgeHarness, heldSessions: readonly string[]): void {
  for (const sessionId of heldSessions) {
    harness.deliver(replayedGrant(sessionId));
  }
  harness.deliver(agentState(LISTED_SESSION, "occurrence-listed"));
  harness.deliver(FEED_AVAILABLE);
}

void test("a page load does not adopt or renew a replayed grant for a session its roster does not list", () => {
  // Two loads with the same owner id stand for a reload and for a second same-owner tab.
  for (const loadName of ["reloaded tab", "second tab"]) {
    const harness = openBridgeHarness();
    try {
      harness.connect();
      replayWithRoster(harness, [DEPARTED_SESSION, LISTED_SESSION]);

      assert.notEqual(harness.leaseStore.get(DEPARTED_KEY).kind, "yours", loadName);
      // The control: the same replay adopts the session the roster does list.
      assert.equal(harness.leaseStore.get(LISTED_KEY).kind, "yours", loadName);
      harness.clock.advanceBy(LEASE_LIFETIME_MS * 3);
      const claimedSessions = harness.claimFrames().map((frame) => frame.sessionId);
      assert.ok(claimedSessions.includes(LISTED_SESSION), `${loadName}: the listed hold never renewed`);
      assert.equal(claimedSessions.includes(DEPARTED_SESSION), false, `${loadName} renewed the departed hold`);
    } finally {
      harness.stop();
    }
  }
});

void test("a reconnect does not take back a hold whose session left the roster while it was away", () => {
  const harness = openBridgeHarness();
  try {
    harness.connect();
    replayWithRoster(harness, [DEPARTED_SESSION]);
    harness.deliver(agentState(DEPARTED_SESSION, "occurrence-departed"));
    assert.equal(harness.leaseStore.get(DEPARTED_KEY).kind, "yours");

    harness.bridge.callbacks.onClose({} as CloseEvent);
    harness.connect();
    replayWithRoster(harness, [DEPARTED_SESSION]);
    const claimsAfterReconnect = harness.claimFrames().length;
    harness.clock.advanceBy(LEASE_LIFETIME_MS * 3);

    assert.notEqual(harness.leaseStore.get(DEPARTED_KEY).kind, "yours");
    assert.deepEqual(harness.claimFrames().slice(claimsAfterReconnect), []);
  } finally {
    harness.stop();
  }
});

void test("a departure ends renewal before a queued keepalive can fire, and a late grant is not adopted", () => {
  const harness = openBridgeHarness();
  try {
    harness.connect();
    replayWithRoster(harness, [DEPARTED_SESSION]);
    harness.deliver(agentState(DEPARTED_SESSION, "occurrence-departed"));
    assert.equal(harness.leaseStore.get(DEPARTED_KEY).kind, "yours");
    // A renewal is already on the wire when the session departs, as on a /clear.
    harness.clock.advanceBy(LEASE_LIFETIME_MS / 3);
    const inFlightRenewal = harness.claimFrames().at(-1);
    assert.equal(inFlightRenewal?.sessionId, DEPARTED_SESSION);

    harness.deliver(agentGone(DEPARTED_SESSION, "occurrence-departed"));
    harness.deliver(agentState("session-successor", "occurrence-successor"));
    assert.equal(harness.leaseStore.get(DEPARTED_KEY).kind, "unclaimed");
    harness.deliver({ ...replayedGrant(DEPARTED_SESSION), requestId: inFlightRenewal?.requestId, epoch: 1 });
    const claimsAfterDeparture = harness.claimFrames().length;
    harness.clock.advanceBy(LEASE_LIFETIME_MS * 3);

    assert.notEqual(harness.leaseStore.get(DEPARTED_KEY).kind, "yours");
    assert.deepEqual(harness.claimFrames().slice(claimsAfterDeparture), []);
    // The old hold is not moved: the successor session has no lease state of this tab's.
    assert.equal(
      harness.leaseStore.get({ nodeId: NODE_ID, sessionId: "session-successor" }).kind,
      "unclaimed",
    );
  } finally {
    harness.stop();
  }
});

void test("a stale state for a departed launch does not re-list its key, so a later replayed grant is not adopted", () => {
  const harness = openBridgeHarness();
  try {
    harness.connect();
    replayWithRoster(harness, []);
    harness.deliver(agentState(DEPARTED_SESSION, "occurrence-departed"));
    harness.deliver(agentGone(DEPARTED_SESSION, "occurrence-departed"));
    // A delayed frame from the launch that already departed, which the fleet source rejects.
    harness.deliver(agentState(DEPARTED_SESSION, "occurrence-departed"));
    harness.deliver(replayedGrant(DEPARTED_SESSION));
    const claimsAfterGrant = harness.claimFrames().length;
    harness.clock.advanceBy(LEASE_LIFETIME_MS * 3);

    assert.notEqual(harness.leaseStore.get(DEPARTED_KEY).kind, "yours");
    assert.deepEqual(harness.claimFrames().slice(claimsAfterGrant), []);
  } finally {
    harness.stop();
  }
});

void test("a hold whose machine drops and returns with the session still listed keeps renewing", () => {
  const harness = openBridgeHarness();
  try {
    harness.connect();
    replayWithRoster(harness, [LISTED_SESSION]);
    assert.equal(harness.leaseStore.get(LISTED_KEY).kind, "yours");

    harness.deliver({
      type: "agent.feed.status",
      nodeId: NODE_ID,
      status: "feed-unavailable",
      reason: "feed connection closed",
      unavailable: "offline",
    });
    harness.deliver(FEED_AVAILABLE);
    harness.deliver(agentState(LISTED_SESSION, "occurrence-listed"));
    const claimsBefore = harness.claimFrames().length;
    harness.clock.advanceBy(LEASE_LIFETIME_MS);

    assert.equal(harness.leaseStore.get(LISTED_KEY).kind, "yours");
    assert.ok(harness.claimFrames().slice(claimsBefore).some((frame) => frame.sessionId === LISTED_SESSION));
  } finally {
    harness.stop();
  }
});

void test("a sessionless launch adopts its replayed occurrence grant once the roster lists it", () => {
  const harness = openBridgeHarness();
  try {
    harness.connect();
    harness.deliver({
      type: "lease.granted",
      nodeId: NODE_ID,
      requestId: "lease-replay",
      occurrenceId: "occurrence-starting",
      ownerId: OWNER_ID,
      epoch: 1,
      expiresAt: new Date(LEASE_LIFETIME_MS).toISOString(),
      expiresInMilliseconds: LEASE_LIFETIME_MS,
    });
    harness.deliver({ ...agentState(LISTED_SESSION, "occurrence-starting"), sessionId: null, state: "starting" });
    harness.deliver(FEED_AVAILABLE);

    const occurrenceKey: LeaseKey = {
      nodeId: NODE_ID,
      sessionId: "occurrence/occurrence-starting",
      occurrenceId: "occurrence-starting",
    };
    assert.equal(harness.leaseStore.get(occurrenceKey).kind, "yours");
  } finally {
    harness.stop();
  }
});
