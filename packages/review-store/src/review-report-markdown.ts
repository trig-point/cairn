import type { DatabaseSync } from "node:sqlite";
import { hostJudgeClock } from "./judge-owner.ts";
import type { TokenSum } from "./report-tokens.ts";
import { reportTimeZone } from "./report-window.ts";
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
  const { results, judge, time, afterShip, pullRequests } = metrics;
  const failed = Object.entries(judge.failed).map(([code, count]) => `, failed ${code} ${count}`).join("");
  return [
    `${at(metrics.from)} to ${at(metrics.to)}`,
    "",
    `- Rounds: ${metrics.rounds}. Bot rounds: ${metrics.botRounds}. Dated by record time: ${metrics.datedByRecord}`,
    `- Results: SHIP ${results.ship}, HOLD ${results.hold}, result not recorded ${results.notRecorded}`,
    `- Known PR number: ${share(metrics.knownPr, metrics.rounds, minimum)}`,
    `- Pull requests: ${pullRequests.count}. With 3 or more reviewed commits: ${pullRequests.threeOrMoreCommits}`,
    `- Lost rounds: ${metrics.lostRounds}`,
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

const sumCells = (sum: TokenSum) => {
  const shown = (tokens: number) => sum.knownRuns === 0 ? "unknown" : `${sum.lowerBound ? "at least " : ""}${tokens}`;
  return [sum.billing, shown(sum.input), shown(sum.cached), shown(sum.output), sum.unknownRuns];
};

type TokenRow = { cells: (string | number)[]; sums: TokenSum[]; after?: string };

function tokenTable(title: string, names: string[], rows: TokenRow[], after?: string): string[] {
  const head = [...names, "Billing", "Input", "Of it cached", "Output", "Runs with unknown tokens", ...(after === undefined ? [] : [after])];
  const line = (cells: (string | number)[]) => `| ${cells.join(" | ")} |`;
  return ["", `### ${title}`, "", line(head), line(head.map(() => "---")), ...rows.flatMap((row) => row.sums.map((sum) =>
    line([...row.cells, ...sumCells(sum), ...(row.after === undefined ? [] : [row.after])])))];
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
    unknown === "" ? "Every run has known tokens." : `Tokens are unknown for these runs, so the totals are too low: ${unknown}.`,
    "Claude cache writes are not stored. Each billing is summed apart.",
    ...tokenTable("Total", [], [{ cells: [], sums: tokens.total }]),
    ...tokenTable("Per seat and model", ["Seat", "Model"], tokens.seats.map((entry) => ({ cells: [cell(entry.seat), cell(entry.model)],
      sums: entry.sums, after: findings.get(entry.seat) ?? "not counted" })), "Findings accepted by the recorder (seat)"),
    ...tokenTable("Per pull request", ["Pull request", "Rounds"], tokens.pullRequests.map((entry) =>
      ({ cells: [cell(entry.name ?? "no PR number"), entry.rounds], sums: entry.sums }))),
    ...tokenTable("Per round", ["Round", "Commit"], tokens.rounds.map((entry) => ({ cells: [
      `${cell(entry.repo)}${entry.pr === null ? "" : `#${entry.pr}`}, ${at(entry.at)}`, cell(entry.commit.slice(0, 9))], sums: entry.sums }))),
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
    "",
  ].join("\n");
}

export function queryReviewReport(database: DatabaseSync, date: string, now: string, clock = hostJudgeClock) {
  const report = reportData(database, date, now, clock);
  return { ...report, markdown: reportMarkdown(report) };
}
