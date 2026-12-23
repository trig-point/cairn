import { agentIdentityRef, fleetParentRefKey, groupFleetAgents, realAgentName, resolveFleetParentRef, waitingOnRun, type FleetParentRef } from "@cairn/contract";
import { CAIRN_AGENT_ID_PATTERN } from "@cairn/contract/fleet";

import { statusWord, type StatusWord } from "../../shared/fleet/statusWord.ts";
import { displayedLiveness } from "./startingAge.ts";
import type { AgentGroup, AgentRow } from "./types.js";

export interface GroupRollup {
  laneCount: number;
  liveCount: number;
  idleCount: number;
  questionCount: number;
  blockedCount: number;
  pendingCount: number;
  startingCount: number;
  quietMaxSeconds: number | null;
  quietMaxCount: number;
  staleCount: number;
}

type LaneRollup = Omit<GroupRollup, "laneCount">;

export function fleetGroupExpansionId(group: AgentGroup): string {
  return group.id;
}

export function groupAgents(rows: AgentRow[], nestDirectors = false): AgentGroup[] {
  return groupFleetAgents(rows, parentStub, { nestDirectors });
}

export function workingLanesStatus(row: AgentRow, lanes: readonly AgentRow[]): StatusWord | null {
  if (lanes.length === 0 || statusWord(row).word !== "idle") return null;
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

// A lane whose turn ended while a background shell or a run of its own is running is still doing work for its orchestrator.
function isWorkingLane(lane: AgentRow): boolean {
  const word = statusWord(lane).word;
  return word === "working" || word === "background" || waitingOnRun(word === "idle", lane.activeRun) !== undefined;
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

export function rollupGroup(lanes: AgentRow[]): GroupRollup {
  const visibleLanes = lanes.filter((lane) => lane.isParentStub !== true && lane.role !== "director");
  const totals: LaneRollup = {
    liveCount: 0,
    idleCount: 0,
    questionCount: 0,
    blockedCount: 0,
    pendingCount: 0,
    startingCount: 0,
    quietMaxSeconds: null,
    quietMaxCount: 0,
    staleCount: 0,
  };

  for (const lane of visibleLanes) {
    const laneRollup = rollupLane(lane);
    totals.liveCount += laneRollup.liveCount;
    totals.idleCount += laneRollup.idleCount;
    totals.questionCount += laneRollup.questionCount;
    totals.blockedCount += laneRollup.blockedCount;
    totals.pendingCount += laneRollup.pendingCount;
    totals.startingCount += laneRollup.startingCount;
    totals.staleCount += laneRollup.staleCount;
    if (laneRollup.quietMaxSeconds !== null) {
      if (totals.quietMaxSeconds === null || laneRollup.quietMaxSeconds > totals.quietMaxSeconds) {
        totals.quietMaxSeconds = laneRollup.quietMaxSeconds;
        totals.quietMaxCount = laneRollup.quietMaxCount;
      } else if (laneRollup.quietMaxSeconds === totals.quietMaxSeconds) {
        totals.quietMaxCount += laneRollup.quietMaxCount;
      }
    }
  }

  return {
    laneCount: visibleLanes.length,
    ...totals,
  };
}

function rollupLane(lane: AgentRow): LaneRollup {
  let liveCount = 0;
  let idleCount = 0;
  let questionCount = 0;
  let blockedCount = 0;
  let pendingCount = 0;
  let startingCount = 0;
  let quietMaxSeconds: number | null = null;
  let quietMaxCount = 0;
  let staleCount = 0;
  const liveness = displayedLiveness(lane);

  // Assignment and liveness are independent readings, so both counts can include the same lane.
  if (lane.assignment === "question") {
    questionCount += 1;
  }
  if (lane.assignment === "blocked") {
    blockedCount += 1;
  }
  if (liveness === "pending") {
    pendingCount += 1;
  }
  if (liveness === "starting") {
    startingCount += 1;
  }
  if (lane.feed !== "live") {
    staleCount += 1;
    return {
      liveCount,
      idleCount,
      questionCount,
      blockedCount,
      pendingCount,
      startingCount,
      quietMaxSeconds,
      quietMaxCount,
      staleCount,
    };
  }
  if (liveness === "live") {
    liveCount += 1;
  }
  if (liveness === "idle") {
    idleCount += 1;
  }
  if (lane.quietSeconds !== null) {
    quietMaxSeconds = lane.quietSeconds;
    quietMaxCount = 1;
  }
  return {
    liveCount,
    idleCount,
    questionCount,
    blockedCount,
    pendingCount,
    startingCount,
    quietMaxSeconds,
    quietMaxCount,
    staleCount,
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
