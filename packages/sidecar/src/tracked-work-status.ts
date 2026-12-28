import type { DerivePolicy, DerivedResult, ExternalRef, Observation, StoredSnapshot, TrackedItem, WorkflowCategory } from "@cairn/contract/tracked-work";
import type { ProjectDetail, NotReportingReason, ProjectStatus } from "@cairn/contract/tracked-work-page";
import { confirmedMembers, type Attention } from "./tracked-work-attention.ts";
import { keelObservation } from "./tracked-work-keel-notes.ts";
import { requestKey } from "./tracked-work-keys.ts";
import { PR_STATUS_MAX_AGE_MS } from "./tracked-work-limits.ts";
import type { OutsideEntries } from "./tracked-work-outside-tickets.ts";
import type { FleetReading } from "./tracked-work-owners.ts";
import { confirmedPrStatus, type StartedPrReads } from "./tracked-work-pr-status.ts";
import type { ResolvedPlan, ResolvedTask } from "./tracked-work-plan-reading.ts";
import { isOpen, isReviewState, newestConfirmed, refKey, type ItemEvidence } from "./tracked-work-state.ts";
import type { BlockerSnapshot, BlockerState } from "./tracked-work-readiness.ts";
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
  /** The tickets another tracked project holds, by uppercase key. */
  tracked: ReadonlyMap<string, Readonly<{ item: TrackedItem; member: BlockerSnapshot }>>;
  /** Whether a tracked project's last read of its tickets still counts. */
  isCurrent: (item: TrackedItem) => boolean;
}>;
/** What a ticket or a task waits for. `key` is the `refKey` of a ticket, or the task's own key when it has no ticket. */
type Wait = Readonly<{ key: string; name: string }>;
type EarlierTask = Wait & Readonly<{ task: string; ticket: string | null }>;
/** What the plan holds. An old plan holds nothing, but a task without a ticket that is ready there can still move. */
export type PlanHolds = Readonly<{
  readyTask: boolean;
  /** The outside event each named ticket waits for, by `refKey`; the first task that has one. */
  events: ReadonlyMap<string, string>;
  /** The confirmed open earlier tasks of each ticket that is not started, by `refKey`. */
  tickets: ReadonlyMap<string, readonly EarlierTask[]>;
  /** The waiting tasks that have no ticket. */
  tasks: readonly Readonly<{ key: string; earlier: readonly EarlierTask[]; event: string | undefined }>[];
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
  blockerState: BlockerState;
  plan: PlanHolds;
}>;
type FreshInput = Pick<StatusInput, "item" | "evidence" | "now" | "staleAfterMs" | "lostAttempts">;

/** The project's status for the page, the summary and the command line. Review is a row state, so it reads In progress. */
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
      return assignments.some(({ claim }) => claim.rowState === "working" || claim.rowState === "waiting-on-run")
        ? { word: "in-progress", blocked, needYou } : { word: "not-started", ...needs };
    case "in-progress":
    case "in-review": {
      const notConnected = canJudge(input) ? silentMachines(input) : null;
      const reason = notConnected === null ? null : blockedReason(input);
      return notConnected === null || reason === null ? { word: "in-progress", blocked, needYou }
        : { word: "blocked", reason, ...needs, ...(notConnected.length === 0 ? {} : { notConnected }) };
    }
  }
}

function missingReason(step: DerivedResult["decidedAtStep"], evidence: ItemEvidence): string {
  if (step === 5) return "Linked PR not found";
  if (step === 4) return "Ticket not found";
  const projectGone = newestConfirmed(evidence.project)?.outcome === "absent" || newestConfirmed(evidence.membership)?.outcome === "absent";
  return projectGone ? "Project not found" : "Ticket not found";
}

/** Only a fresh read of the tickets can say that nothing moves, and a finished ticket's open pull request still can. */
function canJudge(input: StatusInput): boolean {
  const { membership: [membership], merges } = input.evidence;
  return isFresh(input, membership) && finishedTried(input) && !merges.some(({ rows }) => rows.some(({ confirmed }) => confirmed?.snapshot?.state === "open"));
}

/**
 * Whether each finished ticket's links and their pull requests were asked for. A failed try counts, and a pull request nobody
 * asks for is waited for one refresh interval at most: from the finish, or from the read that first showed its link.
 */
function finishedTried({ evidence, now, policy }: StatusInput): boolean {
  const linkRows = new Map(evidence.links.flatMap(({ subject, rows }) => rows.map((row) => [requestKey({ role: "links", subject, scope: row.scope }), row] as const)));
  const tried = new Set(evidence.merges.flatMap(({ subject, rows }) => rows.map(({ scope }) => requestKey({ role: "merge", subject, scope }))));
  const recent = (at: string) => now - Date.parse(at) <= policy.refreshIntervalMs.membership;
  return (confirmedMembers(evidence) ?? []).every(({ issueRef, completion }) => {
    if (completion === null) return true;
    const row = linkRows.get(requestKey({ role: "links", subject: issueRef, scope: { role: "links", completion } }));
    if (row?.confirmed?.outcome !== "read") return row !== undefined;
    const { sequence, readAt, snapshot } = row.confirmed;
    return snapshot.links.every(({ prRef, linkGeneration }) => tried.has(requestKey({ role: "merge", subject: prRef, scope: { role: "merge", memberRef: issueRef, completion, linkGeneration } }))
      || !(recent(completion.startedAt) || (sequence === linkGeneration && recent(readAt))));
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
export function planHolds(input: FreshInput, reading: PlanReading | null, blockerState: BlockerState): PlanHolds {
  if (reading === null) return { readyTask: false, tickets: new Map(), tasks: [], events: new Map() };
  const { snapshot, planned, states, tracked, isCurrent } = reading;
  const readyTask = snapshot.tasks.some(({ task, name }) => name === null && states.get(task) === "ready");
  if (freshPlan(input) === null) return { readyTask, tickets: new Map(), tasks: [], events: new Map() };
  const members = new Map((confirmedMembers(input.evidence) ?? []).map((member) => [member.identifier.toUpperCase(), member]));
  const byTask = new Map(snapshot.tasks.map((entry) => [entry.task, entry]));
  const earlierOf = ({ task, name: ticket, key: matched, title }: ResolvedTask): EarlierTask[] => {
    if (ticket === null) return [{ task, ticket, key: taskKey(task), name: `task ${task} (${Array.from(title).slice(0, TASK_TITLE_SHOWN).join("")})` }];
    const key = matched ?? ticket.toUpperCase();
    if (byTask.get(task)!.doubled) return [{ task, ticket, key: refKey(byTask.get(task)!.issue!), name: ticket }];
    const holder = matched === null || members.has(matched) ? undefined : tracked.get(matched);
    if (holder !== undefined && (!isCurrent(holder.item) || !blockerState(holder.member, -Infinity).open)) return [];
    const issueRef = (matched === null ? undefined : members.get(matched) ?? holder?.member)?.issueRef;
    return [{ task, ticket, key: issueRef === undefined ? key : refKey(issueRef), name: ticket }];
  };
  // A finished task that itself waits for an open one leaves later tasks waiting too, so the open task behind it is the one to name.
  const openBefore = (from: ResolvedTask): EarlierTask[] => {
    const queue = new Set(from.dependsOn);
    for (const task of queue) if (planned.get(task)?.state === "finished") for (const before of byTask.get(task)!.dependsOn) queue.add(before);
    // A ticket two tasks name is judged by neither, so what comes after it waits for it.
    return [...queue].filter((task) => planned.get(task)?.state === "open" || byTask.get(task)!.doubled).flatMap((task) => earlierOf(byTask.get(task)!));
  };
  const waiting = snapshot.tasks.filter(({ task }) => states.get(task) === "waiting").map((entry) => ({ entry, earlier: openBefore(entry) }));
  return {
    readyTask,
    events: new Map(snapshot.tasks.flatMap(({ key, waitsFor, doubled, issue }): [string, string][] => {
      if (doubled) return [[refKey(issue!), "two tasks name this ticket"]];
      const member = key === null ? undefined : members.get(key);
      return member === undefined || waitsFor === undefined ? [] : [[refKey(member.issueRef), waitsFor]];
    })),
    tickets: new Map(waiting.flatMap(({ entry: { key }, earlier }): [string, EarlierTask[]][] => {
      const member = key === null ? undefined : members.get(key);
      return member === undefined || earlier.length === 0 ? [] : [[refKey(member.issueRef), earlier]];
    })),
    tasks: waiting.flatMap(({ entry: { task, name, waitsFor }, earlier }) => (name === null ? [{ key: taskKey(task), earlier, event: waitsFor }] : [])),
  };
}

/** The names of the machines that are not connected; null while a machine may run a lane this read cannot see. */
function silentMachines({ fleet, hostStarting }: StatusInput): string[] | null {
  if (fleet === undefined) return null;
  const silent = [...fleet.notReporting.values()];
  if (silent.some(({ reason }) => !NOT_CONNECTED.has(reason)) || (hostStarting && silent.length > 0)) return null;
  return silent.map(({ machine }) => machine).sort();
}

type Hold = Readonly<{ kind: "ask" }> | Readonly<{ kind: "blockers"; blockers: readonly Wait[] }> | Readonly<{ kind: "event"; event: string }>;

/** Blockers hold a ticket or a task first, then its outside event; with neither it can move. */
const holdFrom = (blockers: readonly Wait[], event: string | undefined): Hold | null =>
  blockers.length > 0 ? { kind: "blockers", blockers } : event === undefined ? null : { kind: "event", event };

/** What holds the project when no open ticket and no task without a ticket can move, or null when one can. */
function blockedReason(input: StatusInput): string | null {
  const open = new Map((confirmedMembers(input.evidence) ?? []).filter(({ category }) => isOpen(category)).sort(byKey).map((member) => [refKey(member.issueRef), member]));
  const holdOf = holdReader(input);
  const holds = new Map<string, Hold>();
  for (const [key, member] of open) {
    const hold = holdOf(member);
    if (hold === null) return null;
    holds.set(key, hold);
  }
  if (holds.size === 0 || input.plan.readyTask) return null;
  for (const { key, earlier, event } of input.plan.tasks) {
    const hold = holdFrom(earlier, event);
    if (hold === null) return null;
    holds.set(key, hold);
  }
  const all = [...holds.values()];
  const blocker = decidingBlocker(holds)?.name;
  const event = all.find((hold) => hold.kind === "event")?.event;
  if (all.some(({ kind }) => kind === "ask")) {
    return blocker !== undefined ? `Waiting on you, and on ${blocker}` : event !== undefined ? "Waiting on you and an outside event" : "Waiting on you";
  }
  return blocker !== undefined ? `Waits for ${blocker}` : `Waits for: ${event}`;
}

/** What holds one open ticket, or null when it can move. A lane's question does neither: its orchestrator may answer it. */
function holdReader(input: StatusInput): (member: Member) => Hold | null {
  const { evidence, assignments, asked, now, plan, policy, pullRequestsOf, blockerState } = input;
  const moving = new Set(assignments.filter(({ claim: { rowState } }) => rowState === "working" || rowState === "waiting-on-run" || rowState === "unknown").map(({ issueRef }) => refKey(issueRef)));
  const members = new Map((confirmedMembers(evidence) ?? []).map((member) => [refKey(member.issueRef), member]));
  const readAt = Date.parse(newestConfirmed(evidence.membership)!.readAt);
  // Only a started ticket's pull requests are always read, so there an old answer means a failing read, not a forgotten one.
  const counts = ({ category }: Member, status: ReturnType<typeof confirmedPrStatus>) =>
    status?.snapshot.state === "open" && (category === "started" || now - Date.parse(status.readAt) <= PR_STATUS_MAX_AGE_MS);
  return (member) => {
    const key = refKey(member.issueRef);
    if (moving.has(key)) return null;
    if (asked.has(key)) return { kind: "ask" };
    if (isReviewState(policy, member.teamId, member.workflowStateId, member.workflowStateName)) return null;
    if (pullRequestsOf?.(member.issueRef)?.some(({ row }) => counts(member, confirmedPrStatus(row))) === true) return null;
    const linked = member.blockedBy.flatMap((blocker) => {
      const here = members.get(refKey(blocker.issueRef));
      const state = blockerState(here ?? blocker, readAt);
      return state.open ? [{ key: refKey(blocker.issueRef), name: state.identifier }] : [];
    });
    const blockers = [...linked, ...plan.tickets.get(key) ?? []];
    return holdFrom(blockers, member.category === "started" ? undefined : plan.events.get(key));
  };
}

/**
 * The blocker at the end of the chains: one outside the project, else one in a circle. A chain that ends at an ask or
 * an event has none, since that ticket's own hold is the answer.
 */
function decidingBlocker(holds: ReadonlyMap<string, Hold>): Wait | undefined {
  const chains = [...holds].flatMap(([key, hold]) => (hold.kind === "blockers" ? [{ key, blockers: hold.blockers }] : []));
  const outside = chains.flatMap(({ blockers }) => blockers.filter(({ key }) => !holds.has(key)));
  if (outside.length > 0) return outside.sort(byName)[0];
  const explained = new Set([...holds].filter(([, { kind }]) => kind !== "blockers").map(([key]) => key));
  const reaches = ({ key, blockers }: (typeof chains)[number]) => !explained.has(key) && blockers.some((blocker) => explained.has(blocker.key));
  for (let next = chains.find(reaches); next !== undefined; next = chains.find(reaches)) explained.add(next.key);
  return chains.filter(({ key }) => !explained.has(key)).flatMap(({ blockers }) => blockers).sort(byName)[0];
}

const keyOrder = new Intl.Collator("en", { numeric: true });
const byKey = (left: Member, right: Member): number => keyOrder.compare(left.identifier, right.identifier);
const byName = (left: Wait, right: Wait): number => keyOrder.compare(left.name, right.name);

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
