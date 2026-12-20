import type { AgentSpawnedMessage } from "@cairn/contract";

import { hasDepartedLaunch } from "../../shared/fleet/liveMapper.ts";
import type { AgentRow, DepartedAgent, FleetSnapshot } from "../../shared/fleet/model.js";

export type SpawnDestination =
  | Readonly<{ kind: "pre-session"; nodeId: string; agentId: string; occurrenceId: string; cairnAgentId?: string }>
  | Readonly<{ kind: "session"; sessionId: string }>;

export type PinnedOccurrenceView =
  | Readonly<{ kind: "waiting" }>
  | Readonly<{ kind: "departed"; departure: DepartedAgent }>
  | Readonly<{ kind: "starting"; agent: AgentRow }>
  | Readonly<{ kind: "session"; sessionId: string; occurrenceId?: string }>;

/**
 * The session the spawned occurrence reached, or null while it is still starting.
 *
 * A spawn reply may name an occurrence that has no session yet, so the hand-over is read
 * from the board by machine, agent id, and occurrence id. Matching only the reusable agent id
 * can route the operator from an initial prompt to a different launch's session.
 */
export function handoverSessionId(
  snapshot: FleetSnapshot | undefined,
  spawnedAgent: AgentSpawnedMessage,
): string | null {
  if (spawnedAgent.sessionId !== null) {
    return spawnedAgent.sessionId;
  }
  if (snapshot === undefined) {
    return null;
  }
  if (hasDepartedLaunch(snapshot, spawnedAgent.nodeId, spawnedAgent.occurrenceId)) {
    return null;
  }
  const spawnedRow = snapshot.agents.find(
    (agent) => (
      agent.machine === spawnedAgent.nodeId
      && agent.id === spawnedAgent.agentId
      && agent.occurrenceId === spawnedAgent.occurrenceId
    ),
  );
  return spawnedRow?.sessionId ?? null;
}

/**
 * Whether the spawned occurrence departed before reaching a session.
 *
 * The hand-over has no deadline of its own, so without this check the page waits on a
 * session the feed already reported will never arrive.
 */
export function handoverDeparted(
  snapshot: FleetSnapshot | undefined,
  spawnedAgent: AgentSpawnedMessage,
): boolean {
  if (spawnedAgent.sessionId !== null || snapshot === undefined) {
    return false;
  }
  return hasDepartedLaunch(snapshot, spawnedAgent.nodeId, spawnedAgent.occurrenceId);
}

export function spawnDestination(
  snapshot: FleetSnapshot | undefined,
  spawnedAgent: AgentSpawnedMessage,
): SpawnDestination {
  const sessionId = handoverSessionId(snapshot, spawnedAgent);
  return sessionId === null
    ? {
        kind: "pre-session",
        nodeId: spawnedAgent.nodeId,
        agentId: spawnedAgent.agentId,
        occurrenceId: spawnedAgent.occurrenceId,
        ...(spawnedAgent.cairnAgentIdStatus === "recorded" && spawnedAgent.cairnAgentId !== undefined
          ? { cairnAgentId: spawnedAgent.cairnAgentId }
          : {}),
      }
    : { kind: "session", sessionId };
}

export function pinnedOccurrenceView(
  snapshot: FleetSnapshot | undefined,
  nodeId: string,
  agentId: string,
  occurrenceId: string,
  cairnAgentId?: string,
): PinnedOccurrenceView {
  const agent = snapshot?.agents.find((candidate) => (
    candidate.machine === nodeId
    && candidate.id === agentId
    && candidate.occurrenceId === occurrenceId
  ));
  if (agent !== undefined) {
    return agent.sessionId === null
      ? { kind: "starting", agent }
      : { kind: "session", sessionId: agent.sessionId };
  }
  // Occurrences can be reminted after a feed reset; only a unique bound identity proves continuity.
  const successors = cairnAgentId === undefined || cairnAgentId.trim().length === 0
    ? []
    : snapshot?.agents.filter((candidate) => candidate.cairnAgentId === cairnAgentId
      && candidate.cairnAgentIdStatus === "bound") ?? [];
  const [successor] = successors;
  if (successors.length === 1 && successor !== undefined
    && successor.machine === nodeId && successor.sessionId !== null
    && successor.occurrenceId !== undefined) {
    return { kind: "session", sessionId: successor.sessionId, occurrenceId: successor.occurrenceId };
  }
  const departure = snapshot?.departures.find((candidate) => (
    candidate.machine === nodeId
    && candidate.agentId === agentId
    && candidate.occurrenceId === occurrenceId
  ));
  return departure === undefined
    ? { kind: "waiting" }
    : { kind: "departed", departure };
}
