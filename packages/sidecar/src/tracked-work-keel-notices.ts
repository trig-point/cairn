import { KEEL_CHANGES_PATH, type KeelSource, type TrackedItem } from "@cairn/contract/tracked-work";
import type { NoticeReceipts, NoticeTarget, ReportOutcome, ReportPrompts } from "./router/report-prompts.ts";
import { deriveAttention, type AssignmentClaim } from "./tracked-work-attention.ts";
import { claimsFromRoster, findOrchestrator, ROSTER_NOT_CURRENT, ticketIndex, type FleetReading, type OrchestratorReading } from "./tracked-work-owners.ts";
import { buildKeelTicketResolver, neglectWindows, outsideKeel, type ConnectionPolicy, type OutsideKeelMember } from "./tracked-work-page.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { keelSourceOf, newestConfirmed, type ItemEvidence } from "./tracked-work-state.ts";
import type { KeelNoticeRow, TrackedWorkStore } from "./tracked-work-store.ts";

/** Notices queued or being written at once across all projects; the rest wait for a later pass. */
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
    /** `sidecar.directorCopyCrews`: the crews the director directs, the only ones whose projects it is told about. */
    crews: readonly string[] | undefined;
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

/** Who hears. `named` marks the orchestrator stored for the project; otherwise the crew is the one its lanes have now. */
type Audience = "director" | Readonly<{ crew: string; named: boolean }>;

/** Where a notice goes now; only a directed project may send one to the director. */
type Recipient = Readonly<{ target: NoticeTarget; audience: Audience; why?: string }>;

/** The crew has heard nothing yet. Only a stored name starts the count again: the lanes' orchestrator can change back and forth. */
const newTo = (row: KeelNoticeRow, { crew, named }: Exclude<Audience, "director">): boolean => row.crew === null || (named && row.crew !== crew);

/**
 * The tickets a notice to `audience` has to name at `now`; none within an hour of the project's last notice. The director
 * hears immediately and once, and only of a ticket no crew was told of. Reads nothing and changes nothing.
 */
export function dueTickets(members: readonly OutsideKeelMember[], rows: readonly KeelNoticeRow[], audience: Audience, now: number): readonly OutsideKeelMember[] {
  const past = (at: string | null, wait: number): boolean => at === null || now - Date.parse(at) >= wait;
  if (!rows.every(({ lastNoticeAt }) => past(lastNoticeAt, KEEL_NOTICE_PROJECT_GAP_MS))) return [];
  const due = new Set(rows.filter((row) => {
    if (audience !== "director" && newTo(row, audience)) return past(row.outsideSince, KEEL_NOTICE_FIRST_AFTER_MS);
    const left = audience === "director" ? row.directorToldAt === null && row.toldTimes === 0 : row.toldTimes < KEEL_NOTICE_TIMES;
    return left && past(row.lastNoticeAt, KEEL_NOTICE_AGAIN_AFTER_MS);
  }).map(({ issueId }) => issueId));
  return members.filter(({ category, issueRef }) => category !== "triage" && due.has(issueRef.externalId));
}

/** The row after a notice that was typed, or may have been: only a typed one counts as told. */
function noticed(row: KeelNoticeRow, audience: Audience, at: string, typed: boolean): KeelNoticeRow {
  if (audience === "director") return { ...row, lastNoticeAt: at, directorToldAt: typed ? at : row.directorToldAt };
  return { ...row, lastNoticeAt: at, crew: audience.crew, toldTimes: (newTo(row, audience) ? 0 : row.toldTimes) + (typed ? 1 : 0) };
}

/** The only transport for these notices: typed into the recipient's pane. */
function sendKeelNotice(reports: KeelNoticeOptions["reports"], target: NoticeTarget, text: string, receipts: NoticeReceipts): void {
  reports.submitNotice(target, text, receipts);
}

/**
 * Tells a keeled project's orchestrator about open tickets outside the keel: the one the operator named, else the one
 * its lanes have. Failing both, the director hears, but only about a project of a crew it directs.
 * A crew hears of a ticket twice, a day apart, until it enters the keel, closes, or leaves the project; the director once.
 */
export class KeelNotices {
  readonly #options: KeelNoticeOptions;
  readonly #now: () => number;
  readonly #diagnostics: (message: unknown) => void;
  readonly #startedAt: number;
  readonly #neglect = neglectWindows();
  readonly #pending = new Set<string>();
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
    if (outside.kind !== "confirmed" || rows === undefined || !this.#mayStart(item.itemId, evaluatedAt)) return;
    const { projectName, source, members } = outside;
    // The fleet is read only when a ticket is due for someone it could name.
    const anyone: readonly Audience[] = ["director", { crew: item.orchestratorName ?? "", named: item.orchestratorName !== undefined }];
    if (anyone.every((audience) => dueTickets(members, rows, audience, evaluatedAt).length === 0)) return;
    const recipient = this.#recipient(input, pass);
    if (recipient === undefined || recipient === "nobody" || (this.#targetFloors.get(targetKey(recipient.target)) ?? -Infinity) > evaluatedAt) return;
    const due = dueTickets(members, rows, recipient.audience, evaluatedAt);
    if (due.length === 0) return;
    const named = due.slice(0, KEEL_NOTICE_NAMED_MAX);
    this.#send(input, recipient, named, noticeText(projectName, source, named, due.length - named.length) + (recipient.why ?? ""));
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

  /** One notice per item at a time, and a few across all of them. */
  #mayStart(itemId: string, at: number): boolean {
    return !this.#pending.has(itemId) && this.#pending.size < KEEL_NOTICES_IN_FLIGHT && (this.#itemFloors.get(itemId) ?? -Infinity) <= at;
  }

  /** The project's orchestrator as the board names it, or the director for a project it directs once a current roster shows none; `why` ends a notice the named one misses. Undefined means it cannot be determined yet. */
  #recipient({ item, evidence, evaluatedAt, policy }: KeelNoticeInput, pass: KeelNoticePass): Recipient | "nobody" | undefined {
    if (evaluatedAt - this.#startedAt < KEEL_NOTICE_STARTUP_GRACE_MS) return undefined;
    const fleet = this.#fleetOf(pass);
    if (fleet === null) return undefined;
    const found = item.orchestratorName === undefined ? undefined : findOrchestrator(item.orchestratorName, fleet);
    if (found?.state === "running") return toPane(paneOf(found.agent), { crew: item.orchestratorName!, named: true });
    // A missing list may hide the orchestrator, but never one that is already found by its name.
    if ([...fleet.notReporting.values()].some(({ reason }) => ROSTER_NOT_CURRENT.has(reason))) return undefined;
    if (item.orchestratorName !== undefined && found !== undefined) {
      if (found.state === "unknown") return undefined;
      return this.#directed(item, evidence) ? toPane(this.#directorPane(fleet), "director", missedText(item.orchestratorName, found.state)) : "nobody";
    }
    const claims = this.#claimsOf(pass, fleet);
    const { orchestrator } = deriveAttention({ item, evidence, evaluatedAt, policy: policy.derive, neglectWindowMs: this.#neglect, claims }).lanes;
    if (orchestrator !== null) {
      const row = fleet.roster.find(({ nodeId, message }) => nodeId === orchestrator.node && message.agentId === orchestrator.agentId);
      return toPane(paneOf(row), { crew: row?.message.agentName ?? row?.message.restoredName ?? orchestrator.name, named: false });
    }
    return this.#directed(item, evidence) ? toPane(this.#directorPane(fleet), "director") : "nobody";
  }

  /** A named orchestrator decides; without one, a plan repository shared with a directed orchestrator's project does. */
  #directed(item: TrackedItem, evidence: ItemEvidence): boolean {
    const { store, director: { crews = [] } } = this.#options;
    const named = ({ orchestratorName }: TrackedItem) => orchestratorName !== undefined && crews.includes(orchestratorName);
    if (item.orchestratorName !== undefined) return named(item);
    const repository = planRepository(item, evidence.project);
    return repository !== undefined && store.listItems().some((other) => other.abandonment === null && named(other)
      && planRepository(other, store.listObservations("project", other.projectRef)) === repository);
  }

  #directorPane(fleet: FleetReading): NoticeTarget | undefined {
    return fleet.stamping.size === 0 ? undefined : this.#read("director", () => this.#options.director.pane()) ?? undefined;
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

  /** False only when a notice that waited for its pane certainly should not go there now, or names a ticket that changed. */
  #stillFor(input: KeelNoticeInput, queued: Recipient, named: readonly OutsideKeelMember[]): boolean {
    const item = this.#options.store.item(input.item.itemId);
    if (item === undefined || item.abandonment !== null) return false;
    const now = { ...input, item, evidence: loadItemEvidence(this.#options.store, item), evaluatedAt: Math.max(input.evaluatedAt, this.#now()) };
    const pass = this.pass();
    const outside = outsideKeel(item, now.evidence, now.evaluatedAt, input.policy.staleAfterMs, () => this.#namedElsewhere(now, pass));
    if (outside.kind === "no-keel") return false;
    const unchanged = (ticket: OutsideKeelMember) => outside.kind === "unconfirmed" || outside.members.some(({ issueRef, key, title, category }) =>
      issueRef.externalId === ticket.issueRef.externalId && key === ticket.key && title === ticket.title && category !== "triage");
    if (!named.every(unchanged)) return false;
    // Neither needs a lane list: the director's sentence names the queued orchestrator, and it only receives notices for directed projects.
    if (queued.audience === "director" && (item.orchestratorName !== input.item.orchestratorName || !this.#directed(item, now.evidence))) return false;
    const current = this.#recipient(now, pass);
    if (current === undefined) return true;
    return current !== "nobody" && targetKey(current.target) === targetKey(queued.target) && current.why === queued.why;
  }

  #send(input: KeelNoticeInput, recipient: Recipient, named: readonly OutsideKeelMember[], text: string): void {
    const { target, audience } = recipient;
    const { item: { itemId }, refreshIntervalMs } = input;
    this.#pending.add(itemId);
    let withdrawn = false;
    // A refused or expired send waits one refresh interval, for this item and for any notice to the same pane.
    const settled = (outcome: ReportOutcome) => {
      this.#pending.delete(itemId);
      if (outcome === "written" || withdrawn) return;
      const floor = this.#now() + refreshIntervalMs;
      this.#itemFloors.set(itemId, floor);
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

  #record(itemId: string, audience: Audience, named: readonly OutsideKeelMember[], typed: boolean): void {
    if (this.#stopped) return;
    const { store } = this.#options;
    // Kept beside the stored time, which is dropped when the told tickets enter the keel.
    this.#itemFloors.set(itemId, this.#now() + KEEL_NOTICE_PROJECT_GAP_MS);
    const at = new Date(this.#now()).toISOString();
    const issueIds = new Set(named.map(({ issueRef }) => issueRef.externalId));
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

const toPane = (target: NoticeTarget | undefined, audience: Audience, why?: string): Recipient | undefined =>
  target === undefined ? undefined : { target, audience, ...(why === undefined ? {} : { why }) };

const missedText = (name: string, state: Exclude<OrchestratorReading["state"], "running" | "unknown">): string =>
  state === "ambiguous" ? ` More than one agent is named ${bounded(name, ORCHESTRATOR_NAME_MAX)}, its orchestrator.` : ` Its orchestrator ${bounded(name, ORCHESTRATOR_NAME_MAX)} is not running.`;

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
