import assert from "node:assert/strict";
import test from "node:test";
import { inspect } from "node:util";
import { CONNECTOR_PROTOCOL_VERSION } from "@cairn/contract/fleet";
import { acknowledgeFence, SPAWN_NODE_ID, spawnHarness, steppedTimers } from "./fleet-spawn-harness.mts";
import { TEST_HANG_CEILING_MILLISECONDS } from "./helpers.mts";

void test("RemoteSpawnPort rechecks the source after the start fence becomes ready", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const waiting = Promise.withResolvers<void>();
  const harness = spawnHarness(SPAWN_NODE_ID, { clock: () => 0, timer: () => { waiting.resolve(); return () => undefined; } });
  let current = true;
  const requester = { ownerId: "source", isCurrent: () => current };
  const pane = await harness.port.createPane(SPAWN_NODE_ID, "/work", requester);
  harness.authority.credentialGenerationChanged([SPAWN_NODE_ID]);
  harness.dispatcher.onDispatch = action => {
    if (action === "agent.start") harness.records.emit(harness.observation());
  };
  const start = harness.port.startAgent(SPAWN_NODE_ID, pane, {
    name: "agent-one", kind: "codex", args: [], deadlineMs: 5_000,
  }, requester);
  const rejection = assert.rejects(start, /Source disconnected/u);
  await waiting.promise;
  current = false;
  harness.authority.fenceAcknowledged(SPAWN_NODE_ID, harness.currentLeg(), {
    type: "connector.fence.ack", fence: harness.authority.inspect(SPAWN_NODE_ID).fence,
    legId: "spawn-leg", daemonGeneration: 1,
  });
  await rejection;
  assert.deepEqual(harness.dispatcher.actions, ["workspace.create"]);
  assert.equal(harness.records.observerCount(), 0);
});

const revokedPane = { workspaceId: "workspace-1", paneId: "pane-1", terminalId: "terminal-1" };

/** A port whose fence was raised and not yet acknowledged, with agent.start.attempt offered. */
function raisedFencePort() {
  const time = steppedTimers();
  const harness = spawnHarness(SPAWN_NODE_ID, { clock: time.clock, timer: time.timer, callDeadlineMs: 5_000,
    protocolFor: () => CONNECTOR_PROTOCOL_VERSION, fenceFiltersCapabilities: true });
  harness.offered.add("agent.start.attempt");
  harness.authority.credentialGenerationChanged([SPAWN_NODE_ID]);
  return { harness, time };
}

void test("a revoke acknowledged partway through its wait keeps the original deadline for a stalled revoke or occupancy read", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const stalled of ["agent.start.attempt", "pane.occupancy"] as const) {
    const { harness, time } = raisedFencePort();
    harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result: { kind: "bound", start: "revoked", pane: revokedPane } });
    harness.dispatcher.pause(stalled);
    harness.dispatcher.enforceBudget(stalled);
    const dispatched = Promise.withResolvers<string>();
    harness.dispatcher.onDispatch = action => { if (action === stalled) dispatched.resolve("dispatched"); };
    const recovered = harness.port.recoverAttempt(SPAWN_NODE_ID, "attempt");
    time.stepTo(2_000);
    acknowledgeFence(harness);
    assert.equal(await Promise.race([dispatched.promise, recovered.then(early => `recovered early: ${inspect(early)}`)]), "dispatched", stalled);
    assert.deepEqual(harness.dispatcher.deadlines.map(deadline => deadline.atMs), stalled === "pane.occupancy" ? [5_000, 5_000] : [5_000]);
    time.stepTo(5_000);
    harness.dispatcher.resume(stalled);
    const result = await recovered;
    assert.equal(result?.startRevokedAndPaneEmpty, undefined, `${stalled}: an expired read proves nothing`);
  }
});

void test("a revoke misses without waiting when agent.start.attempt is not offered or the caller opts out", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  for (const [name, offered, waitForFenceAcknowledgement] of [["not offered", false, true], ["recovery pass opt-out", true, false]] as const) {
    const { harness, time } = raisedFencePort();
    if (!offered) harness.offered.delete("agent.start.attempt");
    const recovered = harness.port.recoverAttempt(SPAWN_NODE_ID, "attempt", true, undefined, { waitForFenceAcknowledgement });
    assert.equal(time.armed(), 0, `${name}: no wait`);
    assert.equal(await recovered, undefined, name);
    assert.deepEqual(harness.dispatcher.actions, [], name);
  }
});

void test("a revoke whose fence waiter rejects is a miss with nothing sent", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { harness, time } = raisedFencePort();
  harness.authority.waitForCurrentFenceAcknowledgement = () => ({ acknowledged: Promise.reject(new Error("authority closed")),
    currentFence: () => harness.authority.inspect(SPAWN_NODE_ID).fence, cancel: () => undefined });
  assert.equal(await harness.port.recoverAttempt(SPAWN_NODE_ID, "attempt"), undefined);
  assert.deepEqual([harness.dispatcher.actions, time.armed()], [[], 0]);
});

void test("a revoke whose control leg is replaced during its fence wait is a miss", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { harness, time } = raisedFencePort();
  const recovered = harness.port.recoverAttempt(SPAWN_NODE_ID, "attempt");
  assert.equal(time.armed(), 1, "the revoke waits for the acknowledgement");
  harness.replaceLeg();
  assert.equal(await recovered, undefined);
  assert.deepEqual([harness.dispatcher.actions, time.armed()], [[], 0]);
});

void test("a read that does not revoke is sent at once while the fence is unacknowledged", { timeout: TEST_HANG_CEILING_MILLISECONDS }, async () => {
  const { harness, time } = raisedFencePort();
  const result = { kind: "bound", start: "consumed", pane: revokedPane };
  harness.dispatcher.queue("agent.start.attempt", { outcome: "ok", result });
  const recovered = harness.port.recoverAttempt(SPAWN_NODE_ID, "attempt", false);
  assert.deepEqual([harness.dispatcher.actions, time.armed()], [["agent.start.attempt"], 0], "sent in the first turn");
  assert.deepEqual((await recovered)?.outcome, result);
});
