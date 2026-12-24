import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { ReviewHistoryResult } from "@cairn/contract/fleet";
import { easternDay, reportTimeZone, shiftDay } from "@cairn/contract/report-day";
import * as zod from "zod";
import type { FenceReadinessTimer } from "./connector-uplink/fence-readiness.ts";
import type { NoticeTarget, ReportPrompts } from "./router/report-prompts.ts";

/** Also the start-up delay: machines need this long to reconnect after a restart, as for keel notices. */
export const REVIEW_LINE_CHECK_MS = 5 * 60_000;
const DUE_HOUR = 6;
const FIRST_DAY = "2026-12-17";
const OLDEST_DAYS_BACK = 30;
const SEATS_NAMED = 5;
const REASON_CHARACTERS = 120;

const easternHour = new Intl.DateTimeFormat("en-US", { timeZone: reportTimeZone, hour: "2-digit", hourCycle: "h23" });
const shortDate = new Intl.DateTimeFormat("en-US", { timeZone: "UTC", month: "short", day: "numeric" });
const named = (day: string): string => shortDate.format(Date.parse(`${day}T12:00:00.000Z`));

const daySchema = zod.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
// `owed` holds days before the told day that have not had their numbers; `failureToldOn` is a report morning.
const stateSchema = zod.object({ toldDay: daySchema, owed: zod.array(daySchema).optional(), failureToldOn: daySchema.optional() });
type State = zod.infer<typeof stateSchema>;

const count = zod.number().nullable();
const reportSchema = zod.object({
  date: daySchema,
  day: zod.object({
    rounds: zod.number(),
    seats: zod.array(zod.object({ seat: zod.string(), selected: zod.number(), withoutReview: zod.number() })),
    // A data host on an older release has no token counts.
    tokens: zod.object({ total: zod.array(zod.object({ billing: zod.string(), input: count, output: count, lowerBound: zod.boolean() })) })
      .optional(),
  }),
});
type Report = zod.infer<typeof reportSchema>;
type DayAnswer = Readonly<{ date: string }> & (Readonly<{ report: Report }> | Readonly<{ reason: string }>);

const oneLine = (text: string): string => Array.from(text.replaceAll(/\s+/gu, " ").trim()).slice(0, REASON_CHARACTERS).join("");

function readAnswer(date: string, answer: ReviewHistoryResult): DayAnswer {
  if (answer.outcome !== "tool-result") {
    return { date, reason: "reason" in answer ? answer.reason : answer.outcome };
  }
  const [content] = answer.result.content;
  const text = typeof content?.text === "string" ? content.text : "";
  let body: unknown;
  // Text that is not JSON is the store's own message, or an unreadable report; both are reported below.
  try { body = JSON.parse(text); } catch (error) { if (!(error instanceof SyntaxError)) return { date, reason: oneLine(String(error)) }; }
  if (answer.result.isError === true) {
    const failure = zod.object({ message: zod.string() }).safeParse(body);
    return { date, reason: oneLine(failure.success ? failure.data.message : text) || "the store reported an error" };
  }
  const report = reportSchema.safeParse(body);
  if (!report.success) return { date, reason: "the report cannot be read" };
  return report.data.date === date ? { date, report: report.data } : { date, reason: "the report is for another day" };
}

function seatText(reports: readonly Report[]): string | undefined {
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

function tokenText(reports: readonly Report[]): string | undefined {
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

function heading(dates: readonly string[]): string {
  const first = dates[0]!;
  const last = dates.at(-1)!;
  if (dates.length === 1) return named(first);
  // A range would claim the days between, which may have been told already.
  return shiftDay(first, dates.length - 1) === last ? `${named(first)} to ${named(last)}` : dates.map(named).join(", ");
}

function reviewLine(answers: readonly DayAnswer[], dropped: readonly string[]): string {
  const ended = dropped.length === 0 ? undefined : `No longer tried: ${dropped.map(named).join(", ")}.`;
  if (answers.length === 0) return `Automated notice: review report: ${ended}`;
  const single = answers.length === 1;
  const head = `Automated notice: review report for ${heading(answers.map(({ date }) => date))}:`;
  const reports = answers.flatMap((answer) => "report" in answer ? [answer.report] : []);
  const rounds = reports.reduce((sum, { day }) => sum + day.rounds, 0);
  const empty = reports.filter(({ day }) => day.rounds === 0).map(({ date }) => named(date));
  const parts = [
    rounds > 0 ? `${rounds} panel rounds.` : undefined,
    rounds > 0 ? seatText(reports) : undefined,
    rounds > 0 ? tokenText(reports) : undefined,
    empty.length === 0 ? undefined : single ? "No panel rounds recorded." : `No panel rounds recorded: ${empty.join(", ")}.`,
    ...answers.flatMap((answer) => "reason" in answer
      ? [`Could not be made${single ? "" : ` for ${named(answer.date)}`}: ${answer.reason.replace(/\.$/u, "")}.`] : []),
    ended,
  ];
  return [head, ...parts.filter((part) => part !== undefined)].join(" ");
}

export type DailyReviewLineOptions = Readonly<{
  statePath: string;
  read: (date: string) => Promise<ReviewHistoryResult>;
  /** The designated director's live pane, or undefined when there is none. */
  director: () => NoticeTarget | undefined;
  reports: Pick<ReportPrompts, "submitNotice">;
  diagnostics: (message: unknown) => void;
  now?: (() => number) | undefined;
  timer?: FenceReadinessTimer | undefined;
}>;

/** `typed` is set once a send may have reached the pane, so the line is typed twice at most. */
type Line = { readonly text: string; readonly mark: Partial<State>; typed?: true; done?: true };

/** Sends the director one line each morning about the day before, and about every day not yet told. */
export function dailyReviewLine(options: DailyReviewLineOptions): Readonly<{ check: () => Promise<void>; close: () => void }> {
  const now = options.now ?? Date.now;
  const timer = options.timer ?? ((callback: () => void, delayMs: number) => {
    const handle = setTimeout(callback, delayMs).unref();
    return () => clearTimeout(handle);
  });
  let state: State | undefined;
  let busy = false;
  let closed = false;
  let failedTries = 0;
  // A line that may have been typed, waiting to be sent its one more time.
  let unconfirmed: Line | undefined;
  let cancel: () => void = () => undefined;

  function load(): State {
    const today = easternDay(now());
    const oldest = shiftDay(today, -OLDEST_DAYS_BACK);
    const missing: State = { toldDay: shiftDay(oldest > FIRST_DAY ? oldest : FIRST_DAY, -1) };
    try {
      return stateSchema.parse(JSON.parse(readFileSync(options.statePath, "utf8")));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        options.diagnostics(new Error(`Review line state not read: ${options.statePath}`, { cause: error }));
      }
      return missing;
    }
  }

  function save(mark: Partial<State>): void {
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
    const at = now();
    const today = easternDay(at);
    const hour = Number(easternHour.format(at));
    // A report morning runs from 6:00 AM Eastern to the next.
    const morning = hour >= DUE_HOUR ? today : shiftDay(today, -1);
    const due = shiftDay(morning, -1);
    const { toldDay, owed = [], failureToldOn } = state ??= load();
    const oldest = shiftDay(today, -OLDEST_DAYS_BACK);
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
      text: reviewLine(told, dropped),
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
      const line = unconfirmed ?? await nextLine();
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
