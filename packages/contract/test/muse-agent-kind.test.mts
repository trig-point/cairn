import assert from "node:assert/strict";
import test from "node:test";

import {
  CHECK_AGENT_MODELS,
  SUPPORTED_AGENT_KINDS,
  agentCliExecutableFor,
  checkAgentModelAvailability,
  checkModelUnavailableMessage,
  agentKindReportForPeer,
  agentStateSchema,
  herdrAgentKindFor,
  herdrSessionSourceFor,
  supportedAgentKindFor,
} from "../src/index.ts";
import { CONNECTOR_PROTOCOL_VERSION, UplinkWireError, parseConnectorFrame, parseSidecarFrame, rawFeedEventForPeer } from "../src/fleet.ts";

void test("agent checks have one model and lowest effort for each setup kind", () => {
  assert.deepEqual(CHECK_AGENT_MODELS, {
    claude: { model: "claude-haiku-5-5", effort: "low" },
    codex: { model: "gpt-6-luna", effort: "low" },
    gemini: { model: "gemini-4-hydrogen", effort: "low" },
  });
  assert.equal(checkModelUnavailableMessage("claude", "m1"), "claude-haiku-5-5 is not available on m1. Update claude on m1, then restart Cairn there.");
  assert.equal(checkModelUnavailableMessage("codex", "m1"), "gpt-6-luna is not available on m1. Update codex on m1, then restart Cairn there.");
  assert.equal(checkModelUnavailableMessage("gemini", "m1"), "gemini-4-hydrogen is not available on m1. Update agy on m1, then restart Cairn there.");
});

void test("the Gemini check accepts the agy 1.6.7 model list and rejects a list without Hydrogen at low", () => {
  const agy167Models = [
    "gemini-4-neon-high", "gemini-4-neon-xhigh", "gemini-4-neon-medium", "gemini-4-neon-low",
    "gemini-4-carbon-medium", "gemini-4-carbon-high", "gemini-4-carbon-low",
    "gemini-helium-high", "gemini-helium-xhigh", "gemini-helium-medium", "gemini-helium-low",
    "gemini-4-hydrogen-high", "gemini-4-hydrogen-xhigh", "gemini-4-hydrogen-medium", "gemini-4-hydrogen-low",
    "gemini-pro-orchestrator-neon", "gemini-pro-orchestrator",
    "claude-opus-5-5-low", "claude-opus-5-5-medium", "claude-opus-5-5-high",
    "claude-sonnet-5-5-low", "claude-sonnet-5-5-medium", "claude-sonnet-5-5-high",
  ];
  assert.equal(checkAgentModelAvailability("gemini", { gemini: agy167Models }), "available");
  assert.equal(checkAgentModelAvailability("gemini", { gemini: ["gemini-4-hydrogen-high", "gemini-3.8-flash-low"] }), "unavailable");
});

void test("an absent check model report stays unknown", () => {
  assert.equal(checkAgentModelAvailability("codex", undefined), "unknown");
  assert.equal(checkAgentModelAvailability("codex", { claude: ["claude-haiku-5-5"] }), "unknown");
  assert.equal(checkAgentModelAvailability("codex", { codex: undefined }), "unknown");
});

void test("Gemini reports require the current kind protocol and capability", () => {
  const agentCliPresence = { claude: "present", gemini: "present" } as const;
  const protocolVersion = CONNECTOR_PROTOCOL_VERSION;
  for (const geminiKind of [undefined, true] as const) {
    const negotiated = geminiKind === true;
    const hello = parseConnectorFrame(helloText({ protocolVersion, geminiKind, agentCliPresence }));
    assert.deepEqual(hello.type === "connector.hello" && agentKindReportForPeer(hello.agentCliPresence, hello.geminiKind === true), negotiated ? agentCliPresence : { claude: "present" });
    const ack = parseSidecarFrame(JSON.stringify({ type: "connector.hello.ack", nodeId: "node", fence: 0, protocolVersion, geminiKind }));
    assert.equal(ack.type === "connector.hello.ack" && ack.geminiKind === true, negotiated);
    const beat = parseConnectorFrame(JSON.stringify({ type: "connector.heartbeat", nonce: "test", sentAtMilliseconds: 0, agentCliPresence, launchModels: { gemini: ["neon"] } }));
    assert.equal(beat.type, "connector.heartbeat");
    assert.deepEqual(beat.agentCliPresence, agentCliPresence);
    assert.deepEqual(beat.launchModels, { gemini: ["neon"] });
  }
});

void test("legacy raw feeds downgrade Gemini snapshots and incremental events", () => {
  const raw = { pane_id: "pane", workspace_id: "workspace", terminal_id: "terminal", agent: "gemini", agent_status: "idle" } as const;
  const unknown = { ...raw, agent: "unknown" };
  for (const [event, legacy] of [
    [{ event: "agent.list", agents: [raw] }, { event: "agent.list", agents: [unknown] }],
    [{ event: "pane.agent_detected", data: raw }, { event: "pane.agent_detected", data: unknown }],
    [{ event: "pane.agent_status_changed", data: raw }, { event: "pane.agent_status_changed", data: unknown }],
  ] as const) {
    assert.deepEqual(rawFeedEventForPeer(event, false), legacy);
    assert.equal(rawFeedEventForPeer(event, true), event);
  }
});

function helloText(fields: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.hello", protocolVersion: CONNECTOR_PROTOCOL_VERSION, forkCommit: "8504e5cf", daemonProtocolVersion: 20, ...fields,
  });
}

void test("a hello whose CLI presence names muse parses with optional claude and codex", () => {
  const agentCliPresence = { claude: "present", codex: "missing", muse: "present" }, frame = parseConnectorFrame(helloText({ agentCliPresence }));
  assert.equal(frame.type, "connector.hello");
  assert.deepEqual(frame.agentCliPresence, agentCliPresence);
  assert.throws(() => parseConnectorFrame(helloText({ agentCliPresence: { ...agentCliPresence, muse: "logged-in" } })), UplinkWireError);
});

void test("the generated validators accept agentKind muse and still reject an unknown kind", () => {
  const stateBase = {
    type: "agent.state", agentId: "agent-1", name: "lane-1", sessionId: "session-1", paneId: "pane-1",
    parentAgentId: null, questionId: null, occurrenceId: "occurrence-1", state: "waiting",
  } as const;
  for (const agentKind of ["claude", "codex", "muse", "gemini"] as const) assert.equal(agentStateSchema.parse({ ...stateBase, agentKind }).agentKind, agentKind);
  assert.equal(agentStateSchema.safeParse({ ...stateBase, agentKind: "aider" }).success, false);
});

void test("the shared kind mapping covers every supported kind and translates agy consistently", () => {
  const expected = {
    claude: { herdr: "claude", source: "herdr:claude", executable: "claude" },
    codex: { herdr: "codex", source: "herdr:codex", executable: "codex" },
    muse: { herdr: "muse", source: "herdr:muse", executable: "muse" },
    gemini: { herdr: "agy", source: "herdr:antigravity_cli", executable: "agy" },
  } as const;
  assert.deepEqual([...SUPPORTED_AGENT_KINDS], Object.keys(expected));
  for (const [kind, row] of Object.entries(expected)) {
    const supported = kind as keyof typeof expected;
    assert.equal(herdrAgentKindFor(supported), row.herdr);
    assert.equal(herdrSessionSourceFor(supported), row.source);
    assert.equal(agentCliExecutableFor(supported), row.executable);
    assert.equal(supportedAgentKindFor(supported), supported);
    assert.equal(supportedAgentKindFor(row.herdr), supported);
  }
  assert.equal(supportedAgentKindFor("unknown"), undefined);
  assert.equal(supportedAgentKindFor(undefined), undefined);
  const ackType = ["connector", "hello", "ack"].join(".");
  const ack = parseSidecarFrame(JSON.stringify({
    type: ackType, nodeId: "node", fence: 0, protocolVersion: CONNECTOR_PROTOCOL_VERSION, geminiRelay: true,
  }));
  assert.equal(ack.type, ackType);
  assert.equal("geminiRelay" in ack && ack.geminiRelay, true);
});
