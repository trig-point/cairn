import assert from "node:assert/strict";
import test from "node:test";

import { ClaudeSessionStatusReader } from "@cairn/connector";
import type {
  DaemonFeedSource,
  FeedEventListener,
  FeedSourceLifecycle,
  RawAgentSnapshot,
} from "@cairn/contract/fleet";

import { LocalMetadataFeedSource, claudeSessionStatusCapability } from "../src/compose.ts";
import { FeedConsumer, type AgentFeedMessage } from "../src/feed/index.ts";

const HOST_NODE_ID = "host-node";
const SESSION_ID = "88da7fb0-deae-48f4-b825-84330a299c75";
const PID = 69223;
const PROC_START = "Wed Oct  7 15:07:03 2026";

class ScriptedHostDaemon implements DaemonFeedSource {
  public readonly nodeId = HOST_NODE_ID;
  public readonly heartbeatIntervalMs = 2_000;
  #listener: FeedEventListener | undefined;

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): () => void {
    this.#listener = listener;
    lifecycle.open(1);
    return () => {
      this.#listener = undefined;
    };
  }

  public list(status: "working" | "done"): void {
    const agent: RawAgentSnapshot = {
      terminal_id: "term-1",
      agent_status: status,
      agent: "claude",
      pane_id: "w1:p1",
      workspace_id: "w1",
      name: "host-lane",
      agent_session: { source: "herdr:claude", agent: "claude", kind: "id", value: SESSION_ID },
    };
    this.#listener?.({ event: "agent.list", agents: [agent] });
  }
}

function readerWithStatus(status: string): ClaudeSessionStatusReader {
  return new ClaudeSessionStatusReader({
    source: {
      listFileNames: () => Promise.resolve([`${String(PID)}.json`]),
      readFile: () => Promise.resolve(JSON.stringify({
        pid: PID, sessionId: SESSION_ID, procStart: PROC_START, status, statusUpdatedAt: 1,
      })),
      readProcessStartTimes: () => Promise.resolve(new Map([[PID, Date.UTC(2026, 9, 7, 15, 7, 3)]])),
      isAlive: (pid) => pid === PID,
    },
  });
}

void test("the sidecar's own machine stamps its Claude agents, so a local shell reads running in the background", async () => {
  const daemon = new ScriptedHostDaemon();
  const reader = readerWithStatus("shell");
  const source = new LocalMetadataFeedSource({ source: daemon, claudeSessionStatus: reader, diagnostics: () => undefined });
  const consumer = new FeedConsumer([source], {
    heartbeatSilenceMs: 60_000,
    readsClaudeSessionStatusFor: claudeSessionStatusCapability(HOST_NODE_ID, true, () => false),
  });
  const seen: AgentFeedMessage[] = [];
  consumer.subscribe((feedMessage) => seen.push(feedMessage));
  try {
    daemon.list("working");
    daemon.list("done");
    await reader.settled();
    daemon.list("done");
    const states = seen.flatMap(({ message }) => message.type === "agent.state"
      ? [`${message.state}${message.background === true ? "+background" : ""}`]
      : []);
    assert.equal(states.at(-1), "running+background", states.join(", "));
  } finally {
    consumer.close();
  }
});
