import {
  AGENT_EFFORT_LEVELS_BY_KIND,
  BUILT_IN_LAUNCH_MODELS,
  GEMINI_HELIUM_EFFORTS,
  GEMINI_HELIUM_MODEL,
  GEMINI_HELIUM_MODELS,
  isDirectStartKind,
  SUPPORTED_AGENT_KINDS,
  agentKindAcceptsEffort,
  type AgentEffortLevel,
  type SupportedAgentKind,
} from "@cairn/contract";
import type { MachineFeed } from "../../shared/fleet/model.ts";

function supportedKind(kind: string): SupportedAgentKind | undefined {
  return SUPPORTED_AGENT_KINDS.find((candidate) => candidate === kind);
}

export function availableAgentKinds(
  machineFeed: Pick<MachineFeed, "feed" | "agentCliPresence"> | undefined,
  explicitMachine = true,
): readonly SupportedAgentKind[] {
  return SUPPORTED_AGENT_KINDS.filter((kind) => (explicitMachine || !isDirectStartKind(kind))
    && machineFeed?.feed === "live" && machineFeed.agentCliPresence?.[kind] === "present");
}

export function effortOptionsForKind(
  kind: string,
  model?: string,
  machineFeed?: Pick<MachineFeed, "launchModels">,
): readonly AgentEffortLevel[] {
  if (usesGeminiModelEffort(kind, model, machineFeed)) return [];
  if (kind === "gemini" && model === GEMINI_HELIUM_MODEL) return GEMINI_HELIUM_EFFORTS;
  const agentKind = supportedKind(kind);
  if (agentKind === undefined) return [];
  const levels = AGENT_EFFORT_LEVELS_BY_KIND[agentKind];
  return agentKind === "gemini" ? levels.filter(effort => effort !== "minimal") : levels;
}

export function usesGeminiModelEffort(
  kind: string,
  model: string | undefined,
  machineFeed: Pick<MachineFeed, "launchModels"> | undefined,
): boolean {
  const suffixStart = model?.lastIndexOf("-") ?? -1;
  return kind === "gemini" && model !== undefined
    && (GEMINI_HELIUM_MODELS.some(variant => variant !== GEMINI_HELIUM_MODEL && variant === model)
      || machineFeed?.launchModels?.gemini?.includes(model) === true)
    && suffixStart > 0 && agentKindAcceptsEffort(kind, model.slice(suffixStart + 1));
}

/** The chosen machine's reported list for that kind, falling back to the offline built-in table. */
export function knownModelsForKind(
  kind: string,
  machineFeed?: Pick<MachineFeed, "launchModels">,
): readonly string[] {
  const agentKind = supportedKind(kind);
  if (agentKind === undefined) {
    return [];
  }
  return machineFeed?.launchModels?.[agentKind] ?? BUILT_IN_LAUNCH_MODELS[agentKind];
}

export function kindAcceptsEffort(kind: string, effort: string): boolean {
  return agentKindAcceptsEffort(kind, effort);
}

/** Why this agent type cannot start in bypass on any machine. */
export function bypassKindRefusal(kind: string | undefined): string | undefined {
  return kind === "muse" ? "Not available for Muse" : undefined;
}
