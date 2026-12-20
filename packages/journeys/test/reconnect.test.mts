#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import test from "node:test";
import { JourneyHarness } from "../support/harness.mts";
import {  WORK_CEILING_MS } from "../support/processes.mts";
import { MemberSocketGate, claim, currentLane, inventory, prompt, spawnLane, transcriptAfter } from "../support/reconnect.mts";


async function reconnectJourney(restart: boolean): Promise<void> {
  const started = performance.now();
  const harness = new JourneyHarness(AbortSignal.timeout(WORK_CEILING_MS));
  const gate = new MemberSocketGate();
  let failure: { error: unknown } | undefined;
  try {
    const plane = await harness.start({ echoPrompts: true, connectorUplink: (nodeId, address) => gate.address(nodeId, address, harness.signal) });
    await spawnLane(harness, plane.members[0]!);
    const laneB = await spawnLane(harness, plane.members[1]!);
    const before = await inventory(harness);
    assert.equal(before.length, 2, "Both members must have a lane before disconnect");
    let client = harness.client!;
    let epoch = await claim(client, laneB);
    const acknowledged = `acknowledged-${randomUUID()}`;
    const reconnected = `reconnected-${randomUUID()}`;
    const barrier = `barrier-${randomUUID()}`;
    await prompt(client, laneB, epoch, acknowledged);
    await transcriptAfter(client, laneB, acknowledged);
    const cutoff = client.messages.length;
    await gate.cut(harness.signal);
    await client.wait((message) => client.messages.indexOf(message) >= cutoff && message.type === "agent.feed.status"
      && message.nodeId === laneB.nodeId && message.status === "feed-unavailable", "B disconnect was never reported");
    if (restart) {
      await harness.restartSidecar();
      client = harness.client!;
      epoch = await claim(client, laneB);
    }
    const reconnectCutoff = client.messages.length;
    gate.resume();
    await harness.admitted();
    await client.wait((message) => client.messages.indexOf(message) >= reconnectCutoff && message.type === "agent.state"
      && message.nodeId === laneB.nodeId && message.paneId === laneB.paneId && message.sessionId === laneB.sessionId
      && message.occurrenceId !== laneB.occurrenceId, "B never published its reconnected lane");
    assert.deepEqual(await inventory(harness), before, "Reconnect must preserve the exact lane inventory");
    await prompt(client, currentLane(client, laneB), epoch, reconnected);
    await prompt(client, currentLane(client, laneB), epoch, barrier);
    const transcript = await transcriptAfter(client, laneB, barrier);
    for (const text of [acknowledged, reconnected]) {
      const receipts = transcript.items.filter((item) => item.kind === "agent" && item.text === `RECEIVED ${text}`);
      assert.equal(receipts.length, 1, `${text} must arrive exactly once after the later barrier`);
      console.log(`RECEIPT ${text} count=${receipts.length}`);
    }
    console.log(`SMOKE reconnect restart=${restart}; members=2 lanes=2 exactly-once=2`);
  } catch (error) {
    failure = { error };
  } finally {
    console.log(`RECONNECT restart=${restart} elapsed_ms=${Math.round(performance.now() - started)}`);
    console.log(harness.processes.logs.join(""));
    const failures: unknown[] = [];
    try { await gate.close(harness.processes.cleanupSignal()); } catch (error) { failures.push(error); }
    try { await harness.close(); } catch (error) { failures.push(error); }
    if (failures.length > 0) failure = { error: new AggregateError([...(failure ? [failure.error] : []), ...failures], "Reconnect cleanup failed") };
    if (harness.processes.cleanupVerified) console.log("CLEANUP verified survivors=[]");
  }
  if (failure !== undefined) throw failure.error;
  assert.equal(harness.processes.cleanupVerified, true, "Owned processes must not survive teardown");
}

void test("reconnect: a dropped member retains both lanes and delivers post-reconnect messages exactly once @regression", () => reconnectJourney(false));
void test("reconnect: a sidecar restart during a member outage retains both lanes and delivers post-reconnect messages exactly once @regression", () => reconnectJourney(true));
