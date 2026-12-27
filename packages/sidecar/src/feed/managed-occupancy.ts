import type { AgentSpawnedMessage, AgentStateMessage } from "@cairn/contract";
import type { InventoryPosition, OpenSwitch } from "@cairn/contract/fleet";

export type ManagedLaunchTarget = Readonly<{
  paneId: string;
  terminalId: string;
  agentName: string;
  agentKind: string;
}>;
export type ManagedLaunchSettlement = AgentSpawnedMessage | "delivered" | null;

type Launch = {
  target: ManagedLaunchTarget;
  priorOccurrenceId: string | undefined;
  delivered: boolean;
  position: InventoryPosition | undefined;
  requestId: string;
  result?: AgentSpawnedMessage;
  observed?: AgentStateMessage;
  restarting?: "held" | "gap";
  switchId?: string;
};

function matches(agent: AgentStateMessage, launch: Launch): boolean {
  const previous = launch.observed ?? launch.result;
  if (previous === undefined || agent.paneId !== launch.target.paneId) return false;
  if (agent.occurrenceId === previous.occurrenceId) return true;
  // A switch may have moved the launch to another terminal since it was last seen.
  if (agent.agentId !== previous.agentId && agent.agentId !== launch.target.terminalId) return false;
  if (agent.sessionId !== null && agent.sessionId === previous.sessionId) return true;
  return agent.cairnAgentIdStatus === "bound" && previous.cairnAgentId != null && agent.cairnAgentId === previous.cairnAgentId;
}

function bindsPending(agent: AgentStateMessage, launch: Launch, position: InventoryPosition): boolean {
  const { target, priorOccurrenceId } = launch;
  return launch.delivered && launch.result === undefined && launch.observed === undefined
    && position.sessionId === launch.position?.sessionId && position.sequence > launch.position.sequence
    && agent.occurrenceId !== priorOccurrenceId && agent.paneId === target.paneId
    && agent.agentId === target.terminalId && agent.agentName === target.agentName && agent.agentKind === target.agentKind;
}

export function provesManagedDeparture(
  agents: readonly AgentStateMessage[], paneId: string, previous: string | null | undefined, panePresent: boolean,
): boolean {
  const occupants = agents.filter((agent) => agent.paneId === paneId);
  if (occupants.length === 0) return !panePresent;
  return previous != null && occupants.every((agent) => agent.sessionId !== null && agent.sessionId !== previous);
}

export class ManagedOccupancy {
  private readonly launches = new Map<string, Set<Launch>>();
  public revision = 0;

  public begin(
    nodeId: string, requestId: string, target: ManagedLaunchTarget,
    position: InventoryPosition | undefined, priorOccurrenceId: string | undefined,
  ) {
    let launches = this.launches.get(nodeId);
    if (launches === undefined) {
      launches = new Set();
      this.launches.set(nodeId, launches);
    }
    const launch: Launch = { position, target, requestId, priorOccurrenceId, delivered: false };
    launches.add(launch);
    this.revision += 1;
    return (result: ManagedLaunchSettlement, receivedAt?: InventoryPosition): void => {
      if (result === null) {
        if (!launches.delete(launch)) return;
      } else if (result === "delivered") {
        if (launch.delivered) return;
        launch.delivered = true;
        launches.add(launch);
      } else {
        if (result.requestId !== requestId || result.nodeId !== nodeId || result.paneId !== target.paneId
          || result.agentId !== target.terminalId) return;
        launch.result = result;
        if (launch.observed === undefined) launch.position = receivedAt;
        launches.add(launch);
      }
      this.revision += 1;
    };
  }

  public holdRestart(nodeId: string, occurrenceId: string): (() => void) | undefined {
    const launch = [...this.launches.get(nodeId) ?? []].find((entry) =>
      (entry.observed ?? entry.result)?.occurrenceId === occurrenceId);
    if (launch === undefined) return undefined;
    launch.restarting = "held";
    this.revision += 1;
    return () => {
      delete launch.restarting;
      this.revision += 1;
    };
  }

  /** A launch whose agent is in a switch goes where that switch now has it, known by the switch's ID. */
  public follow(nodeId: string, switches: readonly OpenSwitch[]): void {
    for (const launch of this.launches.get(nodeId) ?? []) {
      const previous = launch.observed ?? launch.result;
      const open = switches.find((saved) => saved.id === launch.switchId)
        ?? switches.find((saved) => saved.terminal_id === launch.target.terminalId && saved.session_id === previous?.sessionId);
      if (open === undefined || previous === undefined) continue;
      launch.switchId = open.id;
      launch.target = { ...launch.target, paneId: open.pane_id, terminalId: open.terminal_id };
    }
  }

  public observe(
    nodeId: string,
    position: InventoryPosition,
    agents: readonly AgentStateMessage[],
    deferred: ReadonlySet<string> | undefined,
    present: ReadonlySet<string>,
  ): void {
    const launches = this.launches.get(nodeId);
    for (const launch of launches ?? []) {
      const matching = agents.filter((agent) => matches(agent, launch) || bindsPending(agent, launch, position));
      const matched = matching.length === 1 ? matching[0] : undefined;
      if (matched !== undefined) {
        if (launch.observed?.occurrenceId !== matched.occurrenceId) {
          if (launch.restarting === "gap") delete launch.restarting;
          this.revision += 1;
        }
        launch.observed = matched;
        launch.position = position;
      } else if ((launch.observed ?? launch.result) !== undefined && deferred?.has(launch.target.terminalId) !== true
        && (launch.position?.sessionId !== position.sessionId || position.sequence > launch.position.sequence)
        && matching.length === 0 && provesManagedDeparture(
          agents, launch.target.paneId, (launch.observed ?? launch.result)?.sessionId, present.has(launch.target.paneId))) {
        if (launch.restarting !== undefined) launch.restarting = "gap";
        else {
          launches?.delete(launch);
          this.revision += 1;
        }
      }
    }
  }

  public endSession(nodeId: string, sessionId: string | undefined): void {
    if (sessionId === undefined) return;
    const launches = this.launches.get(nodeId);
    for (const launch of launches ?? []) {
      // A feed session ending cannot retract a start that reached the daemon.
      if (!launch.delivered && launch.result === undefined && launch.position?.sessionId === sessionId) {
        launches?.delete(launch);
        this.revision += 1;
      }
    }
  }

  public reading(nodeId: string, agents: readonly AgentStateMessage[], switching: ReadonlySet<string>) {
    const credits = new Map<string, string>();
    let incomplete = false;
    for (const launch of this.launches.get(nodeId) ?? []) {
      const matched = agents.filter((agent) => matches(agent, launch));
      const occurrenceId = matched.length === 1 ? matched[0]?.occurrenceId : undefined;
      // A place an open switch keeps is one taken place, known, whether or not its agent is listed.
      if (occurrenceId === undefined && switching.has(launch.target.terminalId)) {
        credits.set(`switch:${launch.target.terminalId}`, launch.requestId);
      } else if (occurrenceId === undefined) incomplete = true;
      else if (credits.has(occurrenceId)) incomplete = true;
      else credits.set(occurrenceId, launch.requestId);
    }
    return { incomplete, credits };
  }
}
