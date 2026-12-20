import assert from "node:assert/strict";
import test from "node:test";

import { FeedConsumer } from "../src/feed/index.ts";
import { LaunchRecordStore } from "../src/feed/launch-records.ts";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  FeedUnsubscribe,
  RawAgentSnapshot,
  RawFeedEvent,
} from "../src/feed/types.ts";

const NODE_ID = "jetliner";
const PANE_ID = "wH:p1";
const WORKSPACE_ID = "wH";
const AGENT_NAME = "lane";

class ScriptedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  #listener: FeedEventListener | undefined;
  #lifecycle: FeedSourceLifecycle | undefined;

  public constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.#listener = listener;
    this.#lifecycle = lifecycle;
    return () => {
      this.#listener = undefined;
    };
  }

  public open(): void {
    this.#lifecycle?.open(1);
  }

  public fail(reason: string): void {
    this.#lifecycle?.closed(reason);
  }

  public emit(event: RawFeedEvent): void {
    if (this.#listener === undefined) {
      throw new Error("no feed listener");
    }
    this.#listener(event);
  }
}

function agent(overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return {
    terminal_id: "term_first",
    agent_status: "working",
    pane_id: PANE_ID,
    workspace_id: WORKSPACE_ID,
    name: AGENT_NAME,
    agent: "codex",
    agent_session: { source: "herdr", agent: "codex", kind: "id", value: "session-first" },
    ...overrides,
  };
}

type Harness = Readonly<{
  source: ScriptedSource;
  store: LaunchRecordStore;
  consumer: FeedConsumer;
  launchOf: (agentId: string) => Readonly<{ model?: string; effort?: string }> | undefined;
  sourceOf: (agentId: string) => string | undefined;
}>;

function startHarness(): Harness {
  const source = new ScriptedSource(NODE_ID);
  const store = new LaunchRecordStore();
  const seen = new Map<string, Readonly<{ model?: string; effort?: string }>>();
  const sources = new Map<string, string | undefined>();
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 10_000, launchRecords: store });
  consumer.subscribe((feedMessage) => {
    if (feedMessage.message.type === "agent.state") {
      seen.set(feedMessage.message.agentId, {
        ...(feedMessage.message.model === undefined ? {} : { model: feedMessage.message.model }),
        ...(feedMessage.message.effort === undefined ? {} : { effort: feedMessage.message.effort }),
      });
      sources.set(feedMessage.message.agentId, feedMessage.message.launchSource);
    }
  });
  source.open();
  return {
    source,
    store,
    consumer,
    launchOf: (agentId) => seen.get(agentId),
    sourceOf: (agentId) => sources.get(agentId),
  };
}

function recordTheWebSpawn(store: LaunchRecordStore): void {
  store.record(NODE_ID, PANE_ID, {
    agentName: AGENT_NAME,
    harness: "codex",
    model: "gpt-6.2-sol",
    effort: "max",
  });
}

void test("a pane's record dies with the pane, so the next occupant of that name reads unknown", () => {
  // A web spawn, the agent exits, then a herdr CLI start reuses the same pane and name. The
  // second occupant asked for neither gpt-6.2-sol nor max, so it must not report them.
  const harness = startHarness();
  recordTheWebSpawn(harness.store);

  harness.source.emit({ event: "agent.list", agents: [agent()] });
  assert.deepEqual(harness.launchOf("term_first"), { model: "gpt-6.2-sol", effort: "max" });

  harness.source.emit({
    event: "pane.closed",
    data: { pane_id: PANE_ID, workspace_id: WORKSPACE_ID },
  });
  assert.equal(harness.store.lookup(NODE_ID, PANE_ID, AGENT_NAME), undefined);

  harness.source.emit({
    event: "agent.list",
    agents: [agent({
      terminal_id: "term_second",
      agent_session: { source: "herdr", agent: "codex", kind: "id", value: "session-second" },
    })],
  });

  assert.deepEqual(harness.launchOf("term_second"), { model: "unknown", effort: "unknown" });
  harness.consumer.close();
});

const READ_FROM_THE_PANE = { source: "observed", model: "gpt-6-luna", effort: "high" } as const;

void test("a spawn record outranks what the connector read from the pane, and says so", () => {
  const harness = startHarness();
  recordTheWebSpawn(harness.store);

  harness.source.emit({ event: "agent.list", agents: [agent({ observed_launch: READ_FROM_THE_PANE })] });

  assert.deepEqual(harness.launchOf("term_first"), { model: "gpt-6.2-sol", effort: "max" });
  assert.equal(harness.sourceOf("term_first"), "requested");
  harness.consumer.close();
});
