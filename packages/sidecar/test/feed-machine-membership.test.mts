import assert from "node:assert/strict";
import test from "node:test";
import {
  FeedConsumer,
  type AgentFeedMessage,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
} from "../src/feed/index.ts";

const HEARTBEAT_SILENCE_MS = 15_000;

/** A feed source a test drives by hand, and which can be made to refuse its unsubscribe. */
class MembershipFeedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  public subscribeCount = 0;
  public unsubscribeCount = 0;
  public refusesUnsubscribe = false;
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): FeedUnsubscribe {
    this.subscribeCount += 1;
    this.listener = listener;
    this.lifecycle = lifecycle;
    return () => {
      this.unsubscribeCount += 1;
      if (this.refusesUnsubscribe) {
        throw new Error(`the daemon feed of ${this.nodeId} refuses to unsubscribe`);
      }
      this.listener = undefined;
      this.lifecycle = undefined;
    };
  }

  public get subscribed(): boolean {
    return this.listener !== undefined;
  }

  public open(generation: number): void {
    this.requireLifecycle().open(generation);
  }

  public close(reason: string): void {
    this.requireLifecycle().closed(reason);
  }

  public emitAgentList(): void {
    const listener = this.listener;
    if (listener === undefined) {
      throw new Error(`${this.nodeId} has no feed listener`);
    }
    listener({ event: "agent.list", agents: [] });
  }

  private requireLifecycle(): FeedSourceLifecycle {
    const lifecycle = this.lifecycle;
    if (lifecycle === undefined) {
      throw new Error(`${this.nodeId} has no feed lifecycle`);
    }
    return lifecycle;
  }
}

function consumerFor(
  sources: readonly DaemonFeedSource[],
): Readonly<{ consumer: FeedConsumer; published: AgentFeedMessage[] }> {
  const consumer = new FeedConsumer(sources, { heartbeatSilenceMs: HEARTBEAT_SILENCE_MS });
  const published: AgentFeedMessage[] = [];
  consumer.subscribe((message) => {
    published.push(message);
  });
  return { consumer, published };
}

function statusesOf(consumer: FeedConsumer): readonly string[] {
  return consumer.getFeedStatuses().map((status) => status.nodeId).sort();
}

void test("a removed node id can be added again, which is what a re-added machine needs", () => {
  const remote = new MembershipFeedSource("remote");
  const { consumer } = consumerFor([remote]);
  try {
    consumer.removeMachine("remote");
    const replacement = new MembershipFeedSource("remote");
    consumer.addMachine(replacement);
    assert.equal(replacement.subscribeCount, 1);
    assert.deepEqual(statusesOf(consumer), ["remote"]);
  } finally {
    consumer.close();
  }
});

void test("a machine's status says it takes terminals only when its terminals can be listed", () => {
  const sources = [new MembershipFeedSource("with"), new MembershipFeedSource("without")];
  const consumer = new FeedConsumer(sources, {
    heartbeatSilenceMs: HEARTBEAT_SILENCE_MS,
    actionCapabilitiesFor: (nodeId) => nodeId === "with" ? ["pane.input", "terminal.list"] : ["pane.input"],
  });
  const published: AgentFeedMessage[] = [];
  try {
    consumer.subscribe((message) => { published.push(message); });
    consumer.start();
    for (const source of sources) {
      source.open(1);
      source.emitAgentList();
    }
    const flagOf = (nodeId: string) => published.flatMap(({ nodeId: from, message }) => from === nodeId
      && message.type === "agent.feed.status" && message.status === "feed-available" ? [message.terminals === true] : []).at(-1);
    assert.deepEqual([flagOf("with"), flagOf("without")], [true, false]);
  } finally {
    consumer.close();
  }
});
