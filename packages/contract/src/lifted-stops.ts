import { z } from "zod";
import { githubPullRequestRequestSchema, githubRepositoryNameSchema } from "./github-pull-request.ts";
import { isInconclusiveCheckAnswer, type RequiredCheckAnswer } from "./readiness-checks.ts";
import type { MayMergeAnswer } from "./tracked-work-pull-request.ts";

/** Why a ticket's start is held, as the host reads it. Each one that holds has an identity or says it has none. */
export type StartReason = Readonly<{ holds: boolean }> & (
  | Readonly<{ kind: "plan-task"; repository: string; change: string; task: string; ticket?: string | undefined }>
  | Readonly<{ kind: "wait"; words: string; where: "plan"; repository: string; change: string; task: string }>
  | Readonly<{ kind: "wait"; words: string; where: "description" }>
  | Readonly<{ kind: "blocker"; connectionId: string; issueId?: string | undefined; ticket: string }>
  | Readonly<{ kind: "design-decision"; decisionId: string; line: string; evidenceHash: string; words?: string; saidAt?: string }>
  | Readonly<{ kind: "finished" }>);

export type MergeReason = MayMergeAnswer["reasons"][number];
type MergeReviewHold = Readonly<{ commit: string; machine: string; runId: string; reviewer: string }>;
type MergeReviewRun = Readonly<{ commit: string; machine: string; runId: string }>;
type MergeReviewFinding = Readonly<{ commit: string; round: string; id: string; critical: boolean | null; touches: readonly string[] | null }>;
type MergeReviewState = NonNullable<MergeReason["reviewState"]>;
type MergeRepairResult = NonNullable<MergeReason["repair"]>["result"];

/** What a lift covers. Never display text or a time, so the same reason read again is the same one. */
export type StopReason =
  | Readonly<{ kind: "plan-task"; repository: string; change: string; task: string; ticket: string | null }>
  | Readonly<{ kind: "blocker"; connectionId: string; issueId: string }>
  | Readonly<{ kind: "wait"; where: "plan"; repository: string; change: string; task: string; words: string }>
  | Readonly<{ kind: "wait"; where: "description"; words: string }>
  | Readonly<{ kind: "design-decision"; decisionId: string; line: string; evidenceHash?: string }>
  | Readonly<{ kind: "required-check"; name: string; app: number | null; checkRun: number | null; workflowRun: number | null; answer: RequiredCheckAnswer }>
  | Readonly<{ kind: "review"; reviewState: MergeReviewState | null; reviewed: string | null; openHolds: readonly MergeReviewHold[]; unrecordedRuns: readonly MergeReviewRun[]; findings?: readonly MergeReviewFinding[] }>
  | Readonly<{ kind: "finding"; commit: string; round: string; id: string; critical: boolean | null; touches: readonly string[] | null }>
  | Readonly<{ kind: "repair-check"; pr: number; head: string; targetBranch: string; reviewDigest: string | null; result: MergeRepairResult; cause: string | null }>
  | Readonly<{ kind: "review-size" } & NonNullable<MergeReason["shortfall"]>>
  | Readonly<{ kind: "pr-size" } & NonNullable<MergeReason["prSize"]>>;

export type StartStopSubject = Readonly<{ kind: "start"; connectionId: string; issueId: string }>;
export type MergeStopSubject = Readonly<{ kind: "merge"; repository: string; number: number; targetBranch: string; commit: string }>;
/** What is held: a ticket's starts, or one pull request at one target branch and commit. */
export type StopSubject = StartStopSubject | MergeStopSubject;
export type MergeStopEntry = Readonly<{ reason: StopReason; text: string }>;

/** Undefined for what nobody can lift: a finished ticket holds nothing, and a blocker known only by its key can't be told apart. */
export function stopReasonOf(reason: StartReason): StopReason | undefined {
  switch (reason.kind) {
    case "design-decision":
      return { kind: reason.kind, decisionId: reason.decisionId, line: reason.line, evidenceHash: reason.evidenceHash };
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

function checkStopEntry(reason: MergeReason): readonly MergeStopEntry[] {
  const check = reason.check;
  if (check === undefined || check.reason === "mergeable-unknown" || isInconclusiveCheckAnswer(check.answer)) return [];
  return [{
    reason: {
      kind: "required-check", name: check.name, app: check.app,
      checkRun: check.checkRun ?? null, workflowRun: check.workflowRun ?? null, answer: check.answer,
    },
    text: reason.missing,
  }];
}

function normalizeFinding(finding: NonNullable<MergeReason["findings"]>[number]): MergeReviewFinding {
  return {
    commit: finding.commit,
    round: finding.round,
    id: finding.id,
    critical: finding.critical ?? null,
    touches: finding.touches === undefined ? null : [...new Set(finding.touches)].sort(),
  };
}

function reviewStopEntry(reason: MergeReason): readonly MergeStopEntry[] {
  if (
    reason.openHolds === undefined
    || reason.unrecordedRuns === undefined
    || reason.reviewState === "not-read"
    || reason.missing === "Could not read the head review"
  ) {
    return [];
  }
  return [{
    reason: {
      kind: "review",
      reviewState: reason.reviewState ?? null,
      reviewed: reason.reviewed ?? null,
      openHolds: reason.openHolds.map(({ commit, machine, runId, reviewer }) => ({ commit, machine, runId, reviewer })),
      unrecordedRuns: reason.unrecordedRuns.map(({ commit, machine, runId }) => ({ commit, machine, runId })),
      findings: (reason.findings ?? []).map(normalizeFinding),
    },
    text: reason.missing,
  }];
}

function findingStopEntries(reason: MergeReason): readonly MergeStopEntry[] {
  if (reason.findings === undefined || reason.findings.length === 0) return [];
  return reason.findings.map((finding) => ({
    reason: { kind: "finding", ...normalizeFinding(finding) },
    text: `${finding.id}: ${finding.summary}`,
  }));
}

function repairStopEntry(reason: MergeReason): readonly MergeStopEntry[] {
  const repair = reason.repair;
  if (repair === undefined || repair.result === "not-read") return [];
  return [{
    reason: {
      kind: "repair-check", pr: repair.pr, head: repair.head, targetBranch: repair.targetBranch,
      reviewDigest: repair.reviewDigest ?? null, result: repair.result, cause: repair.cause ?? null,
    },
    text: reason.missing,
  }];
}

export function mergeDecisionLines({ decisionId, decisionWords, decisionDate, line, chose, proposal, missing }:
  Pick<MergeReason, "decisionId" | "decisionWords" | "decisionDate" | "line" | "chose" | "proposal" | "missing">): string[] {
  if (decisionId === undefined || decisionDate === undefined || line === undefined) return [missing];
  return [`Decision ${decisionId} (${decisionDate})`, ...(decisionWords ? [`Operator's words: ${decisionWords}`] : []),
    ...(chose ? [`Operator chose ${chose}`] : []), ...(proposal ? [`Proposal: ${proposal}`] : []), `Pull request line: ${line}`];
}

/** Empty for what nobody can lift: conflicts, unknown mergeability, the merge queue, and unread sources. */
export function mergeStopReasonsOf(reason: MergeReason): readonly MergeStopEntry[] {
  switch (reason.kind) {
    case "required-check": return checkStopEntry(reason);
    case "review": return reviewStopEntry(reason);
    case "serious-findings": return findingStopEntries(reason);
    case "repair-check": return repairStopEntry(reason);
    case "review-size": return reason.shortfall === undefined ? [] : [{ reason: { kind: "review-size", ...reason.shortfall }, text: reason.missing }];
    case "pr-size": return reason.prSize === undefined ? [] : [{ reason: { kind: "pr-size", ...reason.prSize }, text: reason.missing }];
    case "design-decision": {
      const { decisionId, line, evidenceHash, decisionDate, decisionWords } = reason;
      return decisionId && line && evidenceHash?.trim() && decisionDate && decisionWords !== undefined
        ? [{ reason: { kind: "design-decision", decisionId, line, evidenceHash }, text: mergeDecisionLines(reason).join("\n") }] : [];
    }
    case "design-decision-not-read":
    case "conflict":
    case "mergeable-unknown":
    case "in-merge-queue":
    case "required-checks-not-read":
    case "checks-not-read":
    case "pr-size-not-read":
    case "readiness":
    case "verification-packet":
      return [];
  }
}

function canonicalTuples<Tuple extends readonly unknown[]>(tuples: readonly Tuple[]): Tuple[] {
  const unique = new Map<string, Tuple>();
  for (const tuple of tuples) unique.set(JSON.stringify(tuple), tuple);
  return [...unique.entries()]
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0))
    .map(([, tuple]) => tuple);
}

/** One string for each distinct reason. */
export function stopReasonKey(reason: StopReason): string {
  switch (reason.kind) {
    case "plan-task": return JSON.stringify([reason.kind, reason.repository, reason.change, reason.task, reason.ticket]);
    case "blocker": return JSON.stringify([reason.kind, reason.connectionId, reason.issueId]);
    case "wait":
      return reason.where === "description" ? JSON.stringify([reason.kind, reason.where, reason.words])
        : JSON.stringify([reason.kind, reason.where, reason.repository, reason.change, reason.task, reason.words]);
    case "design-decision": return JSON.stringify([reason.kind, reason.decisionId, reason.line.replace(/\s+/g, " ").trim(),
      ...reason.evidenceHash === undefined ? [] : [reason.evidenceHash]]);
    case "required-check":
      return JSON.stringify([reason.kind, reason.name, reason.app, reason.checkRun, reason.workflowRun, reason.answer]);
    case "review": {
      const holds = canonicalTuples(reason.openHolds.map(({ commit, machine, runId, reviewer }) => [commit, machine, runId, reviewer] as const));
      const runs = canonicalTuples(reason.unrecordedRuns.map(({ commit, machine, runId }) => [commit, machine, runId] as const));
      const findings = canonicalTuples((reason.findings ?? []).map(({ commit, round, id, critical, touches }) =>
        [commit, round, id, critical, touches === null ? null : [...new Set(touches)].sort()] as const));
      return JSON.stringify([reason.kind, reason.reviewState ?? null, reason.reviewed, holds, runs, findings]);
    }
    case "finding": {
      const touches = reason.touches === null ? null : [...new Set(reason.touches)].sort();
      return JSON.stringify([reason.kind, reason.commit, reason.round, reason.id, reason.critical, touches]);
    }
    case "repair-check":
      return JSON.stringify([reason.kind, reason.pr, reason.head, reason.targetBranch, reason.reviewDigest, reason.result, reason.cause]);
    case "review-size":
      return JSON.stringify([reason.kind, reason.repository.toLowerCase(), reason.pr, reason.head, reason.targetBranch,
        reason.mergeBase, reason.required, reason.achieved, [...new Set(reason.deficits)].sort()]);
    case "pr-size": return JSON.stringify([reason.kind, reason.lines, reason.limit]);
  }
}

export function stopSubjectKey(subject: StopSubject): string {
  return subject.kind === "start"
    ? JSON.stringify([subject.kind, subject.connectionId, subject.issueId])
    : JSON.stringify([subject.kind, subject.repository.toLowerCase(), subject.number, subject.targetBranch, subject.commit.toLowerCase()]);
}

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

function activeCoveringMap<Lift extends CoveringLift>(lifts: readonly Lift[]): Map<string, Lift> {
  const covering = new Map<string, Lift>();
  for (const lift of lifts) {
    if (lift.takenBack !== undefined) continue;
    for (const { reason } of lift.reasons) covering.set(stopReasonKey(reason), lift);
  }
  return covering;
}

function splitFindings<Lift extends CoveringLift>(
  reason: MergeReason,
  mapped: readonly MergeStopEntry[],
  covering: ReadonlyMap<string, Lift>,
  entries: MergeStopEntry[],
  lifted: { reason: StopReason; text: string; lift: Lift }[],
): MergeReason | undefined {
  const remaining: NonNullable<MergeReason["findings"]> = [];
  for (const [index, finding] of (reason.findings ?? []).entries()) {
    const entry = mapped[index]!;
    const lift = covering.get(stopReasonKey(entry.reason));
    if (lift === undefined) {
      remaining.push(finding);
      entries.push(entry);
    } else {
      lifted.push({ ...entry, lift });
    }
  }
  return remaining.length > 0 ? { ...reason, findings: remaining } : undefined;
}

/** What still holds on a merge and which active lifts cover the rest. `lifts` are those of one merge subject, oldest first. */
export function mergeReasonsLeft<Lift extends CoveringLift>(reasons: readonly MergeReason[], lifts: readonly Lift[]):
  Readonly<{ left: MergeReason[]; entries: MergeStopEntry[]; lifted: Readonly<{ reason: StopReason; text: string; lift: Lift }>[] }> {
  const covering = activeCoveringMap(lifts);
  const left: MergeReason[] = [];
  const entries: MergeStopEntry[] = [];
  const lifted: { reason: StopReason; text: string; lift: Lift }[] = [];
  for (const reason of reasons) {
    const mapped = mergeStopReasonsOf(reason);
    if (mapped.length === 0) {
      left.push(reason);
      continue;
    }
    if (reason.kind === "serious-findings" && reason.findings !== undefined) {
      const kept = splitFindings(reason, mapped, covering, entries, lifted);
      if (kept !== undefined) left.push(kept);
      continue;
    }
    const [entry] = mapped;
    const lift = covering.get(stopReasonKey(entry!.reason));
    if (lift === undefined) {
      left.push(reason);
      entries.push(entry!);
    } else {
      lifted.push({ ...entry!, lift });
    }
  }
  return { left, entries, lifted };
}

export const LIFTED_STOPS_API_PATH = "/cairn/stops";
export const LIFT_TICKET_API_PATH = "/cairn/stops/ticket";
export const LIFT_PULL_REQUEST_API_PATH = "/cairn/stops/pull-request";
export const LIFT_STOP_API_PATH = "/cairn/stops/lift";
export const TAKE_BACK_LIFT_API_PATH = "/cairn/stops/take-back";
export const MERGE_STOPS_SWITCH_API_PATH = "/cairn/stops/merge-stops";
export const MERGE_STOPS_SWITCH_TABLE = "merge_stops_switch";
export const START_STOPS_SWITCH_API_PATH = "/cairn/stops/start-switch";
export const LIFT_WHY_MAX_CHARS = 1_000;

export const startStopsSwitchSchema = z.strictObject({
  /** "not-read" means the host has not yet read the switch, so starts go on without waiting. */
  state: z.enum(["on", "off", "not-read"]),
  by: z.string().nullable(),
  at: z.iso.datetime().nullable(),
});
export type StartStopsSwitch = z.infer<typeof startStopsSwitchSchema>;

const mergeStopsSwitchSchema = z.strictObject({ repositoryId: z.int().positive(), enabled: z.boolean() });
export const mergeStopsSwitchRequestSchema = z.strictObject({ repository: githubRepositoryNameSchema, enabled: z.boolean() });
export const startStopsSwitchRequestSchema = z.strictObject({ enabled: z.boolean() });

const startSubjectSchema = z.strictObject({ kind: z.literal("start"), connectionId: z.string(), issueId: z.string() });
const mergeSubjectSchema = z.strictObject({
  kind: z.literal("merge"),
  repository: githubRepositoryNameSchema,
  number: githubPullRequestRequestSchema.shape.number,
  targetBranch: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40}$/iu),
});
const subjectSchema = z.discriminatedUnion("kind", [startSubjectSchema, mergeSubjectSchema]);
const prSizeStopSchema = z.strictObject({ kind: z.literal("pr-size"), lines: z.int().nonnegative(), limit: z.int().positive() });
const stopReasonSchema = z.custom<StopReason>((value) =>
  typeof value === "object" && value !== null && (!("kind" in value) || value.kind !== "pr-size" || prSizeStopSchema.safeParse(value).success));

const liftFields = {
  id: z.string(),
  subject: subjectSchema,
  /** The ticket's key when a start lift was given; omitted for merge lifts. */
  ticket: z.string().optional(),
  reasons: z.array(z.strictObject({ reason: stopReasonSchema, text: z.string() })),
  why: z.string(),
  by: z.string(),
  at: z.iso.datetime(),
  takenBack: z.strictObject({ at: z.iso.datetime(), by: z.string() }).optional(),
};
/** One lift as the host keeps it. Only `takenBack` is ever added later. */
export const liftSchema = z.strictObject(liftFields);
export type Lift = z.infer<typeof liftSchema>;

const shownSchema = z.strictObject({ text: z.string(), liftable: z.boolean() });
/** One ticket's stops, read fresh. `subject` and `digest` go back unchanged with a lift. */
export const ticketStopsSchema = z.strictObject({
  ticket: z.string(),
  subject: startSubjectSchema.optional(),
  digest: z.string().optional(),
  holds: z.array(shownSchema),
  unread: z.array(z.string()),
  advisories: z.array(z.string()).optional(),
  lifted: z.array(liftSchema),
});
export type TicketStops = z.infer<typeof ticketStopsSchema>;

/** One pull request's stops, read fresh. `subject` and `digest` go back unchanged with a lift. */
export const pullRequestStopsSchema = z.strictObject({
  repository: githubRepositoryNameSchema,
  number: githubPullRequestRequestSchema.shape.number,
  subject: mergeSubjectSchema.optional(),
  digest: z.string().optional(),
  holds: z.array(shownSchema),
  unread: z.array(z.string()),
  lifted: z.array(liftSchema),
});
export type PullRequestStops = z.infer<typeof pullRequestStopsSchema>;

const waitingPullRequestSchema = z.strictObject({
  repository: githubRepositoryNameSchema,
  number: githubPullRequestRequestSchema.shape.number,
  targetBranch: z.string().min(1),
  commit: z.string().regex(/^[0-9a-f]{40}$/iu),
  reasons: z.array(z.string()),
  factsAt: z.iso.datetime(),
});

export const liftedStopsSchema = z.strictObject({
  /** "not-read" says nothing about whether a start waits. */
  starts: z.enum(["read", "not-read"]),
  /** "not-read" says nothing about whether any stop was lifted; an empty lifts list never stands for it. */
  liftsState: z.enum(["read", "not-read"]),
  startStops: startStopsSwitchSchema,
  mergeStops: z.array(mergeStopsSwitchSchema).optional(),
  waiting: z.array(z.strictObject({
    ticket: z.string(), outcome: z.enum(["started", "not-sent", "failed", "unconfirmed"]).nullable(), reasons: z.array(z.string()),
    /** Lifts in force now cover every reason of this start, so they count from the next one. */
    liftedSince: z.boolean(),
    /** True when the host refused this waiting start. */
    refused: z.boolean(),
    /** True when work on the ticket had already begun before this waiting start. */
    workBegan: z.boolean(),
  })),
  waitingPullRequests: z.array(waitingPullRequestSchema).default([]),
  lifts: z.array(z.strictObject({ ...liftFields, agentStarted: z.boolean().nullable() })),
});
export type LiftedStops = z.infer<typeof liftedStopsSchema>;

const whySchema = z.string().trim().min(1).max(LIFT_WHY_MAX_CHARS);
export const liftRequestSchema = z.union([
  z.strictObject({ ticket: z.string(), subject: startSubjectSchema, digest: z.string(), why: whySchema }),
  z.strictObject({ subject: mergeSubjectSchema, digest: z.string(), why: whySchema }),
]);
export const takeBackRequestSchema = z.strictObject({ id: z.string() });
