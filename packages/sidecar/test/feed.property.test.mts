import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { parseServerMessage } from "@cairn/contract";
import {
  FeedConsumer,
  type AgentFeedMessage,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type RawAgentSnapshot,
  type RawFeedEvent,
} from "../src/feed/index.ts";

class PropertyFeedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  private eventListener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;
  private retainedEventListener: FeedEventListener | undefined;

  public constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.eventListener = listener;
    this.lifecycle = lifecycle;
    this.retainedEventListener = listener;
    return () => {
      this.eventListener = undefined;
      this.lifecycle = undefined;
    };
  }

  public open(): void {
    this.requireLifecycle().open();
  }

  public close(): void {
    this.requireLifecycle().closed("property connection drop");
  }

  public fail(): void {
    this.requireLifecycle().error(new Error("property feed error"));
  }

  public emit(event: RawFeedEvent): void {
    const listener = this.eventListener;
    if (listener === undefined) {
      throw new Error(`${this.nodeId} has no listener`);
    }
    listener(event);
  }

  public emitLate(event: RawFeedEvent): void {
    const listener = this.retainedEventListener;
    if (listener === undefined) {
      throw new Error(`${this.nodeId} has no retained listener`);
    }
    listener(event);
  }

  private requireLifecycle(): FeedSourceLifecycle {
    if (this.lifecycle === undefined) {
      throw new Error(`${this.nodeId} has no lifecycle`);
    }
    return this.lifecycle;
  }
}

type PropertyOperation = Readonly<{
  machineIndex: number;
  action: "snapshot" | "open" | "close" | "error" | "late-event" | "subscribe";
}>;

type ExpectedMachineState = {
  available: boolean;
  hasAgent: boolean;
};

type StateFeedMessage = Extract<AgentFeedMessage, { message: { type: "agent.state" } }>;
type StatusFeedMessage = Extract<AgentFeedMessage, { message: { type: "agent.feed.status" } }>;

type PropertyAgentStatus = "idle" | "working" | "blocked" | "done" | "unknown";

const propertyInitialSessionId = "property-session-0";

function propertyAgent(
  machineIndex: number,
  overrides: Partial<RawAgentSnapshot> = {},
): RawAgentSnapshot {
  return {
    terminal_id: `terminal-property-${machineIndex}`,
    agent_status: "idle",
    agent: "claude",
    interactive_ready: machineIndex % 2 === 0,
    name: `property-agent-${machineIndex}`,
    agent_session: {
      source: "herdr:claude",
      agent: "claude",
      kind: "id",
      value: machineIndex === 0 ? propertyInitialSessionId : `property-session-${machineIndex}`,
    },
    pane_id: `property-pane-${machineIndex}`,
    workspace_id: `property-workspace-${machineIndex}`,
    ...overrides,
  };
}

type FeedPropertyState = {
  sources: PropertyFeedSource[];
  consumer: FeedConsumer;
  expectedMachines: ExpectedMachineState[];
  droppedEventCounts: number[];
};

function applyFeedOperation(state: FeedPropertyState, operation: PropertyOperation): void {
  const source = state.sources[operation.machineIndex];
  const expectedMachine = state.expectedMachines[operation.machineIndex];
  const droppedEventCount = state.droppedEventCounts[operation.machineIndex];
  if (source === undefined) {
    throw new Error("property operation selected a missing machine");
  }
  if (expectedMachine === undefined || droppedEventCount === undefined) {
    throw new Error("property operation selected a missing model machine");
  }
  if (operation.action === "snapshot") {
    source.emit({ event: "agent.list", agents: [propertyAgent(operation.machineIndex)] });
    if (expectedMachine.available) {
      expectedMachine.hasAgent = true;
    } else {
      state.droppedEventCounts[operation.machineIndex] = droppedEventCount + 1;
    }
  } else if (operation.action === "open") {
    source.open();
    expectedMachine.available = true;
  } else if (operation.action === "close") {
    source.close();
    expectedMachine.available = false;
    expectedMachine.hasAgent = false;
  } else if (operation.action === "error") {
    source.fail();
    expectedMachine.available = false;
    expectedMachine.hasAgent = false;
  } else if (operation.action === "late-event") {
    source.emitLate({ event: "agent.list", agents: [propertyAgent(operation.machineIndex)] });
    if (expectedMachine.available) {
      expectedMachine.hasAgent = true;
    } else {
      state.droppedEventCounts[operation.machineIndex] = droppedEventCount + 1;
    }
  } else {
    const subscriptionMessages: AgentFeedMessage[] = [];
    state.consumer.subscribe((feedMessage) => subscriptionMessages.push(feedMessage));
    assertSubscriptionMessages(subscriptionMessages, state.expectedMachines);
  }
  assertModelInvariants(state.consumer, state.expectedMachines, state.droppedEventCounts);
}

void test("every exposed agent belongs to an available machine across arbitrary drops", () => {
  const machineCount = 3;
  const operationArbitrary = fc.record({
    machineIndex: fc.integer({ min: 0, max: machineCount - 1 }),
    action: fc.constantFrom<PropertyOperation["action"]>(
      "snapshot",
      "open",
      "close",
      "error",
      "late-event",
      "subscribe",
    ),
  });
  fc.assert(
    fc.property(fc.array(operationArbitrary, { maxLength: 50 }), (operations) => {
      const sources = Array.from(
        { length: machineCount },
        (_unusedValue, machineIndex) => new PropertyFeedSource(`machine-${machineIndex}`),
      );
      const consumer = new FeedConsumer(sources, { heartbeatSilenceMs: 10_000 });
      const expectedMachines: ExpectedMachineState[] = sources.map(() => ({
        available: false,
        hasAgent: false,
      }));
      const droppedEventCounts = sources.map(() => 0);
      const initialMessages: AgentFeedMessage[] = [];
      consumer.subscribe((feedMessage) => initialMessages.push(feedMessage));
      const state: FeedPropertyState = {
        sources,
        consumer,
        expectedMachines,
        droppedEventCounts,
      };
      try {
        for (const [machineIndex, source] of sources.entries()) {
          source.open();
          const expectedMachine = expectedMachines[machineIndex];
          if (expectedMachine === undefined) {
            throw new Error("property setup selected a missing machine");
          }
          expectedMachine.available = true;
        }
        const firstSource = sources[0];
        const firstExpectedMachine = expectedMachines[0];
        if (firstSource === undefined || firstExpectedMachine === undefined) {
          throw new Error("property setup requires a first machine");
        }
        firstSource.emit({ event: "agent.list", agents: [propertyAgent(0)] });
        firstExpectedMachine.hasAgent = true;
        firstSource.close();
        firstExpectedMachine.available = false;
        firstExpectedMachine.hasAgent = false;
        firstSource.emitLate({ event: "agent.list", agents: [propertyAgent(0)] });
        droppedEventCounts[0] = (droppedEventCounts[0] ?? 0) + 1;
        assertModelInvariants(consumer, expectedMachines, droppedEventCounts);
        assertSubscriptionReplay(consumer, expectedMachines);

        for (const operation of operations) {
          applyFeedOperation(state, operation);
        }
        assertModelInvariants(state.consumer, state.expectedMachines, state.droppedEventCounts);
      } finally {
        consumer.close();
      }
    }),
    { numRuns: 50 },
  );
});

void test("property: no emitted agent.state can carry a session the refinement would reject", () => {
  // Coverage counter: without it a mapper that emitted nothing at all would satisfy the
  // biconditional vacuously on every run (CAI-1553 F5).
  let emittedStateCount = 0;
  let emittedStartingCount = 0;
  let emittedLiveCount = 0;
  const snapshotArbitrary = fc.record({
    terminalSuffix: fc.integer({ min: 0, max: 4 }),
    agentStatus: fc.constantFrom<PropertyAgentStatus>("idle", "working", "blocked", "done", "unknown"),
    sessionValue: fc.constantFrom<string | null>(null, "", "   ", "session-a", "session-b"),
    name: fc.constantFrom<string | null | undefined>(null, undefined, "", "  ", "agent-name"),
    interactiveReady: fc.boolean(),
  });

  fc.assert(
    fc.property(fc.array(snapshotArbitrary, { minLength: 1, maxLength: 12 }), (snapshotSpecs) => {
      const source = new PropertyFeedSource("starting-law-machine");
      const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 10_000 });
      const messages: AgentFeedMessage[] = [];
      try {
        source.open();
        consumer.subscribe((feedMessage) => messages.push(feedMessage));
        for (const snapshotSpec of snapshotSpecs) {
          source.emit({
            event: "agent.list",
            agents: [{
              terminal_id: `starting-law-terminal-${snapshotSpec.terminalSuffix}`,
              agent_status: snapshotSpec.agentStatus,
              agent: "codex",
              interactive_ready: snapshotSpec.interactiveReady,
              name: snapshotSpec.name,
              agent_session: snapshotSpec.sessionValue === null
                ? null
                : {
                    source: "herdr:codex",
                    agent: "codex",
                    kind: "id",
                    value: snapshotSpec.sessionValue,
                  },
              pane_id: `starting-law-pane-${snapshotSpec.terminalSuffix}`,
              workspace_id: "starting-law-workspace",
            }],
          });
        }

        for (const feedMessage of messages) {
          if (feedMessage.message.type !== "agent.state") {
            continue;
          }
          emittedStateCount += 1;
          if (feedMessage.message.state === "starting") {
            emittedStartingCount += 1;
          } else {
            emittedLiveCount += 1;
          }
          // The oracle is the contract refinement, so an emitted message violating
          // the contract fails this parse rather than the assertion alone.
          const parsedMessage = parseServerMessage(feedMessage.message);
          assert.equal(parsedMessage.type, "agent.state");
          assert.equal(
            feedMessage.message.sessionId === null,
            feedMessage.message.state === "starting",
          );
        }
      } finally {
        consumer.close();
      }
    }),
    { numRuns: 200 },
  );

  assert.ok(emittedStateCount > 0, "the run emitted no agent.state at all");
  assert.ok(emittedStartingCount > 0, "the run emitted no starting agent.state");
  assert.ok(emittedLiveCount > 0, "the run emitted no session-carrying agent.state");
});

function assertModelInvariants(
  consumer: FeedConsumer,
  expectedMachines: readonly ExpectedMachineState[],
  droppedEventCounts: readonly number[],
): void {
  const statuses = consumer.getFeedStatuses();
  assert.equal(statuses.length, expectedMachines.length);
  for (const [machineIndex, expectedMachine] of expectedMachines.entries()) {
    const nodeId = `machine-${machineIndex}`;
    const machineStatuses = statuses.filter((feedMessage) => feedMessage.nodeId === nodeId);
    assert.equal(machineStatuses.length, 1);
    assert.equal(
      machineStatuses[0]?.message.status,
      expectedMachine.available ? "feed-available" : "feed-unavailable",
    );
    const machineRoster = consumer.getRoster().filter((feedMessage) => feedMessage.nodeId === nodeId);
    assert.equal(machineRoster.length, expectedMachine.available && expectedMachine.hasAgent ? 1 : 0);
    assert.equal(consumer.getDroppedEventCount(nodeId), droppedEventCounts[machineIndex]);
  }
  for (const feedMessage of consumer.getRoster()) {
    const machineIndex = Number(feedMessage.nodeId.replace("machine-", ""));
    assert.equal(expectedMachines[machineIndex]?.available, true);
  }
}

function assertSubscriptionReplay(
  consumer: FeedConsumer,
  expectedMachines: readonly ExpectedMachineState[],
): void {
  const replay: AgentFeedMessage[] = [];
  consumer.subscribe((feedMessage) => replay.push(feedMessage));
  assertSubscriptionMessages(replay, expectedMachines);
}

function assertSubscriptionMessages(
  messages: readonly AgentFeedMessage[],
  expectedMachines: readonly ExpectedMachineState[],
): void {
  const stateMessages = messages.filter(
    (feedMessage): feedMessage is StateFeedMessage => feedMessage.message.type === "agent.state",
  );
  const statusMessages = messages.filter(
    (feedMessage): feedMessage is StatusFeedMessage => feedMessage.message.type === "agent.feed.status",
  );
  assert.equal(statusMessages.length, expectedMachines.length);
  for (const [machineIndex, expectedMachine] of expectedMachines.entries()) {
    const nodeId = `machine-${machineIndex}`;
    const machineStateMessages = stateMessages.filter((feedMessage) => feedMessage.nodeId === nodeId);
    assert.equal(machineStateMessages.length, expectedMachine.available && expectedMachine.hasAgent ? 1 : 0);
    const machineStatusMessages = statusMessages.filter((feedMessage) => feedMessage.nodeId === nodeId);
    assert.equal(machineStatusMessages.length, 1);
    assert.equal(
      machineStatusMessages[0]?.message.status,
      expectedMachine.available ? "feed-available" : "feed-unavailable",
    );
  }
  for (const feedMessage of stateMessages) {
    const machineIndex = Number(feedMessage.nodeId.replace("machine-", ""));
    assert.equal(expectedMachines[machineIndex]?.available, true);
  }
}
