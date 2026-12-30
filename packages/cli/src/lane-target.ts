import { randomUUID } from "node:crypto";
import { roleForAgentName, type AgentRole } from "@cairn/contract";
import { fleetParentRefFromWire, resolveFleetParentRef } from "@cairn/contract/fleet";
import { findLane, LaneLookupError, readLaneSnapshot, type PlaneConnection } from "@cairn/host-service/plane-client";
export { OFFLINE_CODES } from "@cairn/host-service/plane-client";
import type { ProgressContext } from "./install-progress.ts";
import type { FleetAgent, FleetRoster } from "./managed-lane-start.ts";

export const LANE_EXIT = { done: 0, refused: 1, usage: 2, unconfirmed: 4, offline: 5 } as const;

export type LaneCommandRuntime = ProgressContext & Readonly<{
  print(line: string): void;
  warn(line: string): void;
  environment: NodeJS.ProcessEnv;
  signal?: AbortSignal | undefined;
  /** Opens the plane; report receives each connect wait line. */
  connect(signal: AbortSignal, report: (line: string) => void): Promise<Readonly<{ plane: PlaneConnection; nodeId: string }>>;
}>;
/** The command as its refusals name it, and what it does to a lane elsewhere. */
export type LaneCommand = Readonly<{ name: string; action: string; budgetMilliseconds: number; includeOrchestrators?: boolean }>;
export type LaneRequest = Readonly<{ lane: string; machine: string | undefined }>;
export type LaneTarget = Readonly<{ plane: PlaneConnection; lane: FleetAgent; caller: FleetAgent | undefined;
  role: AgentRole; directorStop: boolean; needsCrewRole: boolean }>;

const hasDirectorName = (agent: FleetAgent): boolean => /(?:^|[-_])director$/u.test(agent.name.toLowerCase());

function liveRole(agent: FleetAgent): AgentRole {
  return agent.role ?? (hasDirectorName(agent) ? "director" : roleForAgentName(agent.name));
}

function leadsCrew(agent: FleetAgent, agents: readonly FleetAgent[]): boolean {
  return liveRole(agent) === "orchestrator"
    || agents.some(row => row !== agent && row.parentLinksUnavailable !== true && parentOf(agents, row) === agent);
}

function stopRole(agent: FleetAgent, agents: readonly FleetAgent[], command: LaneCommand,
  directorStop: boolean): Pick<LaneTarget, "role" | "needsCrewRole"> {
  const role = agent.role ?? "lane";
  if (role !== "lane") return { role, needsCrewRole: false };
  if (hasDirectorName(agent)) throw new LaneRefusal(`${command.name} refused: cannot stop a director`);
  const needsCrewRole = leadsCrew(agent, agents);
  if (needsCrewRole && !directorStop) throw new LaneRefusal(`${command.name} refused: run cairn director role set ${agent.name} first`);
  return { role, needsCrewRole };
}

/** True when there is no pane to look up in the fleet and the environment marks a lane. */
export function isUnpanedLane(environment: NodeJS.ProcessEnv): boolean {
  return (environment.HERDR_PANE_ID === undefined || environment.HERDR_PANE_ID === "")
    && environment.CAIRN_AGENT_KIND === "lane";
}

/** Uses the caller's live role when its pane is in the fleet; falls back to the environment variable otherwise. */
export function callerIsLane(caller: FleetAgent | undefined, environment: NodeJS.ProcessEnv): boolean {
  return caller !== undefined ? liveRole(caller) === "lane" : environment.CAIRN_AGENT_KIND === "lane";
}

function callerIsDirector(caller: FleetAgent | undefined, environment: NodeJS.ProcessEnv): boolean {
  return (caller !== undefined && liveRole(caller) === "director") || environment.CAIRN_AGENT_ROLE?.trim() === "director"
    || environment.CAIRN_AGENT_KIND === "director";
}
/** A refusal the user acts on, shown as its own line, with the exit code it ends in. */
export class LaneRefusal extends Error {
  public readonly exitCode: number;
  public constructor(message: string, exitCode: number = LANE_EXIT.refused) {
    super(message);
    this.exitCode = exitCode;
  }
}

/** Opens the plane, finds the named lane, checks who asks, and turns each refusal into its line and exit code. */
export async function runOnLane(command: LaneCommand, request: LaneRequest, runtime: LaneCommandRuntime,
  act: (target: LaneTarget, signal: AbortSignal) => Promise<number>): Promise<number> {
  const budget = AbortSignal.timeout(command.budgetMilliseconds);
  const signal = runtime.signal === undefined ? budget : AbortSignal.any([runtime.signal, budget]);
  let opened;
  try { opened = await runtime.connect(signal, line => { runtime.warn(line); }); }
  catch (error) { runtime.warn(`cairn: plane unavailable: ${messageOf(error)}`); return LANE_EXIT.refused; }
  const { plane, nodeId } = opened;
  try {
    const snapshot = await readLaneSnapshot(plane, { feedId: `lane-${command.name}-feed-${randomUUID()}`,
      fenceId: `lane-${command.name}-fence-${randomUUID()}`, nodeId, signal });
    const { roster } = snapshot;
    const lane = findLane(snapshot, request.lane, request.machine, "--machine", command.action);
    const pane = runtime.environment.HERDR_PANE_ID;
    const caller = roster.agents.find(agent => agent.nodeId === nodeId && agent.paneId === pane);
    const directorStop = command.includeOrchestrators === true && callerIsDirector(caller, runtime.environment);
    const { role, needsCrewRole } = command.includeOrchestrators ? stopRole(lane, roster.agents, command, directorStop)
      : { role: hasDirectorName(lane) ? "director" : liveRole(lane), needsCrewRole: false };
    if (role !== "lane" && command.includeOrchestrators && lane.nodeId === nodeId && lane.paneId === pane) {
      throw new LaneRefusal(`${command.name} refused: cannot stop yourself`);
    }
    if (role !== "lane" && !(role === "orchestrator" && command.includeOrchestrators)) {
      if (command.includeOrchestrators) throw new LaneRefusal(`${command.name} refused: cannot stop a director`);
      throw new LaneRefusal(`${command.name} refused: ${lane.name} is ${role === "orchestrator" ? "an" : "a"} ${role}, not a lane`);
    }
    if (role === "lane" && !directorStop) checkCaller(command, roster, lane, nodeId, pane, caller);
    return await act({ plane, lane, caller, role, directorStop, needsCrewRole }, signal);
  } catch (error) {
    return warnLaneFailure(command.name, runtime, error);
  } finally { plane.close(); }
}

function warnLaneFailure(command: string, runtime: LaneCommandRuntime, error: unknown): number {
  if (error instanceof LaneLookupError) {
    runtime.warn(`cairn: ${error.message}`);
    return error.offline ? LANE_EXIT.offline : LANE_EXIT.refused;
  }
  if (error instanceof LaneRefusal) {
    runtime.warn(`cairn: ${error.message}`);
    return error.exitCode;
  }
  runtime.warn(`cairn: ${command} failed: ${messageOf(error)}`);
  return LANE_EXIT.refused;
}

/**
 * A guard against acting on another crew's lane by mistake. The host checks orchestrator stops separately.
 */
function checkCaller(command: LaneCommand, roster: FleetRoster, lane: FleetAgent, localNode: string, pane: string | undefined,
  caller: FleetAgent | undefined): void {
  if (pane === undefined || pane === "") return;
  if (roster.feed(localNode) !== "available") throw new LaneRefusal("this machine's feed is unavailable; retry");
  if (caller === undefined || caller.role === "director") return;
  // Unreadable parent links can leave a stale reference, so they are not trusted for this check.
  if (lane.parentLinksUnavailable === true) throw new LaneRefusal(`${lane.name}'s parent links are unavailable; retry`);
  const parent = parentOf(roster.agents, lane);
  if (parent !== undefined && parent.nodeId === caller.nodeId && parent.agentId === caller.agentId) return;
  throw new LaneRefusal(`${command.name} refused: ${caller.name} is not ${lane.name}'s parent (${parent?.name ?? lane.parentLabel ?? "none"}), the director, or the operator`);
}

export function parentOf(agents: readonly FleetAgent[], lane: FleetAgent): FleetAgent | undefined {
  if (lane.parentRef !== undefined) return resolveFleetParentRef(agents, fleetParentRefFromWire(lane.parentRef));
  // A legacy parentAgentId names an agent on the lane's own machine.
  return lane.parentAgentId === null ? undefined : agents.find(agent => agent.nodeId === lane.nodeId && agent.agentId === lane.parentAgentId);
}

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
