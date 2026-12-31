import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import {
  easternDay, reportTimeZone, shiftDay, reviewLineStateSchema, reviewReportFiguresSchema, type ReviewLineState, type ReviewReportFigures,
} from "@cairn/contract/review-report";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import { reviewStoreAnswer, type HostReviewResult } from "./host-review-reads.ts";
import type { NoticeTarget, ReportPrompts } from "./router/report-prompts.ts";

/** Also the start-up delay: machines need this long to reconnect after a restart, as for keel notices. */
export const REVIEW_LINE_CHECK_MS = 5 * 60_000;
const DUE_HOUR = 6;
const FIRST_DAY = "2026-12-17";
const OLDEST_DAYS_BACK = 30;
const SEATS_NAMED = 5;
const REASONS_NAMED = 5;

const easternHour = new Intl.DateTimeFormat("en-US", { timeZone: reportTimeZone, hour: "2-digit", hourCycle: "h23" });
const shortDate = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const named = (day: string): string => shortDate.format(Date.parse(`${day}T12:00:00.000Z`));

type DayAnswer = Readonly<{ date: string }> & (Readonly<{ report: ReviewReportFigures }> | Readonly<{ reason: string }>);

function readAnswer(date: string, answer: HostReviewResult): DayAnswer {
  const stored = reviewStoreAnswer(answer);
  if ("reason" in stored) return { date, reason: stored.reason };
  const report = reviewReportFiguresSchema.safeParse(stored.body);
  if (!report.success) return { date, reason: "the report cannot be read" };
  return report.data.date === date ? { date, report: report.data } : { date, reason: "the report is for another day" };
}

function seatText(reports: readonly ReviewReportFigures[]): string | undefined {
  const seats = new Map<string, { selected: number; missed: number }>();
  for (const { day } of reports) {
    for (const { seat, selected, withoutReview } of day.seats) {
      const sum = seats.get(seat) ?? { selected: 0, missed: 0 };
      seats.set(seat, { selected: sum.selected + selected, missed: sum.missed + withoutReview });
    }
  }
  const failed = [...seats].filter(([, sum]) => sum.missed > 0).sort((left, right) => right[1].missed - left[1].missed);
  if (failed.length === 0) return undefined;
  const listed = failed.slice(0, SEATS_NAMED).map(([seat, sum]) => `${seat} ${sum.missed} of ${sum.selected}`);
  if (failed.length > SEATS_NAMED) listed.push(`${failed.length - SEATS_NAMED} more`);
  return `Seats with no review: ${listed.join(", ")}.`;
}

function tokenText(reports: readonly ReviewReportFigures[]): string | undefined {
  const bills = new Map<string, { tokens: number; atLeast: boolean }>();
  for (const { day } of reports) {
    for (const { billing, input, output, lowerBound } of day.tokens?.total ?? []) {
      const sum = bills.get(billing) ?? { tokens: 0, atLeast: false };
      bills.set(billing, { tokens: sum.tokens + (input ?? 0) + (output ?? 0),
        atLeast: sum.atLeast || lowerBound || input === null || output === null });
    }
  }
  if (bills.size === 0) return undefined;
  return `Tokens: ${[...bills].map(([billing, sum]) => `${billing} ${sum.atLeast ? "at least " : ""}${sum.tokens}`).join(", ")}.`;
}

function workerText(reports: readonly ReviewReportFigures[]): string | undefined {
  const reasons = new Map<string, number>();
  let noAnswer = 0;
  for (const { day } of reports) {
    noAnswer += day.unknownWorker?.noAnswer ?? 0;
    for (const { reason, runs } of day.unknownWorker?.reasons ?? []) reasons.set(reason, (reasons.get(reason) ?? 0) + runs);
  }
  const listed = [...reasons].sort((left, right) => right[1] - left[1]).slice(0, REASONS_NAMED).map(([reason, runs]) => `${reason}: ${runs}`);
  if (reasons.size > REASONS_NAMED) listed.push(`${reasons.size - REASONS_NAMED} more`);
  const parts = [
    listed.length === 0 ? undefined : `Started without knowing who works on the pull request: ${listed.join("; ")}.`,
    noAnswer === 0 ? undefined : `Rounds with no answer on who works: ${noAnswer}.`,
  ].filter((part) => part !== undefined);
  return parts.length === 0 ? undefined : parts.join(" ");
}

function heading(dates: readonly string[]): string {
  const first = dates[0]!;
  const last = dates.at(-1)!;
  if (dates.length === 1) return named(first);
  // A range would claim the days between, which may have been told already.
  return shiftDay(first, dates.length - 1) === last ? `${named(first)} to ${named(last)}` : dates.map(named).join(", ");
}

function figures(reports: readonly ReviewReportFigures[], single: boolean): string[] {
  const rounds = reports.reduce((sum, { day }) => sum + day.rounds, 0);
  const empty = reports.filter(({ day }) => day.rounds === 0).map(({ date }) => named(date));
  return [
    rounds > 0 ? `${rounds} panel rounds.` : undefined,
    rounds > 0 ? seatText(reports) : undefined,
    rounds > 0 ? tokenText(reports) : undefined,
    workerText(reports),
    empty.length === 0 ? undefined : single ? "No panel rounds recorded." : `No panel rounds recorded: ${empty.join(", ")}.`,
  ].filter((part) => part !== undefined);
}

function reviewLine(answers: readonly DayAnswer[], owed: readonly string[], dropped: readonly string[]): string {
  // A day that was owed and now works stands alone, so its numbers are never summed with another day's.
  let late = answers.flatMap((answer) => "report" in answer && owed.includes(answer.date) ? [answer.report] : []);
  let current = answers.filter((answer) => !late.some(({ date }) => date === answer.date));
  if (current.length === 0 && late.length === 1) [current, late] = [[...answers], []];
  const single = current.length === 1;
  const head = current.length === 0 ? "Automated notice: review report:"
    : `Automated notice: review report for ${heading(current.map(({ date }) => date))}:`;
  return [
    head,
    ...figures(current.flatMap((answer) => "report" in answer ? [answer.report] : []), single),
    ...current.flatMap((answer) => "reason" in answer
      ? [`Could not be made${single ? "" : ` for ${named(answer.date)}`}: ${answer.reason.replace(/\.$/u, "")}.`] : []),
    ...late.flatMap((report) => [`For ${named(report.date)}:`, ...figures([report], true)]),
    ...(dropped.length === 0 ? [] : [`No longer tried: ${dropped.map(named).join(", ")}.`]),
  ].join(" ");
}

/** A report morning runs from 6:00 AM Eastern to the next. */
function reportMorning(at: number): Readonly<{ hour: number; morning: string }> {
  const today = easternDay(at);
  const hour = Number(easternHour.format(at));
  return { hour, morning: hour >= DUE_HOUR ? today : shiftDay(today, -1) };
}

export type DailyReviewLineOptions = Readonly<{
  statePath: string;
  read: (date: string) => Promise<HostReviewResult>;
  /** The designated director's live pane, or undefined when there is none. */
  director: () => NoticeTarget | undefined;
  reports: Pick<ReportPrompts, "submitNotice">;
  diagnostics: (message: unknown) => void;
  now?: (() => number) | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

/** `typed` is set once a send may have reached the pane, so the line is typed twice at most. */
type Line = { readonly text: string; readonly mark: Partial<ReviewLineState>; typed?: true; done?: true };

/** Sends the director one line each morning about the day before, and about every day not yet told. */
export function dailyReviewLine(options: DailyReviewLineOptions): Readonly<{ check: () => Promise<void>; close: () => void }> {
  const now = options.now ?? Date.now;
  const timer = options.timer ?? ((callback: () => void, delayMs: number) => {
    const handle = setTimeout(callback, delayMs).unref();
    return () => clearTimeout(handle);
  });
  let state: ReviewLineState | undefined;
  let busy = false;
  let closed = false;
  let failedTries = 0;
  // A line that may have been typed, waiting to be sent its one more time.
  let unconfirmed: Line | undefined;
  let cancel: () => void = () => undefined;

  function load(): ReviewLineState {
    const today = easternDay(now());
    const oldest = shiftDay(today, -OLDEST_DAYS_BACK);
    const missing: ReviewLineState = { toldDay: shiftDay(oldest > FIRST_DAY ? oldest : FIRST_DAY, -1) };
    try {
      return reviewLineStateSchema.parse(JSON.parse(readFileSync(options.statePath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        options.diagnostics(new Error(`Review line state not read: ${options.statePath}`, { cause: error }));
      }
      return missing;
    }
  }

  function save(mark: Partial<ReviewLineState>): void {
    const current = state ??= load();
    // A late receipt never moves the told day back.
    const toldDay = mark.toldDay !== undefined && mark.toldDay > current.toldDay ? mark.toldDay : current.toldDay;
    state = { ...current, ...mark, toldDay };
    try {
      mkdirSync(dirname(options.statePath), { recursive: true });
      writeFileSync(`${options.statePath}.tmp`, JSON.stringify(state), { mode: 0o600 });
      renameSync(`${options.statePath}.tmp`, options.statePath);
    } catch (error) {
      options.diagnostics(new Error(`Review line state not saved: ${options.statePath}`, { cause: error }));
    }
  }

  function send(target: NoticeTarget, line: Line): void {
    const written = () => {
      if (unconfirmed === line) unconfirmed = undefined;
      // A receipt that arrives after a later line must not bring its days back.
      if (line.done === true) return;
      line.done = true;
      save(line.mark);
    };
    // The daily review line is addressed only to the designated director.
    options.reports.submitNotice(target, line.text, {
      written,
      settled: (outcome) => {
        busy = false;
        if (outcome === "written") written();
        else if (outcome === "possibly-written") {
          if (line.typed === true) written();
          else {
            line.typed = true;
            unconfirmed = line;
          }
        }
      },
    });
  }

  async function nextLine(): Promise<Line | undefined> {
    const { hour, morning } = reportMorning(now());
    const due = shiftDay(morning, -1);
    const { toldDay, owed = [], failureToldOn } = state ??= load();
    const oldest = shiftDay(morning, -OLDEST_DAYS_BACK);
    const dropped = owed.filter((date) => date < oldest);
    const dates = owed.filter((date) => date >= oldest);
    for (let date = shiftDay(toldDay, 1); date <= due; date = shiftDay(date, 1)) dates.push(date);
    const answers: DayAnswer[] = [];
    for (const date of dates) {
      if (closed) return undefined;
      answers.push(readAnswer(date, await options.read(date)));
    }
    const failed = answers.flatMap((answer) => "reason" in answer ? [answer.date] : []);
    failedTries = failed.length === 0 ? 0 : failedTries + 1;
    // One failed try says nothing yet, and nothing about a failure is said between midnight and 6:00.
    if (failed.length > 0 && failedTries < 2) return undefined;
    const tellFailure = failed.length > 0 && hour >= DUE_HOUR && failureToldOn !== morning;
    const told = tellFailure ? answers : answers.filter((answer) => "report" in answer);
    if (told.length === 0 && dropped.length === 0) return undefined;
    return {
      text: reviewLine(told, owed, dropped),
      mark: { toldDay: due, owed: failed, ...(tellFailure ? { failureToldOn: morning } : {}) },
    };
  }

  async function check(): Promise<void> {
    if (busy || closed) return;
    busy = true;
    let sent = false;
    try {
      const target = options.director();
      if (target === undefined) return;
      let line = unconfirmed;
      if (line?.mark.failureToldOn !== undefined) {
        const { hour, morning } = reportMorning(now());
        if (hour < DUE_HOUR) return;
        // A new morning has its own line, so yesterday's second try is dropped.
        if (morning !== line.mark.failureToldOn) {
          line.done = true;
          unconfirmed = line = undefined;
        }
      }
      line ??= await nextLine();
      if (line !== undefined && !closed) {
        sent = true;
        send(target, line);
      }
    } catch (error) {
      sent = false;
      options.diagnostics(new Error("Review line not sent", { cause: error }));
    } finally {
      if (!sent) busy = false;
    }
  }

  function schedule(): void {
    cancel = timer(() => { void check().finally(() => { if (!closed) schedule(); }); }, REVIEW_LINE_CHECK_MS);
  }
  schedule();

  return { check, close: () => { closed = true; cancel(); } };
}
