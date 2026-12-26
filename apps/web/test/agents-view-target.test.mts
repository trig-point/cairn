import assert from "node:assert/strict";
import test from "node:test";

import {
  agentsViewHref,
  forgetRememberedAgent,
  readRememberedAgent,
  rememberAgent,
  resolveAgentsViewTarget,
  sessionAgentsViewTarget,
  settleRememberedAgent,
  startingAgentsViewTarget,
  subscribeRememberedAgent,
  type AgentsViewStorage,
  type AgentsViewTarget,
} from "../src/app/layout/agentsViewTarget.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import { signOut } from "../src/app/signOut.ts";
import type { AgentRow, DepartedAgent, FeedState, FleetSnapshot, SessionAgentRow } from "../src/shared/fleet/model.ts";

function memoryStorage(): AgentsViewStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => void values.set(key, value),
    removeItem: (key) => void values.delete(key),
  };
}

const sessionTarget: AgentsViewTarget = {
  kind: "session",
  selection: { sessionId: "session-a", machine: "mac", occurrenceId: "occurrence-a" },
};

const agent: SessionAgentRow = {
  id: "term-a", name: "lane a", machine: "mac", parentId: null, sessionId: "session-a", occurrenceId: "occurrence-a",
  paneId: "w1:p1", agentKind: "claude", questionId: null, liveness: "idle", assignment: "waiting", quietSeconds: 1,
  asOf: null, feed: "live",
};

const startingAgent: AgentRow = {
  ...agent, id: "term-s", sessionId: null, occurrenceId: "occurrence-s", liveness: "starting",
};

const startingTarget: AgentsViewTarget = {
  kind: "starting", machine: "mac", agentId: "term-s", occurrenceId: "occurrence-s",
};

const departure: DepartedAgent = {
  machine: "mac", sessionId: "session-a", agentId: "term-a", occurrenceId: "occurrence-a", name: "lane a",
  reason: "snapshot-absent", paneId: "w1:p1", agentKind: "claude", boardIndex: 0,
};

interface SnapshotShape {
  readonly agents?: AgentRow[];
  readonly feed?: FeedState | "none";
  readonly departures?: DepartedAgent[];
  readonly transport?: FleetSnapshot["transport"]["state"];
}

function snapshotOf({ agents = [], feed = "live", departures = [], transport = "live" }: SnapshotShape): FleetSnapshot {
  return {
    agents,
    feeds: feed === "none" ? [] : [{ machine: "mac", feed, since: null, rosterComplete: true }],
    departures,
    transport: { state: transport, since: null, reason: null },
  };
}

function resolvedTarget(target: AgentsViewTarget, snapshot: FleetSnapshot | undefined): AgentsViewTarget | null {
  const resolution = resolveAgentsViewTarget(target, snapshot);
  return resolution.kind === "end" ? null : resolution.target;
}

void test("the remembered agent survives a reload of the tab, and a sign-out or unreadable storage leaves none", () => {
  const storage = memoryStorage();
  rememberAgent(sessionTarget, storage);
  assert.deepEqual(readRememberedAgent(storage), sessionTarget);
  rememberAgent(startingTarget, storage);
  assert.deepEqual(readRememberedAgent(storage), startingTarget);
  forgetRememberedAgent(storage);
  assert.equal(readRememberedAgent(storage), null);
  storage.setItem("cairn.agentsView", "{\"kind\":\"session\",\"selection\":{\"machine\":\"mac\"}}");
  assert.equal(readRememberedAgent(storage), null);
  const throwing: AgentsViewStorage = { getItem: () => { throw new Error("denied"); }, setItem: () => undefined, removeItem: () => undefined };
  assert.equal(readRememberedAgent(throwing), null);
});

void test("Back keeps the remembered agent until the agent route resolver gives an explicit end", () => {
  const cases: [string, FleetSnapshot | undefined, AgentsViewTarget | null][] = [
    ["fleet not read yet", undefined, sessionTarget],
    ["socket down", snapshotOf({ transport: "connecting" }), sessionTarget],
    ["socket live, the machine's feed not arrived", snapshotOf({ feed: "none" }), sessionTarget],
    ["the machine unreachable", snapshotOf({ feed: "unreachable" }), sessionTarget],
    ["agent live", snapshotOf({ agents: [agent] }), sessionTarget],
    ["agent departed, socket down", snapshotOf({ departures: [departure], transport: "connecting" }), null],
    ["not found once the machine's feed is live", snapshotOf({}), null],
  ];
  for (const [name, snapshot, expected] of cases) {
    assert.deepEqual(resolvedTarget(sessionTarget, snapshot), expected, name);
  }
});

void test("Back follows a session replaced in the same pane to its new session", () => {
  const successor: SessionAgentRow = {
    ...agent, sessionId: "session-b", occurrenceId: "occurrence-b",
    replaces: { occurrenceId: "occurrence-a", sessionId: "session-a" },
  };
  const replaced = snapshotOf({
    agents: [successor],
    departures: [{ ...departure, replacedBy: { occurrenceId: "occurrence-b", sessionId: "session-b" } }],
  });
  assert.deepEqual(resolveAgentsViewTarget(sessionTarget, replaced), {
    kind: "follow",
    target: { kind: "session", selection: { sessionId: "session-b", machine: "mac", occurrenceId: "occurrence-b" } },
  });
});

void test("Back keeps the remembered launch through an incomplete roster and follows its return", () => {
  const storage = memoryStorage();
  rememberAgent(sessionTarget, storage);
  assert.deepEqual(settleRememberedAgent({
    ...snapshotOf({}),
    feeds: [{ machine: "mac", feed: "live", since: null, rosterComplete: false }],
  }, storage), sessionTarget);
  assert.deepEqual(settleRememberedAgent(snapshotOf({
    agents: [{ ...agent, occurrenceId: "occurrence-b" }],
  }), storage), {
    kind: "session", selection: { sessionId: "session-a", machine: "mac", occurrenceId: "occurrence-b" },
  });
});

void test("Back keeps the original launch while other rows replay before status", () => {
  const source = new LiveFleetSource({ onProtocolError: (error) => assert.fail(error) });
  const storage = memoryStorage();
  rememberAgent(sessionTarget, storage);
  source.setTransportState("live");
  const frame = {
    type: "agent.state", nodeId: agent.machine, paneId: "w1:p1", name: "lane",
    state: "waiting", questionId: null, parentAgentId: null,
  } as const;
  source.receive({ ...frame, agentId: "term-other", sessionId: "session-other", occurrenceId: "occurrence-other" });
  assert.deepEqual(settleRememberedAgent(source.snapshot(), storage), sessionTarget);
  source.receive({ ...frame, agentId: "term-b", sessionId: agent.sessionId, occurrenceId: "occurrence-b" });
  assert.deepEqual(settleRememberedAgent(source.snapshot(), storage), sessionTarget);
  source.receive({ ...frame, agentId: agent.id, sessionId: agent.sessionId, occurrenceId: "occurrence-a" });
  source.receive({ type: "agent.feed.status", nodeId: agent.machine, status: "feed-available", rosterComplete: true });
  assert.deepEqual(settleRememberedAgent(source.snapshot(), storage), sessionTarget);
});

void test("a departure clears the stored agent, so a later socket drop cannot bring it back", () => {
  const storage = memoryStorage();
  rememberAgent(sessionTarget, storage);
  assert.equal(settleRememberedAgent(snapshotOf({ departures: [departure] }), storage), null);
  assert.equal(settleRememberedAgent(snapshotOf({ transport: "connecting" }), storage), null);
  assert.equal(readRememberedAgent(storage), null);
});

void test("a sessionless agent that gains a session is stored as that session", () => {
  const storage = memoryStorage();
  rememberAgent(startingTarget, storage);
  const bound = snapshotOf({ agents: [{ ...startingAgent, sessionId: "session-s" }] });
  const followed: AgentsViewTarget = {
    kind: "session", selection: { sessionId: "session-s", machine: "mac", occurrenceId: "occurrence-s" },
  };
  assert.deepEqual(settleRememberedAgent(bound, storage), followed);
  assert.deepEqual(readRememberedAgent(storage), followed);
});

void test("a sessionless agent is a Back target and ends the same way", () => {
  const cases: [string, FleetSnapshot, AgentsViewTarget | null][] = [
    ["starting", snapshotOf({ agents: [startingAgent] }), startingTarget],
    ["the machine's feed not arrived", snapshotOf({ feed: "none" }), startingTarget],
    ["the machine unreachable", snapshotOf({ feed: "unreachable" }), startingTarget],
    ["not found once the machine's feed is live", snapshotOf({}), null],
    ["departed", snapshotOf({
      departures: [{ ...departure, sessionId: null, agentId: "term-s", occurrenceId: "occurrence-s" }],
      transport: "connecting",
    }), null],
  ];
  for (const [name, snapshot, expected] of cases) {
    assert.deepEqual(resolvedTarget(startingTarget, snapshot), expected, name);
  }
});

void test("the agent pages record only an agent they resolved, and not while redirecting", () => {
  assert.deepEqual(sessionAgentsViewTarget(agent, false), sessionTarget);
  assert.equal(sessionAgentsViewTarget(agent, true), null);
  assert.equal(sessionAgentsViewTarget(null, false), null);
  assert.deepEqual(startingAgentsViewTarget({ kind: "starting", agent: startingAgent }), startingTarget);
  assert.equal(startingAgentsViewTarget({ kind: "waiting" }), null);
  assert.equal(startingAgentsViewTarget({ kind: "session", sessionId: "session-s" }), null);
});

void test("a remembered or forgotten agent reaches a mounted link without a fleet event", () => {
  const storage = memoryStorage();
  let notified = 0;
  const unsubscribe = subscribeRememberedAgent(() => {
    notified += 1;
  });
  rememberAgent(sessionTarget, storage);
  forgetRememberedAgent(storage);
  unsubscribe();
  rememberAgent(sessionTarget, storage);
  assert.equal(notified, 2);
});

void test("a link without a router keeps the agent's machine and launch", () => {
  assert.equal(agentsViewHref(null), "/");
  assert.equal(agentsViewHref(sessionTarget), "/agents/session-a?node=mac&occurrence=occurrence-a");
  assert.equal(
    agentsViewHref({ ...startingTarget, cairnAgentId: "cairn-s" }),
    "/agents/on/mac/term-s?occurrence=occurrence-s&cairnAgent=cairn-s",
  );
});

void test("signing out forgets the remembered agent", () => {
  const storage = memoryStorage();
  rememberAgent(sessionTarget, storage);
  signOut({ accessSession: true }, undefined, () => undefined, storage);
  assert.equal(readRememberedAgent(storage), null);
});
