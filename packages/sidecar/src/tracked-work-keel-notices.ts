import { KEEL_CHANGES_PATH, type KeelSource, type TrackedItem } from "@cairn/contract/tracked-work";
import type { NoticeReceipts, NoticeTarget, ReportOutcome, ReportPrompts } from "./router/report-prompts.ts";
import { deriveAttention, type AssignmentClaim } from "./tracked-work-attention.ts";
import { claimsFromRoster, findOrchestrator, ROSTER_NOT_CURRENT, ticketIndex, type FleetReading, type OrchestratorReading } from "./tracked-work-owners.ts";
import { buildKeelTicketResolver, neglectWindows, outsideKeel, type ConnectionPolicy, type OutsideKeelMember } from "./tracked-work-page.ts";
import { loadItemEvidence } from "./tracked-work-read.ts";
import { keelSourceOf, newestConfirmed, type ItemEvidence } from "./tracked-work-state.ts";
import type { TrackedWorkStore } from "./tracked-work-store.ts";

/** Notices queued or being written at once across all projects; the rest wait for a later pass. */
const KEEL_NOTICES_IN_FLIGHT = 4;
/** Tickets named in one notice; the rest are counted and named by a later notice. */
const KEEL_NOTICE_LISTED_MAX = 10;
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

/** One evaluation round's fleet (read at most once) and claims (rebuilt only after a read lands), both only when an item has a ticket to announce, plus the items that sent in the round. */
export type KeelNoticePass = { fleet?: FleetReading | null; claims?: Readonly<{ stamp: number; claims: readonly AssignmentClaim[] }>; started?: Set<string>;
  keelTickets?: Map<string, Readonly<{ stamp: number; resolve: ReturnType<typeof buildKeelTicketResolver> }>> };

/** Where a notice goes now; `director` marks one that only a directed project may send. */
type Recipient = Readonly<{ target: NoticeTarget; director?: true; why?: string }>;

/** The only transport for these notices; CAI-5281 replaces it with the stored message channel. */
function sendKeelNotice(reports: KeelNoticeOptions["reports"], target: NoticeTarget, text: string, receipts: NoticeReceipts): void {
  reports.submitNotice(target, text, receipts);
}

/**
 * Tells a keeled project's orchestrator about open tickets outside the keel: the one the operator named, else the one
 * its lanes have. Failing both, the director hears, but only about a project of a crew it directs.
 * Each ticket is announced once per item until it enters the keel, closes, or leaves the project.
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
    const members = outside.kind === "confirmed" ? outside.members : [];
    const recorded = this.#reconcile(item.itemId, members);
    if (outside.kind !== "confirmed" || recorded === undefined) return;
    const unannounced = members.filter((member) => member.category !== "triage" && !recorded.has(member.issueRef.externalId));
    if (unannounced.length === 0 || !this.#mayStart(item.itemId, evaluatedAt, pass)) return;
    const recipient = this.#recipient(input, pass);
    if (recipient === undefined || recipient === "nobody" || (this.#targetFloors.get(targetKey(recipient.target)) ?? -Infinity) > evaluatedAt) return;
    const listed = unannounced.slice(0, KEEL_NOTICE_LISTED_MAX);
    (pass.started ??= new Set()).add(item.itemId);
    this.#send(input, recipient, listed, noticeText(outside.projectName, outside.source, listed, unannounced.length - listed.length) + (recipient.why ?? ""));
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

  /** Clears rows for tickets no longer outside the keel; reads first, so an unchanged pass opens no write. Undefined on a busy store. */
  #reconcile(itemId: string, members: readonly OutsideKeelMember[]): ReadonlySet<string> | undefined {
    const recorded = this.#options.store.keelNotices(itemId);
    const outside = new Set(members.map(({ issueRef }) => issueRef.externalId));
    const gone = [...recorded].filter((issueId) => !outside.has(issueId));
    if (gone.length === 0) return recorded;
    if (this.#options.store.clearKeelNotices(itemId, gone).kind === "busy") {
      this.#diagnostics(`Tracked work: keel notices for ${itemId} were not cleared: the store was busy.`);
      return undefined;
    }
    return new Set([...recorded].filter((issueId) => outside.has(issueId)));
  }

  /** One notice per item in flight and per round, so an overflow batch waits for the next round. */
  #mayStart(itemId: string, at: number, pass: KeelNoticePass): boolean {
    return !this.#pending.has(itemId) && pass.started?.has(itemId) !== true && this.#pending.size < KEEL_NOTICES_IN_FLIGHT && (this.#itemFloors.get(itemId) ?? -Infinity) <= at;
  }

  /** The project's orchestrator as the board names it, or the director for a project it directs once a current roster shows none; `why` ends a notice the named one misses. Undefined means it cannot be determined yet. */
  #recipient({ item, evidence, evaluatedAt, policy }: KeelNoticeInput, pass: KeelNoticePass): Recipient | "nobody" | undefined {
    if (evaluatedAt - this.#startedAt < KEEL_NOTICE_STARTUP_GRACE_MS) return undefined;
    const fleet = this.#fleetOf(pass);
    if (fleet === null) return undefined;
    const found = item.orchestratorName === undefined ? undefined : findOrchestrator(item.orchestratorName, fleet);
    if (found?.state === "running") return toPane(paneOf(found.agent));
    // A missing list may hide the orchestrator, but never one that is already found by its name.
    if ([...fleet.notReporting.values()].some(({ reason }) => ROSTER_NOT_CURRENT.has(reason))) return undefined;
    if (item.orchestratorName !== undefined && found !== undefined) {
      if (found.state === "unknown") return undefined;
      return this.#directed(item, evidence) ? toPane(this.#directorPane(fleet), { director: true, why: missedText(item.orchestratorName, found.state) }) : "nobody";
    }
    const claims = this.#claimsOf(pass, fleet);
    const { orchestrator } = deriveAttention({ item, evidence, evaluatedAt, policy: policy.derive, neglectWindowMs: this.#neglect, claims }).lanes;
    if (orchestrator !== null) {
      const row = fleet.roster.find(({ nodeId, message }) => nodeId === orchestrator.node && message.agentId === orchestrator.agentId);
      return toPane(paneOf(row));
    }
    return this.#directed(item, evidence) ? toPane(this.#directorPane(fleet), { director: true }) : "nobody";
  }

  /** A named orchestrator decides; without one, a plan repository shared with a directed orchestrator's project does. */
  #directed(item: TrackedItem, evidence: ItemEvidence): boolean {
    const { store, director } = this.#options;
    const crews = this.#read("directed crews", director.crews) ?? [];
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

  /** False only when a notice that waited for its pane certainly should not go there now. */
  #stillFor(input: KeelNoticeInput, queued: Recipient): boolean {
    const item = this.#options.store.item(input.item.itemId);
    if (item === undefined) return false;
    const now = { ...input, item, evidence: loadItemEvidence(this.#options.store, item), evaluatedAt: Math.max(input.evaluatedAt, this.#now()) };
    // Neither needs a lane list: the director's sentence names the queued orchestrator, and it only receives notices for directed projects.
    if (queued.director && (item.orchestratorName !== input.item.orchestratorName || !this.#directed(item, now.evidence))) return false;
    const current = this.#recipient(now, this.pass());
    if (current === undefined) return true;
    return current !== "nobody" && targetKey(current.target) === targetKey(queued.target) && current.why === queued.why;
  }

  #send(input: KeelNoticeInput, recipient: Recipient, listed: readonly OutsideKeelMember[], text: string): void {
    const { target } = recipient;
    const { item: { itemId }, refreshIntervalMs } = input;
    this.#pending.add(itemId);
    let withdrawn = false;
    // A refused or expired send waits one refresh interval, for this item and for any notice to the same pane.
    const settled = (written: boolean) => {
      this.#pending.delete(itemId);
      if (written || withdrawn) return;
      const floor = this.#now() + refreshIntervalMs;
      this.#itemFloors.set(itemId, floor);
      this.#targetFloors.set(targetKey(target), Math.max(floor, this.#targetFloors.get(targetKey(target)) ?? floor));
    };
    sendKeelNotice(this.#options.reports, target, text, {
      wanted: () => {
        withdrawn = !this.#stillFor(input, recipient);
        return !withdrawn;
      },
      written: this.#guarded(() => this.#record(itemId, listed)),
      settled: this.#guarded((outcome: ReportOutcome) => settled(outcome === "written")),
    });
  }

  #record(itemId: string, listed: readonly OutsideKeelMember[]): void {
    if (this.#stopped) return;
    const recorded = this.#options.store.recordKeelNotices(itemId, listed.map(({ issueRef }) => issueRef.externalId));
    if (recorded.kind === "busy") this.#diagnostics(`Tracked work: keel notice for ${itemId} was written but not recorded: the store was busy.`);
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

const toPane = (target: NoticeTarget | undefined, extra: Omit<Recipient, "target"> = {}): Recipient | undefined =>
  target === undefined ? undefined : { target, ...extra };

const missedText = (name: string, state: Exclude<OrchestratorReading["state"], "running" | "unknown">): string =>
  state === "ambiguous" ? ` More than one agent is named ${bounded(name, ORCHESTRATOR_NAME_MAX)}, its orchestrator.` : ` Its orchestrator ${bounded(name, ORCHESTRATOR_NAME_MAX)} is not running.`;

const targetKey = ({ nodeId, sessionId }: NoticeTarget): string => JSON.stringify([nodeId, sessionId]);

/** One line, whitespace collapsed and cut to `max`, never ending in half a surrogate pair. */
function bounded(text: string, max: number): string {
  const line = text.replace(/\s+/gu, " ").trim();
  return line.length <= max ? line : `${line.slice(0, max - 3).replace(/[\uD800-\uDBFF]$/u, "")}...`;
}

export function noticeText(projectName: string, source: KeelSource, listed: readonly OutsideKeelMember[], more: number): string {
  const count = listed.length + more;
  const tickets = listed.map(({ key, title }) => `${key} "${bounded(title, TITLE_MAX)}"`).join(", ");
  const branch = source.ref ?? "the default branch";
  return `Automated notice: ${count} open ${count === 1 ? "ticket" : "tickets"} in ${bounded(projectName, PROJECT_NAME_MAX)} ${count === 1 ? "is" : "are"} outside its keel: `
    + `${tickets}${more > 0 ? `, and ${more} more` : ""}. Keel: ${source.repository} ${KEEL_CHANGES_PATH}/${source.changeId}/tasks.md on ${branch}.`;
}
