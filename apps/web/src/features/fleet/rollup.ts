import { agentIdentityRef, fleetParentRefKey, groupFleetAgents, isGroupLeader, realAgentName, resolveFleetParentRef, type FleetParentRef } from "@cairn/contract";
import { CAIRN_AGENT_ID_PATTERN } from "@cairn/contract/fleet";

import { isInReview, statusWord, type StatusWord } from "../../shared/fleet/statusWord.ts";
import { displayedLiveness } from "./startingAge.ts";
import type { AgentGroup, AgentRow } from "./types.js";

export function fleetGroupExpansionId(group: AgentGroup): string {
  return group.id;
}

export function groupAgents(rows: AgentRow[], nestDirectors = false): AgentGroup[] {
  return groupFleetAgents(rows, parentStub, { nestDirectors });
}

/**
 * Agents whose chats are loaded ahead: every real director or orchestrator by role, plus any
 * real agent without a stored role that heads a group. Lanes and parent stubs stay out.
 */
export function prefetchedOrchestrators(rows: readonly AgentRow[]): AgentRow[] {
  const rolelessHeads = new Set(groupAgents([...rows]).flatMap((group) =>
    group.orchestrator === null || group.orchestrator.isParentStub === true || group.orchestrator.role !== undefined
      ? []
      : [group.orchestrator]));
  return rows.filter((row) => row.isParentStub !== true && (row.role === undefined ? rolelessHeads.has(row) : isGroupLeader(row.role)));
}

/** Whether the agent is drawn as the head of its own card, as the rail nests the roster. */
export function headsCard(row: AgentRow, rows: readonly AgentRow[]): boolean {
  return groupAgents([...rows], true)
    .flatMap((group) => [group, ...(group.childGroups ?? [])])
    .some((group) => group.orchestrator?.machine === row.machine && group.orchestrator.id === row.id);
}

/** "N lanes working", which stands beside the word of an orchestrator that is itself at rest. */
export function workingLanesStatus(row: AgentRow, lanes: readonly AgentRow[]): StatusWord | null {
  const read = statusWord(row);
  if (lanes.length === 0 || (read.word !== "idle" && !isInReview(row))) return null;
  const identity = agentIdentityRef(row);
  const parent = { ...row, nodeId: row.machine, agentId: row.id, name: realAgentName(row) ?? "" };
  const count = lanes.filter((lane) => {
    const ref = lane.parentRef;
    if (lane.role === "director" || ref === undefined || lane.rosterPending === true || lane.feed !== "live" || !isWorkingLane(lane)) return false;
    return ref.kind === "id"
      ? fleetParentRefKey(ref) === fleetParentRefKey(identity)
      : resolveFleetParentRef([parent], ref) === parent;
  }).length;
  if (count === 0) return null;
  const label = `${countNoun(count, "lane")} working`;
  return { word: label, tone: "ok", title: label };
}

// A lane whose turn ended while a background task runs is still doing work for its orchestrator.
function isWorkingLane(lane: AgentRow): boolean {
  const word = statusWord(lane).word;
  return word === "working" || word === "background";
}

/**
 * The one row that stands in for a reference nothing live answers to. It carries the reference
 * itself, so an id-kind stub cannot be mistaken for an agent that happens to be NAMED like that id.
 * An id-kind stub is named by the child's recorded parent name, falling back to the id.
 */
function parentStub(parentRef: FleetParentRef, child: AgentRow): AgentRow {
  const referenced = parentRef.kind === "name" ? parentRef.name : parentRef.id;
  const recordedName = parentRef.kind === "name" ? referenced : child.parentLabel ?? referenced;
  const stubKey = fleetParentRefKey(parentRef);
  return {
    id: referenced,
    name: `${recordedName} (${parentRef.node})`,
    machine: parentRef.node,
    parentId: null,
    identityRef: parentRef,
    role: "orchestrator",
    sessionId: `parent-stub-${stubKey}`,
    paneId: `parent-stub-${stubKey}`,
    questionId: null,
    liveness: "unknown",
    assignment: "waiting",
    quietSeconds: null,
    asOf: null,
    feed: child.feed,
    occurrenceId: `parent-stub-${stubKey}`,
    isParentStub: true,
    // The connector proves a parent absent only by its Cairn agent ID; a terminal id proves nothing (CAI-2036).
    ...(parentRef.kind === "id" && CAIRN_AGENT_ID_PATTERN.test(parentRef.id) ? { isOrphanedParent: true } : {}),
  };
}

/** "1 agent", "2 agents": the count with its noun, singular for exactly one. */
export function countNoun(count: number, noun: string): string {
  return `${count} ${noun}${count === 1 ? "" : "s"}`;
}

/** Each agent lands in exactly one bucket by its shown state, so the counts add up to the total. */
export function fleetHeaderCountText(rows: readonly AgentRow[], machineCount: number): string {
  const agents = rows.filter((row) => row.isParentStub !== true);
  const tally = { active: 0, idle: 0, starting: 0, unknown: 0 };
  for (const agent of agents) {
    const liveness = displayedLiveness(agent);
    if (liveness === "live") {
      tally.active += 1;
    } else if (liveness === "idle") {
      tally.idle += 1;
    } else if (liveness === "unknown") {
      tally.unknown += 1;
    } else {
      tally.starting += 1;
    }
  }
  const parts = [`${tally.active} active`, `${tally.idle} idle`];
  if (tally.starting > 0) {
    parts.push(`${tally.starting} starting`);
  }
  if (tally.unknown > 0) {
    parts.push(`${tally.unknown} unknown`);
  }
  return `${countNoun(agents.length, "agent")} (${parts.join(", ")}) · ${countNoun(machineCount, "machine")}`;
}
