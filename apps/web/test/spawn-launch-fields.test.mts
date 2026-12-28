import assert from "node:assert/strict";
import test from "node:test";

import {
  availableAgentKinds, effortOptionsForKind,
} from "../src/features/spawn/launchOptions.ts";
import {
  launchTitleForRow,
} from "../src/shared/fleet/launchText.ts";
import { emptySpawnDraft, updateSpawnDraft } from "../src/features/spawn/state.ts";

void test("launch options follow the chosen harness, offer Gemini only on an explicit machine, and omit Muse", () => {
  assert.deepEqual(effortOptionsForKind("codex"), ["low", "medium", "high", "xhigh", "max", "ultra"]);
  const presence = { feed: "live" as const, agentCliPresence: { codex: "present" as const, muse: "present" as const, gemini: "present" as const } };
  assert.deepEqual([availableAgentKinds(presence), availableAgentKinds(presence, false)], [["codex", "gemini"], ["codex"]]);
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
