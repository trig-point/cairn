import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { reconcileRunningTotalsRows, renderCostPerFinding, renderPerSeatDrift, renderSeatOverlap } from "../src/index.ts";

import { scorecardRosterSeatIds, scorecardSeatPool } from "../src/scorecard-seat-metadata.ts";

type OracleCases<TInput> = readonly { name: string; input: TInput; expected: string }[];

const cases = JSON.parse(readFileSync(new URL("./fixtures/scorecard-markdown-oracle.json", import.meta.url), "utf8")) as {
  cost: OracleCases<Parameters<typeof renderCostPerFinding>[0]>;
  drift: OracleCases<Parameters<typeof renderPerSeatDrift>[0]>;
  overlap: OracleCases<Parameters<typeof renderSeatOverlap>[0]>;
};

void test("renders cost per finding byte-for-byte with the pinned oracle", () => {
  assert.equal(cases.cost.length, 3);
  for (const { name, input, expected } of cases.cost) assert.equal(renderCostPerFinding(input), expected, name);
});

void test("renders per-seat drift byte-for-byte with the pinned oracle", () => {
  assert.equal(cases.drift.length, 5);
  for (const { name, input, expected } of cases.drift) assert.equal(renderPerSeatDrift(input), expected, name);
});

void test("renders seat overlap byte-for-byte with the pinned oracle", () => {
  assert.equal(cases.overlap.length, 7);
  for (const { name, input, expected } of cases.overlap) assert.equal(renderSeatOverlap(input), expected, name);
});

type RowInput = Parameters<typeof reconcileRunningTotalsRows>[0];
type RowSeat = RowInput["scorecard"]["seats"][number];

const rowOracle = JSON.parse(readFileSync(new URL("./fixtures/scorecard-markdown-rows-oracle.json", import.meta.url), "utf8")) as {
  targetPath: string;
  baseSeat: Omit<RowSeat, "seat">;
  reconciliations: readonly {
    name: string;
    previousDocument: string;
    retired: RowInput["retired"];
    rounds: RowInput["scorecard"]["rounds"];
    seats: readonly (Partial<RowSeat> & Pick<RowSeat, "seat">)[];
    expected: ReturnType<typeof reconcileRunningTotalsRows>;
  }[];
};

void test("reconciles stale, missing and matching scorecard rows against the pinned oracle", () => {
  assert.equal(rowOracle.reconciliations.length, 8);
  for (const { name, previousDocument, retired, rounds, seats, expected } of rowOracle.reconciliations) {
    const scorecard = { rounds, seats: seats.map((seat) => ({ ...rowOracle.baseSeat, ...seat })) };
    assert.deepEqual(reconcileRunningTotalsRows({ scorecard, previousDocument, retired, targetPath: rowOracle.targetPath }), expected, name);
  }
});

void test("new gateway seats have distinct scorecard ledger IDs", () => {
  const live = [
    ["deepseek-v4.1-flash-1214-gw", "DeepSeek V4.1 Flash 1214 (gateway)"],
    ["kimi-k3.1-pro-gw", "Kimi K3.1 Pro (gateway)"],
    ["minimax-m3.1-flash-gw", "MiniMax M3.1 Flash (gateway)"],
  ] as const;
  const retired = ["DeepSeek V4.1 Flash 1017 (gateway)", "Kimi K3 (gateway)"];
  const roster = scorecardRosterSeatIds(true);
  for (const id of [...live.map(([id]) => id), "deepseek-v4.1-1017-gw", "kimik3-gw"]) {
    assert.ok(roster.includes(id), id);
    assert.equal(scorecardSeatPool(id, true), "gateway-budget", id);
  }
  const previousRows = [
    ...live.map(([, label]) => `| **${label}** | 1 | 1 | 0 | 0 | 0 | 0 | |`),
    ...retired.map(label => `| **${label}** | 9 | 9 | 0 | 0 | 0 | 0 | |`),
  ];
  const result = reconcileRunningTotalsRows({
    targetPath: rowOracle.targetPath,
    previousDocument: ["## Running totals", ...previousRows].join("\n"),
    retired: retired.map(label => ({ label, reason: "rotation" })),
    scorecard: { rounds: [], seats: live.map(([seat], index) => ({
      ...rowOracle.baseSeat, seat, reviewedRounds: index + 2, hits: index + 2,
    })) },
  });
  assert.deepEqual(result.problems.map(({ code, row }) => [code, row]), retired.map(label => ["MARKDOWN_ONLY_ROW", label]));
  assert.deepEqual(result.diff.map(({ row, change }) => [row, change]), [
    ...live.map(([, label]) => [label, "updated"]),
    ...retired.map(label => [label, "carried-forward"]),
  ]);
  assert.deepEqual(result.rowLabels.map(label => result.totals[label]?.hits), [2, 3, 4, 9, 9]);
});

void test("the GLM seat updates a published row under either model's label", () => {
  for (const label of ["GLM-5.3 (gateway)", "GLM-5.4 (gateway)"]) {
    const result = reconcileRunningTotalsRows({
      targetPath: rowOracle.targetPath, retired: [], previousDocument: `## Running totals\n| **${label}** | 1 | 1 | 0 | 0 | 0 | 0 | |`,
      scorecard: { rounds: [], seats: [{ ...rowOracle.baseSeat, seat: "glm-gw", reviewedRounds: 2, hits: 2 }] },
    });
    assert.deepEqual([result.problems, result.diff.map(({ row, change }) => [row, change])], [[], [[label, "updated"]]]);
  }
});

void test("blocks a ledger row that would overwrite a retired published row", () => {
  const label = "Codex (gpt-5.6-sol, since 2026-07-11)";
  const notes = "**keep** \\| operator note";
  const previousRow = `| **${label}** | 74 | 228 | 1 | 2 | 3 | 4 | ${notes} |`;
  const result = reconcileRunningTotalsRows({
    targetPath: rowOracle.targetPath,
    previousDocument: `## Running totals\n${previousRow}`,
    retired: [{ label, reason: "rotation" }],
    scorecard: { rounds: [], seats: [{ ...rowOracle.baseSeat, seat: "codex", reviewedRounds: 2, hits: 7 }] },
  });
  assert.deepEqual(result.problems.map(({ code, severity, row }) => [code, severity, row]), [
    ["RETIRED_ROW_COLLISION", "blocking", label],
    ["MARKDOWN_ONLY_ROW", "warning", label],
  ]);
  assert.deepEqual(result.totals[label], { reviews: 74, hits: 228, misses: 1, falsePositives: 2, hallucinations: 3, unreachable: 4 });
  assert.deepEqual(result.diff, [{
    row: label, change: "carried-forward", changedColumns: [], before: previousRow,
    after: `| **${label}** | 74 | 228 | 1 | 2 | 3 | 4 | \u2014 | retired | ${notes} |`,
  }]);
});

void test("the Neon CLI seat keeps its own scorecard row beside the old Gemini row", () => {
  const labels = ["Gemini", "Gemini 4 Neon (agy)"];
  const result = reconcileRunningTotalsRows({
    targetPath: rowOracle.targetPath, retired: [],
    previousDocument: ["## Running totals", ...labels.map(label => `| **${label}** | 1 | 1 | 0 | 0 | 0 | 0 | |`)].join("\n"),
    scorecard: { rounds: [], seats: ["gemini", "neon-agy"].map((seat, index) => ({
      ...rowOracle.baseSeat, seat, reviewedRounds: index + 2, hits: index + 2,
    })) },
  });
  assert.deepEqual(result.problems, []);
  assert.deepEqual(result.diff.map(({ row, change }) => [row, change]), labels.map(label => [label, "updated"]));
});

void test("the Terra seat is costed in the Codex pool apart from Sol", () => {
  const roster = scorecardRosterSeatIds(true);
  for (const id of ["codex-gpt-6.2-sol", "codex-gpt-6.1-terra"]) {
    assert.ok(roster.includes(id), id);
    assert.equal(scorecardSeatPool(id, true), "codex-cap", id);
  }
});

void test("a reconciled Terra total keeps its own row beside Sol's and the old Codex row", () => {
  const previous = "| **Codex exec review** | 9 | 9 | 0 | 0 | 0 | 0 | |";
  const result = reconcileRunningTotalsRows({
    targetPath: rowOracle.targetPath, previousDocument: `## Running totals\n${previous}`, retired: [],
    scorecard: { rounds: [], seats: ["codex-gpt-6.2-sol", "codex-gpt-6.1-terra"].map((seat, index) => ({
      ...rowOracle.baseSeat, seat, reviewedRounds: index + 3, hits: index + 3,
    })) },
  });
  assert.deepEqual(result.diff.map(({ row, change }) => [row, change]).sort(), [
    ["Codex exec review", "carried-forward"],
    ["Codex exec review (gpt-6.1-terra)", "added"],
    ["Codex exec review (gpt-6.2-sol)", "added"],
  ].sort());
});

void test("Muse Ember keeps its own scorecard row and Muse pool apart from Wonder", () => {
  const roster = scorecardRosterSeatIds(true);
  for (const id of ["musewonder-1.0", "muse-ember-1.1"]) {
    assert.ok(roster.includes(id), id);
    assert.equal(scorecardSeatPool(id, true), "muse-cap", id);
  }
  const previous = "| **Muse Wonder 1.0** | 2 | 2 | 0 | 0 | 0 | 0 | |";
  const result = reconcileRunningTotalsRows({
    targetPath: rowOracle.targetPath, previousDocument: `## Running totals\n${previous}`, retired: [],
    scorecard: { rounds: [], seats: ["musewonder-1.0", "muse-ember-1.1"].map((seat, index) => ({
      ...rowOracle.baseSeat, seat, reviewedRounds: index + 3, hits: index + 3,
    })) },
  });
  assert.deepEqual(result.problems.map(({ code, row }) => [code, row]), [["NEW_ROW", "Muse Ember 1.1"]]);
  assert.deepEqual(result.diff.map(({ row, change }) => [row, change]), [
    ["Muse Wonder 1.0", "updated"],
    ["Muse Ember 1.1", "added"],
  ]);
  const costSection = renderCostPerFinding({ seats: [{
    seat: "muse-ember-1.1", reviewMode: null, pool: null, costPerFindingUsd: null,
    unmeteredCostRounds: 1, totalRounds: 1, unavailableRounds: 0, knownCostUsd: 0,
  }] });
  assert.match(costSection, /\*\*Agentic repo-reading \u2014 muse-cap\*\*/u);
});

void test("scorecard identifies a reviewer added in Settings", () => {
  assert.equal(scorecardSeatPool("review.gateway.high.grok-4.8", true), "gateway-budget");
  assert.equal(scorecardSeatPool("review.muse.max.muse-wonder-2.0", true), "muse-cap");
});

void test("only Settings IDs use parsed scorecard pools", () => {
  assert.equal(scorecardSeatPool("claude-fable", true), null);
  assert.equal(scorecardSeatPool("qwen3.8", true), null);
  assert.equal(scorecardSeatPool("approach.claude.max.claude-opus-5-6", true), "claude-cap");
});

void test("running totals add a reviewer from Settings", () => {
  const seat = "review.gateway.high.grok-4.8";
  const result = reconcileRunningTotalsRows({
    targetPath: rowOracle.targetPath, retired: [],
    previousDocument: "## Running totals\n| **Sonnet** | 1 | 1 | 0 | 0 | 0 | 0 | |",
    scorecard: { rounds: [], seats: [{ ...rowOracle.baseSeat, seat, reviewedRounds: 2, hits: 2 }] },
  });
  assert.equal(result.problems.some(problem => problem.code === "UNMAPPED_LEDGER_SEAT"), false);
  assert.deepEqual(result.diff.find(row => row.row === seat)?.change, "added");
  assert.equal(result.totals[seat]?.hits, 2);
  const approach = "approach.gateway.high.grok-4.8";
  const approachTotals = reconcileRunningTotalsRows({ targetPath: rowOracle.targetPath, retired: [],
    previousDocument: "## Running totals\n| **Sonnet** | 1 | 1 | 0 | 0 | 0 | 0 | |",
    scorecard: { rounds: [], seats: [{ ...rowOracle.baseSeat, seat: approach, reviewedRounds: 2, hits: 2 }] } });
  assert.equal(approachTotals.diff.find(row => row.row === approach)?.change, "added");
});

void test("Settings reviewers keep their own totals beside older model rows", () => {
  const seats = ["review.codex.max.gpt-6.2-sol", "review.gateway.max.glm-5.4"];
  const oldRows = ["Codex (gpt-5.6-sol, since 2026-07-11)", "GLM-5.3 (gateway)"];
  const previousDocument = ["## Running totals", ...oldRows.map(label => `| **${label}** | 9 | 9 | 0 | 0 | 0 | 0 | |`)].join("\n");
  const scorecard = { rounds: [], seats: seats.map(seat => ({ ...rowOracle.baseSeat, seat, reviewedRounds: 2, hits: 2 })) };
  const first = reconcileRunningTotalsRows({ targetPath: rowOracle.targetPath, retired: [], previousDocument, scorecard });
  for (const seat of seats) assert.equal(first.diff.find(row => row.row === seat)?.change, "added", seat);
  for (const label of oldRows) assert.equal(first.totals[label]?.hits, 9, label);
  const nextDocument = ["## Running totals", ...first.diff.map(row => row.after)].join("\n");
  const second = reconcileRunningTotalsRows({ targetPath: rowOracle.targetPath, retired: [], previousDocument: nextDocument, scorecard });
  for (const seat of seats) assert.equal(second.diff.find(row => row.row === seat)?.change, "unchanged", seat);
});

void test("running totals keep a Settings reviewer with neighboring escapes", () => {
  const seat = "review.gateway.high.vendor_s__u_model";
  const scorecard = { rounds: [], seats: [{ ...rowOracle.baseSeat, seat, reviewedRounds: 2, hits: 2 }] };
  const input = { targetPath: rowOracle.targetPath, retired: [], scorecard };
  const first = reconcileRunningTotalsRows({ ...input,
    previousDocument: "## Running totals\n| **Sonnet** | 1 | 1 | 0 | 0 | 0 | 0 | |" });
  assert.equal(first.diff.find(row => row.row === seat)?.change, "added");
  const second = reconcileRunningTotalsRows({ ...input, previousDocument: ["## Running totals", ...first.diff.map(row => row.after)].join("\n") });
  assert.equal(second.diff.find(row => row.row === seat)?.change, "unchanged");
  assert.equal(second.totals[seat]?.hits, 2);
});

void test("Grok 5 has its own score beside unchanged older Grok rows", () => {
  const seat = "review.grok-5.v1";
  const oldRows = ["Grok (grok-4.5)", "Grok (grok-4.6)", "Grok (grok-4.7)"];
  const previousRows = oldRows.map(label => `| **${label}** | 9 | 9 | 0 | 0 | 0 | 0 | |`);
  const scorecard = { rounds: [], seats: [{ ...rowOracle.baseSeat, seat, reviewedRounds: 2, hits: 2 }] };
  const reconcile = (rows: string[], scores: RowInput["scorecard"] = scorecard) => reconcileRunningTotalsRows({
    targetPath: rowOracle.targetPath, retired: [], previousDocument: ["## Running totals", ...rows].join("\n"), scorecard: scores,
  });
  const baseline = reconcile(previousRows, { rounds: [], seats: [] });
  const first = reconcile(previousRows);
  assert.equal(first.diff.find(row => row.row === "Grok 5")?.change, "added");
  assert.equal(first.totals["Grok 5"]?.hits, 2);
  for (const label of oldRows) {
    assert.equal(first.diff.find(row => row.row === label)?.after, baseline.diff.find(row => row.row === label)?.after);
    assert.equal(first.totals[label]?.hits, 9);
  }
  const second = reconcile(first.diff.map(row => row.after));
  assert.equal(second.diff.find(row => row.row === "Grok 5")?.change, "unchanged");
  assert.equal(second.totals["Grok 5"]?.hits, 2);
});
