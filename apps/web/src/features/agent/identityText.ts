import type { AgentRow } from "../../shared/fleet/model.js";

/** A parent elsewhere in the fleet has to name its machine, or the line reads as a local one. */
function parentText(agent: AgentRow): string | null {
  const reference = agent.parentRef;
  if (reference === undefined) {
    return agent.parentId ?? null;
  }
  const referenced = reference.kind === "name" ? reference.name : reference.id;
  return reference.node === agent.machine ? referenced : `${referenced} (${reference.node})`;
}

export function lineageLabel(agent: AgentRow): string {
  if (agent.role === "director") return "director";
  const parent = parentText(agent);
  if (parent !== null) {
    return `under ${parent}`;
  }
  return agent.role === "orchestrator" ? "orchestrator" : "no orchestrator";
}
