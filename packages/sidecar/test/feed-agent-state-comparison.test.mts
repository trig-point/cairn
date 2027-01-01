import assert from "node:assert/strict";
import test from "node:test";
import { wireMessageTable, type AgentStateMessage } from "@cairn/contract";
import { sameAgentState } from "../src/feed/consumer.ts";

type AgentStateField = keyof typeof wireMessageTable["agent.state"]["fields"];

type FieldComparison =
  | { compared: true; changed: unknown }
  | { compared: false; why: string; changed?: unknown };

const baseMessage: AgentStateMessage = {
  type: "agent.state",
  nodeId: "node-base",
  agentId: "agent-base",
  name: "agent-base",
  restoredName: "agent-restored",
  sessionId: null,
  paneId: "pane-base",
  parentAgentId: null,
  parentRef: { kind: "name", node: "node-base", value: "parent-base" },
  parentLabel: "parent label",
  parentLinksUnavailable: false,
  role: "lane",
  startedRole: "lane",
  agentKind: "claude",
  agentName: "agent-base",
  harness: "claude",
  model: "opus",
  effort: "medium",
  launchSource: "requested",
  questionId: null,
  questionAcceptsText: false,
  questionNeedsOpen: false,
  occurrenceId: "occurrence-base",
  cwd: "/srv/lane-base",
  changedAt: "2026-09-25T00:00:00.000Z",
  sidecarNow: "2026-09-25T00:00:00.000Z",
  nativeRows: 36,
  nativeColumns: 80,
  inputReady: false,
  hasWorked: false,
  cairnAgentId: null,
  cairnAgentIdStatus: "none",
  permissionMode: "default",
  livePermissionMode: "default",
  lastTurn: { id: "turn-1", at: "2026-12-28T08:00:00.000Z" },
  agentSwitch: { id: "switch-1", permissionMode: "bypass", state: "waiting" },
  away: true,
  geminiRoute: "gateway",
  paidKey: "work",
  paidRecord: "unreadable",
  ticket: { status: "known", key: "CAI-5425" },
  slashCommands: [{ name: "/local", description: "Project command" }],
  // Every optional field is present so its arrival and departure are each a change; this frame is
  // never validated, so pairing a reason with starting does no harm here.
  unknownReason: "screen-pending",
  background: true,
  activeRun: { label: "web tests", startedAt: "2026-12-17T12:10:04.512Z" },
  replaces: { occurrenceId: "occurrence-replaced", sessionId: "session-replaced" },
  githubRepo: "owner/name",
  modelObservation: { value: "opus", source: "at-start" },
  effortObservation: { value: "low", source: "at-start" },
  codexSpeed: "default",
  state: "starting",
};

// Written by hand, not derived from sameAgentState, so a field added to the contract fails here
// until someone decides whether a change to it alone must reach subscribers.
const comparisons: Record<AgentStateField, FieldComparison> = {
  type: { compared: false, why: "a literal, identical on every agent.state frame" },
  nodeId: {
    compared: false,
    why: "the consumer publishes the node beside the message and never sets it inside",
    changed: "node-other",
  },
  agentId: { compared: true, changed: "agent-other" },
  name: { compared: true, changed: "agent-renamed" },
  agentName: { compared: true, changed: "agent-renamed" },
  restoredName: { compared: true, changed: "agent-restored-other" },
  cwd: { compared: true, changed: "/srv/lane-moved" },
  githubRepo: { compared: true, changed: "owner/other" },
  startedRole: { compared: true, changed: "orchestrator" },
  sessionId: { compared: true, changed: "session-new" },
  paneId: { compared: true, changed: "pane-other" },
  parentAgentId: { compared: true, changed: "parent-id" },
  parentRef: { compared: true, changed: { kind: "name", node: "node-base", value: "parent-other" } },
  parentLabel: { compared: true, changed: "renamed parent label" },
  parentLinksUnavailable: { compared: true, changed: true },
  role: { compared: true, changed: "orchestrator" },
  agentKind: { compared: true, changed: "codex" },
  harness: { compared: true, changed: "codex" },
  model: { compared: true, changed: "sonnet" },
  effort: { compared: true, changed: "high" },
  modelObservation: { compared: true, changed: { value: "sonnet", source: "live" } },
  effortObservation: { compared: true, changed: { value: "high", source: "live" } },
  codexSpeed: { compared: true, changed: "priority" },
  launchSource: { compared: true, changed: "observed" },
  questionId: { compared: true, changed: "question-1" },
  // Test contract corrected because: CAI-2416 adds questionAcceptsText, which changes the composer.
  questionAcceptsText: { compared: true, changed: true },
  // Test contract corrected because: CAI-2958 adds questionNeedsOpen, which shows the Open action.
  questionNeedsOpen: { compared: true, changed: true },
  occurrenceId: {
    compared: false,
    why: "re-minted only when the session is replaced, which sessionId already catches",
    changed: "occurrence-other",
  },
  changedAt: {
    compared: false,
    why: "a timestamp that moves only with state",
    changed: "2026-09-25T00:00:01.000Z",
  },
  sidecarNow: {
    compared: false,
    why: "a timestamp stamped on every mapping",
    changed: "2026-09-25T00:00:01.000Z",
  },
  nativeRows: { compared: true, changed: 37 },
  nativeColumns: { compared: true, changed: 102 },
  inputReady: { compared: true, changed: true },
  hasWorked: { compared: true, changed: true },
  cairnAgentId: { compared: true, changed: "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d" },
  cairnAgentIdStatus: { compared: true, changed: "unproven" },
  // The Bypass mark follows the launch record; a change to it alone must reach the rail (CAI-2458).
  permissionMode: { compared: true, changed: "bypass" },
  livePermissionMode: { compared: true, changed: "bypass" },
  // Test contract corrected because: CAI-7700 adds how the last turn ended, and a new error alone must reach the list.
  lastTurn: { compared: true, changed: { id: "turn-2", at: "2026-12-28T08:01:00.000Z", error: { curable: true, code: "server_error", message: "API Error" } } },
  // Test contract corrected because: CAI-7066 adds the saved switch, and its state changing alone must reach the rail.
  agentSwitch: { compared: true, changed: { id: "switch-1", permissionMode: "bypass", state: "closed", reason: "not-stopped" } },
  // Test contract corrected because: CAI-7410 adds that the agent is away for its switch, and a return alone must reach the rail.
  away: { compared: true, changed: undefined },
  geminiRoute: { compared: true, changed: undefined },
  paidKey: { compared: true, changed: undefined },
  paidRecord: { compared: true, changed: undefined },
  // Test contract corrected because: CAI-5425 adds the lane's ticket, and a clear alone must reach the board.
  ticket: { compared: true, changed: { status: "unknown" } },
  slashCommands: { compared: true, changed: [{ name: "/local", description: "Updated project command" }] },
  // A reason that changes alone (pending to unreadable) changes what the operator is told (CAI-2040).
  unknownReason: { compared: true, changed: "screen-unreadable" },
  // Test contract corrected because: CAI-2472 adds background; a background turn ending changes only
  // this field, and the rail must hear it.
  background: { compared: true, changed: false },
  // Test contract corrected because: CAI-6101 adds the run a resting lane waits on; a run ending alone must reach the rail.
  activeRun: { compared: true, changed: { label: "lint", startedAt: "2026-12-17T12:10:04.512Z" } },
  // A replay is the only way a later subscriber learns the launch replaced (CAI-2219).
  replaces: { compared: true, changed: { occurrenceId: "occurrence-other", sessionId: "session-replaced" } },
  // Test contract corrected because: CAI-6962 adds reviewPullRequest, which no mapped row holds.
  reviewPullRequest: {
    compared: false,
    why: "added at delivery, and setTicketStamps re-sends the rows it changes",
    changed: 798,
  },
  reviewQueueWaiting: { compared: false, why: "added at delivery, and setTicketStamps re-sends the rows it changes", changed: true },
  // Test contract corrected because: CAI-7664 adds ticketFinished, which no mapped row holds.
  ticketFinished: { compared: false, why: "added at delivery, and setTicketStamps re-sends the rows it changes", changed: true },
  // Test contract corrected because: CAI-6996 adds oneShot, which no mapped row holds.
  oneShot: { compared: false, why: "added at delivery from the saved start, which is fixed before the lane appears", changed: true },
  // Test contract corrected because: CAI-7802 adds compactPress, which no mapped row holds.
  compactPress: { compared: false, why: "added at delivery from the host's presses, and restateCompactPress re-sends the row", changed: { step: "handoff" } },
  // Test contract corrected because: the retry status is added at delivery from the host's retry record.
  apiErrorRetry: { compared: false, why: "added at delivery, like compactPress, and restateApiErrorRetry re-sends the row", changed: { kind: "waiting" } },
  paneSize: { compared: false, why: "added at delivery from the host's kept sizes, which restates the row itself", changed: "kept" },
  state: { compared: true, changed: "waiting" },
};

function withField(field: AgentStateField, value: unknown): AgentStateMessage {
  return { ...baseMessage, [field]: value };
}

function withoutField(field: AgentStateField): AgentStateMessage {
  return Object.fromEntries(
    Object.entries(baseMessage).filter(([key]) => key !== field),
  ) as AgentStateMessage;
}

void test("the comparison list names every agent.state field in the contract, and nothing else", () => {
  assert.deepEqual(
    Object.keys(comparisons).sort(),
    Object.keys(wireMessageTable["agent.state"].fields).sort(),
  );
});

void test("a change to any one compared field alone is republished", () => {
  for (const [field, comparison] of Object.entries(comparisons) as [AgentStateField, FieldComparison][]) {
    if (!comparison.compared) {
      continue;
    }
    assert.equal(sameAgentState(baseMessage, withField(field, comparison.changed)), false, `${field} changed`);
    const fieldSpec = wireMessageTable["agent.state"].fields[field];
    if ("optional" in fieldSpec && fieldSpec.optional) {
      assert.equal(sameAgentState(withoutField(field), baseMessage), false, `${field} arrived`);
      assert.equal(sameAgentState(baseMessage, withoutField(field)), false, `${field} went away`);
    }
  }
});

void test("a change to a field left out of the comparison alone is not republished", () => {
  for (const [field, comparison] of Object.entries(comparisons) as [AgentStateField, FieldComparison][]) {
    if (comparison.compared || comparison.changed === undefined) {
      continue;
    }
    assert.equal(sameAgentState(baseMessage, withField(field, comparison.changed)), true, field);
  }
});

void test("a change to where a model or effort came from alone is republished", () => {
  for (const [field, value] of [["modelObservation", "opus"], ["effortObservation", "low"]] as const) {
    assert.equal(sameAgentState(baseMessage, withField(field, { value, source: "live" })), false, field);
  }
});
