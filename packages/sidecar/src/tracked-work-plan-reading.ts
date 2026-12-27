import type { ExternalRef, StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { isPlanMissing, keelObservation } from "./tracked-work-keel-notes.ts";
import { isFinished, tooOld, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import { keelLinkUnreadable, newestConfirmed, refKey, type ItemEvidence } from "./tracked-work-state.ts";

/*
 * The one place for what the plans and the ticket reads of several projects say together. The page, the waits, the
 * refresher, the board and may-start ask here, so they cannot judge one ticket by different things.
 */

type Present = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type PlanEntry = Readonly<{ item: TrackedItem; evidence: Pick<ItemEvidence, "project" | "keel"> }>;
type TicketEntry = Readonly<{ item: TrackedItem; evidence: Pick<ItemEvidence, "membership"> }>;

export const NO_PLAN: StoredSnapshot<"keel"> = { sections: [], tasks: [] };
export const NOT_STARTED: ReadonlySet<string> = new Set(["backlog", "unstarted"]);

/**
 * What a project's plan names. A failed read keeps the last accepted names, also behind a broken link; a file confirmed
 * missing names none. `unread` is why a plan that may name tickets was never read, or "unread" before its first try.
 */
export function planNames(item: TrackedItem, evidence: PlanEntry["evidence"]): Readonly<{ snapshot: StoredSnapshot<"keel"> | null; unread: string | null }> {
  const project = newestConfirmed(evidence.project);
  const keel = keelObservation(item, evidence);
  const none = { snapshot: null, unread: null };
  if (keel === undefined) {
    const broken = project === null || keelLinkUnreadable(item, project);
    // A deleted project names no plan any more, so its last one is looked up.
    const accepted = broken || project.outcome !== "read" ? newestConfirmed(evidence.keel ?? [])?.snapshot ?? null : null;
    return accepted === null && broken ? { snapshot: null, unread: "unread" } : { snapshot: accepted, unread: null };
  }
  if (!("latest" in keel)) return { snapshot: null, unread: "unread" };
  if (isPlanMissing(keel)) return none;
  if (keel.confirmed?.outcome === "read") return { snapshot: keel.confirmed.snapshot, unread: null };
  return { snapshot: null, unread: (keel.latest.outcome === "failed" ? keel.latest.failure : null) ?? "unread" };
}

/** What a ticket name stands for: an issue, no ticket at all (only Linear says so), or not known. */
export type Named = Readonly<{ kind: "issue"; issueRef: ExternalRef }> | Readonly<{ kind: "no-ticket" }> | Readonly<{ kind: "not-known" }>;

/** Whether a team of the connection has the prefix today. False also while the team list is unread. */
export type HasTeam = (connectionId: string, prefix: string) => boolean;

export type TicketNaming = Readonly<{
  named: (name: string) => Named;
  /** Every name the issue is known by, for the readers that only answer for keys: present, earlier, asked of Linear, then `also`. */
  namesOf: (issueRef: ExternalRef, also?: readonly string[]) => readonly string[];
  /** Whether `name` may mean this issue, also where it may mean another one too. */
  isNameOf: (issueRef: ExternalRef, name: string) => boolean;
  /** The key a member has now. A name only Linear answers keeps itself, which is what its answer is filed under. */
  memberKeyOf: (issueRef: ExternalRef) => string | undefined;
}>;

declare const resolved: unique symbol;
/** A plan whose every name that is known to be an issue reads as that issue's present key. Only `resolvePlan` makes one. */
export type ResolvedPlan = StoredSnapshot<"keel"> & Readonly<{ [resolved]: true; unknown: readonly string[] }>;

/** `unknown` lists the plan's names that stand for no known issue and are not known to stand for none. */
export function resolvePlan(snapshot: StoredSnapshot<"keel">, naming: TicketNaming): ResolvedPlan {
  const unknown: string[] = [];
  const tasks = snapshot.tasks.map((task) => {
    if (task.ticket === null) return task;
    const named = naming.named(task.ticket);
    if (named.kind === "not-known") unknown.push(task.ticket);
    const key = named.kind === "issue" ? naming.memberKeyOf(named.issueRef) : undefined;
    return key === undefined ? task : { ...task, ticket: key };
  });
  return { ...snapshot, tasks, unknown } as unknown as ResolvedPlan;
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
      const refs = new Set((plan.snapshot?.tasks ?? []).flatMap(({ ticket }) => {
        const named = ticket === null ? undefined : naming.named(ticket);
        return named?.kind === "issue" ? [refKey(named.issueRef)] : [];
      }));
      return { ...plan, resolved: resolvedPlan, names: (issueRef: ExternalRef) => refs.has(refKey(issueRef)) };
    });
  return {
    plans,
    isNamed: (issueRef: ExternalRef): boolean => plans.some((plan) => plan.names(issueRef)),
    mayBeNamed: plans.some(({ unread, resolved: read }) => unread !== null || (read?.unknown.length ?? 0) > 0),
  };
}

/**
 * The one place that turns a name (a plan's key, a lane's, a session's, a start's or a stored one) into an issue of the
 * connection. A member's present key wins over a member's earlier one, and Linear's answer to the name comes last. An
 * answer that failed or is too old is not known, except that a finished ticket keeps the name it was found by. Linear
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
  // An answer also tells the key the issue has now, which nothing may have asked for.
  const answeredAs = new Map<string, ExternalRef>();
  for (const [asked, { answer }] of outside) {
    if (!answer?.ticket) continue;
    const issueRef = { connectionId, externalId: answer.ticket.issueId };
    known(issueRef, asked);
    known(issueRef, answer.ticket.key);
    answeredAs.set(answer.ticket.key.toUpperCase(), issueRef);
  }
  const named = (name: string): Named => {
    const key = name.toUpperCase();
    const [issueRef, another] = (present.get(key) ?? earlier.get(key))?.values() ?? [];
    if (issueRef !== undefined) return another === undefined ? { kind: "issue", issueRef } : { kind: "not-known" };
    const entry = outside.get(key);
    const answer = entry?.answer;
    const current = answeredAs.get(key);
    if (entry === undefined && current !== undefined) return { kind: "issue", issueRef: current };
    if (answer == null || entry!.failure !== null) return { kind: "not-known" };
    const finished = answer.ticket !== null && isFinished(answer.ticket.category);
    if (!finished && tooOld(answer.readAt, now, staleAfterMs)) return { kind: "not-known" };
    if (answer.ticket !== null) return { kind: "issue", issueRef: { connectionId, externalId: answer.ticket.issueId } };
    return hasTeam(connectionId, key.slice(0, key.lastIndexOf("-"))) ? { kind: "no-ticket" } : { kind: "not-known" };
  };
  return { named, memberKeyOf: (issueRef) => keys.get(refKey(issueRef)),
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
