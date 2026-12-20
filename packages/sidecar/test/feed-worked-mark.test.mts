import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

import {
  parseRawFeedEvent,
  type DaemonFeedSource,
  type FeedEventListener,
  type FeedSourceLifecycle,
  type FeedUnsubscribe,
  type RawFeedEvent,
} from "@cairn/contract/fleet";
import { FeedConsumer, type AgentFeedMessage } from "../src/feed/index.ts";

type RawRecord = Record<string, unknown> & { pane_id: string; workspace_id: string };
type StatusEventLine = { event: string; data: Record<string, unknown> };
type MeasuredLaunch = { launchRecord: RawRecord; events: StatusEventLine[] };
type MeasuredSequences = { unpromptedLaunch: MeasuredLaunch; promptedLaunch: MeasuredLaunch };

const measured = JSON.parse(
  await readFile(new URL("./fixtures/cai-2129-codex-status-sequences.json", import.meta.url), "utf8"),
) as MeasuredSequences;

class ScriptedFeedSource implements DaemonFeedSource {
  public readonly nodeId = "worked-mark-node";
  private listener: FeedEventListener | undefined;
  private lifecycle: FeedSourceLifecycle | undefined;

  public subscribe(listener: FeedEventListener, lifecycle: FeedSourceLifecycle): FeedUnsubscribe {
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

  public emit(event: RawFeedEvent): void {
    if (this.listener === undefined) {
      throw new Error("scripted source has no listener");
    }
    this.listener(event);
  }
}

type StartingFrame = { state: string; sessionId: string | null; hasWorked: boolean | undefined };

function startingFrames(messages: readonly AgentFeedMessage[]): StartingFrame[] {
  const frames: StartingFrame[] = [];
  for (const feedMessage of messages) {
    if (feedMessage.message.type === "agent.state") {
      frames.push({
        state: feedMessage.message.state,
        sessionId: feedMessage.message.sessionId,
        hasWorked: feedMessage.message.hasWorked,
      });
    }
  }
  return frames;
}

function listEvent(record: RawRecord): RawFeedEvent {
  return parseRawFeedEvent({ event: "agent.list", agents: [record] });
}

function statusEvent(line: StatusEventLine): RawFeedEvent {
  return parseRawFeedEvent(line);
}

function statusLine(launch: MeasuredLaunch, agentStatus: string): StatusEventLine {
  return {
    event: "pane.agent_status_changed",
    data: {
      agent: launch.launchRecord["agent"],
      agent_status: agentStatus,
      pane_id: launch.launchRecord.pane_id,
      workspace_id: launch.launchRecord.workspace_id,
    },
  };
}

function runSequence(launchRecord: RawRecord, events: readonly RawFeedEvent[]): AgentFeedMessage[] {
  const source = new ScriptedFeedSource();
  const consumer = new FeedConsumer([source], { heartbeatSilenceMs: 200 });
  const messages: AgentFeedMessage[] = [];
  consumer.subscribe((feedMessage) => messages.push(feedMessage));
  try {
    source.open();
    source.emit(listEvent(launchRecord));
    for (const event of events) {
      source.emit(event);
    }
  } finally {
    consumer.close();
  }
  return messages;
}

void test("a measured first turn that ends in done marks the agent once, in exactly one new frame", () => {
  const launch = measured.promptedLaunch;
  assert.deepEqual(
    launch.events.map((line) => line.data["agent_status"]),
    ["working", "idle", "working", "done"],
  );
  const beforeDone = startingFrames(runSequence(launch.launchRecord, launch.events.slice(0, 3).map(statusEvent)));
  const throughDone = startingFrames(runSequence(launch.launchRecord, launch.events.map(statusEvent)));

  assert.equal(beforeDone.some((frame) => frame.hasWorked === true), false);
  assert.equal(throughDone.length, beforeDone.length + 1);
  assert.deepEqual(throughDone.at(-1), { state: "starting", sessionId: null, hasWorked: true });
});

void test("a launch waiting at its startup trust dialog is never marked, during or after the dialog", async () => {
  const trustPromptRecord = JSON.parse(
    await readFile(new URL("./fixtures/cai-1829-trust-prompt-record.json.txt", import.meta.url), "utf8"),
  ) as RawRecord;
  assert.equal(trustPromptRecord["agent_status"], "blocked");
  assert.equal(trustPromptRecord["agent_session"], undefined);
  const trustLaunch: MeasuredLaunch = { launchRecord: trustPromptRecord, events: [] };
  const atDialog = startingFrames(runSequence(trustPromptRecord, []));
  const afterDialog = startingFrames(runSequence(trustPromptRecord, [statusEvent(statusLine(trustLaunch, "idle"))]));

  assert.ok(atDialog.length > 0, "the trust record published no starting frame, so the check saw nothing");
  assert.equal(atDialog.some((frame) => frame.hasWorked === true), false);
  assert.equal(afterDialog.some((frame) => frame.hasWorked === true), false);
});
