import assert from "node:assert/strict";
import test from "node:test";
import type { AgentStateMessage } from "@cairn/contract";
import type { AgentFeedMessage } from "../src/feed/index.ts";
import {
  CLAUDE_EMPTY_PROMPT_SCREEN,
  agentList,
  createQuestionHarness,
  rawAgent,
  withFakeClock,
} from "./feed-question-harness.mts";

const SECOND_SESSION = {
  source: "herdr:claude",
  agent: "claude",
  kind: "id",
  value: "session-a-after-clear",
} as const;

// Found by the live /clear smoke: a waiting agent's frame is rebuilt when its screen read settles,
// and that rebuild dropped the link, so a later subscriber was replayed a successor with none.
void test("a successor's link survives the screen-read refresh of its frame, live and on replay", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    const frames: AgentFeedMessage[] = [];
    try {
      harness.source.open(1);
      harness.reader.screens.set("pane-a", CLAUDE_EMPTY_PROMPT_SCREEN);
      harness.consumer.subscribe((feedMessage) => frames.push(feedMessage));
      harness.source.emit(agentList([rawAgent("a", { agent_status: "idle" })]));
      await clock.flush();
      const firstOccurrence = harness.consumer.getRoster()[0]?.message.occurrenceId;
      frames.length = 0;

      harness.source.emit(agentList([rawAgent("a", { agent_status: "idle", agent_session: SECOND_SESSION })]));
      await clock.flush();

      const successorFrames = frames.flatMap((feedMessage) => (
        feedMessage.message.type === "agent.state" && feedMessage.message.sessionId === SECOND_SESSION.value
          ? [feedMessage.message]
          : []
      ));
      assert.ok(successorFrames.length >= 2, "the screen read never refreshed the successor's frame");
      for (const frame of successorFrames) {
        assert.equal(frame.replaces?.occurrenceId, firstOccurrence, `a ${frame.state} frame lost the link`);
      }
      const replayed: AgentStateMessage[] = [];
      harness.consumer.subscribe((feedMessage) => {
        if (feedMessage.message.type === "agent.state") {
          replayed.push(feedMessage.message);
        }
      });
      assert.equal(replayed[0]?.replaces?.occurrenceId, firstOccurrence);
    } finally {
      harness.consumer.close();
    }
  });
});
