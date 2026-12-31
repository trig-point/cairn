import type { ExternalRef, StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { isPlanMissing, keelObservation } from "./tracked-work-keel-notes.ts";
import { tooOld, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import { keelLinkUnreadable, newestConfirmed, refKey, type ItemEvidence, type ResolvedPlan, type ResolvedTask, type ResolvePlan } from "./tracked-work-state.ts";
export type { ResolvedPlan, ResolvedTask, ResolvePlan };

/*
 * The one place for what the plans and the ticket reads of several projects say together. The page, the waits, the
 * board and the notices ask here, so they cannot judge one ticket by different things.
 */

type Present = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type PlanEntry = Readonly<{ item: TrackedItem; evidence: Pick<ItemEvidence, "project" | "keel"> }>;
type TicketEntry = Readonly<{ item: TrackedItem; evidence: Pick<ItemEvidence, "membership"> }>;

export const NO_PLAN = { sections: [], tasks: [], unknown: [] } as unknown as ResolvedPlan;
export const NOT_STARTED: ReadonlySet<string> = new Set(["backlog", "unstarted"]);

export type PlanDoubt = Readonly<{ kind: "clear" }> | Readonly<{ kind: "unread"; reason: string; names: "named" | "not-named" | "unknown" }>;

export function planDoubt(own: PlanDoubt, others: readonly PlanDoubt[], holding: boolean, notBegun: boolean, doubled: boolean, mayBeNamed: boolean): string | null {
  if (own.kind === "unread" && own.names !== "not-named") return own.reason;
  const hidden = others.find((plan) => plan.kind === "unread" && (plan.names === "unknown" ? !holding : plan.names === "named"));
  if (hidden?.kind === "unread") return hidden.reason;
  return notBegun && (doubled || !holding && mayBeNamed) ? "ticket-not-read" : null;
}

/**
 * What a project's plan names. A failed read keeps the last accepted names, also behind a broken link; a file confirmed
 * missing names none. `unread` is why a plan that may name tickets was never read, or "unread" before its first try.
 */
export function planNames(item: TrackedItem, evidence: PlanEntry["evidence"]): Readonly<{ snapshot: StoredSnapshot<"keel"> | null; unread: string | null; ofProject?: true }> {
  const project = newestConfirmed(evidence.project);
  const keel = keelObservation(item, evidence);
  const none = { snapshot: null, unread: null };
  if (keel === undefined) {
    const broken = project === null || keelLinkUnreadable(item, project);
    // A deleted project names no plan any more, so its last one is looked up.
    const accepted = broken || project.outcome !== "read" ? newestConfirmed(evidence.keel ?? [])?.snapshot ?? null : null;
    if (accepted !== null || !broken) return { snapshot: accepted, unread: null };
    if (project !== null) return { snapshot: null, unread: "keel-link-unreadable" };
    const latest = evidence.project[0]?.latest;
    return { snapshot: null, unread: latest?.outcome === "failed" ? latest.failure ?? "read-error" : "unread", ofProject: true };
  }
  if (!("latest" in keel)) return { snapshot: null, unread: "unread" };
  if (isPlanMissing(keel)) return none;
  if (keel.confirmed?.outcome === "read") return { snapshot: keel.confirmed.snapshot, unread: null };
  return { snapshot: null, unread: (keel.latest.outcome === "failed" ? keel.latest.failure : null) ?? "unread" };
}

/** What a ticket name stands for: an issue, no ticket at all (only Linear says so), or not known. */
type Named = Readonly<{ kind: "issue"; issueRef: ExternalRef }> | Readonly<{ kind: "no-ticket" }> | Readonly<{ kind: "not-known" }>;

/** Whether a team of the connection has the prefix today. False also while the team list is unread. */
export type HasTeam = (connectionId: string, prefix: string) => boolean;

export type TicketNaming = Readonly<{
  named: (name: string) => Named;
  /** Every name the issue is known by, for the readers that only answer for keys: present, earlier, asked of Linear, then `also`. */
  namesOf: (issueRef: ExternalRef, also?: readonly string[]) => readonly string[];
  /** The key a tracked member has now. */
  memberKeyOf: (issueRef: ExternalRef) => string | undefined;
  /** Whether `name` may mean this issue, also where it may mean another one too. */
  isNameOf: (issueRef: ExternalRef, name: string) => boolean;
}>;

/** A ticket as a reader holds it: a plan's task, or a member standing without one. */
export type TicketName = Readonly<{ name: string | null; key: string | null; issue: ExternalRef | null; doubled?: true }>;
/** What outside answers are filed under, and what a name without a key is still shown and asked by. */
export const askedAs = ({ name, key, doubled }: TicketName): string | null => doubled ? null : key ?? name?.toUpperCase() ?? null;
/** A tracked member's own name. */
export const ownName = ({ identifier, issueRef }: Readonly<{ identifier: string; issueRef: ExternalRef }>): TicketName => ({ name: identifier, key: identifier.toUpperCase(), issue: issueRef });

/**
 * `listed` is the member list the reader matches against, the asking project's own: two projects may hold reads of
 * different age, so the key is the one in that list, else in another tracked list, else the plan's own name.
 * `unknown` lists the names that stand for no known issue and are not known to stand for none.
 */
export function resolvePlan(snapshot: StoredSnapshot<"keel">, naming: TicketNaming, listed: readonly Readonly<{ issueRef: ExternalRef; identifier: string }>[] = []): ResolvedPlan {
  const own = new Map(listed.map(({ issueRef, identifier }) => [refKey(issueRef), identifier]));
  const unknown: string[] = [];
  const tasks = snapshot.tasks.map(({ ticket, ...task }): ResolvedTask => {
    const named = ticket === null ? undefined : naming.named(ticket);
    if (named?.kind === "not-known") unknown.push(ticket!);
    const issue = named?.kind === "issue" ? named.issueRef : null;
    return { ...task, name: ticket, issue, key: issue === null ? null : (own.get(refKey(issue)) ?? naming.memberKeyOf(issue) ?? ticket!).toUpperCase() };
  });
  // Two tasks of one ticket judge neither. The plan still names it, so `issue` stays.
  const twice = new Set([...Map.groupBy(tasks.filter(({ issue }) => issue !== null), ({ issue }) => refKey(issue!))].flatMap(([ref, same]) => same.length > 1 ? [ref] : []));
  const judged = tasks.map((task): ResolvedTask => task.issue !== null && twice.has(refKey(task.issue)) ? { ...task, key: null, doubled: true } : task);
  return { ...snapshot, tasks: judged, unknown } as unknown as ResolvedPlan;
}

/**
 * Which issues any plan on the project's connection names, its own first. `mayBeNamed` while a plan was never read or
 * names a ticket that is not known: that could be any of them.
 */
export function planNaming(item: TrackedItem, entries: readonly PlanEntry[], naming: TicketNaming) {
  const { connectionId } = item.projectRef;
  const plans = [...entries.filter((entry) => entry.item.itemId === item.itemId), ...entries.filter((entry) => entry.item.itemId !== item.itemId
    && entry.item.abandonment === null && entry.item.projectRef.connectionId === connectionId)]
    .map((entry) => ({ itemId: entry.item.itemId, ...planNames(entry.item, entry.evidence) }))
    .map((plan) => {
      const resolvedPlan = plan.snapshot === null ? null : resolvePlan(plan.snapshot, naming);
      const refs = new Set((resolvedPlan?.tasks ?? []).flatMap(({ issue }) => issue === null ? [] : [refKey(issue)]));
      return { ...plan, resolved: resolvedPlan, names: (issueRef: ExternalRef) => refs.has(refKey(issueRef)) };
    });
  return {
    plans,
    isNamed: (issueRef: ExternalRef): boolean => plans.some((plan) => plan.names(issueRef)),
    isDoubled: (issueRef: ExternalRef): boolean => plans.some(({ resolved: read }) => read?.tasks.some(({ doubled, issue }) => doubled && refKey(issue!) === refKey(issueRef)) === true),
    mayBeNamed: plans.some(({ unread, resolved: read }) => unread !== null || (read?.unknown.length ?? 0) > 0),
  };
}

/**
 * The one place that turns a name (a plan's key, a lane's, a session's, a start's or a stored one) into an issue of the
 * connection. A member's present key wins over a member's earlier one, and Linear's answer to the name comes last. A name
 * once answered with an issue keeps it. Linear
 * says "no such ticket" also for a renamed team's old key, so that counts only for a prefix a team has today.
 */
export function ticketNaming(entries: readonly TicketEntry[], connectionId: string, outside: OutsideEntries,
  { now, staleAfterMs, hasTeam }: Readonly<{ now: number; staleAfterMs: number | null; hasTeam: HasTeam }>): TicketNaming {
  const present = new Map<string, Map<string, ExternalRef>>();
  const earlier = new Map<string, Map<string, ExternalRef>>();
  const names = new Map<string, Set<string>>();
  const keys = new Map<string, string>();
  const known = (issueRef: ExternalRef, name: string) => names.set(refKey(issueRef), (names.get(refKey(issueRef)) ?? new Set<string>()).add(name.toUpperCase()));
  const record = (index: typeof present, name: string, issueRef: ExternalRef) => {
    index.set(name.toUpperCase(), (index.get(name.toUpperCase()) ?? new Map<string, ExternalRef>()).set(refKey(issueRef), issueRef));
    known(issueRef, name);
  };
  for (const { evidence } of entries) {
    for (const member of newestConfirmed(evidence.membership)?.snapshot?.members ?? []) {
      if (member.presence !== "present" || member.issueRef.connectionId !== connectionId) continue;
      record(present, member.identifier, member.issueRef);
      keys.set(refKey(member.issueRef), member.identifier);
      for (const name of member.previousIdentifiers ?? []) record(earlier, name, member.issueRef);
    }
  }
  for (const [asked, { answer }] of outside) {
    if (!answer?.ticket) continue;
    const issueRef = { connectionId, externalId: answer.ticket.issueId };
    known(issueRef, asked);
    known(issueRef, answer.ticket.key);
  }
  const named = (name: string): Named => {
    const key = name.toUpperCase();
    const [issueRef, another] = (present.get(key) ?? earlier.get(key))?.values() ?? [];
    if (issueRef !== undefined) return another === undefined ? { kind: "issue", issueRef } : { kind: "not-known" };
    const entry = outside.get(key);
    const answer = entry?.answer;
    if (answer == null) return { kind: "not-known" };
    // Which issue a name stands for does not change with a later failure or with age; those belong to the issue's entry.
    if (answer.ticket !== null) return { kind: "issue", issueRef: { connectionId, externalId: answer.ticket.issueId } };
    // A ticket can appear later, so "no such ticket" has to be current.
    if (entry!.failure !== null || tooOld(answer.readAt, now, staleAfterMs)) return { kind: "not-known" };
    return hasTeam(connectionId, key.slice(0, key.lastIndexOf("-"))) ? { kind: "no-ticket" } : { kind: "not-known" };
  };
  // The list of a project given up is never read again, so a counted read's key goes before it.
  const newest = newestReads(entries);
  return { named, memberKeyOf: (issueRef) => newest.get(refKey(issueRef))?.member.identifier ?? keys.get(refKey(issueRef)),
    isNameOf: (issueRef, name) => names.get(refKey(issueRef))?.has(name.toUpperCase()) === true, namesOf: (issueRef, also = []) => [...new Set([...names.get(refKey(issueRef)) ?? [], ...also.map((name) => name.toUpperCase())])] };
}

export type NewestRead = Readonly<{ member: Present; itemId: string; startedAt: number; readAt: number; byRef: ReadonlyMap<string, Present> }>;

/**
 * The projects whose ticket reads count: the one asking, first, and every other the operator has not given up. Ticket
 * reads and blocker states both take this list.
 */
export const countedFor = <Entry extends Readonly<{ item: TrackedItem }>>(entries: readonly Entry[], asking?: string): Entry[] => [
  ...entries.filter(({ item }) => item.itemId === asking),
  ...entries.filter(({ item }) => item.itemId !== asking && item.abandonment === null),
];

/**
 * For each issue, the confirmed ticket read that started last among those that list it, by `refKey`: a moved ticket is
 * what that read says and belongs to that project alone. A read without the ticket says only that its project lacks it.
 * The asking project wins a tie, then the first entry.
 */
export function newestReads(entries: readonly TicketEntry[], asking?: string): ReadonlyMap<string, NewestRead> {
  const newest = new Map<string, NewestRead>();
  for (const { item, evidence } of countedFor(entries, asking)) {
    const read = newestConfirmed(evidence.membership);
    if (read === null) continue;
    // A project's tickets are read page by page, so a ticket may be as old as the start of its read.
    const startedAt = Date.parse(read.startedAt);
    const byRef = new Map((read.snapshot?.members ?? []).flatMap((member) => member.presence === "present" ? [[refKey(member.issueRef), member] as const] : []));
    for (const [ref, member] of byRef) if (startedAt > (newest.get(ref)?.startedAt ?? -Infinity)) newest.set(ref, { member, itemId: item.itemId, startedAt, readAt: Date.parse(read.readAt), byRef });
  }
  return newest;
}

/** A project's members as the newest read of each has them. One that another project lists by now keeps its place here, with that read's state. */
export const asNewestRead = (present: readonly Present[], newest: ReadonlyMap<string, NewestRead>): readonly Present[] =>
  present.map((member) => newest.get(refKey(member.issueRef))?.member ?? member);

/**
 * The entrance for the readers of a plan outside the ready passes: one naming per connection, made of these items' lists
 * and the outside answers. Which issue an answer is about does not age, so none is too old here.
 */
export function planResolver(entries: readonly TicketEntry[], outsideOf: (connectionId: string) => OutsideEntries = () => new Map()): (item: TrackedItem) => ResolvePlan {
  const namings = new Map<string, TicketNaming>();
  return ({ projectRef: { connectionId } }) => (snapshot, listed) => {
    const naming = namings.get(connectionId) ?? namings.set(connectionId,
      ticketNaming(entries, connectionId, outsideOf(connectionId), { now: 0, staleAfterMs: null, hasTeam: () => false })).get(connectionId)!;
    return resolvePlan(snapshot, naming, listed ?? []);
  };
}
