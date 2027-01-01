import { strict as assert } from "node:assert";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { AgentStateMessage } from "@cairn/contract";
import { MachineAuthorityRegistry, type AuthorityDispatcherPort, type DispatchedSettlement, type LeaseTransition } from "../src/connector-uplink/machine-authority.ts";
import { wireDeliveryFeed } from "../src/compose.ts";
import {
  QUESTION_DISCOVERY_SCHEDULE_MS,
  QUESTION_TRACKING_INTERVAL_MS,
  type FeedDiagnostic,
} from "../src/feed/index.ts";
import {
  agentList,
  CLAUDE_APPROVAL_SCREEN,
  CLAUDE_EMPTY_PROMPT_SCREEN,
  CLAUDE_QUESTION_SCREEN,
  CODEX_APPROVAL_SCREEN,
  CODEX_EMPTY_PROMPT_SCREEN,
  CODEX_PROSE_QUESTION_SCREEN,
  createQuestionHarness,
  lastAgentState,
  paneClosed,
  PLAIN_SHELL_SCREEN,
  rawAgent,
  readPromptFixture,
  RecordingQuestionObserver,
  ScriptedFeedSource,
  ScriptedPaneReader,
  withFakeClock,
} from "./feed-question-harness.mts";
import type { DaemonAgentStatus } from "../src/feed/index.ts";

const AGENT_ID = "terminal-a";
const PANE_ID = "pane-a";

void test("a sessionless Codex needs its empty prompt before input is ready", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    const hooksScreen = "  Hooks need review\n  1 hook is new or changed.\n  Hooks can run outside the sandbox after you trust them.\n\n› 1. Review hooks\n  2. Trust all and continue\n  3. Continue without trusting (hooks won't run)\n\n  enter confirm · esc skip";
    const promptScreen = readPromptFixture("codex-mac-idle-ansi.txt");
    try {
      harness.source.open(1);
      const screens = [hooksScreen, promptScreen, undefined, promptScreen, "", promptScreen, hooksScreen];
      for (const [sequence, screen] of screens.entries()) {
        harness.reader.unreadablePanes.clear();
        if (screen === undefined) harness.reader.unreadablePanes.add(PANE_ID);
        else harness.reader.screens.set(PANE_ID, screen);
        harness.source.emit(agentList([waitingAgent("working", {
          agent: "codex", agent_session: null, interactive_ready: true, state_change_seq: sequence,
        })]));
        const pending = harness.stateFrames().at(-1)?.message;
        assert.ok(pending?.type === "agent.state");
        if (sequence > 0) assert.equal(pending.inputReady, false, `read ${sequence} has no current prompt evidence`);
        await clock.flush();
        const observed = harness.stateFrames().at(-1)?.message;
        assert.ok(observed?.type === "agent.state");
        assert.equal(observed.state, "starting");
        assert.equal(observed.sessionId, null);
        assert.equal(observed.inputReady, screen === promptScreen, `screen ${sequence}`);
      }
      const readsBeforeDiscovery = harness.reader.requests.length;
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
      assert.equal(harness.reader.requests.length - readsBeforeDiscovery, QUESTION_DISCOVERY_SCHEDULE_MS.length - 1, "discovery completes before tracking");
      harness.reader.screens.set(PANE_ID, promptScreen);
      harness.source.emit(agentList([waitingAgent("working",
        { agent: "codex", agent_session: null, interactive_ready: true, state_change_seq: screens.length - 1 })]));
      await clock.advance(QUESTION_TRACKING_INTERVAL_MS);
      const recovered = harness.stateFrames().at(-1)?.message;
      assert.ok(recovered?.type === "agent.state" && recovered.inputReady === true, "a dismissed dialog is noticed after discovery expires without a status or sequence change");
    } finally {
      harness.close();
    }
  });
});

void test("a captured footer publishes questionNeedsOpen and the opened read clears it with a new id", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, readPromptFixture("codex-0.162.1-windows-queued-question-footer-only-ansi.txt"));
      harness.source.emit(agentList([waitingAgent("blocked", { agent: "codex" })]));
      await clock.flush();
      const collapsed = harness.messages.filter((entry) => entry.message.type === "agent.state").at(-1)?.message;
      assert.equal(collapsed?.type, "agent.state");
      assert.ok(collapsed?.type === "agent.state" && collapsed.questionNeedsOpen === true);
      assert.equal(collapsed.state, "question");
      assert.equal(harness.consumer.questionNeedsOpen("machine-a", "session-a"), true);
      harness.reader.screens.set(PANE_ID, readPromptFixture("codex-0.162.1-windows-queued-question-open-ansi.txt"));
      await clock.advance(QUESTION_TRACKING_INTERVAL_MS);
      const opened = harness.messages.filter((entry) => entry.message.type === "agent.state").at(-1)?.message;
      assert.ok(opened?.type === "agent.state");
      assert.equal(opened.state, "question");
      assert.equal(opened.questionNeedsOpen, undefined);
      assert.notEqual(opened.questionId, collapsed.questionId);
      assert.equal(harness.consumer.questionNeedsOpen("machine-a", "session-a"), false);
    } finally {
      harness.close();
    }
  });
});

function waitingAgent(status: DaemonAgentStatus, overrides = {}) {
  return rawAgent("a", { agent_status: status, ...overrides });
}

function latestAgentStateFrame(harness: ReturnType<typeof createQuestionHarness>, agentId = AGENT_ID) {
  return harness.messages.map(({ message }) => message)
    .findLast((message): message is AgentStateMessage => message.type === "agent.state" && message.agentId === agentId);
}

const GEMINI_TWO_LINE_DRAFT = readFileSync(new URL(
  "../../connector/test/fixtures/claude-input/agy-1.6.4-twoline-ansi.txt", import.meta.url), "utf8");

const UNREADABLE_PANE = Symbol("unreadable pane");

// Claude's final prose ends in a question above an empty box: a done read must not parse it.
const CLAUDE_DONE_QUESTION_PROSE_SCREEN = CLAUDE_EMPTY_PROMPT_SCREEN.replace(
  /\n(─{10,})\n❯\n/u,
  "\n⏺ Should I also update the README before you merge?\n\n$1\n❯\n",
);
// Live idle screens from CAI-2642; the codex-cli 0.162.1 ones read as unknown before its fix.
const CODEX_0162_RESUMED_IDLE_SCREEN = readPromptFixture("codex-0.162.1-resumed-idle-ansi.txt");
const CODEX_0162_BRANCH_IDLE_SCREEN = readPromptFixture("codex-0.162.1-branch-status-idle-ansi.txt");
// A long turn leaves only the footer once the question's own rows have scrolled away.
const CODEX_QUEUED_QUESTION_SCROLLED_OFF_SCREEN = readPromptFixture("codex-0.162.1-queued-question-collapsed-plain.txt")
  .split("\n")
  .filter((row) => !/^(?:\u2022 Which | {2}\u2022 (?:Start at|Keep mode))/u.test(row))
  .join("\n");
const CLAUDE_TYPED_INPUT_SCREEN = CLAUDE_EMPTY_PROMPT_SCREEN.replace("\n❯\n", "\n❯ half a sentence\n");

void test("Herdr readiness fills in only an unrecognized prompt on a resting non-Gemini agent", async () => {
  const cases = [
    { status: "idle", ready: true, screen: PLAIN_SHELL_SCREEN, state: "waiting" },
    { status: "done", ready: true, screen: PLAIN_SHELL_SCREEN, state: "waiting" },
    { status: "idle", ready: false, screen: PLAIN_SHELL_SCREEN, state: "unknown", reason: "prompt-unrecognized" },
    { status: "idle", screen: PLAIN_SHELL_SCREEN, state: "unknown", reason: "prompt-unrecognized" },
    { status: "idle", ready: true, screen: CLAUDE_TYPED_INPUT_SCREEN, state: "waiting" },
    { status: "idle", ready: true, screen: readPromptFixture("claude-2.1.358-windows-named-idle-ansi.txt"), state: "waiting" },
    { status: "idle", ready: true, screen: CLAUDE_QUESTION_SCREEN, state: "question" },
    { status: "idle", ready: true, screen: UNREADABLE_PANE, state: "unknown", reason: "screen-unreadable" },
    { status: "blocked", ready: true, screen: CLAUDE_APPROVAL_SCREEN, state: "question" },
    { status: "blocked", ready: true, screen: PLAIN_SHELL_SCREEN, state: "unknown", reason: "screen-unparsed" },
    { status: "working", ready: true, screen: PLAIN_SHELL_SCREEN, state: "running" },
    { status: "done", agent: "gemini", ready: true, screen: readPromptFixture("agy-1.5.27-working-plain.txt"), state: "running" },
    { status: "done", agent: "gemini", ready: true, screen: PLAIN_SHELL_SCREEN, state: "unknown", reason: "prompt-unrecognized" },
  ] as const;
  for (const fixture of cases) {
    await withFakeClock(async (clock) => {
      const harness = createQuestionHarness();
      try {
        harness.source.open(1);
        if (fixture.screen === UNREADABLE_PANE) harness.reader.unreadablePanes.add(PANE_ID);
        else harness.reader.screens.set(PANE_ID, fixture.screen);
        harness.source.emit(agentList([waitingAgent(fixture.status, {
          ...("agent" in fixture ? { agent: fixture.agent } : {}),
          ...("ready" in fixture ? { interactive_ready: fixture.ready } : {}),
        })]));
        if (fixture.status === "idle") {
          assert.equal(lastAgentState(harness.messages, AGENT_ID)?.unknownReason, "screen-pending");
        } else if (fixture.status === "blocked") {
          assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "blocked");
        }
        await clock.flush();
        const observed = lastAgentState(harness.messages, AGENT_ID);
        assert.equal(observed?.state, fixture.state, fixture.status);
        assert.equal(observed?.unknownReason, "reason" in fixture ? fixture.reason : undefined);
      } finally {
        harness.close();
      }
    });
  }
});

void test("Gemini repaints change Fleet activity after discovery with the same done snapshot", async () => {
  await withFakeClock(async clock => {
    let now = Date.parse("2026-12-30T12:00:00Z");
    const harness = createQuestionHarness({ now: () => new Date(now).toISOString() });
    const snapshot = agentList([waitingAgent("done", { agent: "gemini", state_change_seq: 12 })]);
    const passive = readPromptFixture("agy-task-strip-plain.txt");
    const active = passive.replace("8m timer running", "5m timer.sh running");
    const foreground = `▸ queued note\n${active}`;
    const latest = () => latestAgentStateFrame(harness);
    const refresh = async (screen: string) => {
      now += QUESTION_TRACKING_INTERVAL_MS;
      harness.reader.screens.set(PANE_ID, screen);
      harness.source.emit(snapshot);
      await clock.flush();
      return [latest()?.state, latest()?.background, latest()?.unknownReason];
    };
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, passive);
      harness.source.emit(snapshot);
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
      assert.equal(latest()?.state, "waiting");
      assert.deepEqual(await refresh(active), ["running", true, undefined]);
      const reads = harness.reader.requestCountFor(PANE_ID);
      harness.source.emit(snapshot);
      await clock.flush();
      assert.equal(harness.reader.requestCountFor(PANE_ID), reads, "bursts respect the reread interval");
      assert.deepEqual(await refresh(passive), ["waiting", undefined, undefined]);
      assert.deepEqual(await refresh(foreground), ["running", undefined, undefined]);
      assert.deepEqual(await refresh(active), ["running", true, undefined]);
      assert.deepEqual(await refresh(passive.replace("timer running", "timer clipped…")), ["unknown", undefined, "prompt-unrecognized"]);
    } finally {
      harness.close();
    }
  });
});

void test("Gemini clipped shell commands still report background running", async () => {
  for (const fixture of ["path-task", "cwd-task"]) {
    const screen = readFileSync(new URL(
      `../../connector/test/fixtures/claude-input/agy-1.6.6-${fixture}-derived-plain.txt`, import.meta.url), "utf8");
    await withFakeClock(async clock => {
      const harness = createQuestionHarness();
      const reads: string[] = [];
      const unsubscribe = harness.consumer.onGeminiRead((_nodeId, _terminalId, _occurrenceId, outcome) => {
        reads.push(outcome);
      });
      try {
        harness.source.open(1);
        harness.reader.screens.set(PANE_ID, screen);
        harness.source.emit(agentList([waitingAgent("done", { agent: "gemini" })]));
        await clock.flush();
        assert.deepEqual(reads, ["background-running"], fixture);
        const frame = latestAgentStateFrame(harness);
        assert.deepEqual([frame?.state, frame?.background, frame?.unknownReason], ["running", true, undefined], fixture);
      } finally {
        unsubscribe();
        harness.close();
      }
    });
  }
});

void test("a scrolled Gemini draft keeps prior Idle without establishing it", async () => {
  await withFakeClock(async clock => {
    let now = Date.parse("2026-12-30T12:00:00Z");
    const harness = createQuestionHarness({ now: () => new Date(now).toISOString() });
    const snapshot = agentList([waitingAgent("done", { agent: "gemini", state_change_seq: 12 })]);
    const empty = readPromptFixture("agy-1.5.27-empty-plain.txt");
    const draft = empty.replace("\n>\n", "\n > ↑ 3 more lines\n  draft text\n");
    const latest = () => latestAgentStateFrame(harness);
    const refresh = async (screen: string) => {
      now += QUESTION_TRACKING_INTERVAL_MS;
      harness.reader.screens.set(PANE_ID, screen);
      harness.source.emit(snapshot);
      await clock.flush();
      return latest();
    };
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, draft);
      harness.source.emit(snapshot);
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
      assert.equal(latest()?.state, "unknown");
      const idle = await refresh(empty);
      assert.equal(idle?.state, "waiting");
      assert.deepEqual(await refresh(draft), idle);
      assert.deepEqual(await refresh(draft), idle);
    } finally {
      harness.close();
    }
  });
});

void test("Gemini Idle survives a draft and one bad reread but two consecutive bad reads show unknown", async () => {
  await withFakeClock(async clock => {
    let now = Date.parse("2026-12-30T12:00:00Z");
    const harness = createQuestionHarness({ now: () => new Date(now).toISOString() });
    const snapshot = agentList([waitingAgent("done", { agent: "gemini", state_change_seq: 12 })]);
    const empty = readPromptFixture("agy-1.5.27-empty-plain.txt");
    const draft = readPromptFixture("agy-1.5.27-typed-plain.txt");
    const latest = () => latestAgentStateFrame(harness);
    const refresh = async (screen: string | typeof UNREADABLE_PANE) => {
      now += QUESTION_TRACKING_INTERVAL_MS;
      harness.reader.unreadablePanes.clear();
      if (screen === UNREADABLE_PANE) harness.reader.unreadablePanes.add(PANE_ID);
      else harness.reader.screens.set(PANE_ID, screen);
      harness.source.emit(snapshot);
      await clock.flush();
      return latest();
    };
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, empty);
      harness.source.emit(snapshot);
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
      const idle = latest();
      assert.equal(idle?.state, "waiting");
      const reads = harness.reader.requestCountFor(PANE_ID);
      assert.deepEqual(await refresh(UNREADABLE_PANE), idle);
      assert.deepEqual(await refresh(draft), idle);
      assert.deepEqual(await refresh(draft), idle);
      assert.deepEqual(await refresh(PLAIN_SHELL_SCREEN), idle);
      assert.equal(harness.reader.requestCountFor(PANE_ID), reads + 4);
      assert.equal((await refresh(UNREADABLE_PANE))?.unknownReason, "screen-unreadable");
      assert.equal((await refresh(empty))?.state, "waiting");
      assert.equal((await refresh(PLAIN_SHELL_SCREEN))?.state, "waiting");
      assert.equal((await refresh(PLAIN_SHELL_SCREEN))?.unknownReason, "prompt-unrecognized");
    } finally {
      harness.close();
    }
  });
});

void test("Gemini Idle survives repeated two-line drafts and drafts over passive tasks", async () => {
  const empty = readPromptFixture("agy-1.5.27-empty-plain.txt");
  const passive = readPromptFixture("agy-task-strip-plain.txt")
    .replace("\n>\n", "\n> draft text\n").replace("? for shortcuts", "");
  const quoted = GEMINI_TWO_LINE_DRAFT.replace("second line draft", "> quoted text");
  for (const [label, draft] of [
    ["two-line draft", GEMINI_TWO_LINE_DRAFT], ["draft over passive timer", passive], ["quoted continuation", quoted],
  ] as const) {
    await withFakeClock(async clock => {
      let now = Date.parse("2026-12-30T12:00:00Z");
      const harness = createQuestionHarness({ now: () => new Date(now).toISOString() });
      const snapshot = agentList([waitingAgent("done", { agent: "gemini", state_change_seq: 12 })]);
      try {
        harness.source.open(1);
        harness.reader.screens.set(PANE_ID, empty);
        harness.source.emit(snapshot);
        await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
        const idle = latestAgentStateFrame(harness);
        assert.equal(idle?.state, "waiting");
        harness.reader.screens.set(PANE_ID, draft);
        for (const index of [1, 2]) {
          now += QUESTION_TRACKING_INTERVAL_MS;
          harness.source.emit(snapshot);
          await clock.flush();
          assert.deepEqual(latestAgentStateFrame(harness), idle, `${label}, reread ${index}`);
        }
      } finally {
        harness.close();
      }
    });
  }
});

void test("a backward wall-clock step cannot hide a newly ambiguous Gemini strip", async () => {
  await withFakeClock(async clock => {
    let now = Date.parse("2026-12-30T12:00:00Z");
    const harness = createQuestionHarness({ now: () => new Date(now).toISOString() });
    const snapshot = agentList([waitingAgent("done", { agent: "gemini", state_change_seq: 12 })]);
    const passive = readPromptFixture("agy-task-strip-plain.txt");
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, passive);
      harness.source.emit(snapshot);
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
      assert.equal(latestAgentStateFrame(harness)?.state, "waiting");
      const reads = harness.reader.requestCountFor(PANE_ID);
      now -= QUESTION_TRACKING_INTERVAL_MS;
      harness.reader.screens.set(PANE_ID, passive.replace("1 task(s)", "2 task(s)"));
      harness.source.emit(snapshot);
      await clock.flush();
      assert.equal(harness.reader.requestCountFor(PANE_ID), reads + 1);
      assert.equal(latestAgentStateFrame(harness)?.state, "waiting");
      harness.source.emit(snapshot);
      await clock.flush();
      assert.equal(harness.reader.requestCountFor(PANE_ID), reads + 1);
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
      assert.equal(latestAgentStateFrame(harness)?.unknownReason, "prompt-unrecognized");
    } finally {
      harness.close();
    }
  });
});

void test("a status event without readiness cannot use the previous list's ready signal", async () => {
  await withFakeClock(async clock => {
    const harness = createQuestionHarness();
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, PLAIN_SHELL_SCREEN);
      harness.source.emit(agentList([waitingAgent("working", { interactive_ready: true })]));
      harness.source.emit({ event: "pane.agent_status_changed", data: {
        pane_id: PANE_ID, workspace_id: "workspace-a", agent_status: "idle",
      } });
      await clock.flush();
      assert.partialDeepStrictEqual(lastAgentState(harness.messages, AGENT_ID), {
        state: "unknown", unknownReason: "prompt-unrecognized",
      });
      harness.source.emit(agentList([waitingAgent("idle", { interactive_ready: true })]));
      assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "waiting");
      assert.equal(harness.consumer.inputStateForAgent("machine-a", AGENT_ID), "unknown");
      assert.equal(harness.consumer.inputStateForSession("machine-a", "session-a"), "unknown");
    } finally {
      harness.close();
    }
  });
});

void test("an unread Claude session file keeps the original reading despite Herdr readiness", async () => {
  await withFakeClock(async clock => {
    const harness = createQuestionHarness({ readsClaudeSessionStatusFor: () => true });
    try {
      harness.source.open(1);
      await clock.flush();
      harness.reader.screens.set(PANE_ID, PLAIN_SHELL_SCREEN);
      harness.source.emit(agentList([waitingAgent("idle", { interactive_ready: true, claude_session_status: "unread" })]));
      await clock.flush();
      assert.partialDeepStrictEqual(lastAgentState(harness.messages, AGENT_ID), {
        state: "unknown", unknownReason: "prompt-unrecognized",
      });
      harness.reader.screens.set(PANE_ID, CLAUDE_EMPTY_PROMPT_SCREEN);
      harness.source.emit(agentList([waitingAgent("idle", { interactive_ready: true, claude_session_status: "unread", state_change_seq: 2 })]));
      await clock.flush();
      assert.partialDeepStrictEqual(lastAgentState(harness.messages, AGENT_ID), {
        state: "unknown", unknownReason: "background-unread",
      });
    } finally {
      harness.close();
    }
  });
});

void test("the feed logs one readiness fallback per entry and names only the agent kind and IDs", async () => {
  await withFakeClock(async clock => {
    const diagnostics: FeedDiagnostic[] = [];
    const harness = createQuestionHarness({ onDiagnostic: event => diagnostics.push(event) });
    const ready = waitingAgent("idle", { interactive_ready: true });
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, PLAIN_SHELL_SCREEN);
      harness.source.emit(agentList([ready]));
      await clock.flush();
      harness.source.emit(agentList([ready]));
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
      const entry = { kind: "waiting-from-herdr", nodeId: "machine-a", agentId: AGENT_ID, agentKind: "claude" };
      assert.deepEqual(diagnostics, [entry]);
      harness.source.emit(agentList([waitingAgent("idle", { interactive_ready: false })]));
      harness.source.emit(agentList([ready]));
      await clock.flush();
      assert.deepEqual(diagnostics, [entry, entry]);
    } finally {
      harness.close();
    }
  });
});

// Test contract corrected because: ruling D (decision-937) and the remote-agent-control requirement
// "Blocked and question as a screen inference" make waiting need a recognized empty prompt and turn
// every completed unusable read into unknown with its reason; the old rows mapped them to waiting
// and blocked.
const MAPPING_CASES: readonly Readonly<{
  status: DaemonAgentStatus;
  agent?: "claude" | "codex" | "muse" | "agy";
  screenName: string;
  screen: string | typeof UNREADABLE_PANE;
  expectedState: string;
  expectedReason?: string;
  expectsQuestionId: boolean;
}>[] = [
  { status: "idle", agent: "agy", screenName: "an empty prompt", screen: readPromptFixture("agy-1.5.27-empty-plain.txt"), expectedState: "waiting", expectsQuestionId: false },
  { status: "idle", agent: "agy", screenName: "an empty prompt above a background timer", screen: readPromptFixture("agy-task-strip-plain.txt"), expectedState: "waiting", expectsQuestionId: false },
  { status: "done", agent: "agy", screenName: "an empty prompt", screen: readPromptFixture("agy-1.5.27-done-plain.txt"), expectedState: "waiting", expectsQuestionId: false },
  { status: "idle", agent: "agy", screenName: "typed input", screen: readPromptFixture("agy-1.5.27-typed-plain.txt"), expectedState: "unknown", expectedReason: "prompt-unrecognized", expectsQuestionId: false },
  // Test contract corrected because: Herdr reports agy idle or done mid-turn, and the working footer proves the turn runs (CAI-6091).
  { status: "idle", agent: "agy", screenName: "an active turn", screen: readPromptFixture("agy-1.5.27-working-plain.txt"), expectedState: "running", expectsQuestionId: false },
  { status: "done", agent: "agy", screenName: "queued messages under a running turn", screen: readPromptFixture("agy-queued-turn-plain.txt"), expectedState: "running", expectsQuestionId: false },
  { status: "done", agent: "agy", screenName: "a footer between turns", screen: readPromptFixture("agy-turn-ending-plain.txt"), expectedState: "unknown", expectedReason: "prompt-unrecognized", expectsQuestionId: false },
  { status: "done", agent: "agy", screenName: "a screen mid-redraw", screen: readPromptFixture("agy-mid-redraw-plain.txt"), expectedState: "unknown", expectedReason: "prompt-unrecognized", expectsQuestionId: false },
  { status: "blocked", agent: "agy", screenName: "an approval menu", screen: readPromptFixture("agy-1.5.27-approval-plain.txt"), expectedState: "blocked", expectsQuestionId: false },
  { status: "idle", agent: "muse", screenName: "an empty prompt", screen: readPromptFixture("muse-1.4.25-empty-plain.txt"), expectedState: "waiting", expectsQuestionId: false },
  { status: "done", agent: "muse", screenName: "an empty prompt", screen: readPromptFixture("muse-1.4.25-done-plain.txt"), expectedState: "waiting", expectsQuestionId: false },
  { status: "idle", agent: "muse", screenName: "typed input", screen: readPromptFixture("muse-1.4.25-typed-plain.txt"), expectedState: "unknown", expectedReason: "prompt-unrecognized", expectsQuestionId: false },
  { status: "idle", agent: "muse", screenName: "an active turn", screen: readPromptFixture("muse-1.4.25-working-plain.txt"), expectedState: "unknown", expectedReason: "prompt-unrecognized", expectsQuestionId: false },
  { status: "blocked", agent: "muse", screenName: "an approval menu", screen: readPromptFixture("muse-1.4.25-approval-plain.txt"), expectedState: "unknown", expectedReason: "screen-unparsed", expectsQuestionId: false },
  { status: "blocked", screenName: "a parsed interaction", screen: CLAUDE_APPROVAL_SCREEN, expectedState: "question", expectsQuestionId: true },
  { status: "blocked", screenName: "no interaction", screen: PLAIN_SHELL_SCREEN, expectedState: "unknown", expectedReason: "screen-unparsed", expectsQuestionId: false },
  { status: "blocked", screenName: "an empty prompt", screen: CLAUDE_EMPTY_PROMPT_SCREEN, expectedState: "unknown", expectedReason: "screen-unparsed", expectsQuestionId: false },
  { status: "blocked", agent: "codex", screenName: "a real unparsed approval", screen: CODEX_APPROVAL_SCREEN, expectedState: "unknown", expectedReason: "screen-unparsed", expectsQuestionId: false },
  { status: "blocked", agent: "codex", screenName: "the captured Windows command approval", screen: readPromptFixture("codex-windows-approval-visible.txt"), expectedState: "question", expectsQuestionId: true },
  { status: "blocked", agent: "codex", screenName: "the captured collapsed queued question", screen: readPromptFixture("codex-0.162.1-queued-question-collapsed-ansi.txt"), expectedState: "question", expectsQuestionId: true },
  { status: "blocked", agent: "codex", screenName: "the captured Windows queue footer with its question scrolled off", screen: readPromptFixture("codex-windows-queued-question-footer-plain.txt"), expectedState: "question", expectsQuestionId: true },
  { status: "blocked", agent: "codex", screenName: "a queued question whose text scrolled off", screen: CODEX_QUEUED_QUESTION_SCROLLED_OFF_SCREEN, expectedState: "question", expectsQuestionId: true },
  { status: "blocked", screenName: "an unreadable pane", screen: UNREADABLE_PANE, expectedState: "unknown", expectedReason: "screen-unreadable", expectsQuestionId: false },
  { status: "idle", screenName: "a parsed interaction", screen: CLAUDE_QUESTION_SCREEN, expectedState: "question", expectsQuestionId: true },
  { status: "idle", screenName: "an empty prompt", screen: CLAUDE_EMPTY_PROMPT_SCREEN, expectedState: "waiting", expectsQuestionId: false },
  { status: "idle", screenName: "typed input", screen: CLAUDE_TYPED_INPUT_SCREEN, expectedState: "unknown", expectedReason: "prompt-unrecognized", expectsQuestionId: false },
  { status: "idle", screenName: "no interaction", screen: PLAIN_SHELL_SCREEN, expectedState: "unknown", expectedReason: "prompt-unrecognized", expectsQuestionId: false },
  { status: "idle", screenName: "an unreadable pane", screen: UNREADABLE_PANE, expectedState: "unknown", expectedReason: "screen-unreadable", expectsQuestionId: false },
  { status: "idle", agent: "codex", screenName: "another kind's empty prompt", screen: CLAUDE_EMPTY_PROMPT_SCREEN, expectedState: "unknown", expectedReason: "prompt-unrecognized", expectsQuestionId: false },
  { status: "done", agent: "codex", screenName: "an empty prompt", screen: CODEX_EMPTY_PROMPT_SCREEN, expectedState: "waiting", expectsQuestionId: false },
  { status: "done", agent: "claude", screenName: "an empty prompt", screen: CLAUDE_EMPTY_PROMPT_SCREEN, expectedState: "waiting", expectsQuestionId: false },
  { status: "done", agent: "claude", screenName: "question-shaped prose above an empty box", screen: CLAUDE_DONE_QUESTION_PROSE_SCREEN, expectedState: "waiting", expectsQuestionId: false },
  { status: "done", agent: "codex", screenName: "a codex-cli 0.162.1 resumed idle prompt", screen: CODEX_0162_RESUMED_IDLE_SCREEN, expectedState: "waiting", expectsQuestionId: false },
  { status: "idle", agent: "codex", screenName: "a codex-cli 0.162.1 idle prompt", screen: CODEX_0162_BRANCH_IDLE_SCREEN, expectedState: "waiting", expectsQuestionId: false },
];

void test("an agy turn read as running settles to waiting once its prompt returns under the same done status", async () => {
  await withFakeClock(async (clock) => {
    let now = "2026-12-17T09:00:00.000Z";
    const harness = createQuestionHarness({ now: () => now });
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, readPromptFixture("agy-queued-turn-plain.txt"));
      harness.source.emit(agentList([waitingAgent("done", { agent: "agy" })]));
      now = "2026-12-17T09:00:01.000Z";
      await clock.flush();
      assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "running");
      // Past discovery, only a feed refresh re-reads a pane whose status never changed.
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)! + QUESTION_TRACKING_INTERVAL_MS);
      assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "running");
      const running = latestAgentStateFrame(harness);
      harness.reader.screens.set(PANE_ID, readPromptFixture("agy-1.5.27-done-plain.txt"));
      now = "2026-12-17T09:01:05.000Z";
      harness.source.emit(agentList([waitingAgent("done", { agent: "agy" })]));
      await clock.flush();
      const waiting = latestAgentStateFrame(harness);
      assert.equal(waiting?.type, "agent.state");
      assert.equal(waiting.state, "waiting");
      assert.equal(waiting.changedAt, now);
      assert.equal(running?.type, "agent.state");
      assert.equal(running.changedAt, "2026-12-17T09:00:01.000Z");
    } finally {
      harness.close();
    }
  });
});

void test("agy waiting after an unknown redraw is dated at the empty prompt read", async () => {
  await withFakeClock(async (clock) => {
    let now = "2026-12-17T09:00:00.000Z";
    const harness = createQuestionHarness({ now: () => now });
    const roster = agentList([waitingAgent("done", { agent: "agy" })]);
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, readPromptFixture("agy-queued-turn-plain.txt"));
      harness.source.emit(roster);
      await clock.flush();
      assert.equal(latestAgentStateFrame(harness)?.state, "running");
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);

      now = "2026-12-17T09:01:05.000Z";
      harness.reader.screens.set(PANE_ID, readPromptFixture("agy-mid-redraw-plain.txt"));
      harness.source.emit(roster);
      await clock.flush();
      const unknown = latestAgentStateFrame(harness);
      assert.equal(unknown?.state, "unknown");
      assert.equal(unknown.unknownReason, "prompt-unrecognized");
      assert.equal(unknown.changedAt, now);

      now = "2026-12-17T09:01:25.000Z";
      harness.reader.screens.set(PANE_ID, readPromptFixture("agy-1.5.27-done-plain.txt"));
      harness.source.emit(roster);
      await clock.flush();
      const waiting = latestAgentStateFrame(harness);
      assert.equal(waiting?.state, "waiting");
      assert.equal(waiting.changedAt, now);
    } finally {
      harness.close();
    }
  });
});

void test("an identical agy waiting read keeps its timestamp and publishes no frame", async () => {
  await withFakeClock(async (clock) => {
    const waitingAt = "2026-12-17T09:00:00.000Z";
    let now = waitingAt;
    const harness = createQuestionHarness({ now: () => now });
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, readPromptFixture("agy-1.5.27-done-plain.txt"));
      harness.source.emit(agentList([waitingAgent("done", { agent: "agy" })]));
      await clock.flush();
      assert.equal(latestAgentStateFrame(harness)?.state, "waiting");
      assert.equal(latestAgentStateFrame(harness)?.changedAt, waitingAt);
      const deliveries = harness.messages.length;
      const reads = harness.reader.requestCountFor(PANE_ID);

      now = "2026-12-17T09:00:01.000Z";
      await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
      assert.equal(harness.reader.requestCountFor(PANE_ID), reads + 1);
      assert.equal(harness.messages.length, deliveries);
      assert.equal(harness.consumer.getRoster()[0]?.message.changedAt, waitingAt);
    } finally {
      harness.close();
    }
  });
});

void test("a fleet update for another row keeps the waiting row timestamp", async () => {
  await withFakeClock(async (clock) => {
    const waitingAt = "2026-12-17T09:00:00.000Z";
    let now = waitingAt;
    const harness = createQuestionHarness({ now: () => now });
    const agy = waitingAgent("done", { agent: "agy" });
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, readPromptFixture("agy-1.5.27-done-plain.txt"));
      harness.source.emit(agentList([agy]));
      await clock.flush();
      const waiting = latestAgentStateFrame(harness);
      assert.equal(waiting?.state, "waiting");
      assert.equal(waiting.changedAt, waitingAt);

      now = "2026-12-17T09:00:10.000Z";
      harness.source.emit(agentList([agy, rawAgent("b")]));
      await clock.flush();
      assert.equal(latestAgentStateFrame(harness, "terminal-b")?.changedAt, now);
      assert.equal(latestAgentStateFrame(harness), waiting);
      const retained = harness.consumer.getRoster().find(({ message }) => message.agentId === AGENT_ID);
      assert.equal(retained?.message.changedAt, waitingAt);
    } finally {
      harness.close();
    }
  });
});

for (const [agent, screen] of [
  ["claude", CLAUDE_EMPTY_PROMPT_SCREEN],
  ["codex", CODEX_EMPTY_PROMPT_SCREEN],
  ["muse", readPromptFixture("muse-1.4.25-done-plain.txt")],
] as const) {
  void test(`${agent} waiting after an unreadable pane is dated at the empty prompt read`, async () => {
    await withFakeClock(async (clock) => {
      let now = "2026-12-17T09:00:00.000Z";
      const harness = createQuestionHarness({ now: () => now });
      try {
        harness.source.open(1);
        harness.reader.unreadablePanes.add(PANE_ID);
        harness.source.emit(agentList([waitingAgent("done", { agent })]));
        await clock.flush();
        const unknown = latestAgentStateFrame(harness);
        assert.equal(unknown?.state, "unknown");
        assert.equal(unknown.unknownReason, "screen-unreadable");
        assert.equal(unknown.changedAt, now);

        now = "2026-12-17T09:00:01.000Z";
        harness.reader.unreadablePanes.delete(PANE_ID);
        harness.reader.screens.set(PANE_ID, screen);
        await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
        const waiting = latestAgentStateFrame(harness);
        assert.equal(waiting?.state, "waiting");
        assert.equal(waiting.changedAt, now);
      } finally {
        harness.close();
      }
    });
  });
}

for (const mappingCase of MAPPING_CASES) {
  void test(
    `${mappingCase.agent ?? "claude"} ${mappingCase.status} with ${mappingCase.screenName} maps to ${mappingCase.expectedState}${mappingCase.expectedReason === undefined ? "" : ` ${mappingCase.expectedReason}`}`,
    async () => {
      await withFakeClock(async (clock) => {
        const harness = createQuestionHarness();
        try {
          harness.source.open(1);
          if (mappingCase.screen === UNREADABLE_PANE) {
            harness.reader.unreadablePanes.add(PANE_ID);
          } else {
            harness.reader.screens.set(PANE_ID, mappingCase.screen);
          }
          harness.source.emit(agentList([waitingAgent(mappingCase.status, { agent: mappingCase.agent ?? "claude" })]));
          await clock.flush();

          const observed = lastAgentState(harness.messages, AGENT_ID);
          assert.equal(observed?.state, mappingCase.expectedState);
          assert.equal(observed?.unknownReason, mappingCase.expectedReason);
          assert.equal(
            observed?.questionId !== null,
            mappingCase.expectsQuestionId,
            "a question state carries an id and every other state carries none",
          );
        } finally {
          harness.close();
        }
      });
    },
  );
}

void test("a Codex pane at done is read and its prose question becomes a question state", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, CODEX_PROSE_QUESTION_SCREEN);
      harness.source.emit(agentList([waitingAgent("done", { agent: "codex" })]));
      await clock.advance(2_000);

      const observed = lastAgentState(harness.messages, AGENT_ID);
      assert.equal(observed?.state, "question");
      assert.notEqual(observed?.questionId, null);
      assert.notEqual(harness.reader.requests.length, 0);
    } finally {
      harness.close();
    }
  });
});

void test("a question that renders after the transition publishes within the discovery schedule", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, PLAIN_SHELL_SCREEN);
      harness.source.emit(agentList([waitingAgent("blocked")]));
      await clock.flush();
      // Test contract corrected because: a completed unparsed read of a blocked agent is unknown
      // under ruling D, not blocked.
      assert.equal(lastAgentState(harness.messages, AGENT_ID)?.unknownReason, "screen-unparsed");

      harness.reader.screens.set(PANE_ID, CLAUDE_APPROVAL_SCREEN);
      await clock.advance(2_000);

      const observed = lastAgentState(harness.messages, AGENT_ID);
      assert.equal(observed?.state, "question");
      assert.notEqual(observed?.questionId, null);
    } finally {
      harness.close();
    }
  });
});

void test("a read that lands after the agent resumed work publishes nothing and mutates nothing", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    try {
      harness.source.open(1);
      harness.reader.manual = true;
      harness.reader.screens.set(PANE_ID, CLAUDE_APPROVAL_SCREEN);
      harness.source.emit(agentList([waitingAgent("blocked")]));
      await clock.flush();

      harness.source.emit(agentList([waitingAgent("working")]));
      await clock.flush();
      const mutationsBeforeLateRead = harness.observer.mutationCount;
      const framesBeforeLateRead = harness.stateFrames().length;

      harness.reader.settleOldest();
      await clock.flush();

      assert.equal(harness.observer.mutationCount, mutationsBeforeLateRead);
      assert.equal(harness.stateFrames().length, framesBeforeLateRead);
      assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "running");
    } finally {
      harness.close();
    }
  });
});

void test("a reconnect drops this machine's ids, restarts discovery and leaves other machines alone", async () => {
  await withFakeClock(async (clock) => {
    const otherSource = new ScriptedFeedSource("machine-b");
    const reader = new ScriptedPaneReader();
    const observer = new RecordingQuestionObserver();
    const harness = createQuestionHarness({ reader, observer, extraSources: [otherSource] });
    try {
      harness.source.open(1);
      otherSource.open(1);
      reader.screens.set(PANE_ID, CLAUDE_APPROVAL_SCREEN);
      reader.screens.set("pane-b", CLAUDE_QUESTION_SCREEN);
      harness.source.emit(agentList([waitingAgent("blocked")]));
      otherSource.emit(agentList([rawAgent("b", { agent_status: "blocked" })]));
      await clock.flush();
      const otherMachineId = lastAgentState(harness.messages, "terminal-b")?.questionId;
      assert.notEqual(otherMachineId, null);
      const readsBeforeReconnect = reader.requestCountFor(PANE_ID);

      // The socket source always closes before it reopens, so this is the only path a live cycle
      // change can take.
      harness.source.close("connection dropped");
      assert.equal(
        observer.calls.some((call) => call.kind === "lose-continuity" && call.paneId === PANE_ID),
        true,
        "this machine's waiting identity is dropped",
      );
      assert.equal(reader.requestCountFor(PANE_ID), readsBeforeReconnect);
      assert.equal(lastAgentState(harness.messages, "terminal-b")?.questionId, otherMachineId);

      harness.source.open(2);
      harness.source.emit(agentList([waitingAgent("blocked")]));
      assert.equal(
        lastAgentState(harness.messages, AGENT_ID)?.questionId,
        null,
        "the fail-closed frame precedes the discovery read",
      );
      assert.equal(reader.requestCountFor(PANE_ID), readsBeforeReconnect + 1);

      await clock.flush();
      assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "question");
      assert.equal(lastAgentState(harness.messages, "terminal-b")?.questionId, otherMachineId);
    } finally {
      harness.close();
    }
  });
});

// Test contract corrected because: the newer requirement shows unknown whenever the screen cannot be
// read, so the first failed tracking read must change the display (approach Fork 6 A); only the
// tracker's identity survives the scheduled retry, and the wire never keeps the question.
void test("a failed tracking read publishes unreadable at once, and the scheduled retry restores the same id", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, CLAUDE_APPROVAL_SCREEN);
      harness.source.emit(agentList([waitingAgent("blocked")]));
      await clock.flush();
      const liveQuestionId = lastAgentState(harness.messages, AGENT_ID)?.questionId;
      assert.notEqual(liveQuestionId, null);

      harness.reader.unreadablePanes.add(PANE_ID);
      await clock.advance(QUESTION_TRACKING_INTERVAL_MS);

      assert.deepEqual(lastAgentState(harness.messages, AGENT_ID), {
        state: "unknown",
        questionId: null,
        unknownReason: "screen-unreadable",
      });
      assert.equal(
        harness.observer.calls.some((call) => call.kind === "lose-continuity"),
        false,
        "tracking always has a next read, so continuity survives the failure",
      );

      harness.reader.unreadablePanes.delete(PANE_ID);
      await clock.advance(QUESTION_TRACKING_INTERVAL_MS);
      assert.deepEqual(lastAgentState(harness.messages, AGENT_ID), {
        state: "question",
        questionId: liveQuestionId,
      });
    } finally {
      harness.close();
    }
  });
});

for (const discoveryCase of [
  { name: "a screen still painting", reason: "prompt-unrecognized", screen: PLAIN_SHELL_SCREEN },
  { name: "an unreadable pane", reason: "screen-unreadable", screen: UNREADABLE_PANE },
] as const) {
  void test(`an idle Claude with ${discoveryCase.name} through discovery is read again on each feed refresh`, async () => {
    await withFakeClock(async (clock) => {
      const harness = createQuestionHarness();
      try {
        harness.source.open(1);
        if (discoveryCase.screen === UNREADABLE_PANE) harness.reader.unreadablePanes.add(PANE_ID);
        else harness.reader.screens.set(PANE_ID, discoveryCase.screen);
        harness.source.emit(agentList([waitingAgent("idle")]));
        await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
        assert.equal(lastAgentState(harness.messages, AGENT_ID)?.unknownReason, discoveryCase.reason);

        const readsAfterDiscovery = harness.reader.requestCountFor(PANE_ID);
        harness.source.emit(agentList([waitingAgent("idle")]));
        await clock.flush();
        assert.equal(harness.reader.requestCountFor(PANE_ID), readsAfterDiscovery + 1, "one read per refresh");
        assert.equal(lastAgentState(harness.messages, AGENT_ID)?.unknownReason, discoveryCase.reason, "a screen still unknown keeps its reason");

        harness.reader.unreadablePanes.delete(PANE_ID);
        harness.reader.screens.set(PANE_ID, CLAUDE_EMPTY_PROMPT_SCREEN);
        harness.source.emit(agentList([waitingAgent("idle")]));
        await clock.flush();
        assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "waiting");

        harness.source.emit(agentList([waitingAgent("idle")]));
        await clock.flush();
        assert.equal(harness.reader.requestCountFor(PANE_ID), readsAfterDiscovery + 2, "a known reading is not read again");
      } finally {
        harness.close();
      }
    });
  });
}

void test("a question with a free-text row says so on the wire, and one without omits it", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness({ observer: new RecordingQuestionObserver() });
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, readPromptFixture("claude-free-text-menu-cursor-first-ansi.txt"));
      harness.source.emit(agentList([waitingAgent("blocked")]));
      await clock.flush();
      const freeTextState = lastAgentState(harness.messages, AGENT_ID);
      assert.equal(freeTextState?.state, "question");
      assert.equal(freeTextState?.questionAcceptsText, true);

      harness.reader.screens.set(PANE_ID, CLAUDE_QUESTION_SCREEN);
      await clock.advance(QUESTION_TRACKING_INTERVAL_MS);
      await clock.flush();
      const optionOnlyState = lastAgentState(harness.messages, AGENT_ID);
      assert.equal(optionOnlyState?.state, "question");
      assert.notEqual(optionOnlyState?.questionId, freeTextState?.questionId);
      assert.equal(optionOnlyState !== undefined && "questionAcceptsText" in optionOnlyState, false);
    } finally {
      harness.close();
    }
  });
});

void test("a question is re-asked with a new id after the agent worked in between", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, CLAUDE_APPROVAL_SCREEN);
      harness.source.emit(agentList([waitingAgent("blocked")]));
      await clock.flush();
      const firstQuestionId = lastAgentState(harness.messages, AGENT_ID)?.questionId;

      harness.source.emit(agentList([waitingAgent("working")]));
      await clock.flush();
      harness.source.emit(agentList([waitingAgent("blocked")]));
      await clock.flush();

      const secondQuestionId = lastAgentState(harness.messages, AGENT_ID)?.questionId;
      assert.notEqual(secondQuestionId, null);
      assert.notEqual(secondQuestionId, firstQuestionId);
    } finally {
      harness.close();
    }
  });
});

function browserFeed(harness: ReturnType<typeof createQuestionHarness>) {
  const messages: ReturnType<typeof createQuestionHarness>["messages"] = [];
  const subscription = harness.consumer.handleClientMessage({ type: "agent.feed.subscribe", requestId: "browser-display" }, (message) => { messages.push(message); }, true);
  return { messages, stop: (): void => { subscription?.(); } };
}

for (const trigger of ["failed read", "unrecognized repaint", "reconnect", "status round trip", "pane recreated"] as const) {
  void test(`a confirmed idle pane after ${trigger}`, async () => {
    await withFakeClock(async (clock) => {
      const reader = new ScriptedPaneReader();
      const harness = createQuestionHarness({ reader });
      const browser = browserFeed(harness);
      const snapshot = waitingAgent("idle", { state_change_seq: 1 });
      const emit = (agent = snapshot) => harness.source.emit(agentList([agent]));
      try {
        harness.source.open(1);
        reader.screens.set(PANE_ID, CLAUDE_EMPTY_PROMPT_SCREEN);
        emit();
        await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
        const prior = latestAgentStateFrame(harness);
        assert.equal(prior?.state, "waiting");
        reader.manual = true;
        switch (trigger) {
          case "failed read":
          case "unrecognized repaint":
            emit({ ...snapshot, state_change_seq: 2 });
            if (trigger === "failed read") reader.failOldest();
            else reader.settleOldest(PLAIN_SHELL_SCREEN);
            break;
          case "reconnect":
            harness.source.close("connection dropped");
            harness.source.open(2);
            emit();
            assert.equal(latestAgentStateFrame(harness)?.sessionId, prior.sessionId);
            assert.notEqual(latestAgentStateFrame(harness)?.occurrenceId, prior.occurrenceId);
            break;
          case "status round trip":
            emit({ ...snapshot, agent_status: "working" });
            assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running");
            emit();
            break;
          case "pane recreated":
            harness.source.emit(paneClosed(PANE_ID));
            emit();
            assert.notEqual(latestAgentStateFrame(harness)?.occurrenceId, prior.occurrenceId);
            break;
        }
        await clock.flush();
        assert.deepEqual(lastAgentState(browser.messages, AGENT_ID), trigger === "pane recreated" || trigger === "status round trip"
          ? { state: "unknown", questionId: null, unknownReason: "screen-pending" }
          : { state: "waiting", questionId: null });
      } finally {
        browser.stop();
        harness.close();
      }
    });
  });
}

void test("resting panes confirm a bad read without publishing a transient change", async () => {
  const cases = [
    { agent: "claude", screen: CLAUDE_EMPTY_PROMPT_SCREEN, question: CLAUDE_QUESTION_SCREEN },
    { agent: "codex", screen: CODEX_EMPTY_PROMPT_SCREEN, question: CODEX_PROSE_QUESTION_SCREEN },
    { agent: "muse", screen: readPromptFixture("muse-1.4.25-empty-plain.txt") },
    { agent: "gemini", screen: readPromptFixture("agy-1.5.27-empty-plain.txt") },
  ];
  for (const fixture of cases) {
    await withFakeClock(async (clock) => {
      const harness = createQuestionHarness();
      const browser = browserFeed(harness);
      const { reader, source, consumer } = harness;
      let sequence = 0;
      const repaint = (overrides = {}) => source.emit(agentList([waitingAgent("idle", {
        agent: fixture.agent, state_change_seq: ++sequence, interactive_ready: true, ...overrides,
      })]));
      const shown = () => lastAgentState(browser.messages, AGENT_ID);
      const strict = () => consumer.getRoster({ completedOnly: true })[0]?.message;
      try {
        source.open(1);
        reader.screens.set(PANE_ID, fixture.screen);
        repaint();
        await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
        assert.equal(shown()?.state, "waiting", fixture.agent);
        reader.manual = true;
        const frameCount = browser.messages.length;
        for (const next of ["empty", "unrecognized"] as const) {
          repaint();
          reader.failOldest();
          await clock.flush();
          assert.equal(browser.messages.length, frameCount, fixture.agent);
          assert.equal(strict()?.unknownReason, "screen-unreadable", fixture.agent);
          assert.equal(consumer.current("machine-a", AGENT_ID)?.inputState, "unknown", fixture.agent);
          assert.equal(consumer.inputStateForAgent("machine-a", AGENT_ID), "unknown", fixture.agent);
          await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
          assert.equal(reader.pendingCount, 1, fixture.agent);
          reader.settleOldest(next === "empty" ? fixture.screen : PLAIN_SHELL_SCREEN);
          await clock.flush();
          assert.equal(consumer.inputUnconfirmedForAgent("machine-a", AGENT_ID), next !== "empty");
          if (next === "empty") assert.equal(browser.messages.length, frameCount, fixture.agent);
          else assert.equal(shown()?.unknownReason, "prompt-unrecognized", fixture.agent);
        }
        repaint();
        reader.settleOldest(fixture.screen);
        await clock.flush();
        source.close("connection dropped");
        source.open(2);
        repaint();
        assert.equal(shown()?.state, "waiting", fixture.agent);
        assert.equal(strict()?.unknownReason, "screen-pending", fixture.agent);
        const reconnectedFrames = browser.messages.length;
        reader.failOldest();
        await clock.flush();
        assert.equal(strict()?.unknownReason, "screen-unreadable", fixture.agent);
        assert.equal(browser.messages.length, reconnectedFrames, fixture.agent);
        await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
        reader.settleOldest(fixture.screen);
        await clock.flush();
        assert.equal(shown()?.state, "waiting", fixture.agent);
        assert.equal(strict()?.state, "waiting", fixture.agent);
        if (fixture.question !== undefined) {
          repaint();
          reader.settleOldest(PLAIN_SHELL_SCREEN);
          await clock.flush();
          assert.equal(shown()?.state, "waiting", fixture.agent);
          repaint();
          reader.settleOldest(fixture.question);
          await clock.flush();
          assert.equal(shown()?.state, "question", fixture.agent);
        }
        repaint({ agent_session: { ...rawAgent("a").agent_session, value: "another-session" } });
        assert.equal(shown()?.unknownReason, "screen-pending", fixture.agent);
      } finally {
        browser.stop();
        harness.close();
      }
    });
  }
});

void test("a reconnect drops the idle display when discovery expires without a read", () => withFakeClock(async (clock) => {
  const harness = createQuestionHarness({ now: () => clock.now() });
  const browser = browserFeed(harness);
  const { reader, source, consumer } = harness;
  const snapshot = agentList([waitingAgent("idle")]);
  try {
    reader.screens.set(PANE_ID, CLAUDE_EMPTY_PROMPT_SCREEN);
    source.open(1);
    source.emit(snapshot);
    await clock.flush();
    source.close("connection dropped");
    reader.manual = true;
    source.open(2);
    source.emit(snapshot);
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "waiting");
    await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!);
    assert.equal(reader.pendingCount, 1);
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.unknownReason, "screen-pending");
    assert.equal(consumer.inputUnconfirmedForAgent("machine-a", AGENT_ID), true);
    reader.settleOldest();
    await clock.flush();
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "waiting");
    assert.equal(consumer.inputUnconfirmedForAgent("machine-a", AGENT_ID), false);
    reader.settleOldest();
    await clock.flush();
    source.close("connection dropped again");
    source.open(3);
    source.emit(snapshot);
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "waiting");
    source.emit(agentList([waitingAgent("blocked")]));
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "blocked");
  } finally { browser.stop(); harness.close(); }
}));

void test("renames and Cairn ID changes preserve idle, pending reads and open question identity", async () => {
  const identity = "0d64dda8-17ab-4b62-85f2-726fb7ad7261";
  for (const change of [{ name: "renamed" }, { cairn_agent_id: identity }, { cairn_agent_id: null }] as const) {
    for (const initial of ["idle", "holding", "question"] as const) {
      await withFakeClock(async clock => {
        const harness = createQuestionHarness({ now: () => clock.now() });
        const { source, reader, consumer } = harness;
        const startingId = "cairn_agent_id" in change && change.cairn_agent_id === null ? identity : null;
        const agent = waitingAgent("idle", { cairn_agent_id: startingId, state_change_seq: 1 });
        const emit = (snapshot = agent) => source.emit(agentList([snapshot]));
        try {
          source.open(1);
          reader.screens.set(PANE_ID, initial === "question" ? CLAUDE_QUESTION_SCREEN : CLAUDE_EMPTY_PROMPT_SCREEN);
          emit();
          await clock.flush();
          if (initial === "holding") {
            reader.unreadablePanes.add(PANE_ID);
            emit({ ...agent, state_change_seq: 2 });
            await clock.flush();
          }
          const before = latestAgentStateFrame(harness);
          assert.ok(before);
          assert.equal(before.state, initial === "question" ? "question" : "waiting");
          reader.manual = true;
          emit({ ...agent, ...change, state_change_seq: initial === "holding" ? 2 : 1 });
          assert.equal(latestAgentStateFrame(harness)?.state, before.state);
          assert.equal(latestAgentStateFrame(harness)?.questionId, before.questionId);
          assert.equal(consumer.inputUnconfirmedForAgent("machine-a", AGENT_ID), initial === "holding");
          assert.equal(reader.pendingCount, 0);
        } finally { harness.close(); }
      });
    }
  }
});

void test("a reconnect to the same session in a different pane starts unread", () => withFakeClock(async clock => {
  const harness = createQuestionHarness({ now: () => clock.now() });
  const browser = browserFeed(harness);
  const { source, reader, consumer, close } = harness;
  try {
    source.open(1);
    reader.screens.set(PANE_ID, CLAUDE_EMPTY_PROMPT_SCREEN);
    source.emit(agentList([waitingAgent("idle")]));
    await clock.flush();
    source.close("link interrupted");
    reader.manual = true;
    source.open(2);
    source.emit(agentList([waitingAgent("idle", { pane_id: "pane-moved" })]));
    assert.equal(consumer.getRoster()[0]?.message.unknownReason, "screen-pending");
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.unknownReason, "screen-pending");
    assert.equal(consumer.inputUnconfirmedForAgent("machine-a", AGENT_ID), true);
  } finally { browser.stop(); close(); }
}));

void test("unconfirmed input survives a pane move and a partial list before reconnect", async () => {
  const outcomes = [];
  for (const passage of ["move", "partial list"] as const) {
    await withFakeClock(async clock => {
      const { source, reader, consumer, close } = createQuestionHarness({ now: () => clock.now() });
      const snapshot = waitingAgent("idle", { state_change_seq: 1 });
      try {
        source.open(1);
        reader.screens.set(PANE_ID, CLAUDE_EMPTY_PROMPT_SCREEN);
        source.emit(agentList([snapshot]));
        await clock.flush();
        reader.manual = true;
        source.emit(agentList([{ ...snapshot, state_change_seq: 2 }]));
        reader.failOldest();
        await clock.flush();
        assert.equal(consumer.inputUnconfirmedForAgent("machine-a", AGENT_ID), true);
        if (passage === "move") {
          source.emit(agentList([{ ...snapshot, pane_id: "pane-moved" }]));
        } else {
          consumer.evictSessionlessRecords("machine-a");
          source.emit(agentList([]));
          assert.equal(consumer.getRoster({ completedOnly: true }).length, 0);
          source.close("link interrupted");
          source.open(2);
          source.emit(agentList([snapshot]));
        }
        const before = consumer.inputUnconfirmedForAgent("machine-a", AGENT_ID);
        reader.settleOldest(CLAUDE_EMPTY_PROMPT_SCREEN);
        await clock.flush();
        outcomes.push([passage, before, consumer.inputUnconfirmedForAgent("machine-a", AGENT_ID)]);
      } finally { close(); }
    });
  }
  assert.deepEqual(outcomes, [["move", true, false], ["partial list", true, false]]);
});

void test("a reconnect and a discarded read cannot extend an idle hold past its deadline", () => withFakeClock(async clock => {
  const harness = createQuestionHarness({ now: () => clock.now() });
  const browser = browserFeed(harness);
  const { source, reader, consumer } = harness;
  const snapshot = waitingAgent("idle", { state_change_seq: 1 });
  const deadline = QUESTION_DISCOVERY_SCHEDULE_MS.at(-1)!;
  try {
    source.open(1);
    reader.screens.set(PANE_ID, CLAUDE_EMPTY_PROMPT_SCREEN);
    source.emit(agentList([snapshot]));
    await clock.flush();
    reader.manual = true;
    source.close("link interrupted");
    source.open(2);
    source.emit(agentList([snapshot]));
    await clock.advance(deadline - QUESTION_TRACKING_INTERVAL_MS);
    source.close("link interrupted again");
    source.open(3);
    source.emit(agentList([snapshot]));
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "waiting");
    reader.settleOldest();
    await clock.flush();
    assert.equal(reader.pendingCount, 1);
    reader.failOldest();
    await clock.flush();
    await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
    assert.equal(reader.pendingCount, 1);
    source.open(4);
    reader.settleOldest();
    await clock.flush();
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "waiting");
    await clock.advance(QUESTION_TRACKING_INTERVAL_MS - QUESTION_DISCOVERY_SCHEDULE_MS[1]!);
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.unknownReason, "screen-unreadable");
    assert.equal(consumer.inputUnconfirmedForAgent("machine-a", AGENT_ID), true);
  } finally { browser.stop(); harness.close(); }
}));

void test("the last discovery read can fail and its confirmation has a deadline", () => withFakeClock(async clock => {
  const harness = createQuestionHarness({ now: () => clock.now() });
  const browser = browserFeed(harness);
  const { source, reader, consumer } = harness;
  try {
    source.open(1);
    reader.screens.set(PANE_ID, CLAUDE_EMPTY_PROMPT_SCREEN);
    source.emit(agentList([waitingAgent("idle")]));
    await clock.advance(QUESTION_DISCOVERY_SCHEDULE_MS.at(-2)!);
    reader.manual = true;
    await clock.advance(QUESTION_TRACKING_INTERVAL_MS);
    reader.failOldest();
    await clock.flush();
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "waiting");
    const retryDelay = QUESTION_DISCOVERY_SCHEDULE_MS[1]!;
    await clock.advance(retryDelay);
    assert.equal(reader.pendingCount, 1);
    const reads = reader.requests.length;
    source.open(2);
    reader.settleOldest();
    await clock.flush();
    assert.equal(reader.pendingCount, 0);
    await clock.advance(QUESTION_TRACKING_INTERVAL_MS - retryDelay);
    assert.equal(reader.requests.length, reads);
    assert.equal(lastAgentState(browser.messages, AGENT_ID)?.unknownReason, "screen-unreadable");
    assert.equal(consumer.inputUnconfirmedForAgent("machine-a", AGENT_ID), true);
  } finally { browser.stop(); harness.close(); }
}));

void test("an in-flight delivery shows a resting pane working to the browser while internal readers still see unknown, for every agent kind", async () => {
  const cases = [{ agent: "claude", status: "idle" }, { agent: "codex", status: "idle" },
    { agent: "gemini", status: "done" }, { agent: "muse", status: "done" }] as const;
  for (const fixture of cases) {
    await withFakeClock(async (clock) => {
      const harness = createQuestionHarness();
      const browser = browserFeed(harness);
      const screenMessages: ReturnType<typeof createQuestionHarness>["messages"] = [];
      const stopScreen = harness.consumer.subscribe((message) => { screenMessages.push(message); }, { screenOnly: true });
      try {
        harness.source.open(1);
        if (fixture.agent === "muse") harness.reader.unreadablePanes.add(PANE_ID);
        else harness.reader.screens.set(PANE_ID, PLAIN_SHELL_SCREEN);
        const snapshot = agentList([waitingAgent(fixture.status, { agent: fixture.agent })]);
        harness.source.emit(snapshot);
        await clock.flush();
        assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "unknown", fixture.agent);
        assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown", fixture.agent);
        harness.consumer.deliveryStarted("machine-a", PANE_ID, `start-${fixture.agent}`);
        assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running", fixture.agent);
        assert.equal(lastAgentState(browser.messages, AGENT_ID)?.unknownReason, undefined, fixture.agent);
        assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "unknown", `${fixture.agent} internal fleet`);
        assert.equal(lastAgentState(screenMessages, AGENT_ID)?.state, "unknown", `${fixture.agent} screen-only`);
        assert.equal(harness.consumer.inputStateForAgent("machine-a", AGENT_ID), "unknown", `${fixture.agent} automation guard`);
        harness.source.emit(snapshot);
        await clock.flush();
        assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running", fixture.agent);
        assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "unknown", fixture.agent);
        harness.consumer.deliverySettled("machine-a", PANE_ID, `start-${fixture.agent}`);
        assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running", fixture.agent);
        await clock.flush();
        assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown", fixture.agent);
        assert.equal(lastAgentState(browser.messages, AGENT_ID)?.unknownReason, fixture.agent === "muse" ? "screen-unreadable" : "prompt-unrecognized", fixture.agent);
      } finally { browser.stop(); stopScreen(); harness.close(); }
    });
  }
});

void test("a screen read issued during a delivery and finished after it settles never flashes input unknown to the browser", async () => {
  await withFakeClock(async (clock) => {
    const reader = new ScriptedPaneReader();
    reader.manual = true;
    const harness = createQuestionHarness({ reader });
    const browser = browserFeed(harness);
    try {
      harness.source.open(1);
      harness.source.emit(agentList([waitingAgent("idle")]));
      await clock.flush();
      assert.equal(reader.pendingCount, 1);
      harness.consumer.deliveryStarted("machine-a", PANE_ID, "mid-read-start");
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running");
      const framesAtStart = browser.messages.length;
      reader.settleOldest(PLAIN_SHELL_SCREEN);
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running");
      assert.equal(harness.observer.mutationCount, 0, "a mid-delivery screen touches no tracker");
      harness.consumer.deliverySettled("machine-a", PANE_ID, "mid-read-start");
      assert.equal(reader.pendingCount, 1, "the settle schedules a fresh read");
      harness.source.emit(agentList([waitingAgent("idle")]));
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running");
      reader.screens.set(PANE_ID, CLAUDE_EMPTY_PROMPT_SCREEN);
      reader.settleOldest();
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "waiting");
      for (const frame of browser.messages.slice(framesAtStart)) {
        assert.notEqual(frame.message.type === "agent.state" ? frame.message.state : undefined, "unknown");
      }
    } finally { browser.stop(); harness.close(); }
  });
});

void test("overlapping deliveries hold the browser pane working until the last settles, and a late settle from before a feed loss cannot end a later delivery", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    const browser = browserFeed(harness);
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, PLAIN_SHELL_SCREEN);
      const snapshot = agentList([waitingAgent("idle")]);
      harness.source.emit(snapshot);
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown");
      harness.consumer.deliveryStarted("machine-a", PANE_ID, "overlap-a");
      harness.consumer.deliveryStarted("machine-a", PANE_ID, "overlap-b");
      harness.consumer.deliverySettled("machine-a", PANE_ID, "overlap-a");
      harness.source.emit(snapshot);
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running", "one delivery still typing");
      harness.consumer.deliverySettled("machine-a", PANE_ID, "overlap-b");
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown", "the fresh read decides after the last settle");
      harness.consumer.deliverySettled("machine-a", PANE_ID, "overlap-b");
      harness.source.emit(snapshot);
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown", "a stray settle changes nothing");
      harness.consumer.deliveryStarted("machine-a", PANE_ID, "before-loss");
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running");
      harness.source.close("feed lost");
      harness.consumer.deliverySettled("machine-a", PANE_ID, "before-loss");
      harness.source.open(2);
      harness.source.emit(snapshot);
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown", "a reconnected pane is not held working");
      harness.consumer.deliveryStarted("machine-a", PANE_ID, "after-loss");
      harness.consumer.deliverySettled("machine-a", PANE_ID, "before-loss");
      harness.source.emit(snapshot);
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running", "the pre-loss settle must not end the new delivery");
      harness.consumer.deliverySettled("machine-a", PANE_ID, "after-loss");
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown");
      harness.source.emit(snapshot);
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown", "a settled pane does not stay wedged working");
    } finally { browser.stop(); harness.close(); }
  });
});

void test("an in-flight delivery does not suppress a proven question", async () => {
  await withFakeClock(async (clock) => {
    const harness = createQuestionHarness();
    const browser = browserFeed(harness);
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, CLAUDE_APPROVAL_SCREEN);
      harness.source.emit(agentList([waitingAgent("blocked")]));
      await clock.flush();
      const questionId = lastAgentState(browser.messages, AGENT_ID)?.questionId;
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "question");
      harness.consumer.deliveryStarted("machine-a", PANE_ID, "question-start");
      harness.source.emit(agentList([waitingAgent("blocked")]));
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "question");
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.questionId, questionId);
      assert.equal(lastAgentState(harness.messages, AGENT_ID)?.questionId, questionId);
      harness.consumer.deliverySettled("machine-a", PANE_ID, "question-start");
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "question");
    } finally { browser.stop(); harness.close(); }
  });
});

void test("authority delivery events drive the feed for a prompt on host and remote machines, a pre-send refusal fires none, and a throwing sent hook leaks no delivery", async () => {
  await withFakeClock(async (clock) => {
    const remoteSource = new ScriptedFeedSource("machine-b");
    const harness = createQuestionHarness({ extraSources: [remoteSource] });
    const browser = browserFeed(harness);
    const settlements: Array<(settlement: DispatchedSettlement<"agent.prompt">) => void> = [];
    let requestNumber = 0;
    const dispatcher = {
      dispatch: (_nodeId: string, _action: string, _payload: unknown, options: { onSent?: (requestId: string) => void }) => {
        requestNumber += 1;
        const promise = new Promise<DispatchedSettlement<"agent.prompt">>((resolve) => { settlements.push(resolve); });
        options.onSent?.(`request-${requestNumber}`);
        return promise;
      },
      resolveMutations: () => undefined,
      unresolvedMutations: () => [],
    } as unknown as AuthorityDispatcherPort;
    const authority = new MachineAuthorityRegistry({ dispatcher, sendOnControlLeg: () => true });
    const events: string[] = [];
    wireDeliveryFeed(authority, harness.consumer);
    authority.onDelivery((event) => { events.push(`${event.kind} ${event.nodeId} ${event.paneId} ${event.requestId}`); });
    let leaseListener: ((event: LeaseTransition) => void) | undefined;
    authority.observeLeases({ onLeaseEvent: (listener) => { leaseListener = listener; return () => undefined; } });
    const admit = (nodeId: string, sessionId: string): void => {
      const leg = {};
      const fence = authority.controlAdmitted(nodeId, leg);
      authority.fenceAcknowledged(nodeId, leg, { type: "connector.fence.ack", fence, legId: `leg-${nodeId}`, daemonGeneration: 1 });
      leaseListener?.({ key: { nodeId, sessionId }, kind: "granted", ownerId: "owner", epoch: 1 });
    };
    const prompt = (nodeId: string, sessionId: string, paneId: string, onSent?: (requestId: string) => void) => authority.dispatch(
      nodeId,
      { sessionKey: { nodeId, sessionId }, ownerId: "owner", epoch: 1 },
      "agent.prompt",
      { paneId, text: "hello" },
      { deadline: Deadline.after(60_000, monotonicNowMs), mutation: true, ...(onSent === undefined ? {} : { onSent }) },
    );
    try {
      harness.source.open(1);
      remoteSource.open(1);
      harness.reader.screens.set(PANE_ID, PLAIN_SHELL_SCREEN);
      harness.reader.screens.set("pane-b", PLAIN_SHELL_SCREEN);
      harness.source.emit(agentList([waitingAgent("idle")]));
      remoteSource.emit(agentList([rawAgent("b", { agent_status: "idle" })]));
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown");
      assert.equal(lastAgentState(browser.messages, "terminal-b")?.state, "unknown");
      assert.equal(prompt("machine-c", "session-c", PANE_ID).kind, "refused");
      assert.deepEqual(events, [], "a refusal before anything was sent fires no delivery event");
      admit("machine-a", "session-a");
      admit("machine-b", "session-b");
      const hostPrompt = prompt("machine-a", "session-a", PANE_ID);
      if (hostPrompt.kind !== "dispatched") throw new Error("host prompt was not dispatched");
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running", "host delivery shows working while typing");
      settlements[0]?.({ requestId: "request-1", action: "agent.prompt", outcome: "ok", cause: "reply", result: { accepted: true } });
      await hostPrompt.settled;
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown", "the fresh read decides after the host delivery settles");
      const remotePrompt = prompt("machine-b", "session-b", "pane-b");
      if (remotePrompt.kind !== "dispatched") throw new Error("remote prompt was not dispatched");
      assert.equal(lastAgentState(browser.messages, "terminal-b")?.state, "running", "remote delivery shows working while typing");
      settlements[1]?.({ requestId: "request-2", action: "agent.prompt", outcome: "refused", cause: "reply", reason: { code: "refused" } });
      await remotePrompt.settled;
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, "terminal-b")?.state, "unknown", "a refused remote delivery settles clean");
      assert.throws(
        () => prompt("machine-a", "session-a", PANE_ID, () => { throw new Error("sent hook failed"); }),
        /sent hook failed/,
      );
      settlements[2]?.({ requestId: "request-3", action: "agent.prompt", outcome: "ok", cause: "reply", result: { accepted: true } });
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown", "a delivery whose sent hook threw never wedges the pane");
      assert.deepEqual(events, [
        "started machine-a pane-a request-1",
        "settled machine-a pane-a request-1",
        "started machine-b pane-b request-2",
        "settled machine-b pane-b request-2",
      ]);
    } finally { browser.stop(); harness.close(); }
  });
});

void test("a settled delivery unmasks at once: no working flash on a failed read, no delay from a discovery tick, and an away pane unmasks on settle", async () => {
  await withFakeClock(async (clock) => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const harness = createQuestionHarness({ reader });
    const browser = browserFeed(harness);
    try {
      harness.source.open(1);
      harness.reader.screens.set(PANE_ID, PLAIN_SHELL_SCREEN);
      harness.source.emit(agentList([waitingAgent("idle")]));
      await clock.flush();
      reader.settleOldest();
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown");
      harness.consumer.deliveryStarted("machine-a", PANE_ID, "fail-start");
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running");
      harness.consumer.deliverySettled("machine-a", PANE_ID, "fail-start");
      const framesAtSettle = browser.messages.length;
      reader.failOldest();
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown");
      assert.equal(browser.messages.slice(framesAtSettle).some((frame) => frame.message.type === "agent.state" && frame.message.state === "running"), false, "no spurious working frame after the settle");
      harness.consumer.deliveryStarted("machine-a", PANE_ID, "tick-start");
      await clock.advance(QUESTION_TRACKING_INTERVAL_MS);
      assert.equal(reader.pendingCount, 0, "a discovery tick during delivery issues no read");
      harness.consumer.deliverySettled("machine-a", PANE_ID, "tick-start");
      assert.equal(reader.pendingCount, 1, "the settle issues the deciding read");
      reader.settleOldest();
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown", "the first post-settle read unmasks");
      harness.consumer.deliveryStarted("machine-a", PANE_ID, "away-start");
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running");
      harness.source.emit({ event: "agent.list", agents: [], open_switches: [{ id: "switch", state: "waiting", permissionMode: "bypass", pane_id: PANE_ID, terminal_id: AGENT_ID, session_id: "session-a" }] });
      harness.consumer.deliverySettled("machine-a", PANE_ID, "away-start");
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown", "an away pane unmasks when its delivery settles");
      assert.equal(lastAgentState(harness.messages, AGENT_ID)?.state, "unknown");
    } finally { browser.stop(); harness.close(); }
  });
});

void test("a post-settle read that first recognizes a startup screen unmasks the browser at once", async () => {
  await withFakeClock(async (clock) => {
    const reader = new ScriptedPaneReader(); reader.manual = true;
    const harness = createQuestionHarness({ reader, isKnownStartupScreen: (text) => text.includes("startup-marker") });
    const browser = browserFeed(harness);
    try {
      harness.source.open(1);
      harness.source.emit(agentList([waitingAgent("idle", { cairn_agent_id: "0d64dda8-17ab-4b62-85d7-726fb7ad7261", cairn_agent_id_status: "bound" })]));
      await clock.flush();
      reader.settleOldest(PLAIN_SHELL_SCREEN);
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown");
      harness.consumer.deliveryStarted("machine-a", PANE_ID, "startup-start");
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "running");
      harness.consumer.deliverySettled("machine-a", PANE_ID, "startup-start");
      reader.settleOldest("startup-marker screen");
      await clock.flush();
      assert.equal(lastAgentState(browser.messages, AGENT_ID)?.state, "unknown");
    } finally { browser.stop(); harness.close(); }
  });
});
