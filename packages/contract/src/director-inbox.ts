import { z } from "zod";
import { validateDirectorReport, validateDirectorStatus, type DirectorReport, type DirectorStatus } from "./director-report.ts";
export type { DirectorReport, DirectorStatus } from "./director-report.ts";

export const DIRECTOR_INBOX_MAX_UNREAD_ENTRIES = 20;
export const DIRECTOR_INBOX_MAX_UNREAD_BYTES = 8 * 1024;
export const DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS = 200;
export const DIRECTOR_MESSAGE_MAX_BYTES = 6_000;

const nonEmpty = z.string().min(1);
/** A message one agent sent to the director. The host alone writes it, so no request schema accepts it. */
const directorMessageSchema = z.strictObject({
  kind: z.literal("message"),
  text: nonEmpty,
  from: z.strictObject({ name: nonEmpty, machine: nonEmpty }),
});
export type DirectorMessage = z.infer<typeof directorMessageSchema>;
export type DirectorEntryBody = DirectorReport | DirectorMessage;

// The sidecar supplies the actual posting time when it accepts a blocked report.
export const directorInboxReportSchema = z.unknown().transform((value, context): DirectorReport => {
  const result = validateDirectorReport(value, "wire");
  if (result.ok) return result.entry;
  context.addIssue({ code: "custom", message: result.reason });
  return z.NEVER;
});

export const directorInboxStatusSchema = z.unknown().transform((value, context): DirectorStatus => {
  const result = validateDirectorStatus(value);
  if (result.ok) return result.entry;
  context.addIssue({ code: "custom", message: result.reason });
  return z.NEVER;
});

export const directorInboxEntryBodySchema = z.unknown().transform((value, context): DirectorEntryBody => {
  if (typeof value !== "object" || value === null || !("kind" in value) || value.kind !== "message") {
    const report = directorInboxReportSchema.safeParse(value);
    if (report.success) return report.data;
    context.addIssue({ code: "custom", message: report.error.issues[0]!.message });
    return z.NEVER;
  }
  const message = directorMessageSchema.safeParse(value);
  if (message.success) return message.data;
  context.addIssue({ code: "custom", message: message.error.issues[0]!.message });
  return z.NEVER;
});
