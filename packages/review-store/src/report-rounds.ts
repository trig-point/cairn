import type { DatabaseSync } from "node:sqlite";
import type { ReviewsInput } from "@cairn/contract/review-history-tools";
import type { SourceSnapshot } from "@cairn/contract/tracked-work";
import { judgeLeaseAge, type hostJudgeClock } from "./judge-owner.ts";
import { judgeRun, seatRun, type JudgeSpend, type TokenRun } from "./report-tokens.ts";
import { activeReviewRoundClause, judgeClaimAge, labelPrNumbers, selectRepo } from "./query-review.ts";
import { repoDisplaySpellings, storedRepoCounts } from "./repo-key.ts";
import { isPrNumber, roundVerdicts, type RoundVerdict } from "./round/format.ts";
import { reviewPanelRoster } from "@cairn/critic-harness";
import { canonicalReviewSeatId } from "./round/payload.ts";

type Judge = { state: "judged" | "running" | "skipped" | "never asked" } | { state: "failed"; code: string };

type ReportSeat = Readonly<{ reviewed: boolean; reason: string; votes: boolean; vote: RoundVerdict | null }>;

export type RoundDetail = Readonly<{
  selected: readonly string[];
  seats: ReadonlyMap<string, ReportSeat>;
  findings: readonly { seats: ReadonlySet<string>; assessment: string }[];
  timeMs: number | null;
  judge: Judge;
  runs: readonly TokenRun[];
}>;

export type ReportRound = {
  key: string;
  bot: boolean;
  repo: string;
  commit: string;
  pr: number | null;
  at: number;
  recordedAt: string;
  started: boolean;
  result: RoundVerdict | null;
  detail?: RoundDetail;
};

function instant(value: string): number {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error("Review round contains an invalid time");
  return parsed;
}

function prNumber(recorded: unknown, label: string): number | null {
  if (recorded !== null) {
    if (!isPrNumber(recorded)) throw new Error("Review round contains an invalid recorded PR number");
    return recorded;
  }
  const numbers = new Set(labelPrNumbers(label));
  return numbers.size === 1 ? [...numbers][0] as number : null;
}

type Times = Map<string, { first: number; timed?: { from: number; to: number } }>;

function seatTimes(database: DatabaseSync): Times {
  const times: Times = new Map();
  const rows = database.prepare("SELECT round_key, started_at, duration_ms FROM review_seat WHERE started_at IS NOT NULL").iterate();
  for (const row of rows as IterableIterator<{ round_key: string; started_at: string; duration_ms: number | null }>) {
    const start = instant(row.started_at);
    const known = times.get(row.round_key) ?? { first: start };
    known.first = Math.min(known.first, start);
    if (row.duration_ms !== null) {
      const end = start + row.duration_ms;
      known.timed = { from: Math.min(known.timed?.from ?? start, start), to: Math.max(known.timed?.to ?? end, end) };
    }
    times.set(row.round_key, known);
  }
  return times;
}

type Row = { round_key: string; correlation_id: string; repo: string; target_ref: string; recorded_at: string; pr: unknown; result: unknown };

/** Starts the label of a round that the review-bot sweep wrote. */
const sweepLabel = "backfill:";
/** Tested on plain columns, so another repository's or a sweep's payload is never opened. */
const panelRoundsOf = `AND round.repo IN (SELECT value FROM json_each(?)) AND instr(round.correlation_id, '${sweepLabel}') <> 1`;

/** Every round that counts, or only the panel rounds of the given repository spellings, read without its payload's review texts. */
function readRounds(database: DatabaseSync, times: Times, spellings?: readonly string[]): ReportRound[] {
  const display = repoDisplaySpellings(storedRepoCounts(database));
  const rows = database.prepare(`SELECT round_key, correlation_id, repo, target_ref, recorded_at,
      json_extract(payload_json, '$.pr') AS pr, json_extract(payload_json, '$.roundVerdict') AS result
    FROM review_round round WHERE ${activeReviewRoundClause("round")} ${spellings === undefined ? "" : panelRoundsOf}`)
    .all(...spellings === undefined ? [] : [JSON.stringify(spellings)]) as Row[];
  return rows.map((row) => {
    const first = times.get(row.round_key)?.first;
    if (row.result !== null && !roundVerdicts.has(row.result)) throw new Error("Review round contains an invalid round verdict");
    return {
      key: row.round_key,
      bot: row.correlation_id.startsWith(sweepLabel),
      repo: display.get(row.repo) ?? row.repo,
      commit: row.target_ref,
      pr: prNumber(row.pr, row.correlation_id),
      at: first ?? instant(row.recorded_at),
      recordedAt: row.recorded_at,
      started: first !== undefined,
      result: row.result as RoundVerdict | null,
    };
  });
}

type StoredPayload = {
  selectedSeatIds?: string[];
  census?: { seatId: string; outcome: Record<string, unknown> }[];
  findings?: { foundBy: string; corroboratedBy?: string[]; assessment?: string }[];
};

const nonVoting = new Set(reviewPanelRoster.filter((seat) => seat.voteWeight === 0).map((seat) => seat.id));

function reportSeat(seatId: string, outcome: Record<string, unknown>): ReportSeat {
  const status = String(outcome.status);
  return {
    reviewed: status === "reviewed",
    reason: status === "quota_exhausted" ? "quota" : typeof outcome.reason === "string" ? outcome.reason : status,
    votes: !nonVoting.has(seatId),
    vote: roundVerdicts.has(outcome.verdict) ? outcome.verdict as RoundVerdict : null,
  };
}

/** Every selected or recorded seat, and every judge run that was not skipped. */
function tokenRuns(payload: StoredPayload, selected: readonly string[], judges: readonly Run[]): TokenRun[] {
  const outcomes = new Map((payload.census ?? []).map((entry) => [canonicalReviewSeatId(entry.seatId), entry.outcome]));
  // A caller's own review is counted only when its tokens were recorded.
  const seats = [...new Set([...selected, ...outcomes.keys()])]
    .filter((seat) => !seat.startsWith("caller:") || Boolean(outcomes.get(seat)?.usage))
    .map((seat) => seatRun(seat, outcomes.get(seat)));
  return [...seats, ...judges.filter((run) => run.status !== "skipped").flatMap((run) => judgeRun(run) ?? [])];
}

function detail(payload: StoredPayload, judge: Judge, timeMs: number | null, judges: readonly Run[]): RoundDetail {
  const selected = (payload.selectedSeatIds ?? (payload.census ?? []).map((entry) => entry.seatId)).map(canonicalReviewSeatId);
  return {
    selected,
    runs: tokenRuns(payload, selected, judges),
    seats: new Map((payload.census ?? []).map((entry) => [canonicalReviewSeatId(entry.seatId), reportSeat(canonicalReviewSeatId(entry.seatId), entry.outcome)])),
    findings: (payload.findings ?? []).map((finding) => ({
      seats: new Set([finding.foundBy, ...finding.corroboratedBy ?? []].map(canonicalReviewSeatId)),
      assessment: finding.assessment ?? "unadjudicated",
    })),
    timeMs,
    judge,
  };
}

type Run = JudgeSpend & { judge_run_id: string; round_key: string; failure_code: string | null; recorded_at: string };

function judgeOf(database: DatabaseSync, runs: readonly Run[], now: string, clock: typeof hostJudgeClock): Judge {
  const latest = runs[0];
  if (latest === undefined) return { state: "never asked" };
  if (runs.some((run) => run.status === "completed")) return { state: "judged" };
  const lease = judgeLeaseAge(database, latest.round_key, clock);
  const live = runs.some((run) => run.status === "claimed" &&
    !(lease?.judgeRunId === run.judge_run_id ? lease : judgeClaimAge(run.recorded_at, now)).stale);
  if (live) return { state: "running" };
  if (latest.status === "skipped") return { state: "skipped" };
  // A claim that outlived its lease is stored as abandoned once another judge asks.
  return { state: "failed", code: latest.failure_code ?? "abandoned" };
}

function addDetails(database: DatabaseSync, rounds: readonly ReportRound[], times: Times, now: string, clock: typeof hostJudgeClock) {
  const byKey = new Map(rounds.map((round) => [round.key, round]));
  const keys = JSON.stringify([...byKey.keys()]);
  const runs = Map.groupBy(database.prepare(`SELECT judge_run_id, round_key, status, failure_code, recorded_at,
      model, cost_usd, cost_status, cost_unavailable FROM review_judge_run
    WHERE round_key IN (SELECT value FROM json_each(?)) ORDER BY recorded_at DESC, judge_run_id DESC`).all(keys) as Run[],
  (run) => run.round_key);
  const payloads = database.prepare(`SELECT round_key, payload_json FROM review_round
    WHERE round_key IN (SELECT value FROM json_each(?))`).iterate(keys);
  for (const row of payloads as IterableIterator<{ round_key: string; payload_json: string }>) {
    const round = byKey.get(row.round_key) as ReportRound;
    const timed = times.get(row.round_key)?.timed;
    round.detail = detail(JSON.parse(row.payload_json) as StoredPayload,
      judgeOf(database, runs.get(row.round_key) ?? [], now, clock), timed === undefined ? null : timed.to - timed.from,
      runs.get(row.round_key) ?? []);
  }
}

/** All rounds, oldest first; only those `detailed` picks carry their full payload. */
export function readReportRounds(database: DatabaseSync, detailed: (at: number) => boolean, now: string,
  clock: typeof hostJudgeClock): ReportRound[] {
  const times = seatTimes(database);
  const rounds = readRounds(database, times).sort((left, right) => left.at - right.at);
  addDetails(database, rounds.filter((round) => detailed(round.at)), times, now, clock);
  return rounds;
}

/** By start, then by record time, then by key, so rounds that started together keep one order. */
const inOrder = (left: ReportRound, right: ReportRound) => left.at - right.at ||
  instant(left.recordedAt) - instant(right.recordedAt) || (left.key < right.key ? -1 : 1);
/** A target may be stored as `<ref>@<commit>`. */
const commitOf = (target: string) => /@([0-9a-f]{40})$/u.exec(target)?.[1] ?? target;

/** Each asked pull request's last round. Its number counts the rounds no later record replaced, in the order they started. */
export function queryLastRounds(database: DatabaseSync, pullRequests: ReviewsInput["pullRequests"]): SourceSnapshot<"reviews">["pullRequests"] {
  if (pullRequests.length === 0) return [];
  const spellings = new Map([...new Set(pullRequests.map(({ repository }) => repository))].map((repository) => [repository, selectRepo(database, repository)]));
  const display = repoDisplaySpellings(storedRepoCounts(database));
  const keyOf = (repo: string | undefined, pr: number | null) => JSON.stringify([repo, pr]);
  const rounds = Map.groupBy(readRounds(database, seatTimes(database), [...new Set([...spellings.values()].flat())])
    .sort(inOrder), (round) => keyOf(round.repo, round.pr));
  return pullRequests.map(({ repository, number }) => {
    const [stored] = spellings.get(repository) ?? [];
    const own = stored === undefined ? [] : rounds.get(keyOf(display.get(stored), number)) ?? [];
    const last = own.at(-1);
    return { repository, number, round: last === undefined ? null
      : { number: own.length, result: last.result ?? "not-recorded", commit: commitOf(last.commit), at: new Date(last.at).toISOString() } };
  });
}
