import { liveAgentRole, type AgentKillMessage } from "@cairn/contract";

import { herdrName, isDirectedCrew, listedAgents, parentChain } from "../agent-chain.ts";
import type { FeedConsumer } from "../feed/index.ts";
import { checkNamedDirector, DIRECTOR_REFUSALS } from "../named-director.ts";
import type { RouterHandlerContext } from "../router/router.ts";
import type { SenderIdentityStore } from "../sender-identity.ts";

type Roster = Pick<FeedConsumer, "getRoster">;
type RosterRows = ReturnType<Roster["getRoster"]>;
type DirectorPorts = Parameters<typeof checkNamedDirector>[2];
export type OrchestratorStop = Readonly<{
  asks: DirectorPorts["asks"] & Readonly<{ readDirectedCrews(): readonly string[] }>;
  identities: DirectorPorts["identities"] & Pick<SenderIdentityStore, "startedByDirector">;
}>;
export type StopPermission = Readonly<{ refused: string }> | Readonly<{ actor?: string }>;

export function agentStopPermission(message: AgentKillMessage, context: RouterHandlerContext, feed: Roster,
  ports: OrchestratorStop | undefined, diagnostics: (error: unknown) => void): StopPermission {
  const roster = feed.getRoster({ completedOnly: true });
  const target = roster.findIndex(entry => entry.nodeId === message.nodeId && entry.message.agentId === message.agentId
    && entry.message.occurrenceId === message.occurrenceId && entry.message.paneId === message.paneId);
  const row = roster[target];
  if (row === undefined) return { refused: "the target agent list is unavailable" };
  const role = liveAgentRole(herdrName(row) ?? row.message.name, row.message.role);
  if (message.callerPaneId !== undefined && context.laneNodeId === row.nodeId && message.callerPaneId === row.message.paneId) {
    return { refused: "cannot stop yourself" };
  }
  if (role === "director") return { refused: "cannot stop a director" };
  let designation;
  try {
    designation = ports?.asks.readDirectorDesignation();
    if (designation != null && ports?.identities.resolvePaneIdentity(row.nodeId, row.message.paneId, roster)?.matches(designation.ref) === true) {
      return { refused: "cannot stop a director" };
    }
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the director record could not be read" };
  }
  if (role === "lane" && message.callerPaneId === undefined) return {};
  if (role === "lane") return { refused: "the target is no longer an orchestrator" };
  if (ports === undefined || message.callerPaneId === undefined) return { refused: "only the named director can stop an orchestrator" };
  return directorStopPermission(roster, target, context, message.callerPaneId, message.withLanesLeft === true, {
    ...ports, asks: { ...ports.asks, readDirectorDesignation: () => designation ?? null },
  }, diagnostics);
}

function directorStopPermission(roster: RosterRows, target: number, context: RouterHandlerContext, callerPaneId: string,
  withLanesLeft: boolean, ports: OrchestratorStop, diagnostics: (error: unknown) => void): StopPermission {
  const director = checkNamedDirector(context, callerPaneId, {
    ...ports, feed: { getRoster: () => roster },
  });
  if ("refused" in director) return { refused: DIRECTOR_REFUSALS[director.refused] };
  const agents = listedAgents(roster);
  let crews;
  try {
    crews = ports.asks.readDirectedCrews();
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the directed crew list could not be read" };
  }
  const caller = roster.findIndex(entry => entry.nodeId === context.laneNodeId && entry.message.paneId === callerPaneId);
  const chain = parentChain(agents, target);
  const row = roster[target]!;
  try {
    const { cairnAgentId, cairnAgentIdStatus } = row.message;
    const startedByDirector = cairnAgentId != null && cairnAgentIdStatus === "bound"
      && ports.identities.startedByDirector(row.nodeId, cairnAgentId, director.ref);
    if (!startedByDirector && !chain.includes(caller) && !isDirectedCrew(agents, chain, crews)) {
      return { refused: "you do not direct this orchestrator" };
    }
  } catch (error: unknown) {
    diagnostics(error);
    return { refused: "the start record could not be read" };
  }
  const lanes = withLanesLeft ? [] : runningLaneNames(agents, target);
  if (lanes.length > 0) return { refused: `running lanes: ${lanes.join(", ")}` };
  const directorRow = roster[caller];
  return { actor: directorRow === undefined ? director.name ?? "named director" : herdrName(directorRow) ?? directorRow.message.name };
}

function runningLaneNames(agents: ReturnType<typeof listedAgents>, target: number): string[] {
  return agents.flatMap((agent, index) => liveAgentRole(agent.herdrName ?? agent.name, agent.role) === "lane" && parentChain(agents, index).includes(target)
    ? [`${agent.herdrName ?? agent.name} on ${agent.nodeId}`] : []).sort();
}
