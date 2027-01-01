import type { DatabaseSync } from "node:sqlite";
import { GEMINI_HELIUM_MODEL, reviewConventionsIdentity } from "@cairn/contract";
import { readChangeRounds, type ReportRound } from "../report-rounds.ts";
import type { Window } from "../report-window.ts";
import { canonicalReviewSeatId } from "../round/payload.ts";
import { heliumReviewer, sameReviewer } from "../review-count.ts";
import { botRound, readChangeNumbers, readRiskAnswers, readWrongCalls, repositorySpelling, type Spell, type StoredRiskAnswer } from "./answers.ts";
import { RISK_RULES } from "./decide.ts";

/** What the same rules chose over Dec 1 to 27, in percent, for the score version they ran with. */
export const RISK_REPLAY = { scoreVersion: 1, none: 5, quick: 48, full: 48 } as const;
/** After this many changes to code at "none" without a serious finding, the operator is asked again. */
const ASK_AGAIN_AT = 100;
const bot = /bot|cubic|coderabbit|sourcery|greptile|devin|aikido|copilot|macroscope|^caller:/iu;
// Only what can pass later: no answer from GitHub, a time limit, a server error, a rate limit or a busy store.
const passing = /GitHub answered (5\d\d|429|403 \(rate limit\))|GitHub token for [^:]+: unavailable|ran out of time|TimeoutError|fetch failed|terminated|Review history lock is busy|^(changed|head)$/u;
const refused = /GitHub answered (401|404|403(?! \(rate limit\)))|GitHub token for [^:]+: (?!unavailable)/u;
export const riskCausePasses = (causes: readonly string[]) => causes.some((cause) => passing.test(cause));
/** The lists over all days show this many, the newest. */
const LISTED = 20;

export type Finding = Readonly<{ text: string; by: readonly string[]; accepted: boolean }>;
type Round = Readonly<{
  at: number; commit: string | undefined; label: string; reviewed: readonly string[]; selected: number; found: number; serious: readonly Finding[];
  fastSeatIds?: readonly string[];
}>;
type Level = "none" | "quick" | "full" | "could-not-decide" | "missing";
export type Change = Readonly<{
  number: number | null; numbers: readonly number[]; repository: string; pr: number; level: Level; answer: StoredRiskAnswer | undefined;
  /** The first panel round first; absent rounds mean no review is recorded. */
  rounds: readonly Round[]; at: number; look: string; shown: Finding | undefined;
}>;

type StoredSeat = { seatId: string; status: unknown; model: string | null };
type StoredFinding = { summary?: unknown; severity?: unknown; critical?: unknown; assessment?: unknown; foundBy?: unknown; corroboratedBy?: string[] };
type Payload = { round_key: string; census: string; selected: string | null; findings: string | null; fast: string | null };

const named = (finding: StoredFinding) => [finding.foundBy, ...finding.corroboratedBy ?? []]
  .filter((id): id is string => typeof id === "string").map(canonicalReviewSeatId).filter((id) => !bot.test(id));

/** The commit a round's target names, as the replay reads it. */
const commitIn = (target: string) => /(?<![0-9a-f])[0-9a-f]{40}(?![0-9a-f])/iu.exec(target)?.[0].toLowerCase();

function round(stored: ReportRound, payload: Payload): Round {
  const census = (JSON.parse(payload.census) as StoredSeat[]).map(entry => ({ ...entry, seatId: canonicalReviewSeatId(entry.seatId) }));
  const models = new Map(census.map(({ seatId, model }) => [seatId, model]));
  const name = (id: string) => heliumReviewer(id, models.get(id)) ?? id;
  // A finding only a bot or the caller named is no panel finding, in any round.
  const held = (JSON.parse(payload.findings ?? "[]") as StoredFinding[])
    .filter((finding) => finding.assessment !== "false_positive" && finding.assessment !== "hallucination")
    .map((finding) => ({ finding, by: named(finding) })).filter(({ by }) => by.length > 0);
  const selected = JSON.parse(payload.selected ?? "null") as string[] | null;
  const reviewers = (ids: readonly string[]) => [...new Set(ids.map(name))].filter((id) => !bot.test(id));
  return {
    at: stored.at, commit: commitIn(stored.commit), label: stored.label, found: held.length,
    ...(payload.fast === null ? {} : { fastSeatIds: (JSON.parse(payload.fast) as string[]).map(id =>
      models.has(id) ? name(id) : heliumReviewer(id, GEMINI_HELIUM_MODEL) ?? id) }),
    reviewed: reviewers(census.filter((seat) => seat.status === "reviewed").map((seat) => seat.seatId)),
    selected: reviewers(selected?.map(canonicalReviewSeatId) ?? census.map((seat) => seat.seatId)).length,
    serious: held.filter(({ finding }) => finding.severity === "high" || finding.critical === true)
      .map(({ finding, by }) => ({ text: String(finding.summary).replaceAll(/\s+/gu, " ").slice(0, 200), accepted: finding.assessment === "accepted", by: reviewers(by) })),
  };
}

// Only these parts, so no review text is loaded.
function readPayloads(database: DatabaseSync, keys: readonly string[]): Map<string, Payload> {
  const rows = database.prepare(`SELECT round_key,
      (SELECT json_group_array(json_object('seatId', value ->> '$.seatId', 'status', value ->> '$.outcome.status',
        'model', coalesce(value ->> '$.outcome.observedModel', value ->> '$.askedModel')))
        FROM json_each(payload_json, '$.census')) AS census,
      payload_json -> '$.selectedSeatIds' AS selected, payload_json -> '$.findings' AS findings, payload_json -> '$.fastSeatIds' AS fast
    FROM review_round WHERE round_key IN (SELECT value FROM json_each(?))`).all(JSON.stringify(keys)) as Payload[];
  return new Map(rows.map((row) => [row.round_key, row]));
}

const isFast = (judged: Round, id: string) => id === reviewConventionsIdentity.id || (judged.fastSeatIds ?? RISK_RULES.quickSeats)
  .some((candidate) => candidate === id || (judged.fastSeatIds !== undefined && sameReviewer(candidate, id)));
export const ranFull = (judged: Round) => judged.reviewed.some((id) => !isFast(judged, id));
/** Named by no quick seat, in a round that had other seats. */
export const missedByQuick = (judged: Round, finding: Finding) => ranFull(judged) && !finding.by.some((id) => isFast(judged, id));
export const quickSeatMissing = (judged: Round) => (judged.fastSeatIds ?? RISK_RULES.quickSeats)
  .some((id) => !judged.reviewed.some((reviewer) => reviewer === id || (judged.fastSeatIds !== undefined && sameReviewer(id, reviewer))));

type Looked = Readonly<{ look: string; shown?: Finding | undefined }>;
// Only a full first panel can say a choice was right.
const onlyQuick = { look: "can't tell, only a quick panel ran" } as const;
// One reader besides the panel's others is not enough to say nothing was there.
const seatMissing = { look: "can't tell, a quick reviewer gave no review" } as const;

function quickLook(first: Round, later: readonly Finding[]): Looked {
  const missed = first.serious.filter((finding) => missedByQuick(first, finding));
  const known = missed.length > 0 && !quickSeatMissing(first) ? missed[0] : undefined;
  // A first round with a serious finding goes on to a second one anyway, so only a clean one is missed later.
  const missedLater = first.serious.length === 0 ? later[0] : undefined;
  if (known ?? missedLater) return { look: "too little", shown: known ?? missedLater };
  if (!ranFull(first)) return onlyQuick;
  if (missed.length > 0) return { ...seatMissing, shown: missed[0] };
  if (first.serious.length > 0) return { look: "right, a quick reader found it" };
  return quickSeatMissing(first) ? seatMissing : { look: "right, the full panel found no more" };
}

function fullLook(first: Round, later: readonly Finding[]): Looked {
  if (!ranFull(first)) return onlyQuick;
  const missed = first.serious.find((finding) => missedByQuick(first, finding));
  // With a quick seat missing, nobody knows the quick panel would have missed it.
  if (missed) return { look: quickSeatMissing(first) ? "right" : "right, only the full panel found it", shown: missed };
  const serious = first.serious[0] ?? later[0];
  return serious ? { look: "right", shown: serious } : { look: "careful: nothing serious found" };
}

function noneLook(first: Round, later: readonly Finding[]): Looked {
  const serious = first.serious[0] ?? later[0];
  if (serious) return { look: "too little", shown: serious };
  if (!ranFull(first)) return onlyQuick;
  return quickSeatMissing(first) ? seatMissing : { look: "right" };
}

export const looks = { none: noneLook, quick: quickLook, full: fullLook } as const;

function lookBack(answer: StoredRiskAnswer | undefined, level: Level, rounds: readonly Round[]): Looked {
  const [first, ...rest] = rounds;
  if (level === "could-not-decide") return { look: "not decided, so the full panel" };
  if (level === "missing") return { look: "no answer" };
  if (first === undefined) return { look: "can't tell, no review is recorded" };
  if (answer!.answer.fromHead || answer!.commit !== first.commit) return { look: "can't tell, read at another commit" };
  return looks[level](first, rest.flatMap((entry) => entry.serious));
}

/** Each change's panel rounds, the first one first. */
function panelRounds(database: DatabaseSync, spell: Spell) {
  return Map.groupBy(readChangeRounds(database).flatMap((stored) => stored.pr === null || botRound.test(stored.label) ? []
    : [{ ...stored, change: `${spell(stored.repo)}#${stored.pr}` }]), (stored) => stored.change);
}

/** Every number of each change; a later rename link can have joined two, and the older one is shown. */
function numbersByChange(database: DatabaseSync, spell: Spell): Map<string, number[]> {
  const rows = [...readChangeNumbers(database)].sort((left, right) => left[1] - right[1]).map(([key, number]) => {
    const [repository, pr] = key.split("#") as [string, string];
    return { change: `${spell(repository)}#${pr}`, number };
  });
  return new Map([...Map.groupBy(rows, (row) => row.change)].map(([change, own]) => [change, own.map((row) => row.number)]));
}

/** Every change the risk service saw, or should have, since its first answer. */
function readChanges(database: DatabaseSync): Change[] {
  const answers = readRiskAnswers(database);
  if (answers.length === 0) return [];
  const since = Math.min(...answers.map((answer) => Date.parse(answer.cutOff ?? answer.answeredAt)));
  const spell = repositorySpelling(database, answers.map((answer) => answer.repository));
  const rounds = panelRounds(database, spell);
  const commits = new Map([...rounds.values()].flat().map((stored) => [`${spell(stored.repo)}@${commitIn(stored.commit)}`, stored.change]));
  const answered = Map.groupBy(answers, (answer) => answer.pr === null
    ? commits.get(`${spell(answer.repository)}@${answer.commit}`) ?? "" : `${spell(answer.repository)}#${answer.pr}`);
  answered.delete("");
  const unanswered = [...rounds].filter(([change, own]) => !answered.has(change) && own[0]!.at >= since).map(([change]) => change);
  const keys = [...answered.keys(), ...unanswered];
  const payloads = readPayloads(database, keys.flatMap((key) => (rounds.get(key) ?? []).map((stored) => stored.key)));
  const numbers = numbersByChange(database, spell);
  return keys.map((key) => {
    const own = (rounds.get(key) ?? []).map((stored) => round(stored, payloads.get(stored.key)!));
    const all = answered.get(key) ?? [];
    const answer = all.find((entry) => entry.commit === own[0]?.commit) ?? all[0];
    const level: Level = answer === undefined ? "missing" : answer.level ?? "could-not-decide";
    const [repository, pr] = key.split("#") as [string, string];
    const { look, shown } = lookBack(answer, level, own);
    const held = numbers.get(key) ?? [];
    return {
      number: held[0] ?? null, numbers: held, repository, pr: Number(pr), level, answer, rounds: own,
      at: own[0]?.at ?? Date.parse(answer!.answeredAt), look, shown,
    };
  }).sort((left, right) => (left.number ?? Number.MAX_SAFE_INTEGER) - (right.number ?? Number.MAX_SAFE_INTEGER) || left.at - right.at);
}

/** Changes to code at "none" that read "right", counted from the last serious finding or word of "wrong". */
function towardsAsking(changes: readonly Change[], calledWrong: ReadonlySet<number>) {
  let count = 0;
  let reset: Change | undefined;
  for (const change of [...changes].sort((left, right) => left.at - right.at)) {
    if (change.level !== "none" || change.answer!.answer.reasons.includes("harmless-text")) continue;
    if (change.numbers.some((number) => calledWrong.has(number)) || change.rounds.some((entry) => entry.serious.length > 0)) {
      count = 0;
      reset = change;
    } else if (change.look === "right") count += 1;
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

// The newest of a list over all days, and how many it leaves out.
function newest<Entry>(entries: readonly Entry[], at: (entry: Entry) => number) {
  return { listed: [...entries].sort((left, right) => at(right) - at(left)).slice(0, LISTED), more: Math.max(0, entries.length - LISTED) };
}

export function readRiskDaily(database: DatabaseSync, window: Window) {
  const all = readChanges(database);
  const day = all.filter((change) => change.at >= window.from && change.at < window.to);
  const undecided = all.filter((change) => change.level === "could-not-decide");
  const unreadable = (change: Change) => change.answer!.answer.causes.some((cause) => refused.test(cause));
  const at = (change: Change) => change.at;
  const said = readWrongCalls(database);
  const calls = newest(said, (call) => Date.parse(call.saidAt));
  const calledWrong = new Set(said.map((call) => call.number));
  return {
    day, levels: levels(day), allLevels: levels(all), recorded: all.length,
    tooLittle: newest(all.filter((change) => change.look === "too little" && change.level !== "full"), at),
    undecided: newest(undecided.filter((change) => !unreadable(change)), at), unreadable: newest(undecided.filter(unreadable), at),
    asking: towardsAsking(all, calledWrong), calledWrong,
    wrong: { more: calls.more, listed: calls.listed.map((call) => ({ ...call, change: all.find((change) => change.numbers.includes(call.number)) })) },
  };
}

/** What a reply carries beside the markdown, so it doesn't grow with the store. */
export function riskCounts(risk: RiskDaily) {
  const total = (list: { listed: readonly unknown[]; more: number }) => list.listed.length + list.more;
  return {
    levels: risk.levels, allLevels: risk.allLevels, recorded: risk.recorded, changes: risk.day.length,
    tooLittle: total(risk.tooLittle), undecided: total(risk.undecided), unreadable: total(risk.unreadable), wrong: total(risk.wrong),
    towardsAsking: { count: risk.asking.count, of: risk.asking.of },
  };
}

export type RiskDaily = ReturnType<typeof readRiskDaily>;
export type { Round };
