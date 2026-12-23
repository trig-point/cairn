import type { AgentStateMessage } from "@cairn/contract";
import type { AttributedAgentStateMessage } from "../src/feed/types.ts";

export type Lane = Readonly<{ id: string; ticket?: string; parent?: string; role?: "orchestrator" | "lane"; state?: AgentStateMessage["state"]; node?: string; parentNode?: string; label?: string; activeRun?: AgentStateMessage["activeRun"] }>;

/** One roster entry, carrying only the fields the owner evidence reads. */
export const agent = ({ id, ticket, parent, role, state = "running", node = "m5", parentNode = node, label = id, activeRun }: Lane) => ({
  nodeId: node,
  message: {
    agentId: id, agentName: id, name: label, sessionId: "s", agentKind: "claude", state, ...(role === undefined ? {} : { role }), ...(activeRun === undefined ? {} : { activeRun }),
    ...(ticket === undefined ? {} : { ticket: { status: "known", key: ticket } }),
    ...(parent === undefined ? {} : { parentRef: { kind: "name", node: parentNode, value: parent } }),
  },
}) as unknown as AttributedAgentStateMessage;

/** The node an entry gets when the test names none. */
export const DEFAULT_NODE = agent({ id: "any" }).nodeId;

/** The row a Herdr restart leaves: no name, and the one Cairn remembered. */
export function restoredAgent(lane: Lane, restoredName: string): AttributedAgentStateMessage {
  const row = agent({ ...lane, label: `unnamed agent (${lane.id})` });
  const message = { ...row.message, restoredName };
  delete message.agentName;
  return { ...row, message };
}
