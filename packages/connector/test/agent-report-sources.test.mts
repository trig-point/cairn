import assert from "node:assert/strict";
import { test } from "node:test";
import { candidateReportSources, getCandidateReportSource } from "../src/agent-report-sources.ts";
void test("declares exactly which facts each agent kind can report", () => {
  const agentKinds = ["claude", "codex", "muse", "gemini"] as const;
  const factKinds = ["model", "effort", "activity", "blocker", "lifecycle"] as const;
  const expected = {
    claude: { model: "status-line", effort: "status-line", activity: "hook", blocker: "hook", lifecycle: "hook" },
    codex: { model: "hook", effort: "not-reported", activity: "hook", blocker: "hook", lifecycle: "hook" },
    muse: { model: "not-reported", effort: "not-reported", activity: "not-reported", blocker: "not-reported", lifecycle: "not-reported" },
    gemini: { model: "not-reported", effort: "not-reported", activity: "not-reported", blocker: "not-reported", lifecycle: "not-reported" },
  };
  assert.deepEqual(new Set(Object.keys(candidateReportSources)), new Set(agentKinds));
  for (const agentKind of agentKinds) {
    assert.deepEqual(new Set(Object.keys(candidateReportSources[agentKind])), new Set(factKinds), agentKind);
    for (const factKind of factKinds) {
      assert.equal(candidateReportSources[agentKind][factKind], expected[agentKind][factKind], `table: ${agentKind}.${factKind}`);
      assert.equal(getCandidateReportSource(agentKind, factKind), expected[agentKind][factKind], `lookup: ${agentKind}.${factKind}`);
    }
  }
});
