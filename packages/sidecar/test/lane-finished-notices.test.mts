import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { herdrSessionSourceFor } from "@cairn/contract";
import { hostInboxStorage, openInbox } from "../src/director-inbox.ts";
import { FeedConsumer, QUESTION_DISCOVERY_SCHEDULE_MS, type ListedTurn, type RawAgentSnapshot } from "../src/feed/index.ts";
import { TurnCheckpointStore } from "../src/feed/turn-checkpoint.ts";
import { TURN_CHECKPOINT_MAX_AGE_MS, TurnCompletions } from "../src/feed/turn-completions.ts";
import { LaneFinishedNotices, PARENT_WAIT_MS, SHELL_HOLD_MS } from "../src/router/lane-finished-notices.ts";
import { ReportAttemptSource, type NoticeDelivery, type NoticeReceipts, type ReportAttemptListener, type ReportOutcome } from "../src/router/report-prompts.ts";
import { agentList, paneClosed, rawAgent, readPromptFixture, RecordingQuestionObserver, ScriptedFeedSource, ScriptedPaneReader, withFakeClock } from "./feed-question-harness.mts";
import { SteppedClock } from "./spawn-stages-harness.mts";

type Row = Readonly<{ at: string; status: RawAgentSnapshot["agent_status"]; completion_seq: number | null; state_change_seq: number }
  | { at: string; status_event: RawAgentSnapshot["agent_status"] }>;
/** Herdr agent.list rows and status events recorded live through Cairn's socket feed source, in arrival order. */
const TRACES = JSON.parse(readFileSync(new URL("./fixtures/herdr-turns.json", import.meta.url), "utf8")) as Record<string, readonly Row[]>;
type CodexLaunch = Readonly<{ launchRecord: { agent_status: RawAgentSnapshot["agent_status"]; state_change_seq: number };
  events: readonly { data: { agent_status: RawAgentSnapshot["agent_status"] } }[] }>;
const CODEX_LAUNCHES = JSON.parse(readFileSync(new URL("./fixtures/cai-2129-codex-status-sequences.json", import.meta.url), "utf8")) as Record<"unpromptedLaunch", CodexLaunch>;

const LANE_NODE = "lane-machine";
const PARENT_NODE = "m5";
const START = "2026-12-10T12:20:00.000Z";
const PARENT = { nodeId: PARENT_NODE, sessionId: "session-orch", occurrenceId: "" };
const orchestrator = rawAgent("orch", { role: "orchestrator" });
const lane = rawAgent("lane", { role: "lane", parent_node: PARENT_NODE, parent_name: "agent-orch" });
const reportSender = { nodeId: LANE_NODE, sessionId: "session-lane", occurrenceId: "unused" };
/** A second sessionful agent on the lane's machine, so a control-leg replacement's successor list can omit it. */
const sibling = rawAgent("sibling", { role: "lane", parent_node: PARENT_NODE, parent_name: "agent-orch" });

type Step = Partial<Pick<RawAgentSnapshot, "agent_status" | "completion_seq" | "state_change_seq" | "claude_session_status">> & { at?: string };

type Checkpoint = Readonly<{ path: string; wall: { ms: number }; logs: string[] }>;

/** A real FeedConsumer over scripted daemon lists, a stepped clock, and a report queue that records notices. */
function world({ parentListed = true, parentRole = "orchestrator", settleNotices = true, checkpoint, subscribed = true, reopens = true, messageSources, messageWaiting, readApiErrorTurn, reader, storeNotice }:
  { parentListed?: boolean; parentRole?: "orchestrator" | "director"; settleNotices?: boolean; checkpoint?: Checkpoint; subscribed?: boolean; reopens?: boolean;
    messageSources?: readonly ReportAttemptSource[]; messageWaiting?: () => boolean;
    readApiErrorTurn?: () => "pending" | "stopped" | "fine"; reader?: ScriptedPaneReader; storeNotice?: (text: string, delivery: NoticeDelivery | undefined) => void } = {}) {
  const laneSource = new ScriptedFeedSource(LANE_NODE);
  const parentSource = new ScriptedFeedSource(PARENT_NODE);
  let listAt = START;
  const store = checkpoint === undefined ? undefined
    : new TurnCheckpointStore({ path: checkpoint.path, nowMs: () => checkpoint.wall.ms, onDiagnostic: (message, error) => checkpoint.logs.push(error instanceof Error ? `${message}: ${error.message}` : message) });
  const consumer = new FeedConsumer([laneSource, parentSource], { heartbeatSilenceMs: 3_600_000, now: () => listAt,
    ...(store === undefined ? {} : { turnCheckpoint: store }),
    ...(reader === undefined ? {} : { question: { reader, observer: new RecordingQuestionObserver(), paneReadLines: 80 } }) });
  const clock = new SteppedClock();
  const sent: { text: string; to: string; receipts: NoticeReceipts | undefined }[] = [];
  let attempts: ReportAttemptListener | undefined;
  const subscribe = (): LaneFinishedNotices => new LaneFinishedNotices({
    feed: consumer, now: () => new Date(Date.parse(START) + clock.nowMs), timer: clock.timer, messageSources, messageWaiting, readApiErrorTurn,
    reports: {
      onReportAttempts: (listener) => { attempts = listener; return () => { attempts = undefined; }; },
      submitNotice: (target, text, receipts, delivery) => {
        storeNotice?.(text, delivery);
        assert.match(target.sessionId, /^session-orch/u);
        sent.push({ text, to: target.sessionId, receipts });
        // A message after each notice keeps the lane owed, so a finish counted twice still shows.
        if (reopens) message("written");
        if (settleNotices) { receipts?.written(); receipts?.settled("written"); }
      },
    },
  });
  let attemptCount = 0;
  /** A message sent through Cairn to the lane: queued, then settled as the report queue saw it end. */
  const message = (outcome: ReportOutcome | "pending" = "written"): string => {
    attemptCount += 1;
    const attemptId = `attempt-${attemptCount}`;
    attempts?.queued({ attemptId, sendId: attemptId, senderNodeId: PARENT_NODE, sender: undefined, completionHeadline: undefined,
      target: { nodeId: LANE_NODE, sessionId: "session-lane", occurrenceId: undefined } });
    if (outcome !== "pending") attempts?.settled(attemptId, outcome, false);
    return attemptId;
  };
  let notices: LaneFinishedNotices | undefined = subscribed ? subscribe() : undefined;
  laneSource.open(1);
  parentSource.open(1);
  if (parentListed) parentSource.emit(agentList([{ ...orchestrator, role: parentRole }]));
  return {
    consumer, clock, laneSource, parentSource, sent,
    get notices(): LaneFinishedNotices { assert.ok(notices !== undefined, "the notices are subscribed"); return notices; },
    subscribe() { notices = subscribe(); },
    texts: () => sent.map(({ text }) => text),
    indexedAttempts: () => (notices as unknown as { attempts: Map<string, unknown> }).attempts.size,
    list(step: Step, extra: Partial<RawAgentSnapshot> = {}, fresh?: boolean, others: readonly RawAgentSnapshot[] = []) {
      const { at, ...fields } = step;
      listAt = at ?? listAt;
      laneSource.emit({ ...agentList([{ ...lane, ...extra, ...fields }, ...others]), ...(fresh === undefined ? {} : { fresh }) });
    },
    statusEvent(status: RawAgentSnapshot["agent_status"]) {
      laneSource.emit({ event: "pane.agent_status_changed", data: { pane_id: lane.pane_id, workspace_id: lane.workspace_id, agent_status: status } });
    },
    report(sender: typeof reportSender | null = reportSender, target = PARENT, completionSendId?: string): string {
      attemptCount += 1;
      const attemptId = `attempt-${attemptCount}`;
      attempts?.queued({ attemptId, sendId: completionSendId ?? attemptId, senderNodeId: LANE_NODE, sender: sender ?? undefined, target,
        completionHeadline: completionSendId === undefined ? undefined : "DONE" });
      return attemptId;
    },
    message,
    settle(attemptId: string, outcome: ReportOutcome, closing = false) { attempts?.settled(attemptId, outcome, closing); },
    /** Compose's shutdown order: the checkpoint freezes, the notices close, then the consumer and the store. */
    close() { consumer.freezeTurnCheckpoint(); notices?.close(); consumer.close(); store?.close(); },
  };
}

const step = (row: Extract<Row, { status: unknown }>): Step => ({ at: row.at, agent_status: row.status, state_change_seq: row.state_change_seq,
  ...(row.completion_seq === null ? {} : { completion_seq: row.completion_seq }) });
const turn = (completion: number, at?: string): Step => ({ agent_status: "done", completion_seq: completion, state_change_seq: completion, ...(at === undefined ? {} : { at }) });
const busy: Step = { agent_status: "working", state_change_seq: 1 };

const gemini = { agent: "agy", agent_session: { ...lane.agent_session!, agent: "agy", source: "herdr:antigravity_cli" } };
const geminiTimer = readPromptFixture("agy-task-strip-plain.txt");
const geminiCommand = geminiTimer.replace("8m timer running", "watch build running");
const geminiEmpty = readPromptFixture("agy-1.5.27-empty-plain.txt");

void test("Gemini waits for a background command and sends once when its prompt returns", async () => {
  assert.equal(gemini.agent_session.source, herdrSessionSourceFor("gemini"));
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      assert.equal(live.texts().length, 0);
      reader.settleOldest(geminiCommand); await clock.flush();
      assert.equal(live.texts().length, 0);
      live.list(turn(2), gemini); live.list(turn(2), gemini); live.list(turn(2), gemini);
      assert.equal(live.texts().length, 0);
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.texts().length, 1);
      live.list(turn(2), gemini);
      assert.equal(live.texts().length, 1);
    } finally { live.close(); }
  });
});

void test("Gemini sends after the post-turn read finds a passive timer", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      assert.equal(live.texts().length, 0);
      reader.settleOldest(geminiTimer); await clock.flush();
      assert.equal(live.texts().length, 1);
    } finally { live.close(); }
  });
});

void test("Gemini sends an expiry notice for a continuing background task", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      reader.settleOldest(geminiCommand); await clock.flush();
      assert.equal(live.texts().length, 0);
      live.clock.advance(SHELL_HOLD_MS);
      assert.equal(live.texts().length, 1);
      assert.match(live.texts()[0]!, /A background task may still be running\.$/u);
    } finally { live.close(); }
  });
});

void test("Gemini cancels a held notice for a new turn or a written report", async () => {
  for (const action of ["working", "status-event", "report"] as const) await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      reader.settleOldest(geminiCommand); await clock.flush();
      assert.equal(live.texts().length, 0);
      if (action === "working") live.list(busy, gemini);
      else if (action === "status-event") live.statusEvent("working");
      else {
        live.settle(live.report(), "written");
        await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
        reader.settleOldest(geminiEmpty); await clock.flush();
      }
      live.clock.advance(SHELL_HOLD_MS);
      assert.equal(live.texts().length, 0, action);
    } finally { live.close(); }
  });
});

void test("Gemini unreadable reads give up after three lists", async () => {
  for (const unreadable of ["failed", "unrecognized"] as const) await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      if (unreadable === "failed") reader.failOldest();
      else reader.settleOldest(readPromptFixture("agy-mid-redraw-plain.txt"));
      await clock.flush();
      assert.equal(live.texts().length, 0);
      live.list(turn(2), gemini); live.list(turn(2), gemini);
      assert.equal(live.texts().length, 0);
      live.list(turn(2), gemini);
      assert.equal(live.texts().length, 1);
    } finally { live.close(); }
  });
});

void test("Gemini without a screen reader sends immediately", () => {
  const live = world();
  try {
    live.list(busy, gemini); live.list(turn(2), gemini);
    assert.equal(live.texts().length, 1);
  } finally { live.close(); }
});

void test("Gemini ignores an idle screen read from before the finished turn", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(turn(1), gemini); reader.settleOldest(geminiEmpty); await clock.flush();
      live.list(busy, gemini); live.list(turn(2), gemini);
      assert.equal(live.texts().length, 0);
      reader.settleOldest(geminiCommand); await clock.flush();
      assert.equal(live.texts().length, 0);
    } finally { live.close(); }
  });
});

void test("another terminal working does not release a Gemini background task", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    const other = { ...lane, ...gemini, terminal_id: "terminal-other", pane_id: "pane-other", agent_status: "working" as const };
    try {
      live.list(busy, gemini, undefined, [other]);
      live.list(turn(2), gemini, undefined, [other]);
      reader.settleOldest(geminiCommand); await clock.flush();
      live.list(turn(2), gemini, undefined, [other]);
      assert.equal(live.texts().length, 0);
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.texts().length, 1);
    } finally { live.close(); }
  });
});

void test("a Gemini read that never settles reaches the hold limit", () => {
  const reader = new ScriptedPaneReader(); reader.manual = true;
  const live = world({ reader });
  try {
    live.list(busy, gemini); live.list(turn(2), gemini);
    assert.equal(live.texts().length, 0);
    live.clock.advance(SHELL_HOLD_MS);
    assert.equal(live.texts().length, 1);
    assert.match(live.texts()[0]!, /Its screen could not be read before the hold expired\.$/u);
  } finally { live.close(); }
});

void test("a Gemini running turn has its own expiry wording", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      reader.settleOldest(readPromptFixture("agy-queued-turn-plain.txt")); await clock.flush();
      live.clock.advance(SHELL_HOLD_MS);
      assert.equal(live.texts().length, 1);
      assert.match(live.texts()[0]!, /Its turn may still be running\.$/u);
    } finally { live.close(); }
  });
});

void test("a Gemini background hold releases after a feed reconnect", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      reader.settleOldest(geminiCommand); await clock.flush();
      live.laneSource.close("connection lost"); live.laneSource.open(2);
      live.list(turn(2), gemini);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.texts().length, 1);
    } finally { live.close(); }
  });
});

void test("a Gemini done-to-done finish waits for a read issued after completion", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list({ agent_status: "done", completion_seq: 1, state_change_seq: 1 }, gemini);
      live.list({ agent_status: "done", completion_seq: 2, state_change_seq: 1 }, gemini);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.texts().length, 0);
      reader.settleOldest(geminiCommand); await clock.flush();
      assert.equal(live.texts().length, 0);
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.texts().length, 1);
    } finally { live.close(); }
  });
});

void test("a Gemini screen showing a turn keeps the held notice until the prompt returns", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      reader.settleOldest(geminiCommand); await clock.flush();
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
      reader.settleOldest(readPromptFixture("agy-queued-turn-plain.txt")); await clock.flush();
      assert.equal(live.texts().length, 0);
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[2]! - QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.texts().length, 1);
    } finally { live.close(); }
  });
});

void test("a screen read started before a Gemini finish cannot release its notice", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(turn(1), gemini);
      live.list(busy, gemini);
      live.list(turn(2), gemini);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.texts().length, 0);
      reader.settleOldest(geminiCommand); await clock.flush();
      live.list(turn(2), gemini); live.list(turn(2), gemini); live.list(turn(2), gemini);
      assert.equal(live.texts().length, 0);
    } finally { live.close(); }
  });
});

void test("pending Gemini reads survive three lists and release only after the fresh read", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      live.list(turn(2), gemini); live.list(turn(2), gemini); live.list(turn(2), gemini);
      assert.equal(live.texts().length, 0);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.texts().length, 1);
    } finally { live.close(); }
  });
});

void test("a non-waiting Gemini completion sends without a screen hold", () => {
  const reader = new ScriptedPaneReader(); reader.manual = true;
  const live = world({ reader });
  try {
    live.list({ ...busy, completion_seq: 1 }, gemini);
    live.list({ agent_status: "working", completion_seq: 2, state_change_seq: 2 }, gemini);
    assert.equal(reader.pendingCount, 0);
    assert.equal(live.texts().length, 1);
  } finally { live.close(); }
});

void test("a Gemini finish awaiting message delivery survives a later working status", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    let waiting = true;
    const live = world({ reader, messageWaiting: () => waiting });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.texts().length, 0);
      live.statusEvent("working");
      waiting = false;
      live.list({ agent_status: "working", completion_seq: 2, state_change_seq: 3 }, gemini);
      assert.equal(live.texts().length, 1);
    } finally { live.close(); }
  });
});

void test("a blocked status cancels an actively held Gemini finish", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini);
      reader.settleOldest(geminiCommand); await clock.flush();
      live.statusEvent("blocked");
      live.clock.advance(SHELL_HOLD_MS);
      assert.equal(live.texts().length, 0);
    } finally { live.close(); }
  });
});

void test("a second Gemini completion preserves idle while waiting for a fresh read", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    const browserStates: string[] = [];
    const unsubscribe = live.consumer.subscribe(({ nodeId, message }) => {
      if (nodeId === LANE_NODE && message.type === "agent.state") browserStates.push(message.state);
    }, { browserDisplay: true });
    try {
      live.list(turn(1), gemini); reader.settleOldest(geminiEmpty); await clock.flush();
      live.list(turn(2), gemini);
      assert.equal(browserStates.at(-1), "waiting");
      assert.equal(live.texts().length, 0);
      reader.failOldest(); await clock.flush();
      assert.equal(browserStates.at(-1), "waiting");
      const screen = live.consumer.getRoster({ screenOnly: true }).find(row => row.nodeId === LANE_NODE)?.message;
      assert.deepEqual([screen?.state, screen?.unknownReason], ["unknown", "screen-unreadable"]);
      assert.equal(live.consumer.inputUnconfirmedForAgent(LANE_NODE, lane.terminal_id), true);
      assert.equal(live.texts().length, 0);
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.consumer.inputUnconfirmedForAgent(LANE_NODE, lane.terminal_id), false);
      assert.equal(live.texts().length, 1);
      assert.match(live.texts()[0]!, /finished its turn/u);
      reader.screens.set(lane.pane_id, geminiEmpty);
      reader.manual = false;
      live.list(turn(2), gemini);
      await clock.flush();
      assert.equal(live.texts().length, 1);
    } finally { unsubscribe(); live.close(); }
  });
});

void test("a replacement Gemini session cannot settle the previous session's hold", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const live = world({ reader });
    const replacement = { ...gemini, agent_session: { ...gemini.agent_session, value: "session-replacement" } };
    try {
      live.list(busy, gemini, undefined, [sibling]); live.list(turn(2), gemini, undefined, [sibling]);
      reader.settleOldest(geminiCommand); await clock.flush();
      live.consumer.evictSessionlessRecords(LANE_NODE);
      live.list(turn(1), replacement);
      reader.settleOldest(geminiEmpty); await clock.flush();
      assert.equal(live.texts().length, 0);
      live.clock.advance(SHELL_HOLD_MS);
      assert.equal(live.texts().length, 1);
      assert.match(live.texts()[0]!, /A background task may still be running\.$/u);
    } finally { live.close(); }
  });
});

void test("a Gemini background hold releases on a post-discovery reread", async () => {
  await withFakeClock(async clock => {
    const reader = new ScriptedPaneReader();
    reader.screens.set(lane.pane_id, geminiCommand);
    const live = world({ reader });
    try {
      live.list(busy, gemini); live.list(turn(2), gemini); await clock.flush();
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
      assert.equal(live.texts().length, 0);
      reader.screens.set(lane.pane_id, geminiEmpty);
      live.list({ ...turn(2), at: "2026-12-10T12:22:00.000Z" }, gemini);
      await clock.flush();
      assert.equal(live.texts().length, 1);
    } finally { live.close(); }
  });
});

void test("a delayed failed turn replaces the normal finish notice within two lists", () => {
  let reading: "pending" | "stopped" | "fine" = "pending";
  const lane = world({ readApiErrorTurn: () => reading });
  try {
    lane.list(busy);
    lane.list(turn(2));
    assert.deepEqual(lane.texts(), []);
    lane.list(turn(2));
    reading = "stopped";
    lane.list(turn(2));
    assert.deepEqual(lane.texts(), []);
  } finally {
    lane.close();
  }
});

void test("an unread turn falls back to the normal finish notice after two lists", () => {
  const lane = world({ readApiErrorTurn: () => "pending" });
  try {
    lane.list(busy);
    lane.list(turn(2));
    lane.list(turn(2));
    assert.deepEqual(lane.texts(), []);
    lane.list(turn(2));
    assert.match(lane.texts()[0] ?? "", /finished its turn/u);
    lane.list(turn(2));
    assert.equal(lane.texts().length, 1);
  } finally {
    lane.close();
  }
});

void test("a second terminal does not spend a second list of the API error grace period", () => {
  const live = world({ readApiErrorTurn: () => "pending" });
  const duplicate = { ...sibling, agent_session: lane.agent_session!, agent_status: "idle" as const, completion_seq: 1 };
  try {
    live.list(busy, {}, undefined, [duplicate]);
    live.list(turn(2), {}, undefined, [duplicate]);
    live.list(turn(2), {}, undefined, [duplicate]);
    assert.deepEqual(live.texts(), []);
    live.list(turn(2), {}, undefined, [duplicate]);
    assert.equal(live.texts().length, 1);
  } finally {
    live.close();
  }
});

/** Replays a recorded trace; the harness reopens after each notice, so every finish is its own. */
function replay(rows: readonly Row[], extra: Partial<RawAgentSnapshot> = {}): string[] {
  const live = world();
  try {
    for (const row of rows) {
      if ("status_event" in row) live.statusEvent(row.status_event);
      else { live.list(step(row), extra); }
    }
    return live.texts().map(text => /at (?:[A-Z][a-z]{2} \d+, )?(\d+:\d+ [AP]M) ET/u.exec(text)?.[1] ?? text);
  } finally {
    live.close();
  }
}

void test("recorded Herdr 0.9.5 turns each send one notice at the finishing list's time, and a lane first seen done sends none", () => {
  assert.deepEqual(replay(TRACES.d3 ?? []), ["7:24 AM", "7:25 AM", "7:25 AM", "7:26 AM"]);
  // Launch, a subagent turn, a permission prompt, Esc while thinking, a background sleep, Esc during a command, an
  // AskUserQuestion dialog (blocked until answered), two prompts on a focused pane that end on idle, and a self wake-up.
  assert.deepEqual(replay(TRACES.probeLane ?? []),
    ["9:29 AM", "9:30 AM", "9:33 AM", "9:34 AM", "9:34 AM", "9:35 AM", "9:36 AM", "9:37 AM", "9:38 AM", "9:38 AM", "9:39 AM", "9:39 AM"]);
});

void test("a lane first seen working fires on its first value; an unchanged value fires nothing", () => {
  const live = world();
  try {
    live.list(busy); live.list(turn(40)); live.list(turn(40));
    assert.equal(live.texts().length, 1);
    assert.equal(live.texts()[0], "Automated notice: lane agent-lane on lane-machine finished its turn at 7:20 AM ET and no report from it has arrived.");
  } finally { live.close(); }
});

void test("a director parent receives the lane's finished notice", () => {
  const live = world({ parentRole: "director" });
  try {
    live.list(busy);
    live.list(turn(40));
    assert.deepEqual(live.texts(), ["Automated notice: lane agent-lane on lane-machine finished its turn at 7:20 AM ET and no report from it has arrived."]);
  } finally { live.close(); }
});

void test("only fresh daemon lists complete a turn: a status event and a fresh:false list with a stale value send nothing", () => {
  const live = world();
  try {
    live.list(turn(10)); live.list(busy);
    live.statusEvent("done");
    live.list({ agent_status: "done", completion_seq: 10, state_change_seq: 10 }, {}, false);
    live.list({ agent_status: "done", completion_seq: 12, state_change_seq: 12 }, {}, false);
    assert.deepEqual(live.texts(), []);
    live.list(turn(12));
    assert.equal(live.texts().length, 1);
  } finally { live.close(); }
});

void test("a lower value after a Herdr restart is a new baseline unless the lane was seen working since", () => {
  const live = world();
  try {
    live.list(turn(5274));
    live.laneSource.close("daemon restarted"); live.laneSource.open(2);
    live.list(turn(12));
    assert.equal(live.texts().length, 0);
    live.list(busy); live.list(turn(9));
    assert.equal(live.texts().length, 1);
  } finally { live.close(); }
});

// Rows read from Herdr 0.9.5 around a restart. No list without the agent reaches the host here, so its turn row survives.
void test("an agent that comes back in a new terminal sends no notice until it finishes a turn there", () => {
  const live = world();
  try {
    live.list({ agent_status: "working", state_change_seq: 4 });
    live.laneSource.close("daemon restarted"); live.laneSource.open(2);
    const resumed = { terminal_id: "term-after-restart" };
    live.list({ agent_status: "idle", state_change_seq: 1 }, resumed);
    assert.deepEqual(live.texts(), []);
    live.list({ agent_status: "working", state_change_seq: 2 }, resumed);
    live.list({ agent_status: "done", completion_seq: 3, state_change_seq: 3 }, resumed);
    assert.equal(live.texts().length, 1);
  } finally { live.close(); }
});

const otherTerminal = { ...lane, name: "agent-lane-two", pane_id: "pane-lane-two", terminal_id: "terminal-lane-two" };

void test("one session open in two terminals sends a notice for each turn of the terminal that ended it, in either row order", () => {
  for (const reversed of [false, true]) {
    const live = world();
    try {
      const list = (step: Step): void => {
        const rows = [{ ...lane, ...step }, { ...otherTerminal, ...busy }];
        live.laneSource.emit(agentList(reversed ? rows.toReversed() : rows));
      };
      list(busy); list(turn(40)); list(turn(40)); list(turn(42));
      assert.deepEqual(live.texts(), [UNREPORTED, UNREPORTED], `reversed: ${reversed}`);
    } finally { live.close(); }
  }
});

void test("one of a session's two terminals goes while the other works on: its turn sends one notice, when it ends", () => {
  for (const [name, stays] of [["the second goes", lane], ["the first goes", otherTerminal]] as const) {
    const live = world();
    try {
      live.laneSource.emit(agentList([{ ...lane, ...busy }, { ...otherTerminal, ...busy }]));
      live.laneSource.emit(agentList([{ ...stays, ...busy }]));
      assert.deepEqual(live.texts(), [], name);
      live.laneSource.emit(agentList([{ ...stays, ...done(40) }]));
      assert.equal(live.texts().length, 1, name);
    } finally { live.close(); }
  }
});

void test("a turn missed while a partial list had only the session's other terminal, working, gives one notice", () => {
  const live = world();
  try {
    const idle: Step = { agent_status: "idle", completion_seq: 10, state_change_seq: 10 };
    live.laneSource.emit(agentList([{ ...lane, ...idle }, { ...otherTerminal, ...idle }]));
    live.consumer.evictSessionlessRecords(LANE_NODE);
    live.laneSource.emit(agentList([{ ...otherTerminal, ...busy }]));
    live.laneSource.emit(agentList([{ ...lane, ...idle }, { ...otherTerminal, ...done(40) }]));
    assert.deepEqual(live.texts(), [UNREPORTED.replace("agent-lane ", "agent-lane-two ")]);
  } finally { live.close(); }
});

void test("the other terminal working does not end a finish held for this terminal's background shell, in either row order", () => {
  for (const reversed of [false, true]) {
    const live = world();
    try {
      const list = (first: Partial<RawAgentSnapshot>): void => {
        const rows = [{ ...lane, ...first }, { ...otherTerminal, ...busy, claude_session_status: first.claude_session_status }];
        live.laneSource.emit(agentList(reversed ? rows.toReversed() : rows));
      };
      list(busy); list({ ...done(40), ...inShell });
      assert.deepEqual(live.texts(), [], `reversed: ${reversed}`);
      list(done(40));
      assert.deepEqual(live.texts(), [UNREPORTED], `reversed: ${reversed}`);
    } finally { live.close(); }
  }
});

void test("a notice sent when the shell hold ends names the lane that finished, with the session's other terminal listed last", () => {
  const live = world();
  try {
    const list = (first: Partial<RawAgentSnapshot>): void => live.laneSource.emit(agentList([{ ...lane, ...first }, { ...otherTerminal, ...busy }]));
    list(busy); list({ ...done(40), ...inShell });
    live.clock.advance(SHELL_HOLD_MS);
    assert.deepEqual(live.texts(), [`${UNREPORTED} A background shell may still be running.`]);
  } finally { live.close(); }
});

void test("a turn ending while a partial list omits the session's other terminal sends one notice, for its own terminal", () => {
  const live = world();
  try {
    live.laneSource.emit(agentList([{ ...lane, ...busy }, { ...otherTerminal, ...busy }]));
    live.consumer.evictSessionlessRecords(LANE_NODE);
    live.laneSource.emit(agentList([{ ...otherTerminal, ...done(40) }]));
    assert.equal(live.consumer.absenceProvenFor(LANE_NODE), false);
    const second = [UNREPORTED.replace("agent-lane ", "agent-lane-two ")];
    assert.deepEqual(live.texts(), second);
    live.laneSource.emit(agentList([{ ...lane, ...busy }, { ...otherTerminal, ...done(40) }]));
    assert.deepEqual(live.texts(), second);
  } finally { live.close(); }
});

void test("an agent resumed in a new terminal whose first list is partial sends no notice until it finishes a turn", () => {
  const live = world();
  try {
    live.list({ agent_status: "working", state_change_seq: 4 }, {}, undefined, [sibling]);
    live.consumer.evictSessionlessRecords(LANE_NODE);
    const resumed = { terminal_id: "term-after-restart" };
    live.list({ agent_status: "idle", state_change_seq: 5 }, resumed);
    assert.equal(live.consumer.absenceProvenFor(LANE_NODE), false);
    live.list({ agent_status: "idle", state_change_seq: 5 }, resumed);
    assert.deepEqual(live.texts(), []);
    live.list({ agent_status: "working", state_change_seq: 6 }, resumed);
    live.list({ agent_status: "done", completion_seq: 7, state_change_seq: 7 }, resumed);
    assert.equal(live.texts().length, 1);
  } finally { live.close(); }
});

void test("a reconnect to a Herdr 0.9.1 list without completion_seq reads the 0.9.1 fallback", () => {
  const live = world();
  try {
    live.list(turn(10));
    live.laneSource.close("daemon replaced"); live.laneSource.open(2);
    live.list({ agent_status: "working", state_change_seq: 3 }); live.list({ agent_status: "done", state_change_seq: 4 });
    assert.equal(live.texts().length, 1);
  } finally { live.close(); }
});

void test("an unknown row mid-turn keeps the lane's report mark", () => {
  const live = world();
  try {
    live.list(turn(1)); live.list(busy);
    live.report();
    live.list({ agent_status: "unknown", state_change_seq: 2 });
    live.list(turn(3));
    assert.deepEqual(live.texts(), []);
  } finally { live.close(); }
});

void test("a recorded Herdr 0.9.1 focused turn ending on idle sends one notice; startup's blocked then idle and the focus switch send none", () => {
  // Startup trust prompt, an unfocused turn ending on done, focus (done turns idle at the same sequence), a focused turn.
  assert.deepEqual(replay(TRACES.hostMacFocused ?? []), ["4:52 AM", "4:53 AM"]);
});

void test("a recorded unprompted Codex launch on Herdr 0.9.1, working then idle before any session, sends no notice", () => {
  const { launchRecord, events } = CODEX_LAUNCHES.unpromptedLaunch;
  // Each status event is followed by the list Herdr sends with the next state sequence.
  const rows: Row[] = [{ at: START, status: launchRecord.agent_status, completion_seq: null, state_change_seq: launchRecord.state_change_seq },
    ...events.flatMap(({ data }, index): Row[] => [{ at: START, status_event: data.agent_status },
      { at: START, status: data.agent_status, completion_seq: null, state_change_seq: launchRecord.state_change_seq + index + 1 }])];
  assert.deepEqual(events.map(({ data }) => data.agent_status), ["working", "idle"]);
  assert.deepEqual(replay(rows, { agent: "codex", agent_session: null }), []);
});

void test("on Herdr 0.9.1 a turn ending on idle sends one notice, and a later idle with a higher sequence sends none", () => {
  const rows: Row[] = (["working", "idle", "idle"] as const).map((status, index) => ({ at: START, status, completion_seq: null, state_change_seq: index + 1 }));
  assert.equal(replay(rows).length, 1);
});

void test("a turn finished by completion_seq is not finished again by an idle after a reconnect to Herdr 0.9.1", () => {
  const live = world();
  try {
    live.list(busy); live.list(turn(10));
    live.laneSource.close("daemon replaced"); live.laneSource.open(2);
    live.list({ agent_status: "idle", state_change_seq: 11 });
    assert.equal(live.texts().length, 1);
  } finally { live.close(); }
});

void test("on Herdr 0.9.1 working or blocked then done with a higher state sequence finishes a turn; idle without working and stale lists do not", () => {
  const live = world();
  // Above the recorded host values, so the scripted rows continue the same counter.
  const fallback = (status: RawAgentSnapshot["agent_status"], sequence: number) => live.list({ agent_status: status, state_change_seq: 2_000 + sequence });
  try {
    for (const row of TRACES.hostMac ?? []) if (!("status_event" in row)) live.list({ at: row.at, agent_status: row.status, state_change_seq: row.state_change_seq });
    fallback("working", 100); fallback("done", 101);
    fallback("blocked", 102); fallback("idle", 103);
    fallback("blocked", 104); fallback("done", 105);
    live.statusEvent("working");
    fallback("done", 105);
    assert.equal(live.texts().length, 2);
    fallback("done", 107);
    assert.equal(live.texts().length, 3);
  } finally { live.close(); }
});

const moved = { parent_name: "agent-orch-2" };
const inShell: Partial<RawAgentSnapshot> = { claude_session_status: "shell" };

void test("the parent is told of an unreported lane once, in every order of turns, reports, messages and notices", () => {
  type Script = Readonly<{
    live: World;
    /** One more turn of the lane, finished. */
    ends: (extra?: Partial<RawAgentSnapshot>) => void;
    notice: (index: number, outcome: ReportOutcome) => void;
    /** Records how many notices went out so far. */
    count: () => void;
  }>;
  const cases: [string, (script: Script) => void, number[]][] = [
    ["a message after a finish that waited on a pending notice", ({ live, ends, notice, count }) => {
      ends(); ends(); live.message(); notice(0, "written"); count();
    }, [1]],
    ["a refused notice with a newer finish waiting", ({ ends, notice, count }) => {
      ends(); ends(); count(); notice(0, "not-written"); count();
    }, [1, 2]],
    ["a notice possibly written", ({ ends, notice, count }) => {
      ends(); notice(0, "possibly-written"); count(); ends(); count();
    }, [1, 2]],
    ["another parent, then the first one again", ({ live, ends, notice, count }) => {
      live.parentSource.emit(agentList([orchestrator, rawAgent("orch-2", { role: "orchestrator" })]));
      ends(); notice(0, "written"); ends(moved); count(); notice(1, "written"); ends(); count();
    }, [2, 3]],
    ["a parent change after a reported turn", ({ live, ends, count }) => {
      live.parentSource.emit(agentList([orchestrator, rawAgent("orch-2", { role: "orchestrator" })]));
      live.settle(live.report(), "written"); ends(); live.list({}, { ...turn(2), ...moved }); count();
    }, [0]],
    ["a report pending at a finish with a shell fails", ({ live, ends, count }) => {
      const report = live.report(); ends(inShell); live.settle(report, "not-written"); count(); live.clock.advance(SHELL_HOLD_MS); count();
    }, [0, 1]],
    ["a report of an earlier turn pending, then written", ({ live, ends, count }) => {
      const report = live.report(); ends(); ends(); count(); live.settle(report, "written"); ends(); count();
    }, [0, 0]],
    ["a report of an earlier turn pending, then refused while a newer finish waits on a shell", ({ live, ends, count }) => {
      const report = live.report(); ends(); ends(inShell); live.settle(report, "not-written"); count(); live.clock.advance(SHELL_HOLD_MS); count();
    }, [0, 1]],
    ["a refused notice, then another turn", ({ ends, notice, count }) => {
      ends(); notice(0, "not-written"); count(); ends(); count();
    }, [1, 2]],
    ["an older report fails after a later message", ({ live, ends, count }) => {
      const report = live.report(); ends(); live.message(); live.settle(report, "not-written"); count();
    }, [0]],
    ["a message queued before a report and written after it", ({ live, ends, count }) => {
      const message = live.message("pending"); const report = live.report();
      live.settle(message, "written"); live.settle(report, "written"); ends(); count();
    }, [1]],
    ["a message written after the finish that followed its report", ({ live, ends, count }) => {
      const message = live.message("pending"); live.settle(live.report(), "written"); ends(); live.settle(message, "written"); count(); ends(); count();
    }, [0, 1]],
    ["one notice for each message", ({ live, ends, notice, count }) => {
      ends(); notice(0, "written"); ends(); count();
      live.message("not-written"); ends(); count();
      live.message("possibly-written"); ends(); count(); notice(1, "written");
      live.message(); live.settle(live.report(), "written"); ends(); ends(); count();
    }, [1, 1, 2, 2]],
  ];
  for (const [name, run, expected] of cases) {
    const live = world({ settleNotices: false, reopens: false });
    let value = 1;
    const counts: number[] = [];
    try {
      live.list(turn(value));
      run({ live,
        ends: extra => { live.list(busy, extra); live.list(turn(value += 1), extra); },
        notice: (index, outcome) => { live.sent[index]?.receipts?.settled(outcome); },
        count: () => counts.push(live.sent.length) });
      assert.deepEqual(counts, expected, name);
    } finally { live.close(); }
  }
});

void test("a report queued during the turn silences it, and the next unreported turn names the report's time", () => {
  const live = world();
  try {
    live.list(turn(1)); live.list(busy);
    const sent = live.report();
    live.clock.advance(60_000);
    live.list(turn(2));
    assert.deepEqual(live.texts(), []);
    live.settle(sent, "written");
    live.message();
    live.list(busy); live.list(turn(3, "2026-12-10T12:30:00.000Z"));
    assert.deepEqual(live.texts(), ["Automated notice: lane agent-lane on lane-machine finished another turn at 7:30 AM ET; its last report arrived at 7:20 AM ET."]);
  } finally { live.close(); }
});

void test("a report written before its turn finishes leaves no attempt indexed", () => {
  const live = world();
  try {
    live.list(turn(1)); live.list(busy);
    live.settle(live.report(), "written");
    live.list(turn(2));
    assert.deepEqual([live.texts(), live.indexedAttempts()], [[], 0]);
  } finally { live.close(); }
});

void test("a report that ends unwritten after its turn finished sends one late notice; possibly written says so; closing sends nothing", () => {
  for (const [outcome, closing, expected] of [
    ["not-written", false, "Automated notice: lane agent-lane on lane-machine finished its turn at 7:20 AM ET and no report from it has arrived."],
    ["possibly-written", false, "Automated notice: lane agent-lane on lane-machine finished another turn at 7:20 AM ET; its last report arrived at 7:20 AM ET. Its report's delivery is unconfirmed."],
    ["not-written", true, undefined],
    ["written", false, undefined],
  ] as const) {
    const live = world();
    try {
      live.list(turn(1)); live.list(busy);
      const attempt = live.report();
      live.list(turn(2));
      live.settle(attempt, outcome, closing);
      assert.deepEqual(live.texts(), expected === undefined ? [] : [expected], `${outcome} closing=${closing}`);
    } finally { live.close(); }
  }
});

void test("unconfirmed completion reports send one finished notice showing the send ID", () => {
  for (const outcome of ["not-written", "possibly-written"] as const) {
    const live = world();
    try {
      live.list(turn(1)); live.list(busy);
      const attempt = live.report(reportSender, PARENT, "00005925");
      live.list(turn(2));
      assert.deepEqual(live.texts(), []);
      live.settle(attempt, outcome);
      live.settle(attempt, outcome);
      live.list(turn(2));
      assert.equal(live.texts().length, 1);
      assert.equal(live.texts()[0], "Automated notice: lane agent-lane on lane-machine finished another turn at 7:20 AM ET; its last report arrived at 7:20 AM ET. Its report's delivery is unconfirmed (send 00005925).");
    } finally { live.close(); }
  }
});

void test("a report from an unresolved sender marks the lane's open turn, survives later complete lists and is named once, at that turn's finish", () => {
  const live = world();
  try {
    live.list(turn(1)); live.list(busy);
    live.clock.advance(60_000);
    live.report(null); live.list(turn(2, "2026-12-10T12:22:00.000Z"));
    live.clock.advance(600_000);
    live.report(null);
    live.list(busy); live.list(turn(3, "2026-12-10T12:40:00.000Z"));
    live.clock.advance(600_000);
    live.list(busy); live.list(turn(4, "2026-12-10T12:55:00.000Z"));
    assert.deepEqual(live.texts(), [
      "Automated notice: lane agent-lane on lane-machine finished its turn at 7:22 AM ET and no report from it has arrived. An unattributed report from lane-machine arrived at 7:21 AM ET.",
      "Automated notice: lane agent-lane on lane-machine finished its turn at 7:40 AM ET and no report from it has arrived. An unattributed report from lane-machine arrived at 7:31 AM ET.",
      "Automated notice: lane agent-lane on lane-machine finished its turn at 7:55 AM ET and no report from it has arrived.",
    ]);
  } finally { live.close(); }
});

void test("replay: a partial successor list keeps no unattributed report from before the lane was listed", () => {
  const live = world();
  try {
    live.laneSource.emit(agentList([sibling]));
    live.report(null);
    live.consumer.evictSessionlessRecords(LANE_NODE);
    live.list({ ...busy, at: "2026-12-10T12:21:00.000Z" });
    live.list(turn(2, "2026-12-10T12:22:00.000Z"));
    assert.deepEqual(live.texts(), ["Automated notice: lane agent-lane on lane-machine finished its turn at 7:22 AM ET and no report from it has arrived."]);
  } finally { live.close(); }
});

void test("a new lane's first notice cites no unattributed report from before it was listed", () => {
  const live = world();
  try {
    live.report(null);
    live.list({ ...busy, at: "2026-12-10T12:21:00.000Z" }); live.list(turn(2, "2026-12-10T12:22:00.000Z"));
    assert.deepEqual(live.texts(), ["Automated notice: lane agent-lane on lane-machine finished its turn at 7:22 AM ET and no report from it has arrived."]);
  } finally { live.close(); }
});

void test("a finish with a Claude background shell waits for the shell, a new turn or a written report", () => {
  const shellDone = (live: ReturnType<typeof world>) => { live.list(turn(1)); live.list(busy); live.list({ ...turn(2), claude_session_status: "shell" }); };
  const cases: [string, (live: ReturnType<typeof world>) => void, string | undefined][] = [
    ["shell ends", live => live.list({ ...turn(2), claude_session_status: "idle" }), "no report from it has arrived."],
    ["no stamp", live => live.list(turn(2)), "no report from it has arrived."],
    ["new working sighting", live => live.list(busy), undefined],
    ["written report", live => { live.settle(live.report(), "written"); live.list({ ...turn(2), claude_session_status: "idle" }); }, undefined],
    ["failed report", live => { live.settle(live.report(), "not-written"); live.list({ ...turn(2), claude_session_status: "idle" }); }, "no report from it has arrived."],
    ["undecided three lists", live => { for (const reading of ["busy", "unread", "busy"] as const) live.list({ ...turn(2), claude_session_status: reading }); }, "no report from it has arrived."],
    ["ten minutes", live => live.clock.advance(SHELL_HOLD_MS), "no report from it has arrived. A background shell may still be running."],
  ];
  for (const [name, next, ending] of cases) {
    const live = world();
    try {
      shellDone(live);
      live.list({ ...turn(2), claude_session_status: "shell" });
      assert.deepEqual(live.texts(), [], name);
      next(live);
      assert.deepEqual(live.texts().map(text => text.slice(text.indexOf("no report"))), ending === undefined ? [] : [ending], name);
    } finally { live.close(); }
  }
});

void test("a parent missing from its machine's complete roster, or not an orchestrator, consumes the finish", () => {
  for (const parent of [[], [{ ...orchestrator, role: "lane" as const }]]) {
    const live = world({ parentListed: false });
    try {
      live.parentSource.emit(agentList(parent));
      live.list(turn(1)); live.list(busy); live.list(turn(2));
      live.parentSource.emit(agentList([orchestrator]));
      assert.deepEqual(live.texts(), []);
    } finally { live.close(); }
  }
});

void test("a parent whose machine has no complete roster yet, or a partial list omitting it, is waited for until its next roster, within a limit", () => {
  // Each control-leg replacement's successor list may omit the orchestrator once without proving it gone.
  const omitParent = (live: ReturnType<typeof world>) => { live.consumer.evictSessionlessRecords(PARENT_NODE); live.parentSource.emit(agentList([])); };
  const cases: [string, ((live: ReturnType<typeof world>) => void) | undefined, (live: ReturnType<typeof world>) => void, number][] = [
    ["no roster, relisted", undefined, live => live.clock.advance(0), 1],
    ["no roster, limit", undefined, live => live.clock.advance(PARENT_WAIT_MS), 0],
    ["partial list, relisted", omitParent, live => live.clock.advance(0), 1],
    ["partial lists do not extend the limit", omitParent, live => {
      live.clock.advance(PARENT_WAIT_MS / 2); omitParent(live); live.clock.advance(PARENT_WAIT_MS / 2);
    }, 0],
    ["a second replacement before its list, relisted", live => { omitParent(live); live.consumer.evictSessionlessRecords(PARENT_NODE); }, live => live.clock.advance(0), 1],
  ];
  for (const [name, hideParent, wait, expected] of cases) {
    const live = world({ parentListed: hideParent !== undefined });
    try {
      hideParent?.(live);
      live.list(turn(1)); live.list(busy); live.list(turn(2));
      wait(live);
      live.parentSource.emit(agentList([orchestrator]));
      assert.equal(live.texts().length, expected, name);
    } finally { live.close(); }
  }
});

void test("a partial successor list omitting the lane keeps its last report for the next finishes", () => {
  const live = world();
  try {
    live.list(turn(1)); live.list(busy);
    live.settle(live.report(), "written");
    live.list(turn(2)); live.list(busy);
    live.message();
    live.consumer.evictSessionlessRecords(LANE_NODE);
    live.laneSource.emit(agentList([]));
    live.list(turn(3, "2026-12-10T12:30:00.000Z"));
    live.list(busy); live.list(turn(4, "2026-12-10T12:45:00.000Z"));
    assert.deepEqual(live.texts(), [
      "Automated notice: lane agent-lane on lane-machine finished another turn at 7:30 AM ET; its last report arrived at 7:20 AM ET.",
      "Automated notice: lane agent-lane on lane-machine finished another turn at 7:45 AM ET; its last report arrived at 7:20 AM ET.",
    ]);
  } finally { live.close(); }
});

void test("a closed pane left over from a replacement does not stop the next list from pruning an omitted lane", () => {
  const live = world();
  try {
    live.list(turn(1), {}, undefined, [sibling]); live.list(busy, {}, undefined, [sibling]);
    live.report();
    live.list(turn(2), {}, undefined, [sibling]); live.list(busy, {}, undefined, [sibling]);
    live.consumer.evictSessionlessRecords(LANE_NODE);
    live.list(busy);
    live.laneSource.emit(paneClosed(sibling.pane_id, sibling.workspace_id));
    live.laneSource.emit(agentList([]));
    live.list(busy); live.list(turn(3, "2026-12-10T12:30:00.000Z"));
    assert.deepEqual(live.texts(), ["Automated notice: lane agent-lane on lane-machine finished its turn at 7:30 AM ET and no report from it has arrived."]);
  } finally { live.close(); }
});

void test("a report settling after its lane was pruned and relisted under the same session answers no old finish", () => {
  const live = world();
  try {
    live.list(turn(1)); live.list(busy);
    const attempt = live.report();
    live.list(turn(2));
    live.laneSource.emit(agentList([]));
    live.list(busy);
    live.settle(attempt, "not-written");
    assert.deepEqual([live.texts(), live.indexedAttempts()], [[], 0]);
  } finally { live.close(); }
});

void test("a control-leg replacement's partial successor list keeps the lane, and its next finish sends one notice", () => {
  const live = world();
  try {
    live.list(turn(1)); live.list(busy);
    live.consumer.evictSessionlessRecords(LANE_NODE);
    live.laneSource.emit(agentList([]));
    live.list(turn(2));
    assert.equal(live.texts().length, 1);
  } finally { live.close(); }
});

void test("a lane leaving the roster, or the sidecar closing, cancels a held notice", () => {
  for (const end of ["gone", "close"] as const) {
    const live = world();
    try {
      live.list(turn(1)); live.list(busy); live.list({ ...turn(2), claude_session_status: "shell" });
      if (end === "gone") live.laneSource.emit(agentList([])); else live.notices.close();
      live.clock.advance(SHELL_HOLD_MS);
      assert.deepEqual(live.texts(), [], end);
    } finally { live.close(); }
  }
});

type World = ReturnType<typeof world>;
const START_MS = Date.parse(START);
const RECOVERED = "Automated notice: lane agent-lane on lane-machine finished a turn while the sidecar restarted, seen at 7:20 AM ET.";
const UNREPORTED = "Automated notice: lane agent-lane on lane-machine finished its turn at 7:20 AM ET and no report from it has arrived.";
/** A saved row's key: the session and the terminal it is in. */
const savedKey = (session: string, terminal: string): string => JSON.stringify([JSON.stringify(["session", session]), terminal]);
const LANE_ROW = `${LANE_NODE} ${savedKey("session-lane", "terminal-lane")}`;
const done = (completion: number): Partial<RawAgentSnapshot> => ({ agent_status: "done", completion_seq: completion, state_change_seq: completion });
const siblingDone = (completion: number): RawAgentSnapshot => ({ ...sibling, ...done(completion) });
/** The lane's last life before a restart: a finish at 100, then working at 101. */
const workingAtStop = (live: World): void => { live.list(turn(100)); live.list({ agent_status: "working", state_change_seq: 101 }); };

/** A checkpoint file in its own temporary folder, with the wall clock its store reads. */
function checkpointAt(context: { after: (cleanup: () => void) => void }, path?: string): Checkpoint {
  const folder = mkdtempSync(join(tmpdir(), "cairn-turns-"));
  context.after(() => rmSync(folder, { recursive: true, force: true }));
  return { path: path ?? join(folder, "fleet-revocation.json.turn-completions.sqlite"), wall: { ms: START_MS }, logs: [] };
}

/** One sidecar life on the checkpoint, closed the way compose shuts down; returns the notices it sent. */
function life(checkpoint: Checkpoint, steps: (live: World) => void, options: { subscribed?: boolean } = {}): string[] {
  const live = world({ checkpoint, ...options });
  try { steps(live); return live.texts(); } finally { live.close(); }
}

function watchTurns(live: World) {
  const turns: ListedTurn[] = [];
  const unsubscribe = live.consumer.onAuthoritativeList(list => turns.push(...list.turns));
  return { turns, unsubscribe };
}

void test("listed lanes and turns expose the roster's Cairn agent binding", () => {
  const live = world();
  try {
    const { turns } = watchTurns(live);
    const identity = "8fd90661-cb05-4b40-9bd2-79b9741e4890";
    live.list(turn(1), { cairn_agent_id: identity, cairn_agent_id_status: "bound" });
    live.list(turn(2), { cairn_agent_id_status: "unproven" });
    live.list(turn(3), { cairn_agent_id_status: "none" });
    live.list(turn(4));
    const binding = ({ cairnAgentId, cairnAgentIdStatus }: ListedTurn["lane"]) => [cairnAgentId, cairnAgentIdStatus];
    assert.deepEqual(turns.map(({ lane: row, cairnAgentId, cairnAgentIdStatus }) =>
      [binding(row), [cairnAgentId, cairnAgentIdStatus]]), [
      [[identity, "bound"], [identity, "bound"]],
      [[null, "unproven"], [null, "unproven"]],
      [[null, "none"], [null, "none"]],
      [[undefined, undefined], [undefined, undefined]],
    ]);
  } finally { live.close(); }
});

void test("completion identity advances in one generation and survives list replay and reconnect", () => {
  const live = world();
  try {
    const { turns, unsubscribe } = watchTurns(live);
    live.list(turn(1)); live.list(turn(4)); live.list(turn(5));
    live.list(turn(4), {}, false);
    live.list(turn(4), {}, true);
    live.list(turn(0), {}, true);
    live.list({ agent_status: "done", completion_seq: 5 }, {}, true);
    live.list({ agent_status: "done", completion_seq: 4 }, {}, true);
    live.list(turn(5));
    assert.deepEqual(turns.slice(1).map(({ completed, completionIdentity }) => [completed, completionIdentity]), [
      [true, { generation: 0, sequence: 4 }], [true, { generation: 0, sequence: 5 }],
      ...Array.from({ length: 5 }, () => [false, { generation: 0, sequence: 5 }]),
    ]);
    unsubscribe();
    live.laneSource.close("feed lost"); live.laneSource.open(2);
    const reconnected = watchTurns(live);
    live.list(turn(5)); live.list(turn(6));
    assert.deepEqual(reconnected.turns.map(({ completed, completionIdentity }) => [completed, completionIdentity]), [
      [false, { generation: 0, sequence: 5 }], [true, { generation: 0, sequence: 6 }],
    ]);
  } finally { live.close(); }
});

void test("a returning lane's lower counter sorts after its last completion", () => {
  for (const scenario of ["new terminal", "empty list", "missing counter"] as const) {
    const live = world();
    try {
      const { turns } = watchTurns(live);
      live.list(turn(499)); live.list(turn(500));
      live.laneSource.close("daemon restarted"); live.laneSource.open(2);
      if (scenario === "empty list") live.laneSource.emit(agentList([]));
      const terminal = scenario === "new terminal" ? { terminal_id: "replacement" } : {};
      live.list(scenario === "missing counter" ? { agent_status: "idle", state_change_seq: 1 } : turn(1), terminal);
      live.list(turn(2), terminal);
      assert.deepEqual(turns.filter(row => row.completed).map(row => row.completionIdentity),
        [{ generation: 0, sequence: 500 }, { generation: 1, sequence: 2 }], scenario);
    } finally { live.close(); }
  }
});

void test("turn notices replace the pending row across restart and a lower completion sequence", context => {
  const checkpoint = checkpointAt(context), owner = { ref: { kind: "session", node: PARENT_NODE, value: JSON.stringify(["claude", "session-orch"]) } } as const;
  const binding = { cairn_agent_id: "8fd90661-cb05-4b40-9bd2-79b9741e4890", cairn_agent_id_status: "bound" } as const;
  for (const [generation, sequence] of [[0, 500], [1, 2]] as const) {
    const db = openInbox(join(checkpoint.path, "..", "inbox")), inbox = hostInboxStorage(() => db, assert.fail);
    const live = world({ checkpoint, storeNotice: (text, delivery) => {
      assert.ok(typeof delivery === "object" && "noticeKind" in delivery);
      assert.equal(inbox.upsertNotice(owner, { ...delivery, text }).kind, "stored");
    } });
    try {
      const before: RawAgentSnapshot[] = generation ? [{ ...turn(0), agent_status: "idle" }, { ...busy, completion_seq: 0 }] : [turn(499)];
      for (const row of [...before, turn(sequence)]) live.list(row, binding);
      assert.partialDeepStrictEqual(inbox.openEntries(owner, "lanes"), { kind: "open", entries: [{ entry: {
        subjectLaneRef: { kind: "cairn", node: LANE_NODE, value: binding.cairn_agent_id }, completionIdentity: { generation, sequence } } }] });
    } finally { live.close(); db.close(); }
  }
});
void test("a downward completion counter advances the generation even before the next finish", () => {
  const live = world();
  try {
    const { turns } = watchTurns(live);
    live.list(turn(4)); live.list(turn(5));
    live.laneSource.close("daemon restarted"); live.laneSource.open(2);
    live.list({ agent_status: "idle", completion_seq: 0, state_change_seq: 0 });
    live.list(turn(2)); live.list({ ...turn(2), state_change_seq: 3 });
    live.statusEvent("working"); live.list(turn(1));
    assert.deepEqual(turns.slice(1).map(({ completed, completionIdentity }) => [completed, completionIdentity]), [
      [true, { generation: 0, sequence: 5 }], [false, { generation: 0, sequence: 5 }],
      [true, { generation: 1, sequence: 2 }], [false, { generation: 1, sequence: 2 }],
      [true, { generation: 2, sequence: 1 }],
    ]);
  } finally { live.close(); }
});

void test("a reset baseline survives checkpoint reload and late listener subscription", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => {
    live.list(turn(4)); live.list(turn(5));
    live.laneSource.close("daemon restarted"); live.laneSource.open(2);
    live.list(turn(1));
  });
  life(checkpoint, live => {
    live.list(turn(2));
    const { turns } = watchTurns(live);
    live.list(turn(2)); live.list(turn(2));
    assert.deepEqual(turns.map(({ completed, recovered, completionIdentity }) => [completed, recovered, completionIdentity]), [
      [true, true, { generation: 2, sequence: 2 }], [false, false, { generation: 2, sequence: 2 }],
    ]);
  }, { subscribed: false });
  life(checkpoint, live => {
    const { turns } = watchTurns(live);
    live.list(turn(2)); live.list(turn(3));
    assert.deepEqual(turns.map(({ completed, completionIdentity }) => [completed, completionIdentity]), [
      [false, { generation: 2, sequence: 2 }], [true, { generation: 3, sequence: 3 }],
    ]);
  });
});

void test("a version one checkpoint keeps its counter in completion generation zero", (context) => {
  const checkpoint = checkpointAt(context);
  const database = new DatabaseSync(checkpoint.path);
  try {
    database.exec("CREATE TABLE machine (node_id TEXT PRIMARY KEY, mode TEXT NOT NULL, high_water INTEGER, last_seen_ms INTEGER NOT NULL);"
      + "CREATE TABLE agent (node_id TEXT NOT NULL, agent_key TEXT NOT NULL, completion_seq INTEGER, state_change_seq INTEGER,"
      + " saw_working INTEGER NOT NULL, PRIMARY KEY (node_id, agent_key)); PRAGMA user_version = 1;");
    database.prepare("INSERT INTO machine VALUES (?, 'sequence', 5, ?)").run(LANE_NODE, START_MS);
    database.prepare("INSERT INTO agent VALUES (?, ?, 5, 5, 0)").run(LANE_NODE, savedKey("session-lane", "terminal-lane"));
  } finally { database.close(); }
  life(checkpoint, live => {
    const { turns } = watchTurns(live);
    live.list(turn(5)); live.list(turn(6));
    assert.deepEqual(turns.map(({ completed, completionIdentity }) => [completed, completionIdentity]), [
      [false, { generation: 0, sequence: 5 }], [true, { generation: 1, sequence: 6 }],
    ]);
  });
});

void test("a completion reset found during restore advances the next turn's generation", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => { live.list(turn(4)); live.list(turn(5)); });
  life(checkpoint, live => {
    const { turns } = watchTurns(live);
    live.list(turn(1)); live.list(turn(2));
    assert.deepEqual(turns.map(({ completed, completionIdentity }) => [completed, completionIdentity]), [
      [false, { generation: 0, sequence: 5 }], [true, { generation: 1, sequence: 2 }],
    ]);
  });
});

void test("transition-only turns preserve their identity across checkpoint reload", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => {
    live.list(busy);
    live.list({ agent_status: "idle", state_change_seq: 5 });
  });
  life(checkpoint, live => {
    const { turns } = watchTurns(live);
    live.list({ agent_status: "idle", state_change_seq: 5 });
    live.laneSource.close("daemon restarted"); live.laneSource.open(2);
    live.list(busy);
    live.list({ agent_status: "idle", state_change_seq: 2 });
    assert.deepEqual(turns.map(({ completed, completionIdentity }) => [completed, completionIdentity]), [
      [false, { generation: 0, sequence: 5 }], [false, { generation: 0, sequence: 5 }],
      [true, { generation: 1, sequence: 2 }],
    ]);
  });
});

void test("a transition working list before subscription still arms the next finish", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => { live.list(busy); live.list({ agent_status: "idle", state_change_seq: 5 }); });
  life(checkpoint, live => {
    live.list({ agent_status: "working", state_change_seq: 6 });
    const { turns } = watchTurns(live);
    live.list({ agent_status: "idle", state_change_seq: 7 });
    assert.deepEqual(turns.map(row => [row.completed, row.completionIdentity]), [[true, { generation: 1, sequence: 7 }]]);
  }, { subscribed: false });
});

void test("a partial sequence upgrade saves the new counter high-water", (context) => {
  const checkpoint = checkpointAt(context);
  const store = new TurnCheckpointStore(checkpoint);
  try {
    const old = { key: "old", completionSeq: undefined, stateSeq: 100, sawWorking: false, completionIdentity: { generation: 0, sequence: 100 } };
    assert.equal(store.write([{ nodeId: LANE_NODE, machine: { mode: "transition", highWater: 100, lastSeenMs: Date.now(), generation: 0 },
      upserts: [old], deletes: [], replace: false }]), "written");
    new TurnCompletions(store).list(LANE_NODE, 1, [
      { key: "new", sessionKey: "new", status: "done", stateSeq: 2, completionSeq: 2, hasSession: true },
    ], false);
    assert.equal(storedHighWater(checkpoint.path), 2);
    const restarted = new TurnCompletions(store).list(LANE_NODE, 1, [
      { key: "old", sessionKey: "old", status: "done", stateSeq: 3, completionSeq: 3, hasSession: true },
      { key: "new", sessionKey: "new", status: "done", stateSeq: 4, completionSeq: 4, hasSession: true },
    ], true);
    assert.deepEqual([...restarted.recovered], ["new"]);
  } finally { store.close(); }
});

void test("an incompatible version one checkpoint is recreated after migration fails", (context) => {
  const checkpoint = checkpointAt(context);
  const database = new DatabaseSync(checkpoint.path);
  try { database.exec("CREATE TABLE machine (node_id TEXT PRIMARY KEY); PRAGMA user_version = 1"); }
  finally { database.close(); }
  life(checkpoint, live => live.list(turn(10)));
  assert.deepEqual(storedAgents(checkpoint.path), [LANE_ROW]);
  assert.equal(checkpoint.logs.filter(line => line.includes("no such table: agent")).length, 1);
});

void test("malformed checkpoint rows are skipped with one diagnostic per table", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => live.list(turn(10)));
  const database = new DatabaseSync(checkpoint.path);
  try {
    database.exec("UPDATE agent SET completion_generation = -1");
    database.prepare("UPDATE machine SET generation = -1 WHERE node_id = ?").run(PARENT_NODE);
  }
  finally { database.close(); }
  const store = new TurnCheckpointStore({ path: checkpoint.path, onDiagnostic: message => checkpoint.logs.push(message) });
  try {
    assert.deepEqual(store.load().map(machine => [machine.nodeId, machine.agents.length]), [[LANE_NODE, 0]]);
    store.load();
    assert.equal(checkpoint.logs.filter(message => message.includes("invalid")).length, 2);
  } finally { store.close(); }
});

void test("opening the store removes expired rows even when their machine stays offline", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => live.list(turn(500)));
  checkpoint.wall.ms += TURN_CHECKPOINT_MAX_AGE_MS + 1;
  life(checkpoint, () => assert.deepEqual(storedAgents(checkpoint.path), []));
});

function storedAgents(path: string): string[] {
  const database = new DatabaseSync(path, { readOnly: true });
  try {
    return database.prepare("SELECT node_id, agent_key FROM agent ORDER BY node_id, agent_key").all().map(row => `${String(row.node_id)} ${String(row.agent_key)}`);
  } finally { database.close(); }
}

void test("a lane that finishes while the sidecar restarts sends one notice after it; a finish noticed before the restart sends none", (context) => {
  const cases = [
    { name: "finished while down", before: workingAtStop, after: [turn(105), turn(105)], expected: [RECOVERED] },
    { name: "noticed before the restart", before: (live: World) => { live.list({ agent_status: "working", state_change_seq: 99 }); live.list(turn(100)); },
      after: [turn(100)], expected: [] },
  ];
  for (const { name, before, after, expected } of cases) {
    const checkpoint = checkpointAt(context);
    life(checkpoint, before);
    assert.deepEqual(life(checkpoint, live => { for (const row of after) live.list(row); }), expected, name);
  }
});

void test("a Herdr restart while the sidecar is down re-baselines restored lanes without a notice", (context) => {
  const below = checkpointAt(context);
  life(below, live => { live.list(turn(500)); live.list({ agent_status: "working", state_change_seq: 501 }); });
  // The lane was last seen working, so the old lower-value rule would have called 12 a finish.
  assert.deepEqual(life(below, (live) => {
    live.list(turn(12));
    assert.deepEqual(live.texts(), []);
    live.list({ agent_status: "working", state_change_seq: 13 }); live.list(turn(14));
  }), [UNREPORTED]);
  const above = checkpointAt(context);
  life(above, (live) => {
    live.list(turn(100), {}, undefined, [siblingDone(200)]);
    live.list(turn(100), {}, undefined, [{ ...sibling, agent_status: "working", state_change_seq: 201 }]);
  });
  // 300 passes the lane's stored value and the high-water, but the sibling went back from 200 to 150.
  assert.deepEqual(life(above, live => live.list(turn(300), {}, undefined, [siblingDone(150)])), []);
});

void test("a first-turn lane with no stored finish that finishes while the sidecar is down sends one notice", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => live.list({ agent_status: "idle", state_change_seq: 60 }, {}, undefined, [siblingDone(50)]));
  assert.deepEqual(life(checkpoint, live => live.list(turn(70), {}, undefined, [siblingDone(50)])), [RECOVERED]);
});

void test("an empty, all-working or idle-before-a-finish first list keeps the checkpoint for the lane's next finish", (context) => {
  const firstLists: Readonly<Record<string, (live: World) => void>> = {
    empty: live => live.laneSource.emit(agentList([])),
    "all working": live => live.list({ agent_status: "working", state_change_seq: 102 }),
    "idle before a finish": live => live.list({ agent_status: "working", state_change_seq: 102 }, {}, undefined,
      [{ ...sibling, agent_status: "idle", state_change_seq: 103 }]),
  };
  for (const [name, first] of Object.entries(firstLists)) {
    const checkpoint = checkpointAt(context);
    life(checkpoint, workingAtStop);
    assert.deepEqual(life(checkpoint, live => { first(live); live.list(turn(105)); }), [RECOVERED], name);
  }
});

void test("a partial list omitting a restored lane keeps it for a later list's finish", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, (live) => {
    live.list(turn(100), {}, undefined, [siblingDone(90)]);
    live.list({ agent_status: "working", state_change_seq: 101 }, {}, undefined, [siblingDone(90)]);
  });
  assert.deepEqual(life(checkpoint, (live) => {
    live.list({ agent_status: "working", state_change_seq: 101 }, {}, undefined, [{ ...sibling, agent_status: "working", state_change_seq: 90 }]);
    live.consumer.evictSessionlessRecords(LANE_NODE);
    live.laneSource.emit(agentList([siblingDone(90)]));
    live.list(turn(105), {}, undefined, [siblingDone(90)]);
  }), [RECOVERED]);
});

void test("a list before the notices subscribe, or after they close at shutdown, leaves the checkpoint for a list that is heard", (context) => {
  const early = checkpointAt(context);
  life(early, workingAtStop);
  assert.deepEqual(life(early, (live) => { live.list(turn(105)); live.subscribe(); live.list(turn(105)); }, { subscribed: false }), [RECOVERED]);
  const late = checkpointAt(context);
  life(late, (live) => {
    workingAtStop(live);
    live.consumer.freezeTurnCheckpoint();
    live.notices.close();
    live.list(turn(105));
  });
  assert.deepEqual(life(late, live => live.list(turn(105))), [RECOVERED]);
});

/** Runs `during` while triggers on the agent table refuse every update and insert with `raise`. */
function refusingUpdates(path: string, raise: "ABORT" | "ROLLBACK", during: () => void): void {
  const side = new DatabaseSync(path);
  try {
    for (const event of ["UPDATE", "INSERT"]) side.exec(`CREATE TRIGGER refuse_${event} BEFORE ${event} ON agent BEGIN SELECT RAISE(${raise}, 'disk refused'); END;`);
    during();
    side.exec("DROP TRIGGER refuse_UPDATE; DROP TRIGGER refuse_INSERT;");
  } finally { side.close(); }
}

function storedCompletion(path: string): unknown {
  const database = new DatabaseSync(path, { readOnly: true });
  try { return database.prepare("SELECT completion_seq FROM agent WHERE node_id = ? AND agent_key = ?").get(LANE_NODE, savedKey("session-lane", "terminal-lane"))?.completion_seq; } finally { database.close(); }
}

void test("a failed agent checkpoint write cannot rewind a published completion after restart", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => {
    live.list(turn(500));
    const { turns } = watchTurns(live);
    refusingUpdates(checkpoint.path, "ABORT", () => {
      live.laneSource.close("daemon restarted"); live.laneSource.open(2);
      live.list(turn(1)); live.list(turn(9));
    });
    assert.equal(storedCompletion(checkpoint.path), 500);
    assert.equal(turns.at(-1)?.completionIdentity, undefined);
  });
  life(checkpoint, live => {
    const { turns } = watchTurns(live);
    live.list(turn(1)); live.list(turn(2));
    assert.deepEqual(turns.at(-1)?.completionIdentity, { generation: 2, sequence: 2 });
  });
  const replay = checkpointAt(context);
  life(replay, live => {
    live.list(turn(100));
    const { turns } = watchTurns(live);
    refusingUpdates(replay.path, "ABORT", () => live.list(turn(105)));
    assert.equal(turns.at(-1)?.completionIdentity, undefined);
  });
  life(replay, live => {
    const { turns } = watchTurns(live);
    live.list(turn(105));
    assert.deepEqual(turns.at(-1)?.completionIdentity, { generation: 1, sequence: 105 });
  });
});

void test("a failed checkpoint write is rewritten on the next list, so a restart repeats no notice", (context) => {
  const checkpoint = checkpointAt(context);
  const writeLogs = (): number => checkpoint.logs.filter(line => line.includes("could not be written")).length;
  assert.deepEqual(life(checkpoint, (live) => {
    workingAtStop(live);
    // The second list retries as a full rewrite (delete and insert), which must be refused too.
    refusingUpdates(checkpoint.path, "ABORT", () => { live.list(turn(105)); live.list(turn(105)); });
    assert.equal(writeLogs(), 1, "repeated failures log once");
    assert.equal(storedCompletion(checkpoint.path), 100, "nothing was written while the fault held");
    live.list(turn(105));
    assert.equal(storedCompletion(checkpoint.path), 105, "the next list commits");
    // A second outage after a successful write is logged again.
    refusingUpdates(checkpoint.path, "ABORT", () => { live.list({ agent_status: "working", state_change_seq: 106 }); });
    live.list({ agent_status: "working", state_change_seq: 106 });
  }), [UNREPORTED]);
  assert.equal(writeLogs(), 2);
  assert.deepEqual(life(checkpoint, live => live.list(turn(105))), []);
});

void test("a refused checkpoint write or delete logs its own cause and never throws into the feed", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, (live) => {
    workingAtStop(live);
    // RAISE(ROLLBACK) already ends the transaction, so a second ROLLBACK would fail and hide the cause.
    refusingUpdates(checkpoint.path, "ROLLBACK", () => live.list(turn(105)));
    refusingDeletes(checkpoint.path, () => { live.consumer.forgetTurns(PARENT_NODE); live.consumer.removeMachine(LANE_NODE); });
    // The next successful write (here for another machine) deletes the one whose delete failed.
    live.parentSource.emit(agentList([orchestrator]));
    assert.deepEqual(storedAgents(checkpoint.path), [], "the failed delete is retried");
  });
  assert.deepEqual(checkpoint.logs.filter(line => line.includes("could not be written")).map(line => line.endsWith("disk refused")), [true]);
  const readmitted = checkpointAt(context);
  life(readmitted, (live) => {
    workingAtStop(live);
    refusingDeletes(readmitted.path, () => live.consumer.removeMachine(LANE_NODE));
    const again = new ScriptedFeedSource(LANE_NODE);
    live.consumer.addMachine(again);
    again.open(1);
    again.emit(agentList([{ ...rawAgent("fresh"), ...done(7) }]));
    // The retried delete runs before the readmitted machine's own rows, so only the stale rows are deleted.
    assert.deepEqual(storedAgents(readmitted.path), [`${LANE_NODE} ${savedKey("session-fresh", "terminal-fresh")}`], "the readmitted machine keeps its new row");
  });
});

/** Runs `during` while a trigger on the machine table refuses every delete. */
function refusingDeletes(path: string, during: () => void): void {
  const side = new DatabaseSync(path);
  try {
    side.exec("CREATE TRIGGER refuse_delete BEFORE DELETE ON machine BEGIN SELECT RAISE(ROLLBACK, 'delete refused'); END;");
    during();
    side.exec("DROP TRIGGER refuse_delete;");
  } finally { side.close(); }
}

void test("a lane last seen working before a restart gives no finish when Herdr restarted too", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, (live) => {
    live.list(turn(100), {}, undefined, [siblingDone(200)]);
    live.list({ agent_status: "working", state_change_seq: 201 }, {}, undefined, [siblingDone(200)]);
  });
  // The sibling going back from 200 to 150 shows the new Herdr run. The lane's working mark from the old run must not
  // survive it, or the in-memory rule treats the lower 590 as a finish.
  assert.deepEqual(life(checkpoint, (live) => {
    live.list(turn(600), {}, undefined, [siblingDone(150)]);
    live.list(turn(590), {}, undefined, [siblingDone(150)]);
  }), []);
});

void test("a lane's restored rows cannot outlive a day by waiting through lists with no completion_seq", (context) => {
  const late = checkpointAt(context);
  life(late, workingAtStop);
  assert.deepEqual(life(late, (live) => {
    live.list({ agent_status: "working", state_change_seq: 102 });
    late.wall.ms = START_MS + TURN_CHECKPOINT_MAX_AGE_MS + 60_000;
    live.list(turn(105));
  }), [], "past a day at the first comparison");
  const renewed = checkpointAt(context);
  life(renewed, workingAtStop);
  renewed.wall.ms = START_MS + 20 * 60 * 60_000;
  life(renewed, (live) => {
    live.list({ agent_status: "working", state_change_seq: 102 });
    renewed.wall.ms += 6 * 60_000;
    // A new agent forces a write while the lane's row is still waiting.
    live.list({ agent_status: "working", state_change_seq: 103 }, {}, undefined, [{ ...sibling, agent_status: "working", state_change_seq: 104 }]);
  });
  renewed.wall.ms = START_MS + TURN_CHECKPOINT_MAX_AGE_MS + 60_000;
  assert.deepEqual(life(renewed, live => live.list(turn(105))), [], "a later restart judges the original last-seen time");
});

function storedHighWater(path: string): unknown {
  const database = new DatabaseSync(path, { readOnly: true });
  try { return database.prepare("SELECT high_water FROM machine WHERE node_id = ?").get(LANE_NODE)?.high_water; } finally { database.close(); }
}

void test("the stored high-water follows every list and survives the first list after a restart", (context) => {
  const raised = checkpointAt(context);
  life(raised, (live) => {
    live.list(turn(100));
    live.list(turn(100), {}, undefined, [rawAgent("codex", { agent: "codex", agent_session: null, agent_status: "working", state_change_seq: 150 })]);
    assert.equal(storedHighWater(raised.path), 150, "a sessionless row raises it on that list");
  });
  const kept = checkpointAt(context);
  life(kept, live => live.list(turn(100), {}, undefined, [siblingDone(500)]));
  life(kept, live => live.list(turn(100)));
  assert.equal(storedHighWater(kept.path), 500, "the top lane left while the sidecar was down");
});

void test("only session-keyed agents on a machine reporting completion_seq get checkpoint rows", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => live.list(turn(100), {}, undefined,
    [rawAgent("codex", { agent: "codex", agent_session: null, ...done(99) })]));
  assert.deepEqual(storedAgents(checkpoint.path), [LANE_ROW]);
});

void test("a checkpoint is trusted for a day from the machine's last list, at load and at the first list after it", (context) => {
  const hour = 60 * 60_000;
  const cases = [
    { name: "just inside a day", loadAt: TURN_CHECKPOINT_MAX_AGE_MS - 60_000, listAt: TURN_CHECKPOINT_MAX_AGE_MS - 60_000, expected: [RECOVERED] },
    { name: "past a day at load", loadAt: TURN_CHECKPOINT_MAX_AGE_MS + 60_000, listAt: TURN_CHECKPOINT_MAX_AGE_MS + 60_000, expected: [] },
    { name: "a member listing past a day after load", loadAt: hour, listAt: TURN_CHECKPOINT_MAX_AGE_MS + 60_000, expected: [] },
    { name: "a clock set back before the last list", loadAt: -hour, listAt: -hour, expected: [] },
  ];
  for (const { name, loadAt, listAt, expected } of cases) {
    const checkpoint = checkpointAt(context);
    life(checkpoint, workingAtStop);
    checkpoint.wall.ms = START_MS + loadAt;
    assert.deepEqual(life(checkpoint, (live) => { checkpoint.wall.ms = START_MS + listAt; live.list(turn(105)); }), expected, name);
  }
});

void test("a complete list, a removed machine and a revoked one delete their checkpoint rows", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, (live) => {
    live.list(turn(100), {}, undefined, [siblingDone(90)]);
    live.list(turn(100));
    assert.deepEqual(storedAgents(checkpoint.path), [LANE_ROW], "pruned");
    live.consumer.removeMachine(LANE_NODE);
    assert.deepEqual(storedAgents(checkpoint.path), [], "removed");
  });
  const revoked = checkpointAt(context);
  life(revoked, workingAtStop);
  assert.deepEqual(life(revoked, (live) => {
    live.consumer.forgetTurns(LANE_NODE);
    assert.deepEqual(storedAgents(revoked.path), [], "revoked");
    live.list(turn(105));
  }), []);
});

void test("a corrupt or unwritable checkpoint is logged once and lanes are still noticed live", (context) => {
  const corrupt = checkpointAt(context);
  writeFileSync(corrupt.path, "not a database ".repeat(200));
  // Its folder is a regular file, so the folder cannot be created.
  const unwritable = checkpointAt(context, join(corrupt.path, "inside-a-file.sqlite"));
  for (const [name, checkpoint] of [["corrupt", corrupt], ["unwritable", unwritable]] as const) {
    assert.deepEqual(life(checkpoint, (live) => { live.list(busy); live.list(turn(40)); }), [UNREPORTED], name);
    assert.equal(checkpoint.logs.length, 1, name);
  }
});

void test("a checkpoint saved before the machine's Herdr reported completion_seq is started again with one log line", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, (live) => { live.list({ agent_status: "working", state_change_seq: 1 }); live.list({ agent_status: "done", state_change_seq: 2 }); });
  assert.deepEqual(life(checkpoint, (live) => {
    live.list(turn(10)); live.list(turn(10));
    live.list({ agent_status: "working", state_change_seq: 11 }); live.list(turn(12));
  }), [UNREPORTED]);
  assert.equal(checkpoint.logs.filter(line => line.includes("saved before its Herdr reported completion_seq")).length, 1);
});

void test("a restored lane first compared past a day gets no notice, even after a sibling was compared in time", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, (live) => {
    live.list(turn(100), {}, undefined, [siblingDone(90)]);
    live.list({ agent_status: "working", state_change_seq: 101 }, {}, undefined, [siblingDone(90)]);
  });
  checkpoint.wall.ms = START_MS + 23 * 60 * 60_000;
  assert.deepEqual(life(checkpoint, (live) => {
    live.list({ agent_status: "working", state_change_seq: 101 }, {}, undefined, [{ ...sibling, agent_status: "working", state_change_seq: 90 }]);
    live.consumer.evictSessionlessRecords(LANE_NODE);
    // A partial list compares the sibling in time and omits the lane.
    live.laneSource.emit(agentList([siblingDone(90)]));
    checkpoint.wall.ms = START_MS + TURN_CHECKPOINT_MAX_AGE_MS + 60 * 60_000;
    live.list(turn(105), {}, undefined, [siblingDone(90)]);
  }), []);
});

void test("a recovered finish keeps its restart wording when the lane has reported elsewhere since", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, workingAtStop);
  assert.deepEqual(life(checkpoint, (live) => {
    live.settle(live.report(reportSender, { nodeId: PARENT_NODE, sessionId: "session-other", occurrenceId: "" }), "written");
    live.list(turn(105));
  }), [`${RECOVERED} Its last report arrived at 7:20 AM ET.`]);
});

const second = (seconds: number): string => new Date(Date.parse(START) + seconds * 1_000).toISOString();
const blockedAt = (seconds: number): Step => ({ agent_status: "blocked", state_change_seq: 1, at: second(seconds) });
const workingAt = (seconds: number): Step => ({ ...busy, at: second(seconds) });
const PROMPT = "Automated notice: lane agent-lane on lane-machine was waiting at a prompt at 7:20 AM ET. The person answers permission questions in Harborwall; tell them which agent waits.";

void test("a lane blocked for 3 seconds gives its parent one notice, and the next list gives no second one", () => {
  const live = world();
  try {
    live.list(blockedAt(0)); live.list(blockedAt(2));
    assert.deepEqual(live.texts(), []);
    live.list(blockedAt(3)); live.list(blockedAt(5));
    assert.deepEqual(live.texts(), [PROMPT]);
  } finally { live.close(); }
});

void test("a lane that worked and is blocked again gives a second prompt notice, also when only the subscription showed the working", () => {
  for (const seen of ["list", "subscription"] as const) {
    const live = world();
    try {
      live.list(blockedAt(0)); live.list(blockedAt(3));
      if (seen === "list") live.list(workingAt(4)); else live.statusEvent("working");
      live.list(blockedAt(5)); live.list(blockedAt(7));
      assert.equal(live.sent.length, 1, seen);
      live.list(blockedAt(8));
      assert.equal(live.sent.length, 2, seen);
    } finally { live.close(); }
  }
});

void test("a blocked lane without a session gives no prompt notice", () => {
  const live = world();
  try {
    for (const seconds of [0, 3, 6]) live.list(blockedAt(seconds), { agent_session: null });
    assert.deepEqual(live.texts(), []);
  } finally { live.close(); }
});

void test("a prompt answered within 3 seconds gives no notice", () => {
  const live = world();
  try {
    live.list(blockedAt(0)); live.list(workingAt(2)); live.list(blockedAt(4)); live.list(blockedAt(6));
    assert.deepEqual(live.texts(), []);
  } finally { live.close(); }
});

void test("a prompt notice neither closes the finished notice nor is closed by it", () => {
  const live = world({ reopens: false });
  try {
    live.list(blockedAt(0)); live.list(blockedAt(3)); live.list(turn(2, second(4)));
    assert.equal(live.sent.length, 2, "the finished notice still goes out after a prompt notice");
    live.list(workingAt(5)); live.list(blockedAt(6)); live.list(blockedAt(9));
    assert.equal(live.sent.length, 3, "a prompt after the finished notice still goes out");
  } finally { live.close(); }
});

void test("a refused prompt notice is tried again after 30 seconds, and an uncertain one is not", () => {
  for (const [outcome, total] of [["not-written", 2], ["possibly-written", 1], ["written", 1]] as const) {
    const live = world({ settleNotices: false });
    try {
      live.list(blockedAt(0)); live.list(blockedAt(3));
      live.sent[0]?.receipts?.settled(outcome);
      live.list(blockedAt(32));
      assert.equal(live.sent.length, 1, outcome);
      live.list(blockedAt(33));
      assert.equal(live.sent.length, total, outcome);
    } finally { live.close(); }
  }
});

void test("a late refusal of an old block's notice does not send the new block's notice again", () => {
  const live = world({ settleNotices: false });
  try {
    live.list(blockedAt(0)); live.list(blockedAt(3)); live.list(workingAt(4));
    live.list(blockedAt(5)); live.list(blockedAt(8));
    live.sent[0]?.receipts?.settled("not-written");
    live.list(blockedAt(60));
    assert.equal(live.sent.length, 2);
  } finally { live.close(); }
});

void test("a blocked lane's new parent is told", () => {
  const live = world();
  try {
    live.list(blockedAt(0)); live.list(blockedAt(3));
    live.parentSource.emit(agentList([orchestrator, rawAgent("orch-2", { role: "orchestrator" })]));
    live.list(blockedAt(4), { parent_name: "agent-orch-2" }); live.list(blockedAt(5), { parent_name: "agent-orch-2" });
    assert.deepEqual(live.sent.map(({ to }) => to), ["session-orch", "session-orch-2"]);
  } finally { live.close(); }
});

void test("a prompt still open after its machine reconnects sends no second notice", () => {
  const live = world();
  try {
    live.list(blockedAt(0)); live.list(blockedAt(3));
    live.laneSource.close("feed lost"); live.laneSource.open(2);
    live.list(blockedAt(10)); live.list(blockedAt(20));
    assert.equal(live.sent.length, 1);
  } finally { live.close(); }
});

void test("a lane seen idle or done between two prompts is told about the second one", () => {
  for (const status of ["idle", "done"] as const) {
    const live = world();
    try {
      live.list(blockedAt(0)); live.list(blockedAt(3));
      live.list({ agent_status: status, state_change_seq: 2, at: second(4) });
      live.list(blockedAt(5)); live.list(blockedAt(8));
      assert.equal(live.texts().filter(sent => sent === PROMPT).length, 2, status);
    } finally { live.close(); }
  }
});

/** Puts the lane's saved row back under the session alone, as earlier sidecars saved it. */
function keyBySession(path: string): void {
  const database = new DatabaseSync(path);
  try {
    const changed = database.prepare("UPDATE agent SET agent_key = ? WHERE agent_key = ?").run(JSON.stringify(["session", "session-lane"]), savedKey("session-lane", "terminal-lane"));
    assert.equal(changed.changes, 1);
  } finally { database.close(); }
}

void test("a checkpoint keyed by session alone still gives one recovered notice, to the first terminal that lists it", (context) => {
  for (const [name, others] of [["one terminal", []], ["two terminals", [{ ...otherTerminal, ...done(105) }]]] as const) {
    const checkpoint = checkpointAt(context);
    life(checkpoint, workingAtStop);
    keyBySession(checkpoint.path);
    assert.deepEqual(life(checkpoint, live => live.list(turn(105), {}, undefined, others)), [RECOVERED], name);
    assert.equal(storedAgents(checkpoint.path).includes(LANE_ROW), true, name);
  }
});

void test("a session resumed in a new terminal while the sidecar was down sends nothing until it finishes a turn there", (context) => {
  const resumed = { terminal_id: "term-after-restart" };
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => live.list(turn(100)));
  const sent = life(checkpoint, (live) => {
    live.list({ agent_status: "idle", state_change_seq: 101 }, resumed);
    assert.deepEqual(live.texts(), []);
    live.list({ agent_status: "working", state_change_seq: 102 }, resumed);
    live.list(turn(107), resumed);
  });
  // No row on this machine had completion_seq before the finish, so the saved record is compared by that list.
  assert.deepEqual(sent, [RECOVERED]);
});

void test("a session resumed in a new terminal that finished before the first list sends one recovered notice", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => live.list(turn(100)));
  assert.deepEqual(life(checkpoint, live => live.list(turn(105), { terminal_id: "term-after-restart" })), [RECOVERED]);
});

void test("a session new to the sidecar takes over no other session's saved record, so its first number is a baseline", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => live.list(turn(100)));
  const idle: RawAgentSnapshot = { ...sibling, agent_status: "idle", completion_seq: 105, state_change_seq: 105 };
  assert.deepEqual(life(checkpoint, (live) => {
    live.laneSource.emit(agentList([idle]));
    assert.deepEqual(live.texts(), []);
    live.laneSource.emit(agentList([{ ...sibling, agent_status: "working", state_change_seq: 106 }]));
    live.laneSource.emit(agentList([siblingDone(110)]));
  }), [UNREPORTED.replace("agent-lane ", "agent-sibling ")]);
});

void test("a partial first comparison with a third terminal of a session does not drop another lane's recovered notice", (context) => {
  const checkpoint = checkpointAt(context);
  const at = (completion: number): Step => ({ agent_status: "idle", completion_seq: completion, state_change_seq: completion });
  life(checkpoint, live => live.list(at(100), {}, undefined, [{ ...otherTerminal, ...done(110) }, siblingDone(50)]));
  const third: RawAgentSnapshot = { ...otherTerminal, name: "agent-lane-three", pane_id: "pane-lane-three", terminal_id: "terminal-lane-three",
    agent_status: "idle", completion_seq: 100, state_change_seq: 115 };
  const sent = life(checkpoint, (live) => {
    // No completion_seq on this list, so nothing is compared before the control leg is replaced.
    const idle = (state: number): Partial<RawAgentSnapshot> => ({ agent_status: "idle", state_change_seq: state });
    live.list({ agent_status: "idle", state_change_seq: 100 }, {}, undefined, [{ ...otherTerminal, ...idle(110) }, { ...sibling, ...idle(50) }]);
    live.consumer.evictSessionlessRecords(LANE_NODE);
    live.list(at(100), {}, undefined, [third, siblingDone(120)]);
    assert.equal(live.consumer.absenceProvenFor(LANE_NODE), false);
  });
  assert.deepEqual(sent, [RECOVERED.replace("agent-lane ", "agent-sibling ")]);
});

void test("a restart of both the sidecar and Herdr sends nothing, and the next sidecar restart still recovers a finish", (context) => {
  const checkpoint = checkpointAt(context);
  const resumed = { terminal_id: "term-after-restart" };
  life(checkpoint, live => live.list(turn(500)));
  assert.deepEqual(life(checkpoint, (live) => {
    live.list({ agent_status: "idle", state_change_seq: 1 }, resumed);
    assert.deepEqual(live.texts(), []);
    live.list({ agent_status: "working", state_change_seq: 2 }, resumed); live.list(turn(3), resumed);
    live.list({ agent_status: "working", state_change_seq: 4 }, resumed);
  }), [UNREPORTED]);
  assert.deepEqual(life(checkpoint, live => live.list(turn(5), resumed)), [RECOVERED]);
});

void test("a second terminal closed while the sidecar was down is not read as a Herdr restart", (context) => {
  const checkpoint = checkpointAt(context);
  life(checkpoint, live => live.list(turn(100), {}, undefined, [{ ...otherTerminal, ...done(90) }, siblingDone(50)]));
  assert.deepEqual(life(checkpoint, live => live.list(turn(100), {}, undefined, [siblingDone(120)])),
    [RECOVERED.replace("agent-lane ", "agent-sibling ")]);
});

void test("a parent hears no report only when no message of the lane waits", () => {
  let waiting = true;
  const live = world({ messageWaiting: () => waiting });
  try {
    live.list(busy); live.list(turn(40));
    assert.deepEqual(live.texts(), []);
    waiting = false;
    live.list(turn(40));
    assert.equal(live.texts().length, 1);
  } finally { live.close(); }
});

void test("a delivered message of the lane counts as its report", () => {
  const messages = new ReportAttemptSource(error => { throw error; });
  const live = world({ messageSources: [messages] });
  try {
    live.list(busy);
    const attemptId = "message-1";
    messages.announce(listener => listener.queued({ attemptId, sendId: attemptId, senderNodeId: LANE_NODE, sender: reportSender, target: PARENT, completionHeadline: undefined }));
    messages.announce(listener => listener.settled(attemptId, "written", false));
    live.list(turn(40));
    assert.deepEqual(live.texts(), []);
  } finally { live.close(); }
});

void test("a try of a DONE message that typed nothing is no report", () => {
  const messages = new ReportAttemptSource(error => { throw error; });
  const live = world({ messageSources: [messages] });
  try {
    live.list(busy);
    const attemptId = "message-1";
    messages.announce(listener => listener.queued({ attemptId, sendId: attemptId, senderNodeId: LANE_NODE, sender: reportSender, target: PARENT, completionHeadline: "DONE" }));
    messages.announce(listener => listener.settled(attemptId, "not-written", false));
    live.list(turn(40));
    assert.deepEqual(live.texts(), ["Automated notice: lane agent-lane on lane-machine finished its turn at 7:20 AM ET and no report from it has arrived."]);
  } finally { live.close(); }
});
