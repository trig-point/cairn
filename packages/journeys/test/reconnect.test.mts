#!/usr/bin/env node
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import { test } from "@playwright/test";
import { JourneyHarness } from "../support/harness.mts";
import {  WORK_CEILING_MS } from "../support/processes.mts";
import { MemberSocketGate, claim, currentLane, inventory, prompt, sendPrompt, socketRead, spawnLane, transcriptAfter } from "../support/reconnect.mts";

// A pane read gets this as its budget, and a connector refuses one over 60 s. The lease also lasts 60 s.
const GAP_PROMPT_WAIT_MS = 30_000;
// A signed-in page also reads the pane while the connector verifies prompt submission.
const RECONNECT_PROMPT_ACTION_MS = 5_000;

async function reconnectJourney(restart: boolean): Promise<void> {
  const started = performance.now();
  const harness = new JourneyHarness(AbortSignal.timeout(WORK_CEILING_MS));
  const gate = new MemberSocketGate();
  let failure: { error: unknown } | undefined;
  try {
    const plane = await harness.start({ echoPrompts: true, promptWaitMilliseconds: GAP_PROMPT_WAIT_MS,
      promptActionDeadlineMilliseconds: RECONNECT_PROMPT_ACTION_MS, connectorUplink: (nodeId, address) => gate.address(nodeId, address, harness.signal) });
    await spawnLane(harness, plane.members[0]!);
    const laneB = await spawnLane(harness, plane.members[1]!);
    const before = await inventory(harness);
    assert.equal(before.length, 2, "Both members must have a lane before disconnect");
    let client = harness.client!;
    let epoch = await claim(client, laneB);
    const acknowledged = `acknowledged-${randomUUID()}`;
    const gap = `gap-${randomUUID()}`;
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
    // The restarted sidecar never knew the lane's old occurrence, so that prompt names only the session.
    const gapAccepted = sendPrompt(client, restart ? { nodeId: laneB.nodeId, sessionId: laneB.sessionId } : laneB, epoch, gap);
    await socketRead(client, plane.members[0]!);
    const reconnectCutoff = client.messages.length;
    gate.resume();
    await harness.admitted();
    await client.wait((message) => client.messages.indexOf(message) >= reconnectCutoff && message.type === "agent.state"
      && message.nodeId === laneB.nodeId && message.paneId === laneB.paneId && message.sessionId === laneB.sessionId
      && message.occurrenceId !== laneB.occurrenceId, "B never published its reconnected lane");
    assert.deepEqual(await inventory(harness), before, "Reconnect must preserve the exact lane inventory");
    await gapAccepted();
    await prompt(client, currentLane(client, laneB), epoch, reconnected);
    await prompt(client, currentLane(client, laneB), epoch, barrier);
    const transcript = await transcriptAfter(client, laneB, barrier);
    for (const text of [acknowledged, gap, reconnected]) {
      const receipts = transcript.items.filter((item) => item.kind === "agent" && item.text === `RECEIVED ${text}`);
      assert.equal(receipts.length, 1, `${text} must arrive exactly once after the later barrier`);
      console.log(`RECEIPT ${text} count=${receipts.length}`);
    }
    console.log(`SMOKE reconnect restart=${restart}; members=2 lanes=2 exactly-once=3`);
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
