import type { DerivePolicy, DerivedResult, ExternalRef, Observation, StoredSnapshot, TrackedItem, WorkflowCategory } from "@cairn/contract/tracked-work";
import type { ProjectDetail, NotReportingReason, ProjectStatus } from "@cairn/contract/tracked-work-page";
import { confirmedMembers, type Attention } from "./tracked-work-attention.ts";
import { keelObservation } from "./tracked-work-keel-notes.ts";
import { requestKey } from "./tracked-work-keys.ts";
import { PR_STATUS_MAX_AGE_MS } from "./tracked-work-limits.ts";
import type { OutsideEntries } from "./tracked-work-outside-tickets.ts";
import type { FleetReading } from "./tracked-work-owners.ts";
import { confirmedPrStatus, type StartedPrReads, type TicketPrReads } from "./tracked-work-pr-status.ts";
import type { ResolvedPlan, ResolvedTask } from "./tracked-work-plan-reading.ts";
import { isClosedByArchive, isOpen, isReviewState, newestConfirmed, issueKeyOf, refKey, type IssueKey, type ItemEvidence } from "./tracked-work-state.ts";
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
  /** The tickets another tracked project holds, by issue. */
  tracked: ReadonlyMap<IssueKey, Readonly<{ item: TrackedItem; member: BlockerSnapshot }>>;
  /** Whether a tracked project's last read of its tickets still counts. */
  isCurrent: (item: TrackedItem) => boolean;
}>;
/** What a ticket or a task waits for. `key` is the `refKey` of a ticket, or the task's own key when it has no ticket. */
type Wait = Readonly<{ key: string; name: string }>;
type EarlierTask = Wait & Readonly<{ task: string; ticket: string | null }>;
/** What the plan holds. An old plan holds nothing, but a task without a ticket that is ready there can still move. */
export type PlanHolds = Readonly<{
  readyTask: boolean;
  /** A plan task naming a ticket that is not a member of this project: "ready" when it can move, "waiting" when it waits on an earlier task. */
  outsideTask: "ready" | "waiting" | null;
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
  /** Each ticket's pull request reads with their latest outcome; absent when the caller cannot judge them. */
  pullRequestReadOf?: ((issueRef: ExternalRef) => TicketPrReads) | undefined;
  blockerState: BlockerState;
  plan: PlanHolds;
}>;
type FreshInput = Pick<StatusInput, "item" | "evidence" | "now" | "staleAfterMs" | "lostAttempts">;

/**
 * The project's status for the page, the summary and the command line. In progress needs work in motion: a lane
 * working, or a confirmed open pull request. At none, the project is Blocked when every open ticket is held, Ready
 * to deploy when what remains waits only on merged pull requests, and otherwise Idle with its reason. When the
 * reads cannot judge lanes or tickets, the word stays In progress rather than claim a quiet project unseen.
 */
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
      return laneKeys(assignments).size > 0 || hasOpenPullRequest(input)
        ? { word: "in-progress", blocked, needYou } : { word: "not-started", ...needs };
    case "in-progress":
    case "in-review":
      return startedStatus(input, needs, blocked, needYou);
  }
}

/** The status of a project that has begun, once its reads can judge its lanes and tickets. */
function startedStatus(input: StatusInput, needs: Readonly<{ needYou?: number }>, blocked: number, needYou: number): ProjectStatus {
  const notConnected = canJudge(input) ? silentMachines(input) : null;
  if (notConnected === null) return { word: "in-progress", blocked, needYou };
  const reason = blockedReason(input);
  if (reason !== null) return { word: "blocked", reason, ...needs, ...(notConnected.length === 0 ? {} : { notConnected }) };
  const quiet = quietWork(input);
  if (quiet.active || quiet.openPr || quiet.uncertain) return { word: "in-progress", blocked, needYou };
  if (quiet.deployOnly) return { word: "ready-to-deploy", ...needs };
  return { word: "idle", reason: quiet.reason, ...(blocked === 0 ? {} : { blocked }), ...needs,
    ...(notConnected.length === 0 ? {} : { notConnected }) };
}

/** The tickets a lane works, waits to run on, or may be working on, by `refKey`. */
const laneKeys = (assignments: StatusInput["assignments"]): ReadonlySet<string> =>
  new Set(assignments.filter(({ claim: { rowState } }) => rowState === "working" || rowState === "waiting-on-run" || rowState === "unknown").map(({ issueRef }) => refKey(issueRef)));

/** A confirmed open pull request for a member: always counted for a started ticket, within the age limit for others. */
function countedOpenPr(input: StatusInput, member: Member): boolean {
  const { now, pullRequestsOf } = input;
  return pullRequestsOf?.(member.issueRef)?.some(({ row }) => {
    const status = confirmedPrStatus(row);
    return status?.snapshot.state === "open" && (member.category === "started" || now - Date.parse(status.readAt) <= PR_STATUS_MAX_AGE_MS);
  }) === true;
}

/** Whether any stored or linked pull request is confirmed open. */
function hasOpenPullRequest(input: StatusInput): boolean {
  return mergeEvidence(input.evidence).evidenceOpen
    || (confirmedMembers(input.evidence) ?? []).some((member) => countedOpenPr(input, member));
}

/**
 * Whether a started or in-review ticket's pull request reads cannot rule out an open pull request: the link read
 * failed, was refused or never ran, or a linked pull request's own read is unread or failed. Without a reader the
 * caller cannot judge, so the reads count as certain and direct callers keep their old answers.
 */
function prReadUncertain(input: StatusInput, member: Member): boolean {
  const reads = input.pullRequestReadOf?.(member.issueRef);
  if (reads === undefined) return false;
  if (member.category !== "started" && !isReviewState(input.policy, member.teamId, member.workflowStateId, member.workflowStateName)) return false;
  if (reads.latest === "failed" || reads.latest === "refused" || reads.latest === "unread" || reads.confirmed === null) return true;
  return reads.confirmed.pullRequests.some(({ row }) => "latest" in row && row.latest.outcome === "failed")
    || reads.confirmed.pullRequests.some(({ row }) => !("latest" in row));
}

/** Whether anything moves, what waits only on a merged pull request, and why a quiet project is idle. */
type QuietWork = Readonly<{ active: boolean; openPr: boolean; uncertain: boolean; deployOnly: boolean; movable: boolean; reason: string }>;

function quietWork(input: StatusInput): QuietWork {
  const moving = laneKeys(input.assignments);
  const { mergedByMember, evidenceOpen } = mergeEvidence(input.evidence);
  const holdOf = holdReader(input);
  const mergedReview = new Set<string>();
  let memberOpen = false;
  let uncertain = false;
  let movable = input.plan.readyTask || input.plan.outsideTask === "ready";
  let stalledReview = false;
  for (const member of (confirmedMembers(input.evidence) ?? []).filter(({ category }) => isOpen(category))) {
    const work = memberWork(input, member, moving.has(refKey(member.issueRef)), mergedByMember.has(refKey(member.issueRef)), holdOf);
    if (work.merged) mergedReview.add(refKey(member.issueRef));
    memberOpen = memberOpen || work.openPr;
    uncertain = uncertain || work.uncertain;
    movable = movable || work.movable;
    stalledReview = stalledReview || work.stalledReview;
  }
  const reason = stalledReview ? "In review with no lane or open PR"
    : movable ? "Ready tickets waiting for a lane" : "No active lane or open PR";
  const deployOnly = mergedReview.size > 0 && waitsOnlyOnDeploy(input, mergedReview, holdOf);
  return { active: moving.size > 0, openPr: evidenceOpen || memberOpen, uncertain, deployOnly, movable, reason };
}

/** Whether every open ticket and waiting task that is not itself merged in review waits only on one that is, following blocker and plan-task chains. */
function waitsOnlyOnDeploy(input: StatusInput, mergedReview: ReadonlySet<string>, holdOf: (member: Member) => Hold | null): boolean {
  if (input.plan.readyTask || input.plan.outsideTask !== null) return false;
  const holds = new Map<string, Hold | null>();
  for (const member of (confirmedMembers(input.evidence) ?? []).filter(({ category }) => isOpen(category))) holds.set(refKey(member.issueRef), holdOf(member));
  for (const { key, earlier, event } of input.plan.tasks) holds.set(key, holdFrom(earlier, event));
  const settled = new Map<string, boolean>();
  const visiting = new Set<string>();
  const resolves = (key: string): boolean => {
    if (mergedReview.has(key)) return true;
    const cached = settled.get(key);
    if (cached !== undefined) return cached;
    const hold = holds.get(key);
    if (hold?.kind !== "blockers" || hold.event !== undefined || visiting.has(key)) return false;
    visiting.add(key);
    const done = hold.blockers.every(({ key: blockerKey }) => resolves(blockerKey));
    visiting.delete(key);
    settled.set(key, done);
    return done;
  };
  return [...holds.keys()].every((key) => mergedReview.has(key) || resolves(key));
}

/** Merged pull requests by the member they were read for, and whether any stored merge read is still open. */
function mergeEvidence(evidence: ItemEvidence): Readonly<{ mergedByMember: ReadonlySet<string>; evidenceOpen: boolean }> {
  const mergedByMember = new Set<string>();
  let evidenceOpen = false;
  for (const { rows } of evidence.merges) for (const { scope, confirmed } of rows) {
    if (confirmed?.snapshot?.state === "open" && !isClosedByArchive(confirmed.snapshot)) evidenceOpen = true;
    if (confirmed?.snapshot?.state === "merged") mergedByMember.add(refKey(scope.memberRef));
  }
  return { mergedByMember, evidenceOpen };
}

type MemberWork = Readonly<{ openPr: boolean; merged: boolean; uncertain: boolean; movable: boolean; stalledReview: boolean }>;
const NO_WORK: MemberWork = { openPr: false, merged: false, uncertain: false, movable: false, stalledReview: false };

/** One open ticket at no lane: its pull request is open, unread, or merged in review waiting on a deploy, or it can move and waits for a lane. */
function memberWork(input: StatusInput, member: Member, lane: boolean, mergedRead: boolean, holdOf: (member: Member) => Hold | null): MemberWork {
  const { now, pullRequestsOf, policy } = input;
  const statuses = (pullRequestsOf?.(member.issueRef) ?? []).map(({ row }) => confirmedPrStatus(row));
  const openPr = statuses.some((status) => status?.snapshot.state === "open" && (member.category === "started" || now - Date.parse(status.readAt) <= PR_STATUS_MAX_AGE_MS));
  if (openPr) return { ...NO_WORK, openPr };
  if (!lane && prReadUncertain(input, member)) return { ...NO_WORK, uncertain: true };
  const inReview = isReviewState(policy, member.teamId, member.workflowStateId, member.workflowStateName);
  if (!lane && inReview && (mergedRead || statuses.some((status) => status?.snapshot.state === "merged"))) return { ...NO_WORK, merged: true };
  if (lane || holdOf(member) !== null) return NO_WORK;
  return { ...NO_WORK, movable: true, stalledReview: inReview };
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
  return isFresh(input, membership) && finishedTried(input) && !merges.some(({ rows }) => rows.some(({ confirmed }) => confirmed?.snapshot?.state === "open" && !isClosedByArchive(confirmed.snapshot)));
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
  if (reading === null) return { readyTask: false, outsideTask: null, tickets: new Map(), tasks: [], events: new Map() };
  const { snapshot, planned, states, tracked, isCurrent } = reading;
  const members = new Map((confirmedMembers(input.evidence) ?? []).map((member) => [issueKeyOf(member.issueRef), member]));
  const readyTask = snapshot.tasks.some(({ task, name }) => name === null && states.get(task) === "ready");
  const outsideInState = (state: string) => snapshot.tasks.some(({ task, name, issue }) =>
    name !== null && (issue === null || !members.has(issueKeyOf(issue))) && states.get(task) === state);
  const fresh = freshPlan(input) !== null;
  const outsideTask: PlanHolds["outsideTask"] = outsideInState("ready") ? "ready" : fresh && outsideInState("waiting") ? "waiting" : null;
  if (!fresh) return { readyTask, outsideTask, tickets: new Map(), tasks: [], events: new Map() };
  const byTask = new Map(snapshot.tasks.map((entry) => [entry.task, entry]));
  const earlierOf = ({ task, name: ticket, issue, doubled, title }: ResolvedTask): EarlierTask[] => {
    if (ticket === null) return [{ task, ticket, key: taskKey(task), name: `task ${task} (${Array.from(title).slice(0, TASK_TITLE_SHOWN).join("")})` }];
    // A name nobody resolved waits under itself.
    if (issue === null) return [{ task, ticket, key: ticket.toUpperCase(), name: ticket }];
    const key = issueKeyOf(issue);
    const holder = doubled || members.has(key) ? undefined : tracked.get(key);
    if (holder !== undefined && (!isCurrent(holder.item) || !blockerState(holder.member, -Infinity).open)) return [];
    return [{ task, ticket, key: refKey(issue), name: ticket }];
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
    outsideTask,
    events: new Map(snapshot.tasks.flatMap(({ waitsFor, doubled, issue }): [string, string][] => {
      if (issue === null) return [];
      if (doubled) return [[refKey(issue), "two tasks name this ticket"]];
      return waitsFor === undefined || !members.has(issueKeyOf(issue)) ? [] : [[refKey(issue), waitsFor]];
    })),
    tickets: new Map(waiting.flatMap(({ entry: { issue, doubled }, earlier }): [string, EarlierTask[]][] =>
      issue === null || doubled || !members.has(issueKeyOf(issue)) || earlier.length === 0 ? [] : [[refKey(issue), earlier]])),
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

type Hold = Readonly<{ kind: "ask" }> | Readonly<{ kind: "blockers"; blockers: readonly Wait[]; event?: string }> | Readonly<{ kind: "event"; event: string }> | Readonly<{ kind: "deploy" }>;

/** Blockers hold a ticket or a task first, then its outside event; with neither it can move. Both can hold at once. */
const holdFrom = (blockers: readonly Wait[], event: string | undefined): Hold | null =>
  blockers.length > 0 ? { kind: "blockers", blockers, ...(event === undefined ? {} : { event }) } : event === undefined ? null : { kind: "event", event };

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
  if (holds.size === 0 || input.plan.readyTask || input.plan.outsideTask === "ready") return null;
  for (const { key, earlier, event } of input.plan.tasks) {
    const hold = holdFrom(earlier, event);
    if (hold === null) return null;
    holds.set(key, hold);
  }
  const all = [...holds.values()];
  const blocker = decidingBlocker(holds)?.name;
  const event = all.find((hold): hold is Extract<Hold, { kind: "event" }> => hold.kind === "event")?.event
    ?? all.find((hold): hold is Extract<Hold, { kind: "blockers" }> => hold.kind === "blockers")?.event;
  if (all.some(({ kind }) => kind === "ask")) {
    return blocker !== undefined ? `Waiting on you, and on ${blocker}` : event !== undefined ? "Waiting on you and an outside event" : "Waiting on you";
  }
  if (blocker !== undefined) return `Waits for ${blocker}`;
  // No blocker or event is left: every chain ends at a pull request merged in review, so the deploy wait decides.
  return event === undefined ? null : `Waits for: ${event}`;
}

/** What holds one open ticket, or null when it can move. A lane's question does neither: its orchestrator may answer it. */
function holdReader(input: StatusInput): (member: Member) => Hold | null {
  const { evidence, assignments, asked, now, plan, pullRequestsOf, blockerState } = input;
  const { mergedByMember } = mergeEvidence(evidence);
  const moving = laneKeys(assignments);
  const members = new Map((confirmedMembers(evidence) ?? []).map((member) => [refKey(member.issueRef), member]));
  const readAt = Date.parse(newestConfirmed(evidence.membership)!.readAt);
  // Only a started ticket's pull requests are always read, so there an old answer means a failing read, not a forgotten one.
  const counts = ({ category }: Member, status: ReturnType<typeof confirmedPrStatus>) =>
    status?.snapshot.state === "open" && (category === "started" || now - Date.parse(status.readAt) <= PR_STATUS_MAX_AGE_MS);
  return (member) => {
    const key = refKey(member.issueRef);
    if (moving.has(key)) return null;
    if (asked.has(key)) return { kind: "ask" };
    // A review state alone moves nothing: only a lane above or a confirmed open pull request below counts as moving.
    const statuses = (pullRequestsOf?.(member.issueRef) ?? []).map(({ row }) => confirmedPrStatus(row));
    if (statuses.some((status) => counts(member, status))) return null;
    // A merged pull request in a review state waits on a deploy, not on a lane: it holds the ticket without naming a blocker.
    if (isReviewState(input.policy, member.teamId, member.workflowStateId, member.workflowStateName)
      && (mergedByMember.has(key) || statuses.some((status) => status?.snapshot.state === "merged"))) return { kind: "deploy" };
    const linked = member.blockedBy.flatMap((blocker) => {
      const here = members.get(refKey(blocker.issueRef));
      const state = blockerState(here ?? blocker, readAt);
      return state.open ? [{ key: refKey(blocker.issueRef), name: state.identifier }] : [];
    });
    const blockers = [...new Map([...linked, ...plan.tickets.get(key) ?? []].map((wait) => [wait.key, wait])).values()];
    const event = member.category === "started" ? undefined : plan.events.get(key) ?? member.descriptionWait ?? undefined;
    // An unread pull request read does not lift a blocker or event hold; memberWork judges the uncertainty itself.
    return holdFrom(blockers, event);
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
  const explained = new Set([...holds].filter(([, hold]) => hold.kind !== "blockers" || hold.event !== undefined).map(([key]) => key));
  const reaches = ({ key, blockers }: (typeof chains)[number]) => !explained.has(key) && blockers.every((blocker) => explained.has(blocker.key));
  for (let next = chains.find(reaches); next !== undefined; next = chains.find(reaches)) explained.add(next.key);
  const deployKeys = new Set([...holds].filter(([, hold]) => hold.kind === "deploy").map(([key]) => key));
  return chains.filter(({ key }) => !explained.has(key)).flatMap(({ blockers }) => blockers.filter((blocker) => !deployKeys.has(blocker.key))).sort(byName)[0];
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
