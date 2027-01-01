import type { DerivePolicy, DerivedResult, ExternalRef, Observation, StoredSnapshot, TrackedItem, WorkflowCategory } from "@cairn/contract/tracked-work";
import type { ProjectDetail, NotReportingReason, ProjectStatus } from "@cairn/contract/tracked-work-page";
import { confirmedMembers, type Attention } from "./tracked-work-attention.ts";
import { keelObservation } from "./tracked-work-keel-notes.ts";
import { requestKey } from "./tracked-work-keys.ts";
import { PR_STATUS_MAX_AGE_MS } from "./tracked-work-limits.ts";
import { entriesByIssue, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import type { FleetReading } from "./tracked-work-owners.ts";
import { confirmedPrStatus, type StartedPrReads, type TicketPrReads } from "./tracked-work-pr-status.ts";
import type { ResolvedPlan, ResolvedTask } from "./tracked-work-plan-reading.ts";
import { confirmedPostMerge, isClosedByArchive, isOpen, isReviewState, newestConfirmed, issueKeyOf, refKey, resolvePostMerge, waitsAfterMerge, type IssueKey, type ItemEvidence } from "./tracked-work-state.ts";
import { outsideBlockerSnapshots, type BlockerSnapshot, type BlockerState } from "./tracked-work-readiness.ts";
import type { LostAttempt } from "./tracked-work-store.ts";

/** How long after a host start a machine that is not connected may still be on its way back. */
export const HOST_START_MS = 5 * 60_000;

/** A machine that is switched off holds nothing back: its lanes do not run. After a host start it reads never-connected. */
const NOT_CONNECTED: ReadonlySet<NotReportingReason> = new Set(["offline", "never-connected"]);

type Member = NonNullable<ReturnType<typeof confirmedMembers>>[number];
export type { BlockerState };

type Plan = StoredSnapshot<"keel">;
/** A project's last accepted plan with the state of each task, as `planTaskStates` gives them. */
export type PlanReading = Readonly<{
  snapshot: ResolvedPlan;
  planned: ReadonlyMap<string, Readonly<{ state: "finished" | "open" | "unknown" }>>;
  states: ReadonlyMap<string, NonNullable<ProjectDetail["keel"]>["tasks"][number]["state"]>;
  /** The tickets another tracked project holds, by issue. */
  tracked: ReadonlyMap<IssueKey, Readonly<{ item: TrackedItem; member: Member; membership: Observation<"membership"> }>>;
  /** Whether a tracked project's last read of its tickets still counts. */
  isCurrent: (item: TrackedItem) => boolean;
}>;
/** What a ticket or a task waits for. `key` is the `refKey` of a ticket, or the task's own key when it has no ticket. */
type Wait = Readonly<{ key: string; name: string }>;
type EarlierTask = Wait & Readonly<{ task: string; ticket: string | null }>;
type Held = Readonly<{ kind: "held"; ask: boolean; blockers: readonly Wait[]; event: string | undefined }>;
type WorkNode = Readonly<{ kind: "active" | "pr-uncertain" | "deploy" }>
  | Held | Readonly<{ kind: "movable"; stalledReview: boolean }>;

export type PlanHolds = Readonly<{
  /** The outside event each named ticket waits for, by `refKey`; the first task that has one. */
  events: ReadonlyMap<string, string>;
  /** The confirmed open earlier tasks of each ticket that is not started, by `refKey`. */
  tickets: ReadonlyMap<string, readonly EarlierTask[]>;
  tasks: ReadonlyMap<string, WorkNode>;
}>;

export type StatusInput = Readonly<{
  item: TrackedItem;
  evidence: ItemEvidence;
  result: DerivedResult;
  /** The lanes' own row states, before an open ask overrides them. */
  assignments: Attention["assignments"];
  /** The blocked count of the In progress word. */
  blocked: number;
  /** The tickets an open ask names, by `refKey`; empty for a reader who may not see asks. */
  asked: ReadonlySet<string>;
  needYou: number;
  now: number;
  staleAfterMs: number | null;
  policy: DerivePolicy;
  fleet: FleetReading | undefined;
  hostStarting: boolean;
  lostAttempts: ReadonlyMap<string, LostAttempt> | undefined;
  pullRequestsOf: ((issueRef: ExternalRef) => ReturnType<StartedPrReads["get"]>) | undefined;
  /** Each ticket's pull request reads with their latest outcome; absent when the caller cannot judge them. */
  pullRequestReadOf?: ((issueRef: ExternalRef) => TicketPrReads) | undefined;
  hasCompletedDelivery: (member: Member) => boolean;
  blockerState: BlockerState;
  plan: PlanHolds;
}>;
type FreshInput = Pick<StatusInput, "item" | "evidence" | "now" | "staleAfterMs" | "lostAttempts">;

export function projectStatus(input: StatusInput): ProjectStatus {
  const { result, needYou, blocked, assignments } = input;
  const needs = needYou === 0 ? {} : { needYou };
  switch (result.state) {
    case "abandoned":
    case "not-read-yet":
    case "done":
      return { word: result.state };
    case "missing":
      return { word: "missing", reason: missingReason(result.decidedAtStep, input.evidence) };
    case "not-started":
      return hasActiveLane(assignments) || mergeEvidence(input.evidence).evidenceOpen
        || (confirmedMembers(input.evidence) ?? []).some((member) => countedOpenPr(member, input.now, input.pullRequestsOf?.(member.issueRef)))
        ? { word: "in-progress", blocked, needYou } : { word: "not-started", ...needs };
    case "in-progress":
    case "in-review":
      return startedStatus(input, needs);
  }
}

function startedStatus(input: StatusInput, needs: Readonly<{ needYou?: number }>): ProjectStatus {
  const { blocked, needYou } = input;
  const { mergedByMember, evidenceOpen } = mergeEvidence(input.evidence);
  const notConnected = silentMachines(input);
  const inProgress = { word: "in-progress", blocked, needYou } as const;
  if (hasActiveLane(input.assignments) || evidenceOpen || notConnected === null || !canJudge(input)) return inProgress;

  const nodes = new Map(input.plan.tasks);
  const members = new Map((confirmedMembers(input.evidence) ?? []).map((member) => [refKey(member.issueRef), member]));
  const readAt = Date.parse(newestConfirmed(input.evidence.membership)!.readAt);
  const workflow = resolvePostMerge(input.item, input.evidence);
  for (const [key, member] of members) {
    if (isOpen(member.category)) nodes.set(key, memberNode(input, member, key, mergedByMember.has(key), members, readAt));
    else if (waitsAfterMerge(member, workflow.waiting)) nodes.set(key, confirmedPostMerge(member, workflow, input.hasCompletedDelivery(member))
      ? memberNode(input, member, key, true, members, readAt, true) : { kind: "pr-uncertain" });
  }
  const work = [...nodes.values()];
  if (work.some(({ kind }) => kind === "active" || kind === "pr-uncertain")) return inProgress;

  const disconnected = notConnected.length === 0 ? {} : { notConnected };
  const idleReason = nodes.size === 0 ? "No active lane or open PR"
    : work.some((node) => node.kind === "movable" && node.stalledReview) ? "In review with no lane or open PR"
    : work.some(({ kind }) => kind === "movable") ? "Ready tickets waiting for a lane" : null;
  if (idleReason !== null) return { word: "idle", reason: idleReason, ...(blocked === 0 ? {} : { blocked }), ...needs, ...disconnected };
  const reason = remainingHold(nodes);
  return reason === null ? { word: "ready-to-deploy", ...needs } : { word: "blocked", reason, ...needs, ...disconnected };
}

const hasActiveLane = (assignments: StatusInput["assignments"]): boolean =>
  assignments.some(({ claim: { rowState } }) => rowState === "working" || rowState === "waiting-on-run" || rowState === "unknown");

export const countedOpenPr = (member: Member, now: number, reads: ReturnType<StartedPrReads["get"]>): boolean =>
  reads?.some(({ row }) => {
    const status = confirmedPrStatus(row);
    return status?.snapshot.state === "open" && (member.category === "started" || now - Date.parse(status.readAt) <= PR_STATUS_MAX_AGE_MS);
  }) === true;
const prReadUncertain = (reads: TicketPrReads | undefined): boolean =>
  reads !== undefined && (reads.latest === "failed" || reads.latest === "refused" || reads.confirmed === null
    || reads.confirmed.pullRequests.some(({ row }) => !("latest" in row) || row.latest.outcome === "failed"));

function memberNode(input: StatusInput, member: Member, key: string, mergedRead: boolean, members: ReadonlyMap<string, Member>, readAt: number, waiting = false): WorkNode {
  const { policy, plan, asked, blockerState } = input;
  const inReview = isReviewState(policy, member.teamId, member.workflowStateId, member.workflowStateName);
  const reads = input.pullRequestsOf?.(member.issueRef);
  if (countedOpenPr(member, input.now, reads)) return { kind: "active" };
  if ((member.category === "started" || inReview) && prReadUncertain(input.pullRequestReadOf?.(member.issueRef))) return { kind: "pr-uncertain" };
  const ask = asked.has(key);
  const blockers = openWaits(plan.tickets.get(key) ?? [], member.blockedBy, blockerState, members, readAt);
  if ((inReview || waiting) && !ask && blockers.length === 0 && (mergedRead || (!waiting && reads?.some(({ row }) => confirmedPrStatus(row)?.snapshot.state === "merged")))) return { kind: "deploy" };
  const event = member.category === "started" || waiting ? undefined : plan.events.get(key) ?? member.descriptionWait ?? undefined;
  return heldOrMovable(ask, blockers, event, inReview);
}

function openWaits(earlier: readonly Wait[], linked: readonly BlockerSnapshot[], blockerState: BlockerState, members: ReadonlyMap<string, Member>, readAt: number): Wait[] {
  const blockers = new Map(earlier.map((wait) => [wait.key, wait]));
  for (const blocker of linked) {
    const key = refKey(blocker.issueRef);
    const state = blockerState(members.get(key) ?? blocker, readAt);
    if (state.open) blockers.set(key, { key, name: state.identifier });
  }
  return [...blockers.values()];
}

const heldOrMovable = (ask: boolean, blockers: readonly Wait[], event: string | undefined, stalledReview = false): WorkNode =>
  ask || blockers.length > 0 || event !== undefined ? { kind: "held", ask, blockers, event } : { kind: "movable", stalledReview };

function mergeEvidence(evidence: ItemEvidence): Readonly<{ mergedByMember: ReadonlySet<string>; evidenceOpen: boolean }> {
  const mergedByMember = new Set<string>();
  let evidenceOpen = false;
  for (const { rows } of evidence.merges) for (const { scope, confirmed } of rows) {
    if (confirmed?.snapshot?.state === "open" && !isClosedByArchive(confirmed.snapshot)) evidenceOpen = true;
    if (confirmed?.snapshot?.state === "merged") mergedByMember.add(refKey(scope.memberRef));
  }
  return { mergedByMember, evidenceOpen };
}

function missingReason(step: DerivedResult["decidedAtStep"], evidence: ItemEvidence): string {
  if (step === 5) return "Linked PR not found";
  if (step === 4) return "Ticket not found";
  const projectGone = newestConfirmed(evidence.project)?.outcome === "absent" || newestConfirmed(evidence.membership)?.outcome === "absent";
  return projectGone ? "Project not found" : "Ticket not found";
}

const canJudge = (input: StatusInput): boolean => isFresh(input, input.evidence.membership[0]) && finishedTried(input);

/** An unattempted merge read gets one refresh interval from completion or discovery of the link. */
function finishedTried({ evidence, now, policy }: StatusInput): boolean {
  const linkRows = new Map(evidence.links.flatMap(({ subject, rows }) => rows.map((row) => [requestKey({ role: "links", subject, scope: row.scope }), row] as const)));
  const merges = new Map(evidence.merges.flatMap(({ subject, rows }) => rows.map((row) => [requestKey({ role: "merge", subject, scope: row.scope }), row] as const)));
  const recent = (at: string) => now - Date.parse(at) <= policy.refreshIntervalMs.membership;
  return (confirmedMembers(evidence) ?? []).every(({ issueRef, completion }) => {
    if (completion === null) return true;
    const row = linkRows.get(requestKey({ role: "links", subject: issueRef, scope: { role: "links", completion } }));
    if (row?.confirmed?.outcome !== "read") return row?.confirmed != null;
    const { sequence, readAt, snapshot } = row.confirmed;
    return snapshot.links.every(({ prRef, linkGeneration }) => {
      const merge = merges.get(requestKey({ role: "merge", subject: prRef, scope: { role: "merge", memberRef: issueRef, completion, linkGeneration } }));
      return merge === undefined ? !(recent(completion.startedAt) || (sequence === linkGeneration && recent(readAt))) : merge.confirmed !== null;
    });
  });
}

/** Confirmed, within the connection's stale limit, with no later attempt that failed or was lost to a busy store. */
function isFresh({ item, now, staleAfterMs, lostAttempts }: FreshInput, read: Observation<"membership" | "keel"> | undefined): boolean {
  if (read === undefined || !("latest" in read) || read.latest.outcome === "failed" || read.confirmed?.outcome !== "read") return false;
  if (lostAttempts?.has(requestKey({ role: read.scope.role, subject: item.projectRef, scope: read.scope })) === true) return false;
  return staleAfterMs === null || now - Date.parse(read.confirmed.readAt) <= staleAfterMs;
}

function freshPlan(input: FreshInput): Plan | null {
  const plan = keelObservation(input.item, input.evidence);
  return plan !== undefined && "latest" in plan && isFresh(input, plan) ? plan.confirmed?.snapshot ?? null : null;
}

const TASK_TITLE_SHOWN = 200;
const taskKey = (task: string): string => `task:${task}`;

/** The plan's holds, from the given task states. An earlier task in an unknown state holds nothing. */
export function planHolds(input: FreshInput, reading: PlanReading | null, blockerState: BlockerState, outside?: OutsideEntries): PlanHolds {
  const tasks = new Map<string, WorkNode>();
  if (reading === null) return { tickets: new Map(), tasks, events: new Map() };
  const { snapshot, planned, states, tracked, isCurrent } = reading;
  const members = new Map((confirmedMembers(input.evidence) ?? []).map((member) => [refKey(member.issueRef), member]));
  const fresh = freshPlan(input) !== null;
  const connectionId = input.item.projectRef.connectionId;
  const answers = outside === undefined ? undefined : entriesByIssue(outside, connectionId);
  const byTask = new Map(snapshot.tasks.map((entry) => [entry.task, entry]));
  const earlierOf = ({ task, name: ticket, issue, doubled, title }: ResolvedTask): EarlierTask[] => {
    if (ticket === null) return [{ task, ticket, key: taskKey(task), name: `task ${task} (${Array.from(title).slice(0, TASK_TITLE_SHOWN).join("")})` }];
    // A name nobody resolved waits under itself.
    if (issue === null) return [{ task, ticket, key: ticket.toUpperCase(), name: ticket }];
    const key = issueKeyOf(issue);
    const holder = doubled || members.has(refKey(issue)) ? undefined : tracked.get(key);
    if (holder !== undefined && (!isCurrent(holder.item) || !blockerState(holder.member, -Infinity).open)) return [];
    return [{ task, ticket, key: refKey(issue), name: members.get(refKey(issue))?.identifier ?? holder?.member.identifier ?? answers?.get(key)?.answer?.ticket?.key ?? ticket }];
  };
  // A finished task that itself waits for an open one leaves later tasks waiting too, so the open task behind it is the one to name.
  const openBefore = (from: ResolvedTask): EarlierTask[] => {
    const queue = new Set(from.dependsOn);
    for (const task of queue) if (planned.get(task)?.state === "finished") for (const before of byTask.get(task)!.dependsOn) queue.add(before);
    // A ticket two tasks name is judged by neither, so what comes after it waits for it.
    return [...queue].filter((task) => planned.get(task)?.state === "open" || byTask.get(task)!.doubled).flatMap((task) => earlierOf(byTask.get(task)!));
  };
  const events = new Map<string, string>();
  const tickets = new Map<string, EarlierTask[]>();
  const unnamed = new Set(snapshot.tasks.filter(({ name }) => name === null).map(({ task }) => taskKey(task)));
  const outsideNode = (issue: ExternalRef, task: string, name: string, earlier: readonly Wait[], event: string | undefined, waiting: boolean): WorkNode | undefined => {
    const holder = tracked.get(issueKeyOf(issue));
    if (holder !== undefined && (!isCurrent(holder.item) || !blockerState(holder.member, -Infinity).open)) return undefined;
    const answer = answers?.get(issueKeyOf(issue))?.answer;
    const membership = holder?.membership;
    const readAt = Date.parse((membership && "latest" in membership ? membership.confirmed?.readAt : answer?.readAt) ?? "");
    const linked = holder?.member.blockedBy ?? (answer?.ticket?.blockedBy && outsideBlockerSnapshots(connectionId, answer.ticket.blockedBy));
    const description = (holder?.member ?? answer?.ticket)?.descriptionWait;
    const blockers = openWaits(earlier, linked ?? [], blockerState, members, readAt);
    const wait = event ?? description ?? undefined;
    if (wait === undefined && blockers.length === 0 && (waiting || linked === undefined || description === undefined)) return undefined;
    // An outside ticket still has to move after its project dependencies clear.
    const waitsOnProject = blockers.length > 0 && blockers.every((blocker) => members.has(blocker.key) || unnamed.has(blocker.key));
    if (wait === undefined && waitsOnProject) blockers.push({ key: taskKey(task), name: holder?.member.identifier ?? answer?.ticket?.key ?? name });
    return heldOrMovable(false, blockers, wait);
  };
  snapshot.tasks.forEach((entry) => {
    const { task, name, issue, doubled, waitsFor } = entry;
    const state = states.get(task);
    const waiting = fresh && state === "waiting";
    const key = issue === null ? null : refKey(issue);
    const event = fresh ? waitsFor : undefined;
    const earlier = waiting ? openBefore(entry) : [];
    if (key !== null && (members.has(key) || doubled)) {
      const wait = fresh && doubled ? "two tasks name this ticket" : event;
      if (wait !== undefined) events.set(key, wait);
      if (earlier.length > 0) tickets.set(key, earlier);
      return;
    }
    if (!waiting && state !== "ready") return;
    const node = name === null ? heldOrMovable(false, openWaits(earlier, [], blockerState, members, -Infinity), event)
      : issue === null ? undefined : outsideNode(issue, task, name, earlier, event, waiting);
    if (node !== undefined) tasks.set(key ?? taskKey(task), node);
  });
  return { events, tickets, tasks };
}

/** The names of the machines that are not connected; null while a machine may run a lane this read cannot see. */
function silentMachines({ fleet, hostStarting }: StatusInput): string[] | null {
  if (fleet === undefined) return null;
  const silent = [...fleet.notReporting.values()];
  if (silent.some(({ reason }) => !NOT_CONNECTED.has(reason)) || (hostStarting && silent.length > 0)) return null;
  return silent.map(({ machine }) => machine).sort();
}

/** Propagate each explained blocker to its dependents once. Cycles never reach zero pending blockers. */
function remainingHold(nodes: ReadonlyMap<string, WorkNode>): string | null {
  const pending = new Map<string, number>();
  const dependents = new Map<string, string[]>();
  const queue: string[] = [];
  const reasons: { ask: boolean; event?: { key: string; text: string }; outside?: Wait; cycle?: Wait } = { ask: false };
  nodes.forEach((node, key) => {
    if (node.kind === "deploy") queue.push(key);
    if (node.kind !== "held") return;
    reasons.ask ||= node.ask;
    if (node.event !== undefined && (reasons.event === undefined || key < reasons.event.key)) reasons.event = { key, text: node.event };
    if (node.ask || node.event !== undefined) return;
    pending.set(key, node.blockers.length);
    for (const blocker of node.blockers) {
      const waiting = dependents.get(blocker.key) ?? [];
      waiting.push(key);
      dependents.set(blocker.key, waiting);
    }
  });
  let next = 0;
  const propagate = () => {
    for (; next < queue.length; next++) {
      for (const key of dependents.get(queue[next]!) ?? []) {
        const left = pending.get(key)! - 1;
        pending.set(key, left);
        if (left === 0) queue.push(key);
      }
    }
  };
  propagate();
  if (queue.length === nodes.size) return null;
  for (const [key, node] of nodes) if (node.kind === "held" && (node.ask || node.event !== undefined)) queue.push(key);
  propagate();
  const explained = new Set(queue);

  nodes.forEach((node, key) => {
    if (node.kind !== "held") return;
    for (const blocker of node.blockers) {
      const kind = !nodes.has(blocker.key) ? "outside" : !explained.has(key) && !explained.has(blocker.key) ? "cycle" : undefined;
      if (kind !== undefined && (reasons[kind] === undefined || keyOrder.compare(blocker.name, reasons[kind].name) < 0)) reasons[kind] = blocker;
    }
  });
  const blocker = (reasons.outside ?? reasons.cycle)?.name;
  if (reasons.ask) return blocker !== undefined ? `Waiting on you, and on ${blocker}`
    : reasons.event !== undefined ? "Waiting on you and an outside event" : "Waiting on you";
  if (blocker !== undefined) return `Waits for ${blocker}`;
  return `Waits for: ${reasons.event!.text}`;
}

const keyOrder = new Intl.Collator("en", { numeric: true });

/**
 * Looks a blocker up by issue ID in every tracked project's members and in the host's reads of outside tickets; the
 * newest read decides both closing and reopening, and gives the blocker's current key.
 */
export function blockerStateReader(
  items: readonly Readonly<{ evidence: Pick<ItemEvidence, "project" | "membership"> }>[],
  outsideTickets: ((connectionId: string) => OutsideEntries) | undefined,
): BlockerState {
  type Known = Readonly<{ readAt: number; category: WorkflowCategory; identifier: string }>;
  let tracked: Map<string, Known> | undefined;
  const outsideByConnection = new Map<string, Map<string, Known>>();
  const readTracked = () => {
    const newest = new Map<string, Known>();
    const record = (key: string, candidate: Known) => {
      if (candidate.readAt > (newest.get(key)?.readAt ?? -Infinity)) newest.set(key, candidate);
    };
    for (const { evidence } of items) {
      const members = confirmedMembers(evidence) ?? [];
      const readAt = Date.parse(newestConfirmed(evidence.membership)?.readAt ?? "");
      for (const member of members) record(refKey(member.issueRef), { readAt, category: member.category, identifier: member.identifier });
      for (const member of members) {
        for (const blocker of member.blockedBy) record(refKey(blocker.issueRef), { readAt, category: blocker.category, identifier: blocker.identifier });
      }
    }
    return newest;
  };
  const readOutside = (connectionId: string) => {
    const cached = outsideByConnection.get(connectionId);
    if (cached !== undefined) return cached;
    const newest = new Map<string, Known>();
    const record = (issueId: string, candidate: Known) => {
      if (candidate.readAt > (newest.get(issueId)?.readAt ?? -Infinity)) newest.set(issueId, candidate);
    };
    const entries = outsideTickets?.(connectionId);
    if (entries !== undefined) {
      for (const { answer } of entries.values()) {
        if (answer === null || answer.ticket === null) continue;
        const { issueId, category, key: identifier } = answer.ticket;
        record(issueId, { readAt: Date.parse(answer.readAt), category, identifier });
      }
      for (const { answer } of entries.values()) {
        if (answer === null || answer.ticket === null) continue;
        const readAt = Date.parse(answer.readAt);
        for (const blocker of answer.ticket.blockedBy ?? []) record(blocker.issueId, { readAt, category: blocker.category, identifier: blocker.identifier });
      }
    }
    outsideByConnection.set(connectionId, newest);
    return newest;
  };
  return (blocker, since) => {
    tracked ??= readTracked();
    let best: Known = { readAt: since, category: blocker.category, identifier: blocker.identifier };
    const held = tracked.get(refKey(blocker.issueRef));
    if (held !== undefined && held.readAt > best.readAt) best = held;
    const external = readOutside(blocker.issueRef.connectionId).get(blocker.issueRef.externalId);
    if (external !== undefined && external.readAt > best.readAt) best = external;
    return { open: isOpen(best.category), identifier: best.identifier, category: best.category };
  };
}
