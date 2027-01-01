import type { ExternalRef } from "@cairn/contract/tracked-work";
import { nextStepText, noNextStepText, type PageMember, type ProjectDetail, type RowState } from "@cairn/contract/tracked-work-page";

import type { AgentRow } from "../../../shared/fleet/model.ts";
import type { MapTaskWarning, UnreadTickets } from "../../../shared/keel-map/mapStyle.ts";
import { selectionForRow, type AgentSelection } from "../../../shared/fleet/selection.ts";

type Assignment = ProjectDetail["assignments"][number];
type Lane = Assignment["lane"];

export const refKey = (ref: ExternalRef): string => JSON.stringify([ref.connectionId, ref.externalId]);
const laneKey = (lane: Lane): string => JSON.stringify([lane.node, lane.agentId]);

/** Where a lane opens in Fleet: its session, or its launch while it has none. */
export type LaneTarget =
  | { readonly kind: "session"; readonly selection: AgentSelection }
  | { readonly kind: "starting"; readonly machine: string; readonly agentId: string; readonly occurrenceId: string };

/** A lane paired with its Fleet target; the target is null unless exactly one live agent matches the lane. */
export interface LaneView {
  readonly lane: Lane;
  readonly target: LaneTarget | null;
}

export type FleetAgent = Pick<AgentRow, "machine" | "id" | "occurrenceId" | "sessionId">;

function laneView(fleetAgents: readonly FleetAgent[] | null, lane: Lane): LaneView {
  const matches = fleetAgents?.filter((agent) => agent.machine === lane.node && agent.id === lane.agentId) ?? [];
  const [agent] = matches;
  if (matches.length !== 1 || agent === undefined) return { lane, target: null };
  if (agent.sessionId !== null) return { lane, target: { kind: "session", selection: selectionForRow({ ...agent, sessionId: agent.sessionId }) } };
  if (agent.occurrenceId === undefined) return { lane, target: null };
  return { lane, target: { kind: "starting", machine: agent.machine, agentId: agent.id, occurrenceId: agent.occurrenceId } };
}

export type KeelCell = { readonly kind: "task"; readonly task: string; readonly warning?: MapTaskWarning; readonly waitsFor?: string; readonly afterUnread?: UnreadTickets } | { readonly kind: "outside" } | { readonly kind: "none" };

export const UNKEELED_LABEL = "Unkeeled";

/** What a task title or keel cell opens: the keel task when the row has one, else the ticket. */
export type TaskOpenRequest =
  | { readonly kind: "task"; readonly task: string }
  | { readonly kind: "ticket"; readonly issueRef: ExternalRef };

/** A row's state on screen. The host never sends the two CI states: the row derives them from its ticket's pull requests. */
export type IssueRowState = RowState | "ci-failed" | "in-ci";

export const ROW_STATE_WORDS: Readonly<Record<IssueRowState, string>> = {
  "needs-you": "Needs you", blocked: "Blocked", unknown: "Unknown", "ci-failed": "CI failed", "in-ci": "In CI",
  "in-review": "In review", working: "Working", "waiting-on-run": "Waiting on run", idle: "Idle",
};

export type ChipTarget =
  | { readonly kind: "ask"; readonly askId: string }
  | { readonly kind: "lane"; readonly lane: Lane; readonly target: LaneTarget }
  | { readonly kind: "external"; readonly url: string; readonly label: string }
  | { readonly kind: "none" };

/** One row: a member ticket, a keel task with no ticket, or a ticket membership cannot name. */
export interface IssueRow {
  readonly key: string;
  readonly member: PageMember | null;
  readonly keel: KeelCell;
  readonly title: string | null;
  readonly request: TaskOpenRequest | null;
  /** Null for an unblocked ticket no lane claims; the view shows its Linear state instead. */
  readonly rowState: IssueRowState | null;
  readonly target: ChipTarget;
}

/** One lane's rows; a null lane holds open tickets no lane claims. */
export interface LaneGroup {
  readonly lane: LaneView | null;
  readonly orchestrator?: Assignment["orchestrator"];
  readonly postMergeStatus?: string;
  readonly rows: readonly IssueRow[];
}

interface Joins {
  /** Null until membership is read. */
  readonly members: ReadonlyMap<string, PageMember> | null;
  /** Null when the project has no keel. */
  readonly tasks: ReadonlyMap<string, string> | null;
  readonly taskTitles: ReadonlyMap<string, string>;
  readonly taskWarnings: ReadonlyMap<string, MapTaskWarning>;
  readonly taskWaits: ReadonlyMap<string, string>;
  readonly taskUnread: ReadonlyMap<string, UnreadTickets>;
  readonly asks: ProjectDetail["asks"];
  readonly assignments: readonly Assignment[];
  readonly laneView: (lane: Lane) => LaneView;
}

function joins(detail: ProjectDetail, fleetAgents: readonly FleetAgent[] | null): Joins {
  const { members, keel } = detail;
  return {
    members: members === null ? null : new Map(members.map((member) => [refKey(member.issueRef), member])),
    tasks: keel === null ? null : new Map(detail.taskMapping.map((entry) => [refKey(entry.issueRef), entry.task])),
    taskTitles: new Map((keel?.tasks ?? []).map((task) => [task.task, task.title])),
    taskWarnings: new Map((keel?.tasks ?? []).flatMap((task) => (task.warning === undefined ? [] : [[task.task, task.warning] as const]))),
    taskWaits: new Map((keel?.tasks ?? []).flatMap((task) => (task.waitsFor === undefined ? [] : [[task.task, task.waitsFor] as const]))),
    taskUnread: new Map((keel?.tasks ?? []).flatMap((task) => (task.afterUnread === undefined ? [] : [[task.task, task.afterUnread] as const]))),
    asks: detail.asks,
    assignments: detail.assignments,
    laneView: (lane) => laneView(fleetAgents, lane),
  };
}

function keelCell(joined: Joins, task: string | null, issueRef: ExternalRef | null): KeelCell {
  const taskCell = (number: string): KeelCell => {
    const warning = joined.taskWarnings.get(number);
    const waitsFor = joined.taskWaits.get(number);
    const afterUnread = joined.taskUnread.get(number);
    return { kind: "task", task: number, ...(afterUnread === undefined ? {} : { afterUnread }), ...(warning === undefined ? {} : { warning }), ...(waitsFor === undefined ? {} : { waitsFor }) };
  };
  if (task !== null) return taskCell(task);
  if (joined.tasks === null) return { kind: "none" };
  const mapped = issueRef === null ? undefined : joined.tasks.get(refKey(issueRef));
  if (mapped !== undefined) return taskCell(mapped);
  return issueRef !== null && joined.members?.get(refKey(issueRef))?.keelDrift === true ? { kind: "outside" } : { kind: "none" };
}

function openRequest(keel: KeelCell, issueRef: ExternalRef | null): TaskOpenRequest | null {
  if (keel.kind === "task") return { kind: "task", task: keel.task };
  return issueRef === null ? null : { kind: "ticket", issueRef };
}

/**
 * The oldest ask naming an open ticket. An ask on a closed ticket shows only under Blocked by. The sidecar applies
 * the same rule to claimed rows.
 */
export function askOn(asks: ProjectDetail["asks"], member: PageMember | null): ProjectDetail["asks"][number] | undefined {
  if (member === null || (member.category === "completed" && member.postMergeStatus === undefined) || member.category === "canceled") return undefined;
  const key = refKey(member.issueRef);
  return asks.find((ask) => ask.issueRef !== null && refKey(ask.issueRef) === key);
}

const laneChip = (view: LaneView | null): ChipTarget => (view === null || view.target === null ? { kind: "none" } : { kind: "lane", lane: view.lane, target: view.target });

function blockerChip(member: PageMember | null): ChipTarget {
  const blocker = member?.blockedBy.find((entry) => entry.url !== null);
  return blocker?.url ? { kind: "external", url: blocker.url, label: `Open ${blocker.identifier} in Linear` } : { kind: "none" };
}

/** Linear has no review state type: a team's In Review is a started state, so its name is the evidence. */
const isInReview =(member: PageMember | null): boolean => member?.category === "started" && member.workflowStateName.trim().toLowerCase() === "in review";

type MemberPullRequest = NonNullable<PageMember["pullRequests"]>[number];
const refOrder = ({ prRef }: MemberPullRequest): string => JSON.stringify([prRef.externalId, prRef.connectionId]);

/** The pull request a CI chip links to: an open, ready one of a started ticket, failed before pending, then the lowest ref. */
function ciPullRequest(member: PageMember | null): { readonly rowState: "ci-failed" | "in-ci"; readonly pull: MemberPullRequest } | null {
  if (member?.category !== "started") return null;
  const lowest = (checks: MemberPullRequest["checks"]) => member.pullRequests?.filter((pull) => pull.state === "open" && !pull.draft && pull.checks === checks)
    .reduce<MemberPullRequest | null>((least, pull) => (least === null || refOrder(pull) < refOrder(least) ? pull : least), null) ?? null;
  const failed = lowest("failed");
  if (failed !== null) return { rowState: "ci-failed", pull: failed };
  const pending = lowest("pending");
  return pending === null ? null : { rowState: "in-ci", pull: pending };
}

const ticketState = (member: PageMember | null): IssueRowState | null => ciPullRequest(member)?.rowState ?? (isInReview(member) ? "in-review" : null);

function checksChip(member: PageMember | null): ChipTarget {
  const pull = ciPullRequest(member)?.pull;
  return pull?.url ? { kind: "external", url: `${pull.url}/checks`, label: `Open the checks of ${pull.name}` } : { kind: "none" };
}

/** Where a row's chip leads. Asks, blockers, checks and lanes link only when the input names a verified target. */
function chipTarget(rowState: IssueRowState, lane: LaneView | null, issueRef: ExternalRef | null, member: PageMember | null, joined: Joins): ChipTarget {
  const key = issueRef === null ? null : refKey(issueRef);
  switch (rowState) {
    case "needs-you": {
      const ask = joined.asks.find((entry) => entry.issueRef !== null && refKey(entry.issueRef) === key);
      return ask === undefined ? laneChip(lane) : { kind: "ask", askId: ask.askId };
    }
    case "blocked":
      return blockerChip(member);
    case "ci-failed":
    case "in-ci":
      return checksChip(member);
    case "in-review":
      return { kind: "none" };
    case "working":
    case "waiting-on-run":
    case "idle":
    case "unknown":
      return laneChip(lane);
  }
}

function assignedRow(joined: Joins, assignment: Assignment, lane: LaneView): IssueRow {
  const { issueRef, task } = assignment;
  const member = issueRef === null ? null : joined.members?.get(refKey(issueRef)) ?? null;
  // A lane running or waiting on its run is still working the ticket; only an idle lane gives way to the ticket's own state.
  const rowState = assignment.rowState === "idle" ? ticketState(member) ?? "idle" : assignment.rowState;
  const keel = keelCell(joined, task, issueRef);
  return {
    key: member?.identifier ?? (keel.kind === "task" ? keel.task : issueRef?.externalId ?? lane.lane.agentId),
    member,
    keel,
    title: member?.title ?? (keel.kind === "task" ? joined.taskTitles.get(keel.task) ?? null : null),
    request: openRequest(keel, issueRef),
    rowState,
    target: chipTarget(rowState, lane, issueRef, member, joined),
  };
}

/**
 * Rows grouped by lane in input order. A lane's row stays when membership cannot name its ticket. Started tickets no
 * lane claims follow under no lane: Needs you with an ask, blocked with an open blocker, CI failed or In CI from a ready pull
 * request, In review in Linear's In Review, else no row state. The other unclaimed open tickets belong to the sections below.
 */
export function issuesByLane(detail: ProjectDetail, fleetAgents: readonly FleetAgent[] | null): readonly LaneGroup[] {
  const joined = joins(detail, fleetAgents);
  const groups = new Map<string, { lane: LaneView; orchestrator: Assignment["orchestrator"]; rows: IssueRow[] }>();
  for (const assignment of joined.assignments) {
    const group = groups.get(laneKey(assignment.lane)) ?? { lane: joined.laneView(assignment.lane), orchestrator: assignment.orchestrator, rows: [] };
    groups.set(laneKey(assignment.lane), group);
    group.rows.push(assignedRow(joined, assignment, group.lane));
  }
  const claimed = new Set(joined.assignments.flatMap((assignment) => (assignment.issueRef === null ? [] : [refKey(assignment.issueRef)])));
  const loose = [...(joined.members?.values() ?? [])]
    .filter((member) => (member.category === "started" || member.postMergeStatus !== undefined) && !claimed.has(refKey(member.issueRef)))
    .map((member): IssueRow => {
      const keel = keelCell(joined, null, member.issueRef);
      const rowState = askOn(joined.asks, member) !== undefined ? "needs-you" : member.blockedBy.length > 0 ? "blocked" : ticketState(member);
      const target: ChipTarget = rowState === null ? { kind: "none" } : chipTarget(rowState, null, member.issueRef, member, joined);
      return { key: member.identifier, member, keel, title: member.title, request: openRequest(keel, member.issueRef), rowState, target };
    });
  const laneGroups: LaneGroup[] = [...groups.values()];
  const unclaimed = loose.filter((row) => row.member?.postMergeStatus === undefined);
  if (unclaimed.length > 0) laneGroups.push({ lane: null, rows: unclaimed });
  for (const status of detail.workflow?.statuses ?? []) {
    const rows = loose.filter((row) => row.member?.postMergeStatus === status);
    if (rows.length > 0) laneGroups.push({ lane: null, postMergeStatus: status, rows });
  }
  return laneGroups;
}

export type NextStepView =
  /** `text` says why a plan names no step. */
  | { readonly kind: "none"; readonly text?: string; readonly why?: string }
  | {
    readonly kind: "step";
    readonly why?: string;
    readonly identifier: string;
    /** Null when neither a member nor a plan task names the ticket. */
    readonly title: string | null;
    readonly url: string | null;
    readonly keel: KeelCell;
    readonly request: TaskOpenRequest | null;
    /** Null when no lane holds the ticket. */
    readonly lane: LaneView | null;
  };

/** The next step, joined to its member, task and lane. */
export function nextStepView(detail: ProjectDetail, fleetAgents: readonly FleetAgent[] | null): NextStepView {
  if (detail.nextStep === null) return { kind: "none", ...(detail.noNextStep === undefined ? {} : { text: noNextStepText(detail.noNextStep) }),
    ...(detail.noNextStep?.state === "not-read" && detail.noNextStep.why !== undefined ? { why: detail.noNextStep.why } : {}) };
  const { issueRef, identifier, why } = detail.nextStep;
  const joined = joins(detail, fleetAgents);
  const member = joined.members?.get(refKey(issueRef));
  // A ticket of another project is no member here and has no mapping, so the plan's own row names it.
  const planned = member === undefined ? detail.keel?.tasks.find((task) => task.ticket?.identifier === identifier) : undefined;
  const keel = keelCell(joined, planned?.task ?? null, issueRef);
  const ticket = planned?.ticket;
  const lane = joined.assignments.find((assignment) => assignment.issueRef !== null && refKey(assignment.issueRef) === refKey(issueRef))?.lane;
  return {
    kind: "step",
    identifier,
    ...(why === undefined ? {} : { why: nextStepText(why) }),
    title: member?.title ?? planned?.title ?? null,
    url: member?.url ?? (ticket && ticket.where !== "here" ? ticket.url ?? null : null),
    keel,
    request: openRequest(keel, issueRef),
    lane: lane === undefined ? null : joined.laneView(lane),
  };
}

/** The keel line: the count of tickets missing from the keel, or nothing when none are. */
export function keelLine(missing: number): string | null {
  if (missing === 0) return null;
  return `${missing} ${missing === 1 ? "ticket" : "tickets"} not in the keel`;
}
