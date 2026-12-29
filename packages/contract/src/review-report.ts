import * as zod from "zod";

/** The review report's calendar: every report day is an Eastern day. */
export const reportTimeZone = "America/New_York";

const easternDate = new Intl.DateTimeFormat("en-CA", { timeZone: reportTimeZone, year: "numeric", month: "2-digit", day: "2-digit" });

export function easternDay(instant: number): string {
  return easternDate.format(instant);
}

export function shiftDay(day: string, days: number): string {
  const date = new Date(`${day}T00:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

const day = zod.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const count = zod.number().nullable();

/** The morning line's state file. `owed` holds days before the told day that have not had their numbers. */
export const reviewLineStateSchema = zod.object({ toldDay: day, owed: zod.array(day).optional(), failureToldOn: day.optional() });
export type ReviewLineState = zod.infer<typeof reviewLineStateSchema>;

/** The fields of a `review_report` body that the morning line reads. */
export const reviewReportFiguresSchema = zod.object({
  date: day,
  day: zod.object({
    rounds: zod.number(),
    seats: zod.array(zod.object({ seat: zod.string(), selected: zod.number(), withoutReview: zod.number() })),
    // Absent from a data host on an older release.
    unknownWorker: zod.object({ reasons: zod.array(zod.object({ reason: zod.string(), runs: zod.number() })), noAnswer: zod.number() })
      .optional(),
    // A data host on an older release has no token counts.
    tokens: zod.object({ total: zod.array(zod.object({ billing: zod.string(), input: count, output: count, lowerBound: zod.boolean() })) })
      .optional(),
  }),
});
export type ReviewReportFigures = zod.infer<typeof reviewReportFiguresSchema>;

export const storeFailureSchema = zod.object({ message: zod.string() });

const reply = zod.object({ isError: zod.literal(true).optional(), content: zod.tuple([zod.object({ text: zod.string() })]) });
const markdownBody = zod.object({ date: zod.string(), markdown: zod.string() });

/** The Markdown of a tool result that holds this day's report; undefined when it is anything else. */
export function reportMarkdownFor(date: string, toolResult: string): string | undefined {
  try {
    const { isError, content } = reply.parse(JSON.parse(toolResult));
    const report = markdownBody.parse(JSON.parse(content[0].text));
    return isError !== true && report.date === date ? report.markdown : undefined;
  } catch (error) {
    if (error instanceof SyntaxError || error instanceof zod.ZodError) return undefined;
    throw error;
  }
}
