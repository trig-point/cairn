import { aidbReviewFields } from "./aidb-review-publication.ts";
import type { DatabaseSync, SQLInputValue } from "node:sqlite";
import { AmbiguousRepoError, resolveRepoSpellings, storedRepoCounts } from "./repo-key.ts";
import { readRepoLinks } from "./repository-links.ts";
import { canonicalReviewSeatId } from "./round/payload.ts";
import { roundVerdicts, type RoundVerdict } from "./round/format.ts";
import type { DispositionFilters, RoundFilters } from "@cairn/contract/review-history-tools";
import type { HistoryRead, HistoryRow } from "./types.ts";
import { readDisposition, isDispositionAction, isDispositionSeverity } from "./write-disposition.ts";
import type { JudgeClock } from "./history-path.ts";
import { accountTable, accountTableExists, choiceTable, choiceTableExists, hostJudgeClock, judgeLeaseAge, judgeLeaseMilliseconds } from "./judge-owner.ts";
import { isPrNumber } from "./round/format.ts";

export function selectRepo(database: DatabaseSync, repo: string): readonly string[] {
  const result = resolveRepoSpellings(repo, [...storedRepoCounts(database).keys()], readRepoLinks(database));
  if (!result.ok) throw new AmbiguousRepoError(result.basename, result.owners);
  return result.spellings;
}

type Round = HistoryRow<"review_round">;
type Seat = HistoryRow<"review_seat">;
type JudgeRun = HistoryRow<"review_judge_run">;
type Routing = HistoryRow<"review_finding_routing">;

function filterBy(clauses: string[], parameters: SQLInputValue[], clause: string, ...values: SQLInputValue[]) {
  clauses.push(clause);
  parameters.push(...values);
}

/** The PR numbers a round label names in a known form. */
export function labelPrNumbers(label: string): number[] {
  const forms = /^pr:([1-9][0-9]*)$|(?:#|(?<![A-Za-z0-9])pr-?)([1-9][0-9]*)(?![0-9])|refs\/pull\/([1-9][0-9]*)(?![0-9])(?=\/|$)/gu;
  return [...label.matchAll(forms)].map((match) => Number(match[1] ?? match[2] ?? match[3]));
}

/** The PR numbers the parts of a round key name. */
export function roundKeyPrNumbers(roundKey: string): number[] {
  let parts: unknown;
  try {
    parts = JSON.parse(roundKey);
  } catch {
    return [];
  }
  return Array.isArray(parts) ? parts.flatMap((part: unknown) => typeof part === "string" ? labelPrNumbers(part) : []) : [];
}

function prMatch(round: Round, pr: number): "recorded-pr" | "pr-literal" | "slug" | "round-key" | null {
  const recorded = (JSON.parse(round.payload_json) as { pr?: unknown }).pr;
  if (recorded !== undefined) {
    if (!isPrNumber(recorded)) throw new Error("Review round contains an invalid recorded PR number");
    return recorded === pr ? "recorded-pr" : null;
  }
  if (round.correlation_id === `pr:${pr}`) return "pr-literal";
  if (labelPrNumbers(round.correlation_id).includes(pr)) return "slug";
  return roundKeyPrNumbers(round.round_key).includes(pr) ? "round-key" : null;
}

export function activeReviewRoundClause(alias: "round" | "rr", at?: string): string {
  const cutoff = at === undefined ? "" : "AND julianday(successor.recorded_at) <= julianday(:cutoff)";
  return `NOT EXISTS (SELECT 1 FROM review_round successor WHERE successor.supersedes_round_key = ${alias}.round_key ${cutoff})`;
}

function roundCandidates(database: DatabaseSync, filters: RoundFilters, seats: readonly string[]) {
  const clauses = ["1 = 1"];
  const parameters: SQLInputValue[] = [];
  if (filters.repo !== undefined) {
    const spellings = selectRepo(database, filters.repo);
    filterBy(clauses, parameters, `round.repo IN (${spellings.map(() => "?").join(", ")})`, ...spellings);
  }
  if (filters.roundKey !== undefined) filterBy(clauses, parameters, "round.round_key = ?", filters.roundKey);
  else clauses.push(activeReviewRoundClause("round"));
  if (filters.roundId !== undefined) filterBy(clauses, parameters, "round.correlation_id = ?", filters.roundId);
  if (filters.from !== undefined) filterBy(clauses, parameters, "round.recorded_at >= ?", new Date(filters.from).toISOString());
  if (filters.to !== undefined) filterBy(clauses, parameters, "round.recorded_at <= ?", new Date(filters.to).toISOString());
  const seatClauses = ["seat.round_key = round.round_key"];
  if (seats.length > 0) filterBy(seatClauses, parameters, `seat.seat_id IN (${seats.map(() => "?").join(", ")})`, ...seats);
  if (filters.verdict !== undefined) filterBy(seatClauses, parameters, "seat.verdict = ?", filters.verdict);
  clauses.push(`EXISTS (SELECT 1 FROM review_seat seat WHERE ${seatClauses.join(" AND ")})`);
  const prTieOrder = filters.pr === undefined ? "" :
    ", (SELECT MIN(seat_id) FROM review_seat WHERE round_key = round.round_key)";
  const statement = database.prepare(`SELECT round.* FROM review_round round WHERE ${clauses.join(" AND ")}
    ORDER BY round.recorded_at DESC${prTieOrder}`);
  statement.setReadBigInts(true);
  return statement.iterate(...parameters) as IterableIterator<Round>;
}

export function judgeClaimAge(recordedAt: string, now: string) {
  const recordedMilliseconds = Date.parse(recordedAt);
  if (Number.isNaN(recordedMilliseconds)) throw new Error("judge run recordedAt must be a valid timestamp");
  const ageSeconds = Math.max(0, Date.parse(now) - recordedMilliseconds) / 1000;
  if (Number.isNaN(ageSeconds)) throw new Error("judge run now must be a valid timestamp");
  return { ageSeconds, stale: ageSeconds > judgeLeaseMilliseconds / 1000 };
}

export function holdsSkipLabels(model: unknown, effort: unknown): boolean {
  return model === "operator-skip" && effort === "none";
}

function judgeAccount(database: DatabaseSync, run: JudgeRun | undefined): { account?: string } {
  if (run === undefined || !accountTableExists(database)) return {};
  const row = database.prepare(`SELECT account FROM main.${accountTable} WHERE judge_run_id = ?`).get(run.judge_run_id);
  return typeof row?.account === "string" ? { account: row.account } : {};
}

function judgeChoice(database: DatabaseSync, run: JudgeRun | undefined): { choice?: { claude: unknown; codex: unknown } } {
  if (run === undefined || !choiceTableExists(database)) return {};
  const row = database.prepare(`SELECT claude_room, codex_room FROM main.${choiceTable} WHERE judge_run_id = ?`).get(run.judge_run_id);
  return row === undefined ? {} : { choice: { claude: row.claude_room, codex: row.codex_room } };
}

function judgeState(database: DatabaseSync, run: JudgeRun | undefined, now: string, lease?: ReturnType<typeof judgeLeaseAge>) {
  if (run === undefined) return { state: "unjudged", latestRun: null, reason: "no-judge-run-recorded" };
  // A skip's stored labels are placeholders, not a judge that ran.
  const judge = holdsSkipLabels(run.model, run.effort) ? {} : { model: run.model, effort: run.effort };
  const latestRun = { judgeRunId: run.judge_run_id, recordedAt: run.recorded_at, updatedAt: run.updated_at, ...judge,
    ...judgeAccount(database, run),
    ...judgeChoice(database, run) };
  switch (run.status) {
    case "completed": return { state: "judged", latestRun: { ...latestRun, status: run.status } };
    case "skipped": return { state: "unjudged", latestRun: { ...latestRun, status: run.status } };
    case "failed":
      if (run.failure_code === null) throw new Error("Failed judge run has no failure code");
      return { state: "unjudged", latestRun: { ...latestRun, status: run.status, failureCode: run.failure_code } };
    case "claimed": {
      const owned = lease?.judgeRunId === run.judge_run_id ? lease : undefined;
      const ageSeconds = owned?.ageSeconds ?? judgeClaimAge(run.recorded_at, now).ageSeconds;
      const stale = owned?.stale ?? ageSeconds > judgeLeaseMilliseconds / 1000;
      return { state: stale ? "unjudged" : "judging", latestRun: { ...latestRun, status: run.status, ageSeconds, stale } };
    }
    default: throw new Error("Unknown judge run status");
  }
}

function projectRouting(row: Routing) {
  return {
    decisionId: Number(row.decision_id), roundKey: row.round_key, findingId: row.finding_id,
    route: row.route, recommendedRoute: row.recommended_route, reasonCode: row.reason_code,
    judgeVersion: row.judge_version, rulesetVersion: row.ruleset_version, routerVersion: row.router_version,
    recordedAt: row.recorded_at, actor: row.actor, operation: row.operation, judgeRunId: row.judge_run_id,
  };
}

function finalDisposition(round: Round) {
  if (round.disposition === null && round.disposition_reason === null && round.surviving_requirements === null) return {};
  if (round.disposition !== "needs-rewrite" || round.disposition_reason === null || round.surviving_requirements === null) {
    throw new Error("Review round contains an incomplete final disposition");
  }
  return {
    disposition: round.disposition, dispositionReason: round.disposition_reason,
    survivingRequirements: round.surviving_requirements,
  };
}

function roundVerdict(payload: { roundVerdict?: unknown }) {
  if (payload.roundVerdict === undefined) return {};
  if (!roundVerdicts.has(payload.roundVerdict)) throw new Error("Review round contains an invalid round verdict");
  return { roundVerdict: payload.roundVerdict as RoundVerdict };
}

function modelEvidence(outcome: Record<string, unknown> | undefined) {
  if (outcome?.status !== "reviewed" && outcome?.status !== "under_delivered") return {};
  return {
    ...(typeof outcome.observedModel === "string" ? { observedModel: outcome.observedModel } : {}),
    ...(typeof outcome.contributorMode === "boolean" ? { contributorMode: outcome.contributorMode } : {}),
    ...(typeof outcome.toolFailureCount === "number" ? { toolFailureCount: outcome.toolFailureCount } : {}),
  };
}

function projectRound(database: DatabaseSync, history: HistoryRead, round: Round, seats: readonly Seat[],
  filters: RoundFilters, matchedForm: ReturnType<typeof prMatch>, now: string, clock: () => JudgeClock) {
  const key = [round.round_key] as const;
  const runs = database.prepare(`SELECT * FROM review_judge_run WHERE round_key = ?
    ORDER BY (status = 'completed') DESC, recorded_at DESC, judge_run_id DESC`).all(...key) as JudgeRun[];
  const lease = judgeLeaseAge(database, round.round_key, clock);
  // An expired legacy claim must not hide a newer terminal result.
  const latest = runs.find((run) => run.status === "claimed" &&
    !(lease?.judgeRunId === run.judge_run_id ? lease : judgeClaimAge(run.recorded_at, now)).stale);
  const judge = runs[0]?.status === "completed" ? runs[0] : latest ?? runs[0];
  const statement = database.prepare("SELECT * FROM review_finding_routing WHERE round_key = ? ORDER BY decision_id");
  statement.setReadBigInts(true);
  const routing = new Map((statement.all(...key) as Routing[]).map((row) => [row.finding_id, row]));
  const sources = Map.groupBy(history.readRows("review_finding_source", key), (source) => source.finding_id);
  const findings = history.readRows("review_finding", key).flatMap((finding) => {
    const decision = routing.get(finding.finding_id);
    if (filters.route !== undefined && decision?.recommended_route !== filters.route) return [];
    const members = sources.get(finding.finding_id) ?? [];
    const corroboratedBy = members.filter((source) => source.role === "corroborator").map((source) => source.seat_id);
    const details = {
      id: finding.finding_id,
      assessment: finding.assessment,
      severity: finding.severity,
      summary: finding.summary,
      locations: JSON.parse(finding.locations_json) as string[],
      foundBy: finding.found_by,
      corroboratedBy,
    };
    const routingDetails = {
      route: decision?.route ?? null,
      recommendedRoute: decision?.recommended_route ?? null,
      routingApplied: decision !== undefined,
      routingProvenance: decision === undefined ? null : projectRouting(decision),
    };
    return members.map((source) => ({
      seatId: source.seat_id,
      finding: { ...details, role: source.role, ...routingDetails },
    }));
  });
  const findingsBySeat = Map.groupBy(findings, (member) => member.seatId);
  const payload = JSON.parse(round.payload_json) as {
    runs?: { machine: string; runId: string }[];
    census?: { seatId: string; outcome: Record<string, unknown>; askedModel?: string }[]; roundVerdict?: unknown;
    modelSettings?: unknown; fastSeatIds?: string[];
  };
  const aidb = aidbReviewFields(database, round, payload);
  const outcomes = new Map(payload.census?.map(({ seatId, outcome }) => [seatId, outcome]));
  const askedModels = new Map(payload.census?.map(({ seatId, askedModel }) => [seatId, askedModel]));
  const observedJudgeState = judgeState(database, judge, now, lease);
  const adjudicated = roundVerdict(payload);
  return seats.map((seat) => ({
    roundKey: round.round_key,
    roundId: round.correlation_id,
    repo: round.repo,
    targetRef: round.target_ref,
    ...(round.version === null ? {} : { version: Number(round.version) }),
    ...(payload.modelSettings === undefined ? {} : { modelSettings: payload.modelSettings }),
    ...(payload.fastSeatIds === undefined ? {} : { fastSeatIds: payload.fastSeatIds }),
    ...aidb,
    ...(round.selected_seat_ids_json === null ? {} : { selectedSeatIds: JSON.parse(round.selected_seat_ids_json) as string[] }),
    ...(round.expected_seats === null ? {} : { expectedSeats: Number(round.expected_seats) }),
    ...(round.supersedes_round_key === null ? {} : { supersedesRoundKey: round.supersedes_round_key }),
    recordedAt: round.recorded_at,
    comparable: round.comparable === 1n,
    comparabilityReason: round.comparability_reason,
    judgeState: observedJudgeState,
    seat: seat.seat_id,
    outcomeStatus: seat.outcome_status,
    ...(askedModels.get(seat.seat_id) === undefined ? {} : { askedModel: askedModels.get(seat.seat_id) }),
    ...modelEvidence(outcomes.get(seat.seat_id)),
    ...(seat.asked_effort == null ? {} : { askedEffort: seat.asked_effort }),
    ...(seat.started_at === null ? {} : { startedAt: seat.started_at }),
    ...(seat.duration_ms === null ? {} : { durationMs: Number(seat.duration_ms) }),
    ...(seat.duration_source === null ? {} : { durationSource: seat.duration_source }),
    ...(seat.timed_out === null ? {} : { timedOut: seat.timed_out === 1n }),
    verdict: seat.verdict,
    attribution: seat.attribution,
    inspected: JSON.parse(seat.inspected_json) as string[],
    costUsd: seat.cost_usd,
    usage: seat.usage_json === null ? null : JSON.parse(seat.usage_json) as Record<string, unknown>,
    findings: findingsBySeat.get(seat.seat_id)?.map((member) => member.finding) ?? [],
    ...(matchedForm === null ? {} : { matchedForm }),
    ...(round.warned_family_ids_json === null ? {} : { warnedFamilyIds: JSON.parse(round.warned_family_ids_json) as string[] }),
    ...finalDisposition(round),
    ...adjudicated,
  }));
}

export function queryReviewRounds(database: DatabaseSync, history: HistoryRead, filters: RoundFilters, now: string, clock = hostJudgeClock,
  onCutOff?: () => void) {
  const seats = filters.seat === undefined ? [] : [filters.seat, canonicalReviewSeatId(filters.seat)];
  const rounds = [];
  for (const round of roundCandidates(database, filters, seats)) {
    const matchedForm = filters.pr === undefined ? null : prMatch(round, filters.pr);
    if (filters.pr !== undefined && matchedForm === null) continue;
    if (rounds.length >= (filters.limit ?? 100)) {
      onCutOff?.();
      break;
    }
    const selected = history.readRows("review_seat", [round.round_key]).filter((seat) =>
      (seats.length === 0 || seats.includes(seat.seat_id)) && (filters.verdict === undefined || seat.verdict === filters.verdict));
    rounds.push(projectRound(database, history, round, selected, filters, matchedForm, now, clock));
  }
  const rows = rounds.flat().sort((left, right) =>
    Buffer.compare(Buffer.from(right.recordedAt), Buffer.from(left.recordedAt)) ||
    Buffer.compare(Buffer.from(left.seat), Buffer.from(right.seat)));
  if (filters.pr === undefined) return rows;
  return { status: rows.length === 0 ? "no-form-matched" : "matched", rounds: rows };
}

export function queryReviewDispositions(database: DatabaseSync, history: HistoryRead, filters: DispositionFilters, now: string) {
  const repos = filters.repo === undefined ? undefined : selectRepo(database, filters.repo);
  const asOf = filters.asOf === undefined ? now : new Date(filters.asOf).toISOString();
  const rows = repos === undefined ? history.readRows("review_cluster_disposition")
    : repos.flatMap((repo) => history.readRows("review_cluster_disposition", [repo]));
  return rows.filter((row) => (filters.clusterKey === undefined || row.cluster_key === filters.clusterKey)
    && (filters.action === undefined || row.action === filters.action)
    && (filters.severityClass === undefined || row.severity_class === filters.severityClass)
    && (filters.familyLabel === undefined || row.family_label === filters.familyLabel))
    .map((row) => {
      const { action, severity_class: severity } = row;
      if (!isDispositionAction(action) || (severity !== null && !isDispositionSeverity(severity))) {
        throw new Error("Invalid stored cluster disposition");
      }
      return readDisposition({ ...row, action, severity_class: severity }, asOf);
    });
}

export function queryDispositionFamilyLabels(database: DatabaseSync): string[] {
  return (database.prepare(`SELECT DISTINCT family_label FROM review_cluster_disposition
    WHERE family_label IS NOT NULL ORDER BY family_label`).all() as { family_label: string }[])
    .map((row) => row.family_label);
}
