import type { ExternalRef, StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { isPlanMissing, keelObservation } from "./tracked-work-keel-notes.ts";
import { outsideMemberOf, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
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

/**
 * Which issues any plan on the project's connection names, its own first, and whether a plan that was never read may name
 * more. A plan may still use a moved ticket's old key, so each key also stands for the issue it resolves to.
 */
export function planNaming(item: TrackedItem, entries: readonly PlanEntry[], issueOf: (key: string) => ExternalRef | undefined, outside: OutsideEntries) {
  const { connectionId } = item.projectRef;
  const plans = [...entries.filter((entry) => entry.item.itemId === item.itemId), ...entries.filter((entry) => entry.item.itemId !== item.itemId
    && entry.item.abandonment === null && entry.item.projectRef.connectionId === connectionId)]
    .map((entry) => ({ itemId: entry.item.itemId, ...planNames(entry.item, entry.evidence) }));
  const named = plans.map((plan) => {
    const keys = new Set((plan.snapshot?.tasks ?? []).flatMap(({ ticket }) => ticket === null ? [] : [ticket.toUpperCase()]));
    const refs = new Set([...keys].flatMap((key) => {
      const issueRef = issueOf(key) ?? outsideMemberOf(outside, connectionId, key)?.issueRef;
      return issueRef === undefined ? [] : [refKey(issueRef)];
    }));
    return { ...plan, names: (ref: string, ticketKeys: readonly string[]) => refs.has(ref) || ticketKeys.some((key) => keys.has(key.toUpperCase())) };
  });
  return {
    plans: named,
    isNamed: (issueRef: ExternalRef, ticketKeys: readonly string[]): boolean => named.some((plan) => plan.names(refKey(issueRef), ticketKeys)),
    mayBeNamed: named.some(({ unread }) => unread !== null),
  };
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
