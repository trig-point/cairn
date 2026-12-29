import assert from "node:assert/strict";
import test from "node:test";
import {
  AGENT_EFFORT_LEVELS,
  AGENT_EFFORT_LEVELS_BY_KIND,
  CLAUDE_EFFORT_LEVELS,
  SUPPORTED_AGENT_KINDS,
  agentKindAcceptsEffort,
  agentQuestionAnswerSchema,
  agentStateSchema,
  AGENT_REPORT_BROWSER_VERSION_MIN, PROTOCOL_VERSION_MAX, projectAgentReportBrowserMessage, fleetHealthSnapshotSchema,
  isAgentEffortLevel,
} from "../src/index.ts";
import { parseSidecarFrame } from "../src/fleet/uplink-wire.ts";

// Written by hand rather than derived from the table: Stryker generates no mutants inside an
// as-const literal, so a wrong row survives every run (AGENTS.md, CAI-1611).
const expectedEffortLevels = ["low", "medium", "high", "xhigh", "max", "ultra", "minimal"] as const;
const expectedEffortByKind = [
  ["claude", ["low", "medium", "high", "xhigh", "max"]],
  ["codex", ["low", "medium", "high", "xhigh", "max", "ultra"]],
  ["muse", ["low", "medium", "high", "xhigh", "max", "ultra"]],
  ["gemini", ["minimal", "low", "medium", "high", "xhigh", "max"]],
] as const;

const stateBase = {
  type: "agent.state",
  agentId: "agent-1",
  name: "lane-1",
  sessionId: "session-1",
  paneId: "pane-1",
  parentAgentId: null,
  questionId: null,
  occurrenceId: "occurrence-1",
  state: "waiting",
} as const;

void test("staged browser report fields validate independently and downgrade to exact negotiated shapes", () => {
  assert.equal(AGENT_REPORT_BROWSER_VERSION_MIN, PROTOCOL_VERSION_MAX + 1);
  const legacyState = { ...stateBase, state: "unknown", unknownReason: "not-observed", model: "launch-model", effort: "low" } as const;
  for (const reason of ["record-unreadable", "record-unrecognized", "record-gap"] as const) {
    for (const observation of [{ modelObservation: { value: "sonnet-4.6", source: "live" } }, { effortObservation: { value: "high", source: "at-start" } }]) {
      const current = { ...legacyState, unknownReason: reason, ...observation };
      const parsed = agentStateSchema.parse(current);
      assert.deepEqual(parsed, current);
      assert.deepEqual(projectAgentReportBrowserMessage(Object.freeze(parsed), PROTOCOL_VERSION_MAX), { ...legacyState, ...observation });
      assert.equal(projectAgentReportBrowserMessage(parsed, AGENT_REPORT_BROWSER_VERSION_MIN), parsed);
    }
  }
  for (const invalid of [{ unknownReason: "record-other" }, { state: "waiting" }, { modelObservation: { value: "model" } },
    { modelObservation: { source: "live" } }, { modelObservation: { value: " bad", source: "live" } },
    { effortObservation: { value: "unknown", source: "live" } }, { effortObservation: { value: "high", source: "requested" } }]) {
    assert.equal(agentStateSchema.safeParse({ ...legacyState, ...invalid }).success, false);
  }
  const legacyHealth = { type: "fleet.health.snapshot", requestId: "read-1", version: "1",
    readings: [{ kind: "gateway", nodeId: "node-1", source: "probe", state: "live", ageMs: 0, expiresInMs: 1 }] } as const;
  const reading = { nodeId: "node-1", agentKind: "claude", receiptFailureCount: 0, unknownShapeCount: 2_147_483_647, unverifiedVersion: true };
  for (const diagnostics of [[], [reading]]) {
    const current = { ...legacyHealth, agentReportDiagnostics: diagnostics };
    const parsed = fleetHealthSnapshotSchema.parse(current);
    assert.deepEqual(parsed, current);
    assert.deepEqual(projectAgentReportBrowserMessage(Object.freeze(parsed), PROTOCOL_VERSION_MAX), legacyHealth);
  }
  for (const count of [-1, 0.5, 2_147_483_648]) assert.equal(fleetHealthSnapshotSchema.safeParse({
    ...legacyHealth, agentReportDiagnostics: [{ ...reading, receiptFailureCount: count }],
  }).success, false);
  assert.equal(projectAgentReportBrowserMessage(legacyHealth, PROTOCOL_VERSION_MAX), legacyHealth);
  assert.equal(projectAgentReportBrowserMessage(legacyState, PROTOCOL_VERSION_MAX), legacyState);
});

void test("the effort vocabulary covers exactly the measured levels, and nothing else", () => {
  assert.deepEqual([...AGENT_EFFORT_LEVELS], [...expectedEffortLevels]);
  assert.deepEqual([...CLAUDE_EFFORT_LEVELS], ["low", "medium", "high", "xhigh", "max"]);
  assert.deepEqual(
    Object.keys(AGENT_EFFORT_LEVELS_BY_KIND).sort(),
    [...SUPPORTED_AGENT_KINDS].sort(),
  );
  for (const [agentKind, levels] of expectedEffortByKind) {
    assert.deepEqual([...AGENT_EFFORT_LEVELS_BY_KIND[agentKind]], [...levels]);
  }
  assert.equal(isAgentEffortLevel("ultra"), true);
  assert.equal(isAgentEffortLevel("minimal"), true);
  assert.equal(agentKindAcceptsEffort("codex", "ultra"), true);
  assert.equal(agentKindAcceptsEffort("claude", "ultra"), false);
  assert.equal(agentKindAcceptsEffort("aider", "high"), false);
});

void test("queued-question intent and the needs-open flag survive validation", () => {
  const answer = {
    type: "agent.question.answer", requestId: "open-1", nodeId: "node-1", sessionId: "session-1",
    agentId: "agent-1", questionId: "question-1", epoch: 1, answer: "Open", open: true,
  };
  assert.equal(agentQuestionAnswerSchema.parse(answer).open, true);
  assert.equal(agentQuestionAnswerSchema.safeParse({ ...answer, open: "true" }).success, false);
  const question = { ...stateBase, state: "question", questionId: "question-1", questionNeedsOpen: true };
  assert.equal(agentStateSchema.parse(question).questionNeedsOpen, true);
  assert.equal(agentStateSchema.safeParse({ ...question, questionNeedsOpen: "true" }).success, false);
});

void test("the agent.start action frame carries model and effort to the connector", () => {
  // Red: drop either field from parseAgentStartPayload and the connector launches the harness
  // with no flags while every other frame still reports what the spawn asked for. The local
  // smoke caught exactly that; this is the unit test that would have.
  const frame = parseSidecarFrame(JSON.stringify({
    type: "connector.action.request",
    requestId: "request-1",
    nodeId: "node-1",
    budgetMs: 5_000,
    fence: 1,
    daemonGeneration: 1,
    action: "agent.start",
    payload: {
      paneId: "pane-1",
      name: "lane-1",
      kind: "codex",
      args: [],
      model: "gpt-6.2-sol",
      effort: "max",
    },
  }));

  assert.equal(frame.type, "connector.action.request");
  if (frame.type !== "connector.action.request" || frame.action !== "agent.start") {
    throw new Error("expected an agent.start action request");
  }
  assert.equal(frame.payload.model, "gpt-6.2-sol");
  assert.equal(frame.payload.effort, "max");
  assert.equal(parsedStartPayload({ kind: "gemini", model: "gemini-helium", effort: "minimal" }).effort, "minimal");

  assert.throws(
    () => parseSidecarFrame(JSON.stringify({
      type: "connector.action.request",
      requestId: "request-2",
      nodeId: "node-1",
      budgetMs: 5_000,
      fence: 1,
      daemonGeneration: 1,
      action: "agent.start",
      payload: { paneId: "pane-1", name: "lane-1", kind: "codex", args: [], effort: "minimal" },
    })),
    /effort/u,
  );
});

function agentStartFrame(payload: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.action.request", requestId: "request-1", nodeId: "node-1", budgetMs: 5_000, fence: 1,
    daemonGeneration: 1, action: "agent.start", payload: { paneId: "pane-1", name: "lane-1", kind: "claude", args: [], ...payload },
  });
}

function parsedStartPayload(payload: Record<string, unknown>) {
  const frame = parseSidecarFrame(agentStartFrame(payload));
  if (frame.type !== "connector.action.request" || frame.action !== "agent.start") throw new Error("expected an agent.start action request");
  return frame.payload;
}

void test("the agent.start action frame carries the start's role and parent Cairn agent ID, null for none and absent for unknown", () => {
  const parentAgentId = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
  const parsed = parsedStartPayload({ agentRole: "director", parentAgentId });
  assert.equal(parsed.agentRole, "director");
  assert.equal(parsed.parentAgentId, parentAgentId);
  const legacy = parsedStartPayload({ laterField: "ignored" });
  assert.equal("agentRole" in legacy, false);
  assert.equal("parentAgentId" in legacy, false);
  assert.equal("laterField" in legacy, false);
  const none = parsedStartPayload({ agentRole: null, parentAgentId: null });
  assert.equal(none.agentRole, null);
  assert.equal(none.parentAgentId, null);
  assert.throws(() => parsedStartPayload({ agentRole: "captain" }), /agentRole/u);
  assert.throws(() => parsedStartPayload({ parentAgentId: "term-1" }), /parentAgentId/u);
});

void test("version 58 peers receive projected agent reports", () => {
  const state = agentStateSchema.parse({ ...stateBase, modelObservation: { value: "sonnet-4.6", source: "live" } });
  assert.deepEqual(projectAgentReportBrowserMessage(state, 58), state);
});

void test("the agent.start action frame carries a resume's stored roles", () => {
  const resumeRoles = { "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d": "orchestrator" };
  assert.deepEqual(parsedStartPayload({ resumeRoles }).resumeRoles, resumeRoles);
  assert.throws(() => parsedStartPayload({ resumeRoles: { agent: "captain" } }), /resumeRoles/u);
});
