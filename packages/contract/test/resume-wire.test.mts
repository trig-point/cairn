import assert from "node:assert/strict";
import test from "node:test";
import { LANE_COPY_REFUSALS, parseConnectorFrame, parseSidecarFrame } from "../src/fleet/uplink-wire.ts";

const CLAUDE_SESSION = "2186538d-088b-422f-986e-e12c20b01aaf";
const CODEX_THREAD = "01a0edd0-1c70-7811-96b6-2015f4e5bb85";
const CAIRN_ID = "7b0e3c1a-4d5f-4a6b-8c7d-9e0f1a2b3c4d";
const MALFORMED_SESSION_IDS = [
  "--resume=x",
  `${CLAUDE_SESSION} --fork-session`,
  "2186538d 088b 422f 986e e12c20b01aaf",
  CLAUDE_SESSION.toUpperCase(),
  "",
  "resume",
  7,
  null,
] as const;

function startRequest(payload: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.action.request",
    requestId: "request-1",
    nodeId: "node-1",
    budgetMs: 10_000,
    fence: 0,
    daemonGeneration: 0,
    action: "agent.start",
    payload: { paneId: "w1:p1", name: "lane-1", kind: "claude", args: [], ...payload },
  });
}

function resumedSession(text: string): unknown {
  const parsed = parseSidecarFrame(text);
  return parsed.type === "connector.action.request" && parsed.action === "agent.start"
    ? parsed.payload.resumeSessionId
    : "not an agent.start";
}

void test("agent.start carries a resume session id as a lowercase UUID, and absent stays absent", () => {
  assert.equal(resumedSession(startRequest({ resumeSessionId: CLAUDE_SESSION })), CLAUDE_SESSION);
  assert.equal(resumedSession(startRequest({ resumeSessionId: CODEX_THREAD })), CODEX_THREAD);
  assert.equal(resumedSession(startRequest({})), undefined);
  for (const malformed of MALFORMED_SESSION_IDS) {
    assert.throws(() => parseSidecarFrame(startRequest({ resumeSessionId: malformed })), /resumeSessionId/u, String(malformed));
  }
});

function startReply(result: Record<string, unknown>): string {
  return JSON.stringify({
    type: "connector.action.reply",
    requestId: "request-1",
    action: "agent.start",
    outcome: "ok",
    result: { agentId: "term-1", sessionId: null, paneId: "w1:p1", ...result },
  });
}

void test("a kept identity names the Cairn agent ID it kept, and only a kept identity carries one", () => {
  const frame = parseConnectorFrame(startReply({ identity: "kept", cairnAgentId: CAIRN_ID }));
  assert.equal(frame.type === "connector.action.reply" && frame.outcome === "ok" && frame.action === "agent.start"
    ? frame.result.cairnAgentId
    : "not an agent.start reply", CAIRN_ID);
  assert.throws(() => parseConnectorFrame(startReply({ identity: "kept" })), /cairnAgentId/u);
  assert.throws(() => parseConnectorFrame(startReply({ identity: "recorded", cairnAgentId: CAIRN_ID })), /cairnAgentId/u);
  assert.throws(() => parseConnectorFrame(startReply({ identity: "kept", cairnAgentId: "lane-1" })), /cairnAgentId/u);
});

void test("agent.start carries a paid key's name and the relayed mark, and refuses a name no key can have", () => {
  const payload = (extra: Record<string, unknown>) => parseSidecarFrame(startRequest(extra));
  assert.partialDeepStrictEqual(payload({ paidKey: "work", relayed: true }), { payload: { paidKey: "work", relayed: true } });
  assert.doesNotMatch(JSON.stringify(payload({})), /paidKey|relayed/u);
  assert.throws(() => payload({ paidKey: "Not A Name" }));
});

void test("copy removal refusals carry the fixed reason to the host", () => {
  assert.deepEqual(LANE_COPY_REFUSALS, {
    removing: "Its copy is being removed after the merge.",
    removed: "Its copy was removed after the merge.",
  });
  for (const action of ["directory.resolve", "workspace.create", "agent.start"]) {
    for (const cause of ["Its copy is being removed after the merge.", "Its copy was removed after the merge."]) {
      const reason = { code: "source-held", cause };
      const frame = { type: "connector.action.reply", requestId: "request-1", action, outcome: "refused", reason };
      assert.partialDeepStrictEqual(parseConnectorFrame(JSON.stringify(frame)), { reason });
      assert.throws(() => parseConnectorFrame(JSON.stringify({ ...frame, reason: { ...reason, cause: "/private/copy" } })));
    }
  }
});
