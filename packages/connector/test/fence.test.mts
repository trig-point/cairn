/**
 * `ConnectorFence`'s own rules, driven in the connector package against the module's source.
 *
 * The cross-boundary controls in the sidecar reach this class through `@cairn/connector`, which
 * resolves to dist, so they cannot be the binding a mutation campaign runs against: a mutant with no
 * rebuild would read green there. These import `../src/actions/fence.ts` directly, so a mutant of
 * that file is visible with no build step at all.
 */
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import { HerdrDaemonClient, type DaemonSocket } from "@cairn/herdr-client";
import {
  parseConnectorFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
} from "@cairn/contract/fleet";
import { ActionExecutor } from "../src/actions/executor.ts";
import { ConnectorFence, type FenceOutstandingSet } from "../src/actions/fence.ts";

type Ack = Readonly<{
  type: "connector.fence.ack";
  fence: number;
  daemonGeneration: number;
  legId: string;
}>;

type QueuedDaemonSocketControl = {
  holdConnect: boolean;
  pendingConnections: Array<() => void>;
  writes: string[];
};

class QueuedDaemonSocket implements DaemonSocket {
  private readonly emitter = new EventEmitter();
  private readonly control: QueuedDaemonSocketControl;
  public destroyed = false;

  public constructor(control: QueuedDaemonSocketControl) {
    this.control = control;
  }

  public connect(): this {
    this.emitter.emit("connect");
    return this;
  }

  public setEncoding(): this {
    return this;
  }

  public write(text: string): boolean {
    const frame = JSON.parse(text) as Readonly<{ id: string; method: string }>;
    this.control.writes.push(frame.method);
    const result = frame.method === "ping"
      ? { type: "pong", version: "test", protocol: 20, capabilities: {} }
      : { type: "ok" };
    queueMicrotask(() => {
      this.emitter.emit("data", `${JSON.stringify({ id: frame.id, result })}\n`);
    });
    return true;
  }

  public on(event: string, listener: (...args: never[]) => void): this {
    this.emitter.on(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public once(event: string, listener: (...args: never[]) => void): this {
    this.emitter.once(event, listener as (...args: unknown[]) => void);
    return this;
  }

  public removeAllListeners(): this {
    this.emitter.removeAllListeners();
    return this;
  }

  public end(): this {
    return this;
  }

  public destroy(): this {
    this.destroyed = true;
    return this;
  }
}

type AcknowledgedFenceWorld = Readonly<{
  state: { hasLower: boolean };
  fence: ConnectorFence;
  acks: Ack[];
  link: object;
}>;

function acknowledgedFenceWorld(): AcknowledgedFenceWorld {
  const state = { hasLower: false };
  const link = {};
  const acks: Ack[] = [];
  const fence = new ConnectorFence({
    outstanding: {
      hasEntryBelow: () => state.hasLower,
      hasEntryFromPreviousIncarnation: () => false,
      isEmpty: () => !state.hasLower,
      refuseUnissued: () => 0,
    },
    currentLink: () => link,
    sendAck: (frame) => {
      acks.push({
        type: frame.type,
        fence: frame.fence,
        daemonGeneration: frame.daemonGeneration,
        legId: frame.legId,
      });
      return true;
    },
    legId: () => "leg-1",
  });
  fence.daemonGenerationChanged(7);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 5 });
  assert.equal(acks.length, 1);
  acks.length = 0;
  return { state, fence, acks, link };
}

function actionRequest(requestId: string, fence: number): ConnectorActionRequestFrame {
  return {
    type: "connector.action.request",
    requestId,
    nodeId: "fence-test-node",
    budgetMs: 5_000,
    fence,
    daemonGeneration: 7,
    action: "pane.input",
    payload: { paneId: "pane", text: "queued" },
  };
}

async function flushTurns(): Promise<void> {
  for (let turnNumber = 0; turnNumber < 8; turnNumber += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

function outstandingOf(entries: Array<{ fence: number; issued: boolean }>): FenceOutstandingSet & {
  entries: Array<{ fence: number; issued: boolean }>;
  refusals: string[];
} {
  const refusals: string[] = [];
  return {
    entries,
    refusals,
    hasEntryBelow: (fence) => entries.some((entry) => entry.fence < fence),
    hasEntryFromPreviousIncarnation: () => false,
    isEmpty: () => entries.length === 0,
    refuseUnissued: (fence, kind) => {
      let refused = 0;
      for (let index = entries.length - 1; index >= 0; index -= 1) {
        const entry = entries[index];
        if (entry !== undefined && !entry.issued && entry.fence < fence) {
          entries.splice(index, 1);
          refusals.push(kind);
          refused += 1;
        }
      }
      return refused;
    },
  };
}

function fenceOver(
  outstanding: FenceOutstandingSet,
  link: object = {},
  currentLink: () => object | undefined = () => link,
): Readonly<{ fence: ConnectorFence; acks: Ack[]; diagnostics: string[]; link: object }> {
  const acks: Ack[] = [];
  const diagnostics: string[] = [];
  const fence = new ConnectorFence({
    outstanding,
    currentLink,
    sendAck: (frame) => {
      acks.push({
        type: frame.type,
        fence: frame.fence,
        daemonGeneration: frame.daemonGeneration,
        legId: frame.legId,
      });
      return true;
    },
    legId: () => "leg-1",
    onDiagnostic: (message) => diagnostics.push(message),
  });
  return { fence, acks, diagnostics, link };
}

void test("nothing is acknowledged before a fence arrives, and a hello only records an announcement", () => {
  const { fence, acks } = fenceOver(outstandingOf([]));
  fence.daemonGenerationChanged(1);
  fence.helloAckReceived(7);

  assert.equal(fence.announcedFence, 7);
  assert.equal(fence.highestAcknowledgedFence, undefined, "a hello is not an acknowledgement");
  assert.deepEqual(acks, []);
  assert.equal(fence.admit({ fence: 7, daemonGeneration: 1 }, {}).kind, "stale-fence");
});

void test("a raise waits for entries below it to drain, then acknowledges once", () => {
  const outstanding = outstandingOf([{ fence: 1, issued: true }]);
  const { fence, acks, link } = fenceOver(outstanding);
  fence.daemonGenerationChanged(1);

  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 2 });
  assert.deepEqual(acks, [], "an entry below the raise blocks the acknowledgement");
  assert.equal(fence.pendingRaiseFence, 2);
  assert.equal(fence.readyFence, undefined);

  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 3 });
  assert.deepEqual(acks, [], "a newer raise supersedes rather than acknowledging the older one");

  outstanding.entries.length = 0;
  fence.outstandingChanged();
  assert.deepEqual(
    acks.map((ack: Ack) => ack.fence),
    [3],
    "one acknowledgement, for the highest value",
  );
  assert.equal(fence.highestAcknowledgedFence, 3);
  assert.equal(fence.readyFence, 3);
});

void test("a fence below the highest already acknowledged is ignored", () => {
  const { fence, acks, link } = fenceOver(outstandingOf([]));
  fence.daemonGenerationChanged(1);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 5 });
  assert.deepEqual(acks.map((ack: Ack) => ack.fence), [5]);

  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 4 });
  assert.deepEqual(acks.map((ack: Ack) => ack.fence), [5], "the older value was not acknowledged again");
});

void test("the same fence value arriving again is acknowledged again (negative: an equal value treated as already below)", () => {
  // A same-value fence is legal input once this side is already enforcing that value. The advance
  // happens before the send, so a refused acknowledgement leaves the value enforced here and
  // unconfirmed upstream, and the sidecar's authority waits on an acknowledgement it never got.
  const attempts: number[] = [];
  const deliveries: number[] = [];
  let accepts = false;
  let currentLink: object = {};
  const fence = new ConnectorFence({
    outstanding: outstandingOf([]),
    currentLink: () => currentLink,
    sendAck: (frame) => {
      attempts.push(frame.fence);
      if (!accepts) {
        return false;
      }
      deliveries.push(frame.fence);
      return true;
    },
    legId: () => "leg-1",
  });

  fence.daemonGenerationChanged(1);
  fence.fenceReceived(currentLink, { type: "connector.fence", nodeId: "n", fence: 5 });
  assert.deepEqual(attempts, [5], "the first acknowledgement was attempted");
  assert.deepEqual(deliveries, [], "and the transport refused it");
  assert.equal(fence.highestAcknowledgedFence, 5, "enforced here, unconfirmed upstream");

  accepts = true;
  fence.fenceReceived(currentLink, { type: "connector.fence", nodeId: "n", fence: 5 });
  assert.deepEqual(attempts, [5, 5], "the repeat of the same value is another chance to acknowledge");
  assert.deepEqual(deliveries, [5], "and this one was taken");

  // The successor leg asks again on its own link, which is the other way the same value returns.
  currentLink = {};
  fence.controlLinkChanged();
  fence.fenceReceived(currentLink, { type: "connector.fence", nodeId: "n", fence: 5 });
  assert.deepEqual(deliveries, [5, 5], "the new current link is acknowledged at the same value");
});

void test("a fence on a link that is not current is ignored", () => {
  const { fence, acks } = fenceOver(outstandingOf([]));
  fence.daemonGenerationChanged(1);
  fence.fenceReceived({}, { type: "connector.fence", nodeId: "n", fence: 2 });
  assert.deepEqual(acks, [], "a superseded link cannot raise this fence");
});

void test("admit refuses an older fence, a foreign incarnation and a stale link, in that order", () => {
  const { fence, link } = fenceOver(outstandingOf([]));
  fence.daemonGenerationChanged(4);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 9 });

  assert.equal(fence.admit({ fence: 8, daemonGeneration: 4 }, link).kind, "stale-fence");
  assert.equal(fence.admit({ fence: 9, daemonGeneration: 3 }, link).kind, "stale-daemon-generation");
  assert.equal(fence.admit({ fence: 9, daemonGeneration: 4 }, {}).kind, "stale-leg");
  assert.equal(fence.admit({ fence: 9, daemonGeneration: 4 }, link).kind, "ok");
  assert.equal(fence.admit({ fence: 10, daemonGeneration: 4 }, link).kind, "ok", "a newer fence passes");
});

void test("an incarnation change refuses every unissued entry and re-acknowledges once the set drains", () => {
  // Below the raise, not at it: an entry at the raise's own value never blocked it.
  const outstanding = outstandingOf([{ fence: 1, issued: false }, { fence: 1, issued: true }]);
  const { fence, acks, link } = fenceOver(outstanding);
  fence.daemonGenerationChanged(1);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 2 });
  assert.deepEqual(acks, [], "an unissued entry below the raise blocks it");

  fence.daemonGenerationChanged(2);
  assert.deepEqual(outstanding.refusals, ["stale-daemon-generation"], "only the unissued one went");
  assert.equal(outstanding.entries.length, 1, "the issued write was left alone");

  outstanding.entries.length = 0;
  fence.outstandingChanged();
  assert.deepEqual(
    acks.map((ack: Ack) => ({ fence: ack.fence, daemonGeneration: ack.daemonGeneration })),
    [{ fence: 2, daemonGeneration: 2 }],
    "the acknowledgement carries the new incarnation",
  );
});

void test("a rebased fence does not admit until the current link carries a real raise", () => {
  const currentLink: object = {};
  const { fence } = fenceOver(outstandingOf([]), currentLink, () => currentLink);
  fence.daemonGenerationChanged(1);
  fence.helloAckReceived(8, "sidecar-a");

  assert.equal(fence.admit({ fence: 8, daemonGeneration: 1 }, currentLink).kind, "stale-fence");
  assert.equal(fence.readyFence, undefined);

  fence.fenceReceived(currentLink, { type: "connector.fence", nodeId: "n", fence: 8 });
  assert.equal(fence.admit({ fence: 8, daemonGeneration: 1 }, currentLink).kind, "ok");
  assert.equal(fence.readyFence, 8);

  fence.controlLinkChanged();
  assert.equal(fence.admit({ fence: 8, daemonGeneration: 1 }, currentLink).kind, "stale-fence");
  assert.equal(fence.readyFence, undefined);
});

void test("C2: a lower fence from the same sidecar incarnation stays stale (negative: rebasing every hello acknowledgement)", () => {
  let currentLink: object = {};
  const { fence, acks } = fenceOver(outstandingOf([]), currentLink, () => currentLink);
  fence.daemonGenerationChanged(1);
  fence.helloAckReceived(8, "sidecar-a");
  fence.fenceReceived(currentLink, { type: "connector.fence", nodeId: "n", fence: 8 });

  currentLink = {};
  fence.controlLinkChanged();
  fence.helloAckReceived(7, "sidecar-a");
  fence.fenceReceived(currentLink, { type: "connector.fence", nodeId: "n", fence: 7 });

  assert.equal(fence.highestAcknowledgedFence, 8);
  assert.deepEqual(acks.map((ack: Ack) => ack.fence), [8]);
});

void test("C3: a hello acknowledgement without incarnation does not rebase the fence (negative: treating mixed-version peers as restarts)", () => {
  let currentLink: object = {};
  const { fence, acks } = fenceOver(outstandingOf([]), currentLink, () => currentLink);
  fence.daemonGenerationChanged(1);
  fence.helloAckReceived(8, "sidecar-a");
  fence.fenceReceived(currentLink, { type: "connector.fence", nodeId: "n", fence: 8 });

  currentLink = {};
  fence.controlLinkChanged();
  fence.helloAckReceived(0);
  fence.fenceReceived(currentLink, { type: "connector.fence", nodeId: "n", fence: 1 });

  assert.equal(fence.highestAcknowledgedFence, 8);
  assert.deepEqual(acks.map((ack: Ack) => ack.fence), [8]);
});

void test("C4: a replayed old sidecar hello acknowledgement cannot lower the current link fence (negative: rebasing duplicate hello acknowledgements)", () => {
  let currentLink: object = {};
  const { fence, acks } = fenceOver(outstandingOf([]), currentLink, () => currentLink);
  fence.daemonGenerationChanged(1);
  fence.helloAckReceived(8, "sidecar-a");
  fence.fenceReceived(currentLink, { type: "connector.fence", nodeId: "n", fence: 8 });

  currentLink = {};
  fence.controlLinkChanged();
  fence.helloAckReceived(0, "sidecar-b");
  fence.fenceReceived(currentLink, { type: "connector.fence", nodeId: "n", fence: 1 });
  fence.helloAckReceived(8, "sidecar-a");

  assert.equal(fence.highestAcknowledgedFence, 1);
  assert.deepEqual(acks.map((ack: Ack) => ack.fence), [8, 1]);
});

void test("no acknowledgement goes out while the incarnation is unknown", () => {
  const { fence, acks, link } = fenceOver(outstandingOf([]));
  fence.daemonGenerationChanged(undefined);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 2 });
  assert.deepEqual(acks, [], "between a daemon loss and the next open there is nothing to stamp");
  assert.equal(fence.highestAcknowledgedFence, undefined);

  fence.daemonGenerationChanged(3);
  assert.deepEqual(acks.map((ack: Ack) => ack.fence), [2], "and it goes as soon as one is known");
});

void test("a control link change drops the pending raise, so the successor's own raise is what counts", () => {
  const outstanding = outstandingOf([{ fence: 1, issued: true }]);
  const { fence, acks, link } = fenceOver(outstanding);
  fence.daemonGenerationChanged(1);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 2 });
  assert.equal(fence.pendingRaiseFence, 2);

  fence.controlLinkChanged();
  assert.equal(fence.pendingRaiseFence, undefined);
  outstanding.entries.length = 0;
  fence.outstandingChanged();
  assert.deepEqual(acks, [], "a raise the old link carried is not acknowledged on the new one");
});

void test("a refused higher acknowledgement is retried after an earlier acknowledgement in the same generation", () => {
  const attempts: number[] = [];
  const deliveries: number[] = [];
  let accepts = true;
  const link = {};
  const fence = new ConnectorFence({
    outstanding: outstandingOf([]),
    currentLink: () => link,
    sendAck: (frame) => {
      attempts.push(frame.fence);
      if (!accepts) {
        return false;
      }
      deliveries.push(frame.fence);
      return true;
    },
    legId: () => "leg-1",
  });

  fence.daemonGenerationChanged(7);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 5 });
  assert.deepEqual(deliveries, [5]);
  attempts.length = 0;
  deliveries.length = 0;

  accepts = false;
  fence.fenceReceived(link, { type: "connector.fence", nodeId: "n", fence: 6 });
  assert.deepEqual(attempts, [6]);
  assert.deepEqual(deliveries, []);

  accepts = true;
  fence.outstandingChanged();
  assert.deepEqual(attempts, [6, 6]);
  assert.deepEqual(deliveries, [6]);
});

void test("a new daemon generation re-acknowledges the highest fence", () => {
  const world = acknowledgedFenceWorld();

  world.fence.daemonGenerationChanged(8);
  assert.deepEqual(
    world.acks.map((frame) => [frame.fence, frame.daemonGeneration]),
    [[5, 8]],
  );
});

void test("an unknown daemon generation never receives a re-acknowledgement", () => {
  const world = acknowledgedFenceWorld();

  world.fence.daemonGenerationChanged(undefined);
  assert.deepEqual(world.acks, []);
});

void test("a pending raise suppresses the prior fence on a daemon generation change", () => {
  const world = acknowledgedFenceWorld();
  world.state.hasLower = true;

  world.fence.fenceReceived(world.link, { type: "connector.fence", nodeId: "n", fence: 6 });
  world.fence.daemonGenerationChanged(8);
  assert.deepEqual(world.acks, []);
});

void test("a generation acknowledgement waits for an issued entry", () => {
  const world = acknowledgedFenceWorld();
  world.state.hasLower = true;

  world.fence.daemonGenerationChanged(8);
  assert.deepEqual(world.acks, []);

  world.state.hasLower = false;
  world.fence.outstandingChanged();
  const acknowledgements: Ack[] = world.acks;
  assert.deepEqual(
    acknowledgements.map(
      (frame): readonly [number, number] => [frame.fence, frame.daemonGeneration],
    ),
    [[5, 8]],
  );
});

void test("a genuinely unissued request queued before connection is refused as stale-fence on a raise", async () => {
  const control: QueuedDaemonSocketControl = {
    holdConnect: false,
    pendingConnections: [],
    writes: [],
  };
  const daemonClient = new HerdrDaemonClient({
    nodeId: "fence-test-node",
    stateFeedUrl: "unix:///fence-test",
    callDeadlineMs: 5_000,
    maxReplyFrameBytes: 65_536,
    socketFactory: () => {
      const socket = new QueuedDaemonSocket(control);
      if (control.holdConnect) {
        control.pendingConnections.push(() => socket.connect());
      } else {
        queueMicrotask(() => socket.connect());
      }
      return socket;
    },
  });
  daemonClient.setFeedGeneration(7);
  const replies: ConnectorActionReplyFrame[] = [];
  const acknowledgements: number[] = [];
  const link = {
    send: (text: string): void => {
      const frame = parseConnectorFrame(text);
      if (frame.type === "connector.action.reply") {
        replies.push(frame);
      }
    },
  };
  const executor = new ActionExecutor({
    nodeId: "fence-test-node",
    client: daemonClient,
    maxBudgetMilliseconds: 60_000,
    maxOutstandingActions: 8,
    isCurrentLink: (candidate) => candidate === link,
  });
  const fence = new ConnectorFence({
    outstanding: executor.fenceOutstandingSet,
    currentLink: () => link,
    sendAck: (frame) => {
      acknowledgements.push(frame.fence);
      return true;
    },
    legId: () => "leg-1",
  });
  executor.setFence(fence);
  fence.daemonGenerationChanged(7);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: "fence-test-node", fence: 5 });
  acknowledgements.length = 0;

  executor.receive(actionRequest("warm", 5), link);
  await flushTurns();
  assert.deepEqual(control.writes, ["ping", "pane.send_text"]);
  assert.equal(replies.length, 1);

  control.holdConnect = true;
  executor.receive(actionRequest("queued", 5), link);
  await flushTurns();
  assert.equal(control.pendingConnections.length, 1);
  assert.equal(executor.outstandingCount, 1);

  fence.daemonGenerationChanged(7);
  assert.equal(executor.outstandingCount, 1);
  assert.equal(replies.length, 1);

  fence.fenceReceived(link, { type: "connector.fence", nodeId: "fence-test-node", fence: 6 });
  assert.equal(executor.outstandingCount, 0);
  const refusal = replies.at(-1);
  assert.ok(refusal !== undefined);
  assert.equal(refusal.outcome, "refused");
  if (refusal.outcome === "refused") {
    assert.equal(refusal.reason.code, "stale-fence");
  }
  assert.deepEqual(acknowledgements, [6]);

  for (const connect of control.pendingConnections.splice(0)) {
    connect();
  }
  await flushTurns();
  assert.deepEqual(control.writes, ["ping", "pane.send_text"]);
});
