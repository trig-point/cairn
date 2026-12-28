import {
  AGENT_EFFORT_LEVELS_BY_KIND,
  BUILT_IN_LAUNCH_MODELS,
  SUPPORTED_AGENT_KINDS,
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
  return SUPPORTED_AGENT_KINDS.filter((kind) => kind !== "muse"
    && (explicitMachine || kind !== "gemini")
    && machineFeed?.feed === "live" && machineFeed.agentCliPresence?.[kind] === "present");
}

export function effortOptionsForKind(
  kind: string,
  model?: string,
  machineFeed?: Pick<MachineFeed, "launchModels" | "codexModelEfforts">,
): readonly AgentEffortLevel[] {
  if (usesGeminiModelEffort(kind, model, machineFeed)) return [];
  if (model !== undefined && followsModelCatalog(kind, machineFeed)) {
    return machineFeed?.codexModelEfforts?.find((entry) => entry.model === model)?.efforts ?? [];
  }
  const agentKind = supportedKind(kind);
  return agentKind === undefined ? [] : AGENT_EFFORT_LEVELS_BY_KIND[agentKind];
}

/** Until the machine's list arrives, nothing is known about a model and its kind's levels stand. */
export function followsModelCatalog(kind: string, machineFeed: Pick<MachineFeed, "launchModels"> | undefined): boolean {
  return kind === "codex" && machineFeed?.launchModels?.codex !== undefined;
}

export function usesGeminiModelEffort(
  kind: string,
  model: string | undefined,
  machineFeed: Pick<MachineFeed, "launchModels"> | undefined,
): boolean {
  const suffixStart = model?.lastIndexOf("-") ?? -1;
  return kind === "gemini" && model !== undefined
    && machineFeed?.launchModels?.gemini?.includes(model) === true
    && suffixStart > 0 && kindAcceptsEffort(kind, model.slice(suffixStart + 1));
}

/** The draft as it is sent and saved: a level its model doesn't take is left to the agent. */
export function withModelEffort<Draft extends Readonly<{ kind: string; model: string; effort: string }>>(
  draft: Draft,
  machineFeed: Pick<MachineFeed, "launchModels" | "codexModelEfforts"> | undefined,
): Draft {
  const offered: readonly string[] = effortOptionsForKind(draft.kind, draft.model.trim(), machineFeed);
  return draft.effort === "" || offered.includes(draft.effort) ? draft : { ...draft, effort: "" };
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
  return (effortOptionsForKind(kind) as readonly string[]).includes(effort);
}
