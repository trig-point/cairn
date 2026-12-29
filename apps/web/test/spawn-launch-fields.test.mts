import assert from "node:assert/strict";
import test from "node:test";

import {
  availableAgentKinds, effortOptionsForKind,
} from "../src/features/spawn/launchOptions.ts";
import {
  launchLineForRow,
  launchTitleForRow,
} from "../src/shared/fleet/launchText.ts";
import { mapAgentStateMessage } from "../src/shared/fleet/liveMapper.ts";
import { parseDecodedServerMessageFrame } from "../src/features/transport/hello.ts";
import { PROTOCOL_VERSION_MAX, type AgentStateMessage } from "@cairn/contract";
import { emptySpawnDraft, updateSpawnDraft } from "../src/features/spawn/state.ts";

void test("launch options follow the chosen harness and include Gemini and Muse", () => {
  assert.deepEqual(effortOptionsForKind("codex"), ["low", "medium", "high", "xhigh", "max", "ultra"]);
  const presence = { feed: "live" as const, agentCliPresence: { codex: "present" as const, muse: "present" as const, gemini: "present" as const } };
  // Test contract corrected because: CAI-7316 lets the Automatic choice place Gemini and Muse starts.
  assert.deepEqual(availableAgentKinds(presence), ["codex", "muse", "gemini"]);
  assert.deepEqual(
    [...effortOptionsForKind("claude")],
    ["low", "medium", "high", "xhigh", "max"],
  );
  // No harness chosen yet offers nothing rather than a union the spawn would be refused for.
  assert.deepEqual([...effortOptionsForKind("")], []);
  assert.deepEqual([...effortOptionsForKind("aider")], []);
});

void test("changing the harness clears an effort that harness does not accept", () => {
  const codexDraft = updateSpawnDraft(
    updateSpawnDraft({ ...emptySpawnDraft, kind: "codex" }, "effort", "ultra"),
    "model",
    "gpt-6.2-sol",
  );
  assert.equal(codexDraft.effort, "ultra");

  const movedToClaude = updateSpawnDraft(codexDraft, "kind", "claude");
  assert.equal(movedToClaude.effort, "");
  // A level both harnesses accept survives the same move.
  const keptHigh = updateSpawnDraft(
    updateSpawnDraft({ ...emptySpawnDraft, kind: "codex" }, "effort", "high"),
    "kind",
    "claude",
  );
  assert.equal(keptHigh.effort, "high");
});

void test("changing the harness drops the model picked for the old one, and picking the same one keeps it", () => {
  for (const [from, to] of [["codex", "muse"], ["gemini", "muse"]] as const) {
    const draft = updateSpawnDraft({ ...emptySpawnDraft, kind: from }, "model", "a-model");
    assert.equal(updateSpawnDraft(draft, "kind", to).model, "");
    assert.equal(updateSpawnDraft(draft, "kind", from).model, "a-model");
  }
});

// Written out by hand, never derived from LAUNCH_SOURCE_TEXT: an as-const table gets no mutants,
// so a wrong or extra row survives unless a separate list says what the table holds (CAI-1611).
const expectedLaunchSourceText = [
  ["requested", "as launched"],
  ["observed", "read from the process"],
] as const;

void test("the launch source table names exactly requested and observed, and nothing else", () => {
  const row = { harness: "codex", model: "gpt-6-luna", effort: "max" };
  const line = "codex · gpt-6-luna · max";
  for (const [launchSource, text] of expectedLaunchSourceText) {
    assert.equal(launchTitleForRow({ ...row, launchSource }), `${line} (${text})`, launchSource);
  }
  for (const unlisted of ["unknown", "spawned", "constructor", "toString", ""]) {
    assert.equal(launchTitleForRow({ ...row, launchSource: unlisted }), line, unlisted);
  }
});

// The way the page takes a frame in, which is where a field it may not show is removed.
function parsed(frame: unknown): AgentStateMessage {
  const message = parseDecodedServerMessageFrame(frame, PROTOCOL_VERSION_MAX);
  assert.ok(message.type === "agent.state");
  return message;
}

void test("the header says low, low changing, or low at start", () => {
  const text = (source: "live" | "unconfirmed" | "at-start"): string => launchLineForRow(mapAgentStateMessage(parsed({
    type: "agent.state", nodeId: "m5", agentId: "a", occurrenceId: "o", name: "lane", sessionId: "s", paneId: "p",
    parentAgentId: null, questionId: null, state: "waiting", harness: "claude", model: "claude-opus-5-5", effort: "xhigh",
    effortObservation: { value: "low", source },
  }), "live"), { markEffortSource: true });

  assert.equal(text("live"), "CC · opus-5-5 · low");
  assert.equal(text("unconfirmed"), "CC · opus-5-5 · low, changing");
  assert.equal(text("at-start"), "CC · opus-5-5 · low at start");
});

void test("the hover text says from the last answer only when every value it shows is live", () => {
  const row = { harness: "claude", model: "claude-opus-5-5", effort: "low", modelSource: "live" };
  const line = "claude · claude-opus-5-5 · low";
  assert.equal(launchTitleForRow({ ...row, effortSource: "live" }), `${line} (from the last answer)`);
  assert.equal(launchTitleForRow({ ...row, effortSource: "unconfirmed", launchSource: "requested" }), line);
  assert.equal(launchTitleForRow({ harness: "claude", model: "claude-opus-5-5", modelSource: "live" }),
    "claude · claude-opus-5-5 · - (from the last answer)");
});

void test("the header uses the live bypass mode before the launch mode", () => {
  const muse = { agentKind: "muse" } as const;
  assert.equal(launchLineForRow({ ...muse, permissionMode: "bypass" }), "muse · - · - · bypass");
  assert.equal(launchLineForRow({ ...muse, permissionMode: "bypass", livePermissionMode: "default" }), "muse · - · -");
  assert.equal(launchLineForRow({ ...muse, livePermissionMode: "bypass" }), "muse · - · - · bypass");
});
