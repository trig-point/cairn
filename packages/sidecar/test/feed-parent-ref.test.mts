import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { MuseSessions } from "@cairn/connector";

import type { AgentStateMessage } from "@cairn/contract";

import { FeedConsumer } from "../src/feed/index.ts";
import { parentRefForSnapshot } from "../src/feed/mapping.ts";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  FeedUnsubscribe,
  RawAgentSnapshot,
  RawFeedEvent,
} from "../src/feed/types.ts";

class ScriptedSource implements DaemonFeedSource {
  public readonly nodeId: string;
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public constructor(nodeId: string) {
    this.nodeId = nodeId;
  }

  public subscribe(
    listener: FeedEventListener,
    lifecycle: FeedSourceLifecycle,
  ): FeedUnsubscribe {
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
    if (this.listener === undefined) {
      throw new Error("no feed listener");
    }
    this.listener(event);
  }
}

const CHILD_NODE = "jetliner";

function snapshot(overrides: Partial<RawAgentSnapshot> = {}): RawAgentSnapshot {
  return {
    terminal_id: "term_lane",
    agent_status: "working",
    agent: "codex",
    pane_id: "w1:p2",
    workspace_id: "w1",
    name: "cairn-web-lane",
    agent_session: { source: "herdr", agent: "codex", kind: "id", value: "session-lane" },
    ...overrides,
  };
}

function contextWith(namesByTerminalId: Readonly<Record<string, string>>) {
  return {
    nodeId: CHILD_NODE,
    nameForTerminalId: (terminalId: string) => namesByTerminalId[terminalId],
  };
}

const emptyContext = contextWith({});

void test("a qualified snapshot keeps the machine the connector recorded", () => {
  assert.deepEqual(
    parentRefForSnapshot(
      snapshot({
        parent_agent_id: "name:fable-cairn-orch",
        parent_node: "mac",
        parent_name: "fable-cairn-orch",
      }),
      emptyContext,
    ),
    { kind: "name", node: "mac", name: "fable-cairn-orch" },
  );
});


/**
 * The stamp is only valid if the live consumer passes its node and its own names in.
 * Red: drop the context argument at either consumer call site and this goes undefined.
 */
void test("the consumer publishes a qualified reference for a parent it can see", () => {
  const source = new ScriptedSource(CHILD_NODE);
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const published: AgentStateMessage[] = [];
  consumer.subscribe((feedMessage) => {
    if (feedMessage.message.type === "agent.state") {
      published.push(feedMessage.message);
    }
  });
  try {
    source.open();
    source.emit({
      event: "agent.list",
      agents: [
        // The child comes first on purpose: a parent later in the same list still qualifies it.
        snapshot({ parent_agent_id: "term_orch" }),
        snapshot({
          terminal_id: "term_orch",
          agent: "codex",
          name: "fable-cairn-orch",
          pane_id: "w1:p1",
          agent_session: { source: "herdr", agent: "claude", kind: "id", value: "session-orch" },
        }),
      ],
    });

    const child = published.find((message) => message.agentId === "term_lane");
    assert.deepEqual(child?.parentRef, {
      kind: "name",
      node: CHILD_NODE,
      value: "fable-cairn-orch",
    });
  } finally {
    consumer.close();
  }
});

void test("another Muse's swap leaves a Muse agent its occurrence on the host", async (context) => {
  const dataHome = await mkdtemp(join(tmpdir(), "muse-consumer-"));
  context.after(() => rm(dataHome, { recursive: true, force: true }));
  const folder = join(dataHome, "muse", "runtime", "muse", "sessions");
  await mkdir(folder, { recursive: true });
  const muse = new MuseSessions(() => true, dataHome);
  muse.front("w1:p2", "term_lane", 1, 1);
  muse.report("w1:p2", "01a2b7ab-ba3f-7e12-a717-10302d75fe46");
  const source = new ScriptedSource(CHILD_NODE);
  const consumer = new FeedConsumer([muse.tapFeed(source)], { heartbeatSilenceMs: 200 });
  const occurrences = new Set<string>();
  const kinds: string[] = [];
  consumer.subscribe(({ message }) => {
    kinds.push(message.type);
    if (message.type === "agent.state") occurrences.add(message.occurrenceId);
  });
  const row = snapshot({ agent: "muse" });
  delete (row as { agent_session?: unknown }).agent_session;
  try {
    source.open();
    source.emit({ event: "agent.list", agents: [row] });
    await writeFile(join(folder, "01a2b7ac-9104-7b20-8901-1bdac5ecd239.json"), "{}");
    source.emit({ event: "agent.list", agents: [{ ...row, agent_status: "idle" }] });
    assert.equal(kinds.includes("agent.gone"), false);
    assert.equal(occurrences.size, 1);
  } finally {
    consumer.close();
  }
});
