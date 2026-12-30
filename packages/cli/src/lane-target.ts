import { randomUUID } from "node:crypto";
import { roleForAgentName, type AgentRole } from "@cairn/contract";
import { fleetParentRefFromWire, resolveFleetParentRef } from "@cairn/contract/fleet";
import type { PlaneConnection } from "@cairn/host-service/plane-client";
import type { ProgressContext } from "./install-progress.ts";
import { readFleetRoster, type FleetAgent, type FleetRoster } from "./managed-lane-start.ts";
import { awaitFeedSnapshot } from "./plane-feed-snapshot.ts";

export const LANE_EXIT = { done: 0, refused: 1, usage: 2, unconfirmed: 4, offline: 5 } as const;
export const OFFLINE_CODES: ReadonlySet<string> = new Set(["machine-not-connected", "feed-unavailable"]);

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
export type LaneTarget = Readonly<{ plane: PlaneConnection; lane: FleetAgent; caller: FleetAgent | undefined; role: AgentRole }>;

function liveRole(agent: FleetAgent): AgentRole {
  return /(?:^|[-_])director$/u.test(agent.name.toLowerCase()) ? "director" : agent.role ?? roleForAgentName(agent.name);
}

function stopRole(agent: FleetAgent, agents: readonly FleetAgent[], command: LaneCommand): AgentRole {
  const role = agent.role ?? "lane";
  if (role !== "lane") return role;
  if (liveRole(agent) === "director") throw new LaneRefusal(`${command.name} refused: cannot stop a director`);
  if (liveRole(agent) === "orchestrator" || agents.some(row => row !== agent && row.parentLinksUnavailable !== true && parentOf(agents, row) === agent)) {
    throw new LaneRefusal(`${command.name} refused: run cairn director role set ${agent.name} first`);
  }
  return role;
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
    await awaitFeedSnapshot(plane, { feedId: `lane-${command.name}-feed-${randomUUID()}`, fenceId: `lane-${command.name}-fence-${randomUUID()}`, nodeId, signal,
      onFeedError: message => new LaneRefusal(`refused (${message.code})`) });
    const roster = readFleetRoster(plane.history(), nodeId);
    // A machine whose feed recovered before the fence is up; only its latest status counts, as in the roster.
    const reported = plane.history().flatMap(message => message.type === "agent.feed.status" && message.nodeId !== undefined ? [message.nodeId] : []);
    const lane = findLane(command, roster, request, [...new Set(reported)].sort());
    const role = command.includeOrchestrators ? stopRole(lane, roster.agents, command) : liveRole(lane);
    if (role !== "lane" && command.includeOrchestrators && lane.nodeId === nodeId && lane.paneId === runtime.environment.HERDR_PANE_ID) {
      throw new LaneRefusal(`${command.name} refused: cannot stop yourself`);
    }
    if (role !== "lane" && !(role === "orchestrator" && command.includeOrchestrators)) {
      if (command.includeOrchestrators) throw new LaneRefusal(`${command.name} refused: cannot stop a director`);
      throw new LaneRefusal(`${command.name} refused: ${lane.name} is ${role === "orchestrator" ? "an" : "a"} ${role}, not a lane`);
    }
    const pane = runtime.environment.HERDR_PANE_ID;
    const caller = role === "lane" ? checkCaller(command, roster, lane, nodeId, pane)
      : roster.agents.find(agent => agent.nodeId === nodeId && agent.paneId === pane);
    return await act({ plane, lane, caller, role }, signal);
  } catch (error) {
    runtime.warn(error instanceof LaneRefusal ? `cairn: ${error.message}` : `cairn: ${command.name} failed: ${messageOf(error)}`);
    return error instanceof LaneRefusal ? error.exitCode : LANE_EXIT.refused;
  } finally { plane.close(); }
}

/** A down or pending machine may hide rows, so without --machine, any such machine could hold the lane. */
function findLane(command: LaneCommand, roster: FleetRoster, request: LaneRequest, reported: readonly string[]): FleetAgent {
  const searched = request.machine === undefined ? reported : [request.machine];
  const down = searched.filter(node => roster.feed(node) === "down");
  if (down.length > 0) {
    throw new LaneRefusal(request.machine !== undefined ? `${request.machine} is offline`
      : `${down.join(", ")} ${down.length === 1 ? "is" : "are"} offline; add --machine to ${command.action} elsewhere`, LANE_EXIT.offline);
  }
  const pending = searched.filter(node => roster.feed(node) === "pending");
  if (pending.length > 0) {
    throw new LaneRefusal(`${pending.join(", ")}'s agent list has not arrived; retry`, LANE_EXIT.offline);
  }
  const named = roster.agents.filter(agent => agent.name === request.lane && (request.machine === undefined || agent.nodeId === request.machine));
  const [lane] = named;
  if (lane === undefined) throw new LaneRefusal(`unknown agent ${request.lane}${request.machine === undefined ? "" : ` on ${request.machine}`}`);
  if (named.length > 1) {
    throw new LaneRefusal(new Set(named.map(agent => agent.nodeId)).size > 1
      ? `${request.lane} is on several machines; add --machine` : `${request.lane} is ambiguous on ${lane.nodeId}`);
  }
  return lane;
}

/**
 * A guard against acting on another crew's lane by mistake. The host checks orchestrator stops separately.
 */
function checkCaller(command: LaneCommand, roster: FleetRoster, lane: FleetAgent, localNode: string, pane: string | undefined): FleetAgent | undefined {
  if (pane === undefined || pane === "") return undefined;
  if (roster.feed(localNode) !== "available") throw new LaneRefusal("this machine's feed is unavailable; retry");
  const caller = roster.agents.find(agent => agent.nodeId === localNode && agent.paneId === pane);
  if (caller === undefined || caller.role === "director") return caller;
  // Unreadable parent links can leave a stale reference, so they are not trusted for this check.
  if (lane.parentLinksUnavailable === true) throw new LaneRefusal(`${lane.name}'s parent links are unavailable; retry`);
  const parent = parentOf(roster.agents, lane);
  if (parent !== undefined && parent.nodeId === caller.nodeId && parent.agentId === caller.agentId) return caller;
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
