import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { isLoopbackBind, isValidAgentName, type AgentSpawnPlacementMessage, type AgentStateMessage, type ServerMessage } from "@cairn/contract";
import { resolveAgentConfigToolingDirectory, type CairnConfig } from "@cairn/contract/config";
import {
  fleetParentRefFromWire, LANE_UPLINK_PATH, machineSubprotocols, resolveFleetParentRef,
  type MachineCredential, type SpawnRelayReply,
} from "@cairn/contract/fleet";
import { CONNECT_RETRY_BUDGET_MILLISECONDS } from "@cairn/contract/connect-retry";
import { awaitFeedSnapshot } from "./plane-feed-snapshot.ts";
import { openPlaneConnectionWithRetry, type PlaneConnection, type PlaneRetryOptions } from "@cairn/host-service/plane-client";

const execute = promisify(execFile);
const APPROVAL_TIMEOUT_MS = 45_000;
const FEED_TIMEOUT_MS = 10_000;

export const LANE_APPROVAL_CHECKER_MISSING = "Update agent-config to install lane-ticket-check.mts";

const APPROVAL_REASON_LIMIT = 300;
// Lines the tooling adds to stderr around the checker's own.
const APPROVAL_NOISE = /^(?:Cairn (?:release|checkout): .*|(?:run|lane-ticket-check)\.mts: telemetry unavailable)$/u;

export class LaneCheckReason extends Error {}

/** The checker's own line among what the tooling writes to stderr, cleaned; empty unless there is exactly one. */
function checkerLine(stderr: string): string {
  const lines = stderr.split(/\r?\n/u).filter(line => line.trim() !== "" && !APPROVAL_NOISE.test(line));
  return lines.length === 1 ? lines[0]!.replace(/\s+/gu, " ").replace(/\p{C}/gu, "").trim().slice(0, APPROVAL_REASON_LIMIT) : "";
}

function approvalFailure(error: unknown): Error {
  const failed = new Error("lane-approval-check-failed", { cause: error });
  // A numeric code means the checker exited on its own; a spawn error, timeout or kill has none.
  if (!(error instanceof Error && "code" in error && typeof error.code === "number" && "stderr" in error
    && typeof error.stderr === "string") || ("killed" in error && error.killed === true)) return failed;
  const reason = checkerLine(error.stderr);
  return reason === "" ? failed : new LaneCheckReason(reason, { cause: error });
}

export function ticketedManagedLaneName(ticket: string, name: string): string {
  const key = ticket.toLowerCase();
  const carriesTicket = new RegExp(`(?:^|[^a-zA-Z0-9])(?:${key}|${ticket.slice(ticket.indexOf("-") + 1)})(?:$|[^a-zA-Z0-9])`, "u").test(name);
  const lane = carriesTicket ? name : `${name}-${key}`;
  if (!isValidAgentName(lane)) throw new Error("invalid-ticketed-lane-name");
  return lane;
}

type CheckedStart = Readonly<{
  name?: string | undefined; kind?: string | undefined; model?: string | undefined; effort?: string | undefined;
  ticket?: string | undefined; resumeSessionId?: string | undefined;
}>;

/** Asks agent-config whether this start may run, or with a ticket alone whether that ticket is approved. A start without a ticket runs unasked where no checker is installed. */
export async function checkLane(
  start: CheckedStart, environment: NodeJS.ProcessEnv, signal: AbortSignal | undefined, warn?: (line: string) => void,
): Promise<void> {
  const { ticket } = start;
  if (ticket === undefined && start.resumeSessionId !== undefined) return;
  const home = userInfo().homedir;
  if (!isAbsolute(home)) throw new Error("lane-approval-unavailable");
  const tooling = resolveAgentConfigToolingDirectory(home);
  const runner = join(tooling, "run.mts");
  const checker = join(tooling, "lane-ticket-check.mts");
  for (const path of [runner, checker]) {
    const file = await stat(path).catch((error: unknown) => {
      const missing = error instanceof Error && "code" in error && error.code === "ENOENT";
      if (missing && ticket === undefined) return undefined;
      if (missing) throw new Error(LANE_APPROVAL_CHECKER_MISSING, { cause: error });
      throw error;
    });
    if (file === undefined) return;
    if (!file.isFile()) throw new Error("lane-approval-unavailable");
    await access(path, constants.R_OK);
  }

  const checkerEnvironment: NodeJS.ProcessEnv = { ...environment, HOME: home };
  delete checkerEnvironment.NODE_OPTIONS;
  delete checkerEnvironment.NODE_PATH;
  const flags = Object.entries({ ticket, name: start.name, kind: start.kind, model: start.model, effort: start.effort })
    .flatMap(([flag, value]) => value === undefined ? [] : [`--${flag}`, value]);
  const { stdout, stderr } = await execute(process.execPath, [runner, "lane-ticket-check.mts", ...flags], {
    env: checkerEnvironment, signal, timeout: APPROVAL_TIMEOUT_MS, maxBuffer: 64 * 1024, windowsHide: true,
  }).catch((error: unknown) => { throw approvalFailure(error); });
  const expected = `${ticket ?? "start"} approved`;
  if (stdout !== `${expected}\n` && stdout !== `${expected}\r\n`) throw new Error("lane-approval-unconfirmed");
  const note = checkerLine(stderr);
  if (note !== "") warn?.(note);
}

export type FleetAgent = AgentStateMessage & { nodeId: string };
type GroupingReceipt = NonNullable<AgentSpawnPlacementMessage["result"]>;
type StartedLane = Extract<SpawnRelayReply, { agentId: string }>;
type ObservedParent = Pick<FleetAgent, "name" | "nodeId">;

function sameAgent(first: FleetAgent, second: FleetAgent): boolean {
  return first.nodeId === second.nodeId && first.name === second.name && first.agentId === second.agentId
    && first.occurrenceId === second.occurrenceId;
}

function parentChain(agents: readonly FleetAgent[], selected: FleetAgent): FleetAgent[] {
  const chain: FleetAgent[] = [];
  let current: FleetAgent | undefined = selected;
  while (current !== undefined) {
    if (chain.includes(current)) return [];
    chain.push(current);
    if (current.parentLinksUnavailable || current.parentRef === undefined) break;
    current = resolveFleetParentRef(agents, fleetParentRefFromWire(current.parentRef));
  }
  return chain;
}

function liveAgents(messages: readonly ServerMessage[]): FleetAgent[] {
  const agents = new Map<string, FleetAgent>();
  for (const message of messages) {
    if (message.type === "agent.feed.status" && message.status === "feed-unavailable") {
      for (const [key, agent] of agents) if (agent.nodeId === message.nodeId) agents.delete(key);
    }
    if ((message.type !== "agent.state" && message.type !== "agent.gone") || message.nodeId === undefined) continue;
    const key = JSON.stringify([message.nodeId, message.occurrenceId]);
    if (message.type === "agent.gone") agents.delete(key);
    else agents.set(key, { ...message, nodeId: message.nodeId, name: message.agentName ?? message.name });
  }
  return [...agents.values()];
}

type FleetFeed = "available" | "pending" | "down" | "unknown";
export type FleetRoster = Readonly<{ agents: FleetAgent[]; feed(node: string): FleetFeed }>;

export function readFleetRoster(history: readonly ServerMessage[], localNode: string): FleetRoster {
  const latest = new Map<string, "available" | "pending" | "down">();
  for (const message of history) {
    if (message.type !== "agent.feed.status" || message.nodeId === undefined) continue;
    // Only an explicit false: an older sidecar sends no flag, and every named parent would be refused.
    latest.set(message.nodeId, message.status !== "feed-available" ? "down" : message.rosterComplete === false ? "pending" : "available");
  }
  // The plane sends a status for every machine it holds, so any other machine without one is unknown to it.
  // This machine, or an empty status stream, proves nothing and counts as down.
  const feed = (node: string): FleetFeed => latest.get(node) ?? (node === localNode || latest.size === 0 ? "down" : "unknown");
  return { agents: liveAgents(history), feed };
}

export type NamedParentSearch = Readonly<{ outcome: "found"; parent: FleetAgent }>
  | Readonly<{ outcome: "ambiguous"; node: string }> | Readonly<{ outcome: "feed-unavailable"; node: string }>
  | Readonly<{ outcome: "unknown-machine"; node: string }> | Readonly<{ outcome: "not-found" }>;

/** Walks machines in order: the first holding the name decides; a down machine may hide the name, so it ends the walk. */
export function findNamedParent({ agents, feed }: FleetRoster, name: string, order: readonly string[]): NamedParentSearch {
  for (const node of order) {
    if (agents.some(agent => agent.nodeId === node && agent.name === name)) {
      const parent = resolveFleetParentRef(agents, { kind: "name", node, name });
      return parent === undefined ? { outcome: "ambiguous", node } : { outcome: "found", parent };
    }
    const status = feed(node);
    if (status === "down" || status === "pending") return { outcome: "feed-unavailable", node };
    if (status === "unknown") return { outcome: "unknown-machine", node };
  }
  return { outcome: "not-found" };
}

function feedSignal(signal: AbortSignal | undefined, extraMilliseconds = 0): AbortSignal {
  const timeout = AbortSignal.timeout(FEED_TIMEOUT_MS + extraMilliseconds);
  return signal === undefined ? timeout : AbortSignal.any([signal, timeout]);
}

type ManagedGrouping = Readonly<{
  namedParentNode: string;
  close(): void;
  confirm(reply: StartedLane, replayed: boolean, receipt?: GroupingReceipt): Promise<ObservedParent>;
}>;

export class LaneParentNotFound extends Error {}
/** A searched machine's feed is down, so its rows may hide the parent. */
export class LaneParentFeedUnavailable extends Error {}

type Uplink = NonNullable<CairnConfig["connector"]>["uplink"];

/** A plane connection that already holds the fleet's current roster. */
async function openFleetFeed(
  uplink: Uplink, credential: MachineCredential, signal: AbortSignal | undefined, planeRetry: PlaneRetryOptions,
): Promise<PlaneConnection> {
  const url = new URL(LANE_UPLINK_PATH, uplink.url);
  if (url.protocol !== "wss:" && (url.protocol !== "ws:" || !isLoopbackBind(url.hostname.replace(/^\[|\]$/gu, "")))) {
    throw new Error("managed-feed-requires-tls");
  }
  const plane = await openPlaneConnectionWithRetry({
    url: url.href, origin: url.origin, protocols: machineSubprotocols(credential.secret), headers: {},
    credentialFiles: [uplink.credentialPath],
  }, feedSignal(signal, CONNECT_RETRY_BUDGET_MILLISECONDS), planeRetry);
  const opening = feedSignal(signal);
  try {
    const feedId = "managed-lane-feed";
    const fenceId = `managed-lane-fence-${randomUUID()}`;
    await awaitFeedSnapshot(plane, { feedId, fenceId, nodeId: credential.nodeId, signal: opening, onFeedError: () => new Error("managed-feed-refused") });
    return plane;
  } catch (error) {
    plane.close();
    throw error;
  }
}

/** This machine's agents, whose roles include the stored and designated ones. */
export async function readLocalFleetAgents(uplink: Uplink, credential: MachineCredential, signal: AbortSignal | undefined): Promise<FleetAgent[]> {
  const plane = await openFleetFeed(uplink, credential, signal, {});
  try {
    const roster = readFleetRoster(plane.history(), credential.nodeId);
    // An unread feed lists no agents, which must not pass for agents with no stored role.
    if (roster.feed(credential.nodeId) !== "available") throw new LaneParentFeedUnavailable(`${credential.nodeId} feed unavailable`);
    return roster.agents.filter(agent => agent.nodeId === credential.nodeId);
  } finally { plane.close(); }
}

export async function observeManagedGrouping(
  uplink: Uplink, credential: MachineCredential,
  { name: parentName, node: savedNode }: Readonly<{ name: string; node?: string | undefined }>,
  targetNode: string | undefined, signal: AbortSignal | undefined, planeRetry: PlaneRetryOptions = {},
): Promise<ManagedGrouping> {
  const plane = await openFleetFeed(uplink, credential, signal, planeRetry);
  try {
    const sourceNode = credential.nodeId;
    const roster = readFleetRoster(plane.history(), sourceNode);
    const { agents } = roster;
    const nodes = savedNode !== undefined ? [savedNode] : targetNode === undefined || targetNode === sourceNode ? [sourceNode] : [sourceNode, targetNode];
    const search = findNamedParent(roster, parentName, nodes);
    if (search.outcome === "feed-unavailable") throw new LaneParentFeedUnavailable(`${search.node} feed unavailable; retry`);
    if (search.outcome === "unknown-machine") throw new LaneParentNotFound(`unknown machine ${search.node}`);
    if (search.outcome === "not-found") throw new LaneParentNotFound(savedNode === undefined ? `Searched machines ${nodes.join(" and ")}` : `Searched machine ${savedNode}`);
    if (search.outcome === "ambiguous") throw new Error("parent-unconfirmed");
    const { parent } = search;
    const parents = parentChain(agents, parent);
    const from = plane.history().length;
    return {
      namedParentNode: parent.nodeId,
      close: () => plane.close(),
      confirm: (reply, replayed, receipt) => confirmGrouping(plane, parents, targetNode, reply, receipt, replayed ? 0 : from, feedSignal(signal)),
    };
  } catch (error) {
    plane.close();
    throw error;
  }
}

async function confirmGrouping(
  plane: PlaneConnection, parents: readonly FleetAgent[], targetNode: string | undefined,
  reply: StartedLane, receipt: GroupingReceipt | undefined, from: number, signal: AbortSignal,
): Promise<ObservedParent> {
  if (targetNode !== undefined && reply.nodeId !== targetNode) throw new Error("unexpected-spawn-node");
  const isChild = (agent: AgentStateMessage) => agent.nodeId === reply.nodeId && agent.occurrenceId === reply.occurrenceId
    && agent.cairnAgentIdStatus === "bound" && agent.cairnAgentId === reply.agentId && agent.paneId === reply.paneId;
  const recordedRef = receipt?.parentRef === undefined ? undefined : fleetParentRefFromWire(receipt.parentRef);
  const isParentUpdate = (agent: AgentStateMessage) => receipt === undefined
    ? parents.some(parent => parent.nodeId === agent.nodeId && parent.agentId === agent.agentId)
    : recordedRef?.node === agent.nodeId && receipt.parentAgentId === agent.agentId;
  let sawChild = false;
  return plane.waitFor(message => {
    if (message.type !== "agent.state") return undefined;
    if (isChild(message)) sawChild = true;
    else if (!isParentUpdate(message)) return undefined;
    if (!sawChild) return undefined;
    const agents = liveAgents(plane.history());
    const child = agents.find(isChild);
    if (child?.parentRef === undefined) return undefined;
    const observed = resolveFleetParentRef(agents, fleetParentRefFromWire(child.parentRef));
    if (observed === undefined) return undefined;
    if (receipt === undefined) {
      // A replay without a result can use only the parent identities captured before launch.
      if (child.parentLinksUnavailable || !parents.some(parent => sameAgent(parent, observed))) return undefined;
    } else if (recordedRef === undefined || receipt.parentAgentId !== observed.agentId
      || resolveFleetParentRef(agents, recordedRef) !== observed) return undefined;
    return { name: observed.name, nodeId: observed.nodeId };
  }, signal, from);
}
