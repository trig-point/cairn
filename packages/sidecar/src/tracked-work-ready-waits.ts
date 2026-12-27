import type { ExternalRef, StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { currentKeelReads, keelObservation } from "./tracked-work-keel-notes.ts";
import { KEEL_NOTICE_STARTUP_GRACE_MS } from "./tracked-work-keel-notices.ts";
import { PR_STATUS_MAX_AGE_MS, READY_LINKS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { outsideCategories, outsideMemberOf, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import { ROSTER_NOT_CURRENT, ticketIndex, type FleetReading, type TicketIndex } from "./tracked-work-owners.ts";
import { buildKeelTicketResolver, placeTickets, planNames, planTaskStates } from "./tracked-work-page.ts";
import { confirmedPrStatus, ticketPrReads, type TicketPrReads } from "./tracked-work-pr-status.ts";
import { descriptionWaitOf, judgeReadiness, openBlockers, outsideBlockerSnapshots, type BlockerSnapshot, type DescriptionWait, type OpenBlockers, type PlanTaskHold } from "./tracked-work-readiness.ts";
import { isCurrentRead, keelLinkUnreadable, keelSourceOf, newestConfirmed, refKey, type ItemEvidence } from "./tracked-work-state.ts";
import { blockerStateReader } from "./tracked-work-status.ts";
import type { ReadyWaitRow, TrackedWorkStore, WaitCover } from "./tracked-work-store.ts";

/** A ready ticket's links are checked every half hour, so adding half as much again leaves room for a late read. */
const READY_LINKS_MAX_AGE_MS = 1.5 * READY_LINKS_INTERVAL_MS;

export type LaneDoubt = "lanes-not-read" | "machine-list-not-current" | "last-lane-machine-not-reporting" | "lane-ticket-not-read" | "host-just-started";
export type PullRequestDoubt = "pull-requests-not-read" | "pull-requests-refused" | "pull-requests-failed" | "pull-requests-too-old";
type WaitDoubt = "readiness-not-confirmed" | LaneDoubt | PullRequestDoubt;

/** `waits` is longest first. `planKey` is the key the plan last named the ticket by. `switchedOff` names the machines whose lanes nobody can see now. */
export type ReadyWaitsAnswer = Readonly<{
  waits: readonly Readonly<{ issueRef: ExternalRef; planKey: string; since: string }>[];
  cannotTell: readonly Readonly<{ issueRef: ExternalRef; planKey: string; reason: WaitDoubt }>[];
  switchedOff: readonly string[];
  /** A reason when a ticket may wait that is in neither list. */
  judged: "yes" | "no-plan" | WaitDoubt;
}>;

/** `ready` is null when a read it depends on is missing, failed or old. */
type Readiness = Readonly<{ issueRef: ExternalRef; planKey: string; ready: boolean | null; unplanned?: true; inPlan?: Readonly<{ task: KeelTask; hold: TaskHold | null }> }>;
/** The confirmed open earlier task, the outside event, or an unread earlier task in the plan. */
type TaskHold = PlanTaskHold | Readonly<{ event: string }> | "not-read";
/** `plan` is a doubt when the plan or a task without a known ticket could not be judged. */
type PlanReadiness = Readonly<{ plan: ReadyWaitsAnswer["judged"]; readiness: readonly Readiness[]; outside?: readonly OutsideMember[] }>;
/** A plan ticket that no tracked project holds: `planKey` is what the plan calls it, `identifier` what Linear does now. */
type OutsideMember = NonNullable<ReturnType<typeof outsideMemberOf>> & Readonly<{ planKey: string }>;

export type ReadyWaitsInput = Readonly<{
  rows: readonly ReadyWaitRow[];
  plan: PlanReadiness["plan"];
  readiness: readonly Readiness[];
  /** Undefined when the lanes could not be read. */
  fleet: FleetReading | undefined;
  issueOf: TicketIndex;
  /** The tracked ticket's own key, to recognize a lane whose key names two issues. */
  keyOf: (issueRef: ExternalRef) => string | undefined;
  prReadsOf: (issueRef: ExternalRef) => TicketPrReads;
  now: number;
  startedAt: number;
}>;

type Assessed = Readiness & Readonly<{ row: ReadyWaitRow | undefined; cover: WaitCover | null; doubt: WaitDoubt | null }>;

/** The project's tickets that wait with nobody on them, and those it cannot judge. Pure: it reads no store and no clock. */
function readyWaits(input: ReadyWaitsInput): ReadyWaitsAnswer {
  const uncovered = assess(input).filter(({ ready, cover }) => ready !== false && cover === null);
  const open = uncovered.filter(({ row }) => row !== undefined);
  // Neither list holds a ticket without a stored row, nor one whose new wait the next pass stores.
  const unlisted = uncovered.find(({ row, doubt }) => row === undefined || (doubt === null && row.since === null));
  return {
    waits: open.flatMap(({ issueRef, planKey, row, doubt }) => doubt === null && row!.since !== null ? [{ issueRef, planKey, since: row!.since }] : [])
      .sort((left, right) => Date.parse(left.since) - Date.parse(right.since)),
    cannotTell: open.flatMap(({ issueRef, planKey, doubt }) => doubt === null ? [] : [{ issueRef, planKey, reason: doubt }]),
    switchedOff: notConnected(input.fleet).sort(),
    judged: unlisted === undefined ? input.plan : unlisted.doubt ?? "readiness-not-confirmed",
  };
}

function assess(input: ReadyWaitsInput): Assessed[] {
  const rows = new Map(input.rows.map((row) => [refKey(row.issueRef), row]));
  return input.readiness.map((ticket) => {
    const { issueRef, ready } = ticket;
    const row = rows.get(refKey(issueRef));
    if (ready === false) return { ...ticket, row, cover: null, doubt: null };
    const pullRequests = pullRequestsOf(input.prReadsOf(issueRef), input.now);
    const cover = laneOn(issueRef, input) ?? pullRequests.cover;
    return { ...ticket, row, cover, doubt: cover !== null ? null : ready === null ? "readiness-not-confirmed" : laneDoubt(issueRef, row, input) ?? pullRequests.doubt };
  });
}

export function lanesOn(issueRef: ExternalRef, { fleet, issueOf }: Pick<ReadyWaitsInput, "fleet" | "issueOf">): FleetReading["roster"] {
  const wanted = refKey(issueRef);
  return (fleet?.roster ?? []).filter(({ nodeId, message: { ticket } }) => {
    const issue = ticket?.status === "known" && fleet!.stamping.has(nodeId) ? issueOf(ticket.key) : undefined;
    return issue !== undefined && refKey(issue) === wanted;
  });
}

function laneOn(issueRef: ExternalRef, input: ReadyWaitsInput): WaitCover | null {
  const [lane] = lanesOn(issueRef, input);
  return lane === undefined ? null : { kind: "lane", node: lane.nodeId, name: lane.message.name };
}

export function laneDoubt(issueRef: ExternalRef, row: ReadyWaitRow | undefined, { fleet, issueOf, keyOf, now, startedAt }: Pick<ReadyWaitsInput, "fleet" | "issueOf" | "keyOf" | "now" | "startedAt">): LaneDoubt | null {
  if (fleet === undefined || fleet.stamping.size === 0) return "lanes-not-read";
  const last = row?.cover?.kind === "lane" ? row.cover : undefined;
  if (last !== undefined && fleet.notReporting.has(last.node)) return "last-lane-machine-not-reporting";
  if ([...fleet.notReporting.values()].some(({ reason }) => ROSTER_NOT_CURRENT.has(reason))) return "machine-list-not-current";
  if (now - startedAt < KEEL_NOTICE_STARTUP_GRACE_MS && notConnected(fleet).length > 0) return "host-just-started";
  const key = keyOf(issueRef)?.toUpperCase();
  const unread = fleet.roster.some(({ nodeId, message: { name, ticket } }) => fleet.stamping.has(nodeId) && (ticket?.status === "known"
    ? ticket.key.toUpperCase() === key && issueOf(ticket.key) === undefined
    // Review and design lanes never name a ticket, so only this ticket's last lane leaves doubt without one.
    : nodeId === last?.node && name === last.name));
  return unread ? "lane-ticket-not-read" : null;
}

/** The machines that are not connected: each one's name by its node ID. */
export const machinesOff = (fleet: FleetReading | undefined): ReadonlyMap<string, string> =>
  new Map([...fleet?.notReporting ?? []].filter(([, { reason }]) => reason === "offline" || reason === "never-connected").map(([node, { machine }]) => [node, machine]));
const notConnected = (fleet: FleetReading | undefined): string[] => [...machinesOff(fleet).values()];

/** An open pull request in a recent read counts even when a later read failed; "none" needs the latest reads to have succeeded. */
export function pullRequestsOf({ latest, confirmed }: TicketPrReads, now: number): Readonly<{ cover: WaitCover | null; doubt: PullRequestDoubt | null }> {
  const doubtful = (doubt: PullRequestDoubt) => ({ cover: null, doubt });
  const recent = (readAt: string, limitMs: number) => now - Date.parse(readAt) <= limitMs;
  const linksRecent = confirmed !== null && recent(confirmed.readAt, READY_LINKS_MAX_AGE_MS);
  const pullRequests = (confirmed?.pullRequests ?? []).map(({ prRef, row }) => ({ prRef, row, status: confirmedPrStatus(row) }));
  const open = pullRequests.filter(({ status }) => status?.snapshot.state === "open");
  const seen = open.find(({ status }) => recent(status!.readAt, PR_STATUS_MAX_AGE_MS));
  if (linksRecent && seen !== undefined) return { cover: { kind: "pull-request", id: seen.prRef.externalId }, doubt: null };
  if (latest === "refused") return doubtful("pull-requests-refused");
  if (latest === "failed") return doubtful("pull-requests-failed");
  if (confirmed === null) return doubtful("pull-requests-not-read");
  if (!linksRecent) return doubtful("pull-requests-too-old");
  if (pullRequests.some(({ row }) => "latest" in row && row.latest.outcome === "failed")) return doubtful("pull-requests-failed");
  if (pullRequests.some(({ row }) => !("latest" in row))) return doubtful("pull-requests-not-read");
  return open.length > 0 ? doubtful("pull-requests-too-old") : { cover: null, doubt: null };
}

/** A stored row keeps a planned ticket's key in upper case and any other's in lower case, which tells the two apart. */
const unplannedKey = (identifier: string): string => identifier.toLowerCase();

/** The row to store for a ticket, or its stored row when nothing confirmed changes it. */
function nextRow({ issueRef, planKey, ready, row, cover, doubt, unplanned }: Assessed, { fleet, now }: ReadyWaitsInput): ReadyWaitRow | undefined {
  if (row === undefined && ready !== true) return undefined;
  if (cover !== null) {
    // A pull request does not prove that the lane on a silent machine ended.
    const laneUnseen = row?.cover?.kind === "lane" && cover.kind === "pull-request" && fleet?.stamping.has(row.cover.node) !== true;
    return { issueRef, since: null, cover: laneUnseen ? row.cover : cover, planKey };
  }
  // A ticket that entered or left the plan starts a new wait, so its notices start over too.
  const before = row !== undefined && (row.planKey === unplannedKey(row.planKey)) === (unplanned === true) ? row.since : null;
  const starts = ready === true && doubt === null && before === null;
  // A new wait forgets the last cover: its end was seen, so its machine going silent later raises no doubt.
  return starts ? { issueRef, since: new Date(now).toISOString(), cover: null, planKey } : { issueRef, since: before, cover: row?.cover ?? null, planKey };
}

type BoardItem = Readonly<{ item: TrackedItem; evidence: ItemEvidence }>;
type Board = Readonly<{ ticketsOf: ReturnType<typeof buildKeelTicketResolver>; issueOf: TicketIndex; keys: ReadonlyMap<string, string>; items: readonly BoardItem[] }>;

export function boardOf(items: readonly BoardItem[]): Board {
  const keys = new Map(items.flatMap(({ evidence }) => (newestConfirmed(evidence.membership)?.snapshot?.members ?? [])
    .flatMap((member) => member.presence === "present" ? [[refKey(member.issueRef), member.identifier.toUpperCase()] as const] : [])));
  return { ticketsOf: buildKeelTicketResolver(items, 0, () => null), issueOf: ticketIndex(items), keys, items };
}

/** A lane may be stamped with either key of a moved ticket. */
export function ticketNames(board: Board, outside: readonly OutsideMember[]): Pick<ReadyWaitsInput, "issueOf" | "keyOf"> {
  const unheld = new Map(outside.flatMap(({ issueRef, identifier, planKey }) => [[planKey, issueRef], [identifier.toUpperCase(), issueRef]] as const));
  const names = new Map(outside.map(({ issueRef, identifier }) => [refKey(issueRef), identifier]));
  return { issueOf: (key) => board.issueOf(key) ?? unheld.get(key.toUpperCase()), keyOf: (issueRef) => board.keys.get(refKey(issueRef)) ?? names.get(refKey(issueRef)) };
}

const NOT_STARTED: ReadonlySet<string> = new Set(["backlog", "unstarted"]);

/**
 * Whether each ticket in the project's plan, and each stored one, is still ready. False needs a confirmed reason: started,
 * finished, waiting for an event or an open task, or no longer in the plan.
 */
export function readinessOf(item: TrackedItem, evidence: Evidence, rows: readonly ReadyWaitRow[], board: Board, outside: OutsideEntries,
  { now, staleAfterMs, holderIsCurrent }: Readonly<{ now: number; staleAfterMs: number | null; holderIsCurrent: (item: TrackedItem) => boolean }>): PlanReadiness {
  const project = newestConfirmed(evidence.project);
  const keel = keelObservation(item, evidence);
  const blockerItems = [{ item, evidence }, ...board.items.filter(({ item: tracked }) => tracked.itemId !== item.itemId)];
  const blockerState = blockerStateReader(blockerItems, (connectionId) => connectionId === item.projectRef.connectionId ? outside : new Map());
  const members = newestConfirmed(evidence.membership);
  const present = (members?.snapshot?.members ?? []).filter((member) => member.presence === "present");
  const ownByRef = new Map(present.map((member) => [refKey(member.issueRef), member]));
  const ownReadAt = members === null ? 0 : Date.parse(members.readAt);
  const ticketsOfOwn = isCurrentRead(evidence.membership[0], now, staleAfterMs);
  const unplanned = unplannedOf(item, evidence, board, outside);
  // A plan may still name a moved ticket by the key its stored row has.
  const storedKeys = new Map(rows.map(({ issueRef, planKey }) => [refKey(issueRef), planKey]));
  // Tickets without a row need only a current ticket read, whatever the plan's read says.
  const unplannedRows: Readiness[] = !ticketsOfOwn ? [] : present.flatMap((member) => {
    const storedKey = storedKeys.get(refKey(member.issueRef)) ?? member.identifier;
    if (!NOT_STARTED.has(member.category) || unplanned.isNamed(member.issueRef, member.identifier) || unplanned.isNamed(member.issueRef, storedKey)) return [];
    const verdict = judgeReadiness({ planTasks: [], planEvents: [], earlierTaskUnread: unplanned.mayBeNamed, descriptionWait: descriptionWaitOf(member.descriptionWait),
      blockers: openBlockers(member.blockedBy, ownByRef, blockerState, ownReadAt) });
    return [{ issueRef: member.issueRef, planKey: unplannedKey(member.identifier), ready: verdict.kind === "ready" ? true : verdict.kind === "held" ? false : null, unplanned: true as const }];
  });
  const unplannedRefs = new Set(unplannedRows.map(({ issueRef }) => refKey(issueRef)));
  /**
   * A stored row with no judgement of its own: over when a current ticket read and every plan's names say so. So is one of a
   * ticket without a row that a plan now names, or it would keep that plan's project from being told of the ticket.
   */
  const leftOver = (row: ReadyWaitRow, namedNow: boolean): Readiness => ({ issueRef: row.issueRef, planKey: row.planKey,
    ready: (namedNow ? row.planKey === unplannedKey(row.planKey) : ticketsOfOwn && !unplanned.mayBeNamed) ? false : null });
  const unjudged = (planVerdict: PlanReadiness["plan"]): PlanReadiness => ({ plan: planVerdict, readiness: [...unplannedRows,
    ...rows.filter(({ issueRef }) => !unplannedRefs.has(refKey(issueRef))).map((row) => leftOver(row, unplanned.isNamed(row.issueRef, row.planKey)))] });
  if (keel === undefined) {
    const latest = evidence.project[0]?.latest;
    const current = latest?.outcome === "read" && (staleAfterMs === null || now - Date.parse(latest.readAt) <= staleAfterMs);
    const confirmed = current && !keelLinkUnreadable(item, project) && keelSourceOf(item, project) === null;
    return unjudged(confirmed && ticketsOfOwn && !unplanned.mayBeNamed ? "yes" : "readiness-not-confirmed");
  }
  const reads = currentKeelReads({ keel, membership: evidence.membership[0] ?? { outcome: "unread" }, now, staleAfterMs });
  if (reads.kind !== "current") return unjudged("readiness-not-confirmed");
  const answered = outsideCategories(outside, now, staleAfterMs);
  const placed = placeTickets(reads.keel, reads.present, board.ticketsOf(item));
  const { planned, states } = planTaskStates(reads.keel, reads.present, placed, answered);
  const own = new Map(reads.present.map((member) => [member.identifier.toUpperCase(), member]));
  const tasks = new Map(reads.keel.tasks.map((task) => [task.task, task]));
  const isCurrent = ({ ticket }: KeelTask): boolean => {
    if (ticket === null) return true;
    const key = ticket.toUpperCase();
    const holder = placed.tracked.get(key);
    return own.has(key) || (holder === undefined ? answered.has(key) && outside.get(key)?.failure === null : holderIsCurrent(holder.item));
  };
  const unheld = new Map([...placed.outside].flatMap((planKey) => {
    const found = outsideMemberOf(outside, item.projectRef.connectionId, planKey);
    return found === undefined ? [] : [[planKey, { ...found, planKey }] as const];
  }));
  const memberOf = ({ ticket }: KeelTask) => ticket === null ? undefined
    : own.get(ticket.toUpperCase()) ?? placed.tracked.get(ticket.toUpperCase())?.member ?? unheld.get(ticket.toUpperCase());
  const planTasksOf = (task: KeelTask): PlanTaskHold[] =>
    earlierTasks(task, tasks).filter((earlier) => planned.get(earlier.task)!.state === "open" && isCurrent(earlier))
      .map(({ task: taskId, ticket }) => ({ task: taskId, ticket }));
  const planEventsOf = (task: KeelTask): string[] => task.waitsFor === undefined ? [] : [task.waitsFor];
  const earlierUnreadOf = (task: KeelTask): boolean => {
    const before = earlierTasks(task, tasks);
    return !before.every(isCurrent) || before.some((earlier) => planned.get(earlier.task)!.state === "unknown");
  };
  const holdOf = (task: KeelTask): TaskHold | null => {
    const [firstTask] = planTasksOf(task);
    if (firstTask !== undefined) return firstTask;
    const [firstEvent] = planEventsOf(task);
    if (firstEvent !== undefined) return { event: firstEvent };
    return earlierUnreadOf(task) ? "not-read" : null;
  };
  const holderMembers = new Map<string, ReadonlyMap<string, BlockerSnapshot>>();
  const ticketFactsOf = (task: KeelTask): Readonly<{ descriptionWait: DescriptionWait; blockers: OpenBlockers }> => {
    if (task.ticket === null || !isCurrent(task)) return { descriptionWait: undefined, blockers: undefined };
    const key = task.ticket.toUpperCase();
    const ownMember = own.get(key);
    if (ownMember !== undefined) {
      return { descriptionWait: descriptionWaitOf(ownMember.descriptionWait), blockers: openBlockers(ownMember.blockedBy, ownByRef, blockerState, ownReadAt) };
    }
    const holder = placed.tracked.get(key);
    if (holder !== undefined) {
      const confirmed = "latest" in holder.membership && holder.membership.confirmed?.outcome === "read" ? holder.membership.confirmed : null;
      if (confirmed === null) return { descriptionWait: undefined, blockers: undefined };
      const holderReadAt = Date.parse(confirmed.readAt);
      let membersOfHolder = holderMembers.get(holder.item.itemId);
      if (membersOfHolder === undefined) {
        membersOfHolder = new Map(confirmed.snapshot.members
          .flatMap((member) => member.presence === "present" ? [[refKey(member.issueRef), member] as const] : []));
        holderMembers.set(holder.item.itemId, membersOfHolder);
      }
      return { descriptionWait: descriptionWaitOf(holder.member.descriptionWait), blockers: openBlockers(holder.member.blockedBy, membersOfHolder, blockerState, holderReadAt) };
    }
    const answer = outside.get(key)?.answer;
    const outsideTicket = answer?.ticket ?? null;
    if (answer == null || outsideTicket === null) return { descriptionWait: undefined, blockers: undefined };
    const movedOwn = ownByRef.get(refKey({ connectionId: item.projectRef.connectionId, externalId: outsideTicket.issueId }));
    if (movedOwn !== undefined) {
      return { descriptionWait: descriptionWaitOf(movedOwn.descriptionWait), blockers: openBlockers(movedOwn.blockedBy, ownByRef, blockerState, ownReadAt) };
    }
    const blockers = outsideTicket.blockedBy === undefined ? undefined
      : openBlockers(outsideBlockerSnapshots(item.projectRef.connectionId, outsideTicket.blockedBy), null, blockerState, Date.parse(answer.readAt));
    return { descriptionWait: descriptionWaitOf(outsideTicket.descriptionWait), blockers };
  };
  const readyOf = (task: KeelTask): boolean | null => {
    const settled = isCurrent(task) && (planned.get(task.task)!.state === "finished" || states.get(task.task) === "in-flight");
    if (settled) return false;
    const { descriptionWait, blockers } = ticketFactsOf(task);
    const verdict = judgeReadiness({
      planTasks: planTasksOf(task),
      planEvents: planEventsOf(task),
      earlierTaskUnread: earlierUnreadOf(task) || !isCurrent(task) || planned.get(task.task)!.state === "unknown",
      descriptionWait,
      blockers,
    });
    return verdict.kind === "ready" ? true : verdict.kind === "held" ? false : null;
  };
  const inPlan = new Map(reads.keel.tasks.flatMap((task) => {
    const member = memberOf(task);
    return member === undefined ? [] : [[refKey(member.issueRef), { issueRef: member.issueRef, planKey: task.ticket!.toUpperCase(), ready: readyOf(task), inPlan: { task, hold: holdOf(task) } }] as const];
  }));
  const named = new Set(reads.keel.tasks.flatMap(({ ticket }) => ticket === null ? [] : [ticket.toUpperCase()]));
  const dropped = ({ issueRef, planKey }: ReadyWaitRow): boolean => !named.has(planKey) && !named.has(board.keys.get(refKey(issueRef)) ?? planKey);
  const unknown = unplanned.mayBeNamed || reads.keel.tasks.some((task) => task.ticket !== null && memberOf(task) === undefined && readyOf(task) === null);
  const judged = new Set([...inPlan.keys(), ...unplannedRefs]);
  return { plan: unknown ? "readiness-not-confirmed" : "yes", outside: [...unheld.values()], readiness: [...inPlan.values(), ...unplannedRows,
    ...rows.filter(({ issueRef }) => !judged.has(refKey(issueRef))).map((row) => ({ issueRef: row.issueRef, planKey: row.planKey, ready: dropped(row) ? false : null }))] };
}

/** Which tickets any plan on the project's connection names, and whether a plan that was never read may name more. */
function unplannedOf(item: TrackedItem, evidence: Evidence, board: Board, outside: OutsideEntries) {
  const plans = [{ item, evidence }, ...board.items.filter(({ item: tracked }) => tracked.itemId !== item.itemId && tracked.abandonment === null
    && tracked.projectRef.connectionId === item.projectRef.connectionId)].map((entry) => planNames(entry.item, entry.evidence));
  const keys = new Set(plans.flatMap(({ snapshot }) => (snapshot?.tasks ?? []).flatMap(({ ticket }) => ticket === null ? [] : [ticket.toUpperCase()])));
  // A plan may name a moved ticket by its old key.
  const refs = new Set([...keys].flatMap((key) => {
    const issueRef = board.issueOf(key) ?? outsideMemberOf(outside, item.projectRef.connectionId, key)?.issueRef;
    return issueRef === undefined ? [] : [refKey(issueRef)];
  }));
  return {
    isNamed: (issueRef: ExternalRef, identifier: string): boolean => refs.has(refKey(issueRef)) || keys.has(identifier.toUpperCase()),
    mayBeNamed: plans.some(({ unread }) => unread !== null),
  };
}

type KeelTask = StoredSnapshot<"keel">["tasks"][number];

function earlierTasks(task: KeelTask, tasks: ReadonlyMap<string, KeelTask>): KeelTask[] {
  const found = new Set(task.dependsOn);
  for (const id of found) for (const earlier of tasks.get(id)!.dependsOn) found.add(earlier);
  return [...found].map((id) => tasks.get(id)!);
}

type Evidence = Pick<ItemEvidence, "project" | "membership" | "keel">;

export type ReadyWaitsOptions = Readonly<{
  store: TrackedWorkStore;
  fleet: () => FleetReading;
  now?: () => number;
  diagnostics?: (message: unknown) => void;
}>;

/** Tracks, for each project, when each ready ticket first had nobody on it. */
export class ReadyWaits {
  readonly #options: ReadyWaitsOptions;
  readonly #now: () => number;
  readonly #startedAt: number;
  #board: (Board & Readonly<{ stamp: number }>) | undefined;
  #lanes: string | undefined;

  constructor(options: ReadyWaitsOptions) {
    this.#options = options;
    this.#now = options.now ?? Date.now;
    this.#startedAt = this.#now();
  }

  /** Writes only what a confirmed read changed. It never throws, and a busy store is retried on the next pass. */
  evaluate(item: TrackedItem, staleAfterMs: number | null, fleet = this.readFleet()): void {
    if (item.abandonment !== null) return;
    try {
      const input = this.#load(item, staleAfterMs, fleet);
      const assessed = assess(input);
      const gone = assessed.flatMap(({ issueRef, ready, row }) => ready === false && row !== undefined ? [issueRef] : []);
      const kept = assessed.flatMap((ticket) => {
        const next = ticket.ready === false ? undefined : nextRow(ticket, input);
        return next === undefined || sameRow(next, ticket.row) ? [] : [next];
      });
      if (gone.length + kept.length === 0) return;
      if (this.#options.store.saveReadyWaits(item.itemId, kept, gone).kind === "busy") this.#report(item.itemId, "were not stored: the store was busy");
    } catch (error) {
      this.#report(item.itemId, `failed: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** An abandoned project has no waits. `loaded` hands over the reads this same synchronous pass took from the store; they also feed the kept index, so never pass older ones. */
  answer(item: TrackedItem, staleAfterMs: number | null, loaded?: (item: TrackedItem) => Evidence): ReadyWaitsAnswer {
    if (item.abandonment !== null) return { waits: [], cannotTell: [], switchedOff: [], judged: "yes" };
    return readyWaits(this.#load(item, staleAfterMs, this.readFleet(), loaded));
  }

  /** The current lanes when they differ from the last call's, so a repeated list skips a pass. */
  changedLanes(): FleetReading | undefined {
    const fleet = this.readFleet();
    const lanes = fleet === undefined ? "" : JSON.stringify([[...fleet.stamping].sort(), [...fleet.notReporting].map(([node, { reason }]) => [node, reason]).sort(),
      fleet.roster.map(({ nodeId, message }) => JSON.stringify([nodeId, message.agentId, message.ticket])).sort()]);
    if (lanes === this.#lanes) return undefined;
    this.#lanes = lanes;
    return fleet;
  }

  readFleet(): FleetReading | undefined {
    try {
      return this.#options.fleet();
    } catch (error) {
      this.#options.diagnostics?.(`Tracked work: the lanes of ready tickets were not read: ${error instanceof Error ? error.message : String(error)}`);
      return undefined;
    }
  }

  #report(itemId: string, what: string): void {
    this.#options.diagnostics?.(`Tracked work: the waits of ${itemId} ${what}.`);
  }

  #load(item: TrackedItem, staleAfterMs: number | null, fleet: FleetReading | undefined, loaded?: (item: TrackedItem) => Evidence): ReadyWaitsInput {
    const { store } = this.#options;
    const readsOf = loaded ?? ((wanted: TrackedItem) => evidenceOf(store, wanted));
    const now = this.#now();
    const board = this.#boardNow(readsOf);
    const rows = store.readyWaits(item.itemId);
    const holders = new Map<string, boolean>();
    // A membership read can be half a megabyte, so each holder is read once for all the tickets it holds.
    const holderIsCurrent = (holder: TrackedItem): boolean => {
      const known = holders.get(holder.itemId);
      if (known !== undefined) return known;
      const read = loaded === undefined ? store.readObservation(holder.projectRef, { role: "membership" }) : loaded(holder).membership[0];
      const current = isCurrentRead(read, now, staleAfterMs);
      holders.set(holder.itemId, current);
      return current;
    };
    const items = board.items.map(({ item: tracked, evidence }) => ({ item: tracked, evidence: { ...evidence,
      keel: loaded === undefined ? store.listObservations("keel", tracked.projectRef) : loaded(tracked).keel ?? [] } }));
    const { plan, readiness, outside = [] } = readinessOf(item, readsOf(item), rows, { ...board, items }, store.outsideTickets(item.projectRef.connectionId), { now, staleAfterMs, holderIsCurrent });
    return { rows, plan, readiness, fleet, ...ticketNames(board, outside), prReadsOf: (issueRef) => ticketPrReads(store, issueRef),
      now, startedAt: this.#startedAt };
  }

  /** Who holds each ticket across the projects, rebuilt only after a project or membership read landed. */
  #boardNow(readsOf: (item: TrackedItem) => Evidence): Board & Readonly<{ stamp: number }> {
    const { store } = this.#options;
    const stamp = store.membershipStamp();
    if (this.#board?.stamp === stamp) return this.#board;
    const items = store.listItems().map((item) => ({ item, evidence: { ...readsOf(item), links: [], merges: [] } }));
    return this.#board = { stamp, ...boardOf(items) };
  }
}

const evidenceOf = (store: TrackedWorkStore, { projectRef }: TrackedItem) => ({
  project: store.listObservations("project", projectRef),
  membership: store.listObservations("membership", projectRef),
  keel: store.listObservations("keel", projectRef),
});

const sameRow = (next: ReadyWaitRow, row: ReadyWaitRow | undefined): boolean =>
  row !== undefined && next.since === row.since && next.planKey === row.planKey && JSON.stringify(next.cover) === JSON.stringify(row.cover);
