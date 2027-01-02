import { z } from "zod";
import { AGENT_ROLES } from "./agent-role.ts";
import { PROMPT_SENDER_RELATIONS } from "./prompt-sender.ts";
import { validateDirectorReport, validateDirectorStatus, type DirectorReport, type DirectorStatus } from "./director-report.ts";
export type { DirectorReport, DirectorStatus } from "./director-report.ts";

export const DIRECTOR_INBOX_MAX_UNREAD_ENTRIES = 20;
export const DIRECTOR_INBOX_MAX_UNREAD_BYTES = 8 * 1024;
export const FLEET_AGENTS_MAX_BYTES = 256 * 1024;
export const DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS = 200;
export const DIRECTOR_MESSAGE_MAX_BYTES = 6_000;
export const DIRECTOR_RESET_NOTICE_SENDER = "reset-news";

const nonEmpty = z.string().min(1);
export const HOST_INBOX_LIMITS = Object.freeze({
  boxEntries: 128,
  boxBytes: 4 * 1024 * 1024,
  pageEntries: DIRECTOR_INBOX_MAX_UNREAD_ENTRIES,
  pageBytes: DIRECTOR_INBOX_MAX_UNREAD_BYTES,
});

export const inboxJsonBytes = (value: unknown): number => new TextEncoder().encode(JSON.stringify(value)).byteLength;

export const HOST_INBOX_BOXES = ["lanes", "orchestrators"] as const;
const boxSchema = z.enum(HOST_INBOX_BOXES);
const prioritySchema = z.enum(["director", "normal"]);
const stableRef = z.object({ kind: z.enum(["cairn", "session"]), node: nonEmpty, value: nonEmpty });
const urgentSchema = z.object({ kind: nonEmpty, reason: nonEmpty });
const urgentReasonSchema = z.string().max(DIRECTOR_INBOX_MAX_WAKE_PROBLEM_CHARS)
  .regex(/^(?=.*\S)[^\p{Cc}\p{Cf}\u2028\u2029]+(?![\s\S])/u);
export const URGENT_PROMPT_KINDS = ["live-fault", "operator-waiting"] as const;
export const urgentPromptSchema = z.strictObject({
  kind: z.enum(URGENT_PROMPT_KINDS),
  reason: urgentReasonSchema,
});
export type UrgentPromptMark = z.infer<typeof urgentPromptSchema>;
export const liveFaultSchema = z.strictObject({
  kind: z.literal("live-fault"),
  reason: urgentReasonSchema,
});
export type LiveFault = z.infer<typeof liveFaultSchema>;
const completionSchema = z.object({ generation: z.int().nonnegative(), sequence: z.int().nonnegative() });
export type HostInboxBox = z.infer<typeof boxSchema>;
export type HostInboxPriority = z.infer<typeof prioritySchema>;
export type HostInboxUrgent = z.infer<typeof urgentSchema>;
/** The producer keeps the generation and sequence across replay. A counter reset needs a newer generation. */
export type TurnCompletionIdentity = z.infer<typeof completionSchema>;

const inboxFields = {
  id: nonEmpty, seq: z.int().positive(), recipientRef: stableRef, box: boxSchema, priority: prioritySchema,
  text: nonEmpty, postedAt: z.iso.datetime(), readAt: z.iso.datetime().nullable(), ackedAt: z.iso.datetime().nullable(),
  wakeProblem: nonEmpty.nullable(),
};

export const hostInboxEntrySchema = z.discriminatedUnion("kind", [
  z.object({ ...inboxFields, kind: z.literal("message"), source: z.literal("agent"),
    senderRef: stableRef, senderName: nonEmpty, senderMachine: nonEmpty, senderRole: z.enum(AGENT_ROLES).optional(),
    senderRelation: z.enum(PROMPT_SENDER_RELATIONS).optional(),
    urgentAttempt: z.object({ id: nonEmpty, at: z.iso.datetime(), status: z.enum(["typed", "unconfirmed"]) }).optional(), question: z.boolean(), urgent: urgentSchema.optional() }),
  z.object({ ...inboxFields, kind: z.literal("notice"), source: z.literal("host"),
    subjectLaneRef: stableRef, noticeKind: nonEmpty, completionIdentity: completionSchema }),
]);
export type HostInboxEntry = z.infer<typeof hostInboxEntrySchema>;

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
