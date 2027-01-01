import type { PageMember, ProjectDetail, ReadyTicket } from "@cairn/contract/tracked-work-page";

type Keel = NonNullable<ProjectDetail["keel"]>;
export type KeelTask = Keel["tasks"][number];
type ExternalRef = PageMember["issueRef"];

/** The word for each pull request merge state. */
export const MERGE_WORDS = { open: "Open", merged: "Merged", "closed-unmerged": "Closed", "superseded-unmerged": "Superseded", missing: "Not found" } as const;

/** The word for each delivery stage of a finished ticket; an unfinished ticket has none. */
export const STAGE_WORDS = {
  "completed-not-merged": "Completed, not merged", merged: "Merged", "done-without-pr": "Done without a PR", pending: "Coming soon", unknown: "Unknown",
} as const;

export const refKey = (ref: ExternalRef): string => JSON.stringify([ref.connectionId, ref.externalId]);

export type TicketElsewhere = Extract<KeelTask["ticket"], { where: "tracked" | "external" }>;

/** The ticket of a task that another project holds, or that no tracked project holds; null when the task mapping covers it. */
export const ticketElsewhere = ({ ticket }: KeelTask): TicketElsewhere | null => (ticket?.where === "tracked" || ticket?.where === "external" ? ticket : null);

export const ownerName = (ticket: TicketElsewhere): string => (ticket.where === "external" ? "External" : ticket.projectName ?? "Other project");

export type TaskGroup = { label: string; tasks: readonly KeelTask[] };

/** Tasks in one keel state, grouped by section in the keel's section order. */
export function sectionGroups(keel: Keel, state: KeelTask["state"]): TaskGroup[] {
  return keel.sections
    .map((section) => ({
      label: `${section.section}. ${section.title}`,
      tasks: keel.tasks.filter((task) => task.section === section.section && task.state === state),
    }))
    .filter((group) => group.tasks.length > 0);
}

/** In-flight tasks whose ticket is in another project, tracked or not; the lanes above list only this project's started tickets. */
export const inFlightElsewhere = (keel: Keel): TaskGroup[] =>
  sectionGroups({ ...keel, tasks: keel.tasks.filter((task) => ticketElsewhere(task) !== null) }, "in-flight");

/** The keel tasks listed under Other open issues whatever project holds their ticket. */
export const listedGroups = (keel: Keel | null) => {
  const groups = (state: KeelTask["state"]) => (keel === null ? [] : sectionGroups(keel, state));
  return { ready: groups("ready"), waiting: groups("waiting"), "not-read": groups("not-read"), "not-found": groups("not-found") };
};

/** Open and not started: the Issues view lists started tickets with no lane under its lanes. */
const notStarted = (member: PageMember) => member.category !== "completed" && member.category !== "canceled" && member.category !== "started";

export function outsideKeel(detail: ProjectDetail): { openUnassigned: readonly PageMember[]; otherUnassigned: readonly PageMember[]; completed: readonly PageMember[] } {
  const members = detail.members ?? [];
  const mapped = new Set(detail.taskMapping.map((entry) => refKey(entry.issueRef)));
  const assigned = new Set(detail.assignments.flatMap((entry) => (entry.issueRef ? [refKey(entry.issueRef)] : [])));
  const outside = members.filter((member) => !mapped.has(refKey(member.issueRef)));
  const unassigned = outside.filter((member) => notStarted(member) && !assigned.has(refKey(member.issueRef)));
  return {
    openUnassigned: unassigned.filter((member) => detail.keel === null ? member.inAnotherKeel !== true : member.keelDrift === true),
    otherUnassigned: detail.keel === null ? [] : unassigned.filter((member) => member.keelDrift !== true),
    completed: outside.filter((member) => member.category === "completed" && member.postMergeStatus === undefined),
  };
}

/** The one lookup of a ready ticket's time or reason, by its task or by the ticket itself. */
export const readyTicketOf = ({ readyTickets }: ProjectDetail, task: string | null, issueRef: ExternalRef | null): ReadyTicket | undefined =>
  readyTickets?.find((ticket) => (task !== null && ticket.task === task) || (issueRef !== null && refKey(ticket.issueRef) === refKey(issueRef)));

/** The ready tickets that no row of Other open issues shows, so every ticket the project counts is on the page. */
export function readyWithoutRow(detail: ProjectDetail): ReadyTicket[] {
  const { keel } = detail;
  const groups = [...Object.values(listedGroups(keel)).flat(), ...(keel === null ? [] : inFlightElsewhere(keel))];
  const { openUnassigned, otherUnassigned } = outsideKeel(detail);
  const shown = new Set([...groups.flatMap(({ tasks }) => tasks.map(({ task }) => readyTicketOf(detail, task, null))),
    ...[...openUnassigned, ...otherUnassigned].map(({ issueRef }) => readyTicketOf(detail, null, issueRef))]);
  return (detail.readyTickets ?? []).filter((ticket) => !shown.has(ticket));
}

export function hasOtherOpen(detail: ProjectDetail): boolean {
  const keel = detail.keel;
  const { openUnassigned, otherUnassigned } = outsideKeel(detail);
  return Object.values(listedGroups(keel)).some((groups) => groups.length > 0) || (keel !== null && inFlightElsewhere(keel).length > 0)
    || openUnassigned.length > 0 || otherUnassigned.length > 0 || readyWithoutRow(detail).length > 0;
}

/** Each mapped ticket's delivery stage by keel task; a task whose ticket is not loaded has none. */
export function stagesByTask(detail: ProjectDetail): ReadonlyMap<string, PageMember["stage"]> {
  const stages = new Map((detail.members ?? []).map((member) => [refKey(member.issueRef), member.stage]));
  return new Map(detail.taskMapping.flatMap((entry) => { const stage = stages.get(refKey(entry.issueRef)); return stage === undefined ? [] : [[entry.task, stage] as const]; }));
}

/** The completed member with the latest completion time, or null when none has one. */
export function latestCompletion(members: readonly PageMember[]): PageMember | null {
  let latest: PageMember | null = null;
  for (const member of members) {
    if (member.category !== "completed" || member.postMergeStatus !== undefined || member.completedAt === null) continue;
    if (latest?.completedAt == null || Date.parse(member.completedAt) > Date.parse(latest.completedAt)) latest = member;
  }
  return latest;
}

/** How a ticket is named on this page: its keel task number when one is proven, else its key. */
export function ticketNames(detail: ProjectDetail): (ref: ExternalRef) => { task: string | null; identifier: string } {
  const tasks = new Map(detail.taskMapping.map((entry) => [refKey(entry.issueRef), entry.task]));
  const identifiers = new Map((detail.members ?? []).map((member) => [refKey(member.issueRef), member.identifier]));
  return (ref) => ({ task: tasks.get(refKey(ref)) ?? null, identifier: identifiers.get(refKey(ref)) ?? ref.externalId });
}

/** Open tickets with an open blocker or an open earlier task, in member order; the project's blocked count counts these. */
export function blockedMembers(members: readonly PageMember[]): PageMember[] {
  return members.filter((member) => (member.category !== "completed" || member.postMergeStatus !== undefined) && member.category !== "canceled"
    && (member.blockedBy.length > 0 || member.earlierTasks !== undefined));
}
