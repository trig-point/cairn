import { SUPPORTED_AGENT_KINDS, type SupportedAgentKind } from "./agent-kinds.ts";

/**
 * The wire union: every level `codex debug models` reports across its catalog. Claude takes the
 * same five minus ultra. Which subset a harness accepts is the connector's call, not the
 * contract's (CAI-1879).
 */
export const AGENT_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;

export type AgentEffortLevel = (typeof AGENT_EFFORT_LEVELS)[number];

/**
 * A recorded value the sidecar never received, kept distinct from an omitted field, which means
 * a sidecar that predates these fields (CAI-1879).
 */
export const UNRECORDED_LAUNCH_VALUE = "unknown";

export const AGENT_EFFORT_LEVELS_BY_KIND: Readonly<
  Record<SupportedAgentKind, readonly AgentEffortLevel[]>
> = {
  claude: CLAUDE_EFFORT_LEVELS,
  // Codex accepts every level the union holds today, so it is the union until one of them splits.
  codex: AGENT_EFFORT_LEVELS,
  // `muse exec --help` (1.4.7) lists none|minimal|low|medium|high|xhigh|max|ultra, a superset of the union.
  muse: AGENT_EFFORT_LEVELS,
  // `agy --help` (1.5.27) accepts none|low|medium|high|xhigh|max, matching Claude's levels in the wire union.
  gemini: CLAUDE_EFFORT_LEVELS,
};

/** The effort levels each Codex model accepts, from the machine's own catalog. A model not listed is unknown. */
export type CodexModelEfforts = readonly Readonly<{ model: string; efforts: readonly AgentEffortLevel[] }>[];

export function isAgentEffortLevel(candidate: string): candidate is AgentEffortLevel {
  return (AGENT_EFFORT_LEVELS as readonly string[]).includes(candidate);
}

export function agentKindAcceptsEffort(
  agentKind: string,
  effort: string,
): boolean {
  const supportedKind = SUPPORTED_AGENT_KINDS.find((candidate) => candidate === agentKind);
  if (supportedKind === undefined) {
    return false;
  }
  return (AGENT_EFFORT_LEVELS_BY_KIND[supportedKind] as readonly string[]).includes(effort);
}
