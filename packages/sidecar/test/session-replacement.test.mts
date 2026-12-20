import assert from "node:assert/strict";
import test from "node:test";
import type { AgentGoneMessage, AgentStateMessage } from "@cairn/contract";
import {
  FeedConsumer,
  type AgentFeedMessage,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type RawAgentSnapshot,
} from "../src/feed/index.ts";

const NODE_ID = "node-replacement";
const TERMINAL = "terminal-clear";
const FIRST_SESSION = "session-first";
const SECOND_SESSION = "session-second";
const THIRD_SESSION = "session-third";
const SIDECAR_NOW = "2026-10-01T00:00:00.000Z";

class ScriptedFeedSource implements DaemonFeedSource {
  public readonly nodeId = NODE_ID;
  #lifecycle: FeedSourceLifecycle | undefined;
  #listener: FeedEventListener | undefined;

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): FeedUnsubscribe {
    this.#listener = listener;
    this.#lifecycle = lifecycle;
    return () => {
      this.#lifecycle = undefined;
      this.#listener = undefined;
    };
  }

  public open(): void {
    this.#lifecycle?.open(1);
  }

  public list(agents: readonly RawAgentSnapshot[]): void {
    this.#listener?.({ event: "agent.list", agents });
  }

  public status(paneId: string, agentStatus: RawAgentSnapshot["agent_status"]): void {
    this.#listener?.({
      event: "pane.agent_status_changed",
      data: { pane_id: paneId, workspace_id: "workspace-clear", agent_status: agentStatus },
    });
  }

  public closePane(paneId: string): void {
    this.#listener?.({ event: "pane.closed", data: { pane_id: paneId, workspace_id: "workspace-clear" } });
  }
}

function snapshot(session: string | null, overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return {
    terminal_id: TERMINAL,
    agent_status: "idle",
    agent: "claude",
    name: "agent-clear",
    ...(session === null
      ? {}
      : { agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: session } }),
    pane_id: "pane-clear",
    workspace_id: "workspace-clear",
    ...overrides,
  };
}

interface FeedHarness {
  readonly source: ScriptedFeedSource;
  readonly consumer: FeedConsumer;
  readonly messages: AgentFeedMessage[];
}

function openFeed(): FeedHarness {
  const source = new ScriptedFeedSource();
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 20_000, now: () => SIDECAR_NOW });
  const messages: AgentFeedMessage[] = [];
  source.open();
  consumer.subscribe((feedMessage) => messages.push(feedMessage));
  return { source, consumer, messages };
}

function goneFrames(messages: readonly AgentFeedMessage[]): AgentGoneMessage[] {
  return messages.flatMap((feedMessage) => (feedMessage.message.type === "agent.gone" ? [feedMessage.message] : []));
}

function stateFrames(messages: readonly AgentFeedMessage[]): AgentStateMessage[] {
  return messages.flatMap((feedMessage) => (feedMessage.message.type === "agent.state" ? [feedMessage.message] : []));
}

function onlyState(messages: readonly AgentFeedMessage[]): AgentStateMessage {
  const states = stateFrames(messages);
  assert.equal(states.length, 1, "expected exactly one state frame");
  const [state] = states;
  assert.ok(state !== undefined);
  return state;
}

function onlyGone(messages: readonly AgentFeedMessage[]): AgentGoneMessage {
  const departures = goneFrames(messages);
  assert.equal(departures.length, 1, "expected exactly one departure");
  const [departure] = departures;
  assert.ok(departure !== undefined);
  return departure;
}

void test("a session change in one pane names its successor, and the successor names the launch it replaced", () => {
  const feed = openFeed();
  try {
    feed.source.list([snapshot(FIRST_SESSION)]);
    const first = onlyState(feed.messages);
    feed.messages.length = 0;

    feed.source.list([snapshot(SECOND_SESSION)]);
    const firstDeparture = onlyGone(feed.messages);
    const second = onlyState(feed.messages);
    assert.notEqual(second.occurrenceId, first.occurrenceId);
    assert.deepEqual(firstDeparture, {
      type: "agent.gone",
      agentId: TERMINAL,
      sessionId: FIRST_SESSION,
      paneId: "pane-clear",
      occurrenceId: first.occurrenceId,
      reason: "snapshot-absent",
      replacedBy: { occurrenceId: second.occurrenceId, sessionId: SECOND_SESSION },
    });
    assert.deepEqual(second.replaces, { occurrenceId: first.occurrenceId, sessionId: FIRST_SESSION });
    feed.messages.length = 0;

    // A second clear links only its own pair, so repeated clears form a chain, not a fan.
    feed.source.list([snapshot(THIRD_SESSION)]);
    const third = onlyState(feed.messages);
    assert.deepEqual(onlyGone(feed.messages).replacedBy, { occurrenceId: third.occurrenceId, sessionId: THIRD_SESSION });
    assert.deepEqual(third.replaces, { occurrenceId: second.occurrenceId, sessionId: SECOND_SESSION });
  } finally {
    feed.consumer.close();
  }
});

void test("a successor listed with a blank or missing session is linked by occurrence and keeps the link at its first session", () => {
  for (const sessionless of [snapshot(null), snapshot(" ")]) {
    const feed = openFeed();
    try {
      feed.source.list([snapshot(FIRST_SESSION)]);
      const first = onlyState(feed.messages);
      feed.messages.length = 0;

      feed.source.list([sessionless]);
      const starting = onlyState(feed.messages);
      assert.equal(starting.sessionId, null);
      // No session is invented for the link: a blank value is not a usable session id.
      assert.deepEqual(onlyGone(feed.messages).replacedBy, { occurrenceId: starting.occurrenceId });
      assert.deepEqual(starting.replaces, { occurrenceId: first.occurrenceId, sessionId: FIRST_SESSION });
      feed.messages.length = 0;

      feed.source.list([snapshot(SECOND_SESSION)]);
      assert.deepEqual(goneFrames(feed.messages), [], "the first session of the same launch is not a departure");
      const seated = onlyState(feed.messages);
      assert.equal(seated.occurrenceId, starting.occurrenceId);
      assert.equal(seated.sessionId, SECOND_SESSION);
      assert.deepEqual(seated.replaces, { occurrenceId: first.occurrenceId, sessionId: FIRST_SESSION });
    } finally {
      feed.consumer.close();
    }
  }
});

void test("a subscriber that arrives after a replacement is replayed the successor with its link", () => {
  const feed = openFeed();
  try {
    feed.source.list([snapshot(FIRST_SESSION)]);
    const first = onlyState(feed.messages);
    feed.source.list([snapshot(SECOND_SESSION)]);

    const replayed: AgentFeedMessage[] = [];
    feed.consumer.subscribe((feedMessage) => replayed.push(feedMessage));
    assert.deepEqual(onlyState(replayed).replaces, { occurrenceId: first.occurrenceId, sessionId: FIRST_SESSION });
  } finally {
    feed.consumer.close();
  }
});
