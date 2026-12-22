import assert from "node:assert/strict";
import test from "node:test";


import { PROTOCOL_VERSION_MIN, type AgentStateMessage } from "@cairn/contract";

import { needsYouItems } from "../src/shared/fleet/derive.ts";
import { statusWord } from "../src/shared/fleet/statusWord.ts";
import {
  addInputUnknownDismissal,
  applyInputUnknownDismissals,
  createInputUnknownDismissalStore,
  INPUT_UNKNOWN_DISMISSALS_STORAGE_KEY,
  pruneInputUnknownDismissals,
  type InputUnknownDismissal,
  type InputUnknownDismissalStorage,
} from "../src/shared/fleet/inputUnknownDismissals.ts";
import { mapAgentStateMessage } from "../src/shared/fleet/liveMapper.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import type { AgentRow, FeedState, FleetSnapshot } from "../src/shared/fleet/model.ts";

const receivedAtMs = 1_700_000_000_000;

function row(
  name: string,
  state: AgentStateMessage["state"],
  unknownReason?: NonNullable<AgentStateMessage["unknownReason"]>,
  feed: FeedState = "live",
  frameOverrides: Partial<Pick<AgentStateMessage, "sessionId" | "changedAt">> = {},
): AgentRow {
  return { ...mapAgentStateMessage(stateFrame(name, state, unknownReason, frameOverrides), "live", receivedAtMs), feed };
}

function stateFrame(
  name: string,
  state: AgentStateMessage["state"],
  unknownReason?: NonNullable<AgentStateMessage["unknownReason"]>,
  frameOverrides: Partial<Pick<AgentStateMessage, "sessionId" | "changedAt">> = {},
): AgentStateMessage {
  return {
    type: "agent.state",
    occurrenceId: `occurrence-${name}`,
    nodeId: "orbit",
    agentId: `agent-${name}`,
    name,
    sessionId: `session-${name}`,
    paneId: `pane-${name}`,
    parentAgentId: null,
    questionId: state === "question" ? "question-1" : null,
    changedAt: "2026-10-12T06:00:00.000Z",
    sidecarNow: "2026-10-12T06:01:00.000Z",
    state,
    ...(unknownReason === undefined ? {} : { unknownReason }),
    ...frameOverrides,
  };
}

function snapshotOf(agents: readonly AgentRow[]): FleetSnapshot {
  return {
    agents: [...agents],
    feeds: [{ machine: "orbit", feed: "live", since: null }],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
}

function dismissalFor(agent: AgentRow): readonly InputUnknownDismissal[] {
  return addInputUnknownDismissal([], agent);
}

function memoryStorage(): InputUnknownDismissalStorage & { readonly values: Map<string, string> } {
  const values = new Map<string, string>();
  return {
    values,
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => {
      values.set(key, value);
    },
  };
}

void test("a saved dismissal quiets only its input-unknown rail status", () => {
  const unknownAgent = row("idle-codex", "unknown", "prompt-unrecognized");
  const otherUnknown = row("other-codex", "unknown", "prompt-unrecognized");
  const snapshot = snapshotOf([unknownAgent, otherUnknown]);

  const applied = applyInputUnknownDismissals(snapshot, dismissalFor(unknownAgent));
  assert.equal(statusWord(applied.agents[1]!).tone, "needs-human");
  const dismissedRow = applied.agents.find((agent) => agent.name === "idle-codex");
  assert.ok(dismissedRow !== undefined);
  assert.equal(dismissedRow.assignment, "unknown", "the reading itself is not rewritten");
  assert.equal(statusWord(dismissedRow).tone, "ink-3", "the rail mark goes quiet");
  assert.equal(statusWord(dismissedRow).word, "input unknown");
});

void test("a stored dismissal never hides a question or a blocked state for that agent", () => {
  const unknownAgent = row("lane", "unknown", "prompt-unrecognized");
  const dismissals = dismissalFor(unknownAgent);
  const loudTone = new Map([["question", "caution"], ["blocked", "needs-human"]] as const);
  for (const state of ["question", "blocked"] as const) {
    const applied = applyInputUnknownDismissals(snapshotOf([row("lane", state)]), dismissals);
    assert.deepEqual(needsYouItems(applied).map((item) => item.kind), [state]);
    assert.equal(applied.agents[0]?.inputUnknownDismissed, undefined, `a ${state} row is never marked dismissed`);
    assert.equal(statusWord(applied.agents[0]!).tone, loudTone.get(state), `the rail mark for ${state} stays loud`);
  }
});

void test("after the reading changes, the same unknown can come back", () => {
  const unknownAgent = row("lane", "unknown", "prompt-unrecognized");
  let dismissals = dismissalFor(unknownAgent);

  dismissals = pruneInputUnknownDismissals(dismissals, snapshotOf([unknownAgent]));
  assert.equal(dismissals.length, 1, "the same reading keeps the dismissal");

  dismissals = pruneInputUnknownDismissals(dismissals, snapshotOf([row("lane", "waiting")]));
  assert.equal(dismissals.length, 0, "a new reading ends it");

  const again = applyInputUnknownDismissals(snapshotOf([unknownAgent]), dismissals);
  assert.equal(statusWord(again.agents[0]!).tone, "needs-human");
});

void test("a missing row or a stale feed is no evidence that the reading changed", () => {
  const unknownAgent = row("lane", "unknown", "prompt-unrecognized");
  const dismissals = dismissalFor(unknownAgent);

  assert.equal(pruneInputUnknownDismissals(dismissals, snapshotOf([])), dismissals);
  assert.equal(
    pruneInputUnknownDismissals(dismissals, snapshotOf([row("lane", "waiting", undefined, "dropped")])),
    dismissals,
  );
});

void test("dismissals are kept per browser and survive a reload", () => {
  const storage = memoryStorage();
  const unknownAgent = row("lane", "unknown", "prompt-unrecognized");

  createInputUnknownDismissalStore(() => storage).dismiss(unknownAgent);
  assert.ok(storage.values.has(INPUT_UNKNOWN_DISMISSALS_STORAGE_KEY));

  const reloaded = createInputUnknownDismissalStore(() => storage);
  const applied = applyInputUnknownDismissals(snapshotOf([unknownAgent]), reloaded.read());
  assert.equal(statusWord(applied.agents[0]!).tone, "ink-3");
});

void test("a dropped socket keeps every dismissal: the page's inference-unavailable downgrade is not a new reading", () => {
  const source = new LiveFleetSource({ requireInputInference: true, now: () => "2026-10-12T06:01:00.000Z" });
  source.setNegotiatedVersion(PROTOCOL_VERSION_MIN);
  source.receive({ type: "agent.feed.status", nodeId: "orbit", status: "feed-available" });
  source.receive(stateFrame("idle-codex", "unknown", "prompt-unrecognized"));
  const store = createInputUnknownDismissalStore(() => memoryStorage());
  const dismissedRow = source.snapshot().agents.find((agent) => agent.name === "idle-codex");
  assert.ok(dismissedRow !== undefined);
  store.dismiss(dismissedRow);

  source.setNegotiatedVersion(undefined);
  source.markTransportUnavailable();
  store.prune(source.snapshot());
  assert.equal(store.read().length, 1, "the reconnect downgrade left the dismissal in place");

  source.setNegotiatedVersion(PROTOCOL_VERSION_MIN);
  const applied = applyInputUnknownDismissals(source.snapshot(), store.read());
  assert.equal(applied.agents[0]?.inputUnknownDismissed, true);
});

void test("dismissing one of two panes on one session leaves the other, and the sibling's state never clears it", () => {
  const sharedSession = { sessionId: "session-shared" };
  const first = row("first-pane", "unknown", "prompt-unrecognized", "live", sharedSession);
  const second = row("second-pane", "unknown", "prompt-unrecognized", "live", sharedSession);
  let dismissals = dismissalFor(first);

  const both = snapshotOf([first, second]);
  assert.deepEqual(applyInputUnknownDismissals(both, dismissals).agents.map((agent) => agent.inputUnknownDismissed), [true, undefined]);

  const siblingWorking = snapshotOf([first, row("second-pane", "running", undefined, "live", sharedSession)]);
  dismissals = pruneInputUnknownDismissals(dismissals, siblingWorking);
  assert.equal(dismissals.length, 1);
  assert.equal(applyInputUnknownDismissals(siblingWorking, dismissals).agents[0]?.inputUnknownDismissed, true);
});
