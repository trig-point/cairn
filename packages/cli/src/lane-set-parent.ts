import { randomUUID } from "node:crypto";
import { parseArgs } from "node:util";
import { isValidAgentName, type LeaseClaimMessage, type ServerMessage } from "@cairn/contract";
import { loadConfig } from "@cairn/contract/config";
import { findNamedParent, readFleetRoster, type FleetAgent, type FleetRoster } from "./managed-lane-start.ts";
import { awaitFeedSnapshot } from "./plane-feed-snapshot.ts";
import { loadLanePlaneEndpoint, openPlaneConnectionWithRetry, type PlaneConnection, type PlaneEndpoint } from "@cairn/host-service/plane-client";

export const LANE_SET_PARENT_USAGE = "  cairn lane set-parent <agent> (--parent <name> | --clear) [--machine <node>]\n"
  + "  --parent names an orchestrator or the director on this machine or the agent's.\n"
  + "  --machine picks the agent's machine when its name is on several.";
const COMMAND_BUDGET_MILLISECONDS = 30_000;
const RELEASE_BUDGET_MILLISECONDS = 5_000;
const ROSTER_FRAME_MAX_BYTES = 1024 * 1024;

type Request = Readonly<{ agent: string; parent: string | null; machine: string | undefined }>;
type LeaseKey = Readonly<{ sessionId: string } | { occurrenceId: string }>;

export type LaneSetParentRuntime = Readonly<{
  print(line: string): void;
  warn(line: string): void;
  signal?: AbortSignal | undefined;
  /** Opens the plane; report receives each connect wait line. */
  connect(signal: AbortSignal, report: (line: string) => void): Promise<Readonly<{ plane: PlaneConnection; nodeId: string }>>;
}>;

/** A refusal the user acts on, shown as its own line rather than as a failure. */
class Refusal extends Error {}

export function parseLaneSetParentRequest(args: readonly string[]): Request | undefined {
  let parsed;
  try {
    parsed = parseArgs({ args: [...args], allowPositionals: true, strict: true,
      options: { parent: { type: "string" }, clear: { type: "boolean" }, machine: { type: "string" } } });
  } catch { return undefined; }
  const { positionals, values } = parsed;
  const [agent] = positionals;
  if (positionals.length !== 1 || agent === undefined || !isValidAgentName(agent)) return undefined;
  if ((values.parent === undefined) === (values.clear !== true)) return undefined;
  if (values.parent !== undefined && !isValidAgentName(values.parent)) return undefined;
  if (values.machine !== undefined && values.machine.trim().length === 0) return undefined;
  return { agent, parent: values.parent ?? null, machine: values.machine };
}

export async function runLaneSetParentCommand(args: readonly string[], runtime: LaneSetParentRuntime): Promise<number> {
  const request = parseLaneSetParentRequest(args);
  if (request === undefined) {
    runtime.warn(`cairn: invalid lane set-parent command\n${LANE_SET_PARENT_USAGE}`);
    return 2;
  }
  const budget = AbortSignal.timeout(COMMAND_BUDGET_MILLISECONDS);
  const signal = runtime.signal === undefined ? budget : AbortSignal.any([runtime.signal, budget]);
  let opened;
  try { opened = await runtime.connect(signal, line => { runtime.warn(line); }); }
  catch (error) { runtime.warn(`cairn: plane unavailable: ${messageOf(error)}`); return 1; }
  // Closing the lane socket also frees any lease the plane granted after an interrupted claim.
  try {
    runtime.print(await setParent(opened.plane, opened.nodeId, request, signal, runtime.warn));
    return 0;
  } catch (error) {
    runtime.warn(error instanceof Refusal ? `cairn: ${error.message}` : `cairn: set-parent failed: ${messageOf(error)}`);
    return 1;
  } finally { opened.plane.close(); }
}

async function setParent(plane: PlaneConnection, localNode: string, request: Request, signal: AbortSignal,
  warn: (line: string) => void): Promise<string> {
  const roster = await readRoster(plane, localNode, signal);
  const { agents } = roster;
  const named = agents.filter(agent => agent.name === request.agent && (request.machine === undefined || agent.nodeId === request.machine));
  const [child] = named;
  if (child === undefined) throw new Refusal(`unknown agent ${request.agent}`);
  if (named.length > 1) {
    const nodes = new Set(named.map(agent => agent.nodeId));
    throw new Refusal(nodes.size > 1 ? `${request.agent} is on several machines; add --machine` : `${request.agent} is ambiguous on ${child.nodeId}`);
  }
  const parent = request.parent === null ? null : findParent(roster, request.parent, [localNode, child.nodeId]);
  const key: LeaseKey = child.sessionId === null ? { occurrenceId: child.occurrenceId } : { sessionId: child.sessionId };
  const epoch = await claimLease(plane, child, key, signal);
  try {
    const requestId = `lane-set-parent-${randomUUID()}`;
    plane.send({ type: "agent.parent.set", requestId, nodeId: child.nodeId, agentId: child.agentId, occurrenceId: child.occurrenceId,
      epoch, parentNodeId: parent?.nodeId ?? null, parentAgentId: parent?.agentId ?? null });
    const reply = await replyTo(plane, requestId, signal);
    if (reply.type === "error") throw new Refusal(`refused (${reply.code})`);
    if (reply.type !== "agent.parent.set.result") throw new Error(`unexpected ${reply.type}`);
    if (reply.outcome !== "updated") throw new Refusal(`refused (${reply.outcome})`);
    return parent === null ? `${child.name} now has no parent` : `${child.name} now under ${parent.name}`;
  } finally { await releaseLease(plane, child, key, epoch, warn); }
}

function findParent(roster: FleetRoster, name: string, order: readonly string[]): FleetAgent {
  const search = findNamedParent(roster, name, order);
  if (search.outcome === "found") return search.parent;
  if (search.outcome === "ambiguous") throw new Refusal(`${name} is ambiguous on ${search.node}`);
  if (search.outcome === "feed-unavailable") throw new Refusal(`${search.node} feed unavailable; retry`);
  if (search.outcome === "unknown-machine") throw new Refusal(`unknown machine ${search.node}`);
  throw new Refusal(`unknown parent ${name}`);
}

async function readRoster(plane: PlaneConnection, localNode: string, signal: AbortSignal): Promise<FleetRoster> {
  const feedId = `lane-set-parent-feed-${randomUUID()}`;
  const fenceId = `lane-set-parent-fence-${randomUUID()}`;
  await awaitFeedSnapshot(plane, { feedId, fenceId, nodeId: localNode, signal, onFeedError: message => new Refusal(`refused (${message.code})`) });
  return readFleetRoster(plane.history(), localNode);
}

async function claimLease(plane: PlaneConnection, child: FleetAgent, key: LeaseKey, signal: AbortSignal): Promise<number> {
  const requestId = `lane-set-parent-lease-${randomUUID()}`;
  const claim: LeaseClaimMessage = { type: "lease.claim", requestId, nodeId: child.nodeId, ...key };
  plane.send(claim);
  const reply = await replyTo(plane, requestId, signal);
  if (reply.type === "lease.granted") return reply.epoch;
  if (reply.type === "lease.rejected") throw new Refusal(`refused (${reply.reason})`);
  if (reply.type === "error") throw new Refusal(`refused (${reply.code})`);
  throw new Error(`unexpected ${reply.type}`);
}

async function releaseLease(plane: PlaneConnection, child: FleetAgent, key: LeaseKey, epoch: number,
  warn: (line: string) => void): Promise<void> {
  try {
    const requestId = `lane-set-parent-release-${randomUUID()}`;
    plane.send({ type: "lease.release", requestId, nodeId: child.nodeId, ...key, epoch });
    // Its own budget, so an interrupted command still hands the lease back.
    const reply = await replyTo(plane, requestId, AbortSignal.timeout(RELEASE_BUDGET_MILLISECONDS));
    if (reply.type !== "lease.released") throw new Error(reply.type === "error" ? reply.code : reply.type);
  } catch (error) { warn(`cairn: lease release unconfirmed for ${child.name}: ${messageOf(error)}`); }
}

function replyTo(plane: PlaneConnection, requestId: string, signal: AbortSignal): Promise<ServerMessage> {
  return plane.waitFor(message => "requestId" in message && message.requestId === requestId ? message : undefined, signal);
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type LanePlaneSources = Readonly<{
  readNodeId(environment: NodeJS.ProcessEnv): Promise<string>;
  loadEndpoint(environment: NodeJS.ProcessEnv, signal: AbortSignal): Promise<PlaneEndpoint>;
  open: typeof openPlaneConnectionWithRetry;
}>;

export const LANE_PLANE_SOURCES: LanePlaneSources = {
  readNodeId: async environment => (await loadConfig({ environment, onWarning: () => undefined })).daemon.nodeId,
  loadEndpoint: (environment, signal) => loadLanePlaneEndpoint(environment, signal, ROSTER_FRAME_MAX_BYTES),
  open: openPlaneConnectionWithRetry,
};

/** Opens this machine's lane connection to the plane, the one `cairn-report` uses. */
export async function connectLanePlane(environment: NodeJS.ProcessEnv, signal: AbortSignal, report: (line: string) => void,
  sources: LanePlaneSources = LANE_PLANE_SOURCES): Promise<Readonly<{ plane: PlaneConnection; nodeId: string }>> {
  const nodeId = await sources.readNodeId(environment);
  const endpoint = await sources.loadEndpoint(environment, signal);
  return { plane: await sources.open(endpoint, signal, { report }), nodeId };
}
