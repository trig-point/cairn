import assert from "node:assert/strict";
import test from "node:test";

import type { AgentStateMessage } from "@cairn/contract";
import { reduceFleetMessage } from "../src/shared/fleet/liveMapper.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";
import type { AgentRow, FleetSnapshot } from "../src/shared/fleet/model.ts";

const OBSERVED_AT = "2026-10-01T00:00:00.000Z";
type UnknownReason = NonNullable<AgentStateMessage["unknownReason"]>;

function emptySnapshot(): FleetSnapshot {
  return {
    agents: [],
    feeds: [],
    departures: [],
    transport: { state: "live", since: null, reason: null },
  };
}

function stateFrame(
  agentId: string,
  state: AgentStateMessage["state"],
  unknownReason?: UnknownReason,
): AgentStateMessage {
  return {
    type: "agent.state",
    nodeId: "machine-a",
    agentId,
    name: agentId,
    sessionId: `session-${agentId}`,
    paneId: `pane-${agentId}`,
    parentAgentId: null,
    questionId: state === "question" ? `question-${agentId}` : null,
    occurrenceId: `occurrence-${agentId}`,
    agentKind: "codex",
    ...(unknownReason === undefined ? {} : { unknownReason }),
    state,
  };
}

function rowFor(frame: AgentStateMessage): AgentRow {
  const snapshot = reduceFleetMessage(emptySnapshot(), frame, OBSERVED_AT);
  const row = snapshot.agents[0];
  assert.ok(row);
  return row;
}

void test("a first frame that is unknown reads unknown input and an unknown process, never idle or working", () => {
  const row = rowFor(stateFrame("first", "unknown", "screen-unreadable"));
  assert.equal(row.assignment, "unknown");
  assert.equal(row.liveness, "unknown");
  assert.equal(row.inputUnknownReason, "screen-unreadable");
  assert.equal(row.questionId, null);
});

void test("a page whose sidecar has not proved protocol 26 trusts no screen inference", () => {
  const source = new LiveFleetSource({ requireInputInference: true, now: () => OBSERVED_AT });
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" });
  source.receive(stateFrame("waiting", "waiting"));
  source.receive(stateFrame("asking", "question"));
  source.receive(stateFrame("working", "running"));
  source.receive({ ...stateFrame("starting", "starting"), sessionId: null });

  const readingsOf = (): Record<string, [string, string | undefined, string | null]> => Object.fromEntries(
    source.snapshot().agents.map((agent) => [agent.id, [agent.assignment, agent.inputUnknownReason, agent.questionId]]),
  );
  const unavailable = {
    waiting: ["unknown", "inference-unavailable", null],
    asking: ["unknown", "inference-unavailable", null],
    working: ["working", undefined, null],
    starting: ["waiting", undefined, null],
  };
  assert.deepEqual(readingsOf(), unavailable, "no version proved yet");

  source.setNegotiatedVersion(25);
  assert.deepEqual(readingsOf(), unavailable, "a version-25 sidecar");

  source.setNegotiatedVersion(26);
  assert.deepEqual(readingsOf(), {
    waiting: ["waiting", undefined, null],
    asking: ["question", undefined, "question-asking"],
    working: ["working", undefined, null],
    starting: ["waiting", undefined, null],
  });

  source.setNegotiatedVersion(undefined);
  assert.deepEqual(readingsOf(), unavailable, "the version resets on disconnect");
});

void test("a row already reading unknown loses its screen reason when the connection loses its proved version", () => {
  const source = new LiveFleetSource({ requireInputInference: true, now: () => OBSERVED_AT });
  source.receive({ type: "agent.feed.status", nodeId: "machine-a", status: "feed-available" });
  source.receive(stateFrame("unreadable", "unknown", "screen-unreadable"));
  source.receive(stateFrame("pending", "unknown", "screen-pending"));
  const readingsOf = (): Record<string, [string, string | undefined]> => Object.fromEntries(
    source.snapshot().agents.map((agent) => [agent.id, [agent.assignment, agent.inputUnknownReason]]),
  );

  source.setNegotiatedVersion(26);
  assert.deepEqual(readingsOf(), {
    unreadable: ["unknown", "screen-unreadable"],
    pending: ["unknown", "screen-pending"],
  });

  source.setNegotiatedVersion(undefined);
  assert.deepEqual(readingsOf(), {
    unreadable: ["unknown", "inference-unavailable"],
    pending: ["unknown", "inference-unavailable"],
  }, "a reconnect trusts no retained screen reason until the hello proves 26 again");
});
