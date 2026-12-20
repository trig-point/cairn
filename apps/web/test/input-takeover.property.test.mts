import assert from "node:assert/strict";
import test from "node:test";

import fc from "fast-check";

import { PROTOCOL_VERSION_MIN, LEASE_RENEW_CAPABILITY, parseClientMessage, parseServerMessage, type ClientMessage } from "@cairn/contract";

import { sendAnswerForAgent } from "../src/app/pages/agentSend.ts";
import { AnswerStateStore } from "../src/features/answer/state.ts";
import { KeyboardStateStore, NOT_SENT_NOTICE } from "../src/features/keyboard/state.ts";
import { LeaseStateStore, type LeaseKey } from "../src/features/lease/state.ts";
import { SendStateStore } from "../src/features/send/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const NODE_ID = "machine-a";
const SESSION_ID = "session-a";
const AGENT_ID = "agent-a";
const QUESTION_ID = "question-a";
const LEASE_KEY: LeaseKey = { nodeId: NODE_ID, sessionId: SESSION_ID };
const OCCURRENCE_ID = "occurrence-a";
/** A starting agent, which has a launch but no session yet. */
const STARTING_KEY: LeaseKey = { nodeId: NODE_ID, sessionId: `occurrence/${OCCURRENCE_ID}`, occurrenceId: OCCURRENCE_ID, agentId: AGENT_ID };

type InputFrame = Extract<ClientMessage, {
  type: "session.input" | "session.keys" | "occurrence.keys" | "session.prompt" | "agent.question.answer";
}>;

/** One input the sidecar wrote to the pane. */
type Delivery = Readonly<{ requestId: string; ownerId: string; epoch: number; text: string; userInput: boolean; target: string }>;
/** One time the sidecar moved the agent to a new holder, and the frame that moved it. */
type Takeover = Readonly<{ requestId: string; ownerId: string; epoch: number }>;
type Arrival = Readonly<{ tab: BrowserTab; frame: ClientMessage }>;

function frameText(frame: InputFrame): string {
  switch (frame.type) {
    case "session.prompt":
      return frame.prompt;
    case "agent.question.answer":
      return frame.answer;
    default:
      return frame.data;
  }
}

/**
 * The sidecar as the rewrite specifies it, and the only oracle. A frame with takeover moves the
 * agent to its sender when the sender does not hold it, then is delivered and answered. A frame
 * without takeover is a terminal reply: delivered only from the holder at its epoch, and refused
 * otherwise. Frames wait in arrival order until the test processes them.
 */
class FakeSidecar {
  public readonly deliveries: Delivery[] = [];
  public readonly takeovers: Takeover[] = [];
  public readonly droppedReplies: string[] = [];
  /** Each frame the sidecar ever read, so the test can tell a lost frame from one never sent. */
  public readonly received = new Set<string>();
  public holder: Readonly<{ ownerId: string; epoch: number }> | undefined;
  /** The starting agent's launch key holds separately from the session. */
  public startingHolder: Readonly<{ ownerId: string; epoch: number }> | undefined;
  private startingEpoch = 0;
  /** The owner of the last user input processed since the last restart. */
  public lastUserInputOwner: string | undefined;
  /** The next delivery fails after any takeover it made, as a pane that never echoes would. */
  public failNextDelivery = false;
  /** Whether the machine takes keys for a starting agent yet. */
  public startingKeysAccepted = true;
  private epoch = 0;
  private readonly arrivals: Arrival[] = [];
  private readonly tabs = new Set<BrowserTab>();
  private owners = 0;

  private readonly exactLeaseControls: boolean;

  public constructor(exactLeaseControls = false) {
    this.exactLeaseControls = exactLeaseControls;
  }

  public attach(tab: BrowserTab): void {
    this.tabs.add(tab);
  }

  public nextOwnerId(): string {
    this.owners += 1;
    return `owner-${String(this.owners)}`;
  }

  public receive(tab: BrowserTab, payload: string): void {
    const frame = parseClientMessage(JSON.parse(payload));
    if (frame.type === "hello") {
      tab.inbox.push({
        type: "hello.ack",
        requestId: frame.requestId,
        protocolVersion: PROTOCOL_VERSION_MIN,
        protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MIN },
        capabilities: this.exactLeaseControls ? [LEASE_RENEW_CAPABILITY] : [],
        ownerId: tab.ownerId,
        nodeId: NODE_ID,
      });
      tab.inbox.push(this.feedStatus());
      // A resumed identity hears its held leases again before anything else (CAI-2220).
      if (this.holder?.ownerId === tab.ownerId) {
        tab.inbox.push(this.grant("lease-replay", this.holder.epoch));
      }
      return;
    }
    this.arrivals.push({ tab, frame });
  }

  /** Answers every frame that has arrived, in arrival order, then hands each tab its replies. */
  public process(): void {
    for (const arrival of this.arrivals.splice(0)) {
      this.apply(arrival);
    }
    for (const tab of this.tabs) {
      tab.deliverInbox();
    }
  }

  public get idle(): boolean {
    return this.arrivals.length === 0 && [...this.tabs].every((tab) => tab.inbox.length === 0);
  }

  public acceptStartingKeys(): void {
    this.startingKeysAccepted = true;
    for (const tab of this.tabs) {
      tab.inbox.push(this.feedStatus());
    }
  }

  public grantStarting(ownerId = "owner-elsewhere"): void {
    this.startingEpoch += 1;
    this.startingHolder = { ownerId, epoch: this.startingEpoch };
    for (const tab of this.tabs) {
      tab.inbox.push(this.startingGrant("claim-elsewhere"));
    }
  }

  private feedStatus(): unknown {
    return {
      type: "agent.feed.status",
      nodeId: NODE_ID,
      status: "feed-available",
      actionCapabilities: this.startingKeysAccepted ? ["pane.keys"] : [],
    };
  }

  private startingGrant(requestId: string): unknown {
    return {
      type: "lease.granted",
      nodeId: NODE_ID,
      requestId,
      occurrenceId: OCCURRENCE_ID,
      ownerId: this.startingHolder?.ownerId,
      epoch: this.startingEpoch,
      expiresAt: "2026-10-07T12:05:00.000Z",
    };
  }

  /** A closed socket's unanswered frames die with it. */
  public dropConnection(tab: BrowserTab): void {
    const kept = this.arrivals.filter((arrival) => arrival.tab !== tab);
    this.arrivals.length = 0;
    this.arrivals.push(...kept);
    tab.inbox.length = 0;
  }

  /** A restart forgets every hold and epoch and closes every socket. */
  public restart(): void {
    this.holder = undefined;
    this.epoch = 0;
    this.startingHolder = undefined;
    this.startingEpoch = 0;
    this.lastUserInputOwner = undefined;
    this.arrivals.length = 0;
    for (const tab of this.tabs) {
      tab.inbox.length = 0;
    }
  }

  private grant(requestId: string, epoch: number): unknown {
    return {
      type: "lease.granted",
      nodeId: NODE_ID,
      requestId,
      sessionId: SESSION_ID,
      ownerId: this.holder?.ownerId,
      epoch,
      expiresAt: "2026-10-07T12:05:00.000Z",
    };
  }

  private apply({ tab, frame }: Arrival): void {
    if (frame.type === "lease.release") {
      this.applyRelease(tab, frame);
      return;
    }
    if (frame.type === "occurrence.keys") {
      this.applyStarting(tab, frame);
      return;
    }
    if (
      frame.type !== "session.input"
      && frame.type !== "session.keys"
      && frame.type !== "session.prompt"
      && frame.type !== "agent.question.answer"
    ) {
      return;
    }
    this.received.add(frame.requestId);
    const text = frameText(frame);
    if (frame.takeover !== true) {
      if (this.holder?.ownerId !== tab.ownerId || this.holder.epoch !== frame.epoch) {
        this.droppedReplies.push(text);
        tab.inbox.push(this.refusal(frame.requestId));
        return;
      }
      this.deliveries.push({ requestId: frame.requestId, ownerId: tab.ownerId, epoch: frame.epoch, text, userInput: false, target: SESSION_ID });
      tab.inbox.push(this.accepted(frame, frame.epoch));
      return;
    }
    if (this.holder?.ownerId !== tab.ownerId) {
      this.epoch += 1;
      this.holder = { ownerId: tab.ownerId, epoch: this.epoch };
      this.takeovers.push({ requestId: frame.requestId, ownerId: tab.ownerId, epoch: this.epoch });
      for (const listener of this.tabs) {
        listener.inbox.push(this.grant(frame.requestId, this.epoch));
      }
    }
    this.lastUserInputOwner = tab.ownerId;
    const epoch = this.holder?.epoch ?? this.epoch;
    if (this.failNextDelivery) {
      this.failNextDelivery = false;
      tab.inbox.push({ type: "error", requestId: frame.requestId, code: "delivery-unconfirmed", message: "the pane never showed it" });
      return;
    }
    this.deliveries.push({ requestId: frame.requestId, ownerId: tab.ownerId, epoch, text, userInput: true, target: SESSION_ID });
    tab.inbox.push(this.accepted(frame, epoch));
  }

  private applyStarting(tab: BrowserTab, frame: Extract<ClientMessage, { type: "occurrence.keys" }>): void {
    this.received.add(frame.requestId);
    const userInput = frame.takeover === true;
    if (userInput && this.startingHolder?.ownerId !== tab.ownerId) {
      this.startingEpoch += 1;
      this.startingHolder = { ownerId: tab.ownerId, epoch: this.startingEpoch };
      this.takeovers.push({ requestId: frame.requestId, ownerId: tab.ownerId, epoch: this.startingEpoch });
      for (const listener of this.tabs) {
        listener.inbox.push(this.startingGrant(frame.requestId));
      }
    } else if (!userInput && (this.startingHolder?.ownerId !== tab.ownerId || this.startingHolder.epoch !== frame.epoch)) {
      this.droppedReplies.push(frame.data);
      tab.inbox.push(this.refusal(frame.requestId));
      return;
    }
    const epoch = this.startingHolder?.epoch ?? frame.epoch;
    this.deliveries.push({ requestId: frame.requestId, ownerId: tab.ownerId, epoch, text: frame.data, userInput, target: OCCURRENCE_ID });
    tab.inbox.push({ type: "keys.accepted", requestId: frame.requestId, nodeId: NODE_ID, occurrenceId: OCCURRENCE_ID });
  }

  private applyRelease(tab: BrowserTab, frame: Extract<ClientMessage, { type: "lease.release" }>): void {
    if (!("sessionId" in frame) || frame.sessionId !== SESSION_ID || this.holder?.ownerId !== tab.ownerId || this.holder.epoch !== frame.epoch) {
      tab.inbox.push(this.refusal(frame.requestId));
      return;
    }
    this.holder = undefined;
    this.lastUserInputOwner = undefined;
    for (const listener of this.tabs) {
      listener.inbox.push({
        type: "lease.released",
        nodeId: NODE_ID,
        requestId: frame.requestId,
        sessionId: SESSION_ID,
        epoch: frame.epoch,
        reason: "released",
      });
    }
  }

  private refusal(requestId: string): unknown {
    return { type: "error", requestId, code: "no-lease", message: "another client holds this agent" };
  }

  private accepted(frame: InputFrame, epoch: number): unknown {
    switch (frame.type) {
      case "session.keys":
        return { type: "keys.accepted", requestId: frame.requestId, nodeId: NODE_ID, sessionId: SESSION_ID };
      case "agent.question.answer":
        return { type: "question.answer.accepted", requestId: frame.requestId, agentId: AGENT_ID, questionId: QUESTION_ID, outcome: "written" };
      default:
        return { type: "input.accepted", requestId: frame.requestId, sessionId: SESSION_ID, epoch };
    }
  }
}

type UserInputKind = "key" | "ime" | "paste" | "prompt" | "answer";

/** A browser tab: the real socket bridge and stores, sending the way the page's surfaces do. */
class BrowserTab {
  public readonly inbox: unknown[] = [];
  /** Each user input this tab tried to send, and whether the page let it out. */
  public readonly userInputs: { text: string; sent: boolean }[] = [];
  public readonly replies: { text: string; sent: boolean }[] = [];
  public readonly leaseStore = new LeaseStateStore();
  public readonly keyboardStore: KeyboardStateStore;
  public readonly ownerId: string;
  public readonly bridge: ReturnType<typeof createLiveFleetSocketBridge>;
  private readonly sidecar: FakeSidecar;

  public constructor(sidecar: FakeSidecar, keyboardStore = new KeyboardStateStore()) {
    this.sidecar = sidecar;
    this.keyboardStore = keyboardStore;
    this.ownerId = sidecar.nextOwnerId();
    sidecar.attach(this);
    this.bridge = createLiveFleetSocketBridge(
      new LiveFleetSource(),
      {
        sendRef: {
          current: (payload: string): boolean => {
            sidecar.receive(this, payload);
            return true;
          },
        },
        closeForReconnectRef: { current: (): void => undefined },
      },
      this.leaseStore,
      undefined,
      undefined,
      undefined,
      new SendStateStore({ now: () => "2026-10-07T12:00:00.000Z" }),
      undefined,
      undefined,
      new AnswerStateStore(),
      this.keyboardStore,
    );
    this.connect();
  }

  /** The epoch the page last heard for the agent, or 1 when it never held it. */
  private knownEpoch(): number {
    return Math.max(1, this.leaseStore.get(LEASE_KEY).epoch);
  }

  public sendUserInput(kind: UserInputKind, text: string): void {
    const epoch = this.knownEpoch();
    let sent: boolean;
    switch (kind) {
      case "key":
      case "ime":
        sent = this.bridge.sendKeys(LEASE_KEY, epoch, text);
        break;
      case "paste":
        sent = this.bridge.sendInput(LEASE_KEY, epoch, text);
        break;
      case "prompt":
        sent = this.bridge.sendPrompt(LEASE_KEY, epoch, text);
        break;
      default:
        sent = this.bridge.sendAnswer(LEASE_KEY, AGENT_ID, QUESTION_ID, epoch, text) !== null;
    }
    this.userInputs.push({ text, sent });
  }

  public sendReply(text: string): void {
    this.replies.push({ text, sent: this.bridge.sendTerminalReply(LEASE_KEY, this.knownEpoch(), text) });
  }

  public deliverInbox(): void {
    for (const message of this.inbox.splice(0)) {
      this.bridge.callbacks.onMessage({ data: JSON.stringify(parseServerMessage(message)) } as MessageEvent);
    }
  }

  /** The socket drops and redials, resuming the same identity as a reloaded page does. */
  public reconnect(): void {
    this.sidecar.dropConnection(this);
    this.bridge.callbacks.onClose({} as CloseEvent);
    this.connect();
  }

  /** The socket controller is replaced, as a token change does: disposed with no close event, then a new one opens. */
  public replaceController(): void {
    this.sidecar.dropConnection(this);
    this.bridge.callbacks.onDispose();
    this.connect();
  }

  private connect(): void {
    this.bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
    this.deliverInbox();
  }
}

type Step =
  | Readonly<{ kind: "user"; source: UserInputKind; tab: 0 | 1 }>
  | Readonly<{ kind: "reply"; tab: 0 | 1 }>
  | Readonly<{ kind: "process" }>
  | Readonly<{ kind: "reconnect"; tab: 0 | 1 }>
  | Readonly<{ kind: "restart" }>;

const tabIndex = fc.constantFrom<0 | 1>(0, 1);
const stepArbitrary: fc.Arbitrary<Step> = fc.oneof(
  fc.record({
    kind: fc.constant("user" as const),
    source: fc.constantFrom<UserInputKind>("key", "ime", "paste", "prompt", "answer"),
    tab: tabIndex,
  }),
  tabIndex.map((tab) => ({ kind: "reply" as const, tab })),
  fc.constant({ kind: "process" as const }),
  tabIndex.map((tab) => ({ kind: "reconnect" as const, tab })),
  fc.constant({ kind: "restart" as const }),
);

function runSteps(steps: readonly Step[]): Readonly<{ sidecar: FakeSidecar; tabs: readonly [BrowserTab, BrowserTab] }> {
  const sidecar = new FakeSidecar();
  const tabs = [new BrowserTab(sidecar), new BrowserTab(sidecar)] as const;
  steps.forEach((step, index) => {
    if (step.kind === "user") {
      tabs[step.tab].sendUserInput(step.source, `u${String(index)}`);
    } else if (step.kind === "reply") {
      tabs[step.tab].sendReply(`\u001b[${String(index + 1)};1R`);
    } else if (step.kind === "process") {
      sidecar.process();
    } else if (step.kind === "reconnect") {
      tabs[step.tab].reconnect();
    } else {
      sidecar.restart();
      for (const tab of tabs) tab.reconnect();
    }
  });
  for (let round = 0; round < 8 && !sidecar.idle; round += 1) sidecar.process();
  return { sidecar, tabs };
}

void test("property: user input lands or shows Not sent, no reply takes over, and the last typing tab holds", () => {
  fc.assert(fc.property(fc.array(stepArbitrary, { maxLength: 40 }), (steps) => {
    const { sidecar, tabs } = runSteps(steps);
    const delivered = (text: string): Delivery[] => sidecar.deliveries.filter((delivery) => delivery.text === text);

    // (i) Every user input is delivered once, or the page refused to send it and showed Not sent,
    // or its frame died unread with a closed socket. Nothing is delivered twice.
    for (const tab of tabs) {
      for (const input of tab.userInputs) {
        const landed = delivered(input.text);
        assert.ok(landed.length <= 1, `${input.text} delivered ${String(landed.length)} times`);
        if (!input.sent) {
          assert.equal(landed.length, 0, `${input.text} was refused by the page yet delivered`);
        }
        for (const delivery of landed) {
          assert.equal(delivery.userInput, true);
          assert.equal(delivery.ownerId, tab.ownerId, `${input.text} landed for another tab`);
        }
      }
      // A tab's own inputs land in the order it sent them.
      const order = tab.userInputs.flatMap((input) => delivered(input.text).map((delivery) => sidecar.deliveries.indexOf(delivery)));
      assert.deepEqual(order, [...order].sort((left, right) => left - right), "user input landed out of order");
    }

    // (ii) No reply ever moves the agent, and a reply lands only from the holder.
    const userRequestIds = new Set(sidecar.deliveries.filter((delivery) => delivery.userInput).map((delivery) => delivery.requestId));
    for (const takeover of sidecar.takeovers) {
      assert.ok(userRequestIds.has(takeover.requestId), `takeover ${takeover.requestId} came from a frame that was not user input`);
    }
    for (const tab of tabs) {
      for (const reply of tab.replies) {
        for (const delivery of delivered(reply.text)) {
          assert.equal(delivery.userInput, false);
          assert.equal(delivery.ownerId, tab.ownerId);
        }
      }
    }

    // (iii) After quiet, the agent is held by the last tab whose user input the sidecar processed.
    assert.equal(sidecar.holder?.ownerId, sidecar.lastUserInputOwner);
  }), { numRuns: 300 });
});

void test("a keystroke on a starting agent another tab holds takes it, and lands as occurrence keys", () => {
  const sidecar = new FakeSidecar();
  const tabs = [new BrowserTab(sidecar), new BrowserTab(sidecar)] as const;
  sidecar.process();
  assert.equal(tabs[0].bridge.sendKeys(STARTING_KEY, 1, "s"), true);
  sidecar.process();
  assert.equal(tabs[1].bridge.sendKeys(STARTING_KEY, 1, "t"), true);
  sidecar.process();
  assert.deepEqual(sidecar.deliveries.map((delivery) => [delivery.target, delivery.text, delivery.ownerId]), [
    [OCCURRENCE_ID, "s", tabs[0].ownerId],
    [OCCURRENCE_ID, "t", tabs[1].ownerId],
  ]);
  assert.equal(sidecar.startingHolder?.ownerId, tabs[1].ownerId);
  assert.equal(tabs[1].leaseStore.get(STARTING_KEY).kind, "yours");
});

function holderLine(tab: BrowserTab, key: LeaseKey = LEASE_KEY): readonly [string, string | null, number] {
  const lease = tab.leaseStore.get(key);
  return [lease.kind, lease.ownerId, lease.epoch];
}

void test("both tabs read the right holder after a restart, a takeover and a release", () => {
  const sidecar = new FakeSidecar(true);
  const tabs = [new BrowserTab(sidecar), new BrowserTab(sidecar)] as const;
  for (const [tab, text] of [[0, "a"], [1, "b"], [0, "c"]] as const) {
    tabs[tab].sendUserInput("key", text);
    sidecar.process();
  }
  assert.deepEqual(holderLine(tabs[0]), ["yours", tabs[0].ownerId, 3]);

  sidecar.restart();
  for (const tab of tabs) tab.reconnect();
  tabs[1].sendUserInput("key", "d");
  sidecar.process();
  assert.deepEqual(holderLine(tabs[1]), ["yours", tabs[1].ownerId, 1]);
  assert.deepEqual(holderLine(tabs[0]), ["held-by-someone-else", tabs[1].ownerId, 1]);

  tabs[0].sendUserInput("key", "e");
  sidecar.process();
  assert.deepEqual(holderLine(tabs[0]), ["yours", tabs[0].ownerId, 2]);
  assert.deepEqual(holderLine(tabs[1]), ["held-by-someone-else", tabs[0].ownerId, 2]);

  assert.equal(tabs[0].bridge.releaseLease(LEASE_KEY, 2), true);
  sidecar.process();
  assert.deepEqual(tabs.map((tab) => holderLine(tab)), [["unclaimed", null, 2], ["unclaimed", null, 2]]);
});

void test("input whose delivery fails after it took control shows Not sent, and the next keystroke clears it", () => {
  for (const typed of ["x", "\u0003"]) {
    const sidecar = new FakeSidecar();
    const tabs = [new BrowserTab(sidecar), new BrowserTab(sidecar)] as const;
    tabs[0].sendUserInput("key", "a");
    sidecar.process();
    sidecar.failNextDelivery = true;
    tabs[1].sendUserInput("key", typed);
    sidecar.process();
    assert.deepEqual(holderLine(tabs[1]), ["yours", tabs[1].ownerId, 2], JSON.stringify(typed));
    assert.equal(tabs[1].keyboardStore.get(LEASE_KEY), NOT_SENT_NOTICE, JSON.stringify(typed));

    tabs[1].sendUserInput("key", "y");
    sidecar.process();
    assert.equal(tabs[1].keyboardStore.get(LEASE_KEY), null, JSON.stringify(typed));
  }
});

void test("keys held for a starting agent until the machine takes them still go out after the agent changed hands", () => {
  const sidecar = new FakeSidecar();
  sidecar.startingKeysAccepted = false;
  const tabs = [new BrowserTab(sidecar), new BrowserTab(sidecar)] as const;
  assert.equal(tabs[0].bridge.sendKeys(STARTING_KEY, 1, "s"), true);
  sidecar.grantStarting();
  sidecar.process();
  assert.equal(holderLine(tabs[0], STARTING_KEY)[0], "held-by-someone-else");

  sidecar.acceptStartingKeys();
  sidecar.process();
  sidecar.process();
  assert.deepEqual(sidecar.deliveries.map((delivery) => [delivery.target, delivery.text, delivery.ownerId]), [
    [OCCURRENCE_ID, "s", tabs[0].ownerId],
  ]);
  assert.deepEqual(holderLine(tabs[0], STARTING_KEY), ["yours", tabs[0].ownerId, 2]);
  assert.equal(tabs[0].keyboardStore.get(STARTING_KEY), null);
});

void test("queued held keys cannot follow a starting agent into a newer lease", () => {
  const sidecar = new FakeSidecar(true);
  sidecar.startingKeysAccepted = false;
  const tab = new BrowserTab(sidecar);
  sidecar.grantStarting(tab.ownerId);
  sidecar.process();
  assert.equal(tab.bridge.sendKeys(STARTING_KEY, 1, "queued"), true);
  sidecar.grantStarting();
  sidecar.grantStarting(tab.ownerId);
  sidecar.process();
  assert.deepEqual(holderLine(tab, STARTING_KEY), ["yours", tab.ownerId, 3]);

  sidecar.acceptStartingKeys();
  sidecar.process();
  sidecar.process();
  assert.deepEqual(sidecar.deliveries, []);
  assert.equal(tab.keyboardStore.get(STARTING_KEY), NOT_SENT_NOTICE);
});

void test("keystrokes still unanswered when the socket closes show Not sent after the reconnect", () => {
  for (const typed of [["a", "\u0003"], ["\u0003"]]) {
    const sidecar = new FakeSidecar();
    const tabs = [new BrowserTab(sidecar), new BrowserTab(sidecar)] as const;
    for (const key of typed) {
      tabs[0].sendUserInput("key", key);
    }
    tabs[0].reconnect();
    sidecar.process();
    assert.deepEqual(sidecar.deliveries, [], JSON.stringify(typed));
    assert.equal(tabs[0].keyboardStore.get(LEASE_KEY), NOT_SENT_NOTICE, JSON.stringify(typed));
    assert.equal(tabs[0].keyboardStore.pendingCount(LEASE_KEY), 0, JSON.stringify(typed));
  }
});

void test("an answer to an agent no browser has claimed takes it and is delivered", () => {
  const sidecar = new FakeSidecar();
  const tabs = [new BrowserTab(sidecar), new BrowserTab(sidecar)] as const;
  const unclaimed = tabs[0].leaseStore.get(LEASE_KEY);
  assert.deepEqual([unclaimed.kind, unclaimed.epoch], ["unclaimed", 0]);
  const requestId = sendAnswerForAgent(
    { machine: NODE_ID, sessionId: SESSION_ID, id: AGENT_ID },
    unclaimed,
    { sendAnswer: tabs[0].bridge.sendAnswer },
    QUESTION_ID,
    "yes",
  );
  assert.notEqual(requestId, null);
  sidecar.process();
  assert.deepEqual(sidecar.deliveries.map((delivery) => [delivery.text, delivery.ownerId]), [["yes", tabs[0].ownerId]]);
  assert.deepEqual(holderLine(tabs[0]), ["yours", tabs[0].ownerId, 1]);
});

void test("a starting-agent key held past its deadline shows Not sent and never goes out", () => {
  const sidecar = new FakeSidecar();
  sidecar.startingKeysAccepted = false;
  const deadlines: (() => void)[] = [];
  const keyboardStore = new KeyboardStateStore({
    scheduleDeadline: (_delayMs, callback) => {
      deadlines.push(callback);
      return () => undefined;
    },
  });
  const tabs = [new BrowserTab(sidecar, keyboardStore), new BrowserTab(sidecar)] as const;
  assert.equal(tabs[0].bridge.sendKeys(STARTING_KEY, 1, "a"), true);
  for (const fireDeadline of deadlines.splice(0)) {
    fireDeadline();
  }
  sidecar.acceptStartingKeys();
  sidecar.process();
  sidecar.process();
  assert.deepEqual(sidecar.deliveries, []);
  assert.equal(sidecar.received.size, 0);
  assert.equal(tabs[0].keyboardStore.get(STARTING_KEY), NOT_SENT_NOTICE);
  assert.equal(tabs[0].keyboardStore.lastOutcome(STARTING_KEY)?.kind, "refused");
});
