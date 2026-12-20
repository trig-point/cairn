/**
 * F(1a) and F(11) against the landed action executor, not against a stand-in.
 *
 * Both run the real chain: `ActionExecutor` receives a wire request, hands it to a real
 * `HerdrDaemonClient`, and that client consults the fence in the same synchronous run as its socket
 * write. The daemon end is a fake socket that records every frame, so "no write reached the daemon"
 * is read off the bytes rather than off a mock nobody called.
 *
 * The admitted control runs first in each test. A zero write count proves nothing unless the same
 * harness is known to write when the fence allows it.
 */
import assert from "node:assert/strict";
import test from "node:test";
import { EventEmitter } from "node:events";
import { HerdrDaemonClient, type DaemonSocket } from "@cairn/herdr-client";
import {
  parseConnectorFrame,
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
} from "@cairn/contract/fleet";
import { ActionExecutor } from "../src/actions/executor.ts";
import { ConnectorFence } from "../src/actions/fence.ts";

const NODE_ID = "node-executor-fence";
const ACKNOWLEDGED_FENCE = 5;
const DAEMON_GENERATION = 7;
const REPLAY_HORIZON_SIZE = 1_024;

type WrittenRequest = Readonly<{ id: string; method: string }>;

type DaemonReplyController = {
  paused: boolean;
  heldReplies: Array<() => void>;
};

/** The daemon end records writes and can hold replies while the fence changes. */
class FakeDaemonSocket implements DaemonSocket {
  private readonly emitter = new EventEmitter();
  private readonly replyController: DaemonReplyController;
  public readonly written: WrittenRequest[] = [];
  public destroyed = false;

  public constructor(replyController: DaemonReplyController) {
    this.replyController = replyController;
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
    this.written.push({ id: frame.id, method: frame.method });
    // Every connection opens with the client's protocol ping, which this file does not count: a
    // request that never passed the ping would otherwise read as one the fence stopped.
    const result = frame.method === "ping"
      ? { type: "pong", version: "test", protocol: 20, capabilities: {} }
      : { type: "ok" };
    const deliverReply = (): void => {
      this.emitter.emit("data", `${JSON.stringify({ id: frame.id, result })}\n`);
    };
    if (this.replyController.paused && frame.method !== "ping") {
      this.replyController.heldReplies.push(deliverReply);
    } else {
      queueMicrotask(deliverReply);
    }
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

type Rig = Readonly<{
  executor: ActionExecutor;
  fence: ConnectorFence;
  link: { send(text: string): void };
  replies: ConnectorActionReplyFrame[];
  acknowledgements: number[];
  daemonWrites(): readonly WrittenRequest[];
  pauseDaemon(): void;
  resumeDaemon(): void;
  replaceLink(): void;
  activeLink(): { send(text: string): void };
  heldReplyCount(): number;
  releaseLatestReply(): void;
  request(overrides: Readonly<{
    requestId: string;
    fence: number;
    daemonGeneration: number;
    budgetMs?: number;
  }>): void;
}>;

function buildRig(): Rig {
  const sockets: FakeDaemonSocket[] = [];
  const replies: ConnectorActionReplyFrame[] = [];
  const acknowledgements: number[] = [];
  const replyController: DaemonReplyController = { paused: false, heldReplies: [] };
  const link = {
    send: captureReply,
  };
  let currentLink = link;
  function captureReply(text: string): void {
    const frame = parseConnectorFrame(text);
    if (frame.type === "connector.action.reply") {
      replies.push(frame);
    }
  }
  const client = new HerdrDaemonClient({
    nodeId: NODE_ID,
    stateFeedUrl: "unix:///daemon-socket",
    callDeadlineMs: 5_000,
    maxReplyFrameBytes: 65_536,
    socketFactory: () => {
      const socket = new FakeDaemonSocket(replyController);
      sockets.push(socket);
      // The client only listens for connect; a real socket from createConnection dials itself.
      queueMicrotask(() => socket.connect());
      return socket;
    },
  });
  client.setFeedGeneration(DAEMON_GENERATION);

  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client,
    maxBudgetMilliseconds: 60_000,
    maxOutstandingActions: 8,
    isCurrentLink: (candidate) => candidate === currentLink,
  });
  const fence = new ConnectorFence({
    outstanding: executor.fenceOutstandingSet,
    currentLink: () => currentLink,
    sendAck: (frame) => {
      acknowledgements.push(frame.fence);
      return true;
    },
    legId: () => "leg-1",
    onDiagnostic: () => undefined,
  });
  executor.setFence(fence);
  fence.daemonGenerationChanged(DAEMON_GENERATION);
  fence.fenceReceived(link, { type: "connector.fence", nodeId: NODE_ID, fence: ACKNOWLEDGED_FENCE });
  assert.equal(fence.highestAcknowledgedFence, ACKNOWLEDGED_FENCE, "the rig starts acknowledged");
  acknowledgements.length = 0;

  return {
    executor,
    fence,
    link,
    replies,
    acknowledgements,
    daemonWrites: () =>
      sockets.flatMap((socket) => socket.written).filter((written) => written.method !== "ping"),
    pauseDaemon: () => {
      replyController.paused = true;
    },
    resumeDaemon: () => {
      replyController.paused = false;
      const heldReplies = replyController.heldReplies.splice(0);
      for (const deliverReply of heldReplies) {
        queueMicrotask(deliverReply);
      }
    },
    replaceLink: () => {
      currentLink = { send: captureReply };
      fence.controlLinkChanged();
    },
    activeLink: () => currentLink,
    heldReplyCount: () => replyController.heldReplies.length,
    releaseLatestReply: () => {
      const reply = replyController.heldReplies.pop();
      assert.ok(reply);
      queueMicrotask(reply);
    },
    request: (overrides) => {
      const frame: ConnectorActionRequestFrame = {
        type: "connector.action.request",
        requestId: overrides.requestId,
        nodeId: NODE_ID,
        budgetMs: overrides.budgetMs ?? 5_000,
        fence: overrides.fence,
        daemonGeneration: overrides.daemonGeneration,
        action: "pane.input",
        payload: { paneId: "pane-a", text: "a write the fence decides on" },
      };
      executor.receive(frame, currentLink);
    },
  };
}

async function settle(): Promise<void> {
  for (let turn = 0; turn < 12; turn += 1) {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

void test("F(1a): a write the fence refuses never reaches the daemon (negative: an executor with no fence)", async () => {
  const rig = buildRig();

  rig.request({ requestId: "admitted", fence: ACKNOWLEDGED_FENCE, daemonGeneration: DAEMON_GENERATION });
  await settle();
  assert.deepEqual(
    rig.daemonWrites().map((written) => written.method),
    ["pane.send_text"],
    "the control: this rig does write when the fence admits",
  );

  rig.request({ requestId: "stale-fence", fence: ACKNOWLEDGED_FENCE - 1, daemonGeneration: DAEMON_GENERATION });
  rig.request({ requestId: "stale-generation", fence: ACKNOWLEDGED_FENCE, daemonGeneration: DAEMON_GENERATION + 1 });
  await settle();
  assert.deepEqual(
    rig.daemonWrites().map((written) => written.method),
    ["pane.send_text"],
    "the admitted write is still the only frame the daemon socket ever took",
  );
});

void test("F(11): a fence-refused request replies refused with the fence's own code, exactly once (negative: a refusal that falls through to a generic code)", async () => {
  const rig = buildRig();

  rig.request({ requestId: "admitted", fence: ACKNOWLEDGED_FENCE, daemonGeneration: DAEMON_GENERATION });
  await settle();
  assert.equal(rig.replies.length, 1, "the control: an admitted request replies too");
  assert.equal(rig.replies[0]?.outcome, "ok");

  rig.request({ requestId: "stale-fence", fence: ACKNOWLEDGED_FENCE - 1, daemonGeneration: DAEMON_GENERATION });
  rig.request({ requestId: "stale-generation", fence: ACKNOWLEDGED_FENCE, daemonGeneration: DAEMON_GENERATION + 1 });
  await settle();

  // Sorted by request id, because which refusal is settled first is not part of the contract.
  const refusals = rig.replies
    .filter((reply) => reply.outcome === "refused")
    .map((reply) => [reply.requestId, reply.outcome === "refused" ? reply.reason.code : undefined])
    .toSorted((left, right) => (left[0] ?? "").localeCompare(right[0] ?? ""));
  assert.deepEqual(refusals, [
    ["stale-fence", "stale-fence"],
    ["stale-generation", "stale-daemon-generation"],
  ]);
  assert.equal(rig.replies.length, 3, "three requests, three replies, none settled twice");
});

void test("C1 integration: a replaced control leg reuses ids after its outstanding set drains (negative: permanent deduplication)", async () => {
  const rig = buildRig();
  await settle();
  rig.pauseDaemon();

  rig.request({
    requestId: "replay-after-drain",
    fence: ACKNOWLEDGED_FENCE,
    daemonGeneration: DAEMON_GENERATION,
  });
  await settle();
  assert.equal(rig.executor.outstandingCount, 1);

  rig.replaceLink();
  rig.resumeDaemon();
  await settle();
  assert.equal(rig.executor.outstandingCount, 0);

  rig.request({
    requestId: "before-successor-fence",
    fence: ACKNOWLEDGED_FENCE,
    daemonGeneration: DAEMON_GENERATION,
  });
  await settle();
  assert.deepEqual(rig.replies.find((reply) => reply.requestId === "before-successor-fence"), {
    type: "connector.action.reply",
    requestId: "before-successor-fence",
    action: "pane.input",
    outcome: "refused",
    reason: { code: "stale-fence" },
  });

  rig.fence.fenceReceived(rig.activeLink(), {
    type: "connector.fence",
    nodeId: NODE_ID,
    fence: ACKNOWLEDGED_FENCE,
  });
  rig.request({
    requestId: "replay-after-drain",
    fence: ACKNOWLEDGED_FENCE,
    daemonGeneration: DAEMON_GENERATION,
  });
  await settle();

  assert.equal(
    rig.daemonWrites().filter((written) => written.method === "pane.send_text").length,
    2,
  );
  const replayReplies = rig.replies.filter((reply) => reply.requestId === "replay-after-drain");
  assert.equal(replayReplies.length, 1);
  const replayReply = replayReplies[0];
  assert.equal(replayReply?.type, "connector.action.reply");
  assert.equal(replayReply?.action, "pane.input");
  assert.equal(replayReply?.outcome, "ok");
  assert.deepEqual(replayReply?.outcome === "ok" ? replayReply.result : undefined, { accepted: true });
  assert.equal(typeof replayReply?.executionDurationMs, "number");
});

const replayModes = ["same-leg-cap", "successor-leg"] as const;

for (const replayMode of replayModes) {
  void test(`READ270 real-client ${replayMode}: an unreplied original blocks a higher fence`, async () => {
    const rig = buildRig();
    try {
      await settle();
      rig.pauseDaemon();
      rig.request({
        requestId: "original-pending",
        fence: ACKNOWLEDGED_FENCE,
        daemonGeneration: DAEMON_GENERATION,
        budgetMs: 60_000,
      });
      await settle();
      assert.equal(rig.daemonWrites().length, 1);
      assert.equal(rig.heldReplyCount(), 1);
      assert.equal(rig.executor.outstandingCount, 1);

      if (replayMode === "same-leg-cap") {
        for (let requestNumber = 0; requestNumber < REPLAY_HORIZON_SIZE; requestNumber += 1) {
          rig.request({
            requestId: `admitted-${String(requestNumber)}`,
            fence: ACKNOWLEDGED_FENCE,
            daemonGeneration: DAEMON_GENERATION,
          });
          await settle();
          assert.equal(rig.heldReplyCount(), 2);
          rig.releaseLatestReply();
          await settle();
        }
      } else {
        rig.replaceLink();
      }

      const daemonWritesBeforeReplay = rig.daemonWrites().length;
      rig.request({
        requestId: "original-pending",
        fence: ACKNOWLEDGED_FENCE,
        daemonGeneration: DAEMON_GENERATION,
        budgetMs: 60_000,
      });
      await settle();

      assert.equal(
        rig.daemonWrites().length,
        daemonWritesBeforeReplay,
        "a pending replay cannot issue a second daemon write",
      );
      assert.equal(rig.heldReplyCount(), 1, "the original daemon reply is still withheld");
      assert.equal(rig.executor.outstandingCount, 1, "the original written request remains outstanding");

      rig.fence.fenceReceived(rig.activeLink(), {
        type: "connector.fence",
        nodeId: NODE_ID,
        fence: ACKNOWLEDGED_FENCE + 1,
      });
      assert.deepEqual(rig.acknowledgements, [], "the higher fence waits for the original request");

      rig.resumeDaemon();
      await settle();
      assert.equal(rig.executor.outstandingCount, 0);
      assert.deepEqual(rig.acknowledgements, [ACKNOWLEDGED_FENCE + 1]);
    } finally {
      rig.resumeDaemon();
      await settle();
      rig.executor.stop();
    }
  });
}
