import {
  fleetParentRefFromWire,
  resolveFleetParentRef,
  waitingOnRun,
  walkFleetGroupingParent,
  type AgentStateMessage,
  type FleetGroupableAgent,
} from "@cairn/contract";
import type { ExternalRef, TrackedItem } from "@cairn/contract/tracked-work";
import { railEntrySchema, type NamedOrchestrator, type NotReportingMachine, type NotReportingReason, type RowState } from "@cairn/contract/tracked-work-page";
import type { FeedConsumer } from "./feed/consumer.ts";
import type { AttributedAgentStateMessage } from "./feed/types.ts";
import { confirmedMembers, type AssignmentClaim } from "./tracked-work-attention.ts";
import { newestReads } from "./tracked-work-plan-reading.ts";
import { refKey, type ItemEvidence } from "./tracked-work-state.ts";

/**
 * `roster` is every machine with a fresh inventory, so parents resolve on any of them. Only lanes on a `stamping`
 * machine may claim a ticket; a machine with a fresh empty roster is in `stamping`. `notReporting` names every other
 * machine, by node id, with its name and the reason it gives no lanes.
 */
export type FleetReading = Readonly<{ roster: readonly AttributedAgentStateMessage[]; stamping: ReadonlySet<string>; notReporting: ReadonlyMap<string, NotReportingMachine> }>;

type StampSources = Readonly<{ hostNodeId: string; hostHasUplink: boolean; hostHasConnector: boolean; protocolOf: (nodeId: string) => number | undefined }>;

/** Why a machine with a fresh roster still cannot stamp tickets. */
export type StampBlock = Extract<NotReportingReason, "connector-too-old" | "host-not-set-up">;

/** The host stamps through its own connector state root; a remote machine stamps from the lane ticket protocol, and one reporting no protocol counts as too old. Undefined means it stamps. */
export const stampCheck = ({ hostNodeId, hostHasUplink, hostHasConnector, protocolOf }: StampSources) => (nodeId: string): StampBlock | undefined => {
  if (nodeId === hostNodeId) return hostHasUplink && hostHasConnector ? undefined : "host-not-set-up";
  const protocol = protocolOf(nodeId);
  return protocol !== undefined ? undefined : "connector-too-old";
};

type AgentRef = NonNullable<AssignmentClaim["orchestrator"]>;

/** A connected machine with no current roster may hold any agent, so nothing is concluded from a name it could hide. */
export const ROSTER_NOT_CURRENT: ReadonlySet<NotReportingReason> = new Set(["roster-not-sent", "roster-stale"]);

export type OrchestratorReading =
  | Readonly<{ state: "running"; ref: AgentRef; agent: AttributedAgentStateMessage }>
  | Readonly<{ state: Exclude<NamedOrchestrator["state"], "running"> }>;

/**
 * Who the operator's stored name is right now: the one agent of that name on any machine, whatever its role, by its
 * Herdr name or, after a restart cleared that, its restored name. An undefined fleet was not read and proves nothing.
 */
export function findOrchestrator(name: string, fleet: FleetReading | undefined): OrchestratorReading {
  if (fleet === undefined) return { state: "unknown" };
  const [agent, ...others] = fleet.roster.filter(({ message }) => (message.agentName ?? message.restoredName) === name);
  if (others.length > 0) return { state: "ambiguous" };
  if (agent === undefined) return { state: [...fleet.notReporting.values()].some(({ reason }) => ROSTER_NOT_CURRENT.has(reason)) ? "unknown" : "not-running" };
  const ref = { node: agent.nodeId, agentId: agent.message.agentId, name };
  return usable(ref) ? { state: "running", ref, agent } : { state: "unknown" };
}

function unavailableReason(unavailable: Exclude<ReturnType<FeedConsumer["unavailableValue"]>, "revoked" | undefined>): NotReportingReason {
  switch (unavailable) {
    case "offline": return "offline";
    case "never-connected": return "never-connected";
    case "version-mismatch": return "connector-too-old";
  }
}

/** A machine that is down, stale or never connected gives no rows; one that cannot stamp gives rows but no claims. A revoked machine has left the registry and is not named. */
export function readFleet(
  feed: Pick<FeedConsumer, "availability" | "unavailableValue" | "liveFleetInventory" | "getRoster">,
  stampBlockOf: (nodeId: string) => StampBlock | undefined,
  machineNameFor: (nodeId: string) => string | undefined = () => undefined,
  isConnected: (nodeId: string) => boolean = () => false,
  { screenOnly = false }: { screenOnly?: boolean } = {},
): FleetReading {
  const fresh = new Set<string>();
  const stamping = new Set<string>();
  const notReporting = new Map<string, NotReportingMachine>();
  const silent = (nodeId: string, reason: NotReportingReason) => notReporting.set(nodeId, { machine: machineNameFor(nodeId) ?? nodeId, reason });
  for (const nodeId of feed.availability().keys()) {
    const unavailable = feed.unavailableValue(nodeId);
    if (unavailable === "revoked") continue;
    if (unavailable !== undefined) {
      // A connected machine without its agent feed is switched on, and a lane may still work there.
      silent(nodeId, unavailable !== "version-mismatch" && isConnected(nodeId) ? stampBlockOf(nodeId) ?? "roster-not-sent" : unavailableReason(unavailable));
      continue;
    }
    const inventory = feed.liveFleetInventory(nodeId);
    if (inventory === undefined || inventory === "stale") {
      silent(nodeId, inventory === undefined ? "roster-not-sent" : "roster-stale");
      continue;
    }
    fresh.add(nodeId);
    const block = stampBlockOf(nodeId);
    if (block === undefined) stamping.add(nodeId);
    else silent(nodeId, block);
  }
  const roster = fresh.size === 0 ? [] : feed.getRoster({ completedOnly: true, screenOnly }).filter(({ nodeId }) => fresh.has(nodeId));
  return { roster, stamping, notReporting };
}

/** Reads the lanes with the host's own sources. The host runs this code, so it is always on; a remote machine has a protocol only while it is connected. */
export function fleetReader(
  feed: Parameters<typeof readFleet>[0], sources: StampSources, machineNameFor: (nodeId: string) => string | undefined,
  options?: Parameters<typeof readFleet>[4],
): () => FleetReading {
  const isConnected = (nodeId: string) => nodeId === sources.hostNodeId || sources.protocolOf(nodeId) !== undefined;
  return () => readFleet(feed, stampCheck(sources), machineNameFor, isConnected, options);
}

/** Finds the one issue a ticket key names across every tracked project, or undefined when none or several do. */
export type TicketIndex = ((key: string) => ExternalRef | undefined) & Readonly<{ keyOf?: (issueRef: ExternalRef) => string | undefined }>;

/** Keys every present member across the tracked projects, a present key before an earlier one; the same issue in two projects is one match. */
export function ticketIndex(items: readonly Readonly<{ item: TrackedItem; evidence: ItemEvidence }>[]): TicketIndex {
  const issues = new Map<string, Map<string, ExternalRef>>();
  const earlier = new Map<string, Map<string, ExternalRef>>();
  const keys = new Map<string, string>();
  const record = (index: typeof issues, name: string, issueRef: ExternalRef) =>
    index.set(name.toUpperCase(), (index.get(name.toUpperCase()) ?? new Map<string, ExternalRef>()).set(refKey(issueRef), issueRef));
  for (const { evidence } of items) {
    for (const { identifier, previousIdentifiers = [], issueRef } of confirmedMembers(evidence) ?? []) {
      record(issues, identifier, issueRef);
      keys.set(refKey(issueRef), identifier);
      for (const name of previousIdentifiers) record(earlier, name, issueRef);
    }
  }
  // The list of a project given up is never read again, so a counted read's key goes before it.
  const newest = newestReads(items);
  const issueOf = (key: string) => {
    const [issue, ...others] = [...((issues.get(key.toUpperCase()) ?? earlier.get(key.toUpperCase()))?.values() ?? [])];
    return others.length > 0 ? undefined : issue;
  };
  return Object.assign(issueOf, { keyOf: (issueRef: ExternalRef) => newest.get(refKey(issueRef))?.member.identifier ?? keys.get(refKey(issueRef)) });
}

/**
 * One claim per stamped lane whose ticket key is a present member of exactly one issue across the tracked projects,
 * with that member's connection. A name is not evidence, and a key on two issues names no owner.
 */
export function claimsFromRoster(roster: readonly AttributedAgentStateMessage[], stamping: ReadonlySet<string>, issueOf: TicketIndex): AssignmentClaim[] {
  const agents = roster.map(({ nodeId, message }): Candidate => ({
    nodeId, agentId: message.agentId, name: message.agentName ?? "", label: message.restoredName ?? message.name, agentKind: message.agentKind, sessionId: message.sessionId,
    cairnAgentId: message.cairnAgentId, cairnAgentIdStatus: message.cairnAgentIdStatus,
    ...(message.role === undefined ? {} : { role: message.role }),
    ...(message.parentRef === undefined ? {} : { parentRef: fleetParentRefFromWire(message.parentRef) }),
  }));
  return roster.flatMap(({ nodeId, message }, index): AssignmentClaim[] => {
    const { ticket } = message;
    if (ticket?.status !== "known" || !stamping.has(nodeId)) return [];
    const issue = issueOf(ticket.key);
    const lane = agentRef(nodeId, message);
    if (issue === undefined || !usable(lane)) return [];
    return [{ lane, orchestrator: orchestratorOf(agents, agents[index]!), connectionId: issue.connectionId, ticketKey: issueOf.keyOf?.(issue) ?? ticket.key, live: true, startedAt: null, rowState: rowStateOf(message) }];
  });
}

/** Parents match on the raw Herdr name, as compose.ts does; `label` is the display name the page shows. */
type Candidate = FleetGroupableAgent & Readonly<{ label: string }>;

const agentRef = (node: string, message: AgentStateMessage): AgentRef => ({ node, agentId: message.agentId, name: message.name });

/** The page's own limits on an agent reference, so one odd name cannot fail the whole page. */
const usable = (ref: AgentRef): boolean => railEntrySchema.shape.orchestrator.safeParse(ref).success;

/** The group leader above the lane's parent, or null when the parent or any link above it does not resolve to one. */
function orchestratorOf(agents: readonly Candidate[], lane: Candidate): AgentRef | null {
  const parent = lane.parentRef === undefined ? undefined : resolveFleetParentRef(agents, lane.parentRef);
  if (parent === undefined) return null;
  const walked = walkFleetGroupingParent(agents, parent.nodeId, parent.agentId, lane);
  if (walked.kind !== "orchestrator") return null;
  const { nodeId, agentId, label } = walked.orchestrator;
  const ref = { node: nodeId, agentId, name: label };
  return usable(ref) ? ref : null;
}

export function orchestratorIdle(message: AgentStateMessage, status: NonNullable<ReturnType<FeedConsumer["locateOccurrence"]>>["agentStatus"]): boolean {
  return (status === "idle" || status === "done") && message.background !== true && rowStateOf(message) === "idle";
}

/** A lane asking a question needs the operator, even when it asks its orchestrator; blocked and starting stay unknown. */
function rowStateOf({ state, activeRun }: AgentStateMessage): RowState {
  if (waitingOnRun(state === "waiting", activeRun) !== undefined) return "waiting-on-run";
  switch (state) {
    case "question": return "needs-you";
    case "running": return "working";
    case "waiting": return "idle";
    default: return "unknown";
  }
}
