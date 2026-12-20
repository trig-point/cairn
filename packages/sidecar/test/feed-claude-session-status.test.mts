import assert from "node:assert/strict";
import test from "node:test";

import {
  type ClaudeSessionStatusReading,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type RawFeedEvent,
} from "@cairn/contract/fleet";
import { FeedConsumer, type AgentFeedMessage } from "../src/feed/index.ts";

const NODE_ID = "session-status-node";

class ScriptedFeedSource implements DaemonFeedSource {
  public readonly nodeId = NODE_ID;
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): FeedUnsubscribe {
    this.listener = listener;
    this.lifecycle = lifecycle;
    return () => {
      this.listener = undefined;
    };
  }

  public open(): void {
    this.lifecycle?.open(1);
  }

  public emit(event: RawFeedEvent): void {
    this.listener?.(event);
  }
}

function claudeList(status: "done" | "working", reading: ClaudeSessionStatusReading | undefined): RawFeedEvent {
  return {
    event: "agent.list",
    agents: [{
      terminal_id: "term-1",
      agent_status: status,
      agent: "claude",
      pane_id: "w1:p1",
      workspace_id: "w1",
      name: "lane-1",
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: "session-1" },
      ...(reading === undefined ? {} : { claude_session_status: reading }),
    }],
  };
}

function readings(capable: boolean, events: readonly RawFeedEvent[]): string[] {
  const source = new ScriptedFeedSource();
  const consumer = new FeedConsumer([source], {
    heartbeatSilenceMs: 200,
    readsClaudeSessionStatusFor: (nodeId) => capable && nodeId === NODE_ID,
  });
  const messages: AgentFeedMessage[] = [];
  consumer.subscribe((feedMessage) => messages.push(feedMessage));
  try {
    source.open();
    for (const event of events) {
      source.emit(event);
    }
  } finally {
    consumer.close();
  }
  return messages.flatMap(({ message }) => message.type === "agent.state"
    ? [`${message.state}${message.background === true ? "+background" : ""}`]
    : []);
}

void test("a capable node's done agent with a shell reads background until its file says idle", () => {
  const sequence = [claudeList("working", "busy"), claudeList("done", "shell"), claudeList("working", "busy"), claudeList("done", "idle")];
  const seen = readings(true, sequence);
  assert.deepEqual(seen.slice(0, 3), ["running", "running+background", "running"]);
  assert.notEqual(seen.at(-1)?.startsWith("running"), true, seen.join(", "));
});
