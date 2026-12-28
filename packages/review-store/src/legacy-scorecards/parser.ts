import {createHash} from "node:crypto";

import {canonicalReviewSeatId} from "../round/payload.ts";

export const LEGACY_SCORECARD_PATHS = [
  "_global/personal/agent-orchestration/pr-review-model-scorecard-analysis.md",
  "_global/personal/agent-orchestration/pr-review-model-scorecard-v2-analysis.md",
  "_global/personal/agent-orchestration/pr-review-model-scorecard-v3-analysis.md",
  "_global/personal/agent-orchestration/pr-review-model-scorecard-v4-analysis.md",
  "_global/personal/agent-orchestration/pr-review-model-scorecard-v5-analysis.md",
  "_global/personal/agent-orchestration/pr-review-model-scorecard-v6-analysis.md",
] as const;

type LegacyCorroborationState = "corroborated" | "unique" | "unknown";
type LegacyExtractionConfidence = "explicit" | "mixed" | "absent";
type LegacyOutcomeStatus =
  | "reviewed"
  | "unavailable"
  | "no_output"
  | "config_error"
  | "harness_error"
  | "unknown";
type LegacyCostStatus = "known" | "unmetered" | "unknown";

export interface LegacyScorecardSource {
  readonly path: string;
  readonly content: string;
}

interface LegacyUsage {
  readonly inputTokens: number | null;
  readonly cachedInputTokens: number | null;
  readonly outputTokens: number | null;
  readonly apiCalls: number | null;
  readonly mode: string;
  readonly pool: string;
}

interface LegacyReviewRow {
  readonly rowKey: string;
  readonly logicalKey: string;
  readonly ordinal: number;
  readonly fingerprint: string;
  readonly sourcePath: string;
  readonly sourceLine: number;
  readonly date: string;
  readonly prLabel: string;
  readonly correlationId: string | null;
  readonly repo: string;
  readonly sourceLabel: string;
  readonly seat: string;
  readonly outcomeStatus: LegacyOutcomeStatus;
  readonly hits: number | null;
  readonly misses: number | null;
  readonly falsePositives: number | null;
  readonly hallucinations: number | null;
  readonly unreachable: boolean | null;
  readonly notes: string;
  readonly corroborationState: LegacyCorroborationState;
  readonly extractionConfidence: LegacyExtractionConfidence;
  readonly extractionReason: string;
  readonly provenanceOnly: boolean;
  readonly countsAsReview: boolean;
  readonly countsTowardTotals: boolean;
  readonly costStatus: LegacyCostStatus;
  readonly costUsd: number | null;
  readonly usage: LegacyUsage | null;
}

interface LegacyDeclaredTotal {
  readonly sourcePath: string;
  readonly sourceLabel: string;
  readonly seat: string;
  readonly reviews: number;
  readonly hits: number;
  readonly misses: number | null;
  readonly falsePositives: number;
  readonly hallucinations: number;
  readonly unreachable: number;
}

interface LegacyBackfillProblem {
  readonly code:
    | "DUPLICATE_NOTE_DRIFT"
    | "DUPLICATE_METRIC_CONFLICT"
    | "DUPLICATE_SOURCE_VOLUME"
    | "UNRECOGNIZED_SOURCE_VOLUME"
    | "AMBIGUOUS_ROUND_IDENTITY"
    | "AMBIGUOUS_COST"
    | "COST_CONFLICT"
    | "UNMATCHED_COST"
    | "NO_SCORECARD_ROWS"
    | "NO_DECLARED_TOTALS"
    | "DUPLICATE_DECLARED_TOTAL";
  readonly severity: "warning" | "error";
  readonly sourcePath: string;
  readonly sourceLine: number | null;
  readonly message: string;
}
import type {LegacyReconciliation} from "./reconciliation.ts";


export interface LegacyBackfillBatch {
  readonly basisVolume: number | null;
  readonly sources: readonly {
    readonly path: string;
    readonly volume: number | null;
    readonly contentSha256: string;
    readonly parsedRows: number;
  }[];
  readonly rows: readonly LegacyReviewRow[];
  readonly declaredTotals: readonly LegacyDeclaredTotal[];
  readonly reconciliation: readonly LegacyReconciliation[];
  readonly problems: readonly LegacyBackfillProblem[];
}

interface MarkdownRow {
  readonly cells: readonly string[];
  readonly line: number;
}

interface ParsedCostRow {
  readonly sourcePath: string;
  readonly sourceLine: number;
  readonly date: string;
  readonly prLabel: string;
  readonly seat: string;
  readonly occurrence: number;
  readonly costStatus: LegacyCostStatus;
  readonly costUsd: number | null;
  readonly usage: LegacyUsage;
}

interface MutableLegacyReviewRow {
  rowKey: string;
  logicalKey: string;
  occurrence: number;
  fingerprint: string;
  sourcePath: string;
  sourceLine: number;
  date: string;
  prLabel: string;
  correlationId: string | null;
  repo: string;
  sourceLabel: string;
  seat: string;
  outcomeStatus: LegacyOutcomeStatus;
  hits: number | null;
  misses: number | null;
  falsePositives: number | null;
  hallucinations: number | null;
  unreachable: boolean | null;
  notes: string;
  corroborationState: LegacyCorroborationState;
  extractionConfidence: LegacyExtractionConfidence;
  extractionReason: string;
  provenanceOnly: boolean;
  countsAsReview: boolean;
  countsTowardTotals: boolean;
  costStatus: LegacyCostStatus;
  costUsd: number | null;
  usage: LegacyUsage | null;
}

const SCORECARD_COLUMN_COUNT = 10;
const TOTALS_COLUMN_COUNT = 8;
const EXTENDED_TOTALS_COLUMN_COUNT = 10;
const COST_COLUMN_COUNT = 10;
const GLM_RESET_DATE = "2026-07-13";
const CODEX_TERRA_START = "2026-07-09";
const CODEX_SOL_START = "2026-07-11";
const CODEX_ASTRA_START = "2026-09-16";
const CODEX_SOL_6_1_START = "2026-10-01";
const CODEX_SOL_6_2_START = "2026-11-17";
// Legacy scorecards are frozen archives, so an undated running total belongs to a generation they
// could record. A far-future date would hand those totals to whichever model is newest.
const UNDATED_TOTAL_DATE = "2026-09-30";
const LEGACY_SEAT_ALIASES: readonly {readonly pattern: RegExp; readonly seat: string}[] = [
  {pattern: /^\u2014 \(harness\)$/, seat: "legacy:harness-summary"},
  {pattern: /^\u2014 \(not scored\)$/, seat: "legacy:not-scored-summary"},
  {pattern: /conventions/, seat: "conventions:adherence"},
  {pattern: /codex.*generator/, seat: "codex:generator"},
  {pattern: /claude.*(?:gen|generator)/, seat: "claude:generator"},
  {pattern: /gpt-5\.5/, seat: "codex:gpt-5.5"},
  {pattern: /gpt-5\.6-terra/, seat: "codex:gpt-5.6-terra"},
  // Above the exec-review pattern, whose label also names the model since gpt-6.1-sol.
  {pattern: /gpt-6\.2-sol/, seat: "codex-gpt-6.2-sol"},
  {pattern: /gpt-6\.1-terra/, seat: "codex-gpt-6.1-terra"},
  {pattern: /gpt-6\.1-sol/, seat: "codex-gpt-6.1-sol"},
  {pattern: /codex.*exec review/, seat: "codex-exec-review"},
  {pattern: /gpt-6-astra/, seat: "codex:gpt-6-astra"},
  {pattern: /gpt-5\.6-sol/, seat: "codex:gpt-5.6-sol"},
  {pattern: /fable 5/, seat: "fable-5"},
  {pattern: /sonnet 5/, seat: "sonnet-5"},
  // The gateway deployment is its own seat, so its label must match before the model's historical
  // patterns; the lookup is a first-match `.find`.
  // Match the dated checkpoint first so old V4.1 totals keep their original identity.
  {pattern: /deepseek v4\.1 flash 1017.*gateway/i, seat: "deepseek-v4.1-1017-gw"},
  {pattern: /deepseek v4\.1 flash.*gateway/i, seat: "deepseek-v4.1-gw"},
  {pattern: /deepseek v4 flash 0731.*gateway/i, seat: "deepseek-gw"},
  // The parenthetical model ID must match before applying the historical generic fallback.
  {pattern: /deepseek v4 flash(?: 0731|.*deepseek-v4-flash-0731)/i, seat: "deepseek-v4-flash-0731"},
  // Historical rows without a model generation continue to use the legacy seat identity.
  {pattern: /deepseek/, seat: "deepseek"},
  {pattern: /gemini[- ]?4[- ]neon \(agy\)/i, seat: "neon-agy"},
  {pattern: /gemini[- ]?4[- ]hydrogen \(agy\)/i, seat: "hydrogen-agy"},
  {pattern: /gemini[- ]?4[- ]carbon/i, seat: "gemini-4-carbon"},
  {pattern: /gemini[- ]?4[- ]argon/i, seat: "gemini-4-argon"},
  {pattern: /gemini[- ]?3\.8[- ]flash/i, seat: "gemini-3.8-flash"},
  {pattern: /gemini/, seat: "gemini"},
  // Same split as Muse Spark below, and the same ordering rule: the lookup is a first-match `.find`, so
  // each rotation's pattern sits ABOVE its predecessor's and the unversioned fallback stays last. Rows
  // say "grok-4.7" since 2026-09-21 and "grok-4.6" since 2026-08-12; a bare "Grok" with no version
  // predates both and is 4.5. Collapsing any two of these merges distinct models' running totals.
  {pattern: /grok 4\.7.*gateway/, seat: "grok-4.7-gw"},
  {pattern: /grok.*4\.7/, seat: "grok-4.7"},
  {pattern: /grok.*4\.6/, seat: "grok-4.6"},
  {pattern: /grok/, seat: "grok-4.5"},
  // Order is load-bearing: the lookup is a `.find`, so the MOST SPECIFIC pattern must come first.
  // Rows predating the 2026-08-06 bump say "Muse Spark" or "Muse Spark 1.1" and must keep resolving to
  // the 1.1 seat; rows since the 2026-08-08 tier move say "contributor tier" and must resolve to the
  // contributor seat. Collapsing any two of these into one id merges distinct models' running totals,
  // the exact split the scorecard's find-or-create rule exists to preserve. The tier line is not a
  // billing footnote: the contributor tier is a different model id on a different rate with different
  // data terms, so its rounds are no more mergeable with standard-tier ones than 1.2's are with 1.1's.
  // Keep contributor history separate from the voided seat.
  {
    pattern: /muse spark 1\.2.*contributor/,
    seat: canonicalReviewSeatId("muse-spark-1.2-contributor"),
  },
  {pattern: /muse wonder full 1\.0/, seat: "musewonder-full-1.0"},
  {pattern: /muse wonder 1\.0\b/, seat: "musewonder-1.0"},
  {pattern: /muse spark 1\.3.*contributor/, seat: "musespark-1.3-contributor"},
  {pattern: /muse spark 1\.2/, seat: "muse-spark-1.2"},
  {pattern: /muse spark/, seat: "muse-spark-1.1"},
  {pattern: /minimax/, seat: "minimax-m3"},
  {pattern: /kimi k3.*gateway/, seat: "kimik3-gw"},
  {pattern: /ember-1.*gateway/, seat: "ember1-gw"},
  {pattern: /qwen 3\.8.*gateway/, seat: "qwen3.8-gw"},
  {pattern: /kimi k3.*native moonshot/, seat: "kimi-k3:native-moonshot"},
  {pattern: /kimi k3/, seat: "kimi-k3"},
  {pattern: /kimi.*k2\.7|k2\.7.*kimi/, seat: "kimi-k2.7-code"},
  {pattern: /devin/, seat: canonicalReviewSeatId("devin")},
  {pattern: /coderabbit/, seat: canonicalReviewSeatId("coderabbit:bot")},
  {pattern: /cursor/, seat: canonicalReviewSeatId("cursor:bot")},
  {pattern: /greptile/, seat: canonicalReviewSeatId("greptile:bot")},
  {pattern: /cubic cli/, seat: "cubic:cli"},
  {pattern: /cubic/, seat: canonicalReviewSeatId("cubic:bot")},
  {pattern: /aikido/, seat: canonicalReviewSeatId("aikido:bot")},
];

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function stripMarkdown(value: string): string {
  return value
    .replaceAll("**", "")
    .replaceAll("__", "")
    .replace(/^`|`$/g, "")
    .replaceAll("\\|", "|")
    .trim();
}

/** Splits a scorecard row while preserving escaped pipes. */
function splitMarkdownRow(line: string): string[] {
  const cells: string[] = [];
  let cell = "";
  let escaped = false;
  for (const character of line.trim()) {
    if (escaped) {
      cell += character === "|" ? "\\|" : `\\${character}`;
      escaped = false;
      continue;
    }
    if (character === "\\") {
      escaped = true;
      continue;
    }
    if (character === "|") {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += character;
  }
  cells.push(cell.trim());
  if (cells[0] === "") cells.shift();
  if (cells.at(-1) === "") cells.pop();
  return cells.map(stripMarkdown);
}

function sectionRows(content: string, heading: string): MarkdownRow[] {
  const lines = content.split(/\r?\n/);
  const headingIndex = lines.findIndex((line) => line.trim() === `## ${heading}`);
  if (headingIndex < 0) return [];
  const rows: MarkdownRow[] = [];
  for (let lineIndex = headingIndex + 1; lineIndex < lines.length; lineIndex += 1) {
    const line = lines[lineIndex] ?? "";
    if (/^##\s+/.test(line.trim())) break;
    if (!line.trim().startsWith("|")) continue;
    rows.push({cells: splitMarkdownRow(line), line: lineIndex + 1});
  }
  return rows;
}

function parseInteger(value: string): number | null {
  const normalized = stripMarkdown(value).replaceAll(",", "");
  if (normalized === "" || normalized === "\u2014" || normalized === "-") return null;
  if (!/^-?\d+$/.test(normalized)) return null;
  return Number.parseInt(normalized, 10);
}

function parseMoney(value: string): {status: LegacyCostStatus; amount: number | null} {
  const normalized = stripMarkdown(value).toLowerCase();
  if (normalized === "unmetered") return {status: "unmetered", amount: null};
  const match = /^\$(\d+(?:\.\d+)?)$/.exec(normalized);
  if (match?.[1] !== undefined) return {status: "known", amount: Number.parseFloat(match[1])};
  return {status: "unknown", amount: null};
}

function normalizedSourceLabel(sourceLabel: string): string {
  return sourceLabel.replace(/\s+[\u2014-]\s+correction.*$/i, "").trim();
}

function isCorrection(sourceLabel: string, notes: string): boolean {
  return (
    /\bcorrection\b/i.test(sourceLabel) ||
    /\bcorrection\b|\bcorrects?\b|\bsupersedes?\b/i.test(notes)
  );
}

function isProvenanceOnlySeat(seat: string): boolean {
  return (
    seat === "glm-5.2:pre-reset" ||
    seat === "conventions:adherence" ||
    seat.startsWith("legacy:")
  );
}

export function canonicalLegacySeat(sourceLabel: string, date: string): string {
  const normalized = normalizedSourceLabel(stripMarkdown(sourceLabel)).toLowerCase();
  if (normalized === "codex") {
    if (date >= CODEX_SOL_6_2_START) return "codex-gpt-6.2-sol";
    if (date >= CODEX_SOL_6_1_START) return "codex-gpt-6.1-sol";
    if (date >= CODEX_ASTRA_START) return "codex:gpt-6-astra";
    if (date >= CODEX_SOL_START) return "codex:gpt-5.6-sol";
    if (date >= CODEX_TERRA_START) return "codex:gpt-5.6-terra";
    return "codex:gpt-5.5";
  }
  // Ahead of the 5.2 branch: the gateway seat spans both model generations, and the reset keys below
  // describe OpenRouter's 5.2 history alone.
  if (/glm-5\.[23] \(gateway\b/.test(normalized)) return "glm-gw";
  if (normalized.includes("glm-5.2")) {
    return date >= GLM_RESET_DATE || normalized.includes("since reset")
      ? "glm-5.2:openrouter:post-reset"
      : "glm-5.2:pre-reset";
  }
  const canonicalSeatId = canonicalReviewSeatId(normalized);
  if (canonicalSeatId !== normalized) return canonicalSeatId;
  const alias = LEGACY_SEAT_ALIASES.find((candidate) => candidate.pattern.test(normalized));
  if (alias !== undefined) return alias.seat;
  return normalized
    .replace(/[^a-z0-9.-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

function correlationId(prLabel: string): string | null {
  const normalized = stripMarkdown(prLabel);
  const exactNumber = /^#?(\d+)(?:\b|[- (])/.exec(normalized);
  if (exactNumber?.[1] !== undefined) return `pr:${exactNumber[1]}`;
  const repoNumber = /^[a-z0-9._-]+#(\d+)(?:\b|[- (])/i.exec(normalized);
  return repoNumber?.[1] === undefined ? null : `pr:${repoNumber[1]}`;
}

interface ParsedPrLabel {
  readonly normalized: string;
  readonly number: string | null;
  readonly repo: string | null;
}

function parsePrLabel(prLabel: string): ParsedPrLabel {
  const normalized = stripMarkdown(prLabel);
  const repoNumber = /^([a-z0-9._-]+)#(\d+)(?:\b|[- (])/i.exec(normalized);
  if (repoNumber?.[1] !== undefined && repoNumber[2] !== undefined) {
    return {normalized, number: repoNumber[2], repo: repoNumber[1]};
  }
  const number = /^#?(\d+)(?:\b|[- (])/.exec(normalized)?.[1] ?? null;
  return {normalized, number, repo: null};
}

function attributionOf(notes: string): {
  state: LegacyCorroborationState;
  confidence: LegacyExtractionConfidence;
  reason: string;
} {
  const normalized = notes.toLowerCase();
  const unique =
    /\bsole (?:finder|catch|hit|first-mover|primary)\b/.test(normalized) ||
    /\bsolo[- ](?:caught|catch|finder|primary)\b/.test(normalized) ||
    /\bonly (?:seat|source|model|critic|reviewer) to\b/.test(normalized) ||
    /\b[a-z0-9.-]+-only\b/.test(normalized) ||
    /\bunique(?:ly)? (?:caught|found|isolated|hit|finder)\b/.test(normalized);
  const corroborated = /\bcorroborat(?:e|es|ed|ing|ion)\b/.test(normalized);
  if (unique && corroborated) {
    return {
      state: "unknown",
      confidence: "mixed",
      reason: "notes contain both unique and corroborated attribution; row-level counts cannot separate them",
    };
  }
  if (unique) return {state: "unique", confidence: "explicit", reason: "notes explicitly mark a sole/unique catch"};
  if (corroborated) {
    return {
      state: "corroborated",
      confidence: "explicit",
      reason: "notes explicitly use corroboration language",
    };
  }
  return {state: "unknown", confidence: "absent", reason: "notes contain no explicit attribution language"};
}

function outcomeOf(
  notes: string,
  unreachable: boolean | null,
  metrics: readonly (number | null)[],
): LegacyOutcomeStatus {
  const normalized = notes.toLowerCase();
  if (unreachable === true || /\bunavailable\b/.test(normalized)) return "unavailable";
  if (/\bconfig[_ -]error\b/.test(normalized)) return "config_error";
  if (/\bno[_ -]output\b/.test(normalized)) return "no_output";
  if (/\bpartial\s*\(harness\b/.test(normalized)) return "harness_error";
  if (/\bnot scored\b/.test(normalized) && /\bharness\b/.test(normalized)) return "harness_error";
  if (
    metrics.every((metric) => metric === null) &&
    /\bpending\b|\bnot captured\b|\bnot separately attributable\b/.test(normalized)
  ) {
    return "unknown";
  }
  return metrics.some((metric) => metric !== null) ? "reviewed" : "unknown";
}

function scoreFingerprint(
  row: Omit<MutableLegacyReviewRow, "rowKey" | "logicalKey" | "occurrence" | "fingerprint">,
): string {
  return sha256(
    JSON.stringify({
      date: row.date,
      prLabel: row.prLabel,
      repo: row.repo,
      seat: row.seat,
      outcomeStatus: row.outcomeStatus,
      hits: row.hits,
      misses: row.misses,
      falsePositives: row.falsePositives,
      hallucinations: row.hallucinations,
      unreachable: row.unreachable,
      provenanceOnly: row.provenanceOnly,
      countsTowardTotals: row.countsTowardTotals,
    }),
  );
}

function parseScorecardRows(source: LegacyScorecardSource): MutableLegacyReviewRow[] {
  const rows: MutableLegacyReviewRow[] = [];
  const occurrenceByBaseKey = new Map<string, number>();
  for (const markdownRow of sectionRows(source.content, "Scorecard")) {
    if (markdownRow.cells.length !== SCORECARD_COLUMN_COUNT) continue;
    const [date, prLabel, repo, sourceLabel, hitsCell, missesCell, falsePositiveCell, hallucinationCell, unreachableCell, notes] =
      markdownRow.cells;
    if (
      date === undefined ||
      prLabel === undefined ||
      repo === undefined ||
      sourceLabel === undefined ||
      hitsCell === undefined ||
      missesCell === undefined ||
      falsePositiveCell === undefined ||
      hallucinationCell === undefined ||
      unreachableCell === undefined ||
      notes === undefined ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date)
    ) {
      continue;
    }

    const hits = parseInteger(hitsCell);
    const misses = parseInteger(missesCell);
    const falsePositives = parseInteger(falsePositiveCell);
    const hallucinations = parseInteger(hallucinationCell);
    const normalizedUnreachable = unreachableCell.toLowerCase();
    const unreachable =
      normalizedUnreachable === "yes" ? true : normalizedUnreachable === "no" ? false : null;
    const seat = canonicalLegacySeat(sourceLabel, date);
    const outcomeStatus = outcomeOf(notes, unreachable, [hits, misses, falsePositives, hallucinations]);
    const attribution = attributionOf(notes);
    const provenanceOnly = isProvenanceOnlySeat(seat);
    const correction = isCorrection(sourceLabel, notes);
    const countsTowardTotals =
      !provenanceOnly &&
      outcomeStatus !== "harness_error" &&
      outcomeStatus !== "no_output" &&
      outcomeStatus !== "config_error" &&
      outcomeStatus !== "unavailable" &&
      outcomeStatus !== "unknown";
    const countsAsReview = countsTowardTotals && outcomeStatus === "reviewed" && !correction;
    const baseKey = JSON.stringify([date, prLabel, repo, seat]);
    const occurrence = occurrenceByBaseKey.get(baseKey) ?? 0;
    occurrenceByBaseKey.set(baseKey, occurrence + 1);
    const logicalKey = JSON.stringify([date, prLabel, repo, seat, occurrence]);
    const rowWithoutIdentity = {
      sourcePath: source.path,
      sourceLine: markdownRow.line,
      date,
      prLabel,
      correlationId: correlationId(prLabel),
      repo,
      sourceLabel,
      seat,
      outcomeStatus,
      hits,
      misses,
      falsePositives,
      hallucinations,
      unreachable,
      notes,
      corroborationState: attribution.state,
      extractionConfidence: attribution.confidence,
      extractionReason: attribution.reason,
      provenanceOnly,
      countsAsReview,
      countsTowardTotals,
      costStatus: "unknown" as const,
      costUsd: null,
      usage: null,
    };
    const fingerprint = scoreFingerprint(rowWithoutIdentity);
    rows.push({
      rowKey: sha256(logicalKey),
      logicalKey,
      occurrence,
      fingerprint,
      ...rowWithoutIdentity,
    });
  }
  return rows;
}

function parseCostRows(source: LegacyScorecardSource): ParsedCostRow[] {
  const rows: ParsedCostRow[] = [];
  const occurrenceByBaseKey = new Map<string, number>();
  for (const markdownRow of sectionRows(source.content, "Cost")) {
    if (markdownRow.cells.length !== COST_COLUMN_COUNT) continue;
    const [date, prLabel, sourceLabel, mode, inputCell, cachedCell, outputCell, callsCell, costCell, pool] =
      markdownRow.cells;
    if (
      date === undefined ||
      prLabel === undefined ||
      sourceLabel === undefined ||
      mode === undefined ||
      inputCell === undefined ||
      cachedCell === undefined ||
      outputCell === undefined ||
      callsCell === undefined ||
      costCell === undefined ||
      pool === undefined ||
      !/^\d{4}-\d{2}-\d{2}$/.test(date)
    ) {
      continue;
    }
    const cost = parseMoney(costCell);
    const seat = canonicalLegacySeat(sourceLabel, date);
    const normalizedPrLabel = stripMarkdown(prLabel);
    const baseKey = JSON.stringify([date, normalizedPrLabel, seat]);
    const occurrence = occurrenceByBaseKey.get(baseKey) ?? 0;
    occurrenceByBaseKey.set(baseKey, occurrence + 1);
    rows.push({
      sourcePath: source.path,
      sourceLine: markdownRow.line,
      date,
      prLabel,
      seat,
      occurrence,
      costStatus: cost.status,
      costUsd: cost.amount,
      usage: {
        inputTokens: parseInteger(inputCell),
        cachedInputTokens: parseInteger(cachedCell),
        outputTokens: parseInteger(outputCell),
        apiCalls: parseInteger(callsCell),
        mode,
        pool,
      },
    });
  }
  return rows;
}

export function sourceVolume(path: string): number | null {
  const versionMatch = /-v(\d+)-/.exec(path);
  if (versionMatch?.[1] !== undefined) {
    const volume = Number.parseInt(versionMatch[1], 10);
    return Number.isSafeInteger(volume) && volume > 0 ? volume : null;
  }
  return path.includes("-v") ? null : 1;
}

function volumeForOrdering(path: string): number {
  return sourceVolume(path) ?? Number.MAX_SAFE_INTEGER;
}

function parseDeclaredTotals(source: LegacyScorecardSource): LegacyDeclaredTotal[] {
  const totals: LegacyDeclaredTotal[] = [];
  for (const markdownRow of sectionRows(source.content, "Running totals")) {
    if (
      markdownRow.cells.length !== TOTALS_COLUMN_COUNT &&
      markdownRow.cells.length !== EXTENDED_TOTALS_COLUMN_COUNT
    ) {
      continue;
    }
    const [sourceLabel, reviewsCell, hitsCell, missesCell, falsePositiveCell, hallucinationCell, unreachableCell] =
      markdownRow.cells;
    if (
      sourceLabel === undefined ||
      reviewsCell === undefined ||
      hitsCell === undefined ||
      missesCell === undefined ||
      falsePositiveCell === undefined ||
      hallucinationCell === undefined ||
      unreachableCell === undefined
    ) {
      continue;
    }
    const reviews = parseInteger(reviewsCell);
    const hits = parseInteger(hitsCell);
    const falsePositives = parseInteger(falsePositiveCell);
    const hallucinations = parseInteger(hallucinationCell);
    const unreachable = parseInteger(unreachableCell);
    if (
      reviews === null ||
      hits === null ||
      falsePositives === null ||
      hallucinations === null ||
      unreachable === null
    ) {
      continue;
    }
    totals.push({
      sourcePath: source.path,
      sourceLabel,
      seat: canonicalLegacySeat(sourceLabel, UNDATED_TOTAL_DATE),
      reviews,
      hits,
      misses: parseInteger(missesCell),
      falsePositives,
      hallucinations,
      unreachable,
    });
  }
  return totals;
}

function duplicateDeclaredTotalProblems(totals: readonly LegacyDeclaredTotal[]): LegacyBackfillProblem[] {
  const totalsByIdentity = new Map<string, LegacyDeclaredTotal[]>();
  for (const total of totals) {
    const identity = JSON.stringify([total.sourcePath, total.seat]);
    const matchingTotals = totalsByIdentity.get(identity) ?? [];
    matchingTotals.push(total);
    totalsByIdentity.set(identity, matchingTotals);
  }
  return [...totalsByIdentity.values()]
    .filter((matchingTotals) => matchingTotals.length > 1)
    .map((matchingTotals) => {
      const firstTotal = matchingTotals[0];
      if (firstTotal === undefined) throw new Error("duplicate declared-total group is empty");
      const sourceLabels = matchingTotals.map((total) => `"${total.sourceLabel}"`).join(", ");
      return {
        code: "DUPLICATE_DECLARED_TOTAL" as const,
        severity: "error" as const,
        sourcePath: firstTotal.sourcePath,
        sourceLine: null,
        message: `declared-total source labels ${sourceLabels} collapse to seat id "${firstTotal.seat}"`,
      };
    });
}

function baseKeyOf(row: MutableLegacyReviewRow): string {
  return JSON.stringify([row.date, row.prLabel, row.repo, row.seat]);
}

function replaceSelectedRow(
  selected: Map<string, MutableLegacyReviewRow>,
  selectedKey: string,
  existing: MutableLegacyReviewRow,
  replacement: MutableLegacyReviewRow,
): void {
  selected.set(selectedKey, {
    ...replacement,
    rowKey: existing.rowKey,
    logicalKey: existing.logicalKey,
    occurrence: existing.occurrence,
  });
}

interface RowAlignment {
  readonly pairs: readonly {readonly leftIndex: number; readonly rightIndex: number}[];
  readonly leftUnpaired: readonly number[];
  readonly rightUnpaired: readonly number[];
  readonly ambiguous: boolean;
}

function sourceRowIdentity(row: MutableLegacyReviewRow): string {
  return `${row.sourcePath}\u0000${row.logicalKey}`;
}

function addRowsToSelection(
  selected: Map<string, MutableLegacyReviewRow>,
  selectedKeyBySourceRow: Map<string, string>,
  rows: readonly MutableLegacyReviewRow[],
): void {
  for (const row of rows) {
    const selectedKey = sourceRowIdentity(row);
    selected.set(selectedKey, row);
    selectedKeyBySourceRow.set(sourceRowIdentity(row), selectedKey);
  }
}

function rowsByBaseKey(rows: readonly MutableLegacyReviewRow[]): Map<string, MutableLegacyReviewRow[]> {
  const groups = new Map<string, MutableLegacyReviewRow[]>();
  for (const row of rows) {
    const group = groups.get(baseKeyOf(row));
    if (group === undefined) {
      groups.set(baseKeyOf(row), [row]);
    } else {
      group.push(row);
    }
  }
  return groups;
}

function isPendingPredecessor(row: MutableLegacyReviewRow): boolean {
  return (
    (row.outcomeStatus === "unknown" || row.outcomeStatus === "no_output") &&
    /\bpending\b/i.test(row.notes)
  );
}

function countFingerprints(rows: readonly MutableLegacyReviewRow[]): Map<string, number> {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(row.fingerprint, (counts.get(row.fingerprint) ?? 0) + 1);
  return counts;
}

function alignAdjacentRows(
  leftRows: readonly MutableLegacyReviewRow[],
  rightRows: readonly MutableLegacyReviewRow[],
): RowAlignment {
  const rightIndexesByFingerprint = new Map<string, number[]>();
  for (const [rightIndex, row] of rightRows.entries()) {
    const indexes = rightIndexesByFingerprint.get(row.fingerprint);
    if (indexes === undefined) {
      rightIndexesByFingerprint.set(row.fingerprint, [rightIndex]);
    } else {
      indexes.push(rightIndex);
    }
  }

  const consumedRightIndexes = new Set<number>();
  const pairs: Array<{leftIndex: number; rightIndex: number}> = [];
  for (const [leftIndex, row] of leftRows.entries()) {
    const rightIndexes = rightIndexesByFingerprint.get(row.fingerprint) ?? [];
    const rightIndex = rightIndexes.find((candidateIndex) => !consumedRightIndexes.has(candidateIndex));
    if (rightIndex === undefined) continue;
    consumedRightIndexes.add(rightIndex);
    pairs.push({leftIndex, rightIndex});
  }
  if (pairs.length === 0 && leftRows.length === 1 && rightRows.length === 1) {
    pairs.push({leftIndex: 0, rightIndex: 0});
    consumedRightIndexes.add(0);
  }

  const leftFingerprintCounts = countFingerprints(leftRows);
  const rightFingerprintCounts = countFingerprints(rightRows);
  const anchors = pairs
    .filter(
      (pair) =>
        leftFingerprintCounts.get(leftRows[pair.leftIndex]?.fingerprint ?? "") === 1 &&
        rightFingerprintCounts.get(rightRows[pair.rightIndex]?.fingerprint ?? "") === 1,
    )
    .sort((leftPair, rightPair) => leftPair.leftIndex - rightPair.leftIndex);
  const anchorsInOrder = anchors.every(
    (anchor, anchorIndex) => anchorIndex === 0 || anchor.rightIndex > (anchors[anchorIndex - 1]?.rightIndex ?? -1),
  );
  const consumedLeftIndexes = new Set(pairs.map((pair) => pair.leftIndex));
  const consumedAnchorRightIndexes = new Set(pairs.map((pair) => pair.rightIndex));
  let ambiguous = false;
  const addPositionalPairs = (
    leftStart: number,
    leftEnd: number,
    rightStart: number,
    rightEnd: number,
    bounded: boolean,
  ): void => {
    const leftUnpaired = Array.from({length: leftEnd - leftStart}, (_unusedValue, offset) => leftStart + offset).filter(
      (leftIndex) => !consumedLeftIndexes.has(leftIndex),
    );
    const rightUnpaired = Array.from({length: rightEnd - rightStart}, (_unusedValue, offset) => rightStart + offset).filter(
      (rightIndex) => !consumedAnchorRightIndexes.has(rightIndex),
    );
    if (leftUnpaired.length === 0 || rightUnpaired.length === 0) return;
    if (!bounded || leftUnpaired.length !== rightUnpaired.length) {
      ambiguous = true;
      return;
    }
    for (const [unpairedIndex, leftIndex] of leftUnpaired.entries()) {
      const rightIndex = rightUnpaired[unpairedIndex];
      if (rightIndex === undefined) continue;
      pairs.push({leftIndex, rightIndex});
      consumedLeftIndexes.add(leftIndex);
      consumedAnchorRightIndexes.add(rightIndex);
    }
  };

  if (anchorsInOrder) {
    const boundaries = [
      {leftIndex: -1, rightIndex: -1},
      ...anchors,
      {leftIndex: leftRows.length, rightIndex: rightRows.length},
    ];
    for (const [boundaryIndex, upperBoundary] of boundaries.entries()) {
      if (boundaryIndex === 0) continue;
      const lowerBoundary = boundaries[boundaryIndex - 1];
      if (lowerBoundary === undefined) continue;
      const bounded = lowerBoundary.leftIndex >= 0 && upperBoundary.leftIndex < leftRows.length;
      addPositionalPairs(
        lowerBoundary.leftIndex + 1,
        upperBoundary.leftIndex,
        lowerBoundary.rightIndex + 1,
        upperBoundary.rightIndex,
        bounded,
      );
    }
  } else {
    addPositionalPairs(0, leftRows.length, 0, rightRows.length, false);
  }

  const leftUnpaired = [...leftRows.keys()].filter((leftIndex) => !consumedLeftIndexes.has(leftIndex));
  const rightUnpaired = [...rightRows.keys()].filter(
    (rightIndex) => !consumedAnchorRightIndexes.has(rightIndex),
  );
  return {pairs, leftUnpaired, rightUnpaired, ambiguous};
}

function ambiguousRolloverProblem(
  leftRows: readonly MutableLegacyReviewRow[],
  rightRows: readonly MutableLegacyReviewRow[],
  leftVolume: number,
  rightVolume: number,
): LegacyBackfillProblem {
  const leftLines = leftRows.map((row) => row.sourceLine).join(", ");
  const rightLines = rightRows.map((row) => row.sourceLine).join(", ");
  const representativeRow = rightRows[0] ?? leftRows[0];
  return {
    code: "AMBIGUOUS_ROUND_IDENTITY",
    severity: "error",
    sourcePath: representativeRow?.sourcePath ?? "unknown",
    sourceLine: representativeRow?.sourceLine ?? null,
    message:
      `cannot align ${representativeRow?.date ?? "unknown"} ${representativeRow?.prLabel ?? "unknown"} ` +
      `${representativeRow?.repo ?? "unknown"} ${representativeRow?.seat ?? "unknown"} between ` +
      `volume ${leftVolume} lines ${leftLines} and volume ${rightVolume} lines ${rightLines}`,
  };
}

function selectedLeftRow(
  selected: Map<string, MutableLegacyReviewRow>,
  selectedKeyBySourceRow: Map<string, string>,
  leftRow: MutableLegacyReviewRow,
): {readonly selectedKey: string; readonly existingRow: MutableLegacyReviewRow} | null {
  const sourceIdentity = sourceRowIdentity(leftRow);
  const selectedKey = selectedKeyBySourceRow.get(sourceIdentity) ?? sourceIdentity;
  if (!selected.has(selectedKey)) {
    selected.set(selectedKey, leftRow);
    selectedKeyBySourceRow.set(sourceIdentity, selectedKey);
  }
  const existingRow = selected.get(selectedKey);
  return existingRow === undefined ? null : {selectedKey, existingRow};
}

function mergeAlignedPair(
  selected: Map<string, MutableLegacyReviewRow>,
  selectedKeyBySourceRow: Map<string, string>,
  currentSelectedKeyBySourceRow: Map<string, string>,
  leftRow: MutableLegacyReviewRow,
  rightRow: MutableLegacyReviewRow,
  metricConflictSeverity: "warning" | "error",
  problems: LegacyBackfillProblem[],
): void {
  const selectedLeft = selectedLeftRow(selected, selectedKeyBySourceRow, leftRow);
  if (selectedLeft === null) return;
  if (leftRow.fingerprint === rightRow.fingerprint) {
    if (leftRow.notes !== rightRow.notes) {
      problems.push({
        code: "DUPLICATE_NOTE_DRIFT",
        severity: "warning",
        sourcePath: rightRow.sourcePath,
        sourceLine: rightRow.sourceLine,
        message:
          `legacy row ${rightRow.date} ${rightRow.prLabel} ${rightRow.repo} ${rightRow.seat} has ` +
          "identical metrics but revised notes; the later volume is authoritative",
      });
    }
  } else {
    problems.push({
      code: "DUPLICATE_METRIC_CONFLICT",
      severity: metricConflictSeverity,
      sourcePath: rightRow.sourcePath,
      sourceLine: rightRow.sourceLine,
      message:
        `legacy row ${rightRow.date} ${rightRow.prLabel} ${rightRow.repo} ${rightRow.seat} conflicts with ` +
        `${leftRow.sourcePath}:${leftRow.sourceLine}; the later rollover volume is authoritative`,
    });
  }
  replaceSelectedRow(selected, selectedLeft.selectedKey, selectedLeft.existingRow, rightRow);
  currentSelectedKeyBySourceRow.set(sourceRowIdentity(rightRow), selectedLeft.selectedKey);
}

function mergeAdjacentSources(
  selected: Map<string, MutableLegacyReviewRow>,
  selectedKeyBySourceRow: Map<string, string>,
  leftRows: readonly MutableLegacyReviewRow[],
  rightRows: readonly MutableLegacyReviewRow[],
  leftVolume: number,
  rightVolume: number,
  problems: LegacyBackfillProblem[],
  metricConflictSeverity: "warning" | "error" = "warning",
): Map<string, string> {
  const leftGroups = rowsByBaseKey(leftRows);
  const rightGroups = rowsByBaseKey(rightRows);
  const groupKeys = new Set([...leftGroups.keys(), ...rightGroups.keys()]);
  const currentSelectedKeyBySourceRow = new Map<string, string>();

  for (const groupKey of groupKeys) {
    const leftGroup = (leftGroups.get(groupKey) ?? []).filter((row) => !isPendingPredecessor(row));
    const rightGroup = rightGroups.get(groupKey) ?? [];
    if (leftGroup.length === 0) {
      addRowsToSelection(selected, currentSelectedKeyBySourceRow, rightGroup);
      continue;
    }
    if (rightGroup.length === 0) continue;

    const alignment = alignAdjacentRows(leftGroup, rightGroup);
    if (alignment.ambiguous) {
      problems.push(ambiguousRolloverProblem(leftGroup, rightGroup, leftVolume, rightVolume));
    }
    for (const pair of alignment.pairs) {
      const leftRow = leftGroup[pair.leftIndex];
      const rightRow = rightGroup[pair.rightIndex];
      if (leftRow === undefined || rightRow === undefined) continue;
      mergeAlignedPair(
        selected,
        selectedKeyBySourceRow,
        currentSelectedKeyBySourceRow,
        leftRow,
        rightRow,
        metricConflictSeverity,
        problems,
      );
    }
    for (const rightIndex of alignment.rightUnpaired) {
      const rightRow = rightGroup[rightIndex];
      if (rightRow === undefined) continue;
      addRowsToSelection(selected, currentSelectedKeyBySourceRow, [rightRow]);
    }
  }
  return currentSelectedKeyBySourceRow;
}

function applyCorrectionAccounting(rows: MutableLegacyReviewRow[], row: MutableLegacyReviewRow): void {
  if (!isCorrection(row.sourceLabel, row.notes) || row.outcomeStatus !== "reviewed") return;
  const replacedRow = rows
    .filter(
      (candidate) =>
        candidate.logicalKey !== row.logicalKey &&
        candidate.date === row.date &&
        candidate.prLabel === row.prLabel &&
        candidate.repo === row.repo &&
        candidate.seat === row.seat &&
        !isCorrection(candidate.sourceLabel, candidate.notes) &&
        (volumeForOrdering(candidate.sourcePath) < volumeForOrdering(row.sourcePath) ||
          (candidate.sourcePath === row.sourcePath && candidate.sourceLine < row.sourceLine)),
    )
    .sort(
      (left, right) =>
        volumeForOrdering(right.sourcePath) - volumeForOrdering(left.sourcePath) ||
        right.sourceLine - left.sourceLine,
    )
    .at(0);
  if (replacedRow === undefined || replacedRow.outcomeStatus === "reviewed") return;
  replacedRow.provenanceOnly = true;
  replacedRow.countsAsReview = false;
  replacedRow.countsTowardTotals = false;
  row.countsAsReview = row.countsTowardTotals;
}

interface ParsedLegacySource {
  readonly source: LegacyScorecardSource;
  readonly volume: number | null;
  readonly rows: readonly MutableLegacyReviewRow[];
}

function mergeNonAdjacentSource(
  selected: Map<string, MutableLegacyReviewRow>,
  previousRows: readonly MutableLegacyReviewRow[],
  currentRows: readonly MutableLegacyReviewRow[],
  previousVolume: number | null,
  currentVolume: number | null,
  problems: LegacyBackfillProblem[],
): Map<string, string> {
  const previousGroups = rowsByBaseKey(previousRows);
  const currentGroups = rowsByBaseKey(currentRows);
  for (const groupKey of previousGroups.keys()) {
    const previousGroup = previousGroups.get(groupKey);
    const currentGroup = currentGroups.get(groupKey);
    if (previousGroup === undefined || currentGroup === undefined) continue;
    if (previousVolume !== null && currentVolume !== null) {
      problems.push(ambiguousRolloverProblem(previousGroup, currentGroup, previousVolume, currentVolume));
    }
  }
  const selectedKeyBySourceRow = new Map<string, string>();
  addRowsToSelection(selected, selectedKeyBySourceRow, currentRows);
  return selectedKeyBySourceRow;
}

function mergeParsedSource(
  selected: Map<string, MutableLegacyReviewRow>,
  selectedKeyBySourceRow: Map<string, string>,
  previousRows: readonly MutableLegacyReviewRow[],
  previousVolume: number | null,
  parsedSource: ParsedLegacySource,
  currentRows: readonly MutableLegacyReviewRow[],
  problems: LegacyBackfillProblem[],
): Map<string, string> {
  if (previousRows.length === 0 && selected.size === 0) {
    addRowsToSelection(selected, selectedKeyBySourceRow, currentRows);
    return selectedKeyBySourceRow;
  }
  if (previousVolume !== null && parsedSource.volume !== null) {
    if (parsedSource.volume === previousVolume + 1) {
      return mergeAdjacentSources(
        selected,
        selectedKeyBySourceRow,
        previousRows,
        currentRows,
        previousVolume,
        parsedSource.volume,
        problems,
      );
    }
    if (parsedSource.volume === previousVolume) {
      return mergeAdjacentSources(
        selected,
        selectedKeyBySourceRow,
        previousRows,
        currentRows,
        previousVolume,
        parsedSource.volume,
        problems,
        "error",
      );
    }
  }
  return mergeNonAdjacentSource(
    selected,
    previousRows,
    currentRows,
    previousVolume,
    parsedSource.volume,
    problems,
  );
}

function mergeDuplicateRows(
  parsedSources: readonly ParsedLegacySource[],
  problems: LegacyBackfillProblem[],
): MutableLegacyReviewRow[] {
  const selected = new Map<string, MutableLegacyReviewRow>();
  const orderedSources = [...parsedSources].sort(
    (left, right) => (left.volume ?? Number.MAX_SAFE_INTEGER) - (right.volume ?? Number.MAX_SAFE_INTEGER),
  );
  let previousRows: readonly MutableLegacyReviewRow[] = [];
  let previousVolume: number | null = null;
  let selectedKeyBySourceRow = new Map<string, string>();
  for (const parsedSource of orderedSources) {
    const currentRows = [...parsedSource.rows].sort((left, right) => left.sourceLine - right.sourceLine);
    selectedKeyBySourceRow = mergeParsedSource(
      selected,
      selectedKeyBySourceRow,
      previousRows,
      previousVolume,
      parsedSource,
      currentRows,
      problems,
    );
    previousRows = currentRows;
    previousVolume = parsedSource.volume;
  }
  const mergedRows = [...selected.values()];
  for (const row of mergedRows) applyCorrectionAccounting(mergedRows, row);
  for (const row of mergedRows) {
    row.fingerprint = sha256(
      JSON.stringify({
        scoreFingerprint: row.fingerprint,
        countsAsReview: row.countsAsReview,
        corroborationState: row.corroborationState,
        extractionConfidence: row.extractionConfidence,
      }),
    );
  }
  return mergedRows;
}

function exactCostLabelMatchesRow(row: MutableLegacyReviewRow, costLabel: ParsedPrLabel): boolean {
  const rowLabel = parsePrLabel(row.prLabel);
  if (costLabel.repo !== null) {
    return (
      row.repo === costLabel.repo &&
      rowLabel.normalized === costLabel.normalized
    );
  }
  return rowLabel.normalized === costLabel.normalized;
}

function repoNumberCostLabelMatchesRow(row: MutableLegacyReviewRow, costLabel: ParsedPrLabel): boolean {
  const rowLabel = parsePrLabel(row.prLabel);
  if (costLabel.number === null || rowLabel.number !== costLabel.number) return false;
  if (costLabel.repo !== null) {
    return row.repo === costLabel.repo && (rowLabel.repo === null || rowLabel.repo === costLabel.repo);
  }
  return (
    rowLabel.repo !== null &&
    row.repo === rowLabel.repo &&
    rowLabel.number !== null &&
    rowLabel.number === costLabel.number
  );
}

function costProblem(
  cost: ParsedCostRow,
  code: LegacyBackfillProblem["code"],
  severity: LegacyBackfillProblem["severity"],
  message: string,
): LegacyBackfillProblem {
  return {
    code,
    severity,
    sourcePath: cost.sourcePath,
    sourceLine: cost.sourceLine,
    message,
  };
}

function availableCostCandidates(
  rows: readonly MutableLegacyReviewRow[],
  occurrence: number,
  consumedRows: ReadonlySet<string>,
): MutableLegacyReviewRow[] {
  return rows.filter((row) => row.occurrence === occurrence && !consumedRows.has(row.logicalKey));
}

function ambiguousCostAcrossRepos(
  cost: ParsedCostRow,
  candidates: readonly MutableLegacyReviewRow[],
  message: string,
): LegacyBackfillProblem | null {
  if (new Set(candidates.map((row) => row.repo)).size <= 1) return null;
  return costProblem(cost, "AMBIGUOUS_COST", "error", message);
}

function resolveCostCandidates(
  rows: readonly MutableLegacyReviewRow[],
  cost: ParsedCostRow,
  costLabel: ParsedPrLabel,
  consumedRows: ReadonlySet<string>,
): {readonly candidates: readonly MutableLegacyReviewRow[]; readonly problem: LegacyBackfillProblem | null} {
  const exactCandidates = rows.filter(
    (row) =>
      row.date === cost.date &&
      row.seat === cost.seat &&
      exactCostLabelMatchesRow(row, costLabel),
  );
  const exactRepoProblem = ambiguousCostAcrossRepos(
    cost,
    exactCandidates,
    `cost row ${cost.date} ${cost.prLabel} ${cost.seat} matches scorecard rows in multiple repos`,
  );
  if (exactRepoProblem !== null) return {candidates: [], problem: exactRepoProblem};

  let candidates = availableCostCandidates(exactCandidates, cost.occurrence, consumedRows);
  if (exactCandidates.length > 0) return {candidates, problem: null};

  const repoNumberCandidates = rows.filter(
    (row) =>
      row.date === cost.date &&
      row.seat === cost.seat &&
      repoNumberCostLabelMatchesRow(row, costLabel),
  );
  const repoNumberProblem = ambiguousCostAcrossRepos(
    cost,
    repoNumberCandidates,
    `cost row ${cost.date} ${cost.prLabel} ${cost.seat} has repo-number candidates in multiple repos`,
  );
  if (repoNumberProblem !== null) return {candidates: [], problem: repoNumberProblem};
  candidates = availableCostCandidates(repoNumberCandidates, cost.occurrence, consumedRows);
  if (candidates.length > 0) return {candidates, problem: null};

  const fallbackCorrelationId = correlationId(cost.prLabel);
  const fallbackCandidates =
    fallbackCorrelationId === null
      ? []
      : rows.filter(
          (row) =>
            row.date === cost.date &&
            row.seat === cost.seat &&
            row.correlationId === fallbackCorrelationId &&
            (costLabel.repo === null || row.repo === costLabel.repo),
        );
  const fallbackRepoProblem = ambiguousCostAcrossRepos(
    cost,
    fallbackCandidates,
    `cost row ${cost.date} ${cost.prLabel} ${cost.seat} has correlation candidates in multiple repos`,
  );
  if (fallbackRepoProblem !== null) return {candidates: [], problem: fallbackRepoProblem};
  return {
    candidates: availableCostCandidates(fallbackCandidates, cost.occurrence, consumedRows),
    problem: null,
  };
}

function attachCostToRow(
  row: MutableLegacyReviewRow,
  cost: ParsedCostRow,
  problems: LegacyBackfillProblem[],
): void {
  if (row.usage !== null) {
    const sameCost =
      row.costStatus === cost.costStatus &&
      row.costUsd === cost.costUsd &&
      JSON.stringify(row.usage) === JSON.stringify(cost.usage);
    if (!sameCost) {
      problems.push(
        costProblem(
          cost,
          "COST_CONFLICT",
          "error",
          `cost row ${cost.date} ${cost.prLabel} ${cost.seat} conflicts with an earlier volume`,
        ),
      );
    }
    return;
  }
  row.costStatus = cost.costStatus;
  row.costUsd = cost.costUsd;
  row.usage = cost.usage;
}

function attachCosts(
  rows: MutableLegacyReviewRow[],
  costs: readonly ParsedCostRow[],
  problems: LegacyBackfillProblem[],
): void {
  const consumedRows = new Set<string>();
  for (const cost of costs) {
    const costLabel = parsePrLabel(cost.prLabel);
    const resolution = resolveCostCandidates(rows, cost, costLabel, consumedRows);
    if (resolution.problem !== null) {
      problems.push(resolution.problem);
      continue;
    }
    const candidates = resolution.candidates;
    if (candidates.length === 0) {
      problems.push(
        costProblem(
          cost,
          "UNMATCHED_COST",
          "warning",
          `cost row ${cost.date} ${cost.prLabel} ${cost.seat} has no scorecard row`,
        ),
      );
      continue;
    }
    if (candidates.length > 1) {
      problems.push(
        costProblem(
          cost,
          "AMBIGUOUS_COST",
          "error",
          `cost row ${cost.date} ${cost.prLabel} ${cost.seat} matches ${candidates.length} scorecard rows at occurrence ${cost.occurrence}`,
        ),
      );
      continue;
    }
    const row = candidates[0];
    if (row === undefined) continue;
    consumedRows.add(row.logicalKey);
    attachCostToRow(row, cost, problems);
  }
}

function reconcile(
  rows: readonly LegacyReviewRow[],
  totals: readonly LegacyDeclaredTotal[],
): LegacyReconciliation[] {
  return totals.map((total) => {
    const allSeatRows = rows.filter((row) => row.seat === total.seat && !row.provenanceOnly);
    const seatRows = allSeatRows.filter((row) => row.countsTowardTotals);
    const observed = {
      reviews: seatRows.filter((row) => row.countsAsReview).length,
      hits: seatRows.reduce((sum, row) => sum + (row.hits ?? 0), 0),
      misses: seatRows.reduce((sum, row) => sum + (row.misses ?? 0), 0),
      falsePositives: seatRows.reduce((sum, row) => sum + (row.falsePositives ?? 0), 0),
      hallucinations: seatRows.reduce((sum, row) => sum + (row.hallucinations ?? 0), 0),
      unreachable: allSeatRows.filter((row) => row.outcomeStatus === "unavailable").length,
    };
    const declared = {
      reviews: total.reviews,
      hits: total.hits,
      misses: total.misses,
      falsePositives: total.falsePositives,
      hallucinations: total.hallucinations,
      unreachable: total.unreachable,
    };
    const delta = {
      reviews: declared.reviews - observed.reviews,
      hits: declared.hits - observed.hits,
      misses: declared.misses === null ? null : declared.misses - observed.misses,
      falsePositives: declared.falsePositives - observed.falsePositives,
      hallucinations: declared.hallucinations - observed.hallucinations,
      unreachable: declared.unreachable - observed.unreachable,
    };
    const status = Object.values(delta).every((value) => value === null || value === 0)
      ? "matched"
      : "recorded-gap";
    return {seat: total.seat, declared, observed, delta, status};
  });
}

export function parseLegacyScorecards(sources: readonly LegacyScorecardSource[]): LegacyBackfillBatch {
  const problems: LegacyBackfillProblem[] = [];
  const parsedBySource = sources.map((source) => ({
    source,
    volume: sourceVolume(source.path),
    rows: parseScorecardRows(source),
    costs: parseCostRows(source),
  }));
  const seenVolumes = new Set<number>();
  for (const parsed of parsedBySource) {
    if (parsed.volume === null) {
      problems.push({
        code: "UNRECOGNIZED_SOURCE_VOLUME",
        severity: "error",
        sourcePath: parsed.source.path,
        sourceLine: null,
        message: "source path does not identify a numbered or unnumbered legacy scorecard volume",
      });
    } else if (seenVolumes.has(parsed.volume)) {
      problems.push({
        code: "DUPLICATE_SOURCE_VOLUME",
        severity: "error",
        sourcePath: parsed.source.path,
        sourceLine: null,
        message: `source volume ${parsed.volume} appears more than once in the batch`,
      });
    } else {
      seenVolumes.add(parsed.volume);
    }
    if (parsed.rows.length === 0) {
      problems.push({
        code: "NO_SCORECARD_ROWS",
        severity: "error",
        sourcePath: parsed.source.path,
        sourceLine: null,
        message: "document contains no parseable Scorecard rows",
      });
    }
    attachCosts(parsed.rows, parsed.costs, problems);
  }

  const orderedParsedBySource = [...parsedBySource].sort(
    (left, right) => (left.volume ?? Number.MAX_SAFE_INTEGER) - (right.volume ?? Number.MAX_SAFE_INTEGER),
  );
  const rows = mergeDuplicateRows(orderedParsedBySource, problems);
  for (const row of rows) {
    row.fingerprint = sha256(
      JSON.stringify({
        rowFingerprint: row.fingerprint,
        costStatus: row.costStatus,
        costUsd: row.costUsd,
        usage: row.usage,
      }),
    );
  }

  const latestTotalsSource = orderedParsedBySource
    .filter((parsed) => parsed.volume !== null)
    .at(-1)?.source;
  const declaredTotals = latestTotalsSource === undefined ? [] : parseDeclaredTotals(latestTotalsSource);
  problems.push(...duplicateDeclaredTotalProblems(declaredTotals));
  if (declaredTotals.length === 0) {
    problems.push({
      code: "NO_DECLARED_TOTALS",
      severity: "error",
      sourcePath: latestTotalsSource?.path ?? sources[0]?.path ?? "unknown",
      sourceLine: null,
      message: "no parseable cumulative Running totals table was found",
    });
  }

  const immutableRows = rows.map(({occurrence, ...row}) => ({...row, ordinal: occurrence + 1}));
  return {
    basisVolume: seenVolumes.size === 0 ? null : Math.max(...seenVolumes),
    sources: orderedParsedBySource.map(({source, volume, rows: sourceRows}) => ({
      path: source.path,
      volume,
      contentSha256: sha256(source.content),
      parsedRows: sourceRows.length,
    })),
    rows: immutableRows,
    declaredTotals,
    reconciliation: reconcile(immutableRows, declaredTotals),
    problems,
  };
}
