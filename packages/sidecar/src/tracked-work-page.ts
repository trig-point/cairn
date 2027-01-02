import { createHash } from "node:crypto";
import { GITHUB_HOST } from "@cairn/contract/config";
import { DEFAULT_NEGLECT_DAYS } from "@cairn/contract/config-values";
import { earlierTasks, planKeelTasks, splitWaves } from "@cairn/contract/keel";
import { CLASS_CHANGES_SHOWN, isClosedUnmerged, KEEL_NOT_FOUND, KEEL_WAITS_FOR_MAX, pullRequestReview, REPOSITORY_WORKFLOW_PATH, scopeKey, type DerivePolicy, type DerivedResult, type EvidenceRole, type ExternalRef, type KeelNote, type KeelSource, type Observation, type StoredSnapshot, type TrackedActor, type TrackedItem, type WorkflowCategory } from "@cairn/contract/tracked-work";
import {
  deriveSourceStatuses,
  failedSourceReads,
  GITHUB_NO_ACCESS,
  KEEL_NOTE_FAILURE_MAX,
  MAX_MEMBER_PULL_REQUESTS,
  MAX_RETAINED_CROSS_PROJECT_MEMBERS,
  reviewRoundText,
  NUMBER_MIN_DURATIONS,
  NUMBERS_WINDOW_DAYS,
  type FreeLanes,
  type KeelNotReadReason,
  type PageMember,
  type NotReportingMachine,
  type BoardNumbers, type DirectorWait,
  type OpenToMerge,
  type ProjectDetail,
  type RailEntry,
  TRACKED_WORK_SLICE_MAX_ROWS,
  type SourceEvidence,
  type SummaryDetail,
  type TrackedWorkPage,
  type TrackedWorkPageRequest,
  type TrackedWorkSection,
  type TrackedWorkSlice,
  type TrackedWorkSliceRequest,
  type TrackedWorkSummary,
  type PageActor,
  type PageClassChanges,
} from "@cairn/contract/tracked-work-page";
import { findOrchestrator, ROSTER_NOT_CURRENT, type FleetReading } from "./tracked-work-owners.ts";
import { checkKeel, currentKeelReads, currentKeelSnapshot, hasPlan, isPlanMissing, keelObservation, keelSnapshot, membersOutsidePlan, planReads, type KeelCheckInput } from "./tracked-work-keel-notes.ts";
import { confirmedMembers, deriveAttention, type AssignmentClaim, type Attention } from "./tracked-work-attention.ts";
import { confirmedPostMerge, deriveTrackedWork, isCurrentRead, isOpen, keelLinkUnreadable, keelSourceOf, issueKeyOf, isClosedByArchive, newestConfirmed, refKey, resolvePostMerge, waitsAfterMerge, type IssueKey, type ItemEvidence } from "./tracked-work-state.ts";
import { linearUuid, requestKey } from "./tracked-work-keys.ts";
import { PR_STATUS_MAX_AGE_MS, READY_LINKS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { entriesByIssue, outsideCategories, outsideMemberOf, tooOld, type OutsideEntries, type OutsideEntry } from "./tracked-work-outside-tickets.ts";
import { openBlockers } from "./tracked-work-readiness.ts";
import { membersToRead, confirmedPrStatus, OPEN_LINKS_REFUSALS, repositoriesOfPulls, type StartedPrReads, type TicketPrReads } from "./tracked-work-pr-status.ts";
import type { ReadyOrder } from "./tracked-work-board-record.ts";
import { lanesNeverSetUp, planNextStep, planReadyOrder, readyTicketRows, readyWaitsCount, type OrderInput, type ReadyWaitsAnswer } from "./tracked-work-ready-view.ts";
import { asNewestRead, countedFor, newestReads, NOT_STARTED, askedAs, planNames, planResolver, type ResolvedPlan, type ResolvedTask, type ResolvePlan, type NewestRead, type TicketName } from "./tracked-work-plan-reading.ts";
import { ticketVerdicts } from "./tracked-work-ready-verdict.ts";
import type { ReadinessVerdict } from "./tracked-work-readiness.ts";
import { blockerStateReader, countedOpenPr, planHolds, projectStatus, type BlockerState, type PlanHolds, type PlanReading, type StatusInput } from "./tracked-work-status.ts";
import type { LostAttempt, StoredInitiative, StoredObservation } from "./tracked-work-store.ts";
import { buildTokensOf } from "./tracked-work-build-tokens.ts";
import { namesOfReviews, presentAddress, type RepositoryNames } from "./repository-names.ts";
import { medianOf, pullKey, reviewedAtMergeOf, reviewTokensOf, type MergedPull, type MergedWindow } from "./tracked-work-review-tokens.ts";

/** The V1 tiers in display order. Registration accepts only these; a stored item on any other tier is listed after them. */
export const TRACKED_WORK_TIERS: readonly Readonly<{ tier: string; label: string }>[] = [
  { tier: "now", label: "Now" },
  { tier: "next", label: "Next" },
  { tier: "later", label: "Later" },
];

/** Each tier's neglect window in milliseconds. A tier with no default is left out. */
export function neglectWindows(): ReadonlyMap<string, number> {
  return new Map(TRACKED_WORK_TIERS.flatMap(({ tier }) => {
    const tierDays = DEFAULT_NEGLECT_DAYS[tier];
    return tierDays === undefined ? [] : [[tier, tierDays * 86_400_000] as const];
  }));
}

/** Every section still waits on its producer; one leaves this list when that producer's first real read lands. A mirror is not listed: unused is not missing. */
const SECTIONS_NOT_SET_UP: readonly TrackedWorkSection[] = ["lanes", "assignments", "asks", "keel", "reviewRounds", "merge"];

/** How one item's connection is read. A null interval never makes that read stale. */
export type ConnectionPolicy = Readonly<{ derive: DerivePolicy; staleAfterMs: number | null }>;

export type PageInput = Readonly<{
  request: TrackedWorkPageRequest;
  /** Epoch milliseconds, one instant for every item, the sources and `readAt`. */
  evaluatedAt: number;
  items: readonly Readonly<{ item: TrackedItem; evidence: ItemEvidence }>[];
  startedPrReads?: StartedPrReads;
  /** Every tracked initiative, one with no project on the board included. */
  initiatives?: readonly StoredInitiative[];
  /** The stored review rounds, one row for the whole board; unread when absent. */
  reviews?: Observation<"reviews">;
  /** The stored status read of any pull request: a merge it saw outranks an older merge read. */
  prStatusOf?: (prRef: ExternalRef) => Observation<"pr-status">;
  /** Each project's ready tickets with nobody on them, by item ID; undefined when lanes were never set up. */
  readyWaits?: ReadonlyMap<string, ReadyWaitsAnswer> | undefined;
  policyFor: (connectionId: string, itemId?: string) => ConnectionPolicy;
  neglectWindowMs: ReadonlyMap<string, number>;
  claims: readonly AssignmentClaim[];
  /** The fleet a stored orchestrator name is looked up in; undefined when it could not be read. */
  fleet?: FleetReading | undefined;
  /** True when at least one machine reports lanes; Lanes and Assignments leave Not set up. The others are named in `notReporting`. */
  fleetReporting?: boolean;
  /** The machines that gave no lanes, shown as lines under the page header. */
  notReporting?: readonly NotReportingMachine[];
  /** The connections whose webhook Linear has turned off, shown the same way. */
  linearUpdatesPaused?: readonly string[];
  /** True when a GitHub merge reader is running; Merge state leaves Not set up once any merge read is confirmed. */
  mergeReader?: boolean;
  hasGitHubOwner?: boolean | undefined;
  /** Lane admission headroom; a known count above 0 splits each wave too big for it into parts. Absent means unknown. */
  freeLanes?: FreeLanes;
  /** Reads the store dropped as busy, by `requestKey`; each counts as a failed latest attempt in the source statuses only. */
  lostAttempts?: ReadonlyMap<string, LostAttempt>;
  /** Open asks joined to their tickets across every project; undefined leaves Asks not set up. */
  asks?: readonly PageAsk[];
  /** A connection's stored answers about plan tickets that no tracked project holds. */
  outsideTickets?: (connectionId: string) => OutsideEntries;
  /** False when the connection is gone, or its team list is read and lacks this team key. */
  readsTeam?: (connectionId: string, teamKey: string) => boolean;
  /** An open ticket's stored pull requests, looked up when no lane, ask or review state decides whether it can move. */
  pullRequestsOf?: StatusInput["pullRequestsOf"];
  /** Each ticket's pull request reads with their latest outcome; absent leaves their certainty to direct callers. */
  pullRequestReadOf?: (issueRef: ExternalRef) => TicketPrReads;
  /** An unfinished ticket's stored link read; `ready` when the links of a ticket not started are read too. */
  openTicketReads?: (issueRef: ExternalRef) => Readonly<{ ready: boolean; links: Observation<"open-links"> }>;
  /** The stored read of what the reviews of merged pull requests took. */
  reviewTokens?: Observation<"review-tokens">;
  /** The stored answers about the sessions that built them. */
  buildTokens?: Observation<"build-tokens">;
  /** How long questions to the director waited, from the host's delivery records. */
  directorWait?: DirectorWait;
  /** True for the first minutes after a host start, while a machine that is not connected may still come back. */
  hostStarting?: boolean;
}>;

/** An open ask joined to the one tracked issue its ticket names. */
export type PageAsk = Readonly<{ askId: string; title: string; issueRef: ExternalRef; createdAt: string }>;

/** `asks` are the project's own, oldest first. */
type Derived = Readonly<{ item: TrackedItem; evidence: ItemEvidence; result: DerivedResult; attention: Attention; asks: readonly PageAsk[]; status: RailEntry["status"]; planned: PlanHolds["tickets"] }>;
type PresentMember = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type KeelEvidence = Pick<ItemEvidence, "project" | "membership" | "keel" | "workflow" | "workflowRepositories" | "clearedWorkflowRepository">;
type KeelItem = Readonly<{ item: TrackedItem; evidence: KeelEvidence }>;
type TicketHolder = Readonly<{ item: TrackedItem; projectName: string | null; member: PresentMember; membership: Observation<"membership">; waiting: readonly string[] }>;
/** Who holds a ticket: this project, another tracked project, or none. */
type TicketPlace = Readonly<{ where: "own" | "outside" }> | Readonly<{ where: "tracked"; holder: TicketHolder }>;
type KeelTickets = Readonly<{ place: (issueRef: ExternalRef) => TicketPlace; namedElsewhere: ReadonlySet<IssueKey> }>;
/** A plan's tickets outside this project, by issue. */
type PlacedTickets = Readonly<{ tracked: ReadonlyMap<IssueKey, TicketHolder>; outside: ReadonlySet<IssueKey> }>;
type Categories = ReadonlyMap<IssueKey, WorkflowCategory>;
/** Why a ticket has no state: a confirmed absence, or the reason nothing current is known. */
type UnreadTicket = Readonly<{ state: "not-found" }> | Readonly<{ state: "not-read"; notRead: KeelNotReadReason }>;

/** For a key `outsideCategories` leaves out. `teamRead` is false when the connection is gone, or its team list is read and lacks the key's team. */
function unreadTicket(entry: OutsideEntry | undefined, teamRead: boolean, now: number, staleAfterMs: number | null): UnreadTicket {
  const answer = entry?.answer ?? null;
  // Linear also finds nothing under a renamed team's old key, so "not found" counts only for a team that exists.
  if (teamRead && answer?.ticket === null && !tooOld(answer.readAt, now, staleAfterMs)) return { state: "not-found" };
  const notRead = (reason: KeelNotReadReason) => ({ state: "not-read", notRead: reason }) as const;
  if (!teamRead) return notRead("no-connection");
  const failure = entry?.failure ?? null;
  return notRead(unreadReason(failure?.reason ?? null, answer !== null));
}

/** Why a ticket's own read gives nothing to judge by: its last try failed, it was never read, or the answer is old. */
function unreadReason(failure: string | null, answered: boolean): KeelNotReadReason {
  // A single read's own request cap is not Linear's hourly limit.
  if (failure !== null) return failure !== "request-budget" && OPEN_LINKS_REFUSALS.has(failure) ? "hourly-limit" : "failed";
  return answered ? "too-old" : "never-read";
}

/** What Linear said about a connection's outside tickets, by issue. A name nobody resolved has only why, asked by the name. */
type OutsideAnswers = Readonly<{ categories: Categories; unread: (ticket: TicketName) => UnreadTicket; urlOf: (issueRef: ExternalRef) => string | undefined }>;
const NO_ANSWERS: OutsideAnswers = { categories: new Map(), unread: () => ({ state: "not-read", notRead: "never-read" }), urlOf: () => undefined };

function sameProject(left: TrackedItem, right: TrackedItem): boolean {
  const projectId = left.canonicalProjectId ?? linearUuid(left.projectRef.externalId);
  return left.itemId === right.itemId || (projectId !== undefined && projectId === (right.canonicalProjectId ?? linearUuid(right.projectRef.externalId)));
}

/** Membership is indexed in rail order, by issue. */
export function buildKeelTicketResolver(items: readonly KeelItem[], now: number, staleAfter: (connectionId: string, itemId?: string) => number | null,
  outsideOf?: (connectionId: string) => OutsideEntries): (item: TrackedItem) => KeelTickets {
  const holders = new Map<IssueKey, TicketHolder[]>();
  const referrers = new Map<IssueKey, TrackedItem[]>();
  const membersByItem = new Map<string, readonly PresentMember[]>();
  const resolverOf = planResolver(items, outsideOf);
  for (const { item, evidence } of items) {
    const project = newestConfirmed(evidence.project);
    const projectName = project?.outcome === "read" ? project.snapshot.name : null;
    const members = confirmedMembers(evidence) ?? [];
    const { waiting } = resolvePostMerge(item, evidence);
    membersByItem.set(item.itemId, members);
    for (const member of members) {
      const key = issueKeyOf(member.issueRef);
      holders.set(key, [...holders.get(key) ?? [], { item, projectName, member, membership: evidence.membership[0] ?? { outcome: "unread" }, waiting }]);
    }
    if (item.abandonment !== null) continue;
    const keel = keelObservation(item, evidence);
    if (keel === undefined) continue;
    const current = currentKeelSnapshot(keel, { now, staleAfterMs: staleAfter(item.projectRef.connectionId, item.itemId) });
    for (const { issue } of current === null ? [] : resolverOf(item)(current, null).tasks) {
      if (issue !== null) referrers.set(issueKeyOf(issue), [...referrers.get(issueKeyOf(issue)) ?? [], item]);
    }
  }
  return (item) => ({
    place: (issueRef) => {
      const matches = holders.get(issueKeyOf(issueRef));
      if (matches === undefined) return { where: "outside" };
      if (matches.some((holder) => holder.item.itemId === item.itemId)) return { where: "own" };
      const readAt = ({ membership }: TicketHolder) => "latest" in membership && membership.confirmed !== null ? Date.parse(membership.confirmed.readAt) : -Infinity;
      const holder = matches.filter((match) => !sameProject(match.item, item)).sort((left, right) => readAt(right) - readAt(left))[0];
      return holder === undefined ? { where: "own" } : { where: "tracked", holder };
    },
    namedElsewhere: new Set((membersByItem.get(item.itemId) ?? []).map(({ issueRef }) => issueKeyOf(issueRef))
      .filter((key) => referrers.get(key)?.some((referrer) => !sameProject(referrer, item)))),
  });
}

/** Until the project's own members are read, none of its plan's tickets counts as outside. */
export function placeTickets(snapshot: ResolvedPlan, present: readonly PresentMember[] | null, tickets: KeelTickets | undefined): PlacedTickets {
  const tracked = new Map<IssueKey, TicketHolder>();
  const outside = new Set<IssueKey>();
  for (const { issue, doubled } of snapshot.tasks) {
    const place = issue === null || doubled ? undefined : tickets?.place(issue);
    if (place?.where === "tracked") tracked.set(issueKeyOf(issue!), place.holder);
    if (place?.where === "outside" && present !== null) outside.add(issueKeyOf(issue!));
  }
  return { tracked, outside };
}

/**
 * Every key the plans name and every open blocker no tracked project holds, and those outside keys no tracked
 * ticket has now or had, by uppercase key. The items share one connection.
 */
export function plannedTickets(items: readonly KeelItem[]): Readonly<{ named: ReadonlySet<string>; outside: ReadonlySet<string> }> {
  const tracked = new Set(items.flatMap(({ evidence }) => (confirmedMembers(evidence) ?? [])
    .flatMap(({ identifier, previousIdentifiers = [] }) => [identifier, ...previousIdentifiers].map((key) => key.toUpperCase()))));
  const held = new Set(items.flatMap(({ evidence }) => (confirmedMembers(evidence) ?? []).map(({ issueRef }) => refKey(issueRef))));
  // The names a plan is judged by, which a broken link does not drop.
  const plans = items.map(({ item, evidence }) => ({ read: confirmedMembers(evidence) !== null,
    keys: (planNames(item, evidence).snapshot?.tasks ?? []).flatMap(({ ticket }) => ticket === null ? [] : [ticket.toUpperCase()]) }));
  // An open blocker a confirmed member waits on, held by no tracked project, is asked for like a plan ticket so its project can be named.
  const blocks = items.map(({ item, evidence }) => (confirmedMembers(evidence) ?? []).flatMap((member) => member.blockedBy.flatMap((blocker) =>
    isOpen(blocker.category) && blocker.issueRef.connectionId === item.projectRef.connectionId
      && !held.has(refKey(blocker.issueRef)) && !tracked.has(blocker.identifier.toUpperCase())
      ? [blocker.identifier.toUpperCase()] : [])));
  return { named: new Set([...plans.flatMap(({ keys }) => keys), ...blocks.flat()]),
    // Until the project's own members are read, none of its plan's tickets counts as outside.
    outside: new Set([...plans.flatMap(({ read, keys }) => read ? keys.filter((key) => !tracked.has(key)) : []), ...blocks.flat()]) };
}

type KeelTaskState = PageKeel["tasks"][number]["state"];

/** The tickets other projects hold for a plan, each as its newest read has it. */
const latestHolders = (placed: PlacedTickets, newest: ReadonlyMap<string, NewestRead>): PlacedTickets => ({ outside: placed.outside,
  tracked: new Map([...placed.tracked].map(([key, holder]) => [key, { ...holder, member: newest.get(refKey(holder.member.issueRef))?.member ?? holder.member }])) });

/** The one rule for a task's state, "ready" included: the page shows it and the refresher reads by it. */
export function planTaskStates(snapshot: ResolvedPlan, present: readonly PresentMember[] | null, placed: PlacedTickets, answered: Categories, unread = NO_ANSWERS.unread) {
  // The planner matches by string, so it is given the issue's key as the ticket and as each member's identifier.
  const byIssue = (issueRef: ExternalRef, category: WorkflowCategory) => ({ identifier: issueKeyOf(issueRef), category });
  const members = present === null ? null : present.map(({ issueRef, category }) => byIssue(issueRef, category));
  const elsewhere = [...[...placed.tracked.values()].map(({ member: { issueRef, category } }) => byIssue(issueRef, category)),
    ...[...placed.outside].flatMap((identifier) => { const category = answered.get(identifier); return category === undefined ? [] : [{ identifier, category }]; })];
  // A name without one issue matches nothing.
  const matchOf = ({ name, issue, doubled }: ResolvedTask): string | null => name === null ? null : issue === null || doubled ? `?${name}` : issueKeyOf(issue);
  const plan = planKeelTasks(snapshot.tasks.map((task) => ({ ...task, ticket: matchOf(task) })), members, elsewhere);
  const planned = new Map(plan.tasks.map((entry) => [entry.task, entry]));
  const ready = new Set(plan.ready);
  const started = new Set([...members ?? [], ...elsewhere].filter(({ category }) => category === "started").map(({ identifier }) => identifier));
  // A key the host never asks for belongs to a project on the board, so that project's read must settle it.
  const gaps = new Map(snapshot.tasks.flatMap((entry): [string, UnreadTicket & { ticket: string }][] => {
    if (entry.doubled) return [[entry.task, { ticket: entry.name!, state: "not-read", notRead: "named-twice" }]];
    if (entry.name === null || planned.get(entry.task)!.state !== "unknown") return [];
    const elsewhereOnBoard = entry.issue === null ? present === null : !placed.outside.has(issueKeyOf(entry.issue));
    return [[entry.task, { ticket: entry.name, ...elsewhereOnBoard ? { state: "not-read", notRead: "project-not-read" } as const : unread(entry) }]];
  }));
  const states = new Map(snapshot.tasks.map((entry): [string, KeelTaskState] => {
    const { task } = entry;
    const gap = gaps.get(task);
    if (gap !== undefined) return [task, gap.state];
    if (planned.get(task)!.state === "finished") return [task, "done"];
    const match = matchOf(entry);
    if (match !== null && started.has(match as IssueKey)) return [task, "in-flight"];
    return [task, ready.has(task) ? "ready" : "waiting"];
  }));
  return { plan, planned, states, gaps };
}

type PlanHeld = Readonly<{ planned: ReturnType<typeof planTaskStates>["planned"]; placed: PlacedTickets; ownByIssue: ReadonlyMap<IssueKey, PresentMember>;
  answers: Categories }>;

/** Adds the issues one plan holds to `held`, and hands on the outside tickets whose links a ready task needs. */
function holdByPlan(plan: ResolvedPlan, { planned, placed, ownByIssue, answers }: PlanHeld, held: Set<string>, onOutside: (key: string) => void): void {
  for (const entry of plan.tasks) {
    const { task, waitsFor, issue, doubled } = entry;
    if (issue === null || doubled) continue;
    const key = issueKeyOf(issue);
    const member = ownByIssue.get(key) ?? placed.tracked.get(key)?.member;
    if (waitsFor !== undefined || earlierTasks(plan.tasks, task).some((earlier) => planned.get(earlier.task)!.state === "open")) {
      held.add(refKey(issue));
    } else if (member === undefined && placed.outside.has(key) && planned.get(task)!.state === "open" && NOT_STARTED.has(answers.get(key) ?? "backlog")) {
      onOutside(askedAs(entry)!);
    }
  }
}

/**
 * The tickets of every project that a start could name, by `refKey`: not started by their newest read, with no hold that a
 * plan, a description or a blocker confirms. Those no tracked project holds are not in the set: `onOutside` gets each
 * planned one with the plan's uppercase key.
 */
export function readyTickets(items: readonly KeelItem[], answersOf: (connectionId: string) => ReadonlyMap<string, WorkflowCategory> = () => new Map(),
  onOutside: (item: TrackedItem, key: string) => void = () => {}, outsideOf: (connectionId: string) => OutsideEntries = () => new Map()): ReadonlySet<string> {
  const ordered = railOrder(items);
  // The clock and stale limit decide only `namedElsewhere`, which is not used here.
  const ticketsOf = buildKeelTicketResolver(ordered, 0, () => null, outsideOf);
  const blockerState = blockerStateReader(countedFor(ordered), outsideOf);
  const newest = newestReads(ordered);
  const planHeld = new Set<string>();
  const resolverOf = planResolver(ordered, outsideOf);
  for (const { item, evidence } of ordered) {
    // The names a failed read or a broken link keeps also keep their holds.
    const { snapshot } = planNames(item, evidence);
    if (snapshot === null) continue;
    const { connectionId } = item.projectRef;
    const confirmed = confirmedMembers(evidence);
    const present = confirmed === null ? null : asNewestRead(confirmed, newest);
    const resolved = resolverOf(item)(snapshot, present);
    const placed = latestHolders(placeTickets(resolved, present, ticketsOf(item)), newest);
    const byName = answersOf(connectionId);
    const answers = new Map(resolved.tasks.flatMap(({ issue, name }) => { const category = issue === null ? undefined : byName.get(name!.toUpperCase()); return category === undefined ? [] : [[issueKeyOf(issue!), category] as const]; }));
    const { planned } = planTaskStates(resolved, present, placed, answers);
    const ownByIssue = new Map((present ?? []).map((member) => [issueKeyOf(member.issueRef), member]));
    holdByPlan(resolved, { planned, placed, ownByIssue, answers }, planHeld, (key) => onOutside(item, key));
  }
  return new Set([...newest].flatMap(([ref, { member, byRef, readAt }]) => NOT_STARTED.has(member.category) && !planHeld.has(ref)
    && member.descriptionWait == null && openBlockers(member.blockedBy, byRef, blockerState, readAt).length === 0 ? [ref] : []));
}

/** Builds the page from one read of the store. Pure: it reads no store and no clock. */
export function buildTrackedWorkPage(input: PageInput): TrackedWorkPage {
  const { frame, selected } = pageFrame(input);
  return { ...frame, selection: selected === undefined ? frame.selection : { kind: "project", detail: projectDetail(selected) } };
}

/** The page without completed history: open rows, the Completed header, PR counts and grouped notes. */
export function buildTrackedWorkSummary(input: PageInput): TrackedWorkSummary {
  const { frame, selected } = pageFrame(input);
  return { ...frame, selection: selected === undefined ? frame.selection : { kind: "project", detail: summaryDetail(selected) } };
}

function pageFrame(input: PageInput): Readonly<{ frame: Omit<TrackedWorkPage, "selection"> & { selection: Exclude<TrackedWorkPage["selection"], { kind: "project" }> }; selected: Selected | undefined }> {
  const { request, evaluatedAt } = input;
  const joined = [...input.asks ?? []].sort((left, right) => Date.parse(left.createdAt) - Date.parse(right.createdAt) || compareText(left.askId, right.askId));
  const counted = blockerStateReader(countedFor(input.items), input.outsideTickets);
  // A project the operator gave up counts only where it is the one shown.
  const blockerStateOf = (item: TrackedItem) => item.abandonment === null ? counted : blockerStateReader(countedFor(input.items, item.itemId), input.outsideTickets);
  const resolveKeelTickets = buildKeelTicketResolver(railOrder(input.items), evaluatedAt, (connectionId, itemId) => input.policyFor(connectionId, itemId).staleAfterMs, input.outsideTickets);
  const resolverOf = planResolver(input.items, input.outsideTickets);
  const currentItems = new Set(input.items.filter(({ item, evidence }) => isCurrentRead(evidence.membership[0], evaluatedAt, input.policyFor(item.projectRef.connectionId, item.itemId).staleAfterMs)).map(({ item }) => item.itemId));
  const derived = input.items.map(({ item, evidence }): Derived => {
    const { derive, staleAfterMs } = input.policyFor(item.projectRef.connectionId, item.itemId);
    const base = { item, evidence, evaluatedAt, policy: derive };
    const blockerState = blockerStateOf(item);
    const attention = deriveAttention({ ...base, neglectWindowMs: input.neglectWindowMs, claims: input.claims, blockerState });
    const result = deriveTrackedWork(base);
    const { needYou, ...asked } = withAsks(attention, evidence, joined);
    const plan = planHolds({ item, evidence, now: evaluatedAt, staleAfterMs, lostAttempts: input.lostAttempts }, planReading(item, evidence, input, resolveKeelTickets(item), currentItems, resolverOf(item)), blockerState,
      input.outsideTickets?.(item.projectRef.connectionId));
    // The one set of blocked tickets: an open link, or a confirmed open earlier task in the plan.
    const blocked = new Set([...(attention.work?.blocked ?? []).map(({ issueRef }) => refKey(issueRef)), ...plan.tickets.keys()]).size;
    let readDelivery: ReturnType<typeof deliveryReader> | undefined;
    const status = projectStatus({
      item, evidence, result, assignments: attention.assignments, blocked, plan, needYou, now: evaluatedAt, staleAfterMs, policy: derive, blockerState,
      hasCompletedDelivery: (member) => (readDelivery ??= deliveryReader(evidence, namesOfReviews(input.reviews)))(member).stage === "merged",
      asked: new Set(asked.asks.map(({ issueRef }) => refKey(issueRef))), fleet: input.fleet, hostStarting: input.hostStarting === true, lostAttempts: input.lostAttempts, pullRequestsOf: input.pullRequestsOf, pullRequestReadOf: input.pullRequestReadOf,
    });
    return { item, evidence, result, ...asked, status, planned: plan.tickets };
  });
  const tiers = tierOrder(derived.map(({ item }) => item.tier));
  const ordered = railOrder(derived);
  // No item records a director until directors are assigned, so a named director has none and every item is unassigned.
  const inScope = request.directors.scope === "director" ? [] : ordered;
  const selected = request.project === null ? inScope[0] : inScope.find(({ item }) => item.itemId === request.project);
  const statusReads = new Map(inScope.flatMap(({ evidence }) => (confirmedMembers(evidence) ?? []).flatMap((member) =>
    startedPrReadsFor(member, input.startedPrReads).map(({ prRef, row }) => [refKey(prRef), row] as const))));
  const mergeSetUp = input.mergeReader === true && derived.some(({ evidence }) => evidence.merges.some(({ rows }) => rows.some((row) => row.confirmed !== null)));
  const keelSetUp = derived.some(({ item, evidence }) => keelSnapshot(item, evidence) !== null);
  const fleetSections: readonly TrackedWorkSection[] = input.fleetReporting === true ? ["lanes", "assignments"] : [];
  const stored = boardNumbersOf(input);
  // Needs no GitHub read, so it stands without the other numbers.
  const numbers = input.directorWait === undefined ? stored : { ...stored, directorWait: input.directorWait };
  const waiting = SECTIONS_NOT_SET_UP.filter((section) => !fleetSections.includes(section) && (section !== "merge" || !mergeSetUp) && (section !== "keel" || !keelSetUp)
    && (section !== "asks" || input.asks === undefined) && (section !== "reviewRounds" || !reviewsRead(input.reviews)));
  const sources = deriveSourceStatuses(sourceEvidence(inScope, input.policyFor, input.lostAttempts), { now: evaluatedAt, staleAfterMs: { project: null, membership: null, links: null, merge: null, keel: null } }, [...statusReads.values()]);
  return {
    frame: {
      request,
      readAt: new Date(evaluatedAt).toISOString(),
      sources: input.mergeReader === false || input.hasGitHubOwner === false ? { ...sources, github: { ...sources.github, lastReadAt: null } } : sources,
      tiers,
      rail: inScope.map((entry) => ({ ...railEntry(entry, input.fleet), ...readyWaitsCount(input.readyWaits?.get(entry.item.itemId)) })),
      selection: { kind: request.project === null ? "none" : "missing" },
      ...(request.directors.scope === "director" || (input.initiatives?.length ?? 0) === 0 ? {} : { initiatives: input.initiatives!.map(pageInitiative) }),
      notSetUp: request.directors.scope === "director" ? [...waiting, "directors"] : waiting,
      ...(input.notReporting === undefined || input.notReporting.length === 0 ? {} : { notReporting: [...input.notReporting].sort((left, right) => compareText(left.machine, right.machine)) }),
      ...(input.linearUpdatesPaused === undefined || input.linearUpdatesPaused.length === 0 ? {} : { linearUpdatesPaused: [...input.linearUpdatesPaused].sort(compareText) }),
      ...(input.freeLanes === undefined ? {} : { freeLanes: input.freeLanes }),
      ...(numbers === undefined ? {} : { numbers }),
    },
    selected: selected === undefined ? undefined : selectedProject(selected, input, resolveKeelTickets(selected.item), blockerStateOf(selected.item),
      derived.flatMap(({ attention }) => attention.assignments)),
  };
}

type MergedRead = Readonly<{ readAt: string; mergedAt: string | null; openedAt: string | null; headOid: string | null }>;
type LinkedPull = { repository: string; number: number; merged: MergedRead[]; settled: boolean; noAccess: boolean };
type PullRead = Observation<"merge"> | Observation<"pr-status"> | undefined;
/** A ticket's pull requests without those closed without a merge; `unread` ones have no stored state. `doubt` says that it may have another one. */
type TicketPulls = { issueRef: ExternalRef; key: string; doubt: boolean; pulls: Set<string>; unread: Set<string> };

/** What the stored reads say about linked pull requests, each once, and how complete those reads are. */
class PullReads {
  readonly pulls = new Map<string, LinkedPull>();
  readonly #tickets = new Map<string, TicketPulls>();
  incomplete = false;
  oldestReadAt: string | null = null;
  readonly windowStart: number;
  readonly #now: number;

  readonly #names: RepositoryNames;

  constructor(now: number, names: RepositoryNames) {
    this.#names = names;
    this.#now = now;
    this.windowStart = now - NUMBERS_WINDOW_DAYS * 86_400_000;
  }

  /** Counts one read that can still change. */
  cover(row: Observation<EvidenceRole> | undefined, limitMs: number): void {
    const read = row !== undefined && "latest" in row ? row : undefined;
    if (read === undefined || read.latest.outcome === "failed" || this.isOld(read.latest.readAt, limitMs)) this.incomplete = true;
    const readAt = read?.confirmed?.readAt;
    if (readAt !== undefined && (this.oldestReadAt === null || Date.parse(readAt) < Date.parse(this.oldestReadAt))) this.oldestReadAt = readAt;
  }

  /** An open read past its limit does not settle the pull request, since the merge may have come after it. */
  add(prRef: ExternalRef, row: PullRead, limitMs: number): void {
    const confirmed = row !== undefined && "latest" in row ? row.confirmed : null;
    const snapshot = confirmed?.snapshot ?? null;
    const open = snapshot?.state === "open" && !isClosedByArchive(snapshot);
    // Access is the operator's to give, so waiting for the next read would not complete the number.
    const noAccess = confirmed === null && row !== undefined && "latest" in row && row.latest.failure === GITHUB_NO_ACCESS;
    if (!noAccess && (snapshot === null || open)) this.cover(row, limitMs);
    const { repository, number } = linkedPull(prRef, snapshot, this.#names);
    const key = pullKey({ repository, number });
    const pull = this.pulls.get(key) ?? { repository, number, merged: [], settled: false, noAccess: false };
    this.pulls.set(key, pull);
    pull.noAccess ||= noAccess;
    if (confirmed === null) return;
    if (snapshot?.state !== "merged") pull.settled ||= !open || !this.isOld(confirmed.readAt, limitMs);
    // A status read's head can be older than the merged one, so only a merge read's counts.
    else pull.merged.push({ readAt: confirmed.readAt, headOid: "deliveredRevision" in snapshot ? snapshot.headOid ?? null : null, openedAt: snapshot.openedAt ?? null, mergedAt: ("mergedAt" in snapshot ? snapshot.mergedAt : confirmed.sourceChangedAt) ?? null });
  }

  /** Notes which pull requests a ticket has. `doubt` is for a link read that is missing or old, so it cannot rule out another one. */
  addTicket({ issueRef, identifier }: Pick<PresentMember, "issueRef" | "identifier">, doubt: boolean, links: readonly Readonly<{ prRef: ExternalRef }>[], readsOf: (prRef: ExternalRef) => readonly PullRead[]): void {
    const ticket = this.#tickets.get(refKey(issueRef)) ?? { issueRef, key: identifier, doubt: false, pulls: new Set(), unread: new Set() };
    this.#tickets.set(refKey(issueRef), ticket);
    ticket.doubt ||= doubt;
    for (const { prRef } of links) {
      const known = readsOf(prRef).flatMap((row) => row !== undefined && "latest" in row ? row.confirmed?.snapshot ?? [] : []);
      const key = pullKey(linkedPull(prRef, known[0], this.#names));
      if (known.length === 0) ticket.unread.add(key);
      else if (!known.every((read) => isClosedByArchive(read) || isClosedUnmerged(read.state))) ticket.pulls.add(key);
    }
  }

  /** The ticket of each pull request, or why it has no ticket of its own. Only known pull requests give a reason of their own; an unread one is a doubt. */
  ticketReader(): (key: string) => MergedPull["ticket"] {
    const holdersOf = (which: "pulls" | "unread") => Map.groupBy([...this.#tickets.values()].flatMap((ticket) => [...ticket[which]].map((pull) => ({ pull, ticket }))), ({ pull }) => pull);
    const [holders, maybe] = [holdersOf("pulls"), holdersOf("unread")];
    return (key) => {
      const [first, second] = holders.get(key) ?? [];
      if (second !== undefined) return { gap: "several-tickets" };
      if (first === undefined) return { gap: "links-not-read" };
      const { ticket } = first;
      return ticket.pulls.size > 1 ? { gap: "several-pull-requests" } : ticket.doubt || ticket.unread.size > 0 || maybe.has(key) ? { gap: "links-not-read" } : { issueRef: ticket.issueRef, key: ticket.key };
    };
  }

  isOld(readAt: string, limitMs: number): boolean {
    return this.#now - Date.parse(readAt) > limitMs;
  }
}

/** A repository can be renamed after the link was made, so the name that was read wins. */
function linkedPull(prRef: ExternalRef, snapshot: Readonly<{ repositoryRef: ExternalRef }> | null | undefined, names: RepositoryNames): Readonly<{ repository: string; number: number }> {
  const [repository = "", number] = prRef.externalId.split("#");
  return { repository: names.first(snapshot?.repositoryRef.externalId ?? repository), number: Number(number) };
}

/** One project's reads: a completed ticket's links and merges, and every other ticket's open links and statuses. */
function readProjectPulls(reads: PullReads, { item, evidence }: PageInput["items"][number], input: MergedInput): void {
  if (newestConfirmed(evidence.project)?.outcome === "absent") return;
  const staleAfterMs = input.policyFor(item.projectRef.connectionId, item.itemId).staleAfterMs ?? Infinity;
  reads.cover(evidence.membership[0], staleAfterMs);
  const linkRows = new Map(evidence.links.map(({ subject, rows }) => [refKey(subject), rows[0]]));
  const mergeRows = new Map(evidence.merges.map(({ subject, rows }) => [refKey(subject), rows]));
  for (const member of confirmedMembers(evidence) ?? []) {
    const { issueRef, category, completion } = member;
    if (completion !== null) {
      readDoneTicket(reads, member, Date.parse(completion.sourceChangedAt), linkRows.get(refKey(issueRef)), LINK_SWEEP_MS + staleAfterMs,
        (prRef) => mergeReads(mergeRows.get(refKey(prRef)) ?? [], () => input.prStatusOf?.(prRef)));
      continue;
    }
    const ticket = input.openTicketReads?.(issueRef);
    if (category === "started" || ticket?.ready === true) reads.cover(ticket?.links, READY_LINKS_INTERVAL_MS + staleAfterMs);
    const read = ticket !== undefined && "latest" in ticket.links ? ticket.links.confirmed : null;
    const links = read?.snapshot?.links ?? [];
    reads.addTicket(member, read === null || reads.isOld(read.readAt, READY_LINKS_INTERVAL_MS + staleAfterMs), links, (prRef) => [input.prStatusOf?.(prRef)]);
    for (const { prRef } of links) reads.add(prRef, input.prStatusOf?.(prRef), PR_STATUS_MAX_AGE_MS + staleAfterMs);
  }
}

function readDoneTicket(reads: PullReads, member: PresentMember, doneAt: number, links: StoredObservation<"links"> | undefined, limitMs: number, readsOf: (prRef: ExternalRef) => readonly PullRead[]): void {
  const inWindow = doneAt >= reads.windowStart;
  // A good read begun after the ticket was done has the links it was done with, which is enough for this number at any age.
  const settled = links?.confirmed?.outcome === "read" && Date.parse(links.confirmed.startedAt) > doneAt;
  if (inWindow && !settled) reads.cover(links, limitMs);
  // A pull request can be linked after the ticket was done, so only a read that is not old rules out another one.
  reads.addTicket(member, !settled || reads.isOld(links.confirmed.readAt, limitMs), links?.confirmed?.snapshot?.links ?? [], readsOf);
  for (const { prRef } of links?.confirmed?.snapshot?.links ?? []) {
    // An old ticket's pull request counts only for a merge, which can still lie in the window.
    for (const row of readsOf(prRef)) if (inWindow || isMerged(row)) reads.add(prRef, row, limitMs);
  }
}

const isMerged = (row: PullRead): boolean => row !== undefined && "latest" in row && row.confirmed?.snapshot?.state === "merged";

/** A done ticket's reads of one pull request. With no good merge read, a merge its status read already saw stands in for them. */
function mergeReads(rows: readonly StoredObservation<"merge">[], statusOf: () => PullRead): readonly PullRead[] {
  if (!rows.some(({ confirmed }) => confirmed?.outcome === "read")) {
    const status = statusOf();
    if (isMerged(status)) return [status];
  }
  return rows.length === 0 ? [undefined] : rows;
}

/** How long a pull request took, or why it has no duration; null when it did not merge inside the window. */
function openDuration({ merged, settled, noAccess }: LinkedPull, windowStart: number, now: number): number | "noOpeningTime" | "timesNotKnown" | "noAccess" | "notRead" | null {
  if (merged.length === 0) return settled ? null : noAccess ? "noAccess" : "notRead";
  // Read as merged before the window opened, so it did not merge inside it, whatever its times.
  if (merged.some(({ readAt }) => Date.parse(readAt) < windowStart)) return null;
  const mergedAt = onlyTime(merged.map((read) => read.mergedAt));
  if (mergedAt === null) return "timesNotKnown";
  if (mergedAt < windowStart || mergedAt > now) return null;
  const openedAt = onlyTime(merged.map((read) => read.openedAt));
  return openedAt === null || openedAt > mergedAt ? "noOpeningTime" : mergedAt - openedAt;
}

/** What the pull requests of the window are read from. */
export type MergedInput = Pick<PageInput, "items" | "evaluatedAt" | "policyFor" | "openTicketReads" | "prStatusOf" | "reviews">;

function pullReads(input: MergedInput): PullReads {
  const reads = new PullReads(input.evaluatedAt, namesOfReviews(input.reviews));
  for (const entry of input.items) readProjectPulls(reads, entry, input);
  return reads;
}

/** The one rule for which pull requests merged in the last seven days, for every number and for what the review store is asked. */
export const mergedInWindow = (input: MergedInput): MergedWindow => mergedOf(pullReads(input), input.evaluatedAt);

function mergedOf(reads: PullReads, now: number): MergedWindow {
  const merged: MergedPull[] = [];
  const left = { noAccess: 0, notRead: 0 };
  const ticketOf = reads.ticketReader();
  for (const [key, pull] of reads.pulls) {
    const found = openDuration(pull, reads.windowStart, now);
    if (found === "noAccess" || found === "notRead") left[found] += 1;
    else if (found !== null) {
      const mergedAt = onlyTime(pull.merged.map((read) => read.mergedAt));
      const heads = new Set(pull.merged.flatMap((read) => read.headOid ?? []));
      merged.push({ ...heads.size === 1 ? { headOid: [...heads][0]! } : {}, repository: pull.repository, number: pull.number, mergedAt: mergedAt === null ? null : new Date(mergedAt).toISOString(), ticket: ticketOf(key) });
    }
  }
  return { start: reads.windowStart, merged, ...left, incomplete: reads.incomplete };
}

/** The numbers over every tracked project, from stored reads only. Undefined while nothing reads GitHub. */
function boardNumbersOf(input: PageInput): BoardNumbers | undefined {
  if (input.mergeReader !== true || input.items.length === 0) return undefined;
  const reads = pullReads(input);
  const window = mergedOf(reads, input.evaluatedAt);
  const reviewTokens = reviewTokensOf(input.reviewTokens ?? { outcome: "unread" }, window, input.evaluatedAt);
  const buildTokens = buildTokensOf(input.buildTokens, window, input.evaluatedAt);
  return { openToMerge: openToMergeOf(reads, input.evaluatedAt), ...(reviewTokens === undefined ? {} : { reviewTokens }), ...(buildTokens === undefined ? {} : { buildTokens }),
    reviewedAtMerge: reviewedAtMergeOf(input.reviewTokens ?? { outcome: "unread" }, window) };
}

/** How long merged pull requests took from opening to merge. */
function openToMergeOf(reads: PullReads, now: number): OpenToMerge {
  const left = { noOpeningTime: 0, timesNotKnown: 0, noAccess: 0, notRead: 0 };
  const durations: number[] = [];
  for (const pull of reads.pulls.values()) {
    const found = openDuration(pull, reads.windowStart, now);
    if (typeof found === "number") durations.push(found);
    else if (found !== null) left[found] += 1;
  }
  durations.sort((first, second) => first - second);
  const measured = durations.length;
  const merged = measured + left.noOpeningTime + left.timesNotKnown;
  const shared = { measured, total: merged + left.noAccess + left.notRead, ...left, incomplete: reads.incomplete, oldestReadAt: reads.oldestReadAt };
  if (measured >= NUMBER_MIN_DURATIONS) {
    return { state: "measured", medianMs: medianOf(durations), slowestTenthMs: durations[Math.ceil(measured * 0.9) - 1]!, ...shared };
  }
  return { state: merged > 0 ? "too-few" : left.notRead + left.noAccess > 0 || reads.incomplete ? "not-read" : "none-merged", ...shared };
}

/** The one instant that every known time names; null when none is known or two differ. */
function onlyTime(times: readonly (string | null)[]): number | null {
  const instants = new Set(times.flatMap((time) => time === null ? [] : [Date.parse(time)]));
  return instants.size === 1 ? [...instants][0]! : null;
}

const answersFor = ({ outsideTickets, evaluatedAt, policyFor }: PageInput, connectionId: string): Categories =>
  outsideCategories(entriesByIssue(outsideTickets?.(connectionId) ?? new Map(), connectionId), evaluatedAt, policyFor(connectionId).staleAfterMs);

function planReading(item: TrackedItem, evidence: ItemEvidence, input: PageInput, tickets: KeelTickets, currentItems: ReadonlySet<string>, resolve: ResolvePlan): PlanReading | null {
  const stored = keelSnapshot(item, evidence);
  if (stored === null) return null;
  const present = confirmedMembers(evidence);
  const snapshot = resolve(stored, present);
  const placed = placeTickets(snapshot, present, tickets);
  return { snapshot, tracked: placed.tracked, isCurrent: ({ itemId }) => currentItems.has(itemId), ...planTaskStates(snapshot, present, placed, answersFor(input, item.projectRef.connectionId)) };
}

export function railOrder<Entry extends Readonly<{ item: TrackedItem }>>(entries: readonly Entry[]): Entry[] {
  const tierIndex = new Map(tierOrder(entries.map(({ item }) => item.tier)).map(({ tier }, index) => [tier, index]));
  return [...entries].sort((left, right) =>
    tierIndex.get(left.item.tier)! - tierIndex.get(right.item.tier)!
    || compareText(left.item.registeredAt, right.item.registeredAt)
    || compareText(left.item.itemId, right.item.itemId));
}

function tierOrder(stored: readonly string[]): TrackedWorkPage["tiers"] {
  const known = new Set(TRACKED_WORK_TIERS.map(({ tier }) => tier));
  const others = [...new Set(stored.filter((tier) => !known.has(tier)))].sort(compareText);
  return [...TRACKED_WORK_TIERS.map((tier) => ({ ...tier })), ...others.map((tier) => ({ tier, label: tier }))];
}

/**
 * The project's asks, and Needs you over every other state on a claimed open ticket an ask names. `needYou` counts
 * each ticket once, whether a question lane, an ask or both name it; an ask on a closed ticket still counts.
 */
function withAsks(attention: Attention, evidence: ItemEvidence, joined: readonly PageAsk[]): Pick<Derived, "attention" | "asks"> & { needYou: number } {
  const members = new Map((confirmedMembers(evidence) ?? []).map((member) => [refKey(member.issueRef), member]));
  const asks = joined.filter(({ issueRef }) => members.has(refKey(issueRef)));
  const asked = new Set(asks.map(({ issueRef }) => refKey(issueRef)));
  const assignments = attention.assignments.map((assignment) => {
    const needsYou = asked.has(refKey(assignment.issueRef));
    return needsYou ? { ...assignment, claim: { ...assignment.claim, rowState: "needs-you" as const } } : assignment;
  });
  const questions = assignments.filter(({ claim }) => claim.rowState === "needs-you").map(({ issueRef }) => refKey(issueRef));
  return { attention: { ...attention, assignments }, asks, needYou: new Set([...asked, ...questions]).size };
}

/** A stored name decides alone: its agent while exactly one runs, and never the guess from the lanes. */
function orchestratorFields(name: string | undefined, guess: RailEntry["orchestrator"], fleet: FleetReading | undefined): Pick<RailEntry, "orchestrator" | "namedOrchestrator"> {
  if (name === undefined) return { orchestrator: guess };
  const found = findOrchestrator(name, fleet);
  return { orchestrator: found.state === "running" ? found.ref : null, namedOrchestrator: { name, state: found.state } };
}

function pageInitiative({ initiativeId, name, addedBy }: StoredInitiative): NonNullable<TrackedWorkPage["initiatives"]>[number] {
  const by = addedBy?.kind === "director" ? { kind: addedBy.kind, name: addedBy.name } : addedBy;
  return { id: initiativeId, name, ...(by === undefined ? {} : { addedBy: by }) };
}

function railEntry({ item, evidence, attention, status }: Derived, fleet: FleetReading | undefined): RailEntry {
  const project = newestConfirmed(evidence.project);
  return {
    itemId: item.itemId,
    words: item.words,
    tier: item.tier,
    project: project?.outcome === "read" ? { name: project.snapshot.name, url: project.snapshot.url } : null,
    ...(item.initiative === undefined ? {} : { initiative: { id: item.initiative.initiativeId, name: item.initiative.name } }),
    status,
    ...orchestratorFields(item.orchestratorName, attention.lanes.orchestrator, fleet),
    lanes: { inUse: attention.lanes.inUse, limit: null, openSlots: null },
    priority: null,
    staleness: attention.staleness,
  };
}

type PullRequestRow = ProjectDetail["pullRequests"][number];
type LinkGeneration = StoredSnapshot<"links">["links"][number]["linkGeneration"];
/** `generations[index]` is the link generation whose merge read decided `pullRequests[index]`; `noAccess` lists the owners whose latest read was refused. */
type Delivery = Readonly<{ stage: PageMember["stage"]; pullRequests: PullRequestRow[]; generations: LinkGeneration[]; noAccess?: string[] }>;
type Rows<Role extends EvidenceRole> = ReadonlyMap<string, ReadonlyMap<string, StoredObservation<Role>>>;

type PageKeel = NonNullable<ProjectDetail["keel"]>;

const reviewsRead = (reviews: Observation<"reviews"> | undefined) => reviews !== undefined && "latest" in reviews && reviews.lastGood !== null;

type RoundField = (prRef: ExternalRef, head: string | null, baseBranch?: string) => Readonly<{ reviewRound?: string }>;

/** The round field of an open pull request's row; nothing for a ref that names no pull request. */
function reviewRounds(reviews: Observation<"reviews"> = { outcome: "unread" }, now: number, prStatusOf?: PageInput["prStatusOf"]): RoundField {
  const names = namesOfReviews(reviews);
  return (prRef, head, baseBranch) => {
    const match = PULL_REQUEST_REF.exec(prRef.externalId);
    // A merge is final, so a status read of any age that saw one outranks an older merge read.
    const status = match === null || prStatusOf === undefined ? null : confirmedPrStatus(prStatusOf(prRef));
    if (match === null || status?.snapshot.state === "merged") return {};
    const pullRequest = { repository: names.first(`${match[1]!}/${match[2]!}`), number: Number(match[3]!) };
    const review = pullRequestReview(reviews, pullRequest, head, now, baseBranch);
    // Neither a result nor the commit it was given for: the row has nothing to report.
    const known = review.state === "failed" ? review.lastGood?.review : review;
    if (known?.state === "round" && known.round.result === "not-recorded" && known.judged === "current-commit-unknown") return {};
    return { reviewRound: reviewRoundText(review) };
  };
}
type StartedPrRow = NonNullable<PageMember["pullRequests"]>[number];

function isPostMerge(member: PresentMember, reads: ReturnType<typeof startedPrReadsFor>, workflow: Pick<ReturnType<typeof resolvePostMerge>, "declared" | "waiting">): boolean {
  return confirmedPostMerge(member, workflow, reads.some(({ row }) => confirmedPrStatus(row)?.snapshot.state === "merged"));
}

function startedPrReadsFor(member: PresentMember, reads: StartedPrReads | undefined) {
  return member.category === "started" ? reads?.get(refKey(member.issueRef)) ?? [] : [];
}

function shortName({ externalId }: ExternalRef, planRepository: string | undefined, names: RepositoryNames): { shortName?: string } {
  const match = PULL_REQUEST_REF.exec(presentAddress(externalId, names));
  if (match === null) return {};
  const own = planRepository !== undefined && names.first(`${match[1]!}/${match[2]!}`.toLowerCase()).toLowerCase() === names.first(planRepository.toLowerCase()).toLowerCase();
  return { shortName: `${own ? "" : match[2]!}#${match[3]!}` };
}

function startedPrRows(reads: ReturnType<typeof startedPrReadsFor>, now: number, roundOf: RoundField, planRepository: string | undefined, names: RepositoryNames): StartedPrRow[] {
  const rank = ({ state, draft, checks }: StartedPrRow) => {
    if (state !== "open") return 3;
    return draft ? 2 : checks === "failed" ? 0 : checks === "pending" ? 1 : 2;
  };
  return reads.flatMap(({ prRef, row }): StartedPrRow[] => {
    const confirmed = confirmedPrStatus(row);
    if (confirmed === null) return [];
    const { state, draft, checks, headOid, baseBranch } = confirmed.snapshot;
    const old = now - Date.parse(confirmed.readAt) > PR_STATUS_MAX_AGE_MS;
    return [{ prRef, state, draft, checks: old ? "unknown" : checks,
      name: presentAddress(prRef.externalId, names).slice(0, 200), url: pullRequestUrl(presentAddress(prRef.externalId, names)), ...(state === "open" ? { ...roundOf(prRef, old ? null : headOid, baseBranch), ...shortName(prRef, planRepository, names) } : {}) }];
  }).sort((left, right) => rank(left) - rank(right) || compareText(left.prRef.externalId, right.prRef.externalId) || compareText(left.prRef.connectionId, right.prRef.connectionId));
}

/**
 * The selected project's confirmed members, each with its delivery, and the lookups every formatter shares. The keel
 * fields are built here once, so the page, the summary and every slice read the same task mapping.
 */
type Selection = Readonly<{
  names: RepositoryNames;
  item: TrackedItem;
  present: readonly PresentMember[] | null;
  delivery: readonly Delivery[];
  startedPrRows: ReadonlyMap<string, StartedPrRow[]>;
  postMergeMembers: ReadonlySet<string>;
  startedNoAccess: readonly string[];
  byRef: ReadonlyMap<string, PresentMember>;
  keel: PageKeel | null;
  workflow: ProjectDetail["workflow"];
  keelNotMerged: ProjectDetail["keelNotMerged"];
  taskMapping: ProjectDetail["taskMapping"];
  notInKeel: ExternalRef[];
  resolvedTickets: ReadonlyMap<IssueKey, TicketHolder>;
  keelLink: Pick<ProjectDetail, "keelLinkUnreadable">;
  blockerLookup: BlockerLookup | undefined;
}>;
type Selected = Selection & Readonly<{ derived: Derived; blockerState: BlockerState; readAt: number; keelCheck: readonly KeelNote[]; failedReads: Pick<ProjectDetail, "failedReads">; ready: Pick<ProjectDetail, "readyTickets">; next: Pick<ProjectDetail, "nextStep" | "noNextStep">; namedElsewhere: ReadonlySet<IssueKey> }>;

function workflowFailureText(failure: string): string {
  switch (failure) {
    case "workflow-multiple-repositories": return `${REPOSITORY_WORKFLOW_PATH}: pull requests in several repositories`;
    case "workflow-not-json": return `${REPOSITORY_WORKFLOW_PATH} not read: not valid JSON`;
    case "workflow-invalid": return `${REPOSITORY_WORKFLOW_PATH} not read: invalid settings or version`;
    case "workflow-unreadable": return `${REPOSITORY_WORKFLOW_PATH} not read: file is unreadable`;
    case "repository-unreadable": return `${REPOSITORY_WORKFLOW_PATH} not read: repository is unreadable`;
    case "repository-mismatch": return `${REPOSITORY_WORKFLOW_PATH} not read: repository did not match`;
    case "forbidden": return `${REPOSITORY_WORKFLOW_PATH} not read: no access on GitHub`;
    case GITHUB_NO_ACCESS: return `${REPOSITORY_WORKFLOW_PATH} not read: no access on GitHub`;
    case "rate-limited":
    case "rate-limited-sent": return `${REPOSITORY_WORKFLOW_PATH} not read: GitHub rate limit`;
    default: return `${REPOSITORY_WORKFLOW_PATH} not read`;
  }
}

const RELEASE_PROBLEMS = new Map([
  ["releases-truncated", "GitHub releases list exceeded 100; older unhandled releases may be missing"], ["releases-compare-incomplete", "GitHub release commits incomplete; retrying on next pass"],
  ["releases-base-unknown", "GitHub release base commit unknown; base restarted without commits"], ["releases-range-too-large", "GitHub release commit range exceeded page cap; base restarted without commits"],
  ["releases-uncomparable", "GitHub release could not be compared; skipped without commits"],
  ["forbidden", "GitHub releases not read: no access on GitHub"], [GITHUB_NO_ACCESS, "GitHub releases not read: no access on GitHub"],
  ["rate-limited", "GitHub releases not read: GitHub rate limit"], ["rate-limited-sent", "GitHub releases not read: GitHub rate limit"],
]);
const releaseProblemEntries = (problem: string | null | undefined, owner: string | undefined, prefix: string): NonNullable<ProjectDetail["workflow"]>["problems"] =>
  problem == null ? [] : problem.split(",").map((entry) => entry === GITHUB_NO_ACCESS && owner !== undefined
    ? { kind: "access", text: `${prefix}GitHub releases not read: no access on GitHub`, owner }
    : { kind: "read", text: prefix + (RELEASE_PROBLEMS.get(entry) ?? "GitHub releases not read") });
const deploySourceProblems = (postMerge: ReturnType<typeof resolvePostMerge>["postMerge"], source: string): NonNullable<ProjectDetail["workflow"]>["problems"] => postMerge === undefined ? [] : [
  ...(postMerge.onDeploy !== undefined && postMerge.deploySource === undefined ? [{ kind: "status" as const, text: `${source}: onDeploy has no deploySource` }] : []),
  ...(postMerge.deploySource !== undefined && postMerge.onDeploy === undefined ? [{ kind: "status" as const, text: `${source}: deploySource has no onDeploy` }] : []),
  ...(postMerge.onDeploy !== undefined && postMerge.onDeploy === postMerge.onMerge ? [{ kind: "status" as const, text: `${source}: onDeploy equals onMerge` }] : []),
  ...(postMerge.deploySource?.kind === "deployment" ? [{ kind: "status" as const, text: `${source}: GitHub deployments aren't supported yet` }] : [])];

function projectWorkflowDetail(item: TrackedItem, evidence: ItemEvidence, { repository, workflow, postMerge, declared, failure }: ReturnType<typeof resolvePostMerge>): ProjectDetail["workflow"] {
  const own = item.workflowOverride?.kind === "statuses";
  const chosen = item.workflowOverride?.kind === "repository";
  if (!own && !chosen && (workflow === undefined || (workflow.latest.outcome !== "failed" && workflow.confirmed?.outcome !== "read"))) {
    const absent = workflow?.latest.outcome === "absent"
      || (workflow === undefined && repository === undefined && (evidence.workflow ?? []).some((row) => row.scope.repository === null && row.latest.outcome === "absent"));
    return absent ? { statuses: [], problems: [] } : undefined;
  }
  const teams = evidence.workflowTeams?.[0];
  const missing = teams?.confirmed?.snapshot === undefined ? [] : declared.filter((name) => !teams.confirmed!.snapshot!.teams.some((team) => team.states.includes(name)));
  const owner = (repository ?? workflow?.scope.repository)?.split("/")[0]?.toLowerCase();
  const prefix = chosen ? `${repository}: ` : "";
  const source = !own ? REPOSITORY_WORKFLOW_PATH : "Project post-merge setting";
  const problems: NonNullable<ProjectDetail["workflow"]>["problems"] = [
    ...(chosen && workflow === undefined ? [{ kind: "read" as const, text: `${prefix}${REPOSITORY_WORKFLOW_PATH} not read` }] : []),
    ...(chosen && workflow?.latest.outcome === "absent" ? [{ kind: "read" as const, text: `${prefix}${REPOSITORY_WORKFLOW_PATH} not found`, absent: true as const }] : []),
    ...(failure === null ? [] : failure === GITHUB_NO_ACCESS && owner !== undefined
      ? [{ kind: "access" as const, text: prefix + workflowFailureText(failure), owner }] : [{ kind: "read" as const, text: prefix + workflowFailureText(failure) }]),
    ...(declared.length > 0 && (teams?.confirmed?.outcome !== "read" || teams.latest.outcome === "failed") ? [{ kind: "read" as const, text: `${source}: team statuses not read` }] : []),
    ...missing.map((name) => ({ kind: "status" as const, text: `${source}: no status ${JSON.stringify(name)} in ${teams!.confirmed!.snapshot!.teams.length > 1 ? "any team" : "the team"}` })),
    ...deploySourceProblems(postMerge, source),
    ...releaseProblemEntries(evidence.releaseProblem, owner, prefix)];
  return { statuses: declared, problems, ...(item.workflowOverride == null ? {} : { source: item.workflowOverride }) };
}

/** Indexes the link and merge rows once, so each member's delivery is a lookup rather than a scan. */
function selectProject(item: TrackedItem, evidence: ItemEvidence, resolve: ResolvePlan, freeLanes: FreeLanes | undefined, lanes: Derived["attention"]["assignments"] | null, roundOf: RoundField, names: RepositoryNames, tickets?: KeelTickets,
  statuses?: Pick<PageInput, "startedPrReads" | "evaluatedAt" | "pullRequestsOf">, answers = NO_ANSWERS, rows?: RowReads, newest: ReadonlyMap<string, NewestRead> = new Map(), blockerLookup?: BlockerLookup, blockerState?: BlockerState): Selection {
  const present = confirmedMembers(evidence);
  const links = indexRows(evidence.links);
  const merges = indexRows(evidence.merges);
  const delivery = (present ?? []).map((member) => memberDelivery(member, links, merges, roundOf, names));
  const stored = keelSnapshot(item, evidence);
  // The plan's rows are judged by the newest read of each ticket; the project's own lists show its own read.
  const judged = present === null ? null : asNewestRead(present, newest);
  const snapshot = stored === null ? null : resolve(stored, judged);
  const placed = latestHolders(snapshot === null ? { tracked: new Map(), outside: new Set() } : placeTickets(snapshot, judged, tickets), newest);
  const planRepository = keelSourceOf(item, newestConfirmed(evidence.project))?.repository;
  const started = (present ?? []).flatMap((member) => {
    const reads = member.category === "started" ? statuses?.startedPrReads?.get(refKey(member.issueRef)) ?? statuses?.pullRequestsOf?.(member.issueRef) ?? [] : [];
    return reads.length === 0 ? [] : [{ member, issueRef: member.issueRef, reads, rows: startedPrRows(reads, statuses!.evaluatedAt, roundOf, planRepository, names) }];
  });
  const startedNoAccess = started.flatMap(({ reads }) => reads.flatMap(({ prRef, row }) => {
    const owner = PULL_REQUEST_REF.exec(presentAddress(prRef.externalId, names))?.[1]?.toLowerCase();
    return owner !== undefined && "latest" in row && row.latest.failure === GITHUB_NO_ACCESS ? [owner] : [];
  }));
  const worked = lanes === null ? null : new Set(lanes.map(({ issueRef }) => refKey(issueRef)));
  const pulls = [...started.flatMap(({ reads }) => reads.map(({ prRef }) => prRef)), ...evidence.links.flatMap(({ rows }) =>
    rows.flatMap(({ confirmed }) => confirmed?.outcome === "read" ? confirmed.snapshot.links.map(({ prRef }) => prRef) : []))];
  const workflowRepositories = evidence.workflowRepositories ?? repositoriesOfPulls(pulls, names);
  const workflow = resolvePostMerge(item, { ...evidence, workflowRepositories });
  const postMergeMembers = new Set(started.filter(({ member, reads }) => isPostMerge(member, reads, workflow))
    .map(({ issueRef }) => refKey(issueRef)));
  for (const member of present ?? []) if (waitsAfterMerge(member, workflow.waiting)) postMergeMembers.add(refKey(member.issueRef));
  return {
    item, present, delivery, startedNoAccess, names, workflow: projectWorkflowDetail(item, evidence, workflow), byRef: new Map((present ?? []).map((member) => [refKey(member.issueRef), member])),
    postMergeMembers,
    startedPrRows: new Map(started.map(({ issueRef, rows }) => [refKey(issueRef), rows.slice(0, MAX_MEMBER_PULL_REQUESTS)])),
    keelNotMerged: snapshot === null ? keelNotMerged(item, evidence) : undefined,
    resolvedTickets: placed.tracked, ...keelView(snapshot, judged, freeLanes?.kind === "known" ? freeLanes.count : null, worked, placed, answers, rowVerdicts(item, evidence, snapshot, judged, placed, answers, rows, newest), tickets?.namedElsewhere, blockerLookup, statuses, blockerState, newest, workflow),
    keelLink: keelLinkUnreadable(item, newestConfirmed(evidence.project)) ? { keelLinkUnreadable: true } : {},
    blockerLookup,
  };
}

/** The source's change id when its latest read found no tasks.md, so the page says the keel is not merged yet. */
function keelNotMerged(item: TrackedItem, evidence: ItemEvidence): ProjectDetail["keelNotMerged"] {
  const observation = keelObservation(item, evidence);
  const waiting = observation !== undefined && "latest" in observation && observation.latest.outcome === "failed" && observation.latest.failure === KEEL_NOT_FOUND;
  // A file that was read before and is gone was archived, not left unmerged.
  return waiting && observation.confirmed === null && item.keelSource ? { changeId: item.keelSource.changeId } : undefined;
}

/** "No lane" needs a machine that reports, and no connected machine whose list of lanes is missing or old. */
const lanesKnown = ({ fleetReporting, notReporting = [] }: PageInput): boolean => fleetReporting === true && !notReporting.some(({ reason }) => ROSTER_NOT_CURRENT.has(reason));

function selectedProject(derived: Derived, input: PageInput, tickets: KeelTickets, blockerState: BlockerState, assignments: Attention["assignments"]): Selected {
  const resolve = planResolver(input.items, input.outsideTickets)(derived.item);
  const newest = newestReads(railOrder(input.items), derived.item.itemId);
  const selection = selectProject(derived.item, derived.evidence, resolve, input.freeLanes, lanesKnown(input) ? assignments : null,
    reviewRounds(input.reviews, input.evaluatedAt, input.prStatusOf), namesOfReviews(input.reviews), tickets, input, outsideAnswersOf(input, derived.item.projectRef.connectionId),
    rowReads(input, derived.item, blockerState), newest, blockerLookupOf(input.items, newest, input.outsideTickets, derived.item), blockerState);
  const { ready, order } = orderInputOf(derived, input, selection, input.readyWaits?.get(derived.item.itemId));
  const readAt = Date.parse(newestConfirmed(derived.evidence.membership)?.readAt ?? "");
  return { ...selection, derived, blockerState, readAt, namedElsewhere: tickets.namedElsewhere, ready, next: nextStepOf(derived, input, selection, order),
    keelCheck: keelCheck(derived, input, { resolve, blockerState, resolved: new Map([...selection.resolvedTickets].map(([key, holder]) => [key, { ...holder, staleAfterMs: input.policyFor(holder.item.projectRef.connectionId, holder.item.itemId).staleAfterMs }])), namedElsewhere: tickets.namedElsewhere }), failedReads: failedReadsOf(selection, derived, input) };
}

/** What a row's verdict is read from, beside its project's own evidence. */
type RowReads = Readonly<{ entries: OutsideEntries; now: number; staleAfterMs: number | null; staleAfterFor: (item: TrackedItem) => number | null; blockerState: BlockerState }>;

const rowReads = (input: PlanInput, item: TrackedItem, blockerState: BlockerState): RowReads => ({
  entries: input.outsideTickets?.(item.projectRef.connectionId) ?? new Map(), now: input.evaluatedAt,
  staleAfterMs: input.policyFor(item.projectRef.connectionId, item.itemId).staleAfterMs,
  staleAfterFor: (holder) => input.policyFor(holder.projectRef.connectionId, holder.itemId).staleAfterMs, blockerState });

/** The verdict a ticket's row shows, asked with its task when the plan has one, and why a row that could not be judged was not. */
function rowVerdicts(item: TrackedItem, evidence: ItemEvidence, snapshot: ResolvedPlan | null, present: readonly PresentMember[] | null,
  placed: PlacedTickets, answers: OutsideAnswers, from: RowReads | undefined, newest: ReadonlyMap<string, NewestRead>) {
  const notCurrent = (why: KeelNotReadReason) => ({ verdictOf: (): ReadinessVerdict => ({ kind: "not-read", missing: "description" }), whyUnread: (): KeelNotReadReason => why });
  // A list slice shows no plan row, so it brings nothing to judge one from.
  if (from === undefined) return notCurrent("never-read");
  const { entries, now, staleAfterMs, staleAfterFor, blockerState } = from;
  const observation = keelObservation(item, evidence);
  const reads = observation === undefined ? undefined : planReads({ keel: observation, membership: evidence.membership[0] ?? { outcome: "unread" }, now, staleAfterMs });
  if (reads?.kind === "unavailable") {
    // A failed read says more than a second one that is only old.
    const note = reads.notes.find(({ reason }) => reason === "failed") ?? reads.notes[0]!;
    return notCurrent(unreadReason(note.reason === "failed" ? note.failure ?? "" : null, note.reason !== "unread"));
  }
  if (snapshot === null || present === null || reads === undefined) return notCurrent("never-read");
  const { planned } = planTaskStates(snapshot, present, placed, answers.categories);
  const holderIsCurrent = (holder: TrackedItem): boolean => [...placed.tracked.values()]
    .some((held) => held.item.itemId === holder.itemId && isCurrentRead(held.membership, now, staleAfterFor(holder)));
  const outsideByIssue = entriesByIssue(entries, item.projectRef.connectionId);
  const { verdictOf, unreadTicketOf } = ticketVerdicts({ item, evidence, keel: snapshot, present, placed, planned, answered: answers.categories, outside: outsideByIssue, blockerState, holderIsCurrent, newest });
  /** The reason of the ticket that could not be read, the row's own or an earlier task's; with none, its own content was never read. */
  const whyUnread = (task: ResolvedTask): KeelNotReadReason => {
    const unread = unreadTicketOf(task, task);
    if (unread === undefined || unread.name === null) return "never-read";
    const key = unread.issue === null || unread.doubled ? null : issueKeyOf(unread.issue);
    const membership = key === null ? undefined : placed.tracked.get(key)?.membership;
    if (membership !== undefined) {
      if (!("latest" in membership)) return "never-read";
      return unreadReason(membership.latest.outcome === "failed" ? membership.latest.failure : null, membership.confirmed !== null);
    }
    if (key !== null && !placed.outside.has(key)) return "project-not-read";
    const gap = answers.unread(unread);
    return gap.state === "not-read" ? gap.notRead : "never-read";
  };
  return { verdictOf, whyUnread };
}

/** What a plan's ready tickets and their order are read from. */
type PlanInput = Pick<PageInput, "items" | "evaluatedAt" | "outsideTickets" | "readsTeam" | "reviews"> & Readonly<{ policyFor: (connectionId: string, itemId?: string) => Pick<ConnectionPolicy, "staleAfterMs"> }>;

function outsideAnswersOf(input: PlanInput, connectionId: string): OutsideAnswers {
  const { staleAfterMs } = input.policyFor(connectionId);
  const entries: OutsideEntries = input.outsideTickets?.(connectionId) ?? new Map();
  const teamRead = (key: string) => input.readsTeam?.(connectionId, key.slice(0, key.lastIndexOf("-"))) ?? true;
  const byIssue = entriesByIssue(entries, connectionId);
  return {
    categories: outsideCategories(byIssue, input.evaluatedAt, staleAfterMs),
    unread: (ticket) => {
      const name = askedAs(ticket)!;
      const entry = ticket.issue === null ? entries.get(ticket.name!.toUpperCase()) : byIssue.get(issueKeyOf(ticket.issue));
      return unreadTicket(entry, teamRead(name), input.evaluatedAt, staleAfterMs);
    },
    urlOf: (issueRef) => byIssue.get(issueKeyOf(issueRef))?.answer?.ticket?.url,
  };
}

function orderInputOf({ item, evidence }: KeelItem, input: PlanInput, { keel, present, resolvedTickets }: Selection, answer: ReadyWaitsAnswer | undefined): Readonly<{ ready: Selected["ready"]; order: OrderInput }> {
  const { connectionId } = item.projectRef;
  const entries: OutsideEntries = input.outsideTickets?.(connectionId) ?? new Map();
  const outsideMember = (key: string) => outsideMemberOf(entries, connectionId, key);
  const unheld = (keel?.tasks ?? []).flatMap(({ ticket }) => (ticket?.where === "external" ? outsideMember(ticket.identifier.toUpperCase()) : undefined) ?? []);
  const holders = [...resolvedTickets.values()].map(({ member }) => member);
  const ready = readyTicketRows(answer, keel, [...present ?? [], ...holders, ...unheld]);
  const observation = keelObservation(item, evidence);
  const reads = observation === undefined ? undefined : planReads({ keel: observation, membership: evidence.membership[0] ?? { outcome: "unread" },
    now: input.evaluatedAt, staleAfterMs: input.policyFor(connectionId, item.itemId).staleAfterMs });
  // The keys the rows show, read off the same members that resolved them.
  const shownAs = new Map([...holders, ...present ?? []].map((member) => [member.identifier.toUpperCase(), member]));
  const planless = hasNoPlan(item, evidence);
  return { ready, order: {
    current: planless || reads?.kind === "current", planless, keel, next: keelSnapshot(item, evidence)?.next ?? [], answer, readyTickets: ready.readyTickets,
    memberOf: (key) => shownAs.get(key.toUpperCase()) ?? outsideMember(key.toUpperCase()),
  } };
}

/** No plan is set up, or its file is confirmed missing. */
const hasNoPlan = (item: TrackedItem, evidence: KeelEvidence): boolean => !hasPlan(item, evidence) || isPlanMissing(keelObservation(item, evidence));

/** Every ready ticket of one project's plan, in the order whose first one the page names as the next step. */
export function readyOrderOf(item: TrackedItem, evidence: ItemEvidence, input: PlanInput & Pick<PageInput, "fleet">, answer: ReadyWaitsAnswer): ReadyOrder {
  const tickets = buildKeelTicketResolver(railOrder(input.items), input.evaluatedAt, (connectionId, itemId) => input.policyFor(connectionId, itemId).staleAfterMs, input.outsideTickets)(item);
  const selection = selectProject(item, evidence, planResolver(input.items, input.outsideTickets)(item), undefined, null, () => ({}), namesOfReviews(input.reviews), tickets, undefined, outsideAnswersOf(input, item.projectRef.connectionId),
    rowReads(input, item, blockerStateReader(countedFor(input.items, item.itemId), input.outsideTickets)), newestReads(railOrder(input.items), item.itemId));
  const order = planReadyOrder(orderInputOf({ item, evidence }, input, selection, lanesNeverSetUp(input.fleet) ? undefined : answer).order);
  const keys = new Map((selection.keel?.tasks ?? []).map(({ task, ticket }) => [task, ticket?.identifier]));
  const ready = (order ?? []).flatMap(({ task, step, ticket: rowless }) => {
    const ticket = step?.identifier ?? rowless ?? (task === null ? undefined : keys.get(task));
    return ticket === undefined ? [] : [{ task, ticket, issue: step?.issueRef ?? null }];
  });
  return ready.length === order?.length ? ready : "not-judged";
}

function nextStepOf({ item, evidence, attention }: Derived, input: PageInput, selection: Selection, order: OrderInput): Selected["next"] {
  // Without lanes there are no ready tickets to order, so a project without a plan keeps the priority order.
  if (hasNoPlan(item, evidence) && order.answer === undefined) {
    const next = attention.work?.nextStep ?? null;
    return { nextStep: next === null ? null : { issueRef: next.issueRef, identifier: next.identifier } };
  }
  const { connectionId } = item.projectRef;
  const outside: OutsideEntries = input.outsideTickets?.(connectionId) ?? new Map();
  const outsideMember = (key: string) => outsideMemberOf(outside, connectionId, key);
  const held = new Set(input.claims.filter((claim) => claim.live && claim.connectionId === connectionId).map((claim) => claim.ticketKey.toUpperCase()));
  // No claim names an outside ticket, so its lanes are found in the roster, under either key of a moved one.
  const stamped = new Set((input.fleet?.roster ?? []).flatMap(({ nodeId, message: { ticket } }) =>
    ticket?.status === "known" && input.fleet!.stamping.has(nodeId) ? [ticket.key.toUpperCase()] : []));
  for (const { ticket } of selection.keel?.tasks ?? []) {
    const found = ticket?.where === "external" ? outsideMember(ticket.identifier.toUpperCase()) : undefined;
    if (found !== undefined && (stamped.has(ticket!.identifier.toUpperCase()) || stamped.has(found.identifier.toUpperCase()))) held.add(found.identifier.toUpperCase());
  }
  return planNextStep({ ...order, held });
}

/** The reads elsewhere on the board that the judge took as reasons for doubt, each under its project's name. */
function causesElsewhere({ item: own }: Selection, input: PageInput): NonNullable<ProjectDetail["failedReads"]> {
  return (input.readyWaits?.get(own.itemId)?.causes ?? []).flatMap(({ itemId, read, failure }) => {
    const found = input.items.find((entry) => entry.item.itemId === itemId);
    if (found === undefined) return [];
    const project = newestConfirmed(found.evidence.project);
    const name = project?.outcome === "read" ? project.snapshot.name : found.item.words;
    const plan = read === "membership" ? undefined : keelSourceOf(found.item, project)?.changeId;
    return [{ read, subject: oneLine(plan === undefined ? name : `${name}: ${plan}`), failure: failure === null ? null : oneLine(failure) }];
  });
}

/** The project's open pull requests whose checks were decided without their workflow runs, over the status read's own tickets. */
function unreadChecksOf({ item, evidence }: Derived, input: PageInput): { role: "checks"; subject: ExternalRef; failure: string }[] {
  const outsideOf = (connectionId: string): OutsideEntries => input.outsideTickets?.(connectionId) ?? new Map();
  const answersOf = (connectionId: string) => outsideCategories(outsideOf(connectionId), input.evaluatedAt, input.policyFor(connectionId).staleAfterMs);
  const outside: ExternalRef[] = [];
  const ready = readyTickets(input.items, answersOf, (other, planKey) => {
    const found = other.itemId === item.itemId ? outsideMemberOf(outsideOf(item.projectRef.connectionId), item.projectRef.connectionId, planKey) : undefined;
    if (found !== undefined) outside.push(found.issueRef);
  }, outsideOf);
  const own = membersToRead(evidence.membership[0] ?? { outcome: "unread" }, ready);
  const pulls = new Map([...own, ...outside].flatMap((issueRef) => {
    const links = input.openTicketReads?.(issueRef).links;
    return links !== undefined && "latest" in links ? (links.confirmed?.snapshot?.links ?? []).map(({ prRef }) => [refKey(prRef), prRef] as const) : [];
  }));
  return [...pulls.values()].flatMap((subject) => {
    const status = input.prStatusOf === undefined ? undefined : confirmedPrStatus(input.prStatusOf(subject))?.snapshot;
    return status?.state !== "open" || status.checksUnread === undefined ? [] : [{ role: "checks" as const, subject, failure: status.checksUnread }];
  });
}

/** The project's failed reads, each named by its ticket, PR or change. Absent when there are none. */
function failedReadsOf(selection: Selection, derived: Derived, input: PageInput): Pick<ProjectDetail, "failedReads"> {
  const reads = [...failedSourceReads(sourceEvidence([derived], input.policyFor, input.lostAttempts)), ...unreadChecksOf(derived, input)];
  const { item, byRef } = selection;
  const causes = causesElsewhere(selection, input);
  const moves = derived.evidence.ticketMoveProblems ?? [];
  if (reads.length + causes.length + moves.length === 0) return {};
  const changeId = keelSourceOf(item, newestConfirmed(derived.evidence.project))?.changeId ?? null;
  return {
    failedReads: [...causes, ...moves, ...reads.map(({ role, subject, failure }) => ({
      read: role,
      subject: role === "keel" ? changeId
        : subject === null ? null
        : (role === "links" ? byRef.get(refKey(subject))?.identifier ?? subject.externalId : presentAddress(subject.externalId, selection.names)).slice(0, 200),
      failure: oneLine(failure),
    }))],
  };
}

/** A stored failure as one bounded line, never ending in half a surrogate pair; null when it has no text. */
function oneLine(failure: string | null): string | null {
  const line = failure?.replace(/\s+/gu, " ").slice(0, KEEL_NOTE_FAILURE_MAX).replace(/[\uD800-\uDBFF]$/u, "").trim();
  return line === undefined || line === "" ? null : line;
}

/** The keel notes for an item with a keel source, checked against its connection's stale limit; none without a source. */
function keelCheck({ item, evidence }: Derived, { evaluatedAt, policyFor }: PageInput, tickets: Pick<KeelCheckInput, "resolve" | "blockerState" | "resolved" | "namedElsewhere">): KeelNote[] {
  const keel = keelObservation(item, evidence);
  if (keel === undefined) return [];
  const { staleAfterMs } = policyFor(item.projectRef.connectionId, item.itemId);
  return checkKeel({ keel, waiting: resolvePostMerge(item, evidence).waiting, membership: evidence.membership[0] ?? { outcome: "unread" }, now: evaluatedAt, staleAfterMs, ...tickets });
}

type PageNote = ProjectDetail["notes"][number];

/** A keel note in the page's words: a member is its `subject`, and a failure fits one bounded line. */
function keelNoteOnPage(note: KeelNote): Extract<PageNote, { code: KeelNote["code"] }> {
  switch (note.code) {
    case "keel-check-unavailable":
      return { ...note, failure: oneLine(note.failure) };
    case "task-without-ticket":
    case "keel-ticket-not-member":
    case "dependency-disagrees":
      return note;
    case "ticket-not-in-keel":
      return { code: note.code, subject: note.issueRef };
    case "wait-missing-from-keel":
      return { code: note.code, task: note.task, subject: note.issueRef, ticket: note.ticket, ...(note.trigger ? { trigger: true } : {}) };
    case "task-state-disagrees":
      return { code: note.code, task: note.task, subject: note.issueRef, checked: note.checked };
  }
}

/** Blocker keys for one line of the page, cut after the last whole key that fits. */
const wholeKeys = (keys: readonly string[]): string => {
  const line = keys.join(", ");
  return line.length <= KEEL_WAITS_FOR_MAX ? line : line.slice(0, line.lastIndexOf(", ", KEEL_WAITS_FOR_MAX));
};

function keelView(snapshot: ResolvedPlan | null, present: readonly PresentMember[] | null, freeLanes: number | null, worked: ReadonlySet<string> | null,
  placed: PlacedTickets, answers: OutsideAnswers, rows: ReturnType<typeof rowVerdicts>, namedElsewhere?: ReadonlySet<IssueKey>, blockerLookup?: BlockerLookup,
  statuses?: Pick<PageInput, "startedPrReads" | "pullRequestsOf" | "evaluatedAt">, blockerState?: BlockerState, newest: ReadonlyMap<string, NewestRead> = new Map(), workflow: Pick<ReturnType<typeof resolvePostMerge>, "declared" | "waiting"> = { declared: [], waiting: [] }): Pick<Selection, "keel" | "taskMapping" | "notInKeel"> {
  if (snapshot === null) return { keel: null, taskMapping: [], notInKeel: [] };
  const { plan, planned, states, gaps } = planTaskStates(snapshot, present, placed, answers.categories, answers.unread);
  const byIdentifier = new Map((present ?? []).map((member) => [member.identifier.toUpperCase(), member]));
  const byRef = new Map((present ?? []).map((member) => [refKey(member.issueRef), member]));
  const hasWork = (member: PresentMember, claims: ReadonlySet<string>): boolean => {
    const pending = new Map([[refKey(member.issueRef), member.issueRef]]);
    for (const [key, issueRef] of pending) {
      const current = byRef.get(key) ?? blockerLookup?.(issueRef)?.member;
      if (current === undefined) continue;
      const state = blockerState!(current, newest.get(key)?.readAt ?? -Infinity);
      if (!state.open) continue;
      if (claims.has(key)) return true;
      const reads = statuses?.pullRequestsOf?.(issueRef) ?? statuses?.startedPrReads?.get(key);
      if (countedOpenPr({ ...current, category: state.category }, statuses!.evaluatedAt, reads)) return true;
      for (const blocker of current.blockedBy) pending.set(refKey(blocker.issueRef), blocker.issueRef);
    }
    return false;
  };
  const taskMapping = snapshot.tasks.flatMap(({ task, key }) => {
    const member = key === null ? undefined : byIdentifier.get(key);
    return member === undefined ? [] : [{ task, issueRef: member.issueRef }];
  });
  // The plan's order alone calls a ticket ready; its blockers and description can still hold it or be unread.
  const holds = new Map<string, string>();
  const unreadWhy = new Map<string, KeelNotReadReason>();
  const waitingTask = ({ key, issue, doubled }: ResolvedTask) => {
    const member = key === null ? undefined : byIdentifier.get(key);
    if (member !== undefined) return waitsAfterMerge(member, workflow.waiting);
    const holder = issue === null || doubled ? undefined : placed.tracked.get(issueKeyOf(issue));
    return holder !== undefined && waitsAfterMerge(holder.member, holder.waiting);
  };
  const shown = new Map(snapshot.tasks.map((entry): [string, KeelTaskState] => {
    const planState = states.get(entry.task)!;
    if (planState === "done" && waitingTask(entry)) return [entry.task, "in-flight"];
    if (planState !== "ready" || entry.name === null) return [entry.task, planState];
    const verdict = rows.verdictOf(entry, entry);
    if (verdict.kind === "not-read") unreadWhy.set(entry.task, rows.whyUnread(entry));
    if (verdict.kind !== "held") return [entry.task, verdict.kind];
    if (verdict.by === "description") holds.set(entry.task, verdict.wait);
    if (verdict.by === "blocker") holds.set(entry.task, wholeKeys(verdict.blockers));
    return [entry.task, "waiting"];
  }));
  const state = ({ task }: ResolvedTask) => shown.get(task)!;
  // Linear can show a ticket as started when nothing is working on it, or when its prerequisite is still open; the task stays in flight with a warning.
  const warning = ({ dependsOn, key, noPr }: ResolvedTask): Pick<PageKeel["tasks"][number], "warning"> => {
    const open = dependsOn.filter((dependency) => planned.get(dependency)?.state === "open");
    if (open.length > 0) return { warning: { reason: "open-prerequisite", tasks: open } };
    const member = key === null ? undefined : byIdentifier.get(key);
    const reads = member === undefined ? undefined : statuses?.pullRequestsOf?.(member.issueRef) ?? statuses?.startedPrReads?.get(refKey(member.issueRef));
    const merged = member !== undefined && isPostMerge(member, reads ?? [], workflow);
    return member === undefined || worked === null || noPr !== null || merged || hasWork(member, worked) ? {} : { warning: { reason: "no-lane-or-pr" } };
  };
  const ticketOf = (task: ResolvedTask): Pick<PageKeel["tasks"][number], "ticket"> => {
    const { name: identifier } = task;
    if (identifier === null) return { ticket: null };
    // An own ticket shows the key it has now, also where the plan still writes an earlier one.
    const own = task.key === null ? undefined : byIdentifier.get(task.key);
    if (own !== undefined) return { ticket: { identifier: own.identifier.toUpperCase() === identifier.toUpperCase() ? identifier : own.identifier, where: "here" } };
    const issue = task.issue === null || task.doubled ? undefined : task.issue;
    const holder = issue === undefined ? undefined : placed.tracked.get(issueKeyOf(issue));
    if (holder === undefined) {
      const url = issue !== undefined && placed.outside.has(issueKeyOf(issue)) ? answers.urlOf(issue) : undefined;
      return present === null ? {} : { ticket: { identifier, where: "external", ...(url === undefined ? {} : { url }) } };
    }
    const { item, projectName, member } = holder;
    return { ticket: { where: "tracked", itemId: item.itemId, projectName,
      identifier: member.identifier, category: member.category, workflowStateName: member.workflowStateName, url: member.url } };
  };
  const dependencies = new Map(snapshot.tasks.map(({ task, dependsOn }) => [task, dependsOn]));
  // A finished task between does not hide the ticket; an open one already keeps the task waiting.
  const afterUnread = (task: string): Pick<PageKeel["tasks"][number], "afterUnread"> => {
    const reached = new Set(dependencies.get(task));
    for (const reachedTask of reached) if (states.get(reachedTask) === "done") for (const next of dependencies.get(reachedTask) ?? []) reached.add(next);
    const found = new Map([...reached].flatMap((reachedTask) => { const gap = gaps.get(reachedTask); return gap === undefined ? [] : [[gap.ticket, gap.state] as const]; }));
    return found.size === 0 || states.get(task) === "done" ? {} : { afterUnread: [...found].map(([ticket, gapState]) => ({ ticket, state: gapState })) };
  };
  const notRead = (task: string): Pick<PageKeel["tasks"][number], "notRead"> => {
    const gap = gaps.get(task);
    if (gap !== undefined) return gap.state === "not-read" ? { notRead: gap.notRead } : {};
    const why = unreadWhy.get(task);
    return why === undefined ? {} : { notRead: why };
  };
  const tasks = snapshot.tasks.map((entry) => ({
    task: entry.task, section: entry.section, wave: planned.get(entry.task)!.wave, line: entry.text, title: entry.title,
    flag: entry.noPr === null ? null : entry.noPr === "OPS" ? "ops" : "spike", complexity: entry.complexity, dependsOn: entry.dependsOn, state: state(entry),
    ...(waitingTask(entry) ? { releasesDependents: true as const } : {}),
    ...(entry.waitsFor === undefined || state(entry) === "done" || waitingTask(entry) ? {} : { waitsFor: entry.waitsFor }),
    ...(holds.has(entry.task) ? { waitsFor: holds.get(entry.task)! } : {}),
    ...ticketOf(entry),
    ...notRead(entry.task),
    ...afterUnread(entry.task),
    ...(state(entry) === "in-flight" && !waitingTask(entry) ? warning(entry) : {}),
  } as const));
  // Built once here, so the page and the summary carry the same parts.
  const parts = splitWaves(tasks, freeLanes);
  return {
    keel: {
      sections: snapshot.sections,
      tasks: tasks.map((entry) => (parts.has(entry.task) ? { ...entry, part: parts.get(entry.task)! } : entry)),
      criticalPath: plan.criticalPath.map(({ task }) => task),
      openCriticalPath: plan.openCriticalPath.map(({ task }) => task),
    },
    taskMapping,
    notInKeel: membersOutsidePlan(snapshot.tasks, present ?? [], () => namedElsewhere).map((member) => member.issueRef),
  };
}

export type OutsideKeelMember = Readonly<{ issueRef: ExternalRef; key: string; title: string; category: PresentMember["category"] }>;
export type OutsideKeel =
  | Readonly<{ kind: "no-keel" }>
  | Readonly<{ kind: "unconfirmed" }>
  | Readonly<{ kind: "confirmed"; source: KeelSource; projectName: string; members: readonly OutsideKeelMember[]; blockers: readonly OutsideKeelMember[] }>;

/**
 * The project's open tickets outside its keel, as the board counts them, only when the keel and membership reads are
 * current. `no-keel` needs a confirmed project read naming no source and no unreadable Keel link, unless the item stores its own.
 */
export function outsideKeel(item: TrackedItem, evidence: ItemEvidence, resolve: ResolvePlan, now: number, staleAfterMs: number | null, namedElsewhere?: () => ReadonlySet<IssueKey>): OutsideKeel {
  const project = newestConfirmed(evidence.project);
  const source = keelSourceOf(item, project);
  if (!source) return project === null || keelLinkUnreadable(item, project) ? { kind: "unconfirmed" } : { kind: "no-keel" };
  const keel = keelObservation(item, evidence) ?? { outcome: "unread" };
  const reads = currentKeelReads({ keel, membership: evidence.membership[0] ?? { outcome: "unread" }, now, staleAfterMs });
  if (reads.kind !== "current" || project?.outcome !== "read") return { kind: "unconfirmed" };
  const blockers: OutsideKeelMember[] = [];
  const members = membersOutsidePlan(resolve(reads.keel, reads.present).tasks, reads.present, namedElsewhere, ({ issueRef, identifier, title, category }) => {
    blockers.push({ issueRef, key: identifier, title, category });
  })
    .map(({ issueRef, identifier, title, category }) => ({ issueRef, key: identifier, title, category }));
  return { kind: "confirmed", source, projectName: project.snapshot.name, members, blockers };
}

/** Each subject's rows by scope key; the first row for a scope wins, as a scan in input order would find it. */
function indexRows<Role extends EvidenceRole>(subjects: readonly Readonly<{ subject: ExternalRef; rows: readonly StoredObservation<Role>[] }>[]): Rows<Role> {
  const index = new Map<string, Map<string, StoredObservation<Role>>>();
  for (const { subject, rows } of subjects) {
    const byScope = index.get(refKey(subject)) ?? new Map<string, StoredObservation<Role>>();
    index.set(refKey(subject), byScope);
    for (const row of rows) if (!byScope.has(scopeKey(row.scope))) byScope.set(scopeKey(row.scope), row);
  }
  return index;
}

const pageActor = (actor: TrackedActor): PageActor => (actor.kind === "director" ? { kind: actor.kind, name: actor.name } : actor);

/** The detail fields every reply shares; members, PRs and notes differ by reply. */
function sharedDetail(selected: Selected) {
  const { item, derived } = selected;
  return {
    itemId: item.itemId,
    ...(item.addedBy === undefined ? {} : { addedBy: pageActor(item.addedBy) }),
    ...(item.orchestratorSetBy === undefined ? {} : { orchestratorSetBy: pageActor(item.orchestratorSetBy) }),
    assignments: derived.attention.assignments.map(({ issueRef, claim }): ProjectDetail["assignments"][number] =>
      ({ issueRef, task: null, lane: claim.lane, ...(claim.orchestrator === null ? {} : { orchestrator: claim.orchestrator }), rowState: claim.rowState, since: null })),
    ...selected.next,
    keel: selected.keel,
    ...(selected.workflow === undefined ? {} : { workflow: selected.workflow }),
    ...selected.ready,
    ...selected.keelNotMerged === undefined ? {} : { keelNotMerged: selected.keelNotMerged },
    notInKeel: selected.notInKeel,
    ...noAccessField(selected),
    ...selected.keelLink,
    taskMapping: selected.taskMapping,
    asks: [...derived.asks] as ProjectDetail["asks"],
    ...selected.failedReads,
    mirror: null,
  };
}

/** Only the selected project carries members, PRs and notes, all keyed to the current membership's completions. */
function projectDetail(selected: Selected): ProjectDetail {
  const { notInKeel, ...shared } = sharedDetail(selected);
  const drift = new Set(notInKeel.map(refKey));
  const { present, delivery } = selected;
  const pullRequests = delivery.flatMap(({ pullRequests: rows }) => rows);
  return {
    ...shared,
    members: present === null ? null : present.map((member, index) => selectedMember(selected, member, delivery[index]!.stage, drift)),
    keelNotes: { notInKeel },
    pullRequests,
    notes: [
      ...visibleNotes(selected, pullRequests).map((note) => ({ code: note.code, subject: note.code === "linked-pr-missing" ? note.prRef : note.issueRef })),
      ...selected.keelCheck.map(keelNoteOnPage),
    ],
  };
}

function selectedMember(selected: Selected, member: PresentMember, stage: PageMember["stage"], drift: ReadonlySet<string>): PageMember {
  const pullRequests = selected.startedPrRows.get(refKey(member.issueRef));
  const earlier = selected.derived.planned.get(refKey(member.issueRef))?.map(({ task, ticket }) => ({ task, ...(ticket === null ? {} : { ticket }) }));
  const row = { ...pageMember(member, stage, selected.byRef, selected.blockerState, selected.readAt, selected.blockerLookup), ...(selected.postMergeMembers.has(refKey(member.issueRef)) ? { postMergeStatus: member.workflowStateName } : {}), ...(earlier === undefined ? {} : { earlierTasks: earlier }), ...pullRequests?.length ? { pullRequests } : {},
    ...(drift.has(refKey(member.issueRef)) ? { keelDrift: true as const } : {}) };
  return selected.keel !== null && isOpen(member.category) && selected.namedElsewhere.has(issueKeyOf(member.issueRef))
    ? { ...row, inAnotherKeel: true }
    : row;
}

function summaryDetail(selected: Selected): SummaryDetail {
  const { notInKeel, ...shared } = sharedDetail(selected);
  const drift = new Set(notInKeel.map(refKey));
  const { present, delivery } = selected;
  const named = new Set([...shared.taskMapping, ...shared.assignments, ...shared.asks, ...(shared.nextStep === null ? [] : [shared.nextStep])]
    .flatMap(({ issueRef }) => (issueRef === null ? [] : [refKey(issueRef)])));
  const crossProject = new Set((present ?? []).flatMap(({ category, issueRef }) =>
    category === "completed" && selected.namedElsewhere.has(issueKeyOf(issueRef)) && !named.has(refKey(issueRef)) ? [refKey(issueRef)] : []));
  const retained = new Set([...crossProject].sort(compareText).slice(0, MAX_RETAINED_CROSS_PROJECT_MEMBERS));
  const completed = listRows(selected, "completed", shared.taskMapping);
  const associations = listRows(selected, "pull-requests", shared.taskMapping);
  const open = new Map(delivery.flatMap(({ pullRequests }) => pullRequests.flatMap(({ prRef, name, reviewRound }) =>
    reviewRound === undefined ? [] : [[refKey(prRef), { name, reviewRound }] as const])));
  const notes: SummaryDetail["notes"] = visibleNotes(selected, delivery.flatMap(({ pullRequests }) => pullRequests))
    .flatMap((note) => (note.code === "linked-pr-missing" ? [{ code: note.code, subject: note.prRef }] : []));
  return {
    ...shared,
    ...(open.size === 0 ? {} : { openPullRequests: [...open.values()] }),
    members: present === null ? null : present.flatMap((member, index) => {
      const key = refKey(member.issueRef);
      if (member.category !== "completed" || selected.postMergeMembers.has(key) || named.has(key)) return [selectedMember(selected, member, delivery[index]!.stage, drift)];
      if (!retained.has(key)) return [];
      const link = pageMember(member, delivery[index]!.stage, selected.byRef, selected.blockerState, selected.readAt, selected.blockerLookup);
      delete link.classChanges;
      return [link];
    }),
    completed: present === null ? null : {
      count: (shared.keel?.tasks.filter((task) => task.state === "done").length ?? 0) + completed.length,
      list: { rows: completed.length, revision: revisionOf(selected, completed) },
      latest: latestCompletion(present, selected.postMergeMembers),
    },
    pullRequests: present === null ? null : {
      distinct: new Set(delivery.flatMap(({ pullRequests }) => pullRequests.map((row) => refKey(row.prRef)))).size,
      list: { rows: associations.length, revision: revisionOf(selected, associations) },
    },
    keelNotes: { notInKeel: notInKeel.length },
    notes: [...notes, ...selected.keelCheck.map(keelNoteOnPage)],
  };
}

/** Notes whose subject is a present member or a PR row, in the reducer's order. */
function visibleNotes({ derived, present }: Selected, pullRequests: readonly PullRequestRow[]) {
  const subjects = new Set([...(present ?? []).map((member) => refKey(member.issueRef)), ...pullRequests.map((row) => refKey(row.prRef))]);
  return derived.result.notes.filter((note) => subjects.has(refKey(note.code === "linked-pr-missing" ? note.prRef : note.issueRef)));
}

function latestCompletion(present: readonly PresentMember[], postMergeMembers: ReadonlySet<string>): NonNullable<SummaryDetail["completed"]>["latest"] {
  let latest: PresentMember | null = null;
  for (const member of present) {
    if (member.category !== "completed" || postMergeMembers.has(refKey(member.issueRef)) || member.completedAt === null) continue;
    if (latest === null || Date.parse(member.completedAt) > Date.parse(latest.completedAt!)) latest = member;
  }
  return latest === null ? null : { issueRef: latest.issueRef, identifier: latest.identifier, completedAt: latest.completedAt! };
}

/** One row of a sliced list: its cursor key, the row as returned by a slice, and the reads that decided it. */
type ListRow = Readonly<{ key: string; row: SliceRow; decidedBy: unknown }>;
type SliceRow = PageMember | Extract<TrackedWorkSlice["result"], { kind: "pull-requests" }>["rows"][number];

/** Completed members outside the keel in membership order, or every issue and PR association ordered by issue, then link. */
function listRows({ present, delivery, byRef, blockerLookup, postMergeMembers }: Selection, list: TrackedWorkSliceRequest["list"], taskMapping: ProjectDetail["taskMapping"]): ListRow[] {
  const tasks = new Map(taskMapping.map(({ task, issueRef }) => [refKey(issueRef), task]));
  return (present ?? []).flatMap((member, index): ListRow[] => {
    const { stage, pullRequests, generations } = delivery[index]!;
    const issueKey = refKey(member.issueRef);
    if (list === "completed") {
      if (member.category !== "completed" || postMergeMembers.has(issueKey) || tasks.has(issueKey)) return [];
      const links = pullRequests.map(({ prRef, merge }, link) => [prRef, generations[link], merge]);
      return [{ key: issueKey, row: pageMember(member, stage, byRef, undefined, -Infinity, blockerLookup), decidedBy: [member.completion, links] }];
    }
    return pullRequests.map((pullRequest, link) => ({
      key: JSON.stringify([issueKey, refKey(pullRequest.prRef)]),
      row: { ...pullRequest, identifier: member.identifier, task: tasks.get(issueKey) ?? null },
      decidedBy: [member.completion, generations[link]],
    }));
  });
}

/** Single source for a list's revision: every row as returned by a slice, plus the reads that decided it. */
function revisionOf({ present }: Selection, rows: readonly ListRow[]): string {
  return digest(present === null ? "unread" : rows.map(({ row, decidedBy }) => [row, decidedBy]));
}

const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("base64url").slice(0, 22);

/** A cursor stays valid this long; an expired one is answered `stale` and the list starts again. */
const TRACKED_WORK_CURSOR_TTL_MS = 15 * 60_000;
const CURSOR_PREFIX = "t1_";

export type SliceInput = Readonly<{
  request: TrackedWorkSliceRequest;
  evaluatedAt: number;
  /** The requested item and its evidence, or undefined when no tracked item has that ID. */
  found: Readonly<{ item: TrackedItem; evidence: ItemEvidence }> | undefined;
  reviews?: Observation<"reviews">;
  /** The stored status read of any pull request: a merge it saw outranks an older merge read. */
  prStatusOf?: (prRef: ExternalRef) => Observation<"pr-status">;
  /** Every tracked item and Linear's answers, so that the list resolves the plan as the page does. */
  items?: PageInput["items"];
  outsideTickets?: PageInput["outsideTickets"];
}>;
/** A slice's rows from the cursor on; `slice(take)` formats the first `take` and writes a cursor after the last row. */
export type SliceDraft = Readonly<{ available: number; slice: (take: number) => TrackedWorkSlice }>;

/**
 * One slice of a list. The cursor binds the project, director scope, list, revision and last row emitted, so a cursor
 * for another view, a changed list or a moved row is answered `stale` rather than skipping or repeating rows.
 */
export function buildTrackedWorkSlice({ request, evaluatedAt, found, reviews, prStatusOf, items = [], outsideTickets }: SliceInput): SliceDraft {
  const readAt = new Date(evaluatedAt).toISOString();
  const fixed = (result: TrackedWorkSlice["result"]): SliceDraft => ({ available: 0, slice: () => ({ request, readAt, result }) });
  // As on the page, a named director has no items yet.
  if (found === undefined || request.directors.scope === "director") return fixed({ kind: "missing" });
  const newest = newestReads(railOrder(items), found.item.itemId);
  const selection = selectProject(found.item, found.evidence, planResolver(items.length === 0 ? [found] : items, outsideTickets)(found.item), undefined, null, reviewRounds(reviews, evaluatedAt, prStatusOf), namesOfReviews(reviews),
    undefined, undefined, undefined, undefined, newest, blockerLookupOf(items, newest, outsideTickets, found.item));
  const rows = listRows(selection, request.list, selection.taskMapping);
  if (revisionOf(selection, rows) !== request.revision) return fixed({ kind: "stale" });
  const binding = (index: number) => digest([found.item.itemId, request.directors, request.list, request.revision, rows[index]!.key]);
  const start = request.cursor === undefined ? 0 : resume(request.cursor, evaluatedAt, rows.length, binding);
  if (start === null) return fixed({ kind: "stale" });
  const available = Math.min(TRACKED_WORK_SLICE_MAX_ROWS, rows.length - start);
  return {
    available,
    slice: (take) => {
      const end = start + take;
      const nextCursor = end < rows.length ? CURSOR_PREFIX + Buffer.from(JSON.stringify([end - 1, evaluatedAt, binding(end - 1)])).toString("base64url") : null;
      const picked = rows.slice(start, end).map(({ row }) => row);
      return { request, readAt, result: request.list === "completed"
        ? { kind: "completed", rows: picked as PageMember[], nextCursor }
        : { kind: "pull-requests", rows: picked as Extract<SliceRow, { prRef: unknown }>[], nextCursor } };
    },
  };
}

/** The index after the cursor's last row, or null when the cursor is unreadable, expired or names another row or view. */
function resume(cursor: string, now: number, rows: number, binding: (index: number) => string): number | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(cursor.slice(CURSOR_PREFIX.length), "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null;
  const [last, issuedAt, bound] = parsed as unknown[];
  if (!Number.isSafeInteger(last) || typeof issuedAt !== "number" || typeof bound !== "string") return null;
  const index = last as number;
  if (index < 0 || index >= rows || now - issuedAt > TRACKED_WORK_CURSOR_TTL_MS || now < issuedAt) return null;
  return binding(index) === bound ? index + 1 : null;
}

/** Where a blocker outside this project lives: a tracked project by item ID, or an untracked Linear project by address. */
type BlockerPlace = Readonly<{ projectName: string | null; projectItemId?: string; projectUrl?: string; title?: string | null; url?: string | null; member?: PresentMember }>;
type BlockerLookup = (issueRef: ExternalRef) => BlockerPlace | undefined;

const httpsUrl = (url: string | undefined): string | undefined =>
  url !== undefined && URL.canParse(url) && new URL(url).protocol === "https:" ? url : undefined;

/**
 * A blocker's place outside this project: another tracked project's newest read of it, with that project's name;
 * else the Linear project an outside answer carried for it. Undefined when neither is known.
 */
function blockerLookupOf(items: PageInput["items"], newest: ReadonlyMap<string, NewestRead>, outsideOf: PageInput["outsideTickets"], asking: TrackedItem): BlockerLookup {
  const byItemId = new Map(items.map(({ item, evidence }) => {
    const project = newestConfirmed(evidence.project);
    return [item.itemId, { item, name: project?.outcome === "read" ? project.snapshot.name : null }] as const;
  }));
  const outsideByConnection = new Map<string, ReadonlyMap<IssueKey, OutsideEntry>>();
  return (issueRef) => {
    const held = newest.get(refKey(issueRef));
    const holder = held === undefined ? undefined : byItemId.get(held.itemId);
    if (held !== undefined && holder !== undefined && !sameProject(asking, holder.item)) {
      return { projectName: holder.name, projectItemId: held.itemId, title: held.member.title, url: httpsUrl(held.member.url) ?? null, member: held.member };
    }
    if (held !== undefined && holder !== undefined) return undefined;
    const outside = outsideByConnection.get(issueRef.connectionId)
      ?? outsideByConnection.set(issueRef.connectionId, entriesByIssue(outsideOf?.(issueRef.connectionId) ?? new Map(), issueRef.connectionId)).get(issueRef.connectionId)!;
    const ticket = outside.get(issueKeyOf(issueRef))?.answer?.ticket;
    const projectUrl = httpsUrl(ticket?.projectUrl);
    if (ticket == null || (ticket.projectName === undefined && projectUrl === undefined)) return undefined;
    return { projectName: ticket.projectName ?? null, ...(projectUrl === undefined ? {} : { projectUrl }), url: httpsUrl(ticket.url) ?? null };
  };
}

function pageMember(member: PresentMember, stage: PageMember["stage"], byRef: ReadonlyMap<string, PresentMember>, blockerState?: BlockerState, readAt = -Infinity, blockerLookup?: BlockerLookup): PageMember {
  return {
    issueRef: member.issueRef,
    identifier: member.identifier,
    title: member.title,
    url: member.url,
    workflowStateName: member.workflowStateName,
    category: member.category,
    priorityRank: member.priorityRank,
    stage,
    completedAt: member.completedAt,
    blockedBy: member.blockedBy.flatMap((blocker) => {
      const known = byRef.get(refKey(blocker.issueRef));
      const state = blockerState?.(known ?? blocker, readAt) ?? { open: isOpen(blocker.category), identifier: blocker.identifier, category: blocker.category };
      if (!state.open) return [];
      const row = { issueRef: blocker.issueRef, identifier: state.identifier, category: state.category, title: known?.title ?? null, projectName: null as string | null, url: known?.url ?? null };
      const place = known === undefined ? blockerLookup?.(blocker.issueRef) : undefined;
      if (place === undefined) return [row];
      return [{ ...row, title: place.title ?? null, projectName: place.projectName, url: place.url ?? null,
        ...(place.projectItemId === undefined ? {} : { projectItemId: place.projectItemId }),
        ...(place.projectUrl === undefined ? {} : { projectUrl: place.projectUrl }) }];
    }),
    ...classChangesOf(member),
  };
}

/** The latest class changes without the matching keys the reader keeps; nothing when there is nothing to show. */
function classChangesOf(member: PresentMember): { classChanges?: PageClassChanges } {
  const changes = member.classChanges ?? [];
  const unreadableComments = member.classCommentsUnreadable ?? 0;
  if (changes.length === 0 && unreadableComments === 0) return {};
  const shown = changes.slice(-CLASS_CHANGES_SHOWN).map((change): PageClassChanges["records"][number] => {
    if (change.record === "unreadable") return { record: "unreadable", changedAt: change.changedAt };
    const swap = { changedAt: change.changedAt, from: change.from, to: change.to };
    return change.record === "matched" ? { record: "matched", ...swap, actor: change.actor, reason: change.reason } : { record: change.record, ...swap };
  });
  return { classChanges: { records: shown, earlier: changes.length - shown.length, unreadableComments } };
}

/**
 * A completed member's stage and PR rows from the confirmed reads at its current completion and link generation.
 * A read not confirmed yet leaves the stage pending; a links read or a linked PR confirmed gone leaves it unknown.
 */
function memberDelivery(member: PresentMember, links: Rows<"links">, merges: Rows<"merge">, roundOf: RoundField, names: RepositoryNames): Delivery {
  if (member.completion === null) return { stage: "not-done", pullRequests: [], generations: [] };
  const completion = member.completion;
  const linkRead = links.get(refKey(member.issueRef))?.get(scopeKey({ role: "links", completion }))?.confirmed ?? null;
  if (linkRead === null) return { stage: "pending", pullRequests: [], generations: [] };
  if (linkRead.outcome !== "read") return { stage: "unknown", pullRequests: [], generations: [] };
  const noAccess: string[] = [];
  const pullRequests = linkRead.snapshot.links.map(({ prRef, linkGeneration }): PullRequestRow => {
    const scope = { role: "merge", memberRef: member.issueRef, completion, linkGeneration } as const;
    const row = merges.get(refKey(prRef))?.get(scopeKey(scope));
    if (row?.latest.failure === GITHUB_NO_ACCESS) noAccess.push(PULL_REQUEST_REF.exec(presentAddress(prRef.externalId, names))![1]!.toLowerCase());
    const view = mergeView(row?.confirmed ?? null);
    // No read gives a finished ticket's head, and an older pr-status head would be wrong.
    const round = view.merge?.state === "open" ? roundOf(prRef, null) : {};
    return { prRef, issueRef: member.issueRef, name: presentAddress(prRef.externalId, names).slice(0, 200), url: pullRequestUrl(presentAddress(prRef.externalId, names)), ...view, ...round };
  });
  const generations = linkRead.snapshot.links.map(({ linkGeneration }) => linkGeneration);
  if (pullRequests.length === 0) return { stage: "done-without-pr", pullRequests, generations };
  const refused = noAccess.length === 0 ? {} : { noAccess };
  const states = pullRequests.map(({ merge }) => merge?.state ?? null);
  if (states.includes(null)) return { stage: "pending", pullRequests, generations, ...refused };
  if (states.includes("missing")) return { stage: "unknown", pullRequests, generations, ...refused };
  const delivered = states.includes("merged") && states.every((state) => state === "merged" || isClosedUnmerged(state));
  return { stage: delivered ? "merged" : "completed-not-merged", pullRequests, generations, ...refused };
}

/** `memberDelivery` over one project's evidence, whose rows are indexed once. */
export function deliveryReader(evidence: ItemEvidence, names: RepositoryNames): (member: PresentMember) => Pick<Delivery, "stage" | "pullRequests"> {
  const [links, merges] = [indexRows(evidence.links), indexRows(evidence.merges)];
  return (member) => memberDelivery(member, links, merges, () => ({}), names);
}

/** The page's merge field and optional title: the title rides beside the agreed merge fields, never inside them, and the opening time and the head stay in the store. */
function mergeView(confirmed: StoredObservation<"merge">["confirmed"]): Pick<PullRequestRow, "merge" | "title"> {
  if (confirmed === null) return { merge: null };
  if (confirmed.outcome === "absent") return { merge: { state: "missing" } };
  const { title, archived, ...stored } = confirmed.snapshot;
  const merge = isClosedByArchive({ ...stored, archived }) ? { ...stored, state: "closed-unmerged" as const } : stored;
  delete merge.openedAt;
  if ("headOid" in merge) delete merge.headOid;
  return title === undefined ? { merge } : { merge, title };
}

/** Sorted owners with a refused PR or plan read; absent when every owner is readable. */
function noAccessField({ item, delivery, startedNoAccess, derived, names }: Selected): Pick<ProjectDetail, "noAccess"> {
  const owners = new Set([...startedNoAccess, ...delivery.flatMap(({ noAccess = [] }) => noAccess)]);
  const keel = keelObservation(item, derived.evidence);
  if (keel !== undefined && "latest" in keel && keel.latest.failure === GITHUB_NO_ACCESS) {
    owners.add(names.present(keelSourceOf(item, newestConfirmed(derived.evidence.project))!.repository).split("/")[0]!.toLowerCase());
  }
  return owners.size === 0 ? {} : { noAccess: [...owners].sort(compareText) };
}

/** The failed-read reason the source statuses count for a read the store dropped as busy; it is never stored. */
export const STORE_BUSY = "store-busy";

/** A completed member's links are read again this long after their last attempt. */
export const LINK_SWEEP_MS = 60 * 60_000;

export const PULL_REQUEST_REF = /^([a-z0-9][a-z0-9-]{0,38})\/([a-z0-9._-]{1,100})#([1-9][0-9]{0,9})$/iu;

/** The GitHub link for an `owner/repo#number` ref, the shape the Linear read stores; null for any other ref. */
function pullRequestUrl(externalId: string): string | null {
  const match = PULL_REQUEST_REF.exec(externalId);
  return match === null ? null : `https://${GITHUB_HOST}/${match[1]!}/${match[2]!}/pull/${match[3]!}`;
}

function lacksLinearCredentials(read: Observation<"project" | "membership">): boolean {
  if (!("latest" in read) || read.latest.outcome !== "failed") return false;
  const { failure } = read.latest;
  return failure === "credential-unreadable" || failure === "connection-unknown" || failure === "http-401";
}

/**
 * Each item's exact rows, read against its connection's schedule: a link read may wait a sweep longer than the others.
 * A stored row whose newer read was lost to a busy store counts as a failed attempt, on a copy the detail never reads.
 */
function sourceEvidence(derived: readonly Derived[], policyFor: PageInput["policyFor"], lostAttempts: PageInput["lostAttempts"]): SourceEvidence {
  const counted = <Role extends EvidenceRole>(subject: ExternalRef, observation: StoredObservation<Role>): StoredObservation<Role> =>
    observation.latest.outcome !== "failed" && lostAttempts?.has(requestKey({ role: observation.scope.role, subject, scope: observation.scope })) === true
      ? { ...observation, latest: { ...observation.latest, outcome: "failed", failure: STORE_BUSY } }
      : observation;
  const exact = <Role extends "project" | "membership">(subject: ExternalRef, rows: readonly StoredObservation<Role>[]): Observation<Role> =>
    rows[0] === undefined ? { outcome: "unread" } : counted(subject, rows[0]);
  const rowsOf = <Role extends "links" | "merge">(entries: readonly Readonly<{ subject: ExternalRef; rows: readonly StoredObservation<Role>[] }>[]) =>
    entries.flatMap(({ subject, rows }) => rows.map((observation) => ({ subject, observation: counted(subject, observation) })));
  return {
    items: derived.map(({ item, evidence }) => {
      const { staleAfterMs } = policyFor(item.projectRef.connectionId, item.itemId);
      const keel = keelObservation(item, evidence);
      const project = exact(item.projectRef, evidence.project);
      const membership = exact(item.projectRef, evidence.membership);
      return {
        project, membership,
        linearCredentialsMissing: lacksLinearCredentials(project) || lacksLinearCredentials(membership),
        staleAfterMs: { project: staleAfterMs, membership: staleAfterMs, links: staleAfterMs === null ? null : LINK_SWEEP_MS + staleAfterMs, keel: staleAfterMs },
        ...keel === undefined ? {} : { keel: "latest" in keel ? counted(item.projectRef, keel) : keel },
      };
    }),
    links: derived.flatMap(({ evidence }) => rowsOf(evidence.links)),
    merges: derived.flatMap(({ evidence }) => rowsOf(evidence.merges)),
  };
}

const compareText = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
