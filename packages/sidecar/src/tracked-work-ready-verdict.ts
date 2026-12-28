import type { StoredSnapshot, TrackedItem } from "@cairn/contract/tracked-work";
import type { OutsideEntry } from "./tracked-work-outside-tickets.ts";
import type { ResolvedPlan, ResolvedTask, TicketName } from "./tracked-work-plan-reading.ts";
import { descriptionWaitOf, judgeReadiness, openBlockers, outsideBlockerSnapshots, type BlockerSnapshot, type BlockerState, type DescriptionWait, type OpenBlockers, type PlanTaskHold, type ReadinessVerdict } from "./tracked-work-readiness.ts";
import { issueKeyOf, newestConfirmed, refKey, type IssueKey, type ItemEvidence } from "./tracked-work-state.ts";

type Member = Extract<StoredSnapshot<"membership">["members"][number], { presence: "present" }>;
type Holder = Readonly<{ item: TrackedItem; member: Member; membership: ItemEvidence["membership"][number] | Readonly<{ outcome: "unread" }> }>;

export type VerdictInput<Held extends Holder> = Readonly<{
  item: TrackedItem;
  evidence: Pick<ItemEvidence, "membership">;
  /** The plan and the project's members, both from a current read. */
  keel: ResolvedPlan;
  present: readonly Member[];
  placed: Readonly<{ tracked: ReadonlyMap<IssueKey, Held>; outside: ReadonlySet<IssueKey> }>;
  planned: ReadonlyMap<string, Readonly<{ state: string }>>;
  answered: ReadonlyMap<IssueKey, unknown>;
  outside: ReadonlyMap<IssueKey, OutsideEntry>;
  blockerState: BlockerState;
  holderIsCurrent: (item: TrackedItem) => boolean;
  /** Which read of a ticket counts; its blockers are looked up in that read. */
  newest?: ReadonlyMap<string, Readonly<{ readAt: number; byRef: ReadonlyMap<string, BlockerSnapshot> }>>;
}>;

/** The one reading of whether a ticket that is not started is ready, with or without a task of the plan. */
export function ticketVerdicts<Held extends Holder>({ item, evidence, keel, present, placed, planned, answered, outside, blockerState, holderIsCurrent, newest }: VerdictInput<Held>) {
  const ownByRef = new Map(present.map((member) => [refKey(member.issueRef), member]));
  const ownReadAt = Date.parse(newestConfirmed(evidence.membership)!.readAt);
  const tasks = new Map(keel.tasks.map((task) => [task.task, task]));
  /** The issue a row is matched by; none for a task without a ticket, a name nobody resolved, or two tasks of one ticket. */
  const issueKey = ({ issue, doubled }: TicketName): IssueKey | null => issue === null || doubled ? null : issueKeyOf(issue);
  const isCurrent = (ticket: TicketName): boolean => {
    const key = issueKey(ticket);
    if (key === null) return ticket.name === null;
    if (ownByRef.has(key)) return true;
    const holder = placed.tracked.get(key);
    return holder === undefined ? answered.has(key) && outside.get(key)?.failure === null : holderIsCurrent(holder.item);
  };
  const unheld = new Map([...placed.outside].flatMap((key) => {
    const found = outside.get(key)?.answer?.ticket;
    return found ? [[key, { issueRef: { connectionId: item.projectRef.connectionId, externalId: found.issueId }, identifier: found.key }] as const] : [];
  }));
  const memberOf = (task: ResolvedTask) => {
    const key = issueKey(task);
    return key === null ? undefined : ownByRef.get(key) ?? placed.tracked.get(key)?.member ?? unheld.get(key);
  };
  const planTasksOf = (task: ResolvedTask): PlanTaskHold[] =>
    earlierTasks(task, tasks).filter((earlier) => planned.get(earlier.task)!.state === "open" && isCurrent(earlier))
      .map(({ task: taskId, name }) => ({ task: taskId, ticket: name }));
  const planEventsOf = (task: ResolvedTask): string[] => task.waitsFor === undefined ? [] : [task.waitsFor];
  const earlierUnreadOf = (task: ResolvedTask): boolean => {
    const before = earlierTasks(task, tasks);
    return !before.every((earlier) => isCurrent(earlier)) || before.some((earlier) => planned.get(earlier.task)!.state === "unknown");
  };
  const holderMembers = new Map<string, ReadonlyMap<string, BlockerSnapshot>>();
  const ticketFactsOf = (ticket: TicketName): Readonly<{ descriptionWait: DescriptionWait; blockers: OpenBlockers }> => {
    const key = issueKey(ticket);
    if (key === null || !isCurrent(ticket)) return { descriptionWait: undefined, blockers: undefined };
    const ownMember = ownByRef.get(key);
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
    const blockers = outsideTicket.blockedBy === undefined ? undefined
      : openBlockers(outsideBlockerSnapshots(item.projectRef.connectionId, outsideTicket.blockedBy), null, blockerState, Date.parse(answer.readAt));
    return { descriptionWait: descriptionWaitOf(outsideTicket.descriptionWait), blockers };
  };
  /** The first ticket without a current read: the row's own, else one of an earlier task. */
  const unreadTicketOf = (ticket: TicketName, task: ResolvedTask): TicketName | undefined =>
    [ticket, ...earlierTasks(task, tasks)].find((read) => !isCurrent(read));
  /**
   * `placed.tracked` holds only tickets that the plan names, so a ticket of another project that no task names answers
   * "not read".
   */
  const verdictOf = (ticket: TicketName, task?: ResolvedTask): ReadinessVerdict => judgeReadiness({
    planTasks: task === undefined ? [] : planTasksOf(task),
    planEvents: task === undefined ? [] : planEventsOf(task),
    earlierTaskUnread: !isCurrent(ticket) || (task !== undefined && (earlierUnreadOf(task) || planned.get(task.task)!.state === "unknown")),
    ...ticketFactsOf(ticket),
  });
  return { verdictOf, unreadTicketOf, isCurrent, memberOf, planTasksOf, planEventsOf, earlierUnreadOf, unheld };
}

function earlierTasks(task: ResolvedTask, tasks: ReadonlyMap<string, ResolvedTask>): ResolvedTask[] {
  const found = new Set(task.dependsOn);
  for (const id of found) for (const earlier of tasks.get(id)!.dependsOn) found.add(earlier);
  return [...found].map((id) => tasks.get(id)!);
}
