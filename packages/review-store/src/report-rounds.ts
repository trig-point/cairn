import type { DatabaseSync } from "node:sqlite";
import { GEMINI_HELIUM_MODEL } from "@cairn/contract";
import { storedFindingMarks, type FindingMarks, type ReviewsInput } from "@cairn/contract/review-history-tools";
import type { ReviewCompany } from "@cairn/contract/review-panel";
import { COUNTED_ROUND_RESULTS, REVIEW_MISSING_LIMITS, REVIEW_TOUCHES, type ReviewRound, type SourceSnapshot } from "@cairn/contract/tracked-work";
import { judgeLeaseAge, type hostJudgeClock } from "./judge-owner.ts";
import { judgeRun, pullRequestTokens, seatRun, unrecordedTokenModel, type JudgeSpend, type TokenRun } from "./report-tokens.ts";
import { activeReviewRoundClause, judgeClaimAge, labelPrNumbers, selectRepo } from "./query-review.ts";
import { repoDisplaySpellings, storedRepoCounts } from "./repo-key.ts";
import { readRepoLinks } from "./repository-links.ts";
import { isPrNumber, roundVerdicts, type RoundVerdict } from "./round/format.ts";
import { callerSeat, canonicalReviewSeatId } from "./round/payload.ts";
import { hasReviewRoundServiceVersionColumn } from "./schema.ts";
import { commitRunPullRequestsByKey, countHead, countStoredRuns, pullRequestRunKeys, readStoredRunSlices, type StoredRunSlice } from "./panel-runs.ts";
import { gaveReview, heliumReviewer, needsReader } from "./review-count.ts";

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
  label: string;
  repo: string;
  commit: string;
  pr: number | null;
  at: number;
  recordedAt: string;
  started: boolean;
  result: RoundVerdict | null;
  replaces: string | null;
  serviceVersion: string | null;
  detail?: RoundDetail;
};

function instant(value: string): number {
  const parsed = Date.parse(value);
  if (Number.isNaN(parsed)) throw new Error("Review round contains an invalid time");
  return parsed;
}

export function prNumber(recorded: unknown, label: string): number | null {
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

type Row = { round_key: string; correlation_id: string; repo: string; target_ref: string; recorded_at: string; pr: unknown; result: unknown; supersedes_round_key: string | null; review_service_version: string | null };
type RoundPayloads = Map<string, { payload_json: string; reviewed: number }>;
const roundPayloadFields = `json_remove(payload_json, '$.census') AS payload_json, EXISTS (SELECT 1 FROM review_seat AS seat WHERE seat.round_key = round.round_key
  AND seat.outcome_status = 'reviewed' AND instr(seat.seat_id, '${callerSeat}') <> 1) AS reviewed`;

/** Starts the label of a round that the review-bot sweep wrote. */
const sweepLabel = "backfill:";
/** Tested on plain columns, so another repository's or a sweep's payload is never opened. */
const panelRoundsOf = `AND round.repo IN (SELECT value FROM json_each(?)) AND instr(round.correlation_id, '${sweepLabel}') <> 1`;

/** Every round that counts, or only the panel rounds of the given repository spellings, read without its payload's review texts. */
type RoundScope = { commits: readonly string[] } | { numbers: readonly number[]; runKeys: ReadonlySet<string>; linked: Set<string> };
const roundHasRun = `EXISTS (SELECT 1 FROM json_each(payload_json, '$.runs') AS run
  WHERE json_array(json_extract(run.value, '$.machine'), json_extract(run.value, '$.runId')) IN (SELECT value FROM json_each(?)))`;

function roundScope(scope: RoundScope | undefined): { where: string; args: string[] } {
  if (scope === undefined) return { where: "", args: [] };
  if ("commits" in scope) {
    const commits = JSON.stringify(scope.commits);
    return { where: "AND (target_ref IN (SELECT value FROM json_each(?)) OR substr(target_ref, -40) IN (SELECT value FROM json_each(?)))", args: [commits, commits] };
  }
  const numbers = JSON.stringify(scope.numbers);
  return { where: `AND (json_extract(payload_json, '$.pr') IN (SELECT value FROM json_each(?))
    OR (json_extract(payload_json, '$.pr') IS NULL AND (supersedes_round_key IS NOT NULL
      OR EXISTS (SELECT 1 FROM json_each(?) WHERE instr(correlation_id, CAST(value AS TEXT)) > 0)
      OR ${roundHasRun})))`,
    args: [numbers, numbers, JSON.stringify([...scope.runKeys])] };
}

function readRounds(database: DatabaseSync, times: Times, spellings?: readonly string[], payloads?: RoundPayloads, scope?: RoundScope, at?: string): ReportRound[] {
  const display = repoDisplaySpellings(storedRepoCounts(database), readRepoLinks(database));
  const { where, args } = roundScope(scope);
  const prScope = scope !== undefined && "linked" in scope ? scope : undefined;
  const rows = database.prepare(`SELECT round_key, correlation_id, repo, target_ref, recorded_at, supersedes_round_key,
      ${hasReviewRoundServiceVersionColumn(database) ? "review_service_version" : "NULL AS review_service_version"},
      json_extract(payload_json, '$.pr') AS pr, json_extract(payload_json, '$.roundVerdict') AS result
      ${payloads === undefined ? "" : `, ${roundPayloadFields}`}
      ${prScope === undefined ? "" : `, ${roundHasRun} AS linked`}
    FROM review_round round WHERE ${activeReviewRoundClause("round", at)} ${spellings === undefined ? "" : panelRoundsOf}
    ${at === undefined ? "" : "AND julianday(round.recorded_at) <= julianday(:cutoff)"} ${where}`).all(
    at === undefined ? {} : { cutoff: at }, ...prScope === undefined ? [] : [JSON.stringify([...prScope.runKeys])],
    ...spellings === undefined ? [] : [JSON.stringify(spellings)], ...args) as (Row & { payload_json: string; reviewed: number; linked?: number })[];
  return rows.map((row) => {
    payloads?.set(row.round_key, row);
    if (row.linked === 1) prScope?.linked.add(row.round_key);
    const first = times.get(row.round_key)?.first;
    if (row.result !== null && !roundVerdicts.has(row.result)) throw new Error("Review round contains an invalid round verdict");
    return {
      key: row.round_key,
      bot: row.correlation_id.startsWith(sweepLabel),
      label: row.correlation_id,
      repo: display.get(row.repo) ?? row.repo,
      commit: row.target_ref,
      pr: prNumber(row.pr, row.correlation_id),
      at: first ?? instant(row.recorded_at),
      recordedAt: row.recorded_at,
      started: first !== undefined,
      result: row.result as RoundVerdict | null,
      replaces: row.supersedes_round_key,
      serviceVersion: row.review_service_version ?? null,
    };
  });
}

type StoredPayload = {
  selectedSeatIds?: string[];
  neonVotes?: boolean;
  census?: { seatId: string; askedModel?: string; outcome: Record<string, unknown>; voteWeight?: number }[];
  findings?: { foundBy: string; corroboratedBy?: string[]; assessment?: string }[];
};

const neonSeat = "neon-agy";
// Terra votes only where its company is alone, so only a round that marks it counts it.
const markedVoteSeat = "codex-gpt-6.1-terra";

function reportSeat(seatId: string, { outcome, voteWeight }: NonNullable<StoredPayload["census"]>[number], neonVotes: boolean): ReportSeat {
  const status = String(outcome.status);
  return {
    reviewed: status === "reviewed",
    reason: status === "quota_exhausted" ? "quota" : typeof outcome.reason === "string" ? outcome.reason : status,
    // Rounds stored before this seat had a vote carry no mark and keep their count.
    votes: voteWeight === undefined ? seatId !== markedVoteSeat && (seatId !== neonSeat || neonVotes) : voteWeight === 1,
    vote: roundVerdicts.has(outcome.verdict) ? outcome.verdict as RoundVerdict : null,
  };
}

/** Every selected or recorded seat, and every judge run that was not skipped. */
function tokenRuns(payload: StoredPayload, selected: readonly string[], judges: readonly Run[]): TokenRun[] {
  const outcomes = new Map((payload.census ?? []).map((entry) => [canonicalReviewSeatId(entry.seatId), entry.outcome]));
  // A caller's own review is counted only when its tokens were recorded.
  const seats = [...new Set([...selected, ...outcomes.keys()])]
    .filter((seat) => !seat.startsWith(callerSeat) || Boolean(outcomes.get(seat)?.usage))
    .map((seat) => seatRun(seat, outcomes.get(seat)));
  return [...seats, ...judges.filter((run) => run.status !== "skipped").flatMap((run) => judgeRun(run) ?? [])];
}

const selectedSeats = (payload: StoredPayload): string[] =>
  (payload.selectedSeatIds ?? (payload.census ?? []).map((entry) => entry.seatId)).map(canonicalReviewSeatId);

/** The seat whose model changed under one ID; the report keeps its models apart. */
const renewedSeat = "glm-gw";

/** The seat's name in the report. A failed answer names its model only in the reason, and some name none. */
function reportName(seat: string, census: StoredPayload["census"]): string {
  const entry = census?.find((candidate) => canonicalReviewSeatId(candidate.seatId) === seat);
  const { observedModel, reason } = entry?.outcome ?? {};
  const helium = heliumReviewer(seat, observedModel ?? entry?.askedModel);
  if (helium !== undefined) return helium;
  if (seat !== renewedSeat) return seat;
  const named = typeof observedModel === "string" ? observedModel : /\bmodel (\S*glm-[\w.-]*\w)/iu.exec(String(reason))?.[1];
  return `${seat} (${named ?? "model not recorded"})`;
}

const votePriority = ({ reviewed, votes, vote }: ReportSeat): number =>
  !reviewed ? 0 : !votes ? 1 : vote === "HOLD" ? 4 : vote === "SHIP" ? 3 : 2;

function detail(payload: StoredPayload, judge: Judge, timeMs: number | null, judges: readonly Run[]): RoundDetail {
  const selected = selectedSeats(payload);
  const named = (seat: string) => reportName(seat, payload.census);
  const seats = new Map<string, ReportSeat>();
  for (const entry of payload.census ?? []) {
    const id = canonicalReviewSeatId(entry.seatId);
    const name = named(id);
    const result = reportSeat(id, entry, payload.neonVotes === true);
    const previous = seats.get(name);
    if (name !== GEMINI_HELIUM_MODEL || previous === undefined || votePriority(result) > votePriority(previous)) seats.set(name, result);
  }
  return {
    selected: [...new Set(selected.map(named))],
    runs: tokenRuns(payload, selected, judges).map((run) => {
      const seat = named(run.seat);
      return seat === GEMINI_HELIUM_MODEL
        ? { ...run, seat, seatId: seat, model: run.model === unrecordedTokenModel ? run.model : seat }
        : { ...run, seat };
    }),
    seats,
    findings: (payload.findings ?? []).map((finding) => ({
      seats: new Set([finding.foundBy, ...finding.corroboratedBy ?? []].map((seat) => named(canonicalReviewSeatId(seat)))),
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
  const display = repoDisplaySpellings(storedRepoCounts(database), readRepoLinks(database));
  const rounds = readRounds(database, times).map(completeCorrection(database, times, display)).sort((left, right) => left.at - right.at);
  addDetails(database, rounds.filter((round) => detailed(round.at)), times, now, clock);
  return rounds;
}

/** By start, then by record time, then by key, so rounds that started together keep one order. */
const inOrder = (left: ReportRound, right: ReportRound) => left.at - right.at ||
  instant(left.recordedAt) - instant(right.recordedAt) || (left.key < right.key ? -1 : 1);
/** A target may be stored as `<ref>@<commit>`. */
export const commitOf = (target: string) => /@([0-9a-f]{40})$/u.exec(target)?.[1] ?? target;

/** Gives a correction what it does not say itself: the pull request of the nearest round it replaced in its repository, and the time of the first. */
function completeCorrection(database: DatabaseSync, times: Times, display: ReadonlyMap<string, string>): (round: ReportRound) => ReportRound {
  const replaced = database.prepare(`SELECT round_key, correlation_id, repo, recorded_at, supersedes_round_key,
    json_extract(payload_json, '$.pr') AS pr FROM review_round WHERE round_key = ?`);
  return (round) => {
    if (round.replaces === null || (round.pr !== null && round.started)) return round;
    let { pr } = round;
    const starts: number[] = [];
    const recorded = [instant(round.recordedAt)];
    for (let key: string | null = round.replaces; key !== null;) {
      const row = replaced.get(key) as Row | undefined;
      if (row === undefined) throw new Error("Review round replaces a round that is not stored");
      if ((display.get(row.repo) ?? row.repo) === round.repo) pr ??= prNumber(row.pr, row.correlation_id);
      starts.push(...times.has(key) ? [times.get(key)!.first] : []);
      recorded.push(instant(row.recorded_at));
      key = row.supersedes_round_key;
    }
    return { ...round, pr, at: round.started ? round.at : Math.min(...starts.length > 0 ? starts : recorded) };
  };
}

const severities = ["high", "medium", "low"] as const;

/** `checked` is whether the round can say that nothing is open; without it, nothing open reads "not recorded". */
function openFindings(findings: FindingMarks, checked: boolean): Pick<ReviewRound, "worst" | "touches"> {
  const open = findings.filter(({ assessment }) => assessment !== "false_positive" && assessment !== "hallucination");
  const worst = open.some(({ critical }) => critical === true) ? "critical"
    : open.some(({ critical }) => critical === undefined) ? "not-recorded"
      : severities.find((severity) => open.some((finding) => finding.severity === severity)) ?? (checked ? "none" : "not-recorded");
  const named = new Set(open.flatMap(({ touches }) => touches ?? ["not-recorded" as const]));
  if (named.size === 0 && !checked) named.add("not-recorded");
  return { worst, touches: ([...REVIEW_TOUCHES, "not-recorded"] as const).filter((touch) => named.has(touch)) };
}

function readRawFindings(database: DatabaseSync, rounds: readonly ReportRound[]) {
  const keys = [...new Set(rounds.map(({ key }) => key))];
  if (keys.length === 0) return new Map<string, { findings: FindingMarks; recorded: boolean }>();
  const rows = database.prepare(`SELECT round_key, payload_json -> '$.findings' AS findings, EXISTS (SELECT 1 FROM review_seat seat
      WHERE seat.round_key = round.round_key AND seat.outcome_status = 'reviewed'
        AND instr(seat.seat_id, '${callerSeat}') <> 1) AS reviewed
    FROM review_round round WHERE round_key IN (SELECT value FROM json_each(?))`).all(JSON.stringify(keys));
  return new Map((rows as { round_key: string; findings: string | null; reviewed: number }[]).map((row) => {
    // Only an absent list reads as not recorded; a list that cannot be read fails, without its text.
    const findings = storedFindingMarks.safeParse(row.findings === null ? [] : JSON.parse(row.findings));
    if (!findings.success) throw new Error("Review round contains invalid findings");
    return [row.round_key, { findings: findings.data, recorded: row.findings !== null && row.reviewed === 1 }];
  }));
}

/** The panel rounds of the asked pull requests' repositories, and each asked one's own, without the rounds a later record replaced, in the order they started. */
function readAskedRounds(database: DatabaseSync, pullRequests: ReviewsInput["pullRequests"]) {
  const spellings = new Map([...new Set(pullRequests.map(({ repository }) => repository))].map((repository) => [repository, selectRepo(database, repository)]));
  const display = repoDisplaySpellings(storedRepoCounts(database), readRepoLinks(database));
  const keyOf = (repo: string | undefined, pr: number | null) => JSON.stringify([repo, pr]);
  const rounds = roundsForRepositories(database, [...new Set([...spellings.values()].flat())], display);
  const byPullRequest = Map.groupBy(rounds, (round) => keyOf(round.repo, round.pr));
  return { rounds, asked: pullRequests.map(({ repository, number }) => {
    const [stored] = spellings.get(repository) ?? [];
    return { repository, number, own: stored === undefined ? null : byPullRequest.get(keyOf(display.get(stored), number)) ?? [] };
  }) };
}

function roundsForRepositories(database: DatabaseSync, spellings: readonly string[], display: ReadonlyMap<string, string>, payloads?: RoundPayloads, scope?: RoundScope, at?: string) {
  const times = seatTimes(database);
  return readRounds(database, times, spellings, payloads, scope, at).map(completeCorrection(database, times, display)).sort(inOrder);
}

export type PullRequestRound = Readonly<{
  key: string;
  commit: string;
  pr: number | null;
  at: number;
  recordedAt: string;
  serviceVersion: string | null;
  payload: Record<string, unknown>;
  result: RoundVerdict | null;
  reviewed: boolean;
}>;

function loadRoundPayloads(database: DatabaseSync, rounds: readonly ReportRound[]): PullRequestRound[] {
  if (rounds.length === 0) return [];
  const rows = database.prepare(`SELECT round_key, ${roundPayloadFields}
      FROM review_round AS round WHERE round_key IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify(rounds.map(({ key }) => key))) as { round_key: string; payload_json: string; reviewed: number }[];
  return withRoundPayloads(rounds, new Map(rows.map((row) => [row.round_key, row])));
}

function withRoundPayloads(rounds: readonly ReportRound[], payloads: RoundPayloads): PullRequestRound[] {
  return rounds.map((round) => ({
    key: round.key, commit: commitOf(round.commit), pr: round.pr, at: round.at, recordedAt: round.recordedAt, result: round.result, serviceVersion: round.serviceVersion,
    payload: JSON.parse(payloads.get(round.key)!.payload_json) as Record<string, unknown>, reviewed: payloads.get(round.key)!.reviewed === 1,
  }));
}

export function payloadRunKeys(payload: Record<string, unknown>): string[] {
  const rawRuns = payload.runs;
  if (!Array.isArray(rawRuns)) return [];
  return (rawRuns as readonly { machine: string; runId: string }[]).map(({ machine, runId }) => JSON.stringify([machine, runId]));
}

export function readRepositoryRounds(database: DatabaseSync, spellings: readonly string[], commits: readonly string[], at?: string): PullRequestRound[] {
  const display = repoDisplaySpellings(storedRepoCounts(database), readRepoLinks(database));
  const payloads: RoundPayloads = new Map();
  return withRoundPayloads(roundsForRepositories(database, spellings, display, payloads, { commits }, at), payloads);
}

/** Commit refs of active rounds, including unnamed rounds whose stored runs name a requested pull request. */
export function readPullRequestRounds(database: DatabaseSync, repository: string, numbers: readonly number[], at?: string): string[] {
  const runKeys = pullRequestRunKeys(database, repository, numbers);
  const names = selectRepo(database, repository);
  const display = repoDisplaySpellings(storedRepoCounts(database), readRepoLinks(database));
  const linked = new Set<string>();
  return roundsForRepositories(database, names, display, undefined, { numbers, runKeys, linked }, at)
    .filter(({ key, pr }) => pr === null ? linked.has(key) : numbers.includes(pr)).map(({ commit }) => commitOf(commit));
}

/** Active panel rounds on one commit, oldest first, with their resolved pull request numbers. */
export function readCommitRounds(database: DatabaseSync, repository: string, commit: string): PullRequestRound[] {
  const spellings = selectRepo(database, repository);
  if (spellings.length === 0) return [];
  const display = repoDisplaySpellings(storedRepoCounts(database), readRepoLinks(database));
  const times = seatTimes(database);
  const matching = readRounds(database, times, spellings)
    .map(completeCorrection(database, times, display))
    .filter((round) => commitOf(round.commit) === commit)
    .sort(inOrder);
  const byRun = commitRunPullRequestsByKey(database, repository, commit);
  return loadRoundPayloads(database, matching).map((round) => {
    if (round.pr !== null) return round;
    const fromRun = payloadRunKeys(round.payload).map((key) => byRun.get(key)).find((number) => number !== undefined);
    return fromRun === undefined ? round : { ...round, pr: fromRun };
  });
}

/** Every round that no later record replaced, spelled, numbered and dated as the other readers have it, in the order they started. */
export function readChangeRounds(database: DatabaseSync): ReportRound[] {
  const display = repoDisplaySpellings(storedRepoCounts(database), readRepoLinks(database));
  const times = seatTimes(database);
  return readRounds(database, times).map(completeCorrection(database, times, display)).sort(inOrder);
}

/** What the seats of each asked pull request took over all its rounds, and the rounds since `since` that name none. The judge is left out: the store has no counts for it. */
export function queryReviewTokens(database: DatabaseSync, { pullRequests, since }: NonNullable<ReviewsInput["tokens"]>): SourceSnapshot<"review-tokens"> {
  const { rounds, asked } = readAskedRounds(database, pullRequests);
  const allOwn = asked.flatMap(({ own }) => own ?? []);
  const slices = readRoundSlices(database, allOwn);
  const payloads = database.prepare("SELECT round_key, payload_json FROM review_round WHERE round_key IN (SELECT value FROM json_each(?))")
    .iterate(JSON.stringify(allOwn.map(({ key }) => key)));
  const runs = new Map<string, TokenRun[]>();
  for (const row of payloads as IterableIterator<{ round_key: string; payload_json: string }>) {
    const payload = JSON.parse(row.payload_json) as StoredPayload;
    runs.set(row.round_key, tokenRuns(payload, selectedSeats(payload), []));
  }
  const unnamed = rounds.filter(({ pr, at }) => pr === null && at >= instant(since));
  return {
    pullRequests: asked.map(({ repository, number, own }) => {
      const logical = assignLogicalRounds(own ?? [], slices);
      return {
        repository, number, rounds: own === null ? null : logical.count,
        ...pullRequestTokens((own ?? []).flatMap(({ key }) => runs.get(key)!)),
        recorded: logical.groups.map(({ commit, members }) => {
          const started = members.filter((member) => member.started);
          // max recordedAt so a split finished after merge never counts as reviewed at merge time.
          return {
            recordedAt: new Date(Math.max(...members.map((member) => instant(member.recordedAt)))).toISOString(),
            ...started.length > 0 ? { startedAt: new Date(Math.min(...started.map((member) => member.at))).toISOString() } : {},
            commit,
            judged: groupResult(members) !== "not-recorded",
          };
        }),
      };
    }),
    unnamedRounds: [...Map.groupBy(unnamed, ({ repo }) => repo)].map(([repository, own]) => ({ repository, rounds: own.length })),
  };
}

const FULL_SHA = /^[0-9a-f]{40}$/u;
type ReviewedSlice = Readonly<{ files: ReadonlySet<string>; universeKey: string; requiredFiles: ReadonlySet<string>; targetBranch: string; mergeBase: string }>;
type LogicalGroup<T> = { number: number; commit: string; members: T[]; slice: ReviewedSlice | null; files: Set<string> | null };

const nonEmptyStrings = (value: unknown): readonly string[] | null =>
  Array.isArray(value) && value.every((entry): entry is string => typeof entry === "string" && entry.length > 0) ? value : null;

function runReviewedSlice(run: Omit<StoredRunSlice, "machine" | "runId">): ReviewedSlice | null {
  if (!FULL_SHA.test(run.commit) || (run.seats !== undefined && !gaveReview({ seats: run.seats }))) return null;
  if (typeof run.targetBranch !== "string" || run.targetBranch.length === 0 || typeof run.mergeBase !== "string" || run.mergeBase.length === 0) return null;
  const changed = nonEmptyStrings(run.changedFiles), leftOut = nonEmptyStrings(run.filesNotInPatch);
  if (changed === null || changed.length === 0 || leftOut === null) return null;
  const universe = [...new Set(changed)].sort(), excluded = new Set(leftOut);
  const files = new Set(universe.filter((path) => !excluded.has(path)));
  if (files.size === 0) return null;
  return { files, universeKey: JSON.stringify(universe), requiredFiles: new Set(universe.filter(needsReader)), targetBranch: run.targetBranch, mergeBase: run.mergeBase };
}

function runRefKey(ref: unknown): { machine: string; runId: string; key: string } | null {
  if (typeof ref !== "object" || ref === null) return null;
  const { machine, runId } = ref as { machine?: unknown; runId?: unknown };
  return typeof machine === "string" && machine.length > 0 && typeof runId === "string" && runId.length > 0
    ? { machine, runId, key: JSON.stringify([machine, runId]) } : null;
}

function runsReviewedSlice(refs: readonly unknown[], commit: string, storedByKey: ReadonlyMap<string, StoredRunSlice>): ReviewedSlice | null {
  if (refs.length === 0 || !FULL_SHA.test(commit)) return null;
  const files = new Set<string>();
  let first = true;
  let meta: Omit<ReviewedSlice, "files"> | undefined;
  for (const ref of refs) {
    const parsed = runRefKey(ref);
    const stored = parsed === null ? undefined : storedByKey.get(parsed.key);
    const slice = stored === undefined || stored.commit !== commit ? null : runReviewedSlice(stored);
    if (slice === null) return null;
    if (first) {
      first = false;
      meta = { universeKey: slice.universeKey, requiredFiles: slice.requiredFiles, targetBranch: slice.targetBranch, mergeBase: slice.mergeBase };
    } else if (meta!.targetBranch !== slice.targetBranch || meta!.mergeBase !== slice.mergeBase || meta!.universeKey !== slice.universeKey) return null;
    for (const file of slice.files) files.add(file);
  }
  return files.size === 0 || meta === undefined ? null : { files, ...meta };
}

function collectRunRefs(rows: readonly { round_key: string; runs_json: string | null }[]) {
  const parsedRuns = new Map<string, unknown[]>();
  const runRefs: { machine: string; runId: string }[] = [];
  for (const row of rows) {
    if (row.runs_json === null) continue;
    const value = JSON.parse(row.runs_json) as unknown;
    if (!Array.isArray(value) || value.length === 0) continue;
    parsedRuns.set(row.round_key, value);
    for (const entry of value) {
      const ref = runRefKey(entry);
      if (ref !== null) runRefs.push({ machine: ref.machine, runId: ref.runId });
    }
  }
  return { parsedRuns, runRefs };
}

function readRoundSlices(database: DatabaseSync, rounds: readonly ReportRound[]): Map<string, ReviewedSlice | null> {
  const slices = new Map<string, ReviewedSlice | null>();
  if (rounds.length === 0) return slices;
  const commitByKey = new Map(rounds.map((round) => [round.key, commitOf(round.commit)]));
  const rows = database.prepare(`SELECT round_key,
      CASE WHEN json_valid(payload_json) AND json_type(payload_json, '$.runs') = 'array'
        THEN json_extract(payload_json, '$.runs') ELSE NULL END AS runs_json
    FROM review_round WHERE round_key IN (SELECT value FROM json_each(?))`)
    .all(JSON.stringify([...commitByKey.keys()])) as { round_key: string; runs_json: string | null }[];
  const { parsedRuns, runRefs } = collectRunRefs(rows);
  const storedByKey = readStoredRunSlices(database, runRefs);
  for (const row of rows) {
    const runs = parsedRuns.get(row.round_key);
    slices.set(row.round_key, runs === undefined ? null : runsReviewedSlice(runs, commitByKey.get(row.round_key) ?? "", storedByKey));
  }
  return slices;
}

function isDisjointExtension(commit: string, base: ReviewedSlice, union: ReadonlySet<string>, nextCommit: string, next: ReviewedSlice | null): boolean {
  if (next === null || nextCommit !== commit || !FULL_SHA.test(nextCommit)) return false;
  if (next.targetBranch !== base.targetBranch || next.mergeBase !== base.mergeBase || next.universeKey !== base.universeKey) return false;
  for (const file of next.files) {
    if (union.has(file)) return false;
  }
  return true;
}

const coversRequired = (required: ReadonlySet<string>, covered: ReadonlySet<string>) =>
  [...required].every((path) => covered.has(path));

function collectDisjointRun<T extends Pick<ReportRound, "key" | "commit">>(
  rounds: readonly T[], start: number, commit: string, slice: ReviewedSlice, slices: ReadonlyMap<string, ReviewedSlice | null>,
) {
  const members: T[] = [rounds[start]!];
  const union = new Set(slice.files);
  let nextIndex = start + 1;
  while (nextIndex < rounds.length) {
    const candidate = rounds[nextIndex]!;
    const candidateSlice = slices.get(candidate.key) ?? null;
    if (!isDisjointExtension(commit, slice, union, commitOf(candidate.commit), candidateSlice)) break;
    members.push(candidate);
    for (const file of candidateSlice!.files) union.add(file);
    nextIndex += 1;
  }
  return { members, union, nextIndex };
}

function assignLogicalRounds<T extends Pick<ReportRound, "key" | "commit">>(
  rounds: readonly T[],
  slices: ReadonlyMap<string, ReviewedSlice | null>,
): { count: number; groups: LogicalGroup<T>[] } {
  const groups: LogicalGroup<T>[] = [];
  let index = 0;
  while (index < rounds.length) {
    const first = rounds[index]!;
    const commit = commitOf(first.commit);
    const slice = slices.get(first.key) ?? null;
    if (slice === null || !FULL_SHA.test(commit)) {
      groups.push({ number: groups.length + 1, commit, members: [first], slice: null, files: null });
      index += 1;
      continue;
    }
    const { members, union, nextIndex } = collectDisjointRun(rounds, index, commit, slice, slices);
    if (members.length === 1 || coversRequired(slice.requiredFiles, union)) {
      groups.push({ number: groups.length + 1, commit, members, slice, files: union });
    } else {
      for (const member of members) {
        const memberSlice = slices.get(member.key) ?? null;
        groups.push({ number: groups.length + 1, commit, members: [member], slice: memberSlice, files: memberSlice === null ? null : new Set(memberSlice.files) });
      }
    }
    index = nextIndex;
  }
  return { count: groups.length, groups };
}

function collapsedUnjudgedNumber<T>(
  groups: readonly LogicalGroup<T>[],
  commit: string,
  unjudgedRuns: readonly StoredRunSlice[],
): number | undefined {
  if (unjudgedRuns.length === 0 || !FULL_SHA.test(commit)) return undefined;
  const end = groups.findLastIndex((group) => group.commit === commit);
  if (end < 0) return undefined;
  const tail = groups[end]!;
  if (tail.slice === null || tail.files === null) return undefined;
  const union = new Set(tail.files);
  let start = end;
  while (start > 0 && tail.members.length === 1) {
    const prev = groups[start - 1]!;
    if (prev.members.length !== 1 || !isDisjointExtension(commit, tail.slice, union, prev.commit, prev.slice)) break;
    for (const file of prev.slice!.files) union.add(file);
    start -= 1;
  }
  for (const run of unjudgedRuns) {
    const slice = runReviewedSlice(run);
    if (!isDisjointExtension(commit, tail.slice, union, run.commit, slice)) return undefined;
    for (const file of slice!.files) union.add(file);
  }
  return coversRequired(tail.slice.requiredFiles, union) ? groups[start]!.number : undefined;
}

function groupResult(members: readonly Pick<ReportRound, "result" | "recordedAt">[]): ReviewRound["result"] {
  if (members.some((member) => member.result === "HOLD")) return "HOLD";
  let latest = members[0];
  let latestAt = latest === undefined ? -Infinity : instant(latest.recordedAt);
  for (const member of members.slice(1)) {
    const at = instant(member.recordedAt);
    if (at >= latestAt) {
      latest = member;
      latestAt = at;
    }
  }
  return latest?.result ?? "not-recorded";
}

function groupAtIso(members: readonly Pick<ReportRound, "at" | "recordedAt">[]): string {
  if (members.length === 1) return new Date(members[0]!.at).toISOString();
  return new Date(Math.max(...members.map((member) => Math.max(member.at, instant(member.recordedAt))))).toISOString();
}

/** Each requested commit's round, or the pull request's last recorded round when no commit was requested. */
export function queryLastRounds(database: DatabaseSync, pullRequests: ReviewsInput["pullRequests"],
  required: readonly ReviewCompany[] = []): SourceSnapshot<"reviews">["pullRequests"] {
  if (pullRequests.length === 0) return [];
  const rawAsked = readAskedRounds(database, pullRequests).asked;
  const slices = readRoundSlices(database, rawAsked.flatMap(({ own }) => own ?? []));
  const asked = rawAsked.map(({ repository, number, own }, index) => {
    const group = pullRequests[index]!;
    const logical = assignLogicalRounds(own ?? [], slices);
    const lastGroup = logical.groups.at(-1);
    const exactGroup = group.head === undefined ? undefined : logical.groups.findLast((candidate) => candidate.commit === group.head);
    return { repository, number, count: logical.count, groups: logical.groups, lastGroup, exactGroup, group };
  });
  const rawFindings = readRawFindings(database, asked.flatMap(({ lastGroup, exactGroup }) => [
    ...(lastGroup?.members ?? []), ...(exactGroup?.members ?? []),
  ]));
  return asked.map(({ repository, number, count, groups, lastGroup, exactGroup, group }) => {
    const typed = (logicalGroup: LogicalGroup<ReportRound> | undefined): ReviewRound | null => {
      if (logicalGroup === undefined) return null;
      const { members } = logicalGroup;
      const result = groupResult(members);
      const entries = members.map((member) => rawFindings.get(member.key));
      const findings = openFindings(
        entries.flatMap((entry) => entry?.findings ?? []),
        result !== "not-recorded" && entries.every((entry) => entry?.recorded === true),
      );
      return { number: logicalGroup.number, result, commit: logicalGroup.commit, at: groupAtIso(members), ...findings };
    };
    const latest = typed(lastGroup);
    return { repository, number, round: group.head === undefined ? latest
      : countedRound(database, { ...group, head: group.head }, latest, typed(exactGroup), count, groups, required) };
  });
}

/**
 * The round of a head commit as its stored reviews count it, with the findings of every recorded round of the commit.
 * Without a stored run, use the recorded round of that commit if present, or fall back to the last reviewed commit.
 */
function countedRound(database: DatabaseSync, asked: Parameters<typeof countHead>[1], last: ReviewRound | null, exact: ReviewRound | null, rounds: number,
  groups: readonly LogicalGroup<ReportRound>[], required: readonly ReviewCompany[]): ReviewRound | null {
  let commit = asked.head;
  let counted = countHead(database, asked, required);
  if (!counted.stored) {
    if (exact !== null || last === null) return exact;
    commit = last.commit;
    // Merging the target branch changes the merge base, so the asked one says nothing about the older commit.
    counted = countHead(database, { repository: asked.repository, head: commit, targetBranch: asked.targetBranch }, required);
    if (!counted.stored) return last;
  }
  const { at } = counted;
  const readAt = at ?? (commit === asked.head ? exact?.at : undefined);
  if (readAt === undefined) return last;
  const collapsedNumber = counted.unjudged ? collapsedUnjudgedNumber(groups, commit, counted.unjudgedRuns) : undefined;
  const baseNumber = collapsedNumber ?? (commit === asked.head ? exact?.number ?? rounds : last?.number ?? rounds);
  return countedReviewRound(counted, commit, readAt, rounds, baseNumber, asked.targetBranch !== undefined, counted.unjudged && collapsedNumber === undefined);
}

function countedReviewRound({ count, unjudged, rounds: counted }: ReturnType<typeof countStoredRuns>, commit: string, at: string, rounds: number, number: number,
  showBranch = true, unjudgedStartsNew = unjudged): ReviewRound {
  if (count.result === "not-read") throw new Error(count.missing.join("; "));
  const findings = openFindings(counted.flatMap((round) => round.findings ?? []),
    counted.length > 0 && counted.every((round) => round.findings !== null));
  const lacking = count.result === "no-result" || count.result === "findings-not-recorded"
    ? count.missing.slice(0, REVIEW_MISSING_LIMITS.entries).map((entry) => entry.slice(0, REVIEW_MISSING_LIMITS.characters)) : undefined;
  // A review no round names yet counts as the next one, so that the number is never 0.
  return { number: Math.max(1, unjudgedStartsNew ? rounds + 1 : number), result: COUNTED_ROUND_RESULTS[count.result], commit,
    at, ...findings, ...(lacking && { missing: lacking }), ...(showBranch && count.targetBranch !== undefined && { targetBranch: count.targetBranch }) };
}

export function mergeDisplayRound(rounds: readonly PullRequestRound[], head: string, counted: ReturnType<typeof countStoredRuns>,
  runs: readonly StoredRunSlice[]): ReviewRound | null {
  const storedByKey = new Map(runs.map((run) => [JSON.stringify([run.machine, run.runId]), run]));
  const slices = new Map<string, ReviewedSlice | null>(rounds.map((round) => {
    const rawRuns = round.payload.runs;
    return [round.key, Array.isArray(rawRuns) && rawRuns.length > 0 ? runsReviewedSlice(rawRuns, commitOf(round.commit), storedByKey) : null];
  }));
  const logical = assignLogicalRounds(rounds, slices);
  const lastGroup = logical.groups.at(-1);
  const exactGroup = logical.groups.findLast((candidate) => candidate.commit === head);
  if (counted.at !== undefined) {
    const collapsedNumber = counted.unjudged ? collapsedUnjudgedNumber(logical.groups, head, counted.unjudgedRuns) : undefined;
    return countedReviewRound(counted, head, counted.at, logical.count, collapsedNumber ?? exactGroup?.number ?? logical.count,
      true, counted.unjudged && collapsedNumber === undefined);
  }
  const chosen = exactGroup ?? lastGroup;
  if (chosen === undefined || chosen.members.length === 0) return null;
  const result = groupResult(chosen.members);
  const allFindings = chosen.members.flatMap((member) => storedFindingMarks.parse(member.payload.findings ?? []));
  const checked = result !== "not-recorded" && chosen.members.every((member) => member.payload.findings !== undefined && member.reviewed);
  return { number: chosen.number, result, commit: chosen.commit, at: groupAtIso(chosen.members), ...openFindings(allFindings, checked) };
}
