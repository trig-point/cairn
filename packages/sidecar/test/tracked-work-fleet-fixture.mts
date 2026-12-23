import type { AgentStateMessage } from "@cairn/contract";
import type { AttributedAgentStateMessage } from "../src/feed/types.ts";

export type Lane = Readonly<{ id: string; ticket?: string; parent?: string; role?: "orchestrator" | "lane"; state?: AgentStateMessage["state"]; node?: string; parentNode?: string; label?: string; restored?: string }>;

/** One roster entry, carrying only the fields the owner evidence reads. `restored` is the row a Herdr restart leaves: no name, and the one Cairn remembered. */
export const agent = ({ id, ticket, parent, role, state = "running", node = "m5", parentNode = node, label = id, restored }: Lane) => ({
  nodeId: node,
  message: {
    agentId: id, ...(restored === undefined ? { agentName: id, name: label } : { name: `unnamed agent (${id})`, restoredName: restored }), sessionId: "s", agentKind: "claude", state, ...(role === undefined ? {} : { role }),
    ...(ticket === undefined ? {} : { ticket: { status: "known", key: ticket } }),
    ...(parent === undefined ? {} : { parentRef: { kind: "name", node: parentNode, value: parent } }),
  },
}) as unknown as AttributedAgentStateMessage;
