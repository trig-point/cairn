import { z } from "zod";

/** Why a ticket's start is held, as the host reads it. Each one that holds has an identity or says it has none. */
export type StartReason = Readonly<{ holds: boolean }> & (
  | Readonly<{ kind: "plan-task"; repository: string; change: string; task: string; ticket?: string | undefined }>
  | Readonly<{ kind: "wait"; words: string; where: "plan"; repository: string; change: string; task: string }>
  | Readonly<{ kind: "wait"; words: string; where: "description" }>
  | Readonly<{ kind: "blocker"; connectionId: string; issueId?: string | undefined; ticket: string }>
  | Readonly<{ kind: "finished" }>);

/** What a lift covers. Never display text or a time, so the same reason read again is the same one. */
export type StopReason =
  | Readonly<{ kind: "plan-task"; repository: string; change: string; task: string; ticket: string | null }>
  | Readonly<{ kind: "blocker"; connectionId: string; issueId: string }>
  | Readonly<{ kind: "wait"; where: "plan"; repository: string; change: string; task: string; words: string }>
  | Readonly<{ kind: "wait"; where: "description"; words: string }>
  | Readonly<{ kind: "design-decision"; decisionId: string; line: string }>;

/** What is held. The half for commits joins here. */
export type StopSubject = Readonly<{ kind: "start"; connectionId: string; issueId: string }>;

/** Undefined for what nobody can lift: a finished ticket holds nothing, and a blocker known only by its key can't be told apart. */
export function stopReasonOf(reason: StartReason): StopReason | undefined {
  switch (reason.kind) {
    case "plan-task":
      return { kind: "plan-task", repository: reason.repository, change: reason.change, task: reason.task, ticket: reason.ticket ?? null };
    case "blocker":
      return reason.issueId === undefined ? undefined : { kind: "blocker", connectionId: reason.connectionId, issueId: reason.issueId };
    case "wait":
      return reason.where === "description" ? { kind: "wait", where: "description", words: reason.words }
        : { kind: "wait", where: "plan", repository: reason.repository, change: reason.change, task: reason.task, words: reason.words };
    case "finished":
      return undefined;
  }
}

/** One string for each distinct reason. */
export function stopReasonKey(reason: StopReason): string {
  switch (reason.kind) {
    case "plan-task": return JSON.stringify([reason.kind, reason.repository, reason.change, reason.task, reason.ticket]);
    case "blocker": return JSON.stringify([reason.kind, reason.connectionId, reason.issueId]);
    case "wait":
      return reason.where === "description" ? JSON.stringify([reason.kind, reason.where, reason.words])
        : JSON.stringify([reason.kind, reason.where, reason.repository, reason.change, reason.task, reason.words]);
    case "design-decision": return JSON.stringify([reason.kind, reason.decisionId, reason.line.replace(/\s+/g, " ").trim()]);
  }
}

export const stopSubjectKey = ({ kind, connectionId, issueId }: StopSubject): string => JSON.stringify([kind, connectionId, issueId]);

export type CoveringLift = Readonly<{
  id: string; by: string; reasons: readonly Readonly<{ reason: StopReason }>[]; takenBack?: unknown;
}>;

/** What still holds and who lifted the rest. `lifts` are those of one subject, oldest first. */
export function reasonsLeft<Lift extends CoveringLift>(reasons: readonly StartReason[], lifts: readonly Lift[]):
  Readonly<{ left: StartReason[]; lifted: Readonly<{ reason: StartReason; lift: Lift }>[] }> {
  const covering = new Map<string, Lift>();
  for (const lift of lifts) {
    if (lift.takenBack !== undefined) continue;
    for (const { reason } of lift.reasons) covering.set(stopReasonKey(reason), lift);
  }
  const left: StartReason[] = [];
  const lifted: { reason: StartReason; lift: Lift }[] = [];
  for (const reason of reasons) {
    const identity = stopReasonOf(reason);
    const lift = identity === undefined ? undefined : covering.get(stopReasonKey(identity));
    if (lift === undefined) left.push(reason);
    else lifted.push({ reason, lift });
  }
  return { left, lifted };
}

export const LIFTED_STOPS_API_PATH = "/cairn/stops";
export const LIFT_TICKET_API_PATH = "/cairn/stops/ticket";
export const LIFT_STOP_API_PATH = "/cairn/stops/lift";
export const TAKE_BACK_LIFT_API_PATH = "/cairn/stops/take-back";
export const START_STOPS_SWITCH_API_PATH = "/cairn/stops/start-switch";
export const LIFT_WHY_MAX_CHARS = 1_000;

export const startStopsSwitchSchema = z.strictObject({
  /** "not-read" means the host has not yet read the switch, so starts go on without waiting. */
  state: z.enum(["on", "off", "not-read"]),
  by: z.string().nullable(),
  at: z.iso.datetime().nullable(),
});
export type StartStopsSwitch = z.infer<typeof startStopsSwitchSchema>;

export const startStopsSwitchRequestSchema = z.strictObject({ enabled: z.boolean() });

const subjectSchema = z.strictObject({ kind: z.literal("start"), connectionId: z.string(), issueId: z.string() });
/** One lift as the host keeps it. Only `takenBack` is ever added later. */
export const liftSchema = z.strictObject({
  id: z.string(),
  subject: subjectSchema,
  /** The ticket's key when the lift was given. */
  ticket: z.string(),
  reasons: z.array(z.strictObject({ reason: z.custom<StopReason>((value) => typeof value === "object" && value !== null), text: z.string() })),
  why: z.string(),
  by: z.string(),
  at: z.iso.datetime(),
  takenBack: z.strictObject({ at: z.iso.datetime(), by: z.string() }).optional(),
});
export type Lift = z.infer<typeof liftSchema>;

const shownSchema = z.strictObject({ text: z.string(), liftable: z.boolean() });
/** One ticket's stops, read fresh. `subject` and `digest` go back unchanged with a lift. */
export const ticketStopsSchema = z.strictObject({
  ticket: z.string(),
  subject: subjectSchema.optional(),
  digest: z.string().optional(),
  holds: z.array(shownSchema),
  unread: z.array(z.string()),
  lifted: z.array(liftSchema),
});
export type TicketStops = z.infer<typeof ticketStopsSchema>;

export const liftedStopsSchema = z.strictObject({
  /** "not-read" says nothing about whether a start waits. */
  starts: z.enum(["read", "not-read"]),
  /** "not-read" says nothing about whether any stop was lifted; an empty lifts list never stands for it. */
  liftsState: z.enum(["read", "not-read"]),
  startStops: startStopsSwitchSchema,
  waiting: z.array(z.strictObject({
    ticket: z.string(), outcome: z.enum(["started", "not-sent", "failed", "unconfirmed"]).nullable(), reasons: z.array(z.string()),
    /** Lifts in force now cover every reason of this start, so they count from the next one. */
    liftedSince: z.boolean(),
    /** True when the host refused this waiting start. */
    refused: z.boolean(),
    /** True when work on the ticket had already begun before this waiting start. */
    workBegan: z.boolean(),
  })),
  lifts: z.array(z.strictObject({ ...liftSchema.shape, agentStarted: z.boolean().nullable() })),
});
export type LiftedStops = z.infer<typeof liftedStopsSchema>;

export const liftRequestSchema = z.strictObject({
  ticket: z.string(), subject: subjectSchema, digest: z.string(), why: z.string().trim().min(1).max(LIFT_WHY_MAX_CHARS),
});
export const takeBackRequestSchema = z.strictObject({ id: z.string() });
