import type { StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import { outsideMemberOf, type OutsideEntries } from "./tracked-work-outside-tickets.ts";
import { descriptionWaitOf, judgeReadiness, openBlockers, outsideBlockerSnapshots, type BlockerSnapshot, type BlockerState, type DescriptionWait, type OpenBlockers, type PlanTaskHold, type ReadinessVerdict } from "./tracked-work-readiness.ts";
import { newestConfirmed, refKey, type ItemEvidence } from "./tracked-work-state.ts";

type KeelTask = StoredSnapshot<"keel">["tasks"][number];
type Member = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type Holder = Readonly<{ item: TrackedItem; member: Member; membership: ItemEvidence["membership"][number] | Readonly<{ outcome: "unread" }> }>;

export type VerdictInput<Held extends Holder> = Readonly<{
  item: TrackedItem;
  evidence: Pick<ItemEvidence, "membership">;
  /** The plan and the project's members, both from a current read. */
  keel: StoredSnapshot<"keel">;
  present: readonly Member[];
  placed: Readonly<{ tracked: ReadonlyMap<string, Held>; outside: ReadonlySet<string> }>;
  planned: ReadonlyMap<string, Readonly<{ state: string }>>;
  answered: ReadonlyMap<string, unknown>;
  outside: OutsideEntries;
  blockerState: BlockerState;
  holderIsCurrent: (item: TrackedItem) => boolean;
  /** Which read of a ticket counts; its blockers are looked up in that read. */
  newest?: ReadonlyMap<string, Readonly<{ readAt: number; byRef: ReadonlyMap<string, BlockerSnapshot> }>>;
}>;

/** The one reading of whether a ticket that is not started is ready, with or without a task of the plan. */
export function ticketVerdicts<Held extends Holder>({ item, evidence, keel, present, placed, planned, answered, outside, blockerState, holderIsCurrent, newest }: VerdictInput<Held>) {
  const own = new Map(present.map((member) => [member.identifier.toUpperCase(), member]));
  const ownByRef = new Map(present.map((member) => [refKey(member.issueRef), member]));
  const ownReadAt = Date.parse(newestConfirmed(evidence.membership)!.readAt);
  const tasks = new Map(keel.tasks.map((task) => [task.task, task]));
  const isCurrent = (ticket: string | null): boolean => {
    if (ticket === null) return true;
    const key = ticket.toUpperCase();
    const holder = placed.tracked.get(key);
    return own.has(key) || (holder === undefined ? answered.has(key) && outside.get(key)?.failure === null : holderIsCurrent(holder.item));
  };
  const unheld = new Map([...placed.outside].flatMap((planKey) => {
    const found = outsideMemberOf(outside, item.projectRef.connectionId, planKey);
    return found === undefined ? [] : [[planKey, { ...found, planKey }] as const];
  }));
  const memberOf = ({ ticket }: KeelTask) => ticket === null ? undefined
    : own.get(ticket.toUpperCase()) ?? placed.tracked.get(ticket.toUpperCase())?.member ?? unheld.get(ticket.toUpperCase());
  const planTasksOf = (task: KeelTask): PlanTaskHold[] =>
    earlierTasks(task, tasks).filter((earlier) => planned.get(earlier.task)!.state === "open" && isCurrent(earlier.ticket))
      .map(({ task: taskId, ticket }) => ({ task: taskId, ticket }));
  const planEventsOf = (task: KeelTask): string[] => task.waitsFor === undefined ? [] : [task.waitsFor];
  const earlierUnreadOf = (task: KeelTask): boolean => {
    const before = earlierTasks(task, tasks);
    return !before.every((earlier) => isCurrent(earlier.ticket)) || before.some((earlier) => planned.get(earlier.task)!.state === "unknown");
  };
  const holderMembers = new Map<string, ReadonlyMap<string, BlockerSnapshot>>();
  const ticketFactsOf = (ticket: string | null): Readonly<{ descriptionWait: DescriptionWait; blockers: OpenBlockers }> => {
    if (ticket === null || !isCurrent(ticket)) return { descriptionWait: undefined, blockers: undefined };
    const key = ticket.toUpperCase();
    const ownMember = own.get(key);
    if (ownMember !== undefined) {
      const from = newest?.get(refKey(ownMember.issueRef));
      return { descriptionWait: descriptionWaitOf(ownMember.descriptionWait), blockers: openBlockers(ownMember.blockedBy, from?.byRef ?? ownByRef, blockerState, from?.readAt ?? ownReadAt) };
    }
    const holder = placed.tracked.get(key);
    if (holder !== undefined) {
      const confirmed = "latest" in holder.membership && holder.membership.confirmed?.outcome === "read" ? holder.membership.confirmed : null;
      if (confirmed === null) return { descriptionWait: undefined, blockers: undefined };
      const holderReadAt = Date.parse(confirmed.readAt);
      let membersOfHolder = holderMembers.get(holder.item.itemId);
      if (membersOfHolder === undefined) {
        membersOfHolder = new Map(confirmed.snapshot.members
          .flatMap((member) => member.presence === "present" ? [[refKey(member.issueRef), member] as const] : []));
        holderMembers.set(holder.item.itemId, membersOfHolder);
      }
      const from = newest?.get(refKey(holder.member.issueRef));
      return { descriptionWait: descriptionWaitOf(holder.member.descriptionWait), blockers: openBlockers(holder.member.blockedBy, from?.byRef ?? membersOfHolder, blockerState, from?.readAt ?? holderReadAt) };
    }
    const answer = outside.get(key)?.answer;
    const outsideTicket = answer?.ticket ?? null;
    if (answer == null || outsideTicket === null) return { descriptionWait: undefined, blockers: undefined };
    const movedOwn = ownByRef.get(refKey({ connectionId: item.projectRef.connectionId, externalId: outsideTicket.issueId }));
    if (movedOwn !== undefined) {
      return { descriptionWait: descriptionWaitOf(movedOwn.descriptionWait), blockers: openBlockers(movedOwn.blockedBy, ownByRef, blockerState, ownReadAt) };
    }
    const blockers = outsideTicket.blockedBy === undefined ? undefined
      : openBlockers(outsideBlockerSnapshots(item.projectRef.connectionId, outsideTicket.blockedBy), null, blockerState, Date.parse(answer.readAt));
    return { descriptionWait: descriptionWaitOf(outsideTicket.descriptionWait), blockers };
  };
  /** The first ticket without a current read: the row's own, else one of an earlier task. */
  const unreadTicketOf = (ticket: string, task: KeelTask): string | undefined =>
    [ticket, ...earlierTasks(task, tasks).map((earlier) => earlier.ticket)].find((key): key is string => key !== null && !isCurrent(key));
  /**
   * `placed.tracked` holds only tickets that the plan names, so a ticket of another project that no task names answers
   * "not read".
   */
  const verdictOf = (ticket: string | null, task?: KeelTask): ReadinessVerdict => judgeReadiness({
    planTasks: task === undefined ? [] : planTasksOf(task),
    planEvents: task === undefined ? [] : planEventsOf(task),
    earlierTaskUnread: !isCurrent(ticket) || (task !== undefined && (earlierUnreadOf(task) || planned.get(task.task)!.state === "unknown")),
    ...ticketFactsOf(ticket),
  });
  return { verdictOf, unreadTicketOf, isCurrent, memberOf, planTasksOf, planEventsOf, earlierUnreadOf, unheld };
}

function earlierTasks(task: KeelTask, tasks: ReadonlyMap<string, KeelTask>): KeelTask[] {
  const found = new Set(task.dependsOn);
  for (const id of found) for (const earlier of tasks.get(id)!.dependsOn) found.add(earlier);
  return [...found].map((id) => tasks.get(id)!);
}
