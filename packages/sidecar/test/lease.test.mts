import assert from "node:assert/strict";
import test from "node:test";
import {
  leaseGrantedSchema,
  leaseRejectedSchema,
  leaseReleasedSchema,
  leaseTransferredSchema,
  type LeaseGrantedMessage,
  type LeaseReleasedMessage,
} from "@cairn/contract";
import {
  LeaseRegistry,
  OccurrenceLeaseLifecycle,
  occurrenceLeaseKey,
  type LeaseClaimResult,
  type LeaseKey,
  type LeaseScheduler,
  type LeaseTransitionEvent,
} from "../src/lease/index.ts";

interface ScheduledTask {
  readonly dueAt: number;
  readonly callback: () => void;
  cancelled: boolean;
  fired: boolean;
}

class ManualScheduler {
  public nowMs = 0;
  public readonly tasks: ScheduledTask[] = [];

  public readonly schedule: LeaseScheduler = (delayMs, callback) => {
    const scheduledTask: ScheduledTask = {
      dueAt: this.nowMs + delayMs,
      callback,
      cancelled: false,
      fired: false,
    };
    this.tasks.push(scheduledTask);
    return () => {
      scheduledTask.cancelled = true;
    };
  };

  public advanceBy(delayMs: number): void {
    this.nowMs += delayMs;
    while (true) {
      const nextTask = this.tasks
        .filter(
          (scheduledTask) =>
            !scheduledTask.cancelled &&
            !scheduledTask.fired &&
            scheduledTask.dueAt <= this.nowMs,
        )
        .sort((leftTask, rightTask) => leftTask.dueAt - rightTask.dueAt)[0];
      if (nextTask === undefined) {
        return;
      }
      nextTask.fired = true;
      nextTask.callback();
    }
  }

  public invoke(taskIndex: number): void {
    const scheduledTask = this.tasks[taskIndex];
    if (scheduledTask === undefined) {
      assert.fail(`scheduled task ${taskIndex} does not exist`);
    }
    scheduledTask.callback();
  }
}

/** The key a transition concerns: a transfer names the one the lease landed on. */
function transitionKey(leaseEvent: LeaseTransitionEvent): LeaseKey {
  return leaseEvent.kind === "transferred" ? leaseEvent.toKey : leaseEvent.key;
}

const TEST_TTL_MS = 100;
const LEASE_KEY: LeaseKey = { nodeId: "node-a", sessionId: "session-a" };

function createRegistry(scheduler = new ManualScheduler()): {
  registry: LeaseRegistry;
  scheduler: ManualScheduler;
  events: LeaseTransitionEvent[];
} {
  const registry = new LeaseRegistry({
    ttlMs: TEST_TTL_MS,
    clock: () => scheduler.nowMs,
    schedule: scheduler.schedule,
  });
  const events: LeaseTransitionEvent[] = [];
  registry.onLeaseEvent((leaseEvent) => events.push(leaseEvent));
  return { registry, scheduler, events };
}

function assertValidClaimResult(result: LeaseClaimResult): void {
  if (result.type === "lease.granted") {
    leaseGrantedSchema.parse(result);
    return;
  }
  leaseRejectedSchema.parse(result);
}



void test("concurrent claim grants exactly one owner and names the winner", async () => {
  const { registry } = createRegistry();
  const claimResults = await Promise.all([
    Promise.resolve().then(() => registry.claim(LEASE_KEY, "owner-a", "request-a")),
    Promise.resolve().then(() => registry.claim(LEASE_KEY, "owner-b", "request-b")),
  ]);
  claimResults.forEach(assertValidClaimResult);
  const grantedResults = claimResults.filter(
    (claimResult): claimResult is LeaseGrantedMessage => claimResult.type === "lease.granted",
  );
  const rejectedResults = claimResults.filter(
    (claimResult) => claimResult.type === "lease.rejected",
  );
  assert.equal(grantedResults.length, 1);
  assert.equal(rejectedResults.length, 1);
  assert.deepEqual(rejectedResults[0], {
    type: "lease.rejected",
    requestId: rejectedResults[0]?.requestId,
    sessionId: LEASE_KEY.sessionId,
    reason: "already-owned",
    ownerId: grantedResults[0]?.ownerId,
    epoch: grantedResults[0]?.epoch,
  });
});

function agentStateObservation(
  occurrenceId: string,
  sessionId: string,
): Parameters<OccurrenceLeaseLifecycle["observe"]>[0] {
  return {
    nodeId: "node-a",
    message: {
      type: "agent.state",
      agentId: `agent-${occurrenceId}`,
      name: `agent-${occurrenceId}`,
      sessionId,
      paneId: `pane-${occurrenceId}`,
      parentAgentId: null,
      questionId: null,
      occurrenceId,
      state: "running",
    },
  };
}

function agentGoneObservation(
  occurrenceId: string,
  sessionId: string | null,
): Parameters<OccurrenceLeaseLifecycle["observe"]>[0] {
  return {
    nodeId: "node-a",
    message: {
      type: "agent.gone",
      agentId: `agent-${occurrenceId}`,
      sessionId,
      paneId: `pane-${occurrenceId}`,
      occurrenceId,
      reason: "snapshot-absent",
    },
  };
}

// Test contract corrected because: the move is one registry transition now, so the occurrence
// release and the session grant it used to emit are no longer separate events.
void test("a session arrival moves the spawner's lease in one transition", () => {
  const { registry, events } = createRegistry();
  const releases: Array<{ ownerId: string; message: LeaseReleasedMessage }> = [];
  const lifecycle = new OccurrenceLeaseLifecycle(
    registry,
    (ownerId, _nodeId, message) => releases.push({ ownerId, message }),
  );
  const occurrenceKey = occurrenceLeaseKey("node-a", "occurrence-a");
  const sessionKey: LeaseKey = { nodeId: "node-a", sessionId: "session-a" };
  const claim = registry.claim(occurrenceKey, "owner-a", "occurrence-claim");
  assert.equal(claim.type, "lease.granted");

  lifecycle.observe(agentStateObservation("occurrence-a", sessionKey.sessionId));

  assert.deepEqual(events.map((event) => event.kind), ["granted", "transferred"]);
  const transferEvent = events[1];
  if (transferEvent?.kind !== "transferred") {
    throw new Error("expected the move to be one transferred event");
  }
  assert.deepEqual(transferEvent.fromKey, occurrenceKey);
  assert.deepEqual(transferEvent.toKey, sessionKey);
  assert.deepEqual(transferEvent.wireMessage, leaseTransferredSchema.parse({
    type: "lease.transferred",
    sessionId: sessionKey.sessionId,
    replacedOccurrenceId: "occurrence-a",
    ownerId: "owner-a",
    epoch: 1,
    expiresAt: new Date(TEST_TTL_MS).toISOString(),
    expiresInMilliseconds: TEST_TTL_MS,
  }));
  assert.deepEqual(releases, []);
  assert.deepEqual(registry.authorizeInput(sessionKey, "owner-a", transferEvent.epoch), {
    ok: true,
    ownerId: "owner-a",
    epoch: transferEvent.epoch,
  });
  assert.deepEqual(registry.authorizeInput(occurrenceKey, "owner-a", 1), {
    ok: false,
    reason: "no-lease",
  });

  lifecycle.observe(agentStateObservation("occurrence-a", sessionKey.sessionId));
  assert.equal(events.length, 2);
  lifecycle.close();
});

void test("departure before a session starts releases the occurrence key", () => {
  const { registry } = createRegistry();
  const releases: LeaseReleasedMessage[] = [];
  const lifecycle = new OccurrenceLeaseLifecycle(
    registry,
    (_ownerId, _nodeId, message) => releases.push(message),
  );
  const occurrenceKey = occurrenceLeaseKey("node-a", "occurrence-a");
  registry.claim(occurrenceKey, "owner-a", "occurrence-claim");

  lifecycle.observe(agentGoneObservation("occurrence-a", null));

  assert.deepEqual(registry.authorizeInput(occurrenceKey, "owner-a", 1), {
    ok: false,
    reason: "no-lease",
  });
  assert.deepEqual(releases, [{
    type: "lease.released",
    requestId: "occurrence-ended-occurrence-a",
    occurrenceId: "occurrence-a",
    epoch: 1,
    reason: "released",
  }]);
  lifecycle.close();
});

void test("a contested session start sends one frame naming the session and its owner", () => {
  const { registry, events } = createRegistry();
  const releases: LeaseReleasedMessage[] = [];
  const lifecycle = new OccurrenceLeaseLifecycle(
    registry,
    (_ownerId, _nodeId, message) => releases.push(message),
  );
  const occurrenceKey = occurrenceLeaseKey("node-a", "occurrence-contested");
  const sessionKey: LeaseKey = { nodeId: "node-a", sessionId: "session-contested" };
  registry.claim(occurrenceKey, "owner-a", "occurrence-claim");
  const otherClaim = registry.claim(sessionKey, "owner-b", "other-claim");
  if (otherClaim.type !== "lease.granted") {
    throw new Error("expected the other owner to hold the session");
  }

  lifecycle.observe(agentStateObservation("occurrence-contested", sessionKey.sessionId));

  const transitionEvent = events.at(-1);
  if (transitionEvent?.kind !== "transferred") {
    throw new Error("expected the contested move to be one transition naming the session");
  }
  assert.deepEqual(transitionEvent.fromKey, occurrenceKey);
  assert.deepEqual(transitionEvent.toKey, sessionKey);
  assert.equal(transitionEvent.ownerId, "owner-b");
  assert.equal(transitionEvent.epoch, otherClaim.epoch);
  assert.deepEqual(transitionEvent.wireMessage, leaseTransferredSchema.parse({
    type: "lease.transferred",
    sessionId: sessionKey.sessionId,
    replacedOccurrenceId: "occurrence-contested",
    ownerId: "owner-b",
    epoch: otherClaim.epoch,
    expiresAt: transitionEvent.expiresAt,
    expiresInMilliseconds: TEST_TTL_MS,
  }));
  assert.equal(events.some((event) => event.kind === "released"), false);
  assert.deepEqual(releases, []);
  assert.deepEqual(registry.authorizeInput(occurrenceKey, "owner-a", 1), {
    ok: false,
    reason: "no-lease",
  });
  assert.deepEqual(registry.authorizeInput(sessionKey, "owner-b", otherClaim.epoch), {
    ok: true,
    ownerId: "owner-b",
    epoch: otherClaim.epoch,
  });
  lifecycle.close();
});

void test("stale writer after reclaim is rejected before owner identity", () => {
  const { registry } = createRegistry();
  registry.claim(LEASE_KEY, "owner-a", "claim-a");
  registry.release(LEASE_KEY, "owner-a", 1, "release-a");
  registry.claim(LEASE_KEY, "owner-b", "claim-b");
  assert.deepEqual(registry.authorizeInput(LEASE_KEY, "owner-a", 1), {
    ok: false,
    reason: "stale-owner",
    ownerId: "owner-b",
    epoch: 2,
  });
  assert.deepEqual(registry.authorizeInput(LEASE_KEY, "owner-b", 1), {
    ok: false,
    reason: "stale-owner",
    ownerId: "owner-b",
    epoch: 2,
  });
});

void test("input without a lease or from the wrong owner is rejected as no-lease", () => {
  const { registry } = createRegistry();
  assert.deepEqual(registry.authorizeInput(LEASE_KEY, "owner-a", 1), {
    ok: false,
    reason: "no-lease",
  });
  registry.claim(LEASE_KEY, "owner-a", "claim-a");
  assert.deepEqual(registry.authorizeInput(LEASE_KEY, "owner-b", 1), {
    ok: false,
    reason: "no-lease",
    ownerId: "owner-a",
    epoch: 1,
  });
  assert.deepEqual(registry.authorizeInput(LEASE_KEY, "owner-a", 1), {
    ok: true,
    ownerId: "owner-a",
    epoch: 1,
  });
});

void test("wrong-epoch release is rejected and leaves the lease active", () => {
  const { registry, events } = createRegistry();
  registry.claim(LEASE_KEY, "owner-a", "claim-a");
  const releaseResult = registry.release(LEASE_KEY, "owner-a", 0, "release-a");
  assert.deepEqual(releaseResult, {
    type: "lease.rejected",
    requestId: "release-a",
    sessionId: LEASE_KEY.sessionId,
    reason: "stale-owner",
    ownerId: "owner-a",
    epoch: 1,
  });
  leaseRejectedSchema.parse(releaseResult);
  assert.equal(events.length, 1);
  assert.equal(registry.authorizeInput(LEASE_KEY, "owner-a", 1).ok, true);
});

void test("explicit release cancels expiry and reclaim advances the epoch", () => {
  const { registry, scheduler, events } = createRegistry();
  registry.claim(LEASE_KEY, "owner-a", "claim-a");
  const releaseResult = registry.release(LEASE_KEY, "owner-a", 1, "release-a");
  assert.deepEqual(releaseResult, {
    type: "lease.released",
    requestId: "release-a",
    sessionId: LEASE_KEY.sessionId,
    epoch: 1,
    reason: "released",
  });
  leaseReleasedSchema.parse(releaseResult);
  assert.equal(scheduler.tasks[0]?.cancelled, true);
  const reclaimed = registry.claim(LEASE_KEY, "owner-b", "claim-b");
  assert.equal(reclaimed.type, "lease.granted");
  assert.equal(reclaimed.epoch, 2);
  assert.deepEqual(
    events.map((leaseEvent) =>
      leaseEvent.kind === "released" ? leaseEvent.reason : leaseEvent.kind,
    ),
    ["granted", "released", "granted"],
  );
  const releasedEvent = events[1];
  assert.equal(releasedEvent?.kind, "released");
  assert.deepEqual(releasedEvent === undefined ? undefined : transitionKey(releasedEvent), LEASE_KEY);
});

void test("disconnect releases every lease held by the owner and no others", () => {
  const { registry, scheduler, events } = createRegistry();
  const secondKey = { nodeId: "node-a", sessionId: "session-b" };
  const otherKey = { nodeId: "node-b", sessionId: "session-c" };
  registry.claim(LEASE_KEY, "owner-a", "claim-a");
  registry.claim(secondKey, "owner-a", "claim-b");
  registry.claim(otherKey, "owner-b", "claim-c");
  const releasedMessages = registry.disconnect("owner-a");
  assert.equal(releasedMessages.length, 2);
  releasedMessages.forEach((wireMessage) => leaseReleasedSchema.parse(wireMessage));
  releasedMessages.forEach((wireMessage) => {
    assert.equal(Object.hasOwn(wireMessage, "requestId"), false);
  });
  assert.equal(scheduler.tasks[0]?.cancelled, true);
  assert.equal(scheduler.tasks[1]?.cancelled, true);
  assert.equal(scheduler.tasks[2]?.cancelled, false);
  assert.equal(registry.authorizeInput(otherKey, "owner-b", 1).ok, true);
  assert.deepEqual(
    events.filter(
      (leaseEvent) => leaseEvent.kind === "released" && leaseEvent.reason === "disconnected",
    ).map((leaseEvent) => leaseEvent.ownerId),
    ["owner-a", "owner-a"],
  );
});

void test("silence expires once, is observable, and permits epoch-two reclaim", () => {
  const { registry, scheduler, events } = createRegistry();
  const granted = registry.claim(LEASE_KEY, "owner-a", "claim-a");
  assert.equal(granted.type, "lease.granted");
  assert.equal(granted.expiresAt, new Date(TEST_TTL_MS).toISOString());
  scheduler.advanceBy(TEST_TTL_MS);
  scheduler.advanceBy(TEST_TTL_MS);
  const expiryEvents = events.filter(
    (leaseEvent) => leaseEvent.kind === "released" && leaseEvent.reason === "expired",
  );
  assert.equal(expiryEvents.length, 1);
  assert.equal(expiryEvents[0]?.ownerId, "owner-a");
  const firstExpiryEvent = expiryEvents[0];
  assert.equal(
    firstExpiryEvent === undefined ? undefined : transitionKey(firstExpiryEvent).sessionId,
    LEASE_KEY.sessionId,
  );
  leaseReleasedSchema.parse(expiryEvents[0]?.wireMessage);
  const reclaimed = registry.claim(LEASE_KEY, "owner-b", "claim-b");
  assert.equal(reclaimed.type, "lease.granted");
  assert.equal(reclaimed.epoch, 2);
});

void test("accepted input cancels the old callback and extends silence", () => {
  const { registry, scheduler, events } = createRegistry();
  registry.claim(LEASE_KEY, "owner-a", "claim-a");
  scheduler.advanceBy(TEST_TTL_MS - 1);
  assert.equal(registry.authorizeInput(LEASE_KEY, "owner-a", 1).ok, true);
  assert.equal(scheduler.tasks[0]?.cancelled, true);
  scheduler.invoke(0);
  assert.equal(events.length, 1);
  scheduler.advanceBy(TEST_TTL_MS);
  const finalEvent = events.at(-1);
  assert.equal(finalEvent?.kind, "released");
  if (finalEvent?.kind !== "released") {
    assert.fail("input activity did not refresh the lease");
  }
  assert.equal(finalEvent.reason, "expired");
});
