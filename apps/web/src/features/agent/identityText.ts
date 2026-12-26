import type { AgentRow } from "../../shared/fleet/model.js";

export function machineLabel(nodeId: string, machineNames?: ReadonlyMap<string, string>): string {
  const name = machineNames?.get(nodeId) ?? nodeId;
  if (name === nodeId || machineNames === undefined) return name;
  for (const [otherNode, otherName] of machineNames) {
    if (otherNode !== nodeId && otherName === name) return `${name} [${nodeId}]`;
  }
  return name;
}

/** A parent elsewhere in the fleet has to name its machine, or the line reads as a local one. */
function parentText(agent: AgentRow, machineNames?: ReadonlyMap<string, string>): string | null {
  const reference = agent.parentRef;
  if (reference === undefined) {
    return agent.parentId ?? null;
  }
  const referenced = reference.kind === "name" ? reference.name : reference.id;
  return reference.node === agent.machine ? referenced : `${referenced} (${machineLabel(reference.node, machineNames)})`;
}

export function lineageLabel(agent: AgentRow, machineNames?: ReadonlyMap<string, string>): string {
  if (agent.role === "director") return "director";
  const parent = parentText(agent, machineNames);
  if (parent !== null) {
    return `under ${parent}`;
  }
  return agent.role === "orchestrator" ? "orchestrator" : "no orchestrator";
}
