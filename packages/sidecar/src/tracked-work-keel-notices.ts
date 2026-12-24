import { KEEL_CHANGES_PATH, type KeelSource, type TrackedItem } from "@cairn/contract/tracked-work";
import type { NoticeReceipts, NoticeTarget, ReportOutcome, ReportPrompts } from "./router/report-prompts.ts";
import { deriveAttention, type AssignmentClaim } from "./tracked-work-attention.ts";
import { claimsFromRoster, findOrchestrator, ROSTER_NOT_CURRENT, ticketIndex, type FleetReading, type OrchestratorReading } from "./tracked-work-owners.ts";
import { buildKeelTicketResolver, neglectWindows, outsideKeel, type ConnectionPolicy, type OutsideKeelMember } from "./tracked-work-page.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { keelSourceOf, newestConfirmed, type ItemEvidence } from "./tracked-work-state.ts";
import type { KeelNoticeRow, TrackedWorkStore } from "./tracked-work-store.ts";

/** Projects with a notice queued or being written at once; the rest wait for a later pass. */
const KEEL_NOTICES_IN_FLIGHT = 4;
/** Tickets named in one notice, the first of them with their titles; the rest are counted and named by a later notice. */
const KEEL_NOTICE_NAMED_MAX = 40;
const KEEL_NOTICE_TITLED_MAX = 10;
const HOUR_MS = 60 * 60_000;
/** The shortest time between two notices of one project. */
const KEEL_NOTICE_PROJECT_GAP_MS = HOUR_MS;
/** How long a ticket may be outside the plan before its crew hears of it. */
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
  now?: () => number;
  diagnostics?: (message: unknown) => void;
}>;

export type KeelNoticeInput = Readonly<{
  item: TrackedItem;
  evidence: ItemEvidence;
  evaluatedAt: number;
  policy: ConnectionPolicy;
  refreshIntervalMs: number;
}>;

/** One evaluation round's fleet (read at most once) and claims (rebuilt only after a read lands), both only when an item has a ticket to announce, kept for the round. */
export type KeelNoticePass = { fleet?: FleetReading | null; claims?: Readonly<{ stamp: number; claims: readonly AssignmentClaim[] }>;
  keelTickets?: Map<string, Readonly<{ stamp: number; resolve: ReturnType<typeof buildKeelTicketResolver> }>> };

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

/** When a copy that may have been typed is due again, by ticket. */
type CopyFloors = ReadonlyMap<string, number>;

/** The director hears once: a day after any crew was told, or at once of a never-told ticket whose crew cannot be reached. */
function isDue(row: KeelNoticeRow, audience: Audience, now: number, copyFloors?: CopyFloors): boolean {
  const dayOver = past(row.lastNoticeAt, KEEL_NOTICE_AGAIN_AFTER_MS, now);
  if (audience.to === "crew") return newTo(row, audience.crew) ? past(row.outsideSince, KEEL_NOTICE_FIRST_AFTER_MS, now) : row.toldTimes < KEEL_NOTICE_TIMES && dayOver;
  if (row.directorToldAt !== null || (audience.of !== null && (row.toldTimes === 0 || newTo(row, audience.of)))) return false;
  if (now < (copyFloors?.get(row.issueId) ?? -Infinity)) return false;
  // The crew's last notice came a day after its first, so a copy refused in that round does not wait another day.
  return dayOver || row.toldTimes >= KEEL_NOTICE_TIMES;
}

/** The tickets a notice to `audience` has to name at `now`; none within an hour of the project's last notice. Reads nothing and changes nothing. */
function dueTickets(members: readonly OutsideKeelMember[], rows: readonly KeelNoticeRow[], audience: Audience, now: number, copyFloors?: CopyFloors): readonly OutsideKeelMember[] {
  if (!rows.every(({ lastNoticeAt, directorToldAt }) => [lastNoticeAt, directorToldAt].every((at) => past(at, KEEL_NOTICE_PROJECT_GAP_MS, now)))) return [];
  const due = new Set(rows.filter((row) => isDue(row, audience, now, copyFloors)).map(({ issueId }) => issueId));
  return members.filter(({ category, issueRef }) => category !== "triage" && due.has(issueRef.externalId));
}

/** The row after a notice that was typed, or may have been: only a typed one counts as told. The director's, stored only when typed, leaves the crew's day alone. */
function noticed(row: KeelNoticeRow, audience: Audience, at: string, typed: boolean): KeelNoticeRow {
  if (audience.to === "director") return { ...row, directorToldAt: at };
  return { ...row, lastNoticeAt: at, crew: audience.crew.name, toldTimes: (newTo(row, audience.crew) ? 0 : row.toldTimes) + (typed ? 1 : 0) };
}

/** The only transport for these notices: typed into the recipient's pane. */
function sendKeelNotice(reports: KeelNoticeOptions["reports"], target: NoticeTarget, text: string, receipts: NoticeReceipts): void {
  reports.submitNotice(target, text, receipts);
}

/**
 * Tells a keeled project's orchestrator about open tickets outside the keel: the one the operator named, else the one
 * its lanes have. A crew hears of a ticket twice, a day apart, until it enters the keel, closes, or leaves the project.
 * The director hears once, only about a project of a crew it directs: a day after the crew, or at once when no crew can be reached.
 */
export class KeelNotices {
  readonly #options: KeelNoticeOptions;
  readonly #now: () => number;
  readonly #diagnostics: (message: unknown) => void;
  readonly #startedAt: number;
  readonly #neglect = neglectWindows();
  /** The notices of each project that are queued or being written. */
  readonly #pending = new Map<string, number>();
  /** The judged rounds in a row that found a project's orchestrator without a session. A restart counts again. */
  readonly #sessionless = new Map<string, Readonly<{ name: string; rounds: number }>>();
  /** By project; a restart forgets them. */
  readonly #copyFloors = new Map<string, CopyFloors>();
  readonly #itemFloors = new Map<string, number>();
  readonly #targetFloors = new Map<string, number>();
  #stopped = false;

  constructor(options: KeelNoticeOptions) {
    this.#options = options;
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
    const { item, evidence, evaluatedAt, policy } = input;
    if (this.#stopped || item.abandonment !== null) return;
    const outside = outsideKeel(item, evidence, evaluatedAt, policy.staleAfterMs, () => this.#namedElsewhere(input, pass));
    if (outside.kind === "unconfirmed") return;
    const rows = this.#reconcile(item.itemId, outside.kind === "confirmed" ? outside.members : [], evaluatedAt);
    if (outside.kind !== "confirmed" || rows === undefined) return;
    const { projectName, source, members } = outside;
    const dueFor = (audience: Audience) => dueTickets(members, rows, audience, evaluatedAt, this.#copyFloors.get(item.itemId));
    // The fleet is read only when a ticket is due for someone it could name.
    const crews = this.#directedCrews();
    const mayCopy = item.orchestratorName === undefined ? crews.length > 0 : crews.includes(item.orchestratorName);
    const anyone: readonly Audience[] = [...(mayCopy ? [{ to: "director", of: null } as const] : []), { to: "crew", crew: { name: item.orchestratorName ?? "", named: item.orchestratorName !== undefined } }];
    const ready = this.#mayStart(item.itemId, evaluatedAt) && anyone.some((audience) => dueFor(audience).length > 0);
    // A count that has begun is kept up with nothing to send, so a session that came back ends it.
    if (!ready && !this.#sessionless.has(item.itemId)) return;
    const reading = this.#crewOf(input, pass);
    if (reading === undefined) return;
    this.#countSessionless(item.itemId, reading);
    if (!ready) return;
    // Both are built from the same rows before either is sent, so together they are the project's one notice of the hour.
    const notices = (this.#recipients(input, pass, reading) ?? []).filter(({ target }) => (this.#targetFloors.get(targetKey(target)) ?? -Infinity) <= evaluatedAt)
      .map((recipient) => ({ recipient, due: dueFor(recipient.audience) })).filter(({ due }) => due.length > 0);
    for (const { recipient, due } of notices) {
      const named = due.slice(0, KEEL_NOTICE_NAMED_MAX);
      this.#send(input, recipient, named, noticeText(projectName, source, named, due.length - named.length) + (recipient.why ?? ""));
    }
  }

  /** A fresh membership can change which tickets another keel names for the owner. */
  #namedElsewhere({ item: owner, evidence, evaluatedAt, policy }: KeelNoticeInput, pass: KeelNoticePass): ReadonlySet<string> {
    const connectionId = owner.projectRef.connectionId;
    const { store } = this.#options;
    const stamp = store.membershipStamp();
    const cache = (pass.keelTickets ??= new Map());
    const cached = cache.get(connectionId);
    if (cached?.stamp === stamp) return cached.resolve(owner).namedElsewhere;
    const items = store.listItems().filter(({ projectRef }) => projectRef.connectionId === connectionId).map((item) => ({
      item, evidence: item.itemId === owner.itemId ? evidence : {
        project: store.listObservations("project", item.projectRef),
        membership: store.listObservations("membership", item.projectRef),
        keel: store.listObservations("keel", item.projectRef),
      },
    }));
    const resolve = buildKeelTicketResolver(items, evaluatedAt, () => policy.staleAfterMs);
    cache.set(connectionId, { stamp, resolve });
    return resolve(owner).namedElsewhere;
  }

  /** Adds a row for each ticket first seen outside the keel and drops those no longer there; an unchanged round opens no write. Undefined when nothing could be stored. */
  #reconcile(itemId: string, members: readonly OutsideKeelMember[], at: number): readonly KeelNoticeRow[] | undefined {
    const { store } = this.#options;
    const stored = store.keelNotices(itemId);
    const outside = new Set(members.map(({ issueRef }) => issueRef.externalId));
    const known = new Set(stored.map(({ issueId }) => issueId));
    const added = [...outside].filter((issueId) => !known.has(issueId))
      .map((issueId): KeelNoticeRow => ({ issueId, outsideSince: new Date(at).toISOString(), crew: null, toldTimes: 0, directorToldAt: null, lastNoticeAt: null }));
    const gone = [...known].filter((issueId) => !outside.has(issueId));
    if (added.length + gone.length === 0) return stored;
    const saved = store.saveKeelNotices(itemId, added, gone);
    if (saved.kind === "busy") this.#diagnostics(`Tracked work: tickets outside the keel of ${itemId} were not stored: the store was busy.`);
    return saved.kind === "saved" ? [...stored.filter(({ issueId }) => outside.has(issueId)), ...added] : undefined;
  }

  /** One round's notices per item at a time, and a few items at once. */
  #mayStart(itemId: string, at: number): boolean {
    return !this.#pending.has(itemId) && this.#pending.size < KEEL_NOTICES_IN_FLIGHT && (this.#itemFloors.get(itemId) ?? -Infinity) <= at;
  }

  /** The project's orchestrator as the board names it, or why a current roster shows none. Undefined means it cannot be determined yet. */
  #crewOf({ item, evidence, evaluatedAt, policy }: KeelNoticeInput, pass: KeelNoticePass): CrewReading | undefined {
    if (evaluatedAt - this.#startedAt < KEEL_NOTICE_STARTUP_GRACE_MS) return undefined;
    const fleet = this.#fleetOf(pass);
    if (fleet === null) return undefined;
    const found = item.orchestratorName === undefined ? undefined : findOrchestrator(item.orchestratorName, fleet);
    if (found?.state === "running") return { crew: { name: item.orchestratorName!, named: true }, target: paneOf(found.agent) };
    // A missing list may hide the orchestrator, but never one that is already found by its name.
    if ([...fleet.notReporting.values()].some(({ reason }) => ROSTER_NOT_CURRENT.has(reason))) return undefined;
    if (item.orchestratorName !== undefined && found !== undefined) {
      return found.state === "unknown" ? undefined : { crew: null, missed: missedText(item.orchestratorName, found.state) };
    }
    const claims = this.#claimsOf(pass, fleet);
    const { orchestrator } = deriveAttention({ item, evidence, evaluatedAt, policy: policy.derive, neglectWindowMs: this.#neglect, claims }).lanes;
    if (orchestrator === null) return { crew: null, missed: ` No orchestrator could be reached for it.${ENDS_NOTICE}` };
    const row = fleet.roster.find(({ nodeId, message }) => nodeId === orchestrator.node && message.agentId === orchestrator.agentId);
    return { crew: { name: row?.message.agentName ?? row?.message.restoredName ?? orchestrator.name, named: false }, target: paneOf(row) };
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
    const directed = this.#directed(item, evidence, reading.crew);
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
  #directed(item: TrackedItem, evidence: ItemEvidence, crew: Crew | null): boolean {
    const { store } = this.#options;
    const crews = this.#directedCrews();
    const named = ({ orchestratorName }: TrackedItem) => orchestratorName !== undefined && crews.includes(orchestratorName);
    if (item.orchestratorName !== undefined) return named(item);
    if (crew !== null) return crews.includes(crew.name);
    const repository = planRepository(item, evidence.project);
    return repository !== undefined && store.listItems().some((other) => other.abandonment === null && named(other)
      && planRepository(other, store.listObservations("project", other.projectRef)) === repository);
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
      const issueOf = ticketIndex(store.listItems().map((item) => ({ evidence: loadItemEvidence(store, item) })));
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
  #stillFor(input: KeelNoticeInput, queued: Recipient, named: readonly OutsideKeelMember[]): boolean {
    const item = this.#options.store.item(input.item.itemId);
    if (item === undefined || item.abandonment !== null) return false;
    const now = { ...input, item, evidence: loadItemEvidence(this.#options.store, item), evaluatedAt: Math.max(input.evaluatedAt, this.#now()) };
    const pass = this.pass();
    const outside = outsideKeel(item, now.evidence, now.evaluatedAt, input.policy.staleAfterMs, () => this.#namedElsewhere(now, pass));
    if (outside.kind !== "confirmed") return false;
    const unchanged = (ticket: OutsideKeelMember) => outside.members.some(({ issueRef, key, title, category }) =>
      issueRef.externalId === ticket.issueRef.externalId && key === ticket.key && title === ticket.title && category !== "triage");
    if (!named.every(unchanged)) return false;
    const reading = this.#crewOf(now, pass);
    // Neither needs a lane list: the director's sentence names the queued orchestrator, and it only receives notices for directed projects.
    if (queued.audience.to === "director" && (item.orchestratorName !== input.item.orchestratorName
      || !this.#directed(item, now.evidence, reading?.crew ?? queued.audience.of))) return false;
    const current = reading === undefined ? undefined : this.#recipients(now, pass, reading);
    return current === undefined || current.some(({ target, why }) => targetKey(target) === targetKey(queued.target) && why === queued.why);
  }

  #send(input: KeelNoticeInput, recipient: Recipient, named: readonly OutsideKeelMember[], text: string): void {
    const { target, audience } = recipient;
    const { item: { itemId }, refreshIntervalMs } = input;
    this.#pending.set(itemId, (this.#pending.get(itemId) ?? 0) + 1);
    let withdrawn = false;
    // A refused or expired send waits one refresh interval, for this item and for any notice to the same pane.
    const settled = (outcome: ReportOutcome) => {
      const others = (this.#pending.get(itemId) ?? 1) - 1;
      if (others > 0) this.#pending.set(itemId, others);
      else this.#pending.delete(itemId);
      if (outcome === "written" || withdrawn) return;
      const floor = this.#now() + refreshIntervalMs;
      this.#holdItem(itemId, floor);
      this.#targetFloors.set(targetKey(target), Math.max(floor, this.#targetFloors.get(targetKey(target)) ?? floor));
      if (outcome === "possibly-written") this.#record(itemId, audience, named, false);
    };
    sendKeelNotice(this.#options.reports, target, text, {
      wanted: () => {
        withdrawn = !this.#stillFor(input, recipient, named);
        return !withdrawn;
      },
      written: this.#guarded(() => this.#record(itemId, audience, named, true)),
      settled: this.#guarded(settled),
    });
  }

  /** Keeps the later time: a refused copy must not shorten the hour that the crew's notice started. */
  #holdItem(itemId: string, until: number): void {
    this.#itemFloors.set(itemId, Math.max(until, this.#itemFloors.get(itemId) ?? until));
  }

  #record(itemId: string, audience: Audience, named: readonly OutsideKeelMember[], typed: boolean): void {
    if (this.#stopped) return;
    const { store } = this.#options;
    // Kept beside the stored time, which is dropped when the told tickets enter the keel.
    this.#holdItem(itemId, this.#now() + KEEL_NOTICE_PROJECT_GAP_MS);
    const at = new Date(this.#now()).toISOString();
    const issueIds = new Set(named.map(({ issueRef }) => issueRef.externalId));
    if (audience.to === "director" && !typed) {
      const waiting = [...this.#copyFloors.get(itemId) ?? []].filter(([, until]) => until > this.#now());
      this.#copyFloors.set(itemId, new Map([...waiting, ...[...issueIds].map((issueId) => [issueId, this.#now() + KEEL_NOTICE_AGAIN_AFTER_MS] as const)]));
      return;
    }
    const rows = store.keelNotices(itemId).filter(({ issueId }) => issueIds.has(issueId)).map((row) => noticed(row, audience, at, typed));
    if (store.saveKeelNotices(itemId, rows).kind === "busy") this.#diagnostics(`Tracked work: keel notice for ${itemId} was sent but not recorded: the store was busy.`);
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

const planRepository = (item: TrackedItem, project: ItemEvidence["project"]): string | undefined =>
  keelSourceOf(item, newestConfirmed(project))?.repository.toLowerCase();

/** Undefined while the agent has no session to write to, so the notice waits for it. */
const paneOf = (row: FleetReading["roster"][number] | undefined): NoticeTarget | undefined =>
  row?.message.sessionId == null ? undefined : { nodeId: row.nodeId, sessionId: row.message.sessionId, occurrenceId: row.message.occurrenceId };

const ENDS_NOTICE = " A ticket leaves this notice once it is in the keel, closed or in another project.";

const MISSED: Readonly<Record<Exclude<OrchestratorReading["state"], "running" | "unknown"> | "no-session", string>> = {
  "not-running": "it is not running", ambiguous: "more than one agent has that name", "no-session": "it has no session",
};

const missedText = (name: string, reason: keyof typeof MISSED): string =>
  ` Its orchestrator ${bounded(name, ORCHESTRATOR_NAME_MAX)} could not be reached: ${MISSED[reason]}.${ENDS_NOTICE}`;

const copyText = (name: string): string => ` Its orchestrator ${bounded(name, ORCHESTRATOR_NAME_MAX)} was told at least a day ago.${ENDS_NOTICE}`;

const targetKey = ({ nodeId, sessionId }: NoticeTarget): string => JSON.stringify([nodeId, sessionId]);

/** One line, whitespace collapsed and cut to `max`, never ending in half a surrogate pair. */
function bounded(text: string, max: number): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 3).replace(/[\uD800-\uDBFF]$/u, "")}...`;
}

export function noticeText(projectName: string, source: KeelSource, named: readonly OutsideKeelMember[], more: number): string {
  const count = named.length + more;
  const tickets = named.map(({ key, title }, index) => index < KEEL_NOTICE_TITLED_MAX ? `${key} "${bounded(title, TITLE_MAX)}"` : key).join(", ");
  const branch = source.ref ?? "the default branch";
  return `Automated notice: ${count} open ${count === 1 ? "ticket" : "tickets"} in ${bounded(projectName, PROJECT_NAME_MAX)} ${count === 1 ? "is" : "are"} outside its keel: `
    + `${tickets}${more > 0 ? `, and ${more} more` : ""}. Keel: ${source.repository} ${KEEL_CHANGES_PATH}/${source.changeId}/tasks.md on ${branch}.`;
}
