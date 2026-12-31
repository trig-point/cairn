import { riskCounts } from "./risk/daily.ts";
import type { DatabaseSync } from "node:sqlite";
import { hostJudgeClock } from "./judge-owner.ts";
import type { TokenSum } from "./report-tokens.ts";
import { reportTimeZone } from "@cairn/contract/review-report";
import { riskMarkdown } from "./risk/daily-markdown.ts";
import { reportData, shortReason, type ReviewReport, type WindowMetrics } from "./review-report.ts";

const eastern = new Intl.DateTimeFormat("en-US", {
  timeZone: reportTimeZone, month: "short", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit",
});

const at = (instant: string) => `${eastern.format(Date.parse(instant))} ET`;

const cell = (text: string) => text.replaceAll(/\s+/gu, " ").replaceAll("|", "\\|");

function share(part: number, total: number, minimum: number): string {
  return total >= minimum ? `${part}/${total} (${Math.floor(100 * part / total)}%)` : `${part}/${total}`;
}

type Section = Omit<WindowMetrics, "pullRequests"> & {
  pullRequests: { count: number; threeOrMoreCommits: number; list?: WindowMetrics["pullRequests"]["list"] };
};

function summaryLines(metrics: Section, minimum: number): string[] {
  const { results, judge, time, afterShip, pullRequests, serviceVersions } = metrics;
  const failed = Object.entries(judge.failed).map(([code, count]) => `, failed ${code} ${count}`).join("");
  return [
    `${at(metrics.from)} to ${at(metrics.to)}`,
    "",
    `- Rounds: ${metrics.rounds}. Bot rounds: ${metrics.botRounds}. Dated by record time: ${metrics.datedByRecord}`,
    `- Results: SHIP ${results.ship}, HOLD ${results.hold}, result not recorded ${results.notRecorded}`,
    `- Known PR number: ${share(metrics.knownPr, metrics.rounds, minimum)}`,
    `- Rounds by producing service version: ${serviceVersions.map(({ version, count }) =>
      version === "unknown" ? `unknown (before version stamping) ${count}` : `${version} ${count}`).join(", ") || "none"}`,
    `- Pull requests: ${pullRequests.count}. With 3 or more reviewed commits: ${pullRequests.threeOrMoreCommits}`,
    `- Lost rounds: ${metrics.lostRounds}`,
    `- Rounds without a stored panel run: ${metrics.withoutStoredRun}`,
    `- Judge: judged ${judge.judged}, running ${judge.running}${failed}, skipped ${judge.skipped}, never asked ${judge.neverAsked}`,
    `- Median round time: ${time.medianMs === null ? "none" : `${(time.medianMs / 60_000).toFixed(1)} min`}, ${time.measured} measured`,
    `- Rounds after a recorded SHIP: ${afterShip.rounds}, ${afterShip.resultKnown} of them with a result`,
  ];
}

function seatLines(metrics: Section, minimum: number): string[] {
  if (metrics.seats.length === 0) return [];
  return [
    "",
    "| Seat | No review | Top reason | SHIP | HOLD | Vote not recorded | Findings accepted by the recorder | Only HOLD, then a new commit: accepted / not |",
    "| --- | --- | --- | --- | --- | --- | --- | --- |",
    ...metrics.seats.map((seat) => `| ${[
      cell(seat.seat), share(seat.withoutReview, seat.selected, minimum), cell(shortReason(seat.topReason ?? "")), seat.votes.ship, seat.votes.hold,
      seat.votes.notRecorded, `${seat.findings.accepted} of ${seat.findings.assessed} assessed`,
      `${seat.onlyHoldThenNewCommit.withAcceptedFinding} / ${seat.onlyHoldThenNewCommit.without}`,
    ].join(" | ")} |`),
  ];
}

function pullRequestLines(metrics: Section): string[] {
  const list = metrics.pullRequests.list ?? [];
  if (list.length === 0) return [];
  return ["", "| Pull request | Rounds so far | Commits so far | Results in order |", "| --- | --- | --- | --- |",
    ...list.map((entry) => `| ${cell(entry.repo)}#${entry.pr} | ${entry.rounds} | ${entry.commits} | ${entry.results.join(", ")} |`)];
}

const shownRounds = 20;

const sumCells = (sum: TokenSum) => {
  const shown = (tokens: number | null) => tokens === null ? "unknown" : `${sum.lowerBound ? "at least " : ""}${tokens}`;
  return [sum.billing, shown(sum.input), shown(sum.cached), shown(sum.output), sum.unknownRuns];
};

type TokenRow = { cells: (string | number)[]; sums: TokenSum[]; after?: string };

function tokenTable(title: string, names: string[], rows: TokenRow[], after?: string): string[] {
  const head = [...names, "Billing", "Input", "Of it cached", "Output", "Runs with unknown tokens", ...(after === undefined ? [] : [after])];
  const line = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;
  return ["", `### ${title}`, "", line(head), line(head.map(() => "---")), ...rows.flatMap((row) => row.sums.map((sum, index) =>
    line([...row.cells, ...sumCells(sum), ...(row.after === undefined ? [] : [index === 0 ? row.after : ""])])))];
}

function tokenLines({ day }: ReviewReport): string[] {
  const { tokens } = day;
  if (tokens.total.length === 0) return [];
  const findings = new Map(day.seats.map((seat) => [seat.seat, `${seat.findings.accepted} of ${seat.findings.assessed} assessed`]));
  const unknown = tokens.unknownSeats.map((entry) => `${cell(entry.seat)} ${entry.unknown} of ${entry.runs}`).join(", ");
  return [
    "",
    "## Tokens of the day",
    "",
    unknown === "" ? "Every run has known tokens." : `Tokens are unknown for these runs, so the totals may be too low: ${unknown}.`,
    "Claude cache writes are not stored. Each billing is summed apart.",
    ...tokenTable("Total", [], [{ cells: [], sums: tokens.total }]),
    ...tokenTable("Per seat and model", ["Seat", "Model"], tokens.seats.map((entry, index) => ({
      cells: [cell(entry.seat), cell(entry.model)], sums: entry.sums,
      after: tokens.seats[index - 1]?.seat === entry.seat ? "" : findings.get(entry.seat) ?? "not counted",
    })), "Findings accepted by the recorder (seat)"),
    ...tokenTable("Per pull request", ["Pull request", "Rounds"], tokens.pullRequests.map((entry) =>
      ({ cells: [cell(entry.name ?? "no PR number"), entry.rounds], sums: entry.sums }))),
  ];
}

const roundSize = (round: { sums: TokenSum[] }) => round.sums.reduce((total, sum) => total + (sum.input ?? 0) + (sum.output ?? 0), 0);

/** The text lists the biggest rounds only; the data keeps them all. */
function roundTokenLines({ day }: ReviewReport): string[] {
  const { rounds } = day.tokens;
  if (rounds.length === 0) return [];
  const biggest = [...rounds].sort((left, right) => roundSize(right) - roundSize(left)).slice(0, shownRounds);
  const left = rounds.length - biggest.length;
  return ["", "## Tokens per round of the day",
    ...(left === 0 ? [] : ["", `The ${shownRounds} rounds with the most tokens. Rounds left out: ${left}.`]),
    ...tokenTable("Per round", ["Round", "Commit"], biggest.map((entry) => ({ cells: [
      `${cell(entry.repo)}${entry.pr === null ? "" : `#${entry.pr}`}, ${at(entry.at)}`,
      cell(entry.commit.slice(entry.commit.lastIndexOf("@") + 1).slice(0, 9))], sums: entry.sums }))),
  ];
}

function reportMarkdown(report: ReviewReport): string {
  const { minimumCases, minimumKnownShare } = report.limits;
  const section = (title: string, metrics: Section) => ["", `## ${title}`, "", ...summaryLines(metrics, minimumCases),
    ...seatLines(metrics, minimumCases), ...pullRequestLines(metrics)];
  return [
    `# Review report, ${report.date}`,
    "",
    `Made ${at(report.generatedAt)}. Time zone: ${report.timeZone}.`,
    `Generated by review service version: ${report.reviewServiceVersion}.`,
    `Rates and proposals need ${minimumCases} cases. Pull request comparisons need a known number in ${minimumKnownShare * 100}% of rounds.`,
    "A round cut off before any seat answered is not in the store.",
    ...(report.day.over ? [] : ["The day is not over."]),
    ...(report.day.recorded ? [] : ["No recorded rounds on this day."]),
    ...(report.comparable ? [] : ["Weeks are not comparable per pull request."]),
    "",
    "## Proposals",
    "",
    ...(report.proposals.items.length === 0 ? [report.proposals.status] : report.proposals.items.map((item) => `- ${item}`)),
    ...section("Day", report.day),
    ...tokenLines(report),
    ...section("Last 7 days", report.week),
    ...section("7 days before", report.previousWeek),
    ...roundTokenLines(report),
    ...riskMarkdown(report.risk),
    "",
  ].join("\n");
}

export function queryReviewReport(database: DatabaseSync, date: string, now: string, clock = hostJudgeClock) {
  const report = reportData(database, date, now, clock);
  const risk = report.risk === "unreadable" ? report.risk : riskCounts(report.risk);
  return { ...report, risk, markdown: reportMarkdown(report) };
}
