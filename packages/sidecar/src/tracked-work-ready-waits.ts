import type { ExternalRef, StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { keelObservation, planReads } from "./tracked-work-keel-notes.ts";
import { KEEL_NOTICE_STARTUP_GRACE_MS } from "./tracked-work-keel-notices.ts";
import { PR_STATUS_MAX_AGE_MS, READY_LINKS_INTERVAL_MS } from "./tracked-work-limits.ts";
import { outsideCategories, type outsideMemberOf, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import { ROSTER_NOT_CURRENT, ticketIndex, type FleetReading, type TicketIndex } from "./tracked-work-owners.ts";
import { buildKeelTicketResolver, placeTickets, planTaskStates, railOrder } from "./tracked-work-page.ts";
import { confirmedPrStatus, ticketPrReads, type TicketPrReads } from "./tracked-work-pr-status.ts";
import { asNewestRead, newestReads, NO_PLAN, NOT_STARTED, planNaming, type NewestRead } from "./tracked-work-plan-reading.ts";
import type { PlanTaskHold } from "./tracked-work-readiness.ts";
import { ticketVerdicts } from "./tracked-work-ready-verdict.ts";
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
    return { issueRef, since: null, cover: laneUnseen ? row.cover : cover, planKey: ready === null && row !== undefined ? row.planKey : planKey };
  }
  // What could not be judged changes nothing stored: the wait and the key stay as the last confirmed answer left them.
  const unknown = ready === null ? row : undefined;
  if (unknown !== undefined && cover === null) return unknown;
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
  // The page's order, so both name the same holder of a ticket that two projects list.
  return { ticketsOf: buildKeelTicketResolver(railOrder(items), 0, () => null), issueOf: ticketIndex(items), keys, items };
}

/** A lane may be stamped with either key of a moved ticket. */
export function ticketNames(board: Board, outside: readonly OutsideMember[]): Pick<ReadyWaitsInput, "issueOf" | "keyOf"> {
  const unheld = new Map(outside.flatMap(({ issueRef, identifier, planKey }) => [[planKey, issueRef], [identifier.toUpperCase(), issueRef]] as const));
  const names = new Map(outside.map(({ issueRef, identifier }) => [refKey(issueRef), identifier]));
  return { issueOf: (key) => board.issueOf(key) ?? unheld.get(key.toUpperCase()), keyOf: (issueRef) => board.keys.get(refKey(issueRef)) ?? names.get(refKey(issueRef)) };
}

/**
 * Whether each ticket in the project's plan, and each stored one, is still ready. False needs a confirmed reason: started,
 * finished, waiting for an event or an open task, or no longer in the plan.
 */
export function readinessOf(item: TrackedItem, evidence: Evidence, rows: readonly ReadyWaitRow[], board: Board, outside: OutsideEntries,
  { now, staleAfterMs, holderIsCurrent }: Readonly<{ now: number; staleAfterMs: number | null; holderIsCurrent: (item: TrackedItem) => boolean }>): PlanReadiness {
  const project = newestConfirmed(evidence.project);
  const keel = keelObservation(item, evidence);
  const entries = [{ item, evidence }, ...board.items.filter(({ item: tracked }) => tracked.itemId !== item.itemId && tracked.abandonment === null)];
  const blockerState = blockerStateReader(entries, (connectionId) => connectionId === item.projectRef.connectionId ? outside : new Map());
  // This project first, so a tie is its own; the others in the page's order, so both name the same holder.
  const newest = newestReads([entries[0]!, ...railOrder(entries.slice(1))]);
  const present = asNewestRead((newestConfirmed(evidence.membership)?.snapshot?.members ?? []).filter((member) => member.presence === "present"), newest);
  const listedElsewhere = (ref: string): boolean => newest.has(ref) && newest.get(ref)!.itemId !== item.itemId;
  const ticketsOfOwn = isCurrentRead(evidence.membership[0], now, staleAfterMs);
  const naming = planNaming(item, [{ item, evidence }, ...board.items], board.issueOf, outside);
  const ownPlanNames = naming.plans.find(({ itemId }) => itemId === item.itemId)!.names;
  const answered = outsideCategories(outside, now, staleAfterMs);
  // A plan may still name a moved ticket by the key its stored row has.
  const storedKeys = new Map(rows.map(({ issueRef, planKey }) => [refKey(issueRef), planKey]));
  // Tickets without a row need only a current ticket read, whatever the plan's read says.
  const unplannedRows = !ticketsOfOwn ? [] : unplannedRowsOf({ item, evidence, present: present.filter((member) => !listedElsewhere(refKey(member.issueRef))),
    outside, blockerState, holderIsCurrent, newest }, naming, storedKeys);
  const unplannedRefs = new Set(unplannedRows.map(({ issueRef }) => refKey(issueRef)));
  /**
   * A stored row with no judgement of its own. It ends when a current read shows the ticket started, finished or in another
   * project. A read without it says only that this project lacks it, which ends the row once no plan can name it here.
   */
  const leftOver = (row: ReadyWaitRow): Readiness => {
    const ref = refKey(row.issueRef);
    const category = newest.get(ref)?.member.category ?? answered.get(row.planKey.toUpperCase());
    // A plan may name it by the key it had or the one it has now.
    const keys = [row.planKey, board.keys.get(ref) ?? row.planKey];
    const namedNow = naming.isNamed(row.issueRef, keys);
    const over = category !== undefined && !NOT_STARTED.has(category) || listedElsewhere(ref) && !ownPlanNames(ref, keys)
      // A plan that now names a ticket without a row takes its wait over, or that plan's project would never be told.
      || (namedNow ? row.planKey === unplannedKey(row.planKey) : ticketsOfOwn && !naming.mayBeNamed);
    return { issueRef: row.issueRef, planKey: row.planKey, ready: over ? false : null };
  };
  const unjudged = (planVerdict: PlanReadiness["plan"]): PlanReadiness => ({ plan: planVerdict,
    readiness: [...unplannedRows, ...rows.filter(({ issueRef }) => !unplannedRefs.has(refKey(issueRef))).map(leftOver)] });
  if (keel === undefined) {
    const latest = evidence.project[0]?.latest;
    const current = latest?.outcome === "read" && (staleAfterMs === null || now - Date.parse(latest.readAt) <= staleAfterMs);
    const confirmed = current && !keelLinkUnreadable(item, project) && keelSourceOf(item, project) === null;
    return unjudged(confirmed && ticketsOfOwn && !naming.mayBeNamed ? "yes" : "readiness-not-confirmed");
  }
  const reads = planReads({ keel, membership: evidence.membership[0] ?? { outcome: "unread" }, now, staleAfterMs });
  if (reads.kind !== "current") return unjudged("readiness-not-confirmed");
  const listed = asNewestRead(reads.present, newest);
  const found = placeTickets(reads.keel, listed, board.ticketsOf(item));
  const placed = { outside: found.outside, tracked: new Map([...found.tracked].map(([key, holder]) =>
    [key, { ...holder, member: newest.get(refKey(holder.member.issueRef))?.member ?? holder.member }])) };
  const { planned, states } = planTaskStates(reads.keel, listed, placed, answered);
  const { verdictOf, isCurrent, memberOf, planTasksOf, planEventsOf, earlierUnreadOf, unheld } = ticketVerdicts({
    item, evidence, keel: reads.keel, present: listed, placed, planned, answered, outside, blockerState, holderIsCurrent, newest });
  const holdOf = (task: KeelTask): TaskHold | null => {
    const [firstTask] = planTasksOf(task);
    if (firstTask !== undefined) return firstTask;
    const [firstEvent] = planEventsOf(task);
    if (firstEvent !== undefined) return { event: firstEvent };
    return earlierUnreadOf(task) ? "not-read" : null;
  };
  const readyOf = (task: KeelTask): boolean | null => {
    const settled = isCurrent(task.ticket) && (planned.get(task.task)!.state === "finished" || states.get(task.task) === "in-flight");
    if (settled) return false;
    const verdict = verdictOf(task.ticket, task);
    return verdict.kind === "ready" ? true : verdict.kind === "held" ? false : null;
  };
  const inPlan = new Map(reads.keel.tasks.flatMap((task) => {
    const member = memberOf(task);
    return member === undefined ? [] : [[refKey(member.issueRef), { issueRef: member.issueRef, planKey: task.ticket!.toUpperCase(), ready: readyOf(task), inPlan: { task, hold: holdOf(task) } }] as const];
  }));
  const unknown = naming.mayBeNamed || reads.keel.tasks.some((task) => task.ticket !== null && memberOf(task) === undefined && readyOf(task) === null);
  const judged = new Set([...inPlan.keys(), ...unplannedRefs]);
  return { plan: unknown ? "readiness-not-confirmed" : "yes", outside: [...unheld.values()], readiness: [...inPlan.values(), ...unplannedRows,
    ...rows.filter(({ issueRef }) => !judged.has(refKey(issueRef))).map(leftOver)] };
}

type RowlessInput = Pick<Parameters<typeof ticketVerdicts>[0], "item" | "evidence" | "present" | "outside" | "blockerState" | "holderIsCurrent">
  & Readonly<{ newest: ReadonlyMap<string, NewestRead> }>;

/** The not-started tickets that no plan names, each with its verdict. */
function unplannedRowsOf(input: RowlessInput, naming: ReturnType<typeof planNaming>, storedKeys: ReadonlyMap<string, string>): Readiness[] {
  const { verdictOf } = ticketVerdicts({ ...input, keel: NO_PLAN, placed: { tracked: new Map(), outside: new Set() }, planned: new Map(), answered: new Map() });
  return input.present.flatMap((member) => {
    const storedKey = storedKeys.get(refKey(member.issueRef)) ?? member.identifier;
    if (!NOT_STARTED.has(member.category) || naming.isNamed(member.issueRef, [member.identifier, storedKey])) return [];
    const { kind } = verdictOf(member.identifier);
    const ready = kind === "held" ? false : kind === "ready" && !naming.mayBeNamed ? true : null;
    return [{ issueRef: member.issueRef, planKey: unplannedKey(member.identifier), ready, unplanned: true as const }];
  });
}

type KeelTask = StoredSnapshot<"keel">["tasks"][number];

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
  answer(item: TrackedItem, staleAfterMs: number | null, loaded?: (item: TrackedItem) => Evidence, outside?: (connectionId: string) => OutsideEntries): ReadyWaitsAnswer {
    if (item.abandonment !== null) return { waits: [], cannotTell: [], switchedOff: [], judged: "yes" };
    return readyWaits(this.#load(item, staleAfterMs, this.readFleet(), loaded, outside));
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
    outsideOf?: (connectionId: string) => OutsideEntries): ReadyWaitsInput {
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
      const current = isCurrentRead(read, now, staleAfterMs);
      holders.set(holder.itemId, current);
      return current;
    };
    const items = board.items.map(({ item: tracked, evidence }) => ({ item: tracked, evidence: { ...evidence,
      keel: loaded === undefined ? this.#planOf(tracked) : loaded(tracked).keel ?? [] } }));
    const { plan, readiness, outside = [] } = readinessOf(item, readsOf(item), rows, { ...board, items }, outsideEntries, { now, staleAfterMs, holderIsCurrent });
    return { rows, plan, readiness, fleet, ...ticketNames(board, outside), prReadsOf: (issueRef) => ticketPrReads(store, issueRef),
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
