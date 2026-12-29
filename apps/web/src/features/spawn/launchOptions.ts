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

type EffortFeed = Pick<MachineFeed, "launchModels" | "codexModelEfforts">;
/** One machine's feed, or the feeds of every machine an automatic start may reach. */
type EffortFeeds = EffortFeed | readonly EffortFeed[] | undefined;

const feedList = (feeds: EffortFeeds): readonly EffortFeed[] => feeds === undefined ? [] : [feeds].flat();

/** The lists the chosen model is checked against. None for a resume without a model, or before any list arrived. */
function modelCatalogs(kind: string, model: string, feeds: EffortFeeds, resuming: boolean): readonly EffortFeed[] {
  if (kind !== "codex" || (resuming && model === "")) return [];
  return feedList(feeds).filter((feed) => feed.launchModels?.codex !== undefined);
}

/** The one rule for which levels are offered, sent and saved. */
export function effortOptionsForKind(
  kind: string,
  model = "",
  feeds?: EffortFeeds,
  resuming = false,
): readonly AgentEffortLevel[] {
  if (usesGeminiModelEffort(kind, model, feedList(feeds)[0])) return [];
  if (kind === "gemini" && model === GEMINI_HELIUM_MODEL) return GEMINI_HELIUM_EFFORTS;
  const agentKind = supportedKind(kind);
  const levels = agentKind === undefined ? [] : AGENT_EFFORT_LEVELS_BY_KIND[agentKind];
  if (agentKind === "gemini") return levels.filter((effort) => effort !== "minimal");
  const catalogs = modelCatalogs(kind, model, feeds, resuming);
  return levels.filter((level) => catalogs.every((feed) =>
    feed.codexModelEfforts?.find((entry) => entry.model === model)?.efforts.includes(level) === true));
}

export function followsModelCatalog(kind: string, model: string, feeds: EffortFeeds, resuming: boolean): boolean {
  return modelCatalogs(kind, model, feeds, resuming).length > 0;
}

/** The feeds a start on that machine may reach; "" is Automatic, where the host chooses. */
export function reachableFeeds(
  machine: string,
  options: readonly Readonly<{ machine: string; disabled: boolean; feed: MachineFeed | undefined }>[],
  kind: string,
): readonly MachineFeed[] {
  if (machine === "" && kind !== "codex") return [];
  return options.flatMap(({ machine: name, disabled, feed }) => feed !== undefined
    && (machine === "" ? !disabled && availableAgentKinds(feed).includes("codex") : name === machine) ? [feed] : []);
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

/** The draft as it is sent and saved: a level its model doesn't take is left to the agent. */
export function withModelEffort<Draft extends Readonly<{ kind: string; model: string; effort: string; resumeSessionId?: string }>>(
  draft: Draft,
  feeds: EffortFeeds,
): Draft {
  const offered: readonly string[] = effortOptionsForKind(draft.kind, draft.model.trim(), feeds, draft.resumeSessionId !== undefined);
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
  return agentKindAcceptsEffort(kind, effort);
}

/** Why this agent type cannot start in bypass on any machine. */
export function bypassKindRefusal(kind: string | undefined): string | undefined {
  return kind === "muse" ? "Not available for Muse" : undefined;
}
