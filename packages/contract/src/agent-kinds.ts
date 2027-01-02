export const SUPPORTED_AGENT_KINDS = ["claude", "codex", "muse", "gemini"] as const;

export type SupportedAgentKind = (typeof SUPPORTED_AGENT_KINDS)[number];

/** The agents Cairn can be installed for; one of them is enough. Muse is left out because setup has no check for it. */
export const SETUP_AGENT_KINDS = ["claude", "codex", "gemini"] as const satisfies readonly SupportedAgentKind[];

export type SetupAgentKind = (typeof SETUP_AGENT_KINDS)[number];

const AGENT_KIND_RUNTIME = {
  claude: { herdrKind: "claude", sessionSource: "herdr:claude", executable: "claude" },
  codex: { herdrKind: "codex", sessionSource: "herdr:codex", executable: "codex" },
  muse: { herdrKind: "muse", sessionSource: "herdr:muse", executable: "muse" },
  gemini: { herdrKind: "agy", sessionSource: "herdr:antigravity_cli", executable: "agy" },
} as const satisfies Record<SupportedAgentKind, Readonly<{
  herdrKind: string;
  sessionSource: string;
  executable: string;
}>>;

/** Maps a contract kind or Herdr/CLI alias (such as `agy`) to its canonical SupportedAgentKind. */
export function supportedAgentKindFor(value: string | undefined): SupportedAgentKind | undefined {
  if (value === undefined) return undefined;
  for (const kind of SUPPORTED_AGENT_KINDS) {
    if (value === kind || value === AGENT_KIND_RUNTIME[kind].herdrKind) {
      return kind;
    }
  }
  return undefined;
}

export function herdrAgentKindFor(kind: SupportedAgentKind): string {
  return AGENT_KIND_RUNTIME[kind].herdrKind;
}

export function herdrSessionSourceFor(kind: SupportedAgentKind): string {
  return AGENT_KIND_RUNTIME[kind].sessionSource;
}

/** The kinds the page starts with a plain agent.spawn: no managed placement and no profile. */
export const DIRECT_START_KINDS = ["gemini", "muse"] as const satisfies readonly SupportedAgentKind[];

export function isDirectStartKind(kind: string): kind is (typeof DIRECT_START_KINDS)[number] {
  return (DIRECT_START_KINDS as readonly string[]).includes(kind);
}

export function agentCliExecutableFor(kind: SupportedAgentKind): string {
  return AGENT_KIND_RUNTIME[kind].executable;
}

export function agentKindForPeer<Kind extends string | undefined, Fallback extends string | undefined>(
  kind: Kind, knowsGemini: boolean, fallback: Fallback,
): Kind | Fallback {
  return !knowsGemini && supportedAgentKindFor(kind) === "gemini" ? fallback : kind;
}

export function agentKindReportForPeer<Report extends { gemini?: unknown }>(
  report: Report | undefined,
  geminiKind: boolean,
): Omit<Report, "gemini"> | Report | undefined {
  if (report === undefined || geminiKind || !Object.hasOwn(report, "gemini")) return report;
  const legacy = { ...report };
  delete legacy.gemini;
  return legacy;
}

// Muse is probed like the others, but stays optional: present is reported, absent is unreported, never missing.
export type AgentCliPresence = Readonly<{
  claude?: "present" | "missing";
  codex?: "present" | "missing";
  muse?: "present" | "missing";
  gemini?: "present" | "missing";
}>;

/**
 * The models a machine offers per agent kind. A kind is absent, never empty, when its list could
 * not be produced, so a reader falls back to BUILT_IN_LAUNCH_MODELS for that kind alone.
 */
export type LaunchModels = Readonly<Partial<Record<SupportedAgentKind, readonly string[]>>>;

/** The Gemini models served by each route; a route whose list could not be read is absent, never empty. */
export type GeminiRouteModels = Readonly<{
  gateway?: readonly string[];
  "own-login"?: readonly string[];
}>;

/**
 * The offline fallback for a machine that has not reported, and the full Claude names a connector
 * reports beside the aliases. Offered, not enforced: the spawn model field stays free text.
 */
export const BUILT_IN_LAUNCH_MODELS = {
  claude: ["claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"],
  codex: ["gpt-6.3-astra", "gpt-6.2-sol", "gpt-6-luna", "gpt-5.6-sol", "gpt-6.1-terra"],
  muse: ["muse-ember-1.1", "muse-wonder-full-1.0", "muse-spark-1.3"],
  gemini: [],
} as const satisfies Record<SupportedAgentKind, readonly string[]>;

export const CHECK_AGENT_MODELS = {
  claude: { model: "claude-haiku-5-5", effort: "low" },
  codex: { model: "gpt-6-luna", effort: "low" },
  // The Gemini gateway maps this bare name to its own level (cliproxy-google.ts).
  gemini: { model: "gemini-4-hydrogen", effort: "low" },
} as const satisfies Record<SetupAgentKind, Readonly<{ model: string; effort: string }>>;

export function checkAgentModelAvailability(kind: SetupAgentKind, models: Readonly<Partial<Record<SupportedAgentKind, readonly string[] | undefined>>> | undefined): "available" | "unavailable" | "unknown" {
  const offered = models?.[kind];
  if (offered === undefined) return "unknown";
  const { model, effort } = CHECK_AGENT_MODELS[kind];
  return offered.includes(model) || (kind === "gemini" && offered.includes(`${model}-${effort}`)) ? "available" : "unavailable";
}

export function checkModelUnavailableMessage(kind: SetupAgentKind, machine: string): string {
  return `${CHECK_AGENT_MODELS[kind].model} is not available on ${machine}. Update ${agentCliExecutableFor(kind)} on ${machine}, then restart Cairn there.`;
}

/** The aliases `claude --help` documents for `--model`; each resolves to that family's latest. */
export const CLAUDE_MODEL_ALIASES = ["opus", "fable", "sonnet", "haiku"] as const;
