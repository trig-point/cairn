import assert from "node:assert/strict";
import test from "node:test";
import { parseClientMessage, type AgentKillMessage } from "@cairn/contract";
import type { AgentFeedMessage } from "../src/feed/index.ts";
import {
  claimLease,
  createKillFixture,
  goneMessages,
  killRequestFor,
  rawAgent,
  NODE_ID,
  type KillFixture,
} from "./kill-harness.mts";

const OWNER = "owner-a";

function killMessage(fixture: KillFixture, agentId: string, epoch: number): AgentKillMessage {
  const parsed = parseClientMessage(killRequestFor(fixture.consumer, agentId, epoch));
  if (parsed.type !== "agent.kill") {
    throw new Error("expected an agent.kill message");
  }
  return parsed;
}

/** Kills terminal-a, then drops the feed, so only the decision table can settle the request. */
async function killThenResetFeed(): Promise<{
  fixture: KillFixture;
  originalOccurrenceId: string;
}> {
  const fixture = createKillFixture();
  try {
    fixture.source.open(1);
    fixture.source.list([rawAgent("a")]);
    const epoch = claimLease(fixture, "session-a", OWNER);
    const message = killMessage(fixture, "terminal-a", epoch);
    const response = await fixture.handler.handleClientMessage(message, OWNER, fixture.stalledSenderFor(OWNER));
    assert.equal(response.type, "agent.kill.ack");
    fixture.source.close("socket closed");
    fixture.source.open(2);
    return { fixture, originalOccurrenceId: message.occurrenceId };
  } catch (error: unknown) {
    fixture.close();
    throw error;
  }
}

function departureOccurrences(published: readonly AgentFeedMessage[]): string[] {
  return goneMessages(published).map((entry) =>
    entry.message.type === "agent.gone" ? entry.message.occurrenceId : "");
}


void test("opening a recovered feed without a completed roster does not settle a pending kill", async () => {
  const { fixture, originalOccurrenceId } = await killThenResetFeed();
  try {
    assert.deepEqual(departureOccurrences(fixture.published), []);
    assert.equal(fixture.stalled.length, 0);
    fixture.source.list([]);
    assert.deepEqual(departureOccurrences(fixture.published), [originalOccurrenceId]);
    assert.equal(fixture.stalled.length, 0);
  } finally {
    fixture.close();
  }
});

void test("row A: the original terminal on the same session stalls and buries nothing", async () => {
  // Mutation: run the absence branch first, so a re-minted occurrence id reads as death. This
  // case must fail under it, because after a reset EVERY live occupant carries a new id, and
  // the process the kill targeted may be the very one still running here.
  const { fixture, originalOccurrenceId } = await killThenResetFeed();
  try {
    fixture.source.list([rawAgent("a")]);
    assert.deepEqual(departureOccurrences(fixture.published), []);
    assert.equal(fixture.stalled.length, 1);
    assert.equal(fixture.stalled[0]?.message.evidence, "post-reset-occupant");
    // The report names the launch the caller asked about, not the occupant now on the terminal.
    assert.equal(fixture.stalled[0]?.message.occurrenceId, originalOccurrenceId);
    const reminted = fixture.consumer.lookupKillTarget(NODE_ID, "terminal-a");
    assert.notEqual(reminted?.occurrenceId, originalOccurrenceId);
  } finally {
    fixture.close();
  }
});

void test("row A: a launch without a session, still in its pane, stalls and buries nothing", () => {
  const fixture = createKillFixture();
  try {
    const sessionless = rawAgent("a", { agent_session: null });
    fixture.source.open(1);
    fixture.source.list([sessionless]);
    const target = fixture.consumer.lookupKillTarget(NODE_ID, "terminal-a")!;
    const settled: unknown[] = [];
    fixture.consumer.registerPendingKill(NODE_ID, { agentId: "terminal-a", terminalId: target.terminalId, paneId: target.paneId,
      occurrenceId: target.occurrenceId, sessionId: undefined, generation: target.generation, agentStatus: target.agentStatus }, "member",
    { onSettled: (settlement) => settled.push(settlement), onCancelled: () => undefined })?.markWriteAttempted();
    fixture.source.close("socket closed");
    fixture.source.open(2);
    fixture.source.list([sessionless]);
    assert.deepEqual(settled, [{ kind: "stalled", evidence: "post-reset-occupant" }]);
    assert.deepEqual(departureOccurrences(fixture.published), []);
  } finally {
    fixture.close();
  }
});

void test("row D: an empty completed roster publishes one departure and no stalled", async () => {
  const { fixture, originalOccurrenceId } = await killThenResetFeed();
  try {
    const page: AgentFeedMessage[] = [];
    fixture.consumer.subscribe(frame => page.push(frame), { browserDisplay: true });
    assert.equal(fixture.port.writeCount, 1);
    assert.equal(page[0]?.message.type, "agent.state");
    assert.equal(page[0].message.occurrenceId, originalOccurrenceId);
    assert.deepEqual(departureOccurrences(page), []);
    fixture.source.close("recovery failed");
    fixture.source.open(3);
    fixture.source.list([]);
    assert.deepEqual(departureOccurrences(fixture.published), [originalOccurrenceId]);
    assert.equal(fixture.stalled.length, 0);
    // A second list must not repeat the departure: the entry settled and was released.
    fixture.source.list([]);
    assert.deepEqual(departureOccurrences(fixture.published), [originalOccurrenceId]);
    assert.deepEqual(departureOccurrences(page), [originalOccurrenceId]);
  } finally {
    fixture.close();
  }
});
