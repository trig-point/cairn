import { SUPPORTED_AGENT_KINDS, type SupportedAgentKind } from "./agent-kinds.ts";

/**
 * The wire union covers every effort level that a supported harness can launch.
 */
export const CLAUDE_EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"] as const;
const CODEX_EFFORT_LEVELS = [...CLAUDE_EFFORT_LEVELS, "ultra"] as const;
export const AGENT_EFFORT_LEVELS = [...CODEX_EFFORT_LEVELS, "minimal"] as const;
export const GEMINI_HELIUM_MODEL = "gemini-helium";
export const GEMINI_HELIUM_EFFORTS = ["minimal", "low", "medium", "high", "xhigh"] as const;
export const GEMINI_HELIUM_MODELS = [GEMINI_HELIUM_MODEL,
  ...GEMINI_HELIUM_EFFORTS.map(effort => `${GEMINI_HELIUM_MODEL}-${effort}` as const)] as const;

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
  codex: CODEX_EFFORT_LEVELS,
  // `muse exec --help` (1.4.7) lists none|minimal|low|medium|high|xhigh|max|ultra, a superset of the union.
  muse: AGENT_EFFORT_LEVELS,
  gemini: [...GEMINI_HELIUM_EFFORTS, "max"],
};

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
