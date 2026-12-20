import assert from "node:assert/strict";
import test from "node:test";


import {
  applyFeeds,
  dropUnreachable,
  needsYouItems,
} from "../src/shared/fleet/derive.ts";
import * as spawnState from "../src/features/spawn/state.ts";
import type { FleetSnapshot } from "../src/shared/fleet/model.ts";

const droppedSince = "2026-09-03T20:41:00.000Z";

function createSnapshot(overrides: Partial<FleetSnapshot> = {}): FleetSnapshot {
  return {
    agents: [
      {
        id: "live-agent",
        name: "live-agent",
        machine: "orbit",
        parentId: null,
        sessionId: "session-live-agent",
        paneId: "pane-live-agent",
        questionId: null,
      liveness: "live",
      assignment: "waiting",
        quietSeconds: 41,
        asOf: null,
        feed: "live",
      },
    ],
    feeds: [{ machine: "orbit", feed: "live", since: null }],
    departures: [],
    transport: { state: "connecting", since: null, reason: null },
    ...overrides,
  };
}

void test("spawn machine options keep an explicit dropped feed disabled over agent state", () => {
  const snapshot = createSnapshot({
    feeds: [{ machine: "orbit", feed: "dropped", since: droppedSince }],
  });
  const machineOptions = typeof spawnState.listSpawnMachineOptions === "function"
    ? spawnState.listSpawnMachineOptions(applyFeeds(snapshot))
    : [];

  assert.deepEqual(machineOptions, [
    {
      machine: "orbit",
      feed: { machine: "orbit", feed: "dropped", since: droppedSince },
      disabled: true,
      statusText: `dropped since ${droppedSince}`,
    },
  ]);
});

void test("applyFeeds uses feed time and clears quiet age for a dropped feed", () => {
  const snapshot = createSnapshot({
    agents: [
      {
        id: "stale-agent",
        name: "stale-agent",
        machine: "foundry",
        parentId: null,
        sessionId: "session-stale-agent",
        paneId: "pane-stale-agent",
        questionId: null,
        liveness: "live",
        assignment: "waiting",
        quietSeconds: 999,
        asOf: "2026-09-03T19:00:00.000Z",
        feed: "live",
      },
    ],
    feeds: [{ machine: "foundry", feed: "dropped", since: droppedSince }],
  });

  assert.deepEqual(applyFeeds(snapshot).agents, [
    {
      id: "stale-agent",
      name: "stale-agent",
      machine: "foundry",
      parentId: null,
      sessionId: "session-stale-agent",
      paneId: "pane-stale-agent",
      questionId: null,
      liveness: "live",
      assignment: "waiting",
      quietSeconds: null,
      asOf: droppedSince,
      feed: "dropped",
    },
  ]);
});


void test("dropUnreachable removes agents but keeps the machine feed without a count", () => {
  const snapshot = createSnapshot({
    agents: [
      ...createSnapshot().agents,
      {
        id: "quarry-agent",
        name: "quarry-agent",
        machine: "quarry",
        parentId: null,
        sessionId: "session-quarry-agent",
        paneId: "pane-quarry-agent",
        questionId: null,
        liveness: "live",
        assignment: "waiting",
        quietSeconds: 12,
        asOf: null,
        feed: "live",
      },
    ],
    feeds: [
      { machine: "orbit", feed: "live", since: null },
      { machine: "quarry", feed: "unreachable", since: droppedSince },
    ],
  });

  const visibleSnapshot = dropUnreachable(snapshot);

  assert.deepEqual(visibleSnapshot.agents.map((agent) => agent.id), ["live-agent"]);
  assert.deepEqual(visibleSnapshot.feeds, snapshot.feeds);
  assert.deepEqual(
    Object.keys(visibleSnapshot).sort(),
    ["agents", "departures", "feeds", "transport"],
  );
  assert.equal(JSON.stringify(visibleSnapshot).includes("quarry-agent"), false);
});

void test("dropUnreachable keeps a pending child under an as-of parent stub", () => {
  const snapshot = createSnapshot({
    agents: [
      {
        id: "parent-agent",
        name: "parent-agent",
        machine: "quarry",
        parentId: null,
        sessionId: "session-parent-agent",
        paneId: "pane-parent-agent",
        questionId: null,
        liveness: "live",
        assignment: "waiting",
        quietSeconds: 42,
        asOf: null,
        feed: "live",
      },
      {
        id: "pending-agent",
        name: "pending-agent",
        machine: "quarry",
        parentId: "name:parent-agent",
        parentRef: { kind: "name", node: "quarry", name: "parent-agent" },
        sessionId: "session-pending-agent",
        paneId: "pane-pending-agent",
        questionId: null,
        liveness: "pending",
        assignment: "waiting",
        quietSeconds: null,
        asOf: null,
        feed: "live",
      },
    ],
    feeds: [{ machine: "quarry", feed: "unreachable", since: droppedSince }],
  });

  assert.deepEqual(dropUnreachable(applyFeeds(snapshot)).agents, [
    {
      id: "parent-agent",
      name: "parent-agent",
      machine: "quarry",
      parentId: null,
      sessionId: "session-parent-agent",
      paneId: "pane-parent-agent",
      questionId: null,
      liveness: "unknown",
      assignment: "waiting",
      quietSeconds: null,
      quietSecondsUnavailableReason: "unknown",
      asOf: droppedSince,
      feed: "unreachable",
      isParentStub: true,
    },
    {
      id: "pending-agent",
      name: "pending-agent",
      machine: "quarry",
      parentId: "name:parent-agent",
      parentRef: { kind: "name", node: "quarry", name: "parent-agent" },
      sessionId: "session-pending-agent",
      paneId: "pane-pending-agent",
      questionId: null,
      liveness: "pending",
      assignment: "waiting",
      quietSeconds: null,
      asOf: droppedSince,
      feed: "unreachable",
    },
  ]);
});

void test("needsYouItems returns question and blocked rows with feed-derived staleness", () => {
  const snapshot = createSnapshot({
    agents: [
      {
        id: "live-question",
        name: "live-question",
        machine: "orbit",
        parentId: null,
        sessionId: "session-live-question",
        paneId: "pane-live-question",
        questionId: "question-live-question",
        liveness: "unknown",
        assignment: "question",
        quietSeconds: 240,
        asOf: null,
        feed: "live",
      },
      {
        id: "live-blocked",
        name: "live-blocked",
        machine: "orbit",
        parentId: null,
        sessionId: "session-live-blocked",
        paneId: "pane-live-blocked",
        questionId: null,
        liveness: "unknown",
        assignment: "blocked",
        quietSeconds: 540,
        asOf: null,
        feed: "live",
      },
      {
        id: "stale-question",
        name: "stale-question",
        machine: "foundry",
        parentId: null,
        sessionId: "session-stale-question",
        paneId: "pane-stale-question",
        questionId: "question-stale-question",
        liveness: "unknown",
        assignment: "question",
        quietSeconds: 123,
        asOf: "2026-09-03T19:00:00.000Z",
        feed: "live",
      },
      {
        id: "resolved-stale-question",
        name: "resolved-stale-question",
        machine: "orbit",
        parentId: null,
        sessionId: "session-resolved-stale-question",
        paneId: "pane-resolved-stale-question",
        questionId: "question-resolved-stale-question",
        liveness: "unknown",
        assignment: "question",
        quietSeconds: 456,
        asOf: droppedSince,
        feed: "dropped",
      },
      {
        id: "ignored-live",
        name: "ignored-live",
        machine: "orbit",
        parentId: null,
        sessionId: "session-ignored-live",
        paneId: "pane-ignored-live",
        questionId: null,
        liveness: "live",
        assignment: "waiting",
        quietSeconds: 12,
        asOf: null,
        feed: "live",
      },
    ],
    feeds: [
      { machine: "orbit", feed: "live", since: null },
      { machine: "foundry", feed: "dropped", since: droppedSince },
    ],
  });

  assert.deepEqual(needsYouItems(snapshot), [
    {
      id: "live-question",
      machine: "orbit",
      sessionId: "session-live-question",
      agentName: "live-question",
      kind: "question",
      ageSeconds: 240,
      stale: false,
      asOf: null,
    },
    {
      id: "live-blocked",
      machine: "orbit",
      sessionId: "session-live-blocked",
      agentName: "live-blocked",
      kind: "blocked",
      ageSeconds: 540,
      stale: false,
      asOf: null,
    },
    {
      id: "stale-question",
      machine: "foundry",
      sessionId: "session-stale-question",
      agentName: "stale-question",
      kind: "question",
      ageSeconds: null,
      stale: true,
      asOf: droppedSince,
    },
    {
      id: "resolved-stale-question",
      machine: "orbit",
      sessionId: "session-resolved-stale-question",
      agentName: "resolved-stale-question",
      kind: "question",
      ageSeconds: 456,
      stale: true,
      asOf: droppedSince,
    },
  ]);
});
