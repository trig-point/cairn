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
const stateSchema = zod.object({ toldDay: daySchema, failureToldOn: daySchema.optional() });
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

function reviewLine(answers: readonly DayAnswer[]): string {
  const first = answers[0]!.date;
  const last = answers.at(-1)!.date;
  const single = answers.length === 1;
  const head = `Automated notice: review report for ${single ? named(first) : `${named(first)} to ${named(last)}`}:`;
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

type Line = Readonly<{ text: string; mark: Partial<State> }>;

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

  function send(target: NoticeTarget, line: Line, again: boolean): void {
    const written = () => {
      if (unconfirmed === line) unconfirmed = undefined;
      save(line.mark);
    };
    options.reports.submitNotice(target, line.text, {
      written,
      settled: (outcome) => {
        busy = false;
        if (outcome === "written") written();
        else if (outcome === "possibly-written") {
          if (again) written();
          else unconfirmed = line;
        }
      },
    });
  }

  async function nextLine(): Promise<Line | undefined> {
    const at = now();
    const today = easternDay(at);
    const due = shiftDay(today, Number(easternHour.format(at)) >= DUE_HOUR ? -1 : -2);
    const { toldDay, failureToldOn } = state ??= load();
    const answers: DayAnswer[] = [];
    for (let date = shiftDay(toldDay, 1); date <= due && !closed; date = shiftDay(date, 1)) {
      answers.push(readAnswer(date, await options.read(date)));
    }
    if (answers.length === 0 || closed) return undefined;
    const failed = answers.findIndex((answer) => "reason" in answer);
    if (failed === -1) {
      failedTries = 0;
      return { text: reviewLine(answers), mark: { toldDay: due } };
    }
    failedTries += 1;
    if (failedTries < 2 || failureToldOn === today) return undefined;
    // Days before the first failed one are told; it and every later day come again with their numbers.
    const told = answers[failed - 1]?.date;
    return { text: reviewLine(answers), mark: { failureToldOn: today, ...(told === undefined ? {} : { toldDay: told }) } };
  }

  async function check(): Promise<void> {
    if (busy || closed) return;
    const target = options.director();
    if (target === undefined) return;
    busy = true;
    let sent = false;
    try {
      const again = unconfirmed;
      unconfirmed = undefined;
      const line = again ?? await nextLine();
      if (line !== undefined && !closed) {
        sent = true;
        send(target, line, again !== undefined);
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
