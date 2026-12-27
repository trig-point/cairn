import { z } from "zod";
import { validateDirectorReport, validateDirectorStatus, type DirectorReport, type DirectorStatus } from "./director-report.ts";
export type { DirectorReport, DirectorStatus } from "./director-report.ts";

export const DIRECTOR_INBOX_MAX_UNREAD_ENTRIES = 20;
export const DIRECTOR_INBOX_MAX_UNREAD_BYTES = 8 * 1024;
export const DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS = 200;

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
