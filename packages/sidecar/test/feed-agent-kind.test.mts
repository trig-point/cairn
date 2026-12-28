import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  parseConnectorFrame,
  parseRawFeedEvent,
  serializeFrame,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
} from "@cairn/contract/fleet";
import { FeedConsumer, type FeedMessageListener } from "../src/feed/index.ts";

class CapturedFeedSource implements DaemonFeedSource {
  public readonly nodeId = "captured-node";
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
    this.listener = listener;
    this.lifecycle = lifecycle;
    return () => {
      if (this.listener === listener) {
        this.listener = undefined;
        this.lifecycle = undefined;
      }
    };
  }

  public open(): void {
    this.lifecycle?.open(1);
  }

  public emit(event: Parameters<FeedEventListener>[0]): void {
    this.listener?.(event);
  }
}

void test("a captured connector agent kind reaches the browser feed intact", async () => {
  const capturedReply = JSON.parse(
    await readFile(new URL("../../herdr-client/test/fixtures/read-345-r2-agent-list.json", import.meta.url), "utf8"),
  ) as { result: { agents: readonly unknown[] } };
  const capturedAgent = capturedReply.result.agents[0];
  const connectorFrame = parseConnectorFrame(serializeFrame({
    type: "connector.feed",
    event: {
      event: "agent.list",
      agents: [capturedAgent],
    },
  }));
  assert.equal(connectorFrame.type, "connector.feed");
  const connectorEvent = parseRawFeedEvent(connectorFrame.event);
  const source = new CapturedFeedSource();
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const messages: Parameters<FeedMessageListener>[0][] = [];
  consumer.subscribe((message) => messages.push(message));
  try {
    source.open();
    source.emit(connectorEvent);
    const stateMessage = messages.find(
      (message) => message.message.type === "agent.state",
    );
    assert.equal(stateMessage?.message.type, "agent.state");
    assert.equal(stateMessage.message.agentKind, "codex");
  } finally {
    consumer.close();
  }
});

void test("an agent's last turn reaches the browser feed", () => {
  const lastTurn = { id: "turn-1", at: "2026-12-28T08:00:00.000Z", error: { curable: true, code: "server_error", message: "API Error" } };
  const source = new CapturedFeedSource();
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const messages: Parameters<FeedMessageListener>[0][] = [];
  consumer.subscribe((message) => messages.push(message));
  try {
    source.open();
    source.emit(parseRawFeedEvent({ event: "agent.list", agents: [{ terminal_id: "terminal", pane_id: "pane", workspace_id: "workspace",
      agent: "claude", agent_status: "idle", last_turn: lastTurn }] }));
    const state = messages.find((message) => message.message.type === "agent.state")?.message;
    assert.equal(state?.type, "agent.state");
    assert.deepEqual(state.lastTurn, lastTurn);
  } finally {
    consumer.close();
  }
});

void test("a working agent sends no last turn to the browser feed", () => {
  const source = new CapturedFeedSource();
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const messages: Parameters<FeedMessageListener>[0][] = [];
  consumer.subscribe((message) => messages.push(message));
  try {
    source.open();
    source.emit(parseRawFeedEvent({ event: "agent.list", agents: [{ terminal_id: "terminal", pane_id: "pane", workspace_id: "workspace",
      agent: "claude", agent_status: "working", last_turn: { id: "turn-1", at: "2026-12-28T08:00:00.000Z" } }] }));
    const state = messages.find((message) => message.message.type === "agent.state")?.message;
    assert.equal(state?.type, "agent.state");
    assert.equal(state.lastTurn, undefined);
  } finally {
    consumer.close();
  }
});

for (const resting of ["idle", "blocked"] as const) {
  void test(`a turn that began between two lists takes the error from an agent then ${resting}`, () => {
    const source = new CapturedFeedSource();
    const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
    const messages: Parameters<FeedMessageListener>[0][] = [];
    consumer.subscribe((message) => messages.push(message));
    const status = (agentStatus: "working" | "idle" | "blocked") => source.emit(parseRawFeedEvent({ event: "pane.agent_status_changed",
      data: { pane_id: "pane", workspace_id: "workspace", agent_status: agentStatus } }));
    try {
      source.open();
      source.emit(parseRawFeedEvent({ event: "agent.list", agents: [{ terminal_id: "terminal", pane_id: "pane", workspace_id: "workspace",
        agent: "claude", agent_status: "idle", last_turn: { id: "turn-1", at: "2026-12-28T08:00:00.000Z" } }] }));
      status("working");
      status(resting);
      const state = messages.findLast((message) => message.message.type === "agent.state")?.message;
      assert.equal(state?.type, "agent.state");
      assert.equal(state.lastTurn, undefined);
    } finally {
      consumer.close();
    }
  });
}
