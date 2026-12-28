import assert from "node:assert/strict";
import test from "node:test";

import type { AgentGoneMessage, AgentStateMessage } from "@cairn/contract";

import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import type { AgentRow, DepartedAgent, FleetSnapshot } from "../src/shared/fleet/model.ts";
import { resolveAgentRoute } from "../src/shared/fleet/replacement.ts";
import type { AgentSelection } from "../src/shared/fleet/selection.ts";

const NODE = "mac";
const TERMINAL = "term-clear";
const PANE = "w2BR:p1";

function row(sessionId: string | null, occurrenceId: string, extra: Partial<AgentRow> = {}): AgentRow {
  return {
    id: TERMINAL,
    name: "acc-claude-mac",
    machine: NODE,
    parentId: null,
    sessionId,
    paneId: PANE,
    questionId: null,
    liveness: sessionId === null ? "starting" : "idle",
    assignment: "waiting",
    quietSeconds: null,
    asOf: null,
    feed: "live",
    occurrenceId,
    agentKind: "claude",
    ...extra,
  };
}

function departure(sessionId: string | null, occurrenceId: string, extra: Partial<DepartedAgent> = {}): DepartedAgent {
  return {
    machine: NODE,
    sessionId,
    agentId: TERMINAL,
    occurrenceId,
    name: "acc-claude-mac",
    reason: "snapshot-absent",
    paneId: PANE,
    agentKind: "claude",
    // A departure whose row the board held, the only kind that knows the published name.
    boardIndex: 0,
    ...extra,
  };
}


function fleet(agents: readonly AgentRow[], departures: readonly DepartedAgent[]): FleetSnapshot {
  return {
    agents: [...agents],
    feeds: [{ machine: NODE, feed: "live", since: null, rosterComplete: true }],
    departures: [...departures],
    transport: { state: "live", since: null, reason: null },
  };
}


const OLD_ROUTE: AgentSelection = { sessionId: "s-old", machine: NODE, occurrenceId: "o-old" };
const LINKED = departure("s-old", "o-old", { replacedBy: { occurrenceId: "o-new", sessionId: "s-new" } });
const SUCCESSOR = row("s-new", "o-new", { replaces: { occurrenceId: "o-old", sessionId: "s-old" } });

function targetSummary(snapshot: FleetSnapshot, selection: AgentSelection = OLD_ROUTE): string {
  const target = resolveAgentRoute(snapshot, selection);
  switch (target.kind) {
    case "agent":
      return `${target.followed ? "followed" : "exact"} ${target.agent.occurrenceId ?? ""}`;
    case "changing":
      return `changing ${target.departure?.occurrenceId ?? "unseen"}`;
    case "departed":
      return `departed ${target.departure.occurrenceId}`;
    case "not-found":
      return "not-found";
  }
}

void test("the route's own listed row is shown as is", () => {
  assert.equal(targetSummary(fleet([row("s-old", "o-old")], [])), "exact o-old");
});

void test("a linked departure follows its listed successor in the same pane", () => {
  assert.equal(targetSummary(fleet([SUCCESSOR], [LINKED])), "followed o-new");
});

void test("a linked departure waits as changing until its successor is listed, then departs once the roster completes without it", () => {
  assert.equal(targetSummary(fleet([], [LINKED])), "changing o-old");
  assert.equal(targetSummary(fleet([], [{ ...LINKED, successorMissing: true }])), "departed o-old");
});

void test("repeated replacements are followed along the chain to its live end", () => {
  const middle = departure("s-new", "o-new", { replacedBy: { occurrenceId: "o-third", sessionId: "s-third" } });
  assert.equal(targetSummary(fleet([row("s-third", "o-third")], [LINKED, middle])), "followed o-third");
  const endedMiddle = departure("s-new", "o-new");
  assert.equal(targetSummary(fleet([], [LINKED, endedMiddle])), "departed o-new");
});

void test("a switched departure is followed to its successor under the same session", () => {
  const switched = departure("s-old", "o-old", { switched: true, replacedBy: { occurrenceId: "o-new", sessionId: "s-old" } });
  const back = row("s-old", "o-new", { replaces: { occurrenceId: "o-old", sessionId: "s-old" } });
  assert.equal(targetSummary(fleet([back], [switched])), "followed o-new");
});

void test("a switched departure with no link and its conversation listed again", () => {
  const switched = departure("s-old", "o-old", { switched: true });
  assert.equal(targetSummary(fleet([row("s-old", "o-new")], [switched])), "followed o-new");
});

void test("a departure with no link is departed", () => {
  assert.equal(targetSummary(fleet([row("s-new", "o-new")], [departure("s-old", "o-old")])), "departed o-old");
});


void test("a successor on another terminal or machine is not followed", () => {
  for (const moved of [{ id: "term-other" }, { machine: "jetliner" }] as const) {
    const snapshot = fleet([row("s-new", "o-new", moved)], [LINKED]);
    assert.equal(targetSummary(snapshot), "changing o-old", JSON.stringify(moved));
    assert.equal(targetSummary(fleet(snapshot.agents, [{ ...LINKED, successorMissing: true }])), "departed o-old");
  }
});

void test("a successor under another name or agent kind than the launch it replaced is not followed", () => {
  const renamed = { ...SUCCESSOR, name: "acc-other" };
  const codex = { ...SUCCESSOR, agentKind: "codex" } as const;
  assert.equal(targetSummary(fleet([renamed], [LINKED])), "departed o-old");
  assert.equal(targetSummary(fleet([codex], [LINKED])), "departed o-old");
  assert.equal(targetSummary(fleet([SUCCESSOR], [LINKED])), "followed o-new");
});


void test("a page that never saw the departure follows the one successor naming the route", () => {
  assert.equal(targetSummary(fleet([SUCCESSOR], [])), "followed o-new");
  assert.equal(targetSummary(fleet([row(null, "o-new", { replaces: { occurrenceId: "o-old", sessionId: "s-old" } })], [])), "changing unseen");
  const twin = row("s-twin", "o-twin", { id: "term-twin", paneId: "w3:p1", replaces: { occurrenceId: "o-old", sessionId: "s-old" } });
  assert.equal(targetSummary(fleet([SUCCESSOR, twin], []), { sessionId: "s-old" }), "not-found");
  assert.equal(targetSummary(fleet([SUCCESSOR], []), { sessionId: "s-old", unreadable: true }), "not-found");
});

const RETURNED = row("s-old", "o-returned");

void test("a missing launch follows its returning session on the same machine", () => {
  assert.equal(targetSummary(fleet([
    RETURNED, row("s-old", "o-remote", { machine: "remote" }),
  ], [])), "followed o-returned");
  assert.equal(targetSummary(fleet([row("s-old", "o-remote", { machine: "remote" })], [])), "not-found");
});

void test("a missing launch does not choose between two returning rows on the same machine", () => {
  assert.equal(targetSummary(fleet([
    RETURNED, row("s-old", "o-twin", { id: "term-twin" }),
  ], [])), "not-found");
});

void test("a missing launch waits for the machine to finish listing returning rows", () => {
  assert.equal(targetSummary({
    ...fleet([RETURNED], []),
    feeds: [{ machine: NODE, feed: "live", since: null, rosterComplete: false }],
  }), "not-found");
});

void test("a different launch replayed first cannot take the original launch's address", () => {
  const source = new LiveFleetSource({ onProtocolError: (error) => assert.fail(error) });
  source.setTransportState("live");
  source.receive({ ...stateFrame("s-old", "o-twin"), agentId: "term-twin" });
  assert.equal(targetSummary(source.snapshot()), "not-found");
  source.receive(stateFrame("s-old", "o-old"));
  source.receive({ ...FEED_AVAILABLE, rosterComplete: true });
  assert.equal(targetSummary(source.snapshot()), "exact o-old");
});

void test("a listed launch with a different session blocks reconnect fallback", () => {
  assert.equal(targetSummary(fleet([row("s-other", "o-old"), RETURNED], [])), "not-found");
});

void test("a known departure takes precedence over a returning session", () => {
  assert.equal(targetSummary(fleet([RETURNED], [departure("s-old", "o-old")])), "departed o-old");
});

void test("an unreadable route does not follow a returning session", () => {
  assert.equal(targetSummary(fleet([RETURNED], []), { ...OLD_ROUTE, unreadable: true }), "not-found");
});

function stateFrame(sessionId: string, occurrenceId: string, replaces?: AgentStateMessage["replaces"]): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId: NODE,
    agentId: TERMINAL,
    name: `unnamed agent (${PANE})`,
    sessionId,
    paneId: PANE,
    parentAgentId: null,
    questionId: null,
    occurrenceId,
    agentKind: "claude",
    state: "waiting",
    ...(replaces === undefined ? {} : { replaces }),
  };
}

const LINKED_GONE: AgentGoneMessage = {
  type: "agent.gone",
  nodeId: NODE,
  agentId: TERMINAL,
  sessionId: "s-old",
  paneId: PANE,
  occurrenceId: "o-old",
  reason: "snapshot-absent",
  replacedBy: { occurrenceId: "o-new", sessionId: "s-new" },
};

const FEED_AVAILABLE = { type: "agent.feed.status", nodeId: NODE, status: "feed-available" } as const;

void test("a reconnect's replayed successor is applied before the roster settles the link, and a missing one ends it", () => {
  for (const restoredOn of ["predecessor", "successor", "neither", "missing"] as const) {
    const source = new LiveFleetSource({ onProtocolError: (error) => assert.fail(error) });
    source.receive({ ...stateFrame("s-old", "o-old"), ...(restoredOn === "predecessor" ? { restoredName: "saved-lane" } : {}) });
    source.receive(FEED_AVAILABLE);
    source.receive(LINKED_GONE);
    source.receive({ type: "agent.feed.status", nodeId: NODE, status: "feed-unavailable", reason: "socket closed", unavailable: "offline" });
    assert.equal(targetSummary(source.snapshot()), "changing o-old", "feed loss alone settles nothing");

    if (restoredOn !== "missing") {
      const successor = stateFrame("s-new", "o-new", SUCCESSOR.replaces);
      source.receive({ ...successor, ...(restoredOn === "successor" ? { restoredName: "saved-lane" } : {}) });
    }
    source.receive(FEED_AVAILABLE);
    assert.equal(targetSummary(source.snapshot()), restoredOn === "missing" ? "departed o-old" : "followed o-new", restoredOn);
  }
});
