import type { DatabaseSync } from "node:sqlite";
import type { Window } from "../report-window.ts";
import { canonicalReviewSeatId } from "../round/payload.ts";
import { readChangeNumbers, readRiskAnswers, readWrongCalls, type StoredRiskAnswer } from "./answers.ts";
import { RISK_RULES } from "./decide.ts";

/** What the same rules chose over Dec 1 to 27, in percent, for the score version they ran with. */
export const RISK_REPLAY = { scoreVersion: 1, none: 5, quick: 48, full: 48 } as const;
/** After this many changes to code at "none" without a serious finding, the operator is asked again. */
export const ASK_AGAIN_AT = 100;
const bot = /bot|cubic|coderabbit|sourcery|greptile|devin|aikido|copilot|macroscope|^caller:/iu;
const quick: ReadonlySet<string> = new Set(RISK_RULES.quickSeats);
// No later try of these can succeed from this computer.
const unreadableRepository = /No GitHub token|GitHub answered 40[134]/u;

export type Finding = Readonly<{ text: string; by: readonly string[]; accepted: boolean }>;
type Round = Readonly<{
  at: number; commit: string | undefined; label: string; reviewed: readonly string[]; selected: number; found: number; serious: readonly Finding[];
}>;
export type Level = "none" | "quick" | "full" | "could-not-decide" | "missing";
export type Change = Readonly<{
  number: number | null; repository: string; pr: number; level: Level; answer: StoredRiskAnswer | undefined;
  /** The first panel round first; absent rounds mean no review is recorded. */
  rounds: readonly Round[]; at: number; look: string; shown: Finding | undefined;
}>;

type Stored = {
  census?: { seatId: string; outcome: { status?: unknown } }[]; selectedSeatIds?: string[];
  findings?: { summary?: unknown; severity?: unknown; critical?: unknown; assessment?: unknown; foundBy?: unknown; corroboratedBy?: string[] }[];
};

/** The commit a round's target names, as the replay reads it. */
const commitIn = (target: string) => /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/iu.exec(target)?.[0].toLowerCase();

function round(row: { recorded_at: string; target_ref: string; correlation_id: string; payload_json: string }): Round {
  const payload = JSON.parse(row.payload_json) as Stored;
  const seats = (payload.census ?? []).map((entry) => ({ id: canonicalReviewSeatId(entry.seatId), status: entry.outcome.status }));
  const held = (payload.findings ?? []).filter((finding) => finding.assessment !== "false_positive" && finding.assessment !== "hallucination");
  const serious = held.filter((finding) => finding.severity === "high" || finding.critical === true);
  return {
    at: Date.parse(row.recorded_at), commit: commitIn(row.target_ref), label: row.correlation_id, found: held.length,
    reviewed: seats.filter((seat) => seat.status === "reviewed" && !bot.test(seat.id)).map((seat) => seat.id),
    selected: (payload.selectedSeatIds ?? seats.map((seat) => seat.id)).filter((id) => !bot.test(id)).length,
    serious: serious.map((finding) => ({
      text: String(finding.summary).replaceAll(/\s+/gu, " ").slice(0, 200), accepted: finding.assessment === "accepted",
      by: [finding.foundBy, ...finding.corroboratedBy ?? []].filter((id): id is string => typeof id === "string").map(canonicalReviewSeatId),
    })),
  };
}

export const ranFull = (judged: Round) => judged.reviewed.some((id) => !quick.has(id));
/** Named by no quick seat, in a round that had other seats. A bot's or the caller's own finding is no panel miss. */
export const missedByQuick = (judged: Round, finding: Finding) =>
  ranFull(judged) && !finding.by.some((id) => quick.has(id)) && finding.by.some((id) => !bot.test(id));
const quickSeatMissing = (judged: Round) => RISK_RULES.quickSeats.some((id) => !judged.reviewed.includes(id));

type Looked = Readonly<{ look: string; shown?: Finding | undefined }>;

function quickLook(first: Round, later: readonly Finding[]): Looked {
  const missed = first.serious.filter((finding) => missedByQuick(first, finding));
  const known = missed.length > 0 && !quickSeatMissing(first) ? missed[0] : undefined;
  // A first round with a serious finding goes on to a second one anyway, so only a clean one is missed later.
  const missedLater = first.serious.length === 0 ? later[0] : undefined;
  if (known ?? missedLater) return { look: "too little", shown: known ?? missedLater };
  if (missed.length > 0) return { look: "can't tell, a quick reviewer gave no review", shown: missed[0] };
  if (first.serious.length > 0) return { look: "right, a quick reader found it" };
  return { look: ranFull(first) ? "right, the full panel found no more" : "can't tell, only a quick panel ran" };
}

function fullLook(first: Round, later: readonly Finding[]): Looked {
  const missed = first.serious.find((finding) => missedByQuick(first, finding));
  if (missed) return { look: "right, only the full panel found it", shown: missed };
  if (!ranFull(first)) return { look: "can't tell, only a quick panel ran" };
  const serious = first.serious[0] ?? later[0];
  return serious ? { look: "right", shown: serious } : { look: "careful: nothing serious found" };
}

function lookBack(level: Level, rounds: readonly Round[]): Looked {
  const [first, ...rest] = rounds;
  if (level === "could-not-decide") return { look: "not decided, so the full panel" };
  if (level === "missing") return { look: "no answer" };
  if (first === undefined) return { look: "can't tell, no review is recorded" };
  const later = rest.flatMap((entry) => entry.serious);
  if (level === "quick") return quickLook(first, later);
  if (level === "full") return fullLook(first, later);
  const serious = first.serious[0] ?? later[0];
  return serious ? { look: "too little", shown: serious } : { look: "right" };
}

const keyOf = (repository: string, pr: number) => `${repository.toLowerCase()}#${pr}`;

/** Each change's panel rounds, oldest first, chosen as the replay chooses them: review-bot rows are no review. */
function panelRounds(database: DatabaseSync) {
  const rows = database.prepare(`SELECT round_key, repo, correlation_id, target_ref, recorded_at, json_extract(payload_json, '$.pr') AS pr
    FROM review_round WHERE instr(correlation_id, 'backfill:') <> 1 AND instr(correlation_id, 'bots-') <> 1
      AND instr(correlation_id, ':bot') = 0 AND instr(correlation_id, '(bot)') = 0 ORDER BY recorded_at`)
    .all() as { round_key: string; repo: string; correlation_id: string; target_ref: string; recorded_at: string; pr: unknown }[];
  return Map.groupBy(rows.flatMap((row) => {
    const pr = Number(row.pr ?? /#(\d+)/u.exec(row.correlation_id)?.[1]);
    return !Number.isInteger(pr) || !row.repo.includes("/") ? [] : [{ ...row, pr, key: keyOf(row.repo, pr) }];
  }), (row) => row.key);
}

/** Every change the risk service saw, or should have, since its first answer. */
function readChanges(database: DatabaseSync): Change[] {
  const answers = readRiskAnswers(database);
  if (answers.length === 0) return [];
  const since = Math.min(...answers.map((answer) => Date.parse(answer.cutOff ?? answer.answeredAt)));
  const rounds = panelRounds(database);
  const commits = new Map([...rounds.values()].flat().map((row) =>
    [`${row.repo.toLowerCase()}@${commitIn(row.target_ref)}`, row.key]));
  const answered = Map.groupBy(answers, (answer) => answer.pr === null
    ? commits.get(`${answer.repository}@${answer.commit}`) ?? "" : keyOf(answer.repository, answer.pr));
  answered.delete("");
  const unanswered = [...rounds].filter(([key, rows]) => !answered.has(key) && Date.parse(rows[0]!.recorded_at) >= since);
  const payload = database.prepare("SELECT payload_json FROM review_round WHERE round_key = ?");
  const numbers = readChangeNumbers(database);
  return [...new Set([...answered.keys(), ...unanswered.map(([key]) => key)])].map((key) => {
    const own = (rounds.get(key) ?? []).map((row) => round({ ...row, payload_json: payload.get(row.round_key)!.payload_json as string }));
    const all = answered.get(key) ?? [];
    const answer = all.find((entry) => entry.commit === own[0]?.commit) ?? all[0];
    const level: Level = answer === undefined ? "missing" : answer.level ?? "could-not-decide";
    const [repository, pr] = key.split("#") as [string, string];
    const { look, shown } = lookBack(level, own);
    return {
      number: numbers.get(key) ?? null, repository, pr: Number(pr), level, answer, rounds: own,
      at: own[0]?.at ?? Date.parse(answer!.answeredAt), look, shown,
    };
  }).sort((left, right) => (left.number ?? Number.MAX_SAFE_INTEGER) - (right.number ?? Number.MAX_SAFE_INTEGER) || left.at - right.at);
}

/** Changes to code at "none" whose panel found nothing serious, counted from the last serious finding. */
function towardsAsking(changes: readonly Change[]) {
  let count = 0;
  let reset: Change | undefined;
  for (const change of [...changes].sort((left, right) => left.at - right.at)) {
    if (change.level !== "none" || change.answer!.answer.reasons.includes("harmless-text")) continue;
    if (change.rounds.some((entry) => entry.serious.length > 0)) {
      count = 0;
      reset = change;
    } else if (change.rounds.length > 0) count += 1;
  }
  return { count, of: ASK_AGAIN_AT, reset };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((left, right) => left - right);
  return (values[Math.floor((values.length - 1) / 2)]! + values[Math.floor(values.length / 2)]!) / 2;
}

/** Shares are of the decided changes; the others stand beside them. */
function levels(changes: readonly Change[]) {
  const count = (level: Level) => changes.filter((change) => change.level === level).length;
  const asked = (askedBy: StoredRiskAnswer["askedBy"]) => changes.filter((change) => change.answer?.askedBy === askedBy).length;
  return {
    none: count("none"), quick: count("quick"), full: count("full"), unread: count("could-not-decide"), missing: count("missing"),
    atPanelStart: asked("panel-start"), atRecording: asked("recording"),
    medianLines: median(changes.flatMap((change) => change.answer?.answer.facts?.lines ?? [])),
  };
}

export function readRiskDaily(database: DatabaseSync, window: Window) {
  const all = readChanges(database);
  const day = all.filter((change) => change.at >= window.from && change.at < window.to);
  const undecided = all.filter((change) => change.level === "could-not-decide");
  const unreadable = (change: Change) => change.answer!.answer.causes.some((cause) => unreadableRepository.test(cause));
  const calls = readWrongCalls(database);
  return {
    day, levels: levels(day), allLevels: levels(all), recorded: all.length,
    tooLittle: all.filter((change) => change.look === "too little" && change.level !== "full"),
    undecided: undecided.filter((change) => !unreadable(change)), unreadable: undecided.filter(unreadable),
    asking: towardsAsking(all),
    wrong: calls.map((call) => ({ ...call, change: all.find((change) => change.number === call.number) })),
  };
}

export type RiskDaily = ReturnType<typeof readRiskDaily>;
export type { Round };
