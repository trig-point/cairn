import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { KEEL_NOT_FOUND, KEEL_REF_NOT_FOUND, scopeKey, type ExternalRef, type TrackedItem } from "@cairn/contract/tracked-work";
import type { TicketAskState } from "./operator-asks.ts";
import { keelFilePath } from "./tracked-work-github.ts";
import type { NoticeReceipts, NoticeTarget, ReportOutcome, ReportPrompts } from "./router/report-prompts.ts";
import { deriveAttention, type AssignmentClaim } from "./tracked-work-attention.ts";
import { claimsFromRoster, findOrchestrator, ROSTER_NOT_CURRENT, ticketIndex, type FleetReading, type OrchestratorReading } from "./tracked-work-owners.ts";
import { buildKeelTicketResolver, neglectWindows, outsideKeel, type ConnectionPolicy, type OutsideKeelMember } from "./tracked-work-page.ts";
import { newestReads, planResolver, ticketNaming, type ResolvePlan } from "./tracked-work-plan-reading.ts";
import { confirmedPrStatus, ticketPrReads } from "./tracked-work-pr-status.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import type { ReadyWaitsAnswer } from "./tracked-work-ready-view.ts";
import { storedRepositoryNames, type RepositoryNames } from "./repository-names.ts";
import { keelSourceOf, newestConfirmed, refKey, type IssueKey, type ItemEvidence } from "./tracked-work-state.ts";
import type { KeelNoticeRow, TrackedWorkStore } from "./tracked-work-store.ts";

/** Messages about tickets queued or being written at once; the rest wait for a later pass. */
const KEEL_NOTICES_IN_FLIGHT = 4;
/** Tickets named in one message; the others are only a number. */
const KEEL_NOTICE_NAMED_MAX = 3;
/** Linear's Low. It and no priority (0 or none) are never named. */
const LOW_PRIORITY = 4;
/** For a ticket that no tracked project lists, so that it can still be named, after Medium. */
const UNKNOWN_PRIORITY = 3.5;
const HOUR_MS = 60 * 60_000;
/** The shortest time between two notices to one listener: a crew, or the director about a crew. */
const KEEL_NOTICE_GAP_MS = HOUR_MS;
/** How long a ticket may be ready with nobody on it before its crew hears of it. */
const KEEL_NOTICE_FIRST_AFTER_MS = 6 * HOUR_MS;
/** How long after a notice that was (or may have been) typed the ticket is due again. */
const KEEL_NOTICE_AGAIN_AFTER_MS = 24 * HOUR_MS;
/** The most times one crew hears of one ticket. */
const KEEL_NOTICE_TIMES = 2;
/** Rounds that must find an orchestrator without a session before it counts as unreachable; one may only be starting. */
const SESSIONLESS_ROUNDS = 2;
const TITLE_MAX = 80;
const PROJECT_NAME_MAX = 120;
const ORCHESTRATOR_NAME_MAX = 80;
/** How long a plan may go without a good read before the director hears. */
const PLAN_UNREADABLE_AFTER_MS = 24 * HOUR_MS;
const PLAN_NOTICE_GAP_MS = HOUR_MS;
/** How long rounds must have seen a plan fail: a host that wakes without a network fails its first reads. */
const PLAN_SEEN_FAILING_MS = HOUR_MS;
const PLAN_NOTICE_NAMED_MAX = 10;
/** After a restart, machines reconnect and resend rosters; until then a missing orchestrator proves nothing. */
export const KEEL_NOTICE_STARTUP_GRACE_MS = 5 * 60_000;

export type KeelNoticeOptions = Readonly<{
  store: TrackedWorkStore;
  reports: Pick<ReportPrompts, "submitNotice">;
  fleet: () => FleetReading;
  director: Readonly<{
    /** The crews the director directs now, the only ones whose projects it is told about. */
    crews: () => readonly string[];
    /** The designated director's live pane, or undefined when there is none. */
    pane: () => NoticeTarget | undefined;
  }>;
  /** Without it, nothing is told about ready tickets. */
  ready?: Readonly<{
    /** Only "send" types a notice; "log", or no value, writes to the host's log what would be sent. */
    notices: "log" | "send" | undefined;
    answer: (item: TrackedItem, staleAfterMs: number | null) => ReadyWaitsAnswer;
    /** The open questions that name a ticket and those settled after `after`; undefined when they cannot be read. */
    asks: (after: string) => readonly TicketAskState[] | undefined;
  }>;
  now?: () => number;
  diagnostics?: (message: unknown) => void;
  staleAfterFor?: (connectionId: string, itemId?: string) => number | null;
}>;

export type KeelNoticeInput = Readonly<{
  item: TrackedItem;
  evidence: ItemEvidence;
  evaluatedAt: number;
  policy: ConnectionPolicy;
  refreshIntervalMs: number;
}>;

/** One evaluation round's fleet (read at most once) and claims (rebuilt only after a read lands), both only when an item has a ticket to announce, kept for the round. */
export type KeelNoticePass = { names?: RepositoryNames; fleet?: FleetReading | null; asks?: readonly TicketAskState[] | null; claims?: Readonly<{ stamp: number; claims: readonly AssignmentClaim[] }>;
  keelTickets?: Map<string, Readonly<{ stamp: number; resolve: ReturnType<typeof buildKeelTicketResolver> }>>;
  items?: Map<string, Readonly<{ stamp: number; items: Parameters<typeof buildKeelTicketResolver>[0] }>> };

/** A ready ticket a notice can name, with its row; one nobody was told of has a row that is not stored. */
type NoticeTicket = Readonly<{ row: KeelNoticeRow; key: string; title: string | null; priority: number | null }>;

/** One project's ready tickets of a round, waiting for the round's other projects. */
type Candidate = Readonly<{ input: KeelNoticeInput; projectName: string; tickets: readonly NoticeTicket[]; rows: readonly KeelNoticeRow[] }>;

/** A project's share of one message; `tickets` are those it names, or could. */
type Part = Readonly<{ candidate: Candidate; recipient: Recipient; tickets: readonly NoticeTicket[] }>;

/** One message, and whose hour it takes. */
type Message = Readonly<{ key: string; listener: string; parts: readonly Part[] }>;

/** A project whose plan could not be read, as the message names it. `since` is its last good read. */
type Unreadable = Readonly<{ reason: string; since: string; readFailedAt: string; projectName: string; plan: string | null }>;

type UnreadableDue = Readonly<{ input: KeelNoticeInput; failure: Unreadable; row: KeelNoticeRow }>;

/** A project's orchestrator. `named` marks the one stored for the project; otherwise it is the one its lanes have now. */
type Crew = Readonly<{ name: string; named: boolean }>;

/** Who hears. The director hears about `of`: the crew that was told, or null when no crew can be reached. */
type Audience = Readonly<{ to: "crew"; crew: Crew }> | Readonly<{ to: "director"; of: Crew | null }>;

/** Where a notice goes now; only a directed project may send one to the director. */
type Recipient = Readonly<{ target: NoticeTarget; audience: Audience; why?: string }>;

/** The project's orchestrator, without a target while it has no session, or the reason there is none to write to. */
type CrewReading = Readonly<{ crew: Crew; target: NoticeTarget | undefined }> | Readonly<{ crew: null; missed: string }>;

/** The crew has heard nothing yet. Only a stored name starts the count again: the lanes' orchestrator can change back and forth. */
const newTo = (row: KeelNoticeRow, { name, named }: Crew): boolean => row.crew === null || (named && row.crew !== name);

const past = (at: string | null, wait: number, now: number): boolean => at === null || now - Date.parse(at) >= wait;

/** When a copy that may have been typed is due again, by `floorKey`. */
type CopyFloors = ReadonlyMap<string, number>;

const floorKey = ({ kind, issueId, outsideSince }: KeelNoticeRow): string => kind === "ready" ? JSON.stringify([issueId, outsideSince]) : issueId;

/** Both rows are about the same wait. */
const sameSubject = (left: KeelNoticeRow, right: KeelNoticeRow): boolean =>
  left.issueId === right.issueId && left.kind === right.kind && (left.kind === undefined || left.outsideSince === right.outsideSince);

/** The director hears once: a day after any crew was told, or at once of a never-told ticket whose crew cannot be reached. */
function isDue(row: KeelNoticeRow, audience: Audience, now: number, copyFloors?: CopyFloors): boolean {
  const dayOver = past(row.lastNoticeAt, KEEL_NOTICE_AGAIN_AFTER_MS, now);
  if (audience.to === "crew") return newTo(row, audience.crew) ? past(row.outsideSince, KEEL_NOTICE_FIRST_AFTER_MS, now) : row.toldTimes < KEEL_NOTICE_TIMES && dayOver;
  if (row.directorToldAt !== null || (audience.of !== null && (row.toldTimes === 0 || newTo(row, audience.of)))) return false;
  if (now < (copyFloors?.get(floorKey(row)) ?? -Infinity)) return false;
  // The crew's last notice came a day after its first, so a copy refused in that round does not wait another day.
  return dayOver || row.toldTimes >= KEEL_NOTICE_TIMES;
}

function dueTickets({ tickets }: Candidate, audience: Audience, now: number, copyFloors?: CopyFloors): readonly NoticeTicket[] {
  return tickets.filter(({ row }) => isDue(row, audience, now, copyFloors));
}

/** By priority, then the longest wait, then key: the order tickets are picked and written in. */
const byUrgency = (left: NoticeTicket, right: NoticeTicket): number => left.priority! - right.priority!
  || Date.parse(left.row.outsideSince) - Date.parse(right.row.outsideSince) || left.key.localeCompare(right.key, "en", { numeric: true });

/** A ticket with Low or no priority is never named. */
function namedOf(parts: readonly Part[]): ReadonlySet<NoticeTicket> {
  const nameable = parts.flatMap(({ tickets }) => tickets).filter(({ priority }) => priority !== null && priority > 0 && priority < LOW_PRIORITY);
  return new Set(nameable.sort(byUrgency).slice(0, KEEL_NOTICE_NAMED_MAX));
}

const presentMembers = (membership: ItemEvidence["membership"]) => new Map((newestConfirmed(membership)?.snapshot?.members ?? [])
  .flatMap((member) => member.presence === "present" ? [[refKey(member.issueRef), member] as const] : []));

const hasMergedPullRequest = (store: TrackedWorkStore, issueRef: ExternalRef): boolean =>
  ticketPrReads(store, issueRef).confirmed?.pullRequests.some(({ row }) => confirmedPrStatus(row)?.snapshot.state === "merged") === true;

type NoticeRows = Pick<TrackedWorkStore, "keelNotices" | "saveKeelNotices" | "noticeToldAt" | "saveNoticeToldAt">;

/** What a log-only notifier would have stored; a restart forgets it. */
function memoryRows(): NoticeRows {
  const items = new Map<string, readonly KeelNoticeRow[]>();
  const hours = new Map<string, string>();
  return {
    noticeToldAt: (listener) => hours.get(listener),
    saveNoticeToldAt: (listener, at) => {
      hours.set(listener, at);
      return { kind: "saved" };
    },
    keelNotices: (itemId) => items.get(itemId) ?? [],
    saveKeelNotices: (itemId, kept, gone = []) => {
      const replaced = new Set([...gone, ...kept.map(({ issueId }) => issueId)]);
      items.set(itemId, [...(items.get(itemId) ?? []).filter(({ issueId }) => !replaced.has(issueId)), ...kept]);
      return { kind: "saved" };
    },
  };
}

/**
 * The failed reads that keep a plan from being read, the longest unread first; none when none failed. An old good read
 * alone is none, since a host that slept has only old ones. Only a good project read without a link means no plan.
 */
function unreadablePlan(item: TrackedItem, evidence: ItemEvidence): readonly Unreadable[] {
  const projectRow = evidence.project[0];
  // A project that is not found any more, or whose read fails, keeps the plan of its last good read.
  const good = projectRow !== undefined && "latest" in projectRow ? projectRow.lastGood?.snapshot : undefined;
  const source = item.keelSource ?? good?.keelSource ?? null;
  const linkUnreadable = item.keelSource == null && good?.keelLinkUnreadable === true;
  if (source === null && good !== undefined && !linkUnreadable) return [];
  const keel = source === null ? undefined : evidence.keel?.find((row) => scopeKey(row.scope) === scopeKey({ role: "keel", ...source }));
  if (keel !== undefined && "latest" in keel && (keel.latest.failure === KEEL_NOT_FOUND || keel.latest.failure === KEEL_REF_NOT_FOUND) && keel.lastGood === null) return [];
  const anyPlanRead = (evidence.keel ?? []).flatMap((row) => "lastGood" in row && row.lastGood !== null ? [row.lastGood.readAt] : []).sort().at(-1);
  const projectName = good?.name ?? item.words;
  const plan = source === null ? null : `${source.repository} ${keelFilePath(source)}${source.ref === undefined ? "" : ` on ${source.ref}`}`;
  const failed = (reason: string, lastGood: string | undefined, readFailedAt: string): Unreadable =>
    ({ reason, since: lastGood ?? item.registeredAt, readFailedAt, projectName, plan });
  const link = linkUnreadable && projectRow !== undefined && "latest" in projectRow ? [failed("Keel link is not an OpenSpec change on GitHub", anyPlanRead, projectRow.latest.readAt)] : [];
  // The words are the page's, which only the web app holds.
  const reads = [["Keel", keel], ["Issue list", evidence.membership[0]], ["Project", projectRow]] as const;
  return [...link, ...reads.flatMap(([words, row]) => {
    if (row === undefined || !("latest" in row) || row.latest.outcome === "read") return [];
    const reason = row.latest.outcome === "absent" ? "not found" : "not read";
    return [failed(`${words} ${reason}${row.latest.failure === null ? "" : `: ${row.latest.failure}`}`, // Another plan's read stands in for the plan's own only: it would start the day of the other reads again each round.
      row.lastGood?.readAt ?? (words === "Keel" ? anyPlanRead : undefined), row.latest.readAt)];
  })].sort((left, right) => Date.parse(left.since) - Date.parse(right.since));
}

/** When the director was last told, or may have been, that the project's plan could not be read. */
const planToldAt = (row: KeelNoticeRow): string => row.directorToldAt ?? row.lastNoticeAt!;

/** Once for each failure: a good read after the telling makes the next one new. */
function planDue(row: KeelNoticeRow | undefined, since: string, now: number): boolean {
  if (row === undefined || Date.parse(since) > Date.parse(planToldAt(row))) return true;
  return row.directorToldAt === null && past(row.lastNoticeAt, KEEL_NOTICE_AGAIN_AFTER_MS, now);
}

function unreadableText(due: readonly UnreadableDue[]): string {
  const named = due.slice(0, PLAN_NOTICE_NAMED_MAX);
  const groups = [...Map.groupBy(named, ({ failure }) => failure.reason)].map(([reason, projects]) => `${reason}, for ${projects
    .map(({ failure: { projectName, plan } }) => `${bounded(projectName, PROJECT_NAME_MAX)}${plan === null ? "" : ` (${plan})`}`).join(", ")}.`);
  const more = due.length - named.length;
  return `Automated notice: ${PRODUCT_NAME} could not read the plan of ${due.length} ${due.length === 1 ? "project" : "projects"} for a day. ${groups.join(" ")}`
    + (more > 0 ? ` ${more} more ${more === 1 ? "is" : "are"} named in a later notice.` : "");
}

/**
 * The row after a notice that was typed, or may have been: only a typed one counts as told. The director's, stored only when typed, leaves the crew's day alone.
 * A plan row (no ticket, `outsideSince` the last good read) is the director's alone and holds either time.
 */
function noticed(row: KeelNoticeRow, audience: Audience, at: string, typed: boolean): KeelNoticeRow {
  // Only a plan row is stored for a director's notice that may not have been typed.
  if (audience.to === "director") return typed ? { ...row, directorToldAt: at } : { ...row, lastNoticeAt: at };
  return { ...row, lastNoticeAt: at, crew: audience.crew.name, toldTimes: (newTo(row, audience.crew) ? 0 : row.toldTimes) + (typed ? 1 : 0) };
}

function sendKeelNotice(reports: KeelNoticeOptions["reports"], target: NoticeTarget, text: string, receipts: NoticeReceipts): void {
  reports.submitNotice(target, text, receipts, "orchestrators");
}

/**
 * Tells a crew about the ready tickets of its projects that nobody is on, in one message: the orchestrator
 * the operator named, else the one its lanes have. A crew hears of a ticket twice, a day apart.
 * The director hears once, only about a crew it directs: a day after the crew, or at once when no crew can be reached.
 */
export class KeelNotices {
  readonly #options: KeelNoticeOptions;
  readonly #now: () => number;
  readonly #diagnostics: (message: unknown) => void;
  readonly #startedAt: number;
  readonly #neglect = neglectWindows();
  /** The notices of each project that are queued or being written. */
  readonly #pending = new Map<string, number>();
  /** The messages that are queued or being written, one per crew and recipient. */
  readonly #waiting = new Set<string>();
  /** By listener, beside the stored time, so that the hour holds when the store cannot be written. */
  readonly #toldAt = new Map<string, string>();
  readonly #candidates = new WeakMap<KeelNoticePass, Candidate[]>();
  /** Projects whose tickets could not be read, logged once until they can. */
  readonly #unread = new Set<string>();
  /** The judged rounds in a row that found a project's orchestrator without a session. A restart counts again. */
  readonly #sessionless = new Map<string, Readonly<{ name: string; rounds: number }>>();
  /** By project; a restart forgets them. */
  readonly #copyFloors = new Map<string, CopyFloors>();
  readonly #itemFloors = new Map<string, number>();
  readonly #targetFloors = new Map<string, number>();
  /** By project, when a round first saw its plan failing; a restart starts that wait again. */
  readonly #planFailingSince = new Map<string, number>();
  /** One message about unreadable plans at a time, and none before the floor. */
  #planPending = false;
  #planFloor = -Infinity;
  readonly #rows: NoticeRows;
  /** Writes only to the log. */
  readonly #logOnly: boolean;
  /** With the setting "log", the notifier of the ready tickets; apart, so that nothing it would say is stored. */
  readonly #readyLog: KeelNotices | undefined;
  #stopped = false;

  constructor(options: KeelNoticeOptions, logOnly = false) {
    this.#options = options;
    this.#logOnly = logOnly;
    this.#rows = logOnly ? memoryRows() : options.store;
    this.#readyLog = !logOnly && options.ready !== undefined && options.ready.notices !== "send" ? new KeelNotices(options, true) : undefined;
    this.#now = options.now ?? Date.now;
    this.#diagnostics = options.diagnostics ?? (() => {});
    this.#startedAt = this.#now();
  }

  pass(): KeelNoticePass {
    return {};
  }

  /** After this returns, no notice is sent and no record is written, even by a receipt that arrives later. */
  stop(): void {
    this.#stopped = true;
  }

  evaluate(input: KeelNoticeInput, pass: KeelNoticePass = this.pass()): void {
    if (this.#stopped || input.item.abandonment !== null) return;
    this.#evaluate(input, pass);
    this.#readyLog?.evaluate(input, pass);
  }

  /** Once a round, after every project was evaluated: one message per crew. */
  tellTickets(pass: KeelNoticePass): void {
    if (this.#stopped) return;
    this.#tellTickets(pass);
    this.#readyLog?.tellTickets(pass);
  }

  /** Once a round, with every project: one message to the director about the plans that could not be read for a day. */
  tellUnreadable(inputs: readonly KeelNoticeInput[], pass: KeelNoticePass): void {
    const now = this.#now();
    if (this.#stopped || now - this.#startedAt < KEEL_NOTICE_STARTUP_GRACE_MS) return;
    const due: UnreadableDue[] = [];
    for (const input of inputs) {
      const { item: { itemId, abandonment }, evidence } = input;
      const stored = this.#rows.keelNotices(itemId).find(({ kind }) => kind === "plan");
      const failures = abandonment === null ? unreadablePlan(input.item, evidence) : [];
      if (failures.length === 0) {
        this.#planFailingSince.delete(itemId);
        if (stored !== undefined && abandonment === null) this.#rows.saveKeelNotices(itemId, [], [stored.issueId]);
        continue;
      }
      const seenSince = this.#planFailingSince.get(itemId) ?? now;
      this.#planFailingSince.set(itemId, seenSince);
      // Each read on its own: it failed a day after its last good one, and an hour after the failing was first seen.
      const failure = failures.find(({ readFailedAt, since }) => Date.parse(readFailedAt) - Date.parse(since) >= PLAN_UNREADABLE_AFTER_MS
        && Date.parse(readFailedAt) - seenSince >= PLAN_SEEN_FAILING_MS);
      if (failure === undefined) continue;
      if (!planDue(stored, failure.since, now) || !this.#directedPlan(input, pass)) continue;
      due.push({ input, failure, row: { kind: "plan", issueId: "", outsideSince: failure.since, crew: null, toldTimes: 0, directorToldAt: null, lastNoticeAt: null } });
    }
    if (due.length === 0 || this.#planPending || now < this.#planFloor) return;
    const target = this.#directorPane();
    if (target === undefined || (this.#targetFloors.get(targetKey(target)) ?? -Infinity) > now) return;
    this.#sendUnreadable(target, due);
  }

  /** False also while the project's crew cannot be told, so the message waits. */
  #directedPlan(input: KeelNoticeInput, pass: KeelNoticePass): boolean {
    const { item, evidence } = input;
    if (item.orchestratorName !== undefined) return this.#directed(item, evidence, null, pass);
    const reading = this.#crewOf(input, pass);
    return reading !== undefined && this.#directed(item, evidence, reading.crew, pass);
  }

  /** False when a named project's plan or its crew is no longer what the waiting message says. */
  #planStillUnreadable({ input, failure }: UnreadableDue): boolean {
    const item = this.#options.store.item(input.item.itemId);
    if (item === undefined || item.abandonment !== null) return false;
    const now = { ...input, item, evidence: loadItemEvidence(this.#options.store, item), evaluatedAt: Math.max(input.evaluatedAt, this.#now()) };
    const unchanged = unreadablePlan(item, now.evidence).some(({ since, reason, plan }) => since === failure.since && reason === failure.reason && plan === failure.plan);
    return unchanged && this.#directedPlan(now, this.pass());
  }

  #sendUnreadable(target: NoticeTarget, due: readonly UnreadableDue[]): void {
    const named = due.slice(0, PLAN_NOTICE_NAMED_MAX);
    const record = (typed: boolean) => {
      for (const { input, row } of named) this.#record(input.item.itemId, { to: "director", of: null }, [{ row }], typed);
    };
    let withdrawn = false;
    this.#planPending = true;
    sendKeelNotice(this.#options.reports, target, unreadableText(due), {
      wanted: () => {
        const pane = this.#directorPane();
        withdrawn = pane === undefined || targetKey(pane) !== targetKey(target) || !named.every((entry) => this.#planStillUnreadable(entry));
        return !withdrawn;
      },
      written: this.#guarded(() => record(true)),
      settled: this.#guarded((outcome: ReportOutcome) => {
        this.#planPending = false;
        if (outcome === "written" || withdrawn) return;
        const floor = this.#now() + named[0]!.input.refreshIntervalMs;
        this.#planFloor = Math.max(floor, this.#planFloor);
        this.#targetFloors.set(targetKey(target), Math.max(floor, this.#targetFloors.get(targetKey(target)) ?? floor));
        if (outcome === "possibly-written") record(false);
      }),
    });
  }

  #evaluate(input: KeelNoticeInput, pass: KeelNoticePass): void {
    const { item, evidence, evaluatedAt, policy } = input;
    const outside = outsideKeel(item, evidence, this.#resolverFor(input, pass), evaluatedAt, policy.staleAfterMs, () => this.#namedElsewhere(input, pass));
    if (outside.kind === "unconfirmed") return this.#noteUnread(input, true);
    const rows = this.#reconcile(item.itemId, outside.kind === "confirmed" && !this.#logOnly ? [...outside.members, ...outside.blockers] : []);
    if (rows === undefined || !this.#mayStart(item.itemId, evaluatedAt)) return;
    const { tickets, judged } = this.#readyTickets(input, pass, rows);
    this.#noteUnread(input, !judged);
    const projectName = outside.kind === "confirmed" ? outside.projectName : newestConfirmed(evidence.project)?.snapshot?.name ?? item.words;
    const collected = this.#candidates.get(pass) ?? [];
    this.#candidates.set(pass, [...collected, { input, projectName, tickets, rows }]);
  }

  /** Only the notifier that would tell of the tickets says so, so a silent crew is not taken for one with nothing to hear. */
  #noteUnread({ item: { itemId }, evaluatedAt }: KeelNoticeInput, unread: boolean): void {
    // Lanes and reads are not all back right after a start.
    if (this.#options.ready === undefined || this.#readyLog !== undefined || evaluatedAt - this.#startedAt < KEEL_NOTICE_STARTUP_GRACE_MS) return;
    if (!unread) this.#unread.delete(itemId);
    else if (!this.#unread.has(itemId)) {
      this.#unread.add(itemId);
      this.#diagnostics(`Tracked work: the tickets of ${itemId} could not all be judged, so a notice may not name them.`);
    }
  }

  #dueFor(candidate: Candidate, audience: Audience): readonly NoticeTicket[] {
    return dueTickets(candidate, audience, candidate.input.evaluatedAt, this.#copyFloors.get(candidate.input.item.itemId));
  }

  /** Whether anyone could be told of one of the project's tickets, before the fleet says who. */
  #anyDue(candidate: Candidate): boolean {
    const { orchestratorName } = candidate.input.item;
    const crews = this.#directedCrews();
    const mayCopy = orchestratorName === undefined ? crews.length > 0 : crews.includes(orchestratorName);
    const anyone: readonly Audience[] = [...(mayCopy ? [{ to: "director", of: null } as const] : []), { to: "crew", crew: { name: orchestratorName ?? "", named: orchestratorName !== undefined } }];
    return anyone.some((audience) => this.#dueFor(candidate, audience).length > 0);
  }

  #tellTickets(pass: KeelNoticePass): void {
    const candidates = this.#candidates.get(pass) ?? [];
    this.#candidates.delete(pass);
    // The fleet is read only when a ticket is due for someone it could name.
    const due = candidates.some((candidate) => candidate.tickets.length > 0 && this.#anyDue(candidate));
    // All are built from the same rows before any is sent, so a crew's message and the director's copy go together.
    const ready = this.#messages(pass, candidates, due).flatMap((message) => {
      const named = namedOf(message.parts);
      if (named.size === 0) return [];
      const waiting = message.parts.reduce((total, { candidate }) => total + candidate.tickets.length, 0);
      const parts = message.parts.map((part) => ({ ...part, tickets: part.tickets.filter((ticket) => named.has(ticket)) })).filter(({ tickets }) => tickets.length > 0);
      return [{ message: { ...message, parts }, text: messageText(parts, waiting - named.size) }];
    });
    for (const { message, text } of ready) {
      if (this.#waiting.size >= KEEL_NOTICES_IN_FLIGHT) return;
      // Asked at each send: an earlier one of this round may have taken the listener's hour.
      if (!this.#waiting.has(message.listener) && this.#hourOver(message.listener, message.parts[0]!.candidate.input.evaluatedAt)) this.#send(message, text);
    }
  }

  #hourOver(listener: string, now: number): boolean {
    return [this.#toldAt.get(listener), this.#rows.noticeToldAt(listener)].every((at) => past(at ?? null, KEEL_NOTICE_GAP_MS, now));
  }

  #saveToldAt(listener: string): void {
    const at = new Date(this.#now()).toISOString();
    this.#toldAt.set(listener, at);
    try {
      if (this.#rows.saveNoticeToldAt(listener, at).kind === "busy") this.#diagnostics("Tracked work: the time of a ticket notice was not stored: the store was busy.");
    } catch (error) {
      this.#diagnostics(`Tracked work: the time of a ticket notice was not stored: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** One per recipient and crew, over all the crew's projects, with every ticket due there. */
  #messages(pass: KeelNoticePass, candidates: readonly Candidate[], due: boolean): readonly Message[] {
    const messages = new Map<string, { key: string; listener: string; parts: Part[] }>();
    for (const candidate of candidates) {
      const { item: { itemId }, evaluatedAt } = candidate.input;
      // A count that has begun is kept up with nothing to send, so a session that came back ends it.
      if (!(due && candidate.tickets.length > 0) && !this.#sessionless.has(itemId)) continue;
      const reading = this.#crewOf(candidate.input, pass);
      if (reading === undefined) continue;
      this.#countSessionless(itemId, reading);
      if (!due || candidate.tickets.length === 0) continue;
      const crewName = reading.crew?.name ?? candidate.input.item.orchestratorName ?? "";
      for (const recipient of this.#recipients(candidate.input, pass, reading) ?? []) {
        if ((this.#targetFloors.get(targetKey(recipient.target)) ?? -Infinity) > evaluatedAt) continue;
        const listener = JSON.stringify([recipient.audience.to, crewName]);
        const key = JSON.stringify([listener, targetKey(recipient.target), recipient.why ?? ""]);
        const message = messages.get(key) ?? { key, listener, parts: [] };
        messages.set(key, message);
        message.parts.push({ candidate, recipient, tickets: this.#dueFor(candidate, recipient.audience) });
      }
    }
    return [...messages.values()];
  }

  /**
   * The project's tickets that a notice may name as ready: six hours with nobody on them, no open question, and six hours since the last answer.
   * `judged` is false when a ticket may wait that could not be judged, which is not the same as none.
   */
  #readyTickets({ item, evidence, evaluatedAt, policy }: KeelNoticeInput, pass: KeelNoticePass, rows: readonly KeelNoticeRow[]): Readonly<{ tickets: readonly NoticeTicket[]; judged: boolean }> {
    const { store, ready } = this.#options;
    if (ready === undefined || this.#readyLog !== undefined) return { tickets: [], judged: true };
    const answer = this.#read("ready tickets", () => ready.answer(item, policy.staleAfterMs));
    if (answer === null) return { tickets: [], judged: false };
    const judged = answer.cannotTell.length === 0 && (answer.judged === "yes" || answer.judged === "no-plan");
    if (!answer.waits.some(({ since }) => past(since, KEEL_NOTICE_FIRST_AFTER_MS, evaluatedAt))) return { tickets: [], judged };
    if (pass.asks === undefined) pass.asks = this.#read("ready ticket questions", () => ready.asks(new Date(evaluatedAt - KEEL_NOTICE_FIRST_AFTER_MS).toISOString()) ?? unreadableAsks());
    const { asks } = pass;
    if (asks === null) return { tickets: [], judged: false };
    const members = presentMembers(evidence.membership);
    const { connectionId } = item.projectRef;
    const entries = this.#connectionItems({ item, evidence }, pass);
    const answered = this.#options.store.outsideTickets(connectionId);
    const naming = ticketNaming(entries, connectionId, answered, { now: evaluatedAt, staleAfterMs: policy.staleAfterMs, hasTeam: () => true });
    // A ticket can be listed in another project, or under a newer key than this one's list has.
    const newest = newestReads(entries, item.itemId);
    // Rows from when tickets outside the plan were told: the count carries over, so nobody hears a ticket from the start again.
    const outsideRows = [...rows, ...this.#logOnly ? store.keelNotices(item.itemId) : []].filter(({ kind }) => kind === undefined);
    const tickets = answer.waits.flatMap(({ issueRef, planKey, since }) => {
      const member = members.get(refKey(issueRef));
      // While a ticket moves to another team, the plan can still name its old key.
      const key = member?.identifier ?? naming.memberKeyOf(issueRef)
        ?? [...answered.values()].find(({ answer }) => answer?.ticket?.issueId === issueRef.externalId)?.answer?.ticket?.key ?? planKey;
      // A question may have been asked under any name of the ticket.
      const settled = asks.filter(({ ticket }) => naming.isNameOf(issueRef, ticket) || ticket.toUpperCase() === planKey.toUpperCase()).map(({ settledAt }) => settledAt === null ? Infinity : Date.parse(settledAt));
      const owedFrom = Math.max(Date.parse(since), ...settled) + KEEL_NOTICE_FIRST_AFTER_MS;
      if (evaluatedAt < owedFrom || (member === undefined && this.#toldElsewhere(item, issueRef)) || hasMergedPullRequest(store, issueRef)) return [];
      const fresh: KeelNoticeRow = { kind: "ready", issueId: issueRef.externalId, outsideSince: since, crew: null, toldTimes: 0, directorToldAt: null, lastNoticeAt: null };
      const outsideRow = outsideRows.find(({ issueId }) => issueId === issueRef.externalId);
      // An old count belongs to the wait it was told in; a wait that began after the last notice starts from zero.
      const toldInWait = [outsideRow?.lastNoticeAt, outsideRow?.directorToldAt].some((at) => at != null && Date.parse(since) <= Date.parse(at));
      const row = rows.find((stored) => sameSubject(stored, fresh)) ?? (toldInWait ? { ...outsideRow!, kind: "ready" as const, outsideSince: since } : fresh);
      const listed = member ?? newest.get(refKey(issueRef))?.member;
      return [{ row, key, title: listed?.title ?? null, priority: listed === undefined ? UNKNOWN_PRIORITY : listed.priorityRank }];
    });
    return { tickets, judged };
  }

  /** For a ticket of another project: whether that project has it waiting too, or one tracked before `item`. Only one of them tells of it. */
  #toldElsewhere(item: TrackedItem, issueRef: ExternalRef): boolean {
    const { store } = this.#options;
    const order = ({ registeredAt, itemId }: TrackedItem) => `${registeredAt} ${itemId}`;
    return store.listItems().some((other) => other.abandonment === null
      && store.readyWaits(other.itemId).some((wait) => wait.since !== null && refKey(wait.issueRef) === refKey(issueRef))
      && (order(other) < order(item) || presentMembers(store.listObservations("membership", other.projectRef)).has(refKey(issueRef))));
  }

  /** The connection's tracked projects, read once per pass until a membership read is stored. */
  #connectionItems({ item: owner, evidence }: Pick<KeelNoticeInput, "item" | "evidence">, pass: KeelNoticePass) {
    const { connectionId } = owner.projectRef;
    const { store } = this.#options;
    const stamp = store.membershipStamp();
    const cache = (pass.items ??= new Map());
    const cached = cache.get(connectionId);
    if (cached?.stamp === stamp) return cached.items;
    const items = store.listItems().filter(({ projectRef }) => projectRef.connectionId === connectionId).map((item) => ({
      item, evidence: item.itemId === owner.itemId ? evidence : {
        project: store.listObservations("project", item.projectRef),
        membership: store.listObservations("membership", item.projectRef),
        keel: store.listObservations("keel", item.projectRef),
      },
    }));
    cache.set(connectionId, { stamp, items });
    return items;
  }

  /**
   * Plan names are resolved against every tracked ticket of the connection, as the page does. A plan that names only the
   * project's own present keys needs none of the other projects, so they aren't read for it.
   */
  #resolverFor(input: KeelNoticeInput, pass: KeelNoticePass): ResolvePlan {
    return (snapshot, listed) => {
      const own = new Set((listed ?? []).map(({ identifier }) => identifier.toUpperCase()));
      const entries = snapshot.tasks.every(({ ticket }) => ticket === null || own.has(ticket.toUpperCase())) ? [input] : this.#connectionItems(input, pass);
      return planResolver(entries, (id) => this.#options.store.outsideTickets(id))(input.item)(snapshot, listed);
    };
  }

  /** A fresh membership can change which tickets another keel names for the owner. */
  #namedElsewhere(input: KeelNoticeInput, pass: KeelNoticePass): ReadonlySet<IssueKey> {
    const { item: owner, evaluatedAt, policy } = input;
    const { connectionId } = owner.projectRef;
    const stamp = this.#options.store.membershipStamp();
    const cache = (pass.keelTickets ??= new Map());
    const cached = cache.get(connectionId);
    if (cached?.stamp === stamp) return cached.resolve(owner).namedElsewhere;
    const resolve = buildKeelTicketResolver(this.#connectionItems(input, pass), evaluatedAt,
      (id, itemId) => this.#options.staleAfterFor === undefined ? policy.staleAfterMs : this.#options.staleAfterFor(id, itemId), (id) => this.#options.store.outsideTickets(id));
    cache.set(connectionId, { stamp, resolve });
    return resolve(owner).namedElsewhere;
  }

  #reconcile(itemId: string, members: readonly OutsideKeelMember[]): readonly KeelNoticeRow[] | undefined {
    const { store } = this.#options;
    const stored = this.#rows.keelNotices(itemId);
    const outside = new Set(members.map(({ issueRef }) => issueRef.externalId));
    const waits = new Map(stored.some(({ kind }) => kind !== "plan") ? store.readyWaits(itemId).map((wait) => [wait.issueRef.externalId, wait]) : []);
    const kept = stored.filter(({ kind, issueId, outsideSince }) => {
      const wait = waits.get(issueId);
      if (kind === "plan") return true;
      return kind === "ready" ? wait?.since === outsideSince : outside.has(issueId) || wait?.cover === null;
    });
    if (kept.length === stored.length) return stored;
    const saved = this.#rows.saveKeelNotices(itemId, [], stored.filter((row) => !kept.includes(row)).map(({ issueId }) => issueId));
    if (saved.kind === "busy") this.#diagnostics(`Tracked work: old notice records of ${itemId} were not dropped: the store was busy.`);
    return saved.kind === "saved" ? kept : undefined;
  }

  /** One round's notices per item at a time. */
  #mayStart(itemId: string, at: number): boolean {
    return !this.#pending.has(itemId) && (this.#itemFloors.get(itemId) ?? -Infinity) <= at;
  }

  /** The project's orchestrator as the board names it, or why a current roster shows none. Undefined means it cannot be determined yet. */
  #crewOf(input: KeelNoticeInput, pass: KeelNoticePass): CrewReading | undefined {
    if (input.evaluatedAt - this.#startedAt < KEEL_NOTICE_STARTUP_GRACE_MS) return undefined;
    const fleet = this.#fleetOf(pass);
    if (fleet === null) return undefined;
    const result = projectCrewOf(input, this.#neglect, fleet, () => this.#claimsOf(pass, fleet));
    switch (result.kind) {
      case "running": return { crew: { name: result.name, named: result.named }, target: result.target };
      case "unreachable": return { crew: null, missed: missedText(result.name, result.reason) };
      case "none": return { crew: null, missed: " No orchestrator could be reached." };
      case "unknown": return undefined;
    }
  }

  /** Called once in each round that could judge the project; any other round leaves the count as it was. */
  #countSessionless(itemId: string, reading: CrewReading): void {
    if (reading.crew === null || reading.target !== undefined) this.#sessionless.delete(itemId);
    else this.#sessionless.set(itemId, { name: reading.crew.name, rounds: this.#sessionlessRounds(itemId, reading.crew) + 1 });
  }

  #sessionlessRounds(itemId: string, { name }: Crew): number {
    const counted = this.#sessionless.get(itemId);
    return counted?.name === name ? counted.rounds : 0;
  }

  /** The crew that can be reached and the director's copy, or the director alone; `why` ends the director's notice. Undefined means it cannot be determined yet. */
  #recipients({ item, evidence }: KeelNoticeInput, pass: KeelNoticePass, reading: CrewReading): readonly Recipient[] | undefined {
    const directed = this.#directed(item, evidence, reading.crew, pass);
    if (reading.crew !== null && reading.target !== undefined) {
      const { crew, target } = reading;
      const director = directed ? this.#directorPane() : undefined;
      const copy: readonly Recipient[] = director === undefined ? [] : [{ target: director, audience: { to: "director", of: crew }, why: copyText(crew.name) }];
      return [{ target, audience: { to: "crew", crew } }, ...copy];
    }
    if (reading.crew !== null && this.#sessionlessRounds(item.itemId, reading.crew) < SESSIONLESS_ROUNDS) return undefined;
    if (!directed) return [];
    // With no machine that reports lanes, nothing shows that the crew is gone.
    const director = this.#fleetOf(pass)?.stamping.size === 0 ? undefined : this.#directorPane();
    return director === undefined ? undefined
      : [{ target: director, audience: { to: "director", of: null }, why: reading.crew === null ? reading.missed : missedText(reading.crew.name, "no-session") }];
  }

  #directedCrews(): readonly string[] {
    return this.#read("directed crews", this.#options.director.crews) ?? [];
  }

  /** The stored orchestrator decides, else the one its lanes have; with neither, a plan repository shared with a directed orchestrator's project does. */
  #directed(item: TrackedItem, evidence: ItemEvidence, crew: Crew | null, pass: KeelNoticePass): boolean {
    return directedProject(this.#options.store, item, evidence, crew?.name, this.#directedCrews(), pass);
  }

  #directorPane(): NoticeTarget | undefined {
    return this.#read("director", () => this.#options.director.pane()) ?? undefined;
  }

  #fleetOf(pass: KeelNoticePass): FleetReading | null {
    if (pass.fleet === undefined) pass.fleet = this.#read("fleet", () => this.#options.fleet());
    return pass.fleet;
  }

  /** Rebuilt when a project or membership read lands during the round, so a ticket brought in by that read names its lane. */
  #claimsOf(pass: KeelNoticePass, fleet: FleetReading): readonly AssignmentClaim[] {
    const { store } = this.#options;
    const stamp = store.membershipStamp();
    if (pass.claims?.stamp !== stamp) {
      const issueOf = ticketIndex(store.listItems().map((item) => ({ item, evidence: loadItemEvidence(store, item) })));
      pass.claims = { stamp, claims: claimsFromRoster(fleet.roster, fleet.stamping, issueOf) };
    }
    return pass.claims.claims;
  }

  /** A reader that throws counts as no answer, so the notice waits rather than picking another recipient. */
  #read<Value>(name: string, reader: () => Value): Value | null {
    try {
      return reader();
    } catch (error) {
      this.#diagnostics(`Tracked work: keel notice ${name} read failed: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }

  /** False when a waiting notice names a ticket not confirmed as unchanged, or certainly should not go to its pane now. */
  #stillFor(input: KeelNoticeInput, queued: Recipient, named: readonly NoticeTicket[]): boolean {
    const item = this.#options.store.item(input.item.itemId);
    if (item === undefined || item.abandonment !== null) return false;
    const now = { ...input, item, evidence: loadItemEvidence(this.#options.store, item), evaluatedAt: Math.max(input.evaluatedAt, this.#now()) };
    const pass = this.pass();
    const outside = outsideKeel(item, now.evidence, this.#resolverFor(now, pass), now.evaluatedAt, input.policy.staleAfterMs, () => this.#namedElsewhere(now, pass));
    if (outside.kind === "unconfirmed") return false;
    // A queued message goes to the orchestrator the project had then.
    if (item.orchestratorName !== input.item.orchestratorName) return false;
    const ready = this.#readyTickets(now, pass, []).tickets;
    const unchanged = ({ row, key, title, priority }: NoticeTicket) => ready.some((ticket) => sameSubject(ticket.row, row) && ticket.key === key && ticket.title === title && ticket.priority === priority);
    if (!named.every(unchanged)) return false;
    const reading = this.#crewOf(now, pass);
    // The lanes can name another orchestrator that has no session yet, which gives no recipient to compare.
    if (queued.audience.to === "crew" && reading?.crew != null && reading.crew.name !== queued.audience.crew.name) return false;
    // Needs no lane list: the director only receives notices for directed projects.
    if (queued.audience.to === "director" && !this.#directed(item, now.evidence, reading?.crew ?? queued.audience.of, pass)) return false;
    const current = reading === undefined ? undefined : this.#recipients(now, pass, reading);
    return current === undefined || current.some(({ target, why }) => targetKey(target) === targetKey(queued.target) && why === queued.why);
  }

  #send({ listener, parts }: Message, text: string): void {
    const { audience, target } = parts[0]!.recipient;
    const record = (typed: boolean) => {
      if (this.#stopped) return;
      this.#saveToldAt(listener);
      for (const { candidate, recipient, tickets } of parts) this.#record(candidate.input.item.itemId, recipient.audience, tickets, typed);
    };
    if (this.#logOnly) {
      const to = audience.to === "crew" ? `orchestrator ${bounded(audience.crew.name, ORCHESTRATOR_NAME_MAX)}` : "the director";
      this.#diagnostics(`Tracked work: sidecar.readyTicketNotices is not "send", so this was not sent to ${to}: ${text}`);
      record(true);
      return;
    }
    this.#waiting.add(listener);
    for (const { candidate: { input: { item: { itemId } } } } of parts) this.#pending.set(itemId, (this.#pending.get(itemId) ?? 0) + 1);
    let withdrawn = false;
    // A refused or expired send waits one refresh interval, for its items and for any notice to the same pane.
    const release = () => {
      this.#waiting.delete(listener);
      for (const { candidate: { input: { item: { itemId } } } } of parts) {
        const others = (this.#pending.get(itemId) ?? 1) - 1;
        if (others > 0) this.#pending.set(itemId, others);
        else this.#pending.delete(itemId);
      }
    };
    const settled = (outcome: ReportOutcome) => {
      release();
      if (outcome === "written" || withdrawn) return;
      for (const { candidate: { input } } of parts) {
        const floor = this.#now() + input.refreshIntervalMs;
        this.#holdItem(input.item.itemId, floor);
        this.#targetFloors.set(targetKey(target), Math.max(floor, this.#targetFloors.get(targetKey(target)) ?? floor));
      }
      if (outcome === "possibly-written") record(false);
    };
    try {
      sendKeelNotice(this.#options.reports, target, text, {
        wanted: () => {
          // A late receipt of an earlier send can have started the listener's hour.
          withdrawn = !this.#hourOver(listener, this.#now()) || !parts.every(({ candidate, recipient, tickets }) => this.#stillFor(candidate.input, recipient, tickets));
          return !withdrawn;
        },
        written: this.#guarded(() => record(true)),
        settled: this.#guarded(settled),
      });
    } catch (error) {
      release();
      this.#diagnostics(`Tracked work: a ticket notice was not queued: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  /** Keeps the later time: a refused copy must not shorten the hour that the crew's notice started. */
  #holdItem(itemId: string, until: number): void {
    this.#itemFloors.set(itemId, Math.max(until, this.#itemFloors.get(itemId) ?? until));
  }

  #record(itemId: string, audience: Audience, named: readonly Readonly<{ row: KeelNoticeRow }>[], typed: boolean): void {
    if (this.#stopped) return;
    const at = new Date(this.#now()).toISOString();
    const plan = named.some(({ row }) => row.kind === "plan");
    if (plan) this.#planFloor = Math.max(this.#now() + PLAN_NOTICE_GAP_MS, this.#planFloor);
    if (audience.to === "director" && !typed && !plan) {
      const waiting = [...this.#copyFloors.get(itemId) ?? []].filter(([, until]) => until > this.#now());
      this.#copyFloors.set(itemId, new Map([...waiting, ...named.map(({ row }) => [floorKey(row), this.#now() + KEEL_NOTICE_AGAIN_AFTER_MS] as const)]));
      return;
    }
    const stored = new Map(this.#rows.keelNotices(itemId).map((row) => [row.issueId, row]));
    const rows = named.flatMap(({ row }) => {
      // A ready ticket's first row is written here, over the one from outside the plan. A plan's row replaces an earlier failure's.
      const known = stored.get(row.issueId);
      const current = row.kind === "plan" || known?.kind === undefined ? row : known;
      return current === undefined || !sameSubject(current, row) ? [] : [noticed(current, audience, at, typed)];
    });
    if (this.#rows.saveKeelNotices(itemId, rows).kind === "busy") this.#diagnostics(`Tracked work: keel notice for ${itemId} was sent but not recorded: the store was busy.`);
  }

  #guarded<Args extends unknown[]>(receipt: (...args: Args) => void): (...args: Args) => void {
    return (...args) => {
      try {
        receipt(...args);
      } catch (error) {
        this.#diagnostics(error);
      }
    };
  }
}

export function projectCrewOf({ item, evidence, evaluatedAt, policy }: Pick<KeelNoticeInput, "item" | "evidence" | "evaluatedAt" | "policy">, neglectWindowMs: ReadonlyMap<string, number>,
  fleet: FleetReading, claims: () => readonly AssignmentClaim[]):
  | Readonly<{ kind: "running"; name: string; named: boolean; target: NoticeTarget | undefined }>
  | Readonly<{ kind: "unreachable"; name: string; reason: "not-running" | "ambiguous" }>
  | Readonly<{ kind: "none" }> | Readonly<{ kind: "unknown" }> {
  const found = item.orchestratorName === undefined ? undefined : findOrchestrator(item.orchestratorName, fleet);
  if (found?.state === "running") return { kind: "running", name: item.orchestratorName!, named: true, target: paneOf(found.agent) };
  if ([...fleet.notReporting.values()].some(({ reason }) => ROSTER_NOT_CURRENT.has(reason))) return { kind: "unknown" };
  if (item.orchestratorName !== undefined && found !== undefined) return found.state === "unknown" ? { kind: "unknown" }
    : { kind: "unreachable", name: item.orchestratorName, reason: found.state };
  const { orchestrator } = deriveAttention({ item, evidence, evaluatedAt, policy: policy.derive, neglectWindowMs, claims: claims() }).lanes;
  if (orchestrator === null) return { kind: "none" };
  const row = fleet.roster.find(({ nodeId, message }) => nodeId === orchestrator.node && message.agentId === orchestrator.agentId);
  return { kind: "running", name: row?.message.agentName ?? row?.message.restoredName ?? orchestrator.name, named: false, target: paneOf(row) };
}

export function directedProject(store: TrackedWorkStore, item: TrackedItem, evidence: ItemEvidence, crew: string | undefined,
  crews: readonly string[], pass: Pick<KeelNoticePass, "names">): boolean {
  const named = ({ orchestratorName }: TrackedItem) => orchestratorName !== undefined && crews.includes(orchestratorName);
  if (item.orchestratorName !== undefined) return named(item);
  if (crew !== undefined) return crews.includes(crew);
  const names = pass.names ??= storedRepositoryNames(store);
  const filed = (repository: string | undefined) => repository === undefined ? undefined : names.first(repository);
  const repository = filed(planRepository(item, evidence.project));
  return repository !== undefined && store.listItems().some((other) => other.abandonment === null && named(other)
    && filed(planRepository(other, store.listObservations("project", other.projectRef))) === repository);
}

const planRepository = (item: TrackedItem, project: ItemEvidence["project"]): string | undefined =>
  keelSourceOf(item, newestConfirmed(project))?.repository.toLowerCase();

/** Undefined while the agent has no session to write to, so the notice waits for it. */
const paneOf = (row: FleetReading["roster"][number] | undefined): NoticeTarget | undefined =>
  row?.message.sessionId == null ? undefined : { nodeId: row.nodeId, sessionId: row.message.sessionId, occurrenceId: row.message.occurrenceId };

const unreadableAsks = (): never => { throw new Error("the questions could not be read"); };

const MISSED: Readonly<Record<Exclude<OrchestratorReading["state"], "running" | "unknown"> | "no-session", string>> = {
  "not-running": "it is not running", ambiguous: "more than one agent has that name", "no-session": "it has no session",
};

const missedText = (name: string, reason: keyof typeof MISSED): string =>
  ` Its orchestrator ${bounded(name, ORCHESTRATOR_NAME_MAX)} could not be reached: ${MISSED[reason]}.`;

const copyText = (name: string): string => ` Its orchestrator ${bounded(name, ORCHESTRATOR_NAME_MAX)} was told at least a day ago.`;

const targetKey = ({ nodeId, sessionId }: NoticeTarget): string => JSON.stringify([nodeId, sessionId]);

/** One line, whitespace collapsed and cut to `max`, never ending in half a surrogate pair. */
function bounded(text: string, max: number): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 3).replace(/[\uD800-\uDBFF]$/u, "")}...`;
}

function waited(since: string, now: number): string {
  const hours = Math.floor((now - Date.parse(since)) / HOUR_MS);
  return hours < 48 ? `${hours} hours` : `${Math.floor(hours / 24)} days`;
}

/** What the reader is to do. "Waits for:" is the only form of a description line that holds a ticket. */
const CREW_ASK = ' Start a lane for each, or begin its description with "Waits for:" and what it waits for.';
const DIRECTOR_ASK = ' Ask it to start them, or to begin each description with "Waits for:" and what it waits for.';

function messageText(parts: readonly Part[], more: number): string {
  const { recipient: { audience, why = "" } } = parts[0]!;
  const tickets = parts.flatMap(({ candidate: { projectName, input: { evaluatedAt } }, tickets }) => tickets.map((ticket) => ({ ...ticket, projectName, evaluatedAt })))
    .sort(byUrgency)
    .map(({ key, title, row, projectName, evaluatedAt }) => `${key}${title === null ? "" : ` "${bounded(title, TITLE_MAX)}"`} (${bounded(projectName, PROJECT_NAME_MAX)}, ${waited(row.outsideSince, evaluatedAt)})`);
  const many = tickets.length + more > 1;
  // With no orchestrator to ask, the director is told what the crew would be.
  const ask = audience.to === "director" && audience.of !== null ? DIRECTOR_ASK : CREW_ASK;
  return `Automated notice: ready ${many ? "tickets" : "ticket"} with no lane and no open pull request: ${tickets.join(", ")}${more > 0 ? `, and ${more} more` : ""}.${why}${ask}`;
}
