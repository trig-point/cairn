import { z } from "zod";

/** The screen of one move: what it reads and sends. Browser-safe; the plan file is in host-move.ts. */
export const MOVE_PATH = "/move";
export const MOVE_VIEW_API_PATH = "/cairn/move";
export const MOVE_YES_API_PATH = "/cairn/move/yes";
export const MOVE_STOP_API_PATH = "/cairn/move/stop";
export const MOVE_REQUEST_TIMEOUT_MILLISECONDS = 8_000;
export const HOST_MOVE_SWITCH_STEP = "switch";
export const MOVE_JOURNAL_UNREADABLE = "The move journal can't be read";
export const MOVE_DETAILS_UNREADABLE = "The move details can't be read";
export const MOVE_PLAN_UNREADABLE = "The move plan can't be read";

export const MOVE_LINE_MAX_LENGTH = 200;
const lineSchema = z.string().trim().min(1).max(MOVE_LINE_MAX_LENGTH);
const machineSchema = z.strictObject({ nodeId: lineSchema, name: lineSchema });
const agentSchema = z.strictObject({
  name: lineSchema,
  machine: lineSchema,
  kind: z.enum(["lane", "orchestrator"]),
  ends: z.boolean(),
  busy: z.boolean(),
  /** Null when the machine couldn't be asked. */
  unsavedFiles: z.int().nonnegative().nullable(),
});

export const customCodexImageIdSchema = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

export const movePlanSchema = z.strictObject({
  role: z.enum(["host", "gateways"]),
  from: machineSchema,
  to: machineSchema,
  moves: z.array(lineSchema).min(1),
  customCodexImage: customCodexImageIdSchema.optional(),
  away: z.strictObject({ minutes: z.int().positive(), measuredAt: z.iso.datetime() }),
  copyCheckedAt: z.iso.datetime(),
  modelCalls: z.enum(["go-on", "stop"]),
  agents: z.array(agentSchema),
  /** What the move deletes before it starts. */
  leftovers: z.array(lineSchema),
  /** Machines that haven't reported since the host's start, so nobody knows whether one has heard of a newer move. */
  notReported: z.array(machineSchema),
  wayBack: lineSchema,
  /** After a power cut, the new machine goes on only once somebody signs in to Windows. */
  waitsForWindowsSignIn: z.boolean(),
  accepted: z.literal(true).optional(),
  madeAt: z.iso.datetime(),
}).refine(({ from, to }) => from.nodeId !== to.nodeId, "a move needs two machines");
export type MovePlan = z.infer<typeof movePlanSchema>;

/** What the move program has done since the yes, in its own order and words. */
const moveProgressSchema = z.strictObject({
  steps: z.array(z.strictObject({ label: z.string().min(1).max(MOVE_LINE_MAX_LENGTH), state: z.enum(["waiting", "now", "done", "undone", "failed"]),
    detail: z.string().min(1).max(MOVE_LINE_MAX_LENGTH).optional() })),
  /** From here on the new machine is the one that has to answer. */
  switchBegun: z.boolean(),
  started: z.literal(true).optional(),
  end: z.enum(["moved", "stayed"]).nullable(),
  reason: z.string().min(1).max(MOVE_LINE_MAX_LENGTH).optional(),
  agentsWithoutHandoff: z.array(z.strictObject({ name: z.string().min(1), machine: z.string().min(1) })).optional(),
  summary: z.strictObject({ awayMilliseconds: z.int().nonnegative().optional(), connectedMachines: z.int().nonnegative().optional(),
    oldCopyKept: z.boolean().optional(), stoppedAtStep: z.string().min(1).max(MOVE_LINE_MAX_LENGTH).optional() }).optional(),
});
export type MoveProgress = z.infer<typeof moveProgressSchema>;

export const moveStopSchema = z.strictObject({ id: z.string().min(1), startedAt: z.iso.datetime() });
export type MoveStop = z.infer<typeof moveStopSchema>;
export const moveStopResultSchema = z.strictObject({ result: z.enum(["accepted", "too-late", "changed", "busy", "unavailable"]) });
const stop = moveStopSchema.optional();
const run = stop;

export const moveViewSchema = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("none"), recordUnreadable: z.boolean().optional() }),
  z.strictObject({ kind: z.literal("journal"), role: z.enum(["host", "gateways"]), progress: moveProgressSchema,
    programSilent: z.boolean().optional(), yesAccepted: z.boolean().optional(), recordUnreadable: z.boolean().optional(), run, stop }),
  z.strictObject({ kind: z.literal("handoff"), from: z.string().min(1), to: z.string().min(1), at: z.iso.datetime(), pending: z.boolean(), progress: moveProgressSchema.optional(), recordUnreadable: z.boolean().optional(), run }),
  z.strictObject({ kind: z.literal("waiting"), plan: movePlanSchema, reason: z.enum(["program-silent", "time-over", "check-failed"]),
    /** What the move program said when its check failed. */
    because: z.string().optional(), recordUnreadable: z.boolean().optional(), run, stop }),
  /** The time left is relative, so a phone with a wrong clock shows it right. */
  z.strictObject({ kind: z.literal("ready"), plan: movePlanSchema, digest: z.string(), validForMilliseconds: z.number().positive(),
    /** Why the move program refused the yes before this plan. */
    lastRefusal: z.string().optional(), recordUnreadable: z.boolean().optional(), run, stop }),
  z.strictObject({ kind: z.literal("given"), plan: movePlanSchema, at: z.iso.datetime(), programSilent: z.boolean(), progress: moveProgressSchema.optional(), recordUnreadable: z.boolean().optional(), run, stop }),
]);
export type MoveView = z.infer<typeof moveViewSchema>;

export const moveYesSchema = z.strictObject({ digest: z.string().min(1) });

/** Why a yes didn't count, with what the screen shows now. */
export const moveYesRefusalSchema = z.strictObject({
  refused: z.enum(["changed", "program-silent", "time-over", "check-failed", "already-given"]),
  view: moveViewSchema,
});
export type MoveYesRefusal = z.infer<typeof moveYesRefusalSchema>;
