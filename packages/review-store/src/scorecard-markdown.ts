import { parseReviewSeatId } from "@cairn/contract";
import type { RunningTotalsContract, RunningTotalsRow } from "@cairn/contract/review-history-tools";
import { canonicalLegacySeat } from "./legacy-scorecards/parser.ts";
import { seatOverlapBasisLabel } from "./scorecard-overlap.ts";
import { COLUMN_LABELS, countBlockquotes, locateSection, parseTotalsTable, REGION_BEGIN, REGION_END, RUNNING_TOTALS_HEADING } from "./scorecard-running-totals.ts";
import { scorecardSeatPool } from "./scorecard-seat-metadata.ts";
import { countFindings, ratio } from "./scorecard.ts";
import type { ReconciledSeatScorecard, ReviewScorecard, ScorecardRound, ScorecardRoundSeat } from "./scorecard-types.ts";

const EMPTY_CELL = "\u2014";
const MINIMUM_DRIFT_ROUNDS = 3;

type ReviewMode = NonNullable<ReconciledSeatScorecard["reviewMode"]>;
type Pool = NonNullable<ReconciledSeatScorecard["pool"]>;
type CostSeat = Pick<ReconciledSeatScorecard, "seat" | "reviewMode" | "pool" | "costPerFindingUsd"
  | "unmeteredCostRounds" | "totalRounds" | "unavailableRounds" | "knownCostUsd">;
type SeatNames = { readonly seats: readonly Pick<ReconciledSeatScorecard, "seat">[] };

interface CostGroup {
  readonly reviewMode: ReviewMode | null;
  readonly pool: Pool | null;
  readonly seats: CostSeat[];
}

const costModeOrder: readonly (ReviewMode | null)[] = ["agentic-repo", "diff-only", null];
const panelSeatLabels = new Map([
  ["codex-gpt-6.2-sol", "Codex exec review (gpt-6.2-sol)"],
  ["codex-gpt-6.1-terra", "Codex exec review (gpt-6.1-terra)"],
  ["gemini-4-carbon", "Gemini 4 Carbon"],
  ["neon-agy", "Gemini 4 Neon (agy)"],
  ["glm-gw", "GLM-5.4 (gateway)"],
  ["sonnet", "Sonnet"],
  ["opus", "Opus"],
  ["hydrogen-agy", "Gemini 4 Hydrogen (agy)"],
  ["musewonder-1.0", "Muse Wonder 1.0"],
  ["muse-ember-1.1", "Muse Ember 1.1"],
  ["kimik3-gw", "Kimi K3 (gateway)"],
  ["deepseek-v4.1-flash-1214-gw", "DeepSeek V4.1 Flash 1214 (gateway)"],
  ["kimi-k3.1-pro-gw", "Kimi K3.1 Pro (gateway)"],
  ["minimax-m3.1-flash-gw", "MiniMax M3.1 Flash (gateway)"],
  ["ember1-gw", "Ember-1 (gateway)"],
  ["qwen3.8-gw", "Qwen 3.8 (gateway)"],
  ["conventions", "Conventions (adherence)"],
  ["grok-4.7-gw", "Grok 4.7 (gateway)"],
  ["deepseek-v4.1-1017-gw", "DeepSeek V4.1 Flash 1017 (gateway)"],
  ["mimo-v2.6-pro-rl", "MiMo V2.6 Pro RL (PrimaLabs)"],
  ["gemini-4-argon", "Gemini 4 Argon"],
]);

function costModeLabel(mode: CostGroup["reviewMode"]): string {
  if (mode === "agentic-repo") return "Agentic repo-reading";
  if (mode === "diff-only") return "Single-shot diff-only";
  return "Review mode unavailable";
}

function costPoolLabel(pool: CostGroup["pool"]): string {
  return pool ?? "billing pool unavailable";
}

function groupCosts(seats: readonly CostSeat[]): CostGroup[] {
  const groups = new Map<string, CostGroup>();
  for (const seat of seats) {
    const rosterId = seat.seat.split(":", 1)[0] ?? "";
    const knownSeat = panelSeatLabels.has(rosterId);
    const reviewMode = seat.reviewMode ?? (knownSeat ? "agentic-repo" : null);
    const pool = seat.pool ?? (knownSeat ? scorecardSeatPool(rosterId, true) : null);
    const key = JSON.stringify([reviewMode, pool]);
    const group = groups.get(key);
    if (group === undefined) groups.set(key, { reviewMode, pool, seats: [seat] });
    else group.seats.push(seat);
  }
  return [...groups.values()].sort((left, right) =>
    costModeOrder.indexOf(left.reviewMode) - costModeOrder.indexOf(right.reviewMode)
    || costPoolLabel(left.pool).localeCompare(costPoolLabel(right.pool)));
}

function compareCosts(left: CostSeat, right: CostSeat): number {
  if (left.costPerFindingUsd === null && right.costPerFindingUsd !== null) return 1;
  if (left.costPerFindingUsd !== null && right.costPerFindingUsd === null) return -1;
  if (left.costPerFindingUsd !== null && right.costPerFindingUsd !== null
    && left.costPerFindingUsd !== right.costPerFindingUsd) return left.costPerFindingUsd - right.costPerFindingUsd;
  return left.seat.localeCompare(right.seat);
}

export function renderCostPerFinding(scorecard: { readonly seats: readonly CostSeat[] }): string {
  const heading = ["### Cost per finding", "", "Grouped by review mode before ranking; ranks reset within each billing pool.", ""];
  if (scorecard.seats.length === 0) return [...heading, "Unavailable: the selection contains no seats."].join("\n");

  let partial = false;
  const sections = groupCosts(scorecard.seats).map(({ reviewMode, pool, seats }) => {
    let nextRank = 1;
    const lines = [`**${costModeLabel(reviewMode)} ${EMPTY_CELL} ${costPoolLabel(pool)}**`];
    for (const seat of seats.sort(compareCosts)) {
      const rankable = reviewMode !== null && pool !== null && seat.costPerFindingUsd !== null && seat.unmeteredCostRounds === 0;
      if (!rankable) partial = true;
      const rank = rankable ? `#${nextRank++}` : "unranked";
      let cost = seat.costPerFindingUsd === null ? "unavailable (no accepted findings)" : `$${seat.costPerFindingUsd.toFixed(2)}`;
      if (seat.unmeteredCostRounds > 0) {
        const pricedRounds = seat.totalRounds - seat.unavailableRounds - seat.unmeteredCostRounds;
        cost = pricedRounds <= 0 ? `unpriced (${seat.unmeteredCostRounds} rounds)`
          : `≥ $${seat.knownCostUsd.toFixed(2)} (${seat.unmeteredCostRounds} unpriced)`;
      }
      lines.push(`- ${rank} ${EMPTY_CELL} ${seat.seat}: ${cost}`);
    }
    return lines.join("\n");
  });
  if (partial) heading.push("Partial: some seats cannot produce a complete ratio.", "");
  return [...heading, sections.join("\n\n")].join("\n").trimEnd();
}

function driftIntervalLabel(interval: ReviewScorecard["interval"], orderedRounds: readonly ScorecardRound[]): string {
  const from = interval.from ?? orderedRounds[0]?.recordedAt ?? null;
  const to = interval.to ?? orderedRounds.at(-1)?.recordedAt ?? null;
  if (from !== null && to !== null) return `${from} through ${to}`;
  if (from !== null) return `from ${from} through the latest selected round`;
  if (to !== null) return `from the earliest selected round through ${to}`;
  return "all selected rounds (no recorded rounds)";
}

const driftRateLabels = ["hit rate", "false-positive rate", "unique-catch rate", "corroboration rate"];

function rates(samples: readonly ScorecardRoundSeat[]): (number | null)[] {
  const { hits, misses, falsePositives, hallucinations, uniqueCatches, corroboratedCatches } = countFindings(samples);
  const surfaced = hits + falsePositives + hallucinations;
  return [ratio(hits, surfaced + misses), ratio(falsePositives, surfaced), ratio(uniqueCatches, hits), ratio(corroboratedCatches, hits)];
}

function renderDriftRate(rate: number | null): string {
  return rate === null ? EMPTY_CELL : `${(rate * 100).toFixed(1)}%`;
}

export function renderPerSeatDrift(scorecard: Pick<ReviewScorecard, "rounds" | "interval" | "driftSeatIds"> & SeatNames): string {
  const rounds = scorecard.rounds.toSorted((left, right) =>
    left.recordedAt.localeCompare(right.recordedAt) || left.roundKey.localeCompare(right.roundKey));
  const split = Math.ceil(rounds.length / 2);
  const earlierRounds = rounds.slice(0, split);
  const laterRounds = rounds.slice(split);
  const seats = scorecard.driftSeatIds.length > 0 ? scorecard.driftSeatIds : scorecard.seats.map(({ seat }) => seat);
  const lines = [
    "### Per-seat rate drift",
    "",
    `Measured interval: ${driftIntervalLabel(scorecard.interval, rounds)}. Rates compare the earlier and later halves; minimum ${MINIMUM_DRIFT_ROUNDS} comparable rounds per seat.`,
    "",
  ];
  if (seats.length === 0) return [...lines, "Unavailable: the selection contains no seats."].join("\n");

  let partial = false;
  const renderedSeats = seats.map((seat) => {
    const samples = rounds.flatMap((round) => round.seats.find((candidate) => candidate.seat === seat) ?? []);
    const comparableCount = samples.filter((sample) => sample.comparable).length;
    if (samples.length === 0) {
      partial = true;
      return `- ${seat}: did not run`;
    }
    const comparableSamples = (selected: readonly ScorecardRound[]) => selected.flatMap((round) =>
      round.seats.filter((sample) => sample.seat === seat && sample.comparable));
    const earlier = rates(comparableSamples(earlierRounds));
    const later = rates(comparableSamples(laterRounds));
    if (comparableCount < MINIMUM_DRIFT_ROUNDS || earlier.every((rate) => rate === null) || later.every((rate) => rate === null)) {
      partial = true;
      return `- ${seat}: insufficient (${comparableCount} rounds)`;
    }
    const changed = earlier.some((rate, index) => rate !== later[index]);
    const snapshot = driftRateLabels.map((label, index) =>
      `${label} ${renderDriftRate(earlier[index] ?? null)} → ${renderDriftRate(later[index] ?? null)}`).join("; ");
    return `- ${seat}: ${changed ? "changed" : "no change"} ${EMPTY_CELL} ${snapshot}`;
  });
  if (partial) lines.push("Partial: some seats did not produce enough comparable rounds for a rate.", "");
  return [...lines, ...renderedSeats].join("\n").trimEnd();
}

export function renderSeatOverlap(scorecard: Pick<ReviewScorecard, "seatOverlap"> & SeatNames): string {
  const { status, identityBasis, pairs, comparableRounds, reason } = scorecard.seatOverlap;
  const lines = ["### Seat overlap matrix", "", `Identity basis: ${seatOverlapBasisLabel(identityBasis)}.`, ""];
  if (status === "no-comparable-data") {
    lines.push(`no-comparable-data: ${reason ?? "the selection has no comparable finding identity basis"}.`);
    return lines.join("\n");
  }
  if (status === "refused") {
    lines.push(`Refused: ${reason ?? "the selection mixes identity bases"}. No overlap counts were aggregated.`);
    return lines.join("\n");
  }
  lines.push(
    `Counts are same-finding reports per seat pair across ${comparableRounds} comparable round(s); higher counts indicate potentially redundant spend.`,
    "",
  );
  const seats = [...new Set([
    ...scorecard.seats.map(({ seat }) => seat),
    ...pairs.flatMap(({ firstSeat, secondSeat }) => [firstSeat, secondSeat]),
  ])].sort((left, right) => left.localeCompare(right));
  if (seats.length < 2) {
    lines.push("No seat pair is present in the selection.");
    return lines.join("\n");
  }

  lines.push(`| Seat | ${seats.join(" | ")} |`, `| --- | ${seats.map(() => "---").join(" | ")} |`);
  const counts = new Map(pairs.toReversed().map((pair) =>
    [JSON.stringify([pair.firstSeat, pair.secondSeat]), pair.sameFindingCount]));
  for (const firstSeat of seats) {
    const cells = seats.map((secondSeat) => {
      if (firstSeat === secondSeat) return EMPTY_CELL;
      const ordered = firstSeat < secondSeat ? [firstSeat, secondSeat] : [secondSeat, firstSeat];
      return String(counts.get(JSON.stringify(ordered)) ?? 0);
    });
    lines.push(`| ${firstSeat} | ${cells.join(" | ")} |`);
  }
  return lines.join("\n");
}

const rowKeyOverrides: readonly { readonly pattern: RegExp; readonly seatId: string }[] = [
  { pattern: /^GLM-5\.[234] \(gateway\b/i, seatId: "glm-gw" },
  { pattern: /^DeepSeek V4 Flash 0731 \(gateway\b/i, seatId: "deepseek-gw" },
  { pattern: /^DeepSeek V4\.1 Flash 1017 \(gateway\b/i, seatId: "deepseek-v4.1-1017-gw" },
  { pattern: /^DeepSeek V4\.1 Flash \(gateway\b/i, seatId: "deepseek-v4.1-gw" },
  { pattern: /^Kimi K3 \(gateway\b/i, seatId: "kimik3-gw" },
  { pattern: /^DeepSeek V4\.1 Flash 1214 \(gateway\b/i, seatId: "deepseek-v4.1-flash-1214-gw" },
  { pattern: /^Kimi K3\.1 Pro \(gateway\b/i, seatId: "kimi-k3.1-pro-gw" },
  { pattern: /^MiniMax M3\.1 Flash \(gateway\b/i, seatId: "minimax-m3.1-flash-gw" },
  { pattern: /^Qwen 3\.8 \(gateway\b/i, seatId: "qwen3.8-gw" },
  { pattern: /^Grok 4\.7 \(gateway\b/i, seatId: "grok-4.7-gw" },
  { pattern: /^DeepSeek V4 Flash (?:0731|\(deepseek-v4-flash-0731\))/i, seatId: "deepseek-v4-flash-0731" },
  { pattern: /^cubic \(bot, gated\)$/i, seatId: "cubic:bot:gated" },
];

const knownSeatLabels: ReadonlyMap<string, string> = new Map([
  ["cursor", "Cursor Bugbot (bot)"],
  ["Cursor", "Cursor Bugbot (bot)"],
  ["cursor:bot", "Cursor Bugbot (bot)"],
  ["cursor (bot)", "Cursor Bugbot (bot)"],
  ["cursor-bot", "Cursor Bugbot (bot)"],
  ["cursor[bot]", "Cursor Bugbot (bot)"],
  ["Cursor Bugbot", "Cursor Bugbot (bot)"],
  ["cursor-bugbot", "Cursor Bugbot (bot)"],
  ["Cursor Bugbot (bot)", "Cursor Bugbot (bot)"],
  ["aikido", "Aikido (bot)"],
  ["Aikido", "Aikido (bot)"],
  ["Aikido (bot)", "Aikido (bot)"],
  ["aikido-pr-checks[bot]", "Aikido (bot)"],
  ["claude-gen", "Claude (gen)"],
  ["claude-generator", "Claude (gen)"],
  ["coderabbit", "CodeRabbit (bot)"],
  ["CodeRabbit", "CodeRabbit (bot)"],
  ["CodeRabbit (bot)", "CodeRabbit (bot)"],
  ["coderabbitai[bot]", "CodeRabbit (bot)"],
  ["codex-generator", "Codex (generator)"],
  ["cubic", "cubic (bot)"],
  ["cubic (bot)", "cubic (bot)"],
  ["cubic-cli", "cubic CLI (local pre-filter)"],
  ["cubic-dev-ai[bot]", "cubic (bot)"],
  ["cubic (bot, gated)", "cubic (bot, gated)"],
  ["devin", "Devin (bot, iterative)"],
  ["Devin", "Devin (bot, iterative)"],
  ["Devin (bot, iterative)", "Devin (bot, iterative)"],
  ["devin-ai-integration[bot]", "Devin (bot, iterative)"],
  ["greptile", "Greptile (bot)"],
  ["Greptile", "Greptile (bot)"],
  ["Greptile (bot)", "Greptile (bot)"],
  ["greptile-apps[bot]", "Greptile (bot)"],
  ["generator", "Generator (author seat, model unattributed)"],
  ["gitguardian-bot", "GitGuardian (bot)"],
  ["GitGuardian (bot)", "GitGuardian (bot)"],
  ["Macroscope", "MacroscopeApp (bot)"],
  ["Macroscope (bot)", "MacroscopeApp (bot)"],
  ["macroscope", "MacroscopeApp (bot)"],
  ["macroscopeapp", "MacroscopeApp (bot)"],
  ["macroscopeapp[bot]", "MacroscopeApp (bot)"],
]);

const BOT_SEAT_ID_PATTERN = /^(?<baseName>.+?)(?:-bot|:bot|\[bot\])$/;

const retiredSeatLabels: ReadonlyMap<string, string> = new Map([
  ["codex", "Codex (gpt-5.6-sol, since 2026-07-11)"],
  ["gemini-4-argon", "Gemini 4 Argon"],
  ["gemini-3.8-flash", "Gemini 3.8 Flash"],
  ["gemini", "Gemini"],
  ["musespark", "Muse Spark 1.1"],
  ["musespark-1.2", "Muse Spark 1.2 (Meta API, since 2026-08-06)"],
  ["musespark-1.3-contributor", "Muse Spark 1.3 (contributor)"],
  ["musewonder-full-1.0", "Muse Wonder Full 1.0"],
  ["musespark-1.2-contributor", "Muse Spark 1.2 (Meta API, contributor tier, since 2026-08-08)"],
  ["grok", "Grok (grok-4.5)"],
  ["grok-4.6", "Grok (grok-4.6)"],
  ["grok-4.7", "Grok (grok-4.7)"],
  ["kimi", "Kimi (kimi-k2.7-code)"],
  ["kimi-k3:native-moonshot", "Kimi K3 (kimi-k3, native Moonshot, since #315)"],
  ["glm-5.3", "GLM-5.3 (OpenRouter, since reset)"],
  ["deepseek-v4-flash-0731", "DeepSeek V4 Flash 0731 (OpenRouter)"],
  ["kimik3", "Kimi K3 (moonshotai/kimi-k3, OpenRouter, since 2026-07-31)"],
  ["deepseek-gw", "DeepSeek V4 Flash 0731 (gateway)"],
  ["deepseek-v4.1-gw", "DeepSeek V4.1 Flash (gateway)"],
  ["glm", "GLM-5.2"],
  ["minimax", "MiniMax-m3"],
  ["glm-5.3-onprem", "GLM-5.3 (on-prem, until 2026-09-04)"],
]);

const ledgerSeatLabels = new Map([...retiredSeatLabels, ...knownSeatLabels, ...panelSeatLabels]);
const directLedgerKeys = new Set([
  "deepseek-v4-flash-0731", "glm-gw", "deepseek-gw", "deepseek-v4.1-gw", "deepseek-v4.1-1017-gw",
  "kimik3-gw", "qwen3.8-gw", "grok-4.7-gw",
  "deepseek-v4.1-flash-1214-gw", "kimi-k3.1-pro-gw", "minimax-m3.1-flash-gw",
]);

type ParsedRow = ReturnType<typeof parseTotalsTable>["rows"][number];
type LedgerSeatGroup = [ReconciledSeatScorecard, ...ReconciledSeatScorecard[]];

interface ReconciliationProblem {
  readonly code: "UNPARSEABLE_ROW" | "NO_PREVIOUS_TABLE" | "EMPTY_LEDGER" | "UNKNOWN_RETIREMENT"
    | "AMBIGUOUS_ROW_KEY" | "UNMAPPED_LEDGER_SEAT" | "TOTAL_WOULD_DECREASE" | "NEW_ROW" | "MARKDOWN_ONLY_ROW"
    | "RETIRED_ROW_COLLISION" | "STALE_LIVE_PATH" | "BELOW_FLOOR";
  readonly severity: "blocking" | "warning";
  readonly row: string | null;
  readonly message: string;
}

interface RowDiff {
  readonly row: string;
  readonly change: "unchanged" | "updated" | "added" | "carried-forward";
  readonly changedColumns: readonly string[];
  readonly before: string | null;
  readonly after: string;
}

interface RunningTotalsReconciliationInput {
  readonly scorecard: Pick<ReviewScorecard, "seats" | "rounds">;
  readonly previousDocument: string;
  readonly retired: readonly { readonly label: string; readonly reason: string }[];
  readonly targetPath: RunningTotalsContract["targetPath"];
}

interface ReconciledRows {
  readonly diff: readonly RowDiff[];
  readonly totals: RunningTotalsContract["totals"];
  readonly rowLabels: RunningTotalsContract["rowLabels"];
  readonly blockquoteCount: number;
  readonly previousRowCount: number;
  readonly problems: readonly ReconciliationProblem[];
}

function rowKey(label: string): string {
  const identity = parseReviewSeatId(label);
  if (identity?.kind === "reviewer" && (label.startsWith("review.") || label.startsWith("approach."))) return identity.scoreKey ?? label;
  return rowKeyOverrides.find(({ pattern }) => pattern.test(label))?.seatId ?? canonicalLegacySeat(label, "9999-12-31");
}

function ledgerLabel(seat: string): string | undefined {
  const direct = ledgerSeatLabels.get(seat);
  if (direct !== undefined) return direct;
  const baseName = BOT_SEAT_ID_PATTERN.exec(seat)?.groups?.baseName;
  if (baseName !== undefined) return ledgerSeatLabels.get(baseName);
  const parsed = parseReviewSeatId(seat);
  return parsed?.kind === "reviewer" && (seat.startsWith("review.") || seat.startsWith("approach.")) ? parsed.label ?? seat : undefined;
}

function groupLedgerSeats(scorecard: RunningTotalsReconciliationInput["scorecard"]): Map<string, LedgerSeatGroup> {
  const liveSeatIds = new Set(scorecard.rounds.flatMap((round) => round.seats.map(({ seat }) => seat)));
  const grouped = new Map<string, LedgerSeatGroup>();
  for (const seat of scorecard.seats) {
    const { contributingRows, provenanceOnlyRows } = seat.legacyHistory;
    if (provenanceOnlyRows > 0 && contributingRows === 0 && !liveSeatIds.has(seat.seat)) continue;
    const label = ledgerLabel(seat.seat);
    // IDs without a display label are already canonical, including distinct bot and CLI IDs.
    const key = directLedgerKeys.has(seat.seat) || label === undefined ? seat.seat : rowKey(label);
    const bucket = grouped.get(key);
    if (bucket === undefined) grouped.set(key, [seat]);
    else bucket.push(seat);
  }
  return grouped;
}

function lowerBoundHistory(seat: ReconciledSeatScorecard): boolean {
  const history = seat.legacyHistory;
  return history.attributionStatus === "lower-bound" || history.qualityStatus === "lower-bound"
    || history.reconciliation?.status === "recorded-gap";
}

function summarizeSeats(seats: readonly ReconciledSeatScorecard[]) {
  const totals = { reviews: 0, hits: 0, misses: 0, falsePositives: 0, hallucinations: 0, unreachable: 0 };
  let pricedRounds = 0;
  let unmeteredRounds = 0;
  let knownCost = 0;
  let notScored = 0;
  let attributionLowerBound = false;
  let qualityLowerBound = false;
  let preserveTotals = false;
  let comparable = false;
  for (const seat of seats) {
    totals.reviews += seat.reviewedRounds;
    totals.hits += seat.hits;
    totals.misses += seat.misses;
    totals.falsePositives += seat.falsePositives;
    totals.hallucinations += seat.hallucinations;
    totals.unreachable += seat.unavailableRounds;
    pricedRounds += seat.totalRounds - seat.unavailableRounds - seat.unmeteredCostRounds;
    unmeteredRounds += seat.unmeteredCostRounds;
    knownCost += seat.knownCostUsd;
    notScored += seat.noOutputRounds + seat.configErrorRounds + seat.harnessErrorRounds;
    attributionLowerBound ||= seat.legacyHistory.attributionStatus === "lower-bound";
    qualityLowerBound ||= seat.legacyHistory.qualityStatus === "lower-bound";
    preserveTotals ||= lowerBoundHistory(seat);
    comparable ||= seat.comparativeStatus === "comparable";
  }
  const flags = ["ledger"];
  if (attributionLowerBound) flags.push("lower-bound: attribution");
  if (qualityLowerBound) flags.push("lower-bound: quality");
  if (!comparable) flags.push("no-comparable-data");
  if (notScored > 0) flags.push(`not scored: ${notScored}`);

  let cost = pricedRounds <= 0 ? EMPTY_CELL : `$${knownCost.toFixed(2)}`;
  if (unmeteredRounds > 0) {
    cost = pricedRounds <= 0 ? `unpriced (${unmeteredRounds} rounds)` : `≥ ${cost} (${unmeteredRounds} unpriced)`;
  }
  return { totals, cost, flags: flags.join("; "), preserveTotals };
}

const totalColumns = Object.keys(COLUMN_LABELS) as (keyof RunningTotalsRow)[];

function reconcileTotals(
  row: ParsedRow,
  observed: RunningTotalsRow,
  preserveTotals: boolean,
  problems: ReconciliationProblem[],
): RunningTotalsRow {
  const totals = { ...observed };
  for (const column of totalColumns) {
    const previous = row.totals[column];
    const current = observed[column];
    if (previous === null || (current !== null && current >= previous)) continue;
    const decrease = current === null ? `would become unavailable from ${previous}` : `would fall from ${previous} to ${current}`;
    const policy = preserveTotals ? "the lower-bound ledger keeps the previous cumulative value" : "a total decreases only by explicit correction";
    problems.push({
      code: "TOTAL_WOULD_DECREASE", severity: preserveTotals ? "warning" : "blocking", row: row.label,
      message: `${COLUMN_LABELS[column]} ${decrease}; ${policy}`,
    });
    if (preserveTotals) totals[column] = previous;
  }
  return totals;
}

function renderRow(label: string, totals: RunningTotalsRow, cost: string, flags: string, notes: string): string {
  const counts = totalColumns.map((column) => totals[column] ?? EMPTY_CELL);
  return `| ${[label, ...counts, cost, flags, notes].join(" | ")} |`;
}

function indexPreviousRows(
  previous: readonly ParsedRow[],
  retired: ReadonlyMap<string, string>,
  problems: ReconciliationProblem[],
): Map<string, ParsedRow> {
  const byKey = new Map<string, ParsedRow>();
  for (const row of previous) {
    if (retired.has(row.label)) continue;
    const key = rowKey(row.label);
    const existing = byKey.get(key);
    if (existing === undefined) {
      byKey.set(key, row);
      continue;
    }
    problems.push({
      code: "AMBIGUOUS_ROW_KEY", severity: "blocking", row: row.label,
      message: `'${row.label}' and '${existing.label}' both resolve to seat key '${key}' and neither is `
        + "on the retirement list; a round cannot be attributed to one of them",
    });
  }
  return byKey;
}

function matchLedgerRow(
  key: string,
  seats: LedgerSeatGroup,
  previous: ParsedRow | undefined,
  publishedRetiredLabels: ReadonlySet<string>,
  problems: ReconciliationProblem[],
): { diff: RowDiff; totals: RunningTotalsRow } | undefined {
  const firstSeat = seats[0].seat;
  const label = previous?.label ?? ledgerLabel(firstSeat);
  if (label === undefined) {
    problems.push({
      code: "UNMAPPED_LEDGER_SEAT", severity: "blocking", row: null,
      message: `ledger seat '${firstSeat}' resolves to key '${key}', which matches no row and no roster entry`,
    });
    return undefined;
  }
  if (previous === undefined && publishedRetiredLabels.has(label)) {
    problems.push({
      code: "RETIRED_ROW_COLLISION", severity: "blocking", row: label,
      message: `Ledger seat '${firstSeat}' would overwrite retired row '${label}'. It needs a distinct row label.`,
    });
    return undefined;
  }
  const summary = summarizeSeats(seats);
  const totals = previous === undefined
    ? summary.totals : reconcileTotals(previous, summary.totals, summary.preserveTotals, problems);
  const rawLabel = previous?.rawLabel ?? label.replaceAll("|", "\\|");
  const after = renderRow(rawLabel, totals, summary.cost, summary.flags, previous?.rawNotes ?? "");
  if (previous === undefined) {
    problems.push({
      code: "NEW_ROW", severity: "warning", row: label,
      message: `'${label}' has ledger rounds but no row in the previous table`,
    });
    return { diff: { row: label, change: "added", changedColumns: [], before: null, after }, totals };
  }
  const changedColumns = totalColumns.filter((column) => previous.totals[column] !== totals[column])
    .map((column) => COLUMN_LABELS[column]);
  return {
    diff: { row: label, change: changedColumns.length === 0 ? "unchanged" : "updated", changedColumns, before: previous.raw, after },
    totals,
  };
}

function carryForwardRow(row: ParsedRow, reason: string | undefined, problems: ReconciliationProblem[]): RowDiff {
  problems.push({
    code: "MARKDOWN_ONLY_ROW", severity: "warning", row: row.label,
    message: reason === undefined
      ? `'${row.label}' has no ledger round feeding it \u2014 it is bot-appended, a closed seat, or a `
        + "superseded generation \u2014 and is carried through verbatim rather than deleted"
      : `'${row.label}' is retired (${reason}) and is carried through verbatim`,
  });
  const after = renderRow(row.rawLabel, row.totals, EMPTY_CELL, reason === undefined ? "markdown-only" : "retired", row.rawNotes);
  return { row: row.label, change: "carried-forward", changedColumns: [], before: row.raw, after };
}

/** Match the published table to ledger history and preserve commentary on rows that carry over. */
export function reconcileRunningTotalsRows(input: RunningTotalsReconciliationInput): ReconciledRows {
  const problems: ReconciliationProblem[] = [];
  const section = locateSection(input.previousDocument, RUNNING_TOTALS_HEADING);
  const lines = section?.lines.slice(section.start, section.end) ?? [];
  const { rows: previous, unparseable } = parseTotalsTable(lines);
  for (const line of unparseable) {
    problems.push({
      code: "UNPARSEABLE_ROW", severity: "blocking", row: null,
      message: `a row in the live table could not be read, so it cannot be carried forward or protected: ${line.trim()}`,
    });
  }
  if (previous.length === 0) {
    problems.push({
      code: "NO_PREVIOUS_TABLE", severity: "blocking", row: null,
      message: `no parseable '${RUNNING_TOTALS_HEADING}' table was found in ${input.targetPath}; `
        + "without it the expected row set would come from the same query as the emission",
    });
  }
  if (input.scorecard.seats.length === 0) {
    problems.push({
      code: "EMPTY_LEDGER", severity: "blocking", row: null,
      message: "the ledger returned no seats; an empty aggregate is a failure, not a total",
    });
  }
  const retired = new Map(input.retired.map(({ label, reason }) => [label, reason]));
  const previousLabels = new Set(previous.map(({ label }) => label));
  const publishedRetiredLabels = new Set([...retired.keys()].filter((label) => previousLabels.has(label)));
  for (const { label } of input.retired) {
    if (previousLabels.has(label)) continue;
    problems.push({
      code: "UNKNOWN_RETIREMENT", severity: "warning", row: label,
      message: `the retirement list names '${label}', which is not a row in the live table`,
    });
  }

  const diff: RowDiff[] = [];
  const totals = new Map<string, RunningTotalsRow>();
  const previousByKey = indexPreviousRows(previous, retired, problems);
  for (const [key, seats] of groupLedgerSeats(input.scorecard)) {
    const match = matchLedgerRow(key, seats, previousByKey.get(key), publishedRetiredLabels, problems);
    if (match === undefined) continue;
    diff.push(match.diff);
    totals.set(match.diff.row, match.totals);
  }
  for (const row of previous) {
    if (totals.has(row.label)) continue;
    diff.push(carryForwardRow(row, retired.get(row.label), problems));
    totals.set(row.label, row.totals);
  }
  return {
    diff,
    totals: Object.fromEntries(totals),
    rowLabels: diff.map(({ row }) => row),
    blockquoteCount: countBlockquotes(lines),
    previousRowCount: previous.length,
    problems: [
      ...problems.filter(({ severity }) => severity === "blocking"),
      ...problems.filter(({ severity }) => severity === "warning"),
    ],
  };
}

const CURRENT_SCORECARD_VOLUME = 7;
export const SCORECARD_LIVE_PATH = `_global/personal/agent-orchestration/pr-review-model-scorecard-v${CURRENT_SCORECARD_VOLUME}-analysis.md`;
const MINIMUM_SEAT_ROWS = 9;
const MAX_DIAGNOSTIC_PROBLEMS = 5;
const MAX_DIAGNOSTIC_MESSAGE_LENGTH = 300;
const TABLE_HEADER = [
  "| Source | Reviews scored | Hits | Misses | FP | Halluc | Unreachable | Cost | Data | Notes |",
  "|---|---|---|---|---|---|---|---|---|---|",
];

const seatChanges = [
  { before: "musespark-1.3-contributor", after: "musewonder-full-1.0",
    note: "CAI-2889, 2026-10-18: drydock uses Muse Wonder Full 1.0 instead of Muse Spark 1.3. Each has a separate scorecard row." },
  { before: "gemini-3.8-flash", after: "gemini-4-argon",
    note: "CAI-2894, 2026-10-19: drydock uses Gemini 4 Argon instead of Gemini 3.8 Flash. Each has a separate scorecard row." },
  { before: "gemini-4-argon", after: "gemini-4-carbon",
    note: "2026-11-11: drydock uses Gemini 4 Carbon instead of Gemini 4 Argon. Each has a separate scorecard row." },
  { before: "musewonder-full-1.0", after: "musewonder-1.0",
    note: "CAI-2924, 2026-10-19: drydock uses Muse Wonder 1.0 instead of Muse Wonder Full 1.0. Each has a separate scorecard row." },
];

function boundDiagnosticMessage(message: string): string {
  if (message.length <= MAX_DIAGNOSTIC_MESSAGE_LENGTH) return message;
  let prefixLength = MAX_DIAGNOSTIC_MESSAGE_LENGTH - "... [0 characters omitted]".length;
  for (;;) {
    const suffix = `... [${message.length - prefixLength} characters omitted]`;
    const nextPrefixLength = MAX_DIAGNOSTIC_MESSAGE_LENGTH - suffix.length;
    if (nextPrefixLength === prefixLength) return `${message.slice(0, prefixLength)}${suffix}`;
    prefixLength = nextPrefixLength;
  }
}

interface RunningTotalsDiagnostic {
  readonly status: "ready" | "refused";
  readonly reason: ReconciliationProblem | null;
  readonly blocking: readonly ReconciliationProblem[];
  readonly warnings: readonly ReconciliationProblem[];
  readonly truncated: { readonly blocking: number; readonly warnings: number };
}

function buildDiagnostic(blocking: readonly ReconciliationProblem[], warnings: readonly ReconciliationProblem[]): RunningTotalsDiagnostic {
  const summarize = (problems: readonly ReconciliationProblem[]) => problems.slice(0, MAX_DIAGNOSTIC_PROBLEMS)
    .map((problem) => ({ ...problem, message: boundDiagnosticMessage(problem.message) }));
  const firstBlocking = summarize(blocking);
  return {
    status: blocking.length === 0 ? "ready" : "refused",
    reason: firstBlocking[0] ?? null,
    blocking: firstBlocking,
    warnings: summarize(warnings),
    truncated: {
      blocking: Math.max(0, blocking.length - MAX_DIAGNOSTIC_PROBLEMS),
      warnings: Math.max(0, warnings.length - MAX_DIAGNOSTIC_PROBLEMS),
    },
  };
}

export interface RunningTotalsPlan {
  readonly ok: boolean;
  readonly diagnostic: RunningTotalsDiagnostic;
  readonly problems: readonly ReconciliationProblem[];
  readonly markdown: string;
  readonly contract: RunningTotalsContract;
  readonly diff: readonly RowDiff[];
}

type PlanInput = Omit<RunningTotalsReconciliationInput, "scorecard" | "targetPath">
  & { readonly scorecard: ReviewScorecard; readonly targetPath?: string };

export function planRunningTotals({ targetPath = SCORECARD_LIVE_PATH, previousDocument, retired, scorecard }: PlanInput): RunningTotalsPlan {
  const { diff, totals, rowLabels, blockquoteCount, previousRowCount, problems } =
    reconcileRunningTotalsRows({ targetPath, previousDocument, retired, scorecard });
  const ledgerProblems = [...problems];
  const volume = /(?:^|\/)pr-review-model-scorecard-v(\d+)-analysis\.md$/u.exec(targetPath)?.[1];
  const declaredVolume = volume === undefined ? null : Number.parseInt(volume, 10);
  if (declaredVolume !== CURRENT_SCORECARD_VOLUME) {
    ledgerProblems.unshift({ code: "STALE_LIVE_PATH", severity: "blocking", row: null,
      message: `${targetPath} names ${declaredVolume === null ? "an unknown volume" : `volume ${declaredVolume}`}, ` +
        `but the current live scorecard is volume ${CURRENT_SCORECARD_VOLUME}` });
  }
  const floor = Math.max(previousRowCount, MINIMUM_SEAT_ROWS);
  if (rowLabels.length < floor) {
    ledgerProblems.push({ code: "BELOW_FLOOR", severity: "blocking", row: null,
      message: `${rowLabels.length} row(s) planned, below the independent floor of ${floor}` });
  }
  const blocking = ledgerProblems.filter(({ severity }) => severity === "blocking");
  const warnings = ledgerProblems.filter(({ severity }) => severity === "warning");
  const seatIds = new Set(scorecard.seats.map(({ seat }) => seat));
  const markdown = [
    REGION_BEGIN,
    "",
    `**Generated from the review ledger (\`review_scorecard_markdown\`). Ledger status: ${scorecard.status}.**`,
    "",
    ...TABLE_HEADER,
    ...diff.map(({ after }) => after),
    "",
    REGION_END,
    "",
    ...seatChanges.flatMap(({ before, after, note }) => seatIds.has(before) && seatIds.has(after) ? [note, ""] : []),
    renderPerSeatDrift(scorecard),
    "",
    renderSeatOverlap(scorecard),
    "",
    renderCostPerFinding(scorecard),
  ].join("\n");

  return {
    ok: blocking.length === 0,
    diagnostic: buildDiagnostic(blocking, warnings),
    problems: [...blocking, ...warnings],
    markdown,
    contract: { targetPath, rowLabels, blockquoteCount, totals, floor },
    diff,
  };
}
