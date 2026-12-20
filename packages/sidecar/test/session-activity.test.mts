import assert from "node:assert/strict";
import test from "node:test";
import { FeedConsumer } from "../src/feed/index.ts";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  FeedUnsubscribe,
  RawAgentSnapshot,
  RawFeedEvent,
} from "../src/feed/types.ts";
import { feedSessionActivity } from "../src/input/session-activity.ts";
import {
  OCCURRENCE_AGENT_ID,
  OCCURRENCE_NODE_ID,
  runToDeadline,
  startPromptRun,
} from "./prompt-stages-harness.mts";

class ScriptedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  #listener: FeedEventListener | undefined;
  #lifecycle: FeedSourceLifecycle | undefined;

  public constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): FeedUnsubscribe {
    this.#listener = listener;
    this.#lifecycle = lifecycle;
    return () => {
      this.#listener = undefined;
    };
  }

  public open(): void {
    this.#lifecycle?.open(1);
  }

  public emit(event: RawFeedEvent): void {
    if (this.#listener === undefined) {
      throw new Error("no feed listener");
    }
    this.#listener(event);
  }
}

function agent(status: "idle" | "working", sessionId: string | null): RawAgentSnapshot {
  return {
    terminal_id: OCCURRENCE_AGENT_ID,
    agent_status: status,
    pane_id: "pane-stage",
    workspace_id: "workspace-stage",
    name: "stage",
    agent: "codex",
    agent_session: sessionId === null
      ? null
      : { source: "herdr", agent: "codex", kind: "id", value: sessionId },
  };
}

/**
 * A real feed consumer whose machine already holds the agent at `retained` when the prompt is
 * sent. The tests rename the agent after the write so the consumer re-delivers a record whose
 * status has not changed.
 */
function realFeed(retained: "idle" | "working", sessionId: string | null): Readonly<{
  source: ScriptedSource;
  consumer: FeedConsumer;
}> {
  const source = new ScriptedSource(OCCURRENCE_NODE_ID);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 60_000 });
  source.open();
  source.emit({ event: "agent.list", agents: [agent("idle", sessionId)] });
  source.emit({ event: "agent.list", agents: [agent(retained, sessionId)] });
  return { source, consumer };
}

void test("a session already working when the prompt is written is replayed as working and never starts it", async () => {
  const feed = realFeed("working", "session-stage");
  const run = await startPromptRun({ activity: feedSessionActivity(feed.consumer) });

  feed.source.emit({ event: "agent.list", agents: [{ ...agent("working", "session-stage"), name: "stage-renamed" }] });
  const finalFrame = await runToDeadline(run);

  assert.equal(finalFrame.type, "prompt.pending");
  feed.consumer.close();
});

void test("a session replayed idle that goes working after the write has started on the prompt", async () => {
  const feed = realFeed("idle", "session-stage");
  const run = await startPromptRun({ activity: feedSessionActivity(feed.consumer) });

  feed.source.emit({ event: "agent.list", agents: [agent("working", "session-stage")] });
  const finalFrame = await runToDeadline(run);

  assert.equal(finalFrame.type === "prompt.accepted" ? finalFrame.startedBy : undefined, "working");
  feed.consumer.close();
});
