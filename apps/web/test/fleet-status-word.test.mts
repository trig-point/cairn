import assert from "node:assert/strict";
import test from "node:test";

import type { AgentAssignment, AgentLiveness, FeedState } from "../src/shared/fleet/model.ts";
import { statusWord, type StatusTone, type StatusWordRow } from "../src/shared/fleet/statusWord.ts";

type Expected = readonly [FeedState, AgentLiveness, AgentAssignment, boolean, string, StatusTone];

// Written from the operator's list (CAI-2685), never from statusWord: working and background are
// green, idle and starting gray, question yellow, blocked and input unknown red, and a row with no
// assignment on a stopped feed or an unknown process reads unknown in red, launching or not.
const expected: readonly Expected[] = [
  ["live", "pending", "waiting", false, "starting", "ink-2"],
  ["live", "pending", "waiting", true, "starting", "ink-2"],
  ["live", "pending", "working", false, "working", "ok"],
  ["live", "pending", "working", true, "background", "ok"],
  ["live", "pending", "question", false, "question", "caution"],
  ["live", "pending", "question", true, "question", "caution"],
  ["live", "pending", "blocked", false, "blocked", "needs-human"],
  ["live", "pending", "blocked", true, "blocked", "needs-human"],
  ["live", "pending", "unknown", false, "input unknown", "needs-human"],
  ["live", "pending", "unknown", true, "input unknown", "needs-human"],
  ["live", "starting", "waiting", false, "starting", "ink-2"],
  ["live", "starting", "waiting", true, "starting", "ink-2"],
  ["live", "starting", "working", false, "working", "ok"],
  ["live", "starting", "working", true, "background", "ok"],
  ["live", "starting", "question", false, "question", "caution"],
  ["live", "starting", "question", true, "question", "caution"],
  ["live", "starting", "blocked", false, "blocked", "needs-human"],
  ["live", "starting", "blocked", true, "blocked", "needs-human"],
  ["live", "starting", "unknown", false, "input unknown", "needs-human"],
  ["live", "starting", "unknown", true, "input unknown", "needs-human"],
  ["live", "live", "waiting", false, "idle", "ink-2"],
  ["live", "live", "waiting", true, "idle", "ink-2"],
  ["live", "live", "working", false, "working", "ok"],
  ["live", "live", "working", true, "background", "ok"],
  ["live", "live", "question", false, "question", "caution"],
  ["live", "live", "question", true, "question", "caution"],
  ["live", "live", "blocked", false, "blocked", "needs-human"],
  ["live", "live", "blocked", true, "blocked", "needs-human"],
  ["live", "live", "unknown", false, "input unknown", "needs-human"],
  ["live", "live", "unknown", true, "input unknown", "needs-human"],
  ["live", "idle", "waiting", false, "idle", "ink-2"],
  ["live", "idle", "waiting", true, "idle", "ink-2"],
  ["live", "idle", "working", false, "working", "ok"],
  ["live", "idle", "working", true, "background", "ok"],
  ["live", "idle", "question", false, "question", "caution"],
  ["live", "idle", "question", true, "question", "caution"],
  ["live", "idle", "blocked", false, "blocked", "needs-human"],
  ["live", "idle", "blocked", true, "blocked", "needs-human"],
  ["live", "idle", "unknown", false, "input unknown", "needs-human"],
  ["live", "idle", "unknown", true, "input unknown", "needs-human"],
  ["live", "unknown", "waiting", false, "unknown", "needs-human"],
  ["live", "unknown", "waiting", true, "unknown", "needs-human"],
  ["live", "unknown", "working", false, "working", "ok"],
  ["live", "unknown", "working", true, "background", "ok"],
  ["live", "unknown", "question", false, "question", "caution"],
  ["live", "unknown", "question", true, "question", "caution"],
  ["live", "unknown", "blocked", false, "blocked", "needs-human"],
  ["live", "unknown", "blocked", true, "blocked", "needs-human"],
  ["live", "unknown", "unknown", false, "input unknown", "needs-human"],
  ["live", "unknown", "unknown", true, "input unknown", "needs-human"],
  ["dropped", "pending", "waiting", false, "unknown", "needs-human"],
  ["dropped", "pending", "waiting", true, "unknown", "needs-human"],
  ["dropped", "pending", "working", false, "working", "ok"],
  ["dropped", "pending", "working", true, "background", "ok"],
  ["dropped", "pending", "question", false, "question", "caution"],
  ["dropped", "pending", "question", true, "question", "caution"],
  ["dropped", "pending", "blocked", false, "blocked", "needs-human"],
  ["dropped", "pending", "blocked", true, "blocked", "needs-human"],
  ["dropped", "pending", "unknown", false, "input unknown", "needs-human"],
  ["dropped", "pending", "unknown", true, "input unknown", "needs-human"],
  ["dropped", "starting", "waiting", false, "unknown", "needs-human"],
  ["dropped", "starting", "waiting", true, "unknown", "needs-human"],
  ["dropped", "starting", "working", false, "working", "ok"],
  ["dropped", "starting", "working", true, "background", "ok"],
  ["dropped", "starting", "question", false, "question", "caution"],
  ["dropped", "starting", "question", true, "question", "caution"],
  ["dropped", "starting", "blocked", false, "blocked", "needs-human"],
  ["dropped", "starting", "blocked", true, "blocked", "needs-human"],
  ["dropped", "starting", "unknown", false, "input unknown", "needs-human"],
  ["dropped", "starting", "unknown", true, "input unknown", "needs-human"],
  ["dropped", "live", "waiting", false, "unknown", "needs-human"],
  ["dropped", "live", "waiting", true, "unknown", "needs-human"],
  ["dropped", "live", "working", false, "working", "ok"],
  ["dropped", "live", "working", true, "background", "ok"],
  ["dropped", "live", "question", false, "question", "caution"],
  ["dropped", "live", "question", true, "question", "caution"],
  ["dropped", "live", "blocked", false, "blocked", "needs-human"],
  ["dropped", "live", "blocked", true, "blocked", "needs-human"],
  ["dropped", "live", "unknown", false, "input unknown", "needs-human"],
  ["dropped", "live", "unknown", true, "input unknown", "needs-human"],
  ["dropped", "idle", "waiting", false, "unknown", "needs-human"],
  ["dropped", "idle", "waiting", true, "unknown", "needs-human"],
  ["dropped", "idle", "working", false, "working", "ok"],
  ["dropped", "idle", "working", true, "background", "ok"],
  ["dropped", "idle", "question", false, "question", "caution"],
  ["dropped", "idle", "question", true, "question", "caution"],
  ["dropped", "idle", "blocked", false, "blocked", "needs-human"],
  ["dropped", "idle", "blocked", true, "blocked", "needs-human"],
  ["dropped", "idle", "unknown", false, "input unknown", "needs-human"],
  ["dropped", "idle", "unknown", true, "input unknown", "needs-human"],
  ["dropped", "unknown", "waiting", false, "unknown", "needs-human"],
  ["dropped", "unknown", "waiting", true, "unknown", "needs-human"],
  ["dropped", "unknown", "working", false, "working", "ok"],
  ["dropped", "unknown", "working", true, "background", "ok"],
  ["dropped", "unknown", "question", false, "question", "caution"],
  ["dropped", "unknown", "question", true, "question", "caution"],
  ["dropped", "unknown", "blocked", false, "blocked", "needs-human"],
  ["dropped", "unknown", "blocked", true, "blocked", "needs-human"],
  ["dropped", "unknown", "unknown", false, "input unknown", "needs-human"],
  ["dropped", "unknown", "unknown", true, "input unknown", "needs-human"],
  ["unreachable", "pending", "waiting", false, "unknown", "needs-human"],
  ["unreachable", "pending", "waiting", true, "unknown", "needs-human"],
  ["unreachable", "pending", "working", false, "working", "ok"],
  ["unreachable", "pending", "working", true, "background", "ok"],
  ["unreachable", "pending", "question", false, "question", "caution"],
  ["unreachable", "pending", "question", true, "question", "caution"],
  ["unreachable", "pending", "blocked", false, "blocked", "needs-human"],
  ["unreachable", "pending", "blocked", true, "blocked", "needs-human"],
  ["unreachable", "pending", "unknown", false, "input unknown", "needs-human"],
  ["unreachable", "pending", "unknown", true, "input unknown", "needs-human"],
  ["unreachable", "starting", "waiting", false, "unknown", "needs-human"],
  ["unreachable", "starting", "waiting", true, "unknown", "needs-human"],
  ["unreachable", "starting", "working", false, "working", "ok"],
  ["unreachable", "starting", "working", true, "background", "ok"],
  ["unreachable", "starting", "question", false, "question", "caution"],
  ["unreachable", "starting", "question", true, "question", "caution"],
  ["unreachable", "starting", "blocked", false, "blocked", "needs-human"],
  ["unreachable", "starting", "blocked", true, "blocked", "needs-human"],
  ["unreachable", "starting", "unknown", false, "input unknown", "needs-human"],
  ["unreachable", "starting", "unknown", true, "input unknown", "needs-human"],
  ["unreachable", "live", "waiting", false, "unknown", "needs-human"],
  ["unreachable", "live", "waiting", true, "unknown", "needs-human"],
  ["unreachable", "live", "working", false, "working", "ok"],
  ["unreachable", "live", "working", true, "background", "ok"],
  ["unreachable", "live", "question", false, "question", "caution"],
  ["unreachable", "live", "question", true, "question", "caution"],
  ["unreachable", "live", "blocked", false, "blocked", "needs-human"],
  ["unreachable", "live", "blocked", true, "blocked", "needs-human"],
  ["unreachable", "live", "unknown", false, "input unknown", "needs-human"],
  ["unreachable", "live", "unknown", true, "input unknown", "needs-human"],
  ["unreachable", "idle", "waiting", false, "unknown", "needs-human"],
  ["unreachable", "idle", "waiting", true, "unknown", "needs-human"],
  ["unreachable", "idle", "working", false, "working", "ok"],
  ["unreachable", "idle", "working", true, "background", "ok"],
  ["unreachable", "idle", "question", false, "question", "caution"],
  ["unreachable", "idle", "question", true, "question", "caution"],
  ["unreachable", "idle", "blocked", false, "blocked", "needs-human"],
  ["unreachable", "idle", "blocked", true, "blocked", "needs-human"],
  ["unreachable", "idle", "unknown", false, "input unknown", "needs-human"],
  ["unreachable", "idle", "unknown", true, "input unknown", "needs-human"],
  ["unreachable", "unknown", "waiting", false, "unknown", "needs-human"],
  ["unreachable", "unknown", "waiting", true, "unknown", "needs-human"],
  ["unreachable", "unknown", "working", false, "working", "ok"],
  ["unreachable", "unknown", "working", true, "background", "ok"],
  ["unreachable", "unknown", "question", false, "question", "caution"],
  ["unreachable", "unknown", "question", true, "question", "caution"],
  ["unreachable", "unknown", "blocked", false, "blocked", "needs-human"],
  ["unreachable", "unknown", "blocked", true, "blocked", "needs-human"],
  ["unreachable", "unknown", "unknown", false, "input unknown", "needs-human"],
  ["unreachable", "unknown", "unknown", true, "input unknown", "needs-human"],
];

// Keyed by each union, so a new feed, liveness or assignment fails to compile until it is listed.

function rowOf(feed: FeedState, liveness: AgentLiveness, assignment: AgentAssignment, background: boolean): StatusWordRow {
  return {
    feed,
    liveness,
    assignment,
    hasWorked: false,
    inputReady: false,
    agentKind: "claude",
    ...(background ? { background: true } : {}),
    ...(assignment === "unknown" ? { inputUnknownReason: "screen-unreadable" } : {}),
  };
}

void test("each combination reads its one word in its colour", () => {
  const misread = expected.flatMap(([feed, liveness, assignment, background, word, tone]) => {
    const reading = statusWord(rowOf(feed, liveness, assignment, background));
    return reading.word === word && reading.tone === tone
      ? []
      : [`${feed}/${liveness}/${assignment}/${String(background)}: ${reading.word} ${reading.tone}, expected ${word} ${tone}`];
  });
  assert.deepEqual(misread, []);
});

type WaitingExpected = readonly [FeedState, AgentLiveness, boolean, boolean, string, StatusTone];

// The waiting assignment by feed, liveness, hasWorked and inputReady, written from the ruling: a stopped
// feed or an unknown process reads unknown; pending reads starting; a sessionless agent that has run a
// turn reads running, one ready at its prompt reads idle, and one still launching reads starting.
const waitingExpected: readonly WaitingExpected[] = [
  ["live", "pending", false, false, "starting", "ink-2"],
  ["live", "pending", false, true, "starting", "ink-2"],
  ["live", "pending", true, false, "starting", "ink-2"],
  ["live", "pending", true, true, "starting", "ink-2"],
  ["live", "starting", false, false, "starting", "ink-2"],
  ["live", "starting", false, true, "idle", "ink-2"],
  ["live", "starting", true, false, "running", "ink-2"],
  ["live", "starting", true, true, "running", "ink-2"],
  ["live", "live", false, false, "idle", "ink-2"],
  ["live", "live", false, true, "idle", "ink-2"],
  ["live", "live", true, false, "idle", "ink-2"],
  ["live", "live", true, true, "idle", "ink-2"],
  ["live", "idle", false, false, "idle", "ink-2"],
  ["live", "idle", false, true, "idle", "ink-2"],
  ["live", "idle", true, false, "idle", "ink-2"],
  ["live", "idle", true, true, "idle", "ink-2"],
  ["live", "unknown", false, false, "unknown", "needs-human"],
  ["live", "unknown", false, true, "unknown", "needs-human"],
  ["live", "unknown", true, false, "unknown", "needs-human"],
  ["live", "unknown", true, true, "unknown", "needs-human"],
  ["dropped", "pending", false, false, "unknown", "needs-human"],
  ["dropped", "pending", false, true, "unknown", "needs-human"],
  ["dropped", "pending", true, false, "unknown", "needs-human"],
  ["dropped", "pending", true, true, "unknown", "needs-human"],
  ["dropped", "starting", false, false, "unknown", "needs-human"],
  ["dropped", "starting", false, true, "unknown", "needs-human"],
  ["dropped", "starting", true, false, "unknown", "needs-human"],
  ["dropped", "starting", true, true, "unknown", "needs-human"],
  ["dropped", "live", false, false, "unknown", "needs-human"],
  ["dropped", "live", false, true, "unknown", "needs-human"],
  ["dropped", "live", true, false, "unknown", "needs-human"],
  ["dropped", "live", true, true, "unknown", "needs-human"],
  ["dropped", "idle", false, false, "unknown", "needs-human"],
  ["dropped", "idle", false, true, "unknown", "needs-human"],
  ["dropped", "idle", true, false, "unknown", "needs-human"],
  ["dropped", "idle", true, true, "unknown", "needs-human"],
  ["dropped", "unknown", false, false, "unknown", "needs-human"],
  ["dropped", "unknown", false, true, "unknown", "needs-human"],
  ["dropped", "unknown", true, false, "unknown", "needs-human"],
  ["dropped", "unknown", true, true, "unknown", "needs-human"],
  ["unreachable", "pending", false, false, "unknown", "needs-human"],
  ["unreachable", "pending", false, true, "unknown", "needs-human"],
  ["unreachable", "pending", true, false, "unknown", "needs-human"],
  ["unreachable", "pending", true, true, "unknown", "needs-human"],
  ["unreachable", "starting", false, false, "unknown", "needs-human"],
  ["unreachable", "starting", false, true, "unknown", "needs-human"],
  ["unreachable", "starting", true, false, "unknown", "needs-human"],
  ["unreachable", "starting", true, true, "unknown", "needs-human"],
  ["unreachable", "live", false, false, "unknown", "needs-human"],
  ["unreachable", "live", false, true, "unknown", "needs-human"],
  ["unreachable", "live", true, false, "unknown", "needs-human"],
  ["unreachable", "live", true, true, "unknown", "needs-human"],
  ["unreachable", "idle", false, false, "unknown", "needs-human"],
  ["unreachable", "idle", false, true, "unknown", "needs-human"],
  ["unreachable", "idle", true, false, "unknown", "needs-human"],
  ["unreachable", "idle", true, true, "unknown", "needs-human"],
  ["unreachable", "unknown", false, false, "unknown", "needs-human"],
  ["unreachable", "unknown", false, true, "unknown", "needs-human"],
  ["unreachable", "unknown", true, false, "unknown", "needs-human"],
  ["unreachable", "unknown", true, true, "unknown", "needs-human"],
];

void test("each waiting combination reads its one word in its colour", () => {
  const misread = waitingExpected.flatMap(([feed, liveness, hasWorked, inputReady, word, tone]) => {
    const reading = statusWord({ ...rowOf(feed, liveness, "waiting", false), hasWorked, inputReady });
    return reading.word === word && reading.tone === tone
      ? []
      : [`${feed}/${liveness}/${String(hasWorked)}/${String(inputReady)}: ${reading.word} ${reading.tone}, expected ${word} ${tone}`];
  });
  assert.deepEqual(misread, []);
});

// Test contract corrected because: CAI-7168, the operator ruled that every page uses the rail's words, so this reads "in PR".
void test("a lane at rest with an open pull request reads in PR, and any busier or unread state keeps its own word", () => {
  const lane = (overrides: Partial<StatusWordRow> = {}): StatusWordRow =>
    ({ feed: "live", liveness: "idle", assignment: "waiting", reviewPullRequest: 798, ...overrides });
  const run = { label: "web tests", elapsedSeconds: 1 };
  assert.deepEqual(
    [lane(), lane({ assignment: "working" }), lane({ assignment: "blocked" }), lane({ activeRun: run }), lane({ feed: "dropped" })]
      .map((row) => statusWord(row).word),
    ["in PR", "working", "blocked", "idle", "unknown"],
  );
});

void test("a resting lane waiting for a merge batch keeps its pull request number", () => {
  const lane: StatusWordRow = { feed: "live", liveness: "idle", assignment: "waiting", reviewPullRequest: 42, reviewQueueWaiting: true };
  assert.deepEqual(statusWord(lane), { word: "waiting for batch", tone: "ink-2", title: "pull request #42" });
  assert.equal(statusWord({ feed: "live", liveness: "idle", assignment: "waiting", reviewQueueWaiting: true }).word, "idle");
});
