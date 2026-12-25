import { z } from "zod";

export const MAX_LANE_ATTEMPTS_REPLY_BYTES = 512 * 1024;
export const LANE_ATTEMPTS_PAGE_ROWS = 256;

/** Managed is a placement and the ticket the start was given; a placement alone only says how the machine was picked. */
export function isManagedLaneRow({ placement, ticket }: Readonly<{ placement?: unknown; ticket?: unknown }>): boolean {
  // Only a row saved before tickets were has no ticket field; its start may have had one.
  return typeof placement === "object" && placement !== null && ticket !== null;
}

const cursor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const row = z.object({
  rowid: cursor.positive(),
  phase: z.string().min(1),
  machine: z.string().min(1),
  name: z.string().min(1),
});

const endedAttempt = row.extend({
  kind: z.string().min(1),
  sessionId: z.string().min(1),
  workingDirectory: z.string().min(1).optional(),
  endedAtMs: z.number().int().min(-8.64e15).max(8.64e15).optional(),
  model: z.string().min(1).optional(),
  effort: z.string().min(1).optional(),
  parentName: z.string().min(1).optional(),
  parentNode: z.string().refine(value => value.trim() !== "").optional(),
  managed: z.boolean(),
}).strict().refine(value => value.parentNode === undefined || value.parentName?.trim());

const openAttempt = row.extend({
  state: z.enum(["starting", "open", "pane-open"]),
  sessionId: z.string().min(1).optional(),
}).strict();

const pageRequest = { after: cursor };
export const localLaneAttemptsRequestSchema = z.object({ type: z.literal("lane-attempts.read"), ...pageRequest }).strict();
export const laneAttemptsResultSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("rows"),
    rows: z.array(z.union([endedAttempt, openAttempt])).max(LANE_ATTEMPTS_PAGE_ROWS),
    next: cursor.positive().optional(),
  }).strict(),
  z.object({ kind: z.enum(["unsupported", "sidecar-unreachable", "store-unavailable"]) }).strict(),
]);
const requestId = z.string().min(1).max(128);
export const laneAttemptsRequestFrameSchema = z.object({
  type: z.literal("connector.lane-attempts.read"), requestId, ...pageRequest,
}).strict();
export const laneAttemptsReplyFrameSchema = z.object({
  type: z.literal("connector.lane-attempts.reply"), requestId, result: laneAttemptsResultSchema,
}).strict();

export type AttemptRow = Readonly<z.infer<typeof endedAttempt>>;
export type OpenAttempt = Readonly<z.infer<typeof openAttempt>>;
export type LaneAttemptsResult = z.infer<typeof laneAttemptsResultSchema>;
export type LaneAttemptsRequestFrame = z.infer<typeof laneAttemptsRequestFrameSchema>;
export type LaneAttemptsReplyFrame = z.infer<typeof laneAttemptsReplyFrameSchema>;
