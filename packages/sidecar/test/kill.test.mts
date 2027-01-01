import assert from "node:assert/strict";
import test from "node:test";
import {
  parseClientMessage,
  type AgentKillMessage,
} from "@cairn/contract";
import { FEED_LOST_BEFORE_KILL_WRITE, SessionKillHandler, type KillFeedView } from "../src/kill/index.ts";
import { occurrenceLeaseKey } from "../src/lease/index.ts";
import {
  claimLease,
  createKillFixture,
  goneMessages,
  KILL_DEADLINE_MS,
  killRequestFor,
  rawAgent,
  NODE_ID,
  type CloseBehaviour,
  type KillFixture,
} from "./kill-harness.mts";

const OWNER = "owner-a";
const SECOND_OWNER = "owner-b";

function killMessage(fixture: KillFixture, agentId: string, epoch: number, overrides = {}): AgentKillMessage {
  const parsed = parseClientMessage(killRequestFor(fixture.consumer, agentId, epoch, overrides));
  if (parsed.type !== "agent.kill") {
    throw new Error("expected an agent.kill message");
  }
  return parsed;
}

/** Brings a machine up with one announced, session-bearing occupant and its lease claimed. */
function withLiveAgent(options: Parameters<typeof createKillFixture>[0] = {}): {
  fixture: KillFixture;
  agentId: string;
  epoch: number;
} {
  const fixture = createKillFixture(options);
  fixture.source.open(1);
  fixture.source.list([rawAgent("a")]);
  const epoch = claimLease(fixture, "session-a", OWNER);
  return { fixture, agentId: "terminal-a", epoch };
}

function createHeldAcceptedClose(
  setRelease: (release: () => void) => void,
): CloseBehaviour {
  return async (context) => {
    const refusal = context.attemptWrite();
    if (refusal !== undefined) {
      return refusal;
    }
    await new Promise<void>((resolve) => {
      setRelease(resolve);
    });
    return { kind: "accepted" };
  };
}

function errorOf(response: { type: string }): { code: string; message: string; daemonCode?: string } {
  if (response.type !== "error") {
    throw new Error(`expected an error, got ${response.type}`);
  }
  return response as unknown as { code: string; message: string; daemonCode?: string };
}

type KillTargetValue = ReturnType<KillFeedView["lookupKillTarget"]>;
type FeedStatusValues = ReturnType<KillFeedView["getFeedStatuses"]>;

type FeedMutationOptions = Readonly<{
  targetLookupCall?: number;
  targetMutation?: (record: KillTargetValue) => KillTargetValue;
  statusMutation?: (statuses: FeedStatusValues) => FeedStatusValues;
}>;

class MutatingKillFeedView implements KillFeedView {
  readonly #inner: KillFeedView;
  readonly #options: FeedMutationOptions;
  #targetLookupCount = 0;
  #statusReadCount = 0;

  public constructor(inner: KillFeedView, options: FeedMutationOptions) {
    this.#inner = inner;
    this.#options = options;
  }

  public getFeedStatuses(): FeedStatusValues {
    const statuses = this.#inner.getFeedStatuses();
    this.#statusReadCount += 1;
    if (this.#statusReadCount === 2 && this.#options.statusMutation !== undefined) {
      return this.#options.statusMutation(statuses);
    }
    return statuses;
  }

  public feedGenerationFor(nodeId: string): number | undefined { return this.#inner.feedGenerationFor(nodeId); }

  public lookupKillTarget(nodeId: string, agentId: string): KillTargetValue {
    const record = this.#inner.lookupKillTarget(nodeId, agentId);
    this.#targetLookupCount += 1;
    const mutationCall = this.#options.targetLookupCall ?? 3;
    if (this.#targetLookupCount === mutationCall && this.#options.targetMutation !== undefined) {
      return this.#options.targetMutation(record);
    }
    return record;
  }

  public registerPendingKill(
    ...argumentsList: Parameters<KillFeedView["registerPendingKill"]>
  ): ReturnType<KillFeedView["registerPendingKill"]> {
    return this.#inner.registerPendingKill(...argumentsList);
  }
}

type TrackedKillFeed = Readonly<{
  feed: KillFeedView;
  removeCount: () => number;
  settledCount: () => number;
  cancelledCount: () => number;
}>;

function trackKillMemberships(inner: KillFeedView): TrackedKillFeed {
  let removeCount = 0;
  let settledCount = 0;
  let cancelledCount = 0;
  const feed: KillFeedView = {
    getFeedStatuses: () => inner.getFeedStatuses(),
    feedGenerationFor: nodeId => inner.feedGenerationFor(nodeId),
    lookupKillTarget: (nodeId, agentId) => inner.lookupKillTarget(nodeId, agentId),
    registerPendingKill: (...argumentsList) => {
      const [nodeId, target, memberId, handlers] = argumentsList;
      const membership = inner.registerPendingKill(nodeId, target, memberId, {
        onSettled: (settlement) => {
          settledCount += 1;
          handlers.onSettled(settlement);
        },
        onCancelled: () => {
          cancelledCount += 1;
          handlers.onCancelled();
        },
      });
      if (membership === undefined) {
        return undefined;
      }
      return {
        markWriteAttempted: () => membership.markWriteAttempted(),
        remove: () => {
          removeCount += 1;
          membership.remove();
        },
      };
    },
  };
  return {
    feed,
    removeCount: () => removeCount,
    settledCount: () => settledCount,
    cancelledCount: () => cancelledCount,
  };
}

void test("a request during feed loss is feed-unavailable rather than target-not-found", async () => {
  // Red: read the cleared record map as an absent target and this returns target-not-found,
  // telling the browser the agent is gone when the sidecar simply cannot see it.
  const { fixture, agentId, epoch } = withLiveAgent();
  try {
    const message = killMessage(fixture, agentId, epoch);
    fixture.source.close("socket closed");
    const response = await fixture.handler.handleClientMessage(message, OWNER, fixture.stalledSenderFor(OWNER));
    assert.equal(errorOf(response).code, "feed-unavailable");
    assert.equal(fixture.port.requests.length, 0);
  } finally {
    fixture.close();
  }
});

void test("a feed lost at the kill write reports the unsent close", async () => {
  const { fixture, agentId, epoch } = withLiveAgent();
  try {
    fixture.port.push(context => {
      fixture.source.close("connection lost");
      return context.attemptWrite() ?? { kind: "accepted" };
    });
    let cause: string | undefined;
    const response = await fixture.handler.handleClientMessage(killMessage(fixture, agentId, epoch), OWNER,
      fixture.stalledSenderFor(OWNER), { connection: {}, send: () => undefined, onUnconfirmed: value => { cause = value; } },
      undefined, () => fixture.consumer.getFeedStatuses().some(status => status.nodeId === NODE_ID && status.message.status === "feed-available"));
    assert.equal(errorOf(response).code, "no-lease");
    assert.equal(cause, FEED_LOST_BEFORE_KILL_WRITE);
    assert.equal(fixture.port.writeCount, 0);
  } finally { fixture.close(); }
});

void test("a feed reopened during kill capture reports the unsent close", async () => {
  const { fixture, agentId, epoch } = withLiveAgent();
  try {
    fixture.port.push(context => {
      fixture.source.close("connection lost");
      fixture.source.open(2);
      fixture.source.list([]);
      return context.attemptWrite() ?? { kind: "accepted" };
    });
    let cause: string | undefined;
    const response = await fixture.handler.handleClientMessage(killMessage(fixture, agentId, epoch), OWNER,
      fixture.stalledSenderFor(OWNER), { connection: {}, send: () => undefined, onUnconfirmed: value => { cause = value; } });
    assert.equal(errorOf(response).code, "target-not-found");
    assert.equal(cause, FEED_LOST_BEFORE_KILL_WRITE);
    assert.equal(fixture.port.writeCount, 0);
  } finally { fixture.close(); }
});

void test("a feed lost before the second kill lookup reports the unsent close", async () => {
  const { fixture, agentId, epoch } = withLiveAgent();
  try {
    const feed = new MutatingKillFeedView(fixture.consumer, { targetLookupCall: 2, targetMutation: () => {
      fixture.source.close("connection lost");
      return undefined;
    } });
    const handler = new SessionKillHandler({ feed, leases: fixture.leases, port: fixture.port, deadlineMs: KILL_DEADLINE_MS,
      clock: fixture.clock.now, timer: fixture.clock.schedule });
    let cause: string | undefined;
    const response = await handler.handleClientMessage(killMessage(fixture, agentId, epoch), OWNER, fixture.stalledSenderFor(OWNER),
      { connection: {}, send: () => undefined, onUnconfirmed: value => { cause = value; } });
    assert.equal(errorOf(response).code, "target-not-found");
    assert.equal(cause, FEED_LOST_BEFORE_KILL_WRITE);
    assert.equal(fixture.port.writeCount, 0);
  } finally { fixture.close(); }
});

void test("a feed reopened before the second kill lookup reports the unsent close", async () => {
  const { fixture, agentId, epoch } = withLiveAgent();
  try {
    const message = killMessage(fixture, agentId, epoch);
    const feed = new MutatingKillFeedView(fixture.consumer, { targetLookupCall: 2, targetMutation: () => {
      fixture.source.close("connection lost");
      fixture.source.open(2);
      fixture.source.list([]);
      return undefined;
    } });
    const handler = new SessionKillHandler({ feed, leases: fixture.leases, port: fixture.port, deadlineMs: KILL_DEADLINE_MS,
      clock: fixture.clock.now, timer: fixture.clock.schedule });
    let cause: string | undefined;
    const response = await handler.handleClientMessage(message, OWNER, fixture.stalledSenderFor(OWNER),
      { connection: {}, send: () => undefined, onUnconfirmed: value => { cause = value; } });
    assert.equal(errorOf(response).code, "target-not-found");
    assert.equal(cause, FEED_LOST_BEFORE_KILL_WRITE);
    assert.equal(fixture.port.writeCount, 0);
  } finally { fixture.close(); }
});

void test("a forged sessionId with a valid lease on another session is target-not-found", async () => {
  // Red: key the lease on the REQUEST's session and this authorizes and closes the record's
  // pane, so holding any lease anywhere on the machine kills any agent on it.
  const { fixture, agentId } = withLiveAgent();
  try {
    fixture.source.list([rawAgent("a"), rawAgent("b")]);
    const forgedEpoch = claimLease(fixture, "session-b", OWNER);
    const response = await fixture.handler.handleClientMessage(
      killMessage(fixture, agentId, forgedEpoch, { sessionId: "session-b" }), OWNER, fixture.stalledSenderFor(OWNER));
    assert.equal(errorOf(response).code, "target-not-found");
    assert.equal(fixture.port.requests.length, 0);
  } finally {
    fixture.close();
  }
});

void test("a non-holder is no-lease and a stale epoch is stale-owner, with zero writes", async () => {
  // Red: drop the authorization call and both of these close the pane for a caller who never
  // held the session.
  const { fixture, agentId, epoch } = withLiveAgent();
  try {
    const noLease = await fixture.handler.handleClientMessage(
      killMessage(fixture, agentId, epoch), SECOND_OWNER, fixture.stalledSenderFor(SECOND_OWNER));
    assert.equal(errorOf(noLease).code, "no-lease");

    const staleOwner = await fixture.handler.handleClientMessage(
      killMessage(fixture, agentId, epoch + 1), OWNER, fixture.stalledSenderFor(OWNER));
    assert.equal(errorOf(staleOwner).code, "stale-owner");
    assert.equal(fixture.port.requests.length, 0);
  } finally {
    fixture.close();
  }
});

void test("a daemon success is an accepted ack and the handler never synthesizes a departure", async () => {
  // Red: have the handler publish its own agent.gone on success and the browser buries a row
  // that the process may still occupy.
  const { fixture, agentId, epoch } = withLiveAgent();
  try {
    const response = await fixture.handler.handleClientMessage(
      killMessage(fixture, agentId, epoch), OWNER, fixture.stalledSenderFor(OWNER));
    assert.equal(response.type, "agent.kill.ack");
    if (response.type !== "agent.kill.ack") {
      assert.fail("expected an acknowledgement");
    }
    assert.equal(response.daemonResult, "accepted");
    assert.equal(response.occurrenceId, killMessage(fixture, agentId, epoch).occurrenceId);
    assert.deepEqual(goneMessages(fixture.published), []);
  } finally {
    fixture.close();
  }
});

void test("an explicit daemon error is kill-refused-by-daemon with its code and no wait", async () => {
  const refuse: CloseBehaviour = (context) =>
    context.attemptWrite() ?? {
      kind: "refused",
      daemonCode: "confirmation_required",
      message: "closing this pane would close a worktree group",
    };
  const { fixture, agentId, epoch } = withLiveAgent({ behaviours: [refuse] });
  try {
    const response = await fixture.handler.handleClientMessage(
      killMessage(fixture, agentId, epoch), OWNER, fixture.stalledSenderFor(OWNER));
    const failure = errorOf(response);
    assert.equal(failure.code, "kill-refused-by-daemon");
    assert.equal(failure.daemonCode, "confirmation_required");
    fixture.clock.advance(KILL_DEADLINE_MS * 2);
    assert.equal(fixture.stalled.length, 0);
  } finally {
    fixture.close();
  }
});

void test("a socket close after the write is an unknown ack whose wait still runs", async () => {
  // Red: treat a post-write transport failure as a refusal and a close that may well have
  // landed is reported as one that certainly did not.
  const closeAfterWrite: CloseBehaviour = (context) =>
    context.attemptWrite() ?? { kind: "failed", message: "the response socket closed" };
  const { fixture, agentId, epoch } = withLiveAgent({ behaviours: [closeAfterWrite] });
  try {
    const response = await fixture.handler.handleClientMessage(
      killMessage(fixture, agentId, epoch), OWNER, fixture.stalledSenderFor(OWNER));
    if (response.type !== "agent.kill.ack") {
      assert.fail(`expected an acknowledgement, got ${response.type}`);
    }
    assert.equal(response.daemonResult, "unknown");
    assert.equal(fixture.port.writeCount, 1);
    fixture.clock.advance(KILL_DEADLINE_MS);
    assert.equal(fixture.stalled.length, 1);
    assert.equal(fixture.stalled[0]?.message.evidence, "departure-timeout");
  } finally {
    fixture.close();
  }
});

void test("a departure during the close RPC confirms the wait and no stalled follows", async () => {
  // Red: attach the observer after the request returns and the daemon's own pane.closed, which
  // it emits before its response, arrives with nobody listening.
  let releaseClose: (() => void) | undefined;
  const slowAccept = createHeldAcceptedClose((release) => {
    releaseClose = release;
  });
  const { fixture, agentId, epoch } = withLiveAgent({ behaviours: [slowAccept] });
  try {
    const pending = fixture.handler.handleClientMessage(
      killMessage(fixture, agentId, epoch), OWNER, fixture.stalledSenderFor(OWNER));
    await Promise.resolve();
    fixture.source.closePane("pane-a");
    const departures = goneMessages(fixture.published);
    assert.equal(departures.length, 1);
    releaseClose?.();
    await pending;
    fixture.clock.advance(KILL_DEADLINE_MS * 2);
    assert.equal(fixture.stalled.length, 0);
    assert.equal(fixture.clock.armedTimerCount, 0);
  } finally {
    fixture.close();
  }
});

void test("a live feed with no departure yields exactly one departure-timeout stalled", async () => {
  // Red: never arm the timer and the request waits forever with no report. Red: drop the
  // single-report guard and every later tick sends another stalled for one request.
  const { fixture, agentId, epoch } = withLiveAgent();
  try {
    await fixture.handler.handleClientMessage(killMessage(fixture, agentId, epoch), OWNER, fixture.stalledSenderFor(OWNER));
    assert.equal(fixture.stalled.length, 0);
    fixture.clock.advance(KILL_DEADLINE_MS - 1);
    assert.equal(fixture.stalled.length, 0);
    fixture.clock.advance(1);
    assert.equal(fixture.stalled.length, 1);
    const report = fixture.stalled[0]?.message;
    assert.equal(report?.evidence, "departure-timeout");
    assert.equal(report?.waitedMs, KILL_DEADLINE_MS);
    assert.equal(report?.agentId, agentId);
    fixture.clock.advance(KILL_DEADLINE_MS * 3);
    assert.equal(fixture.stalled.length, 1);
  } finally {
    fixture.close();
  }
});

void test("each second-read fence refuses a target that changed before the write", async () => {
  const cases: readonly Readonly<{
    label: string;
    targetMutation: (record: KillTargetValue) => KillTargetValue;
  }>[] = [
    { label: "record disappeared", targetMutation: () => undefined },
    {
      label: "record became unannounced",
      targetMutation: (record) => record === undefined ? undefined : { ...record, announced: false },
    },
    {
      label: "occurrence changed",
      targetMutation: (record) => record === undefined ? undefined : { ...record, occurrenceId: "occurrence-new" },
    },
    {
      label: "pane changed",
      targetMutation: (record) => record === undefined ? undefined : { ...record, paneId: "pane-new" },
    },
    {
      label: "session changed",
      targetMutation: (record) => record === undefined ? undefined : { ...record, sessionId: "session-new" },
    },
  ];
  for (const testCase of cases) {
    const { fixture, agentId, epoch } = withLiveAgent();
    try {
      const feed = new MutatingKillFeedView(fixture.consumer, {
        targetLookupCall: 2,
        targetMutation: testCase.targetMutation,
      });
      const handler = new SessionKillHandler({
        feed,
        leases: fixture.leases,
        port: fixture.port,
        deadlineMs: KILL_DEADLINE_MS,
        clock: fixture.clock.now,
        timer: fixture.clock.schedule,
      });
      let cause: string | undefined;
      const response = await handler.handleClientMessage(
        killMessage(fixture, agentId, epoch),
        OWNER,
        fixture.stalledSenderFor(OWNER),
        { connection: {}, send: () => undefined, onUnconfirmed: value => { cause = value; } },
      );
      assert.equal(errorOf(response).code, "target-not-found", testCase.label);
      assert.equal(cause, undefined, testCase.label);
      assert.equal(fixture.port.requests.length, 0, testCase.label);
      fixture.clock.advance(KILL_DEADLINE_MS * 2);
      assert.equal(fixture.stalled.length, 0, testCase.label);
    } finally {
      fixture.close();
    }
  }
});

void test("reconnect reconciliation settles only written members and never settles one twice", () => {
  const fixture = createKillFixture();
  const tracked = trackKillMemberships(fixture.consumer);
  let writtenMemberSettlements = 0;
  let unwrittenMemberSettlements = 0;
  try {
    fixture.source.open(1);
    fixture.source.list([rawAgent("a")]);
    const record = fixture.consumer.lookupKillTarget(NODE_ID, "terminal-a");
    if (record === undefined || record.sessionId === undefined) {
      assert.fail("the fixture record was not retained");
    }
    const target = {
      agentId: "terminal-a",
      occurrenceId: record.occurrenceId,
      paneId: record.paneId,
      sessionId: record.sessionId,
      generation: record.generation,
      terminalId: record.terminalId,
    };
    const firstMembership = tracked.feed.registerPendingKill(
      NODE_ID,
      target,
      "written-member",
      { onSettled: () => { writtenMemberSettlements += 1; }, onCancelled: () => undefined },
    );
    const secondMembership = tracked.feed.registerPendingKill(
      NODE_ID,
      target,
      "unwritten-member",
      { onSettled: () => { unwrittenMemberSettlements += 1; }, onCancelled: () => undefined },
    );
    firstMembership?.markWriteAttempted();

    fixture.source.close("socket closed");
    fixture.source.open(2);
    fixture.source.list([rawAgent("a")]);
    assert.equal(tracked.settledCount(), 1);
    assert.equal(writtenMemberSettlements, 1);
    assert.equal(unwrittenMemberSettlements, 0);

    fixture.source.close("socket closed again");
    fixture.source.open(3);
    fixture.source.list([rawAgent("a")]);
    assert.equal(tracked.settledCount(), 1);
    firstMembership?.remove();
    secondMembership?.remove();
  } finally {
    fixture.close();
  }
});

/** A starting occupant: announced, sessionless, and its occurrence lease claimed by OWNER. */
function withStuckAgent(options: Parameters<typeof createKillFixture>[0] = {}): {
  fixture: KillFixture;
  agentId: string;
  occurrenceKey: string;
  epoch: number;
} {
  const fixture = createKillFixture(options);
  fixture.source.open(1);
  fixture.source.list([rawAgent("a", { agent_session: null }), rawAgent("b", { agent_session: null })]);
  const record = fixture.consumer.lookupKillTarget(NODE_ID, "terminal-a");
  assert.equal(record?.sessionId, undefined);
  assert.equal(record?.announced, true);
  const occurrenceKey = occurrenceLeaseKey(NODE_ID, record.occurrenceId).sessionId;
  const epoch = claimLease(fixture, occurrenceKey, OWNER);
  return { fixture, agentId: "terminal-a", occurrenceKey, epoch };
}

void test("a stuck agent with no session is killed under its own occurrence lease and departs", async () => {
  // Red: restore the unconditional target-has-no-session refusal and no close is ever sent.
  let releaseClose: (() => void) | undefined;
  const { fixture, agentId, occurrenceKey, epoch } = withStuckAgent({
    behaviours: [createHeldAcceptedClose((release) => {
      releaseClose = release;
    })],
  });
  try {
    const pending = fixture.handler.handleClientMessage(
      killMessage(fixture, agentId, epoch, { sessionId: occurrenceKey }), OWNER, fixture.stalledSenderFor(OWNER));
    await Promise.resolve();
    assert.equal(fixture.port.requests.length, 1);
    assert.equal(fixture.port.requests[0]?.paneId, "pane-a");
    assert.deepEqual(fixture.port.requests[0]?.caller.sessionKey, { nodeId: NODE_ID, sessionId: occurrenceKey });
    assert.equal(fixture.port.writeCount, 1);
    fixture.source.closePane("pane-a");
    releaseClose?.();
    const response = await pending;
    if (response.type !== "agent.kill.ack") {
      assert.fail(`expected an acknowledgement, got ${response.type}: ${JSON.stringify(response)}`);
    }
    assert.equal(response.daemonResult, "accepted");
    const departures = goneMessages(fixture.published);
    assert.equal(departures.length, 1);
    assert.equal(departures[0]?.message.type === "agent.gone" ? departures[0].message.agentId : undefined, agentId);
    fixture.clock.advance(KILL_DEADLINE_MS * 2);
    assert.equal(fixture.stalled.length, 0);
  } finally {
    fixture.close();
  }
});
