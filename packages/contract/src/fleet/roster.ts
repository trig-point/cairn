import type { AgentStateMessage, ServerMessage } from "../generated/types.ts";
import { resolveFleetParentRef } from "./parent-ref.ts";

type FleetAgent = AgentStateMessage & { nodeId: string };

function liveAgents(messages: readonly ServerMessage[]): FleetAgent[] {
  const agents = new Map<string, FleetAgent>();
  for (const message of messages) {
    if (message.type === "agent.feed.status" && message.status === "feed-unavailable") {
      for (const [key, agent] of agents) if (agent.nodeId === message.nodeId) agents.delete(key);
    }
    if ((message.type !== "agent.state" && message.type !== "agent.gone") || message.nodeId === undefined) continue;
    const key = JSON.stringify([message.nodeId, message.occurrenceId]);
    if (message.type === "agent.gone") agents.delete(key);
    else agents.set(key, { ...message, nodeId: message.nodeId, name: message.agentName ?? message.restoredName ?? message.name });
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
