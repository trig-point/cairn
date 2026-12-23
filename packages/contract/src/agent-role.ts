export const AGENT_ROLES = ["orchestrator", "lane", "director"] as const;

export type AgentRole = (typeof AGENT_ROLES)[number];

export function isGroupLeader(role: AgentRole | undefined): boolean {
  return role === "orchestrator" || role === "director";
}

/** The role an agent's name alone gives it: `orch` as a whole word between dashes or underscores leads a crew. */
export function roleForAgentName(agentName: string): AgentRole {
  return /(?:^|[-_])orch(?:$|[-_])/u.test(agentName.toLowerCase()) ? "orchestrator" : "lane";
}

/** Legacy grouping counts any parented row as a lane, even when its role is orchestrator. */
export function directorForLegacyPeer<Agent extends {
  role?: AgentRole | undefined;
  parentAgentId: string | null;
  parentRef?: unknown;
  parentLabel?: string | undefined;
}>(agent: Agent): Agent {
  if (agent.role !== "director") return agent;
  const legacy: Agent = { ...agent, role: "orchestrator", parentAgentId: null };
  delete legacy.parentRef;
  delete legacy.parentLabel;
  return legacy;
}

export function isAgentRole(value: unknown): value is AgentRole {
  return AGENT_ROLES.some(role => role === value);
}
