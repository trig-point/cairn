import { storedRunCommits, unknownWorkerRuns } from "./panel-runs.ts";
import type { DatabaseSync } from "node:sqlite";
import type { hostJudgeClock } from "./judge-owner.ts";
import { readReportRounds, type ReportRound, type RoundDetail } from "./report-rounds.ts";
import { costProposal, tokenReport } from "./report-tokens.ts";
import { reportWindows, type Window } from "./report-window.ts";
import { reportTimeZone } from "@cairn/contract/review-report";
import { readRiskDaily, type RiskDaily } from "./risk/daily.ts";
import { REVIEW_SERVICE_VERSION } from "./version.ts";

// The panel figures stand without it, so a risk part that can't be read says so.
function riskPart(database: DatabaseSync, window: Window): RiskDaily | "unreadable" {
  try {
    return readRiskDaily(database, window);
  } catch (cause) {
    console.error("Risk decisions could not be read:", cause);
    return "unreadable";
  }
}

const reportLimits = { minimumCases: 20, minimumKnownShare: 0.8 } as const;
const unreviewedShare = 0.1;
const maximumProposals = 3;
const quotaText = /quota|usage limit|limit is used up|rate.?limit|budget (has been )?exceeded|no account can ser/iu;

/** A failure text short enough for one line of the report. */
export function shortReason(text: string): string {
  return Array.from(text.replaceAll(/\s+/gu, " ")).slice(0, 120).join("");
}

type Seat = {
  seat: string;
  selected: number;
  withoutReview: number;
  withoutReviewForQuota: number;
  topReason: string | null;
  topOtherReason: string | null;
  votes: { ship: number; hold: number; notRecorded: number };
  findings: { accepted: number; assessed: number };
  onlyHoldThenNewCommit: { withAcceptedFinding: number; without: number };
};

type Tally = Seat & { reasons: Map<string, number> };

const callerSeat = (seat: string) => seat.startsWith("caller:");

function tally(seats: Map<string, Tally>, seat: string): Tally {
  let found = seats.get(seat);
  if (found === undefined) {
    found = { seat, selected: 0, withoutReview: 0, withoutReviewForQuota: 0, topReason: null, topOtherReason: null,
      votes: { ship: 0, hold: 0, notRecorded: 0 }, findings: { accepted: 0, assessed: 0 },
      onlyHoldThenNewCommit: { withAcceptedFinding: 0, without: 0 }, reasons: new Map() };
    seats.set(seat, found);
  }
  return found;
}

function countSelected(seats: Map<string, Tally>, detail: RoundDetail) {
  for (const id of detail.selected.filter((seat) => !callerSeat(seat))) {
    const seat = tally(seats, id);
    seat.selected += 1;
    const entry = detail.seats.get(id);
    if (entry?.reviewed === true) continue;
    seat.withoutReview += 1;
    const text = entry?.reason ?? "no result recorded";
    const reason = quotaText.test(text) ? "quota" : text;
    if (reason === "quota") seat.withoutReviewForQuota += 1;
    seat.reasons.set(reason, (seat.reasons.get(reason) ?? 0) + 1);
  }
}

function countReviews(seats: Map<string, Tally>, detail: RoundDetail) {
  for (const [id, entry] of detail.seats) {
    if (!entry.reviewed || !entry.votes) continue;
    const { votes } = tally(seats, id);
    votes[entry.vote === "SHIP" ? "ship" : entry.vote === "HOLD" ? "hold" : "notRecorded"] += 1;
  }
  for (const finding of detail.findings) {
    if (finding.assessment === "unadjudicated") continue;
    for (const id of finding.seats) {
      const { findings } = tally(seats, id);
      findings.assessed += 1;
      if (finding.assessment === "accepted") findings.accepted += 1;
    }
  }
}

function countOnlyHold(seats: Map<string, Tally>, round: ReportRound, detail: RoundDetail, history: readonly ReportRound[]) {
  const holds = [...detail.seats].filter(([, entry]) => entry.reviewed && entry.votes && entry.vote === "HOLD");
  const [only] = holds;
  if (only === undefined || holds.length > 1) return;
  if (!history.some((later) => later.at > round.at && later.commit !== round.commit)) return;
  const accepted = detail.findings.some((finding) => finding.assessment === "accepted" && finding.seats.has(only[0]));
  tally(seats, only[0]).onlyHoldThenNewCommit[accepted ? "withAcceptedFinding" : "without"] += 1;
}

function mostFrequent(reasons: ReadonlyMap<string, number>, skip?: string): string | null {
  const ranked = [...reasons].filter(([reason]) => reason !== skip)
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]));
  return ranked[0]?.[0] ?? null;
}

function seatRows(seats: Map<string, Tally>): Seat[] {
  return [...seats.values()].sort((left, right) => left.seat.localeCompare(right.seat)).map(({ reasons, ...seat }) =>
    ({ ...seat, topReason: mostFrequent(reasons), topOtherReason: mostFrequent(reasons, "quota") }));
}

const prKey = (round: ReportRound) => `${round.repo}#${String(round.pr)}`;

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((left, right) => left - right);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[middle] as number : ((values[middle - 1] as number) + (values[middle] as number)) / 2;
}

function lost(detail: RoundDetail): boolean {
  // A seat outside the vote can neither save a round nor lose it.
  const selected = detail.selected.filter((seat) => !callerSeat(seat) && detail.seats.get(seat)?.votes !== false);
  const returned = [...detail.seats].filter(([seat, entry]) => !callerSeat(seat) && entry.reviewed && entry.votes);
  return selected.length >= 2 && returned.length < 2;
}

function judgeCounts(details: readonly RoundDetail[]) {
  const counts = { judged: 0, running: 0, skipped: 0, neverAsked: 0, failed: {} as Record<string, number> };
  for (const { judge } of details) {
    if (judge.state === "failed") counts.failed[judge.code] = (counts.failed[judge.code] ?? 0) + 1;
    else counts[judge.state === "never asked" ? "neverAsked" : judge.state] += 1;
  }
  return counts;
}

/** `histories` holds each pull request's rounds up to the end of this window, oldest first. */
function pullRequestCounts(rounds: readonly ReportRound[], histories: ReadonlyMap<string, ReportRound[]>) {
  const list = [...new Set(rounds.filter((round) => round.pr !== null).map(prKey))].map((key) => {
    const history = histories.get(key) as ReportRound[];
    const { repo, pr } = history[0] as ReportRound;
    return { repo, pr: pr as number, rounds: history.length, commits: new Set(history.map((round) => round.commit)).size,
      results: history.map((round) => round.result ?? "?") };
  }).sort((left, right) => right.commits - left.commits || right.rounds - left.rounds ||
    left.repo.localeCompare(right.repo) || left.pr - right.pr);
  return { count: list.length, threeOrMoreCommits: list.filter((entry) => entry.commits >= 3).length, list };
}

function afterShip(rounds: readonly ReportRound[], histories: ReadonlyMap<string, ReportRound[]>) {
  const later = rounds.filter((round) => round.pr !== null &&
    (histories.get(prKey(round)) as ReportRound[]).some((earlier) => earlier.at < round.at && earlier.result === "SHIP"));
  return { rounds: later.length, resultKnown: later.filter((round) => round.result !== null).length };
}

function windowMetrics(all: readonly ReportRound[], window: Window, stored: (round: ReportRound) => boolean) {
  const counted = all.filter((round) => !round.bot);
  const inside = (round: ReportRound) => round.at >= window.from && round.at < window.to;
  const rounds = counted.filter(inside);
  const histories = Map.groupBy(counted.filter((round) => round.pr !== null && round.at < window.to), prKey);
  const details = rounds.map((round) => round.detail as RoundDetail);
  const seats = new Map<string, Tally>();
  for (const round of rounds) {
    const detail = round.detail as RoundDetail;
    countSelected(seats, detail);
    countReviews(seats, detail);
    if (round.pr !== null) countOnlyHold(seats, round, detail, histories.get(prKey(round)) as ReportRound[]);
  }
  const times = details.flatMap(({ timeMs }) => timeMs === null ? [] : [timeMs]);
  const versionCounts = new Map<string, number>();
  for (const round of rounds) {
    const version = round.serviceVersion ?? "unknown";
    versionCounts.set(version, (versionCounts.get(version) ?? 0) + 1);
  }
  const serviceVersions = [...versionCounts].map(([version, count]) => ({ version, count }))
    .sort((left, right) => left.version === "unknown" ? 1 : right.version === "unknown" ? -1 : left.version.localeCompare(right.version));
  return {
    from: new Date(window.from).toISOString(),
    to: new Date(window.to).toISOString(),
    rounds: rounds.length,
    botRounds: all.filter((round) => round.bot && inside(round)).length,
    datedByRecord: rounds.filter((round) => !round.started).length,
    results: {
      ship: rounds.filter((round) => round.result === "SHIP").length,
      hold: rounds.filter((round) => round.result === "HOLD").length,
      notRecorded: rounds.filter((round) => round.result === null).length,
    },
    knownPr: rounds.filter((round) => round.pr !== null).length,
    serviceVersions,
    pullRequests: pullRequestCounts(rounds, histories),
    seats: seatRows(seats),
    lostRounds: details.filter(lost).length,
    withoutStoredRun: rounds.filter((round) => !stored(round)).length,
    judge: judgeCounts(details),
    time: { medianMs: median(times), measured: times.length },
    afterShip: afterShip(rounds, histories),
  };
}

export type WindowMetrics = ReturnType<typeof windowMetrics>;

const comparable = (metrics: WindowMetrics) => metrics.rounds > 0 && metrics.knownPr / metrics.rounds >= reportLimits.minimumKnownShare;

function proposals(week: WindowMetrics, previous: WindowMetrics, cost: string | null) {
  const items: string[] = [];
  const enoughPrs = comparable(week) && comparable(previous) &&
    Math.min(week.pullRequests.count, previous.pullRequests.count) >= reportLimits.minimumCases;
  const now = week.pullRequests.threeOrMoreCommits;
  const before = previous.pullRequests.threeOrMoreCommits;
  if (enoughPrs && now > before) {
    items.push(`Pull requests with 3 or more reviewed commits: ${now}, week before ${before}. Read their later findings.`);
  }
  const rated = week.seats.filter((seat) => seat.selected >= reportLimits.minimumCases);
  const failing = rated.map((seat) => ({ seat, other: seat.withoutReview - seat.withoutReviewForQuota }))
    .filter(({ seat, other }) => other / seat.selected > unreviewedShare)
    .sort((left, right) => right.other / right.seat.selected - left.other / left.seat.selected);
  for (const { seat, other } of failing) {
    items.push(`${seat.seat}: no review in ${other} of ${seat.selected} rounds, not for quota. Most frequent reason: ${shortReason(String(seat.topOtherReason))}`);
  }
  const kept = [...items, ...cost === null ? [] : [cost]].slice(0, maximumProposals);
  const status = kept.length > 0 ? "proposals" : enoughPrs || rated.length > 0 ? "no proposal" : "not enough data";
  return { status, items: kept };
}

/** A recorded round names its repository in several spellings and its commit after any "@". */
function storedRunMatch(runs: ReturnType<typeof storedRunCommits>) {
  return (round: ReportRound) => {
    const repository = round.repo.toLowerCase().replace(/\.git$/u, "").split(/[/:]/u).slice(-2).join("/");
    const commit = round.commit.slice(round.commit.lastIndexOf("@") + 1).toLowerCase();
    return commit.length >= 7 && runs.some((run) => run.repository === repository && run.commit.startsWith(commit));
  };
}

export function reportData(database: DatabaseSync, date: string, now: string, clock: typeof hostJudgeClock) {
  const windows = reportWindows(date, Date.parse(now));
  const inside = (window: Window, at: number) => at >= window.from && at < window.to;
  const rounds = readReportRounds(database,
    (at) => [windows.day, windows.week, windows.previousWeek].some((window) => inside(window, at)), now, clock);
  const stored = storedRunMatch(storedRunCommits(database));
  const day = windowMetrics(rounds, windows.day, stored);
  const tokens = tokenReport(rounds.filter((round) => !round.bot && inside(windows.day, round.at))
    .map((round) => ({ ...round, runs: (round.detail as RoundDetail).runs })));
  const week = windowMetrics(rounds, windows.week, stored);
  const { pullRequests, ...previous } = windowMetrics(rounds, windows.previousWeek, stored);
  const previousWeek = { ...previous,
    pullRequests: { count: pullRequests.count, threeOrMoreCommits: pullRequests.threeOrMoreCommits } };
  return {
    date,
    timeZone: reportTimeZone,
    generatedAt: now,
    reviewServiceVersion: REVIEW_SERVICE_VERSION,
    limits: reportLimits,
    day: { ...day, tokens, unknownWorker: unknownWorkerRuns(database, windows.day.from, windows.day.to), over: windows.over, recorded: day.rounds + day.botRounds > 0 },
    week,
    previousWeek,
    risk: riskPart(database, windows.day),
    comparable: comparable(week) && comparable({ ...previous, pullRequests }),
    proposals: proposals(week, { ...previous, pullRequests },
      comparable(day) ? costProposal(tokens, reportLimits.minimumCases) : null),
  };
}

export type ReviewReport = ReturnType<typeof reportData>;
