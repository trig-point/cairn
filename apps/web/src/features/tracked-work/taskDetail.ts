import type { ExternalRef } from "@cairn/contract/tracked-work";
import { readyTicketText, type PageMember, type ProjectDetail } from "@cairn/contract/tracked-work-page";

import { formatEastern } from "../../shared/easternTime.ts";
import { MAP_STYLE } from "../../shared/keel-map/mapStyle.ts";

import { issuesByLane, ROW_STATE_WORDS, UNKEELED_LABEL, type IssueRow, type TaskOpenRequest } from "./issues/issuesModel.ts";
import { ownerName, readyTicketOf, ticketElsewhere, type TicketElsewhere } from "./issuesBottomModel.ts";
import { splitTaskText, type TaskTextPart } from "./taskText.ts";

type KeelTask = NonNullable<ProjectDetail["keel"]>["tasks"][number];

/** One class change as the panel reads it; `reason` is the reclassification comment's reason, or why there is none. */
type HistoryLine = Readonly<{ key: string; when: string; change: string; actor: string | null; reason: string | null }>;
export type TaskHistory = Readonly<{ lines: readonly HistoryLine[]; notes: readonly string[] }>;

/** A ticket without a mapped task shows the Unkeeled label when the project has a keel. */
export type TaskDetail = Readonly<{
  key: string;
  task: string | null;
  keel: typeof UNKEELED_LABEL | null;
  title: string;
  flag: KeelTask["flag"];
  section: string | null;
  wave: string | null;
  state: string;
  /** The outside event a keel task waits for. */
  waitsFor: string | null;
  /** The unread or missing tickets a keel task comes after. */
  afterUnread: string | null;
  complexity: string | null;
  lane: string | null;
  /** The Issues rows that open this panel, so it shows their state as they do. */
  rows: readonly IssueRow[];
  prerequisites: readonly string[] | null;
  blocks: readonly string[] | null;
  ticket: Readonly<{ identifier: string; url: string }> | null;
  /** The task's ticket when it is outside this project; `ticket` is then null. */
  elsewhere: TicketElsewhere | null;
  parts: readonly TaskTextPart[];
  /** Null when the ticket has no class change and no unreadable reclassification comment. */
  history: TaskHistory | null;
}>;

const UNKNOWN = "Unknown";
const sameRef = (left: ExternalRef, right: ExternalRef) => left.connectionId === right.connectionId && left.externalId === right.externalId;
const spoken = (word: string) => {
  const spaced = word.replaceAll("-", " ");
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
};

/** The Issues row's words for a counted ready ticket, so the panel says the same; null for any other. */
function readyText(detail: ProjectDetail, task: string | null, issueRef: ExternalRef | null): string | null {
  const ready = readyTicketOf(detail, task, issueRef);
  return ready === undefined ? null : readyTicketText(ready, formatEastern);
}

/** Lanes on the task itself win over lanes on its ticket; with neither, a task with no proven ticket stays Unknown. */
function laneText(detail: ProjectDetail, issueRef: ExternalRef | null, taskNumber: string | null, lanesSetUp: boolean): string | null {
  const category = member(detail, issueRef)?.category;
  if (category === "completed" || category === "canceled") return null;
  const { assignments } = detail;
  const onTask = taskNumber === null ? [] : assignments.filter((entry) => entry.task === taskNumber);
  const matches = onTask.length > 0 || issueRef === null
    ? onTask
    : assignments.filter((entry) => entry.issueRef !== null && sameRef(entry.issueRef, issueRef));
  if (matches.length === 0 && issueRef === null) return UNKNOWN;
  return matches.length > 0 ? matches.map((entry) => `${entry.lane.name} · ${ROW_STATE_WORDS[entry.rowState]}`).join(", ") : lanesSetUp ? "No lane" : "Lanes not set up";
}

function rowsOpening(detail: ProjectDetail, request: TaskOpenRequest): readonly IssueRow[] {
  return issuesByLane(detail, null).flatMap((group) => group.rows).filter(({ request: opened }) => request.kind === "task"
    ? opened?.kind === "task" && opened.task === request.task
    : opened?.kind === "ticket" && sameRef(opened.issueRef, request.issueRef));
}

const WITHOUT_REASON = { none: "no reason recorded", "not-read": "reason not read", truncated: "too many comments to read the reason" } as const;
const counted = (count: number, one: string, many: string) => count === 0 ? [] : [`${count} ${count === 1 ? one : many}`];

function historyOf(ticket: PageMember | undefined): TaskHistory | null {
  const changes = ticket?.classChanges;
  if (changes === undefined) return null;
  const lines = changes.records.map((change, index): HistoryLine => {
    const when = formatEastern(change.changedAt);
    const key = `${index}:${change.changedAt}`;
    if (change.record === "unreadable") return { key, when, change: "Class change unreadable", actor: null, reason: null };
    const swap = `${change.from} to ${change.to}`;
    return change.record === "matched" ? { key, when, change: swap, actor: change.actor, reason: change.reason } : { key, when, change: swap, actor: null, reason: WITHOUT_REASON[change.record] };
  });
  return { lines, notes: [...counted(changes.earlier, "earlier class change not shown", "earlier class changes not shown"),
    ...counted(changes.unreadableComments, "reclassification comment unreadable", "reclassification comments unreadable")] };
}

function member(detail: ProjectDetail, issueRef: ExternalRef | null) {
  return issueRef ? detail.members?.find((entry) => sameRef(entry.issueRef, issueRef)) : undefined;
}

function keelTaskDetail(detail: ProjectDetail, taskNumber: string, lanesSetUp: boolean): TaskDetail | null {
  const { keel } = detail;
  if (keel === null) return null;
  const task = keel.tasks.find((entry) => entry.task === taskNumber);
  if (!task) return null;
  const section = keel.sections.find((entry) => entry.section === task.section);
  const issueRef = detail.taskMapping.find((entry) => entry.task === taskNumber)?.issueRef ?? null;
  const ticket = member(detail, issueRef);
  const elsewhere = ticketElsewhere(task);
  const lane = laneText(detail, issueRef, task.task, lanesSetUp);
  return {
    key: `task:${task.task}`,
    task: task.task,
    keel: null,
    title: task.title,
    flag: task.flag,
    section: section ? `${section.section}. ${section.title}` : String(task.section),
    wave: String(task.wave),
    state: task.notRead === undefined ? spoken(task.state) : `${spoken(task.state)}: ${MAP_STYLE.notReadReason(task.notRead)}`,
    waitsFor: task.waitsFor ?? null,
    afterUnread: task.afterUnread === undefined ? null : MAP_STYLE.afterUnread(task.afterUnread),
    complexity: task.complexity,
    lane: lane === null || (elsewhere?.where === "tracked" && (elsewhere.category === "completed" || elsewhere.category === "canceled"))
      ? null : readyText(detail, task.task, issueRef) ?? (elsewhere?.where === "tracked" ? `See ${ownerName(elsewhere)}` : lane),
    rows: rowsOpening(detail, { kind: "task", task: task.task }),
    prerequisites: task.dependsOn,
    blocks: keel.tasks.filter((entry) => entry.dependsOn.includes(taskNumber)).map((entry) => entry.task),
    ticket: ticket ? { identifier: ticket.identifier, url: ticket.url } : null,
    elsewhere,
    parts: splitTaskText(task.line),
    history: historyOf(ticket),
  };
}

/** The panel's content for what a row opened, or null when the task or ticket is not in the detail. */
export function taskDetail(detail: ProjectDetail, request: TaskOpenRequest, lanesSetUp = true): TaskDetail | null {
  if (request.kind === "task") return keelTaskDetail(detail, request.task, lanesSetUp);
  const ticket = member(detail, request.issueRef);
  if (!ticket) return null;
  const lane = laneText(detail, ticket.issueRef, null, lanesSetUp);
  return {
    key: `ticket:${ticket.identifier}`,
    task: null,
    keel: detail.keel === null ? null : UNKEELED_LABEL,
    title: ticket.title,
    flag: null,
    section: null,
    wave: null,
    state: ticket.workflowStateName,
    waitsFor: null,
    afterUnread: null,
    complexity: null,
    lane: lane === null ? null : readyText(detail, null, ticket.issueRef) ?? lane,
    rows: rowsOpening(detail, request),
    prerequisites: null,
    blocks: null,
    ticket: { identifier: ticket.identifier, url: ticket.url },
    elsewhere: null,
    parts: [],
    history: historyOf(ticket),
  };
}
