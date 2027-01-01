import type { ExternalRef, TrackedItem } from "@cairn/contract/tracked-work";
import { keelObservation, planReads } from "./tracked-work-keel-notes.ts";
import { KEEL_NOTICE_STARTUP_GRACE_MS } from "./tracked-work-keel-notices.ts";
import { PR_STATUS_MAX_AGE_MS, READY_LINKS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { entriesByIssue, outsideCategories, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import { ROSTER_NOT_CURRENT, type FleetReading, type TicketIndex } from "./tracked-work-owners.ts";
import { buildKeelTicketResolver, placeTickets, planTaskStates, railOrder } from "./tracked-work-page.ts";
import { confirmedPrStatus, ticketPrReads, type TicketPrReads } from "./tracked-work-pr-status.ts";
import { askedAs, asNewestRead, countedFor, newestReads, NO_PLAN, NOT_STARTED, ownName, planNaming, resolvePlan, type ResolvedTask, ticketNaming, type HasTeam, type NewestRead, type TicketNaming } from "./tracked-work-plan-reading.ts";
import type { PlanTaskHold } from "./tracked-work-readiness.ts";
import { ticketVerdicts } from "./tracked-work-ready-verdict.ts";
import { isCurrentRead, keelLinkUnreadable, keelSourceOf, newestConfirmed, issueKeyOf, refKey, type ItemEvidence } from "./tracked-work-state.ts";
import { blockerStateReader } from "./tracked-work-status.ts";
import type { ReadyWaitRow, TrackedWorkStore, WaitCover } from "./tracked-work-store.ts";
import type { DoubtCause } from "./tracked-work-ready-view.ts";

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
  causes?: readonly DoubtCause[];
}>;

/** `ready` is null when a read it depends on is missing, failed or old. */
type Readiness = Readonly<{ issueRef: ExternalRef; planKey: string; ready: boolean | null; unplanned?: true; inPlan?: Readonly<{ task: ResolvedTask; hold: TaskHold | null }> }>;
/** The confirmed open earlier task, the outside event, or an unread earlier task in the plan. */
type TaskHold = PlanTaskHold | Readonly<{ event: string }> | "not-read";
/** `plan` is a doubt when the plan or a task without a known ticket could not be judged. */
type PlanReadiness = Readonly<{ plan: ReadyWaitsAnswer["judged"]; readiness: readonly Readiness[]; causes: readonly DoubtCause[] }>;
export type ReadyWaitsInput = Readonly<{
  rows: readonly ReadyWaitRow[];
  plan: PlanReadiness["plan"];
  readiness: readonly Readiness[];
  causes?: readonly DoubtCause[];
  /** Undefined when the lanes could not be read. */
  fleet: FleetReading | undefined;
  issueOf: TicketIndex;
  /** The tracked ticket's own key, to recognize a lane whose key names two issues. */
  isNameOf: TicketNaming["isNameOf"];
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
    ...input.causes === undefined || input.causes.length === 0 ? {} : { causes: input.causes },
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

export function laneDoubt(issueRef: ExternalRef, row: ReadyWaitRow | undefined, { fleet, issueOf, isNameOf, now, startedAt }: Pick<ReadyWaitsInput, "fleet" | "issueOf" | "isNameOf" | "now" | "startedAt">): LaneDoubt | null {
  if (fleet === undefined || fleet.stamping.size === 0) return "lanes-not-read";
  const last = row?.cover?.kind === "lane" ? row.cover : undefined;
  if (last !== undefined && fleet.notReporting.has(last.node)) return "last-lane-machine-not-reporting";
  if ([...fleet.notReporting.values()].some(({ reason }) => ROSTER_NOT_CURRENT.has(reason))) return "machine-list-not-current";
  if (now - startedAt < KEEL_NOTICE_STARTUP_GRACE_MS && notConnected(fleet).length > 0) return "host-just-started";
  const unread = fleet.roster.some(({ nodeId, message: { name, ticket } }) => fleet.stamping.has(nodeId) && (ticket?.status === "known"
    ? isNameOf(issueRef, ticket.key) && issueOf(ticket.key) === undefined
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
    return { issueRef, since: null, cover: laneUnseen ? row.cover : cover, planKey: ready === null && row !== undefined ? row.planKey : planKey };
  }
  // What could not be judged changes nothing stored: the wait and the key stay as the last confirmed answer left them.
  const unknown = ready === null ? row : undefined;
  if (unknown !== undefined) return unknown;
  // A ticket that entered or left the plan starts a new wait, so its notices start over too.
  const before = row !== undefined && (row.planKey === unplannedKey(row.planKey)) === (unplanned === true) ? row.since : null;
  const starts = ready === true && doubt === null && before === null;
  // A new wait forgets the last cover: its end was seen, so its machine going silent later raises no doubt.
  return starts ? { issueRef, since: new Date(now).toISOString(), cover: null, planKey } : { issueRef, since: before, cover: row?.cover ?? null, planKey };
}

type BoardItem = Readonly<{ item: TrackedItem; evidence: ItemEvidence }>;
type Board = Readonly<{ ticketsOf: ReturnType<typeof buildKeelTicketResolver>; items: readonly BoardItem[] }>;

export function boardOf(items: readonly BoardItem[]): Board {
  // The page's order, so both name the same holder of a ticket that two projects list.
  return { ticketsOf: buildKeelTicketResolver(railOrder(items), 0, () => null), items };
}

/** What the lane readers ask of the ticket names. */
export function laneNames({ named, isNameOf }: TicketNaming): Pick<ReadyWaitsInput, "issueOf" | "isNameOf"> {
  return { isNameOf, issueOf: (name) => { const found = named(name); return found.kind === "issue" ? found.issueRef : undefined; } };
}

/**
 * Whether each ticket in the project's plan, and each stored one, is still ready. False needs a confirmed reason: started,
 * finished, waiting for an event or an open task, or a positive answer that ends a stored row.
 */
export function readinessOf(item: TrackedItem, evidence: Evidence, rows: readonly ReadyWaitRow[], board: Board, outside: OutsideEntries,
  { now, staleAfterMs, outsideStaleAfterMs = staleAfterMs, hasTeam, holderIsCurrent: isCurrentHolder }: Readonly<{ now: number; staleAfterMs: number | null; outsideStaleAfterMs?: number | null; hasTeam: HasTeam; holderIsCurrent: (item: TrackedItem) => boolean }>): PlanReadiness {
  const oldHolders = new Set<string>();
  const holderIsCurrent = (holder: TrackedItem): boolean => isCurrentHolder(holder) || (oldHolders.add(holder.itemId), false);
  const project = newestConfirmed(evidence.project);
  const keel = keelObservation(item, evidence);
  const every = [{ item, evidence }, ...board.items.filter(({ item: tracked }) => tracked.itemId !== item.itemId)];
  const entries = countedFor(every, item.itemId);
  const blockerState = blockerStateReader(entries, (connectionId) => connectionId === item.projectRef.connectionId ? outside : new Map());
  // In the page's order, so both name the same holder.
  const newest = newestReads(railOrder(entries), item.itemId);
  const present = asNewestRead((newestConfirmed(evidence.membership)?.snapshot?.members ?? []).filter((member) => member.presence === "present"), newest);
  const listedElsewhere = (ref: string): boolean => newest.has(ref) && newest.get(ref)!.itemId !== item.itemId;
  const ticketsOfOwn = isCurrentRead(evidence.membership[0], now, staleAfterMs);
  const tickets = ticketNaming(every, item.projectRef.connectionId, outside, { now, staleAfterMs: outsideStaleAfterMs, hasTeam });
  const naming = planNaming(item, every, tickets);
  const own = naming.plans.find(({ itemId }) => itemId === item.itemId)!;
  const outsideByIssue = entriesByIssue(outside, item.projectRef.connectionId);
  const answered = outsideCategories(outsideByIssue, now, outsideStaleAfterMs);
  const listed = new Set(present.map(({ issueRef }) => refKey(issueRef)));
  // Tickets without a row need only a current ticket read, whatever the plan's read says.
  const unplannedRows = !ticketsOfOwn ? [] : unplannedRowsOf({ item, evidence, present: present.filter((member) => !listedElsewhere(refKey(member.issueRef))),
    outside, blockerState, holderIsCurrent, newest }, naming);
  const unplannedRefs = new Set(unplannedRows.map(({ issueRef }) => refKey(issueRef)));
  /** A stored row with no judgement of its own. Only a positive answer ends it; anything else leaves it as stored. */
  const leftOver = (row: ReadyWaitRow): Readiness => {
    const ref = refKey(row.issueRef);
    const category = newest.get(ref)?.member.category
      ?? answered.get(issueKeyOf(row.issueRef));
    const namedNow = naming.isNamed(row.issueRef);
    const over = category !== undefined && !NOT_STARTED.has(category)
      || tickets.named(row.planKey).kind === "no-ticket"
      || own.unread === null && (own.resolved?.unknown.length ?? 0) === 0 && !own.names(row.issueRef) && (namedNow || listedElsewhere(ref))
      // A plan that now names a ticket without a row takes its wait over, or that plan's project would never be told.
      || namedNow && row.planKey === unplannedKey(row.planKey)
      || !namedNow && !naming.mayBeNamed && ticketsOfOwn && !listed.has(ref);
    return { issueRef: row.issueRef, planKey: row.planKey, ready: over ? false : null };
  };
  /** Read after the verdicts, which are what find an old ticket list. */
  const causes = (): DoubtCause[] => {
    const plans = !naming.mayBeNamed ? [] : naming.plans.flatMap(({ itemId, unread, ofProject, resolved }): DoubtCause[] => {
      // The project's own unread plan is among its own failed reads.
      if (unread !== null) return itemId === item.itemId ? [] : [{ itemId, read: ofProject ? "project" : "keel", failure: unread === "unread" ? null : unread }];
      const unknown = resolved?.unknown ?? [];
      if (unknown.length === 0) return [];
      // A name Linear was not asked about yet is only not read, never wrong.
      const asked = unknown.filter((name) => outside.has(name.toUpperCase()));
      return [{ itemId, read: "keel", failure: asked.length === 0 ? null : `unknown ticket ${asked.join(", ")}` }];
    });
    const lists = every.flatMap(({ item: holder, evidence: held }): DoubtCause[] => {
      if (holder.itemId === item.itemId || !oldHolders.has(holder.itemId)) return [];
      const [membership] = held.membership;
      const latest = membership !== undefined && "latest" in membership ? membership.latest : undefined;
      return [{ itemId: holder.itemId, read: "membership", failure: latest?.outcome === "failed" ? latest.failure : "last answer too old" }];
    });
    return [...plans, ...lists];
  };
  const unjudged = (planVerdict: PlanReadiness["plan"]): PlanReadiness => {
    const readiness = [...unplannedRows, ...rows.filter(({ issueRef }) => !unplannedRefs.has(refKey(issueRef))).map(leftOver)];
    return { plan: planVerdict, readiness, causes: causes() };
  };
  if (keel === undefined) {
    const latest = evidence.project[0]?.latest;
    const current = latest?.outcome === "read" && (staleAfterMs === null || now - Date.parse(latest.readAt) <= staleAfterMs);
    const confirmed = current && !keelLinkUnreadable(item, project) && keelSourceOf(item, project) === null;
    return unjudged(confirmed && ticketsOfOwn && !naming.mayBeNamed ? "yes" : "readiness-not-confirmed");
  }
  const reads = planReads({ keel, membership: evidence.membership[0] ?? { outcome: "unread" }, now, staleAfterMs });
  if (reads.kind !== "current") return unjudged("readiness-not-confirmed");
  const members = asNewestRead(reads.present, newest);
  const resolved = resolvePlan(reads.keel, tickets, members);
  const found = placeTickets(resolved, members, board.ticketsOf(item));
  const placed = { outside: found.outside, tracked: new Map([...found.tracked].map(([key, holder]) =>
    [key, { ...holder, member: newest.get(refKey(holder.member.issueRef))?.member ?? holder.member }])) };
  const { planned, states } = planTaskStates(resolved, members, placed, answered);
  const { verdictOf, isCurrent, memberOf, planTasksOf, planEventsOf, earlierUnreadOf } = ticketVerdicts({
    item, evidence, keel: resolved, present: members, placed, planned, answered, outside: outsideByIssue, blockerState, holderIsCurrent, newest });
  const holdOf = (task: ResolvedTask): TaskHold | null => {
    const [firstTask] = planTasksOf(task);
    if (firstTask !== undefined) return firstTask;
    const [firstEvent] = planEventsOf(task);
    if (firstEvent !== undefined) return { event: firstEvent };
    return earlierUnreadOf(task) ? "not-read" : null;
  };
  const readyOf = (task: ResolvedTask): boolean | null => {
    const settled = isCurrent(task) && (planned.get(task.task)!.state === "finished" || states.get(task.task) === "in-flight");
    if (settled) return false;
    const verdict = verdictOf(task, task);
    return verdict.kind === "ready" ? true : verdict.kind === "held" ? false : null;
  };
  const inPlan = new Map(resolved.tasks.flatMap((task): [string, Readiness][] => {
    const member = memberOf(task);
    return member === undefined ? [] : [[refKey(member.issueRef), { issueRef: member.issueRef, planKey: askedAs(task)!, ready: readyOf(task), inPlan: { task, hold: holdOf(task) } }]];
  }));
  const unknown = naming.mayBeNamed || resolved.tasks.some((task) => task.name !== null && memberOf(task) === undefined && readyOf(task) === null);
  // A name on two issues leaves an own ticket in the plan and also without a plan that names it; it is one ticket.
  const rowless = unplannedRows.filter(({ issueRef }) => !inPlan.has(refKey(issueRef)));
  const judged = new Set([...inPlan.keys(), ...unplannedRefs]);
  const readiness = [...inPlan.values(), ...rowless, ...rows.filter(({ issueRef }) => !judged.has(refKey(issueRef))).map(leftOver)];
  return { plan: unknown ? "readiness-not-confirmed" : "yes", readiness, causes: causes() };
}

type RowlessInput = Pick<Parameters<typeof ticketVerdicts>[0], "item" | "evidence" | "present" | "blockerState" | "holderIsCurrent">
  & Readonly<{ outside: OutsideEntries; newest: ReadonlyMap<string, NewestRead> }>;

/** The not-started tickets that no plan names, each with its verdict. */
function unplannedRowsOf(input: RowlessInput, naming: ReturnType<typeof planNaming>): Readiness[] {
  const { verdictOf } = ticketVerdicts({ ...input, outside: entriesByIssue(input.outside, input.item.projectRef.connectionId), keel: NO_PLAN, placed: { tracked: new Map(), outside: new Set() }, planned: new Map(), answered: new Map() });
  return input.present.flatMap((member) => {
    if (!NOT_STARTED.has(member.category) || naming.isNamed(member.issueRef)) return [];
    const { kind } = verdictOf(ownName(member));
    const ready = kind === "held" ? false : kind === "ready" && !naming.mayBeNamed ? true : null;
    return [{ issueRef: member.issueRef, planKey: unplannedKey(member.identifier), ready, unplanned: true as const }];
  });
}


type Evidence = Pick<ItemEvidence, "project" | "membership" | "keel">;

export type ReadyWaitsOptions = Readonly<{
  store: TrackedWorkStore;
  fleet: () => FleetReading;
  hasTeam: HasTeam;
  now?: () => number;
  diagnostics?: (message: unknown) => void;
  staleAfterFor?: (item: TrackedItem, scope: "connection" | "project") => number | null | undefined;
}>;

/** Tracks, for each project, when each ready ticket first had nobody on it. */
export class ReadyWaits {
  readonly #options: ReadyWaitsOptions;
  readonly #now: () => number;
  readonly #startedAt: number;
  #board: (Board & Readonly<{ stamp: number }>) | undefined;
  readonly #plans = new Map<string, Readonly<{ stamp: number; rows: NonNullable<Evidence["keel"]> }>>();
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
  answer(item: TrackedItem, staleAfterMs: number | null, loaded?: (item: TrackedItem) => Evidence, outside?: (connectionId: string) => OutsideEntries, staleAfterFor?: (item: TrackedItem, scope: "connection" | "project") => number | null | undefined): ReadyWaitsAnswer {
    if (item.abandonment !== null) return { waits: [], cannotTell: [], switchedOff: [], judged: "yes" };
    return readyWaits(this.#load(item, staleAfterMs, this.readFleet(), loaded, outside, staleAfterFor));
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

  #load(item: TrackedItem, staleAfterMs: number | null, fleet: FleetReading | undefined, loaded?: (item: TrackedItem) => Evidence,
    outsideOf?: (connectionId: string) => OutsideEntries, staleAfterFor = this.#options.staleAfterFor): ReadyWaitsInput {
    const { store } = this.#options;
    const outsideEntries = (outsideOf ?? ((connectionId: string) => store.outsideTickets(connectionId)))(item.projectRef.connectionId);
    const readsOf = loaded ?? ((wanted: TrackedItem) => ({
      project: store.listObservations("project", wanted.projectRef), membership: store.listObservations("membership", wanted.projectRef), keel: this.#planOf(wanted) }));
    const now = this.#now();
    const board = this.#boardNow(readsOf);
    const rows = store.readyWaits(item.itemId);
    const holders = new Map<string, boolean>();
    // A membership read can be half a megabyte, so each holder is read once for all the tickets it holds.
    const holderIsCurrent = (holder: TrackedItem): boolean => {
      const known = holders.get(holder.itemId);
      if (known !== undefined) return known;
      const read = loaded === undefined ? store.readObservation(holder.projectRef, { role: "membership" }) : loaded(holder).membership[0];
      const limit = staleAfterFor === undefined ? staleAfterMs : staleAfterFor(holder, "project");
      const current = limit !== undefined && isCurrentRead(read, now, limit);
      holders.set(holder.itemId, current);
      return current;
    };
    const outsideStaleAfterMs = staleAfterFor === undefined ? staleAfterMs : staleAfterFor(item, "connection") ?? null;
    const items = board.items.map(({ item: tracked, evidence }) => ({ item: tracked, evidence: { ...evidence,
      keel: loaded === undefined ? this.#planOf(tracked) : loaded(tracked).keel ?? [] } }));
    const { plan, readiness, causes } = readinessOf(item, readsOf(item), rows, { ...board, items }, outsideEntries, { now, staleAfterMs, outsideStaleAfterMs, hasTeam: this.#options.hasTeam, holderIsCurrent });
    const tickets = ticketNaming(items, item.projectRef.connectionId, outsideEntries, { now, staleAfterMs: outsideStaleAfterMs, hasTeam: this.#options.hasTeam });
    return { rows, plan, readiness, causes, fleet, ...laneNames(tickets), prReadsOf: (issueRef) => ticketPrReads(store, issueRef),
      now, startedAt: this.#startedAt };
  }

  /** A project's plan reads, parsed again only after one of them was stored. */
  #planOf({ projectRef }: TrackedItem): NonNullable<Evidence["keel"]> {
    const { store } = this.#options;
    const stamp = store.keelStamp(projectRef);
    const known = this.#plans.get(refKey(projectRef));
    if (known?.stamp === stamp) return known.rows;
    const rows = store.listObservations("keel", projectRef);
    this.#plans.set(refKey(projectRef), { stamp, rows });
    return rows;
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

const sameRow = (next: ReadyWaitRow, row: ReadyWaitRow | undefined): boolean =>
  row !== undefined && next.since === row.since && next.planKey === row.planKey && JSON.stringify(next.cover) === JSON.stringify(row.cover);
