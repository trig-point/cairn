import type { LinearQuotaKind } from "./tracked-work-linear-quota.ts";
import { workflowCategorySchema, type ExternalRef, type WorkflowCategory } from "@cairn/contract/tracked-work";
import type { ReadCost } from "./tracked-work-drivers.ts";
import { issueKeyOf, type IssueKey } from "./tracked-work-keys.ts";

/** How long an answer about a ticket that no tracked project holds is kept before it is asked again. */
export const OUTSIDE_TICKET_MS = 30 * 60_000;

/** A blocking issue on an outside ticket, keyed by Linear's issue ID so renames still match. */
export type OutsideBlocker = Readonly<{ issueId: string; identifier: string; category: WorkflowCategory }>;
/** The ticket as Linear holds it now. A ticket that moved to another team has a new `key`; the plan still names the old one. */
export type OutsideTicket = Readonly<{
  issueId: string;
  key: string;
  url: string;
  statusName: string;
  updatedAt?: string;
  category: WorkflowCategory;
  /** Absent on entries stored before blockers were read; empty means read with none. */
  blockedBy?: readonly OutsideBlocker[];
  /** Absent on entries stored before description waits were read; null means read with none. */
  descriptionWait?: string | null;
  /** The untracked Linear project holding this ticket, when the read carried it and the ticket has one. */
  projectName?: string;
  projectUrl?: string;
}>;
/** `ticket` is null when Linear has no ticket with this key, or has it only in the trash. */
type OutsideAnswer = Readonly<{ readAt: string; ticket: OutsideTicket | null }>;
/** What is known about one asked key. A failure is kept beside the last answer and never replaces it. */
export type OutsideEntry = Readonly<{ answer: OutsideAnswer | null; failure: Readonly<{ at: string; reason: string }> | null }>;
/** One connection's entries by the uppercase key its plans name. */
export type OutsideEntries = ReadonlyMap<string, OutsideEntry>;

type TicketAnswer = Readonly<{ kind: "answered"; ticket: OutsideTicket | null }> | Readonly<{ kind: "failed"; reason: string }>;
/** One answer per asked key, so one key's failure leaves the others' answers. `askedAt` is when each answer's own request began. */
export type OutsideReads = Readonly<{ reads: ReadonlyMap<string, TicketAnswer>; cost: ReadCost; askedAt?: ReadonlyMap<string, string> }>;
export type OutsideTicketReader = Readonly<{ readTickets(keys: readonly string[], signal: AbortSignal, kind?: LinearQuotaKind): Promise<OutsideReads> }>;

export const readsOutsideTickets = <Driver extends object>(driver: Driver): driver is Driver & OutsideTicketReader => "readTickets" in driver;

const isFinished = (category: WorkflowCategory): boolean => category === "completed" || category === "canceled";

/**
 * One answer for each issue: the latest begun, unfailed on a tie, with its own failure, under every key answered
 * with the issue and under the key it has now. A key that says something else keeps it only while that is as new.
 */
export function oneAnswerPerIssue(entries: OutsideEntries): OutsideEntries {
  const latest = new Map<string, OutsideEntry>();
  for (const entry of entries.values()) {
    const { ticket, readAt } = entry.answer ?? {};
    if (!ticket) continue;
    const held = latest.get(ticket.issueId);
    const later = held === undefined ? 1 : Date.parse(readAt!) - Date.parse(held.answer!.readAt);
    if (later > 0 || later === 0 && entry.failure === null) latest.set(ticket.issueId, entry);
  }
  const merged = new Map([...entries].map(([key, entry]) => [key, latest.get(entry.answer?.ticket?.issueId ?? "") ?? entry]));
  for (const entry of latest.values()) {
    const key = entry.answer!.ticket!.key.toUpperCase();
    const there = merged.get(key);
    if (there?.answer == null || Date.parse(entry.answer!.readAt) > Date.parse(there.answer.readAt)) merged.set(key, entry);
  }
  return merged;
}

/** The entries by the issue they were answered with; `oneAnswerPerIssue` leaves one for each. */
export function entriesByIssue(entries: OutsideEntries, connectionId: string): ReadonlyMap<IssueKey, OutsideEntry> {
  return new Map([...entries.values()].flatMap((entry) => {
    const ticket = entry.answer?.ticket;
    return ticket ? [[issueKeyOf({ connectionId, externalId: ticket.issueId }), entry] as const] : [];
  }));
}

/** The issue behind a plan's uppercase key, by Linear's id, under the key it has now. */
export function outsideMemberOf(entries: OutsideEntries, connectionId: string, key: string): Readonly<{ issueRef: ExternalRef; identifier: string }> | undefined {
  const ticket = entries.get(key)?.answer?.ticket;
  return ticket ? { issueRef: { connectionId, externalId: ticket.issueId }, identifier: ticket.key } : undefined;
}

/** Whether an answer about an open or missing ticket no longer counts. */
export const tooOld = (readAt: string, now: number, staleAfterMs: number | null): boolean =>
  staleAfterMs !== null && now - Date.parse(readAt) > OUTSIDE_TICKET_MS + staleAfterMs;

/** One page or board pass asks for a connection's entries many times; the store is read for the first only. */
export function readOncePerConnection(read: (connectionId: string) => OutsideEntries): (connectionId: string) => OutsideEntries {
  const known = new Map<string, OutsideEntries>();
  return (connectionId) => {
    const entries = known.get(connectionId) ?? read(connectionId);
    known.set(connectionId, entries);
    return entries;
  };
}

/**
 * Each answered key's category at `now`. A finished ticket stays finished, while an open or started one expires
 * once it is older than `OUTSIDE_TICKET_MS` plus the stale limit; with a null limit it never does.
 */
export function outsideCategories<Key extends string>(entries: ReadonlyMap<Key, OutsideEntry>, now: number, staleAfterMs: number | null): ReadonlyMap<Key, WorkflowCategory> {
  return new Map([...entries].flatMap(([key, { answer }]): [Key, WorkflowCategory][] => {
    if (answer === null || answer.ticket === null) return [];
    const { category } = answer.ticket;
    return tooOld(answer.readAt, now, staleAfterMs) && !isFinished(category) ? [] : [[key, category]];
  }));
}

/**
 * The keys to ask now: failed ones first, then those never asked, then those whose answer is `aged`. Keys that Linear did
 * not find go last, together, because one of them makes its whole batch be asked again key by key.
 */
export function dueOutsideKeys(outside: ReadonlySet<string>, entries: OutsideEntries, aged: (readAt: string) => boolean): string[] {
  const rank = (key: string): number | null => {
    const entry = entries.get(key);
    if (entry === undefined) return 1;
    if (entry.failure !== null) return 0;
    if (entry.answer === null) return 1;
    const { ticket } = entry.answer;
    if (ticket !== null && (ticket.blockedBy === undefined || ticket.descriptionWait === undefined)) return 1;
    return !aged(entry.answer.readAt) ? null : ticket === null ? 3 : 2;
  };
  return [...outside].flatMap((key) => { const order = rank(key); return order === null ? [] : [{ key, order }]; })
    .sort((left, right) => left.order - right.order).map(({ key }) => key);
}

/**
 * The entries after a read pass that began at `passAt`, without the keys that no plan names any more. A key that stays
 * first takes its issue's newest answer and failure, so dropping the asked key loses nothing.
 */
export function withOutsideReads(entries: OutsideEntries, named: ReadonlySet<string>, reads: OutsideReads["reads"], passAt: string, askedAt: ReadonlyMap<string, string>): OutsideEntries {
  const next = new Map([...oneAnswerPerIssue(entries)].filter(([key]) => named.has(key)));
  for (const [key, read] of reads) {
    const at = askedAt.get(key) ?? passAt;
    next.set(key, read.kind === "answered" ? { answer: { readAt: at, ticket: read.ticket }, failure: null }
      : { answer: next.get(key)?.answer ?? null, failure: { at, reason: read.reason } });
  }
  return next;
}

export const encodeOutsideEntries = (entries: OutsideEntries): string => JSON.stringify(Object.fromEntries(entries));

export function decodeOutsideEntries(json: string): OutsideEntries {
  return new Map(Object.entries(record(JSON.parse(json))).map(([key, value]): [string, OutsideEntry] => {
    const { answer, failure } = record(value);
    return [key, { answer: answer === null ? null : decodeAnswer(record(answer)), failure: failure === null ? null : decodeFailure(record(failure)) }];
  }));
}

function decodeAnswer({ readAt, ticket }: Record<string, unknown>): OutsideAnswer {
  if (ticket === null) return { readAt: time(readAt), ticket };
  const { issueId, key, url, statusName, category, blockedBy, descriptionWait, updatedAt, projectName, projectUrl } = record(ticket);
  return { readAt: time(readAt), ticket: {
    issueId: text(issueId), key: text(key), url: text(url), statusName: text(statusName), category: workflowCategorySchema.parse(category),
    ...(updatedAt === undefined ? {} : { updatedAt: time(updatedAt) }),
    ...(blockedBy === undefined ? {} : { blockedBy: decodeBlockers(blockedBy) }),
    ...(descriptionWait === undefined ? {} : { descriptionWait: descriptionWait === null ? null : text(descriptionWait) }),
    ...(projectName === undefined ? {} : { projectName: text(projectName) }),
    ...(projectUrl === undefined ? {} : { projectUrl: text(projectUrl) }),
  } };
}

function decodeBlockers(value: unknown): readonly OutsideBlocker[] {
  if (!Array.isArray(value)) return unreadable();
  return value.map((entry) => {
    const { issueId, identifier, category } = record(entry);
    return { issueId: text(issueId), identifier: text(identifier), category: workflowCategorySchema.parse(category) };
  });
}

const decodeFailure = ({ at, reason }: Record<string, unknown>) => ({ at: time(at), reason: text(reason) });

const unreadable = (): never => { throw new Error("Tracked work outside tickets unreadable"); };
const record = (value: unknown): Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : unreadable();
const text = (value: unknown): string => typeof value === "string" && value !== "" ? value : unreadable();
const time = (value: unknown): string => Number.isNaN(Date.parse(text(value))) ? unreadable() : text(value);
