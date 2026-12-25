/**
 * The adversarial controls for the remote execution fence. Every title names the broken
 * implementation it detects, and each one is proven red against exactly that negative before it is
 * trusted; the mutations and their outputs are in the pull request body.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { CONNECTOR_PROTOCOL_VERSION } from "@cairn/contract/fleet";
import { fenceHarness, HARNESS_NODE_ID } from "./fleet-fence-harness.mts";

const SESSION_A = {
  sessionKey: { nodeId: HARNESS_NODE_ID, sessionId: "session-a" },
  ownerId: "owner-a",
  epoch: 1,
} as const;

const SESSION_B = {
  sessionKey: { nodeId: HARNESS_NODE_ID, sessionId: SESSION_A.sessionKey.sessionId },
  ownerId: "owner-b",
  epoch: 2,
} as const;

/** The state a control starts from: one leg up, one fence raised, and that raise acknowledged. */
async function acknowledgedHarness(): ReturnType<typeof fenceHarness> {
  const harness = await fenceHarness();
  await harness.settle();
  return harness;
}

void test("1a: an older fence on the SAME current link is refused stale-fence before any daemon write (negative: an admission with no fence comparison)", async () => {
  const harness = await acknowledgedHarness();
  try {
    const acknowledged = harness.connector.executionFence.highestAcknowledgedFence;
    assert.notEqual(acknowledged, undefined, "the connector acknowledged the admission raise");
    const higher = (acknowledged ?? 0) + 1;
    harness.authority.credentialGenerationChanged([HARNESS_NODE_ID]);
    await harness.settle();
    assert.equal(harness.connector.executionFence.highestAcknowledgedFence, higher);

    const writesBefore = harness.daemon.writeCount();
    const stale = await harness.writeThroughFence({
      fence: higher - 1,
      daemonGeneration: harness.daemon.generation(),
    });

    assert.equal(stale.written, false);
    assert.equal(stale.refusal, "stale-fence");
    assert.equal(
      harness.daemon.writeCount(),
      writesBefore,
      "the refusal landed before the daemon socket was written",
    );

    const current = await harness.writeThroughFence({
      fence: higher,
      daemonGeneration: harness.daemon.generation(),
    });
    assert.equal(current.written, true);
    assert.equal(harness.daemon.writeCount(), writesBefore + 1);
  } finally {
    await harness.stop();
  }
});

void test("2: holder B taking over during A's in-flight mutation refuses both until the new fence is acknowledged (negative: a gate that authorizes on fence alone)", async () => {
  const harness = await acknowledgedHarness();
  try {
    harness.emitLease({
      key: SESSION_A.sessionKey,
      kind: "granted",
      ownerId: SESSION_A.ownerId,
      epoch: SESSION_A.epoch,
    });
    await harness.settle();
    assert.equal(
      harness.authority.holderOf(HARNESS_NODE_ID, SESSION_A.sessionKey.sessionId)?.ownerId,
      "owner-a",
    );

    // B claims while A's write is still outstanding on the connector.
    harness.daemon.pause();
    harness.outstanding.add("in-flight", harness.authority.inspect(HARNESS_NODE_ID).fence);
    harness.outstanding.markIssued("in-flight");
    assert.equal(harness.dispatchAs(SESSION_A, "pane.input", { paneId: "pane-1", text: "hi" }).kind, "dispatched");
    harness.emitLease({
      key: SESSION_B.sessionKey,
      kind: "granted",
      ownerId: SESSION_B.ownerId,
      epoch: SESSION_B.epoch,
    });

    const staleOwner = harness.dispatchAs(SESSION_A, "pane.input", {
      paneId: "pane-1",
      text: "hi",
    });
    assert.equal(staleOwner.kind, "refused");

    const successorTooEarly = harness.dispatchAs(SESSION_B, "pane.input", {
      paneId: "pane-1",
      text: "hi",
    });
    assert.equal(successorTooEarly.kind, "refused");
    assert.equal(
      successorTooEarly.kind === "refused" ? successorTooEarly.reason : undefined,
      "stale-fence",
    );

    // The connector drains and acknowledges, and only then does the successor hold authority.
    harness.outstanding.settle("in-flight");
    harness.connector.executionFence.outstandingChanged();
    harness.daemon.resume();
    await harness.settle();

    const successor = harness.dispatchAs(SESSION_B, "pane.input", {
      paneId: "pane-1",
      text: "hi",
    });
    assert.equal(successor.kind, "dispatched");
  } finally {
    await harness.stop();
  }
});

void test("6: a disconnected connector holding a sent mutation blocks the successor until a reconnected one acknowledges the admission raise (negative: acknowledgedFence retained across admission)", async () => {
  const harness = await acknowledgedHarness();
  try {
    harness.emitLease({
      key: SESSION_A.sessionKey,
      kind: "granted",
      ownerId: SESSION_A.ownerId,
      epoch: SESSION_A.epoch,
    });
    await harness.settle();

    harness.daemon.pause();
    const inFlight = harness.dispatchAs(SESSION_A, "pane.input", {
      paneId: "pane-1",
      text: "hi",
    });
    assert.equal(inFlight.kind, "dispatched");
    assert.equal(harness.dispatcher.unresolvedMutations(HARNESS_NODE_ID).length, 1);

    assert.equal(harness.uplink.dropControlLink(), true);
    // Test contract corrected because: the control observes a disconnected connector, so its
    // 5 ms reconnect timer must be stopped before waiting, or the successor can resolve the entry.
    await harness.connector.stop();
    await harness.settle();

    const orphaned = harness.dispatchAs(SESSION_B, "pane.input", {
      paneId: "pane-1",
      text: "hi",
    });
    assert.equal(orphaned.kind, "refused");
    assert.equal(
      harness.dispatcher.unresolvedMutations(HARNESS_NODE_ID).length,
      1,
      "the sent mutation stays unresolved while nobody can acknowledge it",
    );

    // A replacement connector is admitted. Admission is an authority transition, so the successor
    // is still refused until that new leg acknowledges the raise for itself.
    const replacementLeg = {};
    harness.authority.controlAdmitted(HARNESS_NODE_ID, replacementLeg);
    const afterAdmission = harness.authority.inspect(HARNESS_NODE_ID);
    assert.equal(afterAdmission.acknowledgedFence, undefined, "admission voids the old acknowledgement");
    assert.equal(afterAdmission.legAcknowledged, false);
    const beforeAck = harness.dispatchAs(SESSION_B, "pane.input", { paneId: "pane-1", text: "hi" });
    assert.equal(beforeAck.kind, "refused");
    assert.equal(beforeAck.kind === "refused" ? beforeAck.reason : undefined, "stale-fence");

    harness.authority.fenceAcknowledged(HARNESS_NODE_ID, replacementLeg, {
      type: "connector.fence.ack",
      fence: afterAdmission.fence,
      legId: "replacement",
      daemonGeneration: 1,
    });
    assert.equal(
      harness.dispatcher.unresolvedMutations(HARNESS_NODE_ID).length,
      0,
      "the replacement's acknowledgement is what finally resolves the predecessor's mutation",
    );
  } finally {
    await harness.stop();
  }
});

void test("9: an acknowledgement on a non-current leg, at a stale fence, or with a lower generation is rejected (negative: a handler that accepts any acknowledgement)", async () => {
  const harness = await acknowledgedHarness();
  try {
    const before = harness.authority.inspect(HARNESS_NODE_ID);
    assert.notEqual(before.remoteGeneration, undefined);

    // The real connector is stopped first, so its reconnect timer cannot admit a leg of its own
    // between these statements and leave the dialled one racing it under load.
    await harness.connector.stop();
    await harness.settle();

    // A leg that is not the control connection.
    const foreign = harness.uplink.dialRawLeg("node-alpha-secret-value-here");
    foreign?.send(
      JSON.stringify({
        type: "connector.hello",
        protocolVersion: CONNECTOR_PROTOCOL_VERSION,
        forkCommit: "8504e5cf",
        daemonProtocolVersion: 20,
      }),
    );
    foreign?.send(
      JSON.stringify({
        type: "connector.fence.ack",
        fence: before.fence,
        legId: "foreign",
        daemonGeneration: 99,
      }),
    );
    await harness.settle();
    assert.notEqual(
      harness.authority.inspect(HARNESS_NODE_ID).remoteGeneration,
      99,
      "a leg that is not the control connection cannot advance the observation",
    );

    const current = harness.authority.inspect(HARNESS_NODE_ID);
    const legToken = {};
    // A stale fence and a lower generation, both on a leg the registry does hold.
    harness.authority.controlAdmitted(HARNESS_NODE_ID, legToken);
    const raised = harness.authority.inspect(HARNESS_NODE_ID).fence;
    const staleFence = harness.authority.fenceAcknowledged(HARNESS_NODE_ID, legToken, {
      type: "connector.fence.ack",
      fence: raised - 1,
      legId: "leg",
      daemonGeneration: 5,
    });
    assert.equal(staleFence.accepted, false);
    assert.equal(staleFence.accepted === false ? staleFence.rejection : undefined, "fence-mismatch");

    const accepted = harness.authority.fenceAcknowledged(HARNESS_NODE_ID, legToken, {
      type: "connector.fence.ack",
      fence: raised,
      legId: "leg",
      daemonGeneration: 5,
    });
    assert.equal(accepted.accepted, true);

    harness.authority.credentialGenerationChanged([HARNESS_NODE_ID]);
    const lower = harness.authority.fenceAcknowledged(HARNESS_NODE_ID, legToken, {
      type: "connector.fence.ack",
      fence: harness.authority.inspect(HARNESS_NODE_ID).fence,
      legId: "leg",
      daemonGeneration: 4,
    });
    assert.equal(lower.accepted, false);
    assert.equal(
      lower.accepted === false ? lower.rejection : undefined,
      "stale-daemon-generation",
    );
    assert.equal(harness.authority.rejectedAckCount(HARNESS_NODE_ID) >= 2, true);
    void current;
  } finally {
    await harness.stop();
  }
});

void test("11: a daemon generation change re-acknowledges with the new generation and refuses unissued entries (negative: a fence unaware of the feed source)", async () => {
  const harness = await acknowledgedHarness();
  try {
    const generationBefore = harness.daemon.generation();
    assert.equal(
      harness.authority.inspect(HARNESS_NODE_ID).remoteGeneration,
      generationBefore,
      "the sidecar learned the incarnation from the acknowledgement",
    );

    harness.outstanding.add("unissued", harness.authority.inspect(HARNESS_NODE_ID).fence);
    const writesBefore = harness.daemon.writeCount();
    harness.daemon.restart();
    await harness.settle();

    assert.equal(harness.outstanding.size(), 0, "the unissued entry was refused, not carried over");
    assert.equal(
      harness.outstanding.refusals.some((entry) => entry.endsWith(":stale-daemon-generation")),
      true,
    );
    assert.equal(
      harness.authority.inspect(HARNESS_NODE_ID).remoteGeneration,
      generationBefore + 1,
      "the re-acknowledgement carried the new incarnation without an authority transition",
    );

    // A request stamped with the old incarnation is refused, still before any daemon write.
    const stale = await harness.writeThroughFence({
      fence: harness.connector.executionFence.highestAcknowledgedFence ?? 0,
      daemonGeneration: generationBefore,
    });
    assert.equal(stale.written, false);
    assert.equal(stale.refusal, "stale-daemon-generation");
    assert.equal(harness.daemon.writeCount(), writesBefore);
  } finally {
    await harness.stop();
  }
});
