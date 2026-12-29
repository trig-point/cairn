import { TEST_OPERATOR_ACCESS } from "./helpers.mts";
import assert from "node:assert/strict";
import test from "node:test";
import type { ServerMessage } from "@cairn/contract";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { SessionKillHandler } from "../src/kill/index.ts";
import { FeedLeaseRouterController } from "../src/router/index.ts";
import type { RouterHandlerContext } from "../src/router/router.ts";
import {
  acceptClose,
  FakeKillPort,
  KILL_DEADLINE_MS,
  ManualClock,
  NODE_ID,
  rawAgent,
  ScriptedFeedSource,
  type CloseBehaviour,
} from "./kill-harness.mts";

const OWNER = "kill-owner";

type RouterFixture = Readonly<{
  consumer: FeedConsumer;
  leases: LeaseRegistry;
  controller: FeedLeaseRouterController;
  clock: ManualClock;
  port: FakeKillPort;
  killAgent(context: RouterHandlerContext, requestId: string, epoch: number): Promise<void>;
  close(): void;
}>;

function makeContext(ownerId: string, messages: ServerMessage[]): RouterHandlerContext {
  return {
    ownerId,
    inputOrigin: "operator", operatorAccess: TEST_OPERATOR_ACCESS,
    nodeIdDefault: NODE_ID,
    version: 6,
    peerCapabilities: [],
    send: (message) => messages.push(message),
    sendWithCompletion: () => Promise.resolve(),
    terminate: () => undefined,
  };
}

function createRouterFixture(behaviours: readonly CloseBehaviour[] = []): RouterFixture {
  const source = new ScriptedFeedSource(NODE_ID);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  const leases = new LeaseRegistry({ ttlMs: 60_000 });
  const clock = new ManualClock();
  const port = new FakeKillPort(behaviours, acceptClose);
  const killHandler = new SessionKillHandler({
    feed: consumer,
    leases,
    port,
    deadlineMs: KILL_DEADLINE_MS,
    clock: clock.now,
    timer: clock.schedule,
  });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    killHandler,
  });
  source.open(1);
  source.list([rawAgent("a")]);
  const dispositionTable = controller.createDispositionTable();
  const killDisposition = dispositionTable["agent.kill"];
  if (killDisposition.kind !== "handler") {
    throw new Error("agent.kill must be a handler disposition");
  }
  return {
    consumer,
    leases,
    controller,
    clock,
    port,
    killAgent: async (context, requestId, epoch) => {
      const record = consumer.lookupKillTarget(NODE_ID, "terminal-a");
      if (record?.sessionId === undefined) {
        throw new Error("the fixture agent has no session");
      }
      await killDisposition.handle({
        type: "agent.kill",
        requestId,
        nodeId: NODE_ID,
        sessionId: record.sessionId,
        agentId: "terminal-a",
        occurrenceId: record.occurrenceId,
        paneId: record.paneId,
        epoch,
      }, context);
    },
    close: () => {
      leases.disconnect(OWNER);
      controller.close();
      consumer.close();
    },
  };
}

function claim(fixture: RouterFixture): number {
  const granted = fixture.leases.claim(
    { nodeId: NODE_ID, sessionId: "session-a" },
    OWNER,
    "claim-a",
  );
  if (granted.type !== "lease.granted") {
    throw new Error("the claim was rejected");
  }
  return granted.epoch;
}

function stalledCount(messages: readonly ServerMessage[]): number {
  return messages.filter((message) => message.type === "agent.kill.stalled").length;
}

void test("a stalled report reaches the connection that asked, and only while it is open", async () => {
  // Test contract corrected because: an owner id now carries several connections at once, so a
  // second connection on the same id no longer ends the first. What must still hold is that a
  // report never reaches a connection that did not ask for the kill, and never reaches a closed
  // one, so the second connection is opened and the asking one is closed.
  // Red: resolve the report by ownerId at send time and the sibling connection receives a report
  // for a kill it never requested.
  const fixture = createRouterFixture();
  try {
    const originalMessages: ServerMessage[] = [];
    const siblingMessages: ServerMessage[] = [];
    const originalContext = makeContext(OWNER, originalMessages);
    fixture.controller.openConnection(originalContext);
    const epoch = claim(fixture);
    await fixture.killAgent(originalContext, "kill-across-contexts", epoch);
    const acknowledgedType = originalMessages.at(-1)?.type;
    assert.equal(acknowledgedType, "agent.kill.ack");

    const siblingContext = makeContext(OWNER, siblingMessages);
    fixture.controller.openConnection(siblingContext);
    fixture.controller.closeConnection(originalContext);
    fixture.clock.advance(KILL_DEADLINE_MS);

    assert.equal(stalledCount(siblingMessages), 0, "a sibling connection received another connection's report");
    assert.equal(stalledCount(originalMessages), 0, "the report was sent on a connection that has closed");
  } finally {
    fixture.close();
  }
});

void test("the same wait still reports when its own connection is the current one", async () => {
  // The control for the case above: without the replacement, exactly one report must arrive, or
  // the guard would be indistinguishable from a send that never happens.
  const fixture = createRouterFixture();
  try {
    const messages: ServerMessage[] = [];
    const context = makeContext(OWNER, messages);
    fixture.controller.openConnection(context);
    const epoch = claim(fixture);
    await fixture.killAgent(context, "kill-same-context", epoch);
    assert.equal(messages.at(-1)?.type, "agent.kill.ack");

    fixture.clock.advance(KILL_DEADLINE_MS);
    assert.equal(stalledCount(messages), 1);
    const report = messages.at(-1);
    if (report?.type !== "agent.kill.stalled") {
      assert.fail("expected a stalled report");
    }
    assert.equal(report.requestId, "kill-same-context");
    assert.equal(report.evidence, "departure-timeout");
  } finally {
    fixture.close();
  }
});
