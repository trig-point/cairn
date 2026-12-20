/**
 * Model comparison for the two spawn stages. The real handler and remote port run against a
 * scripted daemon and feed on one stepped clock; a small stage model, written independently of
 * the handler, says which frames the browser must see. The stage the frames report only moves
 * forward, and it reads started only when the feed showed the agent itself before the deadline.
 */
import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import type { ServerMessage } from "@cairn/contract";
import {
  NOT_STARTED_RECORD,
  SESSION_RECORD,
  STAGE_START_TIMEOUT_MS,
  drainMicrotasks,
  startStageRun,
} from "./spawn-stages-harness.mts";

type DaemonReply = "accepted" | "refused" | "unknown";
type FeedRecordKind = "session" | "not-started" | "other-agent";
type FeedEvent = Readonly<{ afterMs: number; kind: FeedRecordKind }>;
type ModelStage = "sent" | "delivered" | "started";

const STAGE_RANK: Readonly<Record<ModelStage, number>> = { sent: 0, delivered: 1, started: 2 };

const feedEventArbitrary = fc.record({
  afterMs: fc.integer({ min: 0, max: 600 }),
  kind: fc.constantFrom<FeedRecordKind>("session", "not-started", "other-agent"),
});

type Expectation = Readonly<{
  frames: readonly string[];
  waitedMs?: number;
}>;

function expectedFrames(reply: DaemonReply, events: readonly FeedEvent[]): Expectation {
  if (reply !== "accepted") {
    return { frames: ["error"] };
  }
  let elapsedMs = 0;
  for (const event of events) {
    elapsedMs += event.afterMs;
    // The stepped clock can pass the deadline in one step; the wait reported is the time it read.
    if (elapsedMs >= STAGE_START_TIMEOUT_MS) {
      return { frames: ["agent.spawn.delivered", "agent.spawn.pending"], waitedMs: elapsedMs };
    }
    if (event.kind === "session") {
      return { frames: ["agent.spawn.delivered", "agent.spawned"] };
    }
  }
  return { frames: ["agent.spawn.delivered", "agent.spawn.pending"], waitedMs: STAGE_START_TIMEOUT_MS };
}

function stageOf(frame: ServerMessage): ModelStage {
  switch (frame.type) {
    case "agent.spawn.delivered":
    case "agent.spawn.pending":
      return "delivered";
    case "agent.spawned":
      return "started";
    default:
      return "sent";
  }
}

void test("a spawn's reported stage only moves forward and reads started only after the feed shows the agent", async () => {
  await fc.assert(fc.asyncProperty(
    fc.constantFrom<DaemonReply>("accepted", "refused", "unknown"),
    fc.array(feedEventArbitrary, { maxLength: 6 }),
    async (reply, events) => {
      const run = await startStageRun((harness) => {
        if (reply === "refused") {
          harness.dispatcher.queue("agent.start", { outcome: "refused", reason: { code: "daemon-error" } });
        } else if (reply === "unknown") {
          harness.dispatcher.queue("agent.start", { outcome: "unknown" });
        }
      });
      let sessionShownAt: number | undefined;
      for (const [eventIndex, event] of events.entries()) {
        if (run.settled() !== undefined) {
          break;
        }
        run.clock.advance(event.afterMs);
        if (event.kind === "session" && sessionShownAt === undefined) {
          sessionShownAt = run.clock.nowMs;
        }
        const occurrenceId = `occurrence-${eventIndex}`;
        if (event.kind === "session") {
          run.emit(SESSION_RECORD, occurrenceId);
        } else if (event.kind === "not-started") {
          run.emit(NOT_STARTED_RECORD, occurrenceId);
        } else {
          run.emit({ ...SESSION_RECORD, name: "someone-else" }, occurrenceId);
        }
        await drainMicrotasks();
      }
      if (run.settled() === undefined) {
        run.clock.advance(Math.max(0, STAGE_START_TIMEOUT_MS - run.clock.nowMs));
      }
      const finalFrame = await run.finished;

      const expectation = expectedFrames(reply, events);
      assert.deepEqual(run.frames.map((frame) => frame.type), expectation.frames);
      if (expectation.waitedMs !== undefined) {
        assert.equal(finalFrame.type === "agent.spawn.pending" ? finalFrame.waitedMs : undefined, expectation.waitedMs);
      }

      let reached: ModelStage = "sent";
      for (const frame of run.frames) {
        const stage = stageOf(frame);
        assert.ok(STAGE_RANK[stage] >= STAGE_RANK[reached], `${frame.type} moved the stage back from ${reached}`);
        reached = stage;
      }
      if (reached === "started") {
        assert.ok(
          sessionShownAt !== undefined && sessionShownAt < STAGE_START_TIMEOUT_MS,
          "started without the feed showing the agent's session in time",
        );
      }
    },
  ), { numRuns: 150 });
});
