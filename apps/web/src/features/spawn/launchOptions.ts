import {
  AGENT_EFFORT_LEVELS_BY_KIND,
  BUILT_IN_LAUNCH_MODELS,
  GEMINI_HELIUM_EFFORTS,
  GEMINI_HELIUM_MODEL,
  GROK_MODELS,
  SUPPORTED_AGENT_KINDS,
  agentKindAcceptsEffort,
  grokModelLimits,
  isGrokAccount,
  type AgentEffortLevel,
  type GrokModelId,
  type SupportedAgentKind,
} from "@cairn/contract";
import type { MachineFeed } from "../../shared/fleet/model.ts";

function supportedKind(kind: string): SupportedAgentKind | undefined {
  return SUPPORTED_AGENT_KINDS.find((candidate) => candidate === kind);
}

export function availableAgentKinds(
  machineFeed: Pick<MachineFeed, "feed" | "agentCliPresence"> | undefined,
): readonly SupportedAgentKind[] {
  return SUPPORTED_AGENT_KINDS.filter((kind) =>
    machineFeed?.feed === "live" && machineFeed.agentCliPresence?.[kind] === "present");
}

type LaunchModelFeed = Pick<MachineFeed, "launchModels">;
type LaunchModelFeeds = LaunchModelFeed | readonly LaunchModelFeed[] | undefined;
type EffortFeed = Pick<MachineFeed, "launchModels" | "codexModelEfforts">;
/** One machine's feed, or the feeds of every machine an automatic start may reach. */
type EffortFeeds = EffortFeed | readonly EffortFeed[] | undefined;

function feedList<Feed>(feeds: Feed | readonly Feed[] | undefined): readonly Feed[] {
  return feeds === undefined ? [] : Array.isArray(feeds) ? (feeds as readonly Feed[]) : [feeds as Feed];
}

/** The lists the chosen model is checked against. None for a resume without a model, or before any list arrived. */
function modelCatalogs(kind: string, model: string, feeds: EffortFeeds, resuming: boolean): readonly EffortFeed[] {
  if (kind !== "codex" || (resuming && model === "")) return [];
  return feedList(feeds).filter((feed) => feed.launchModels?.codex !== undefined && feed.codexModelEfforts !== undefined);
}

/** The Grok models that stand both in Cairn's table and in the balancer's list. */
export function grokModelChoices(listed: readonly string[] | undefined): readonly GrokModelId[] {
  if (listed === undefined) return [];
  return (Object.keys(GROK_MODELS) as GrokModelId[]).filter((model) => listed.includes(model));
}

/** The one rule for which levels are offered, sent and saved. */
export function effortOptionsForKind(
  kind: string,
  model = "",
  feeds?: EffortFeeds,
  resuming = false,
  paidKey?: string,
): readonly AgentEffortLevel[] {
  if (kind === "codex" && isGrokAccount(paidKey)) return grokModelLimits(model)?.levels ?? [];
  if (usesGeminiModelEffort(kind, model)) return [];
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
  if (machine === "" && kind !== "codex" && kind !== "gemini") return [];
  const automaticKind = kind === "gemini" ? "gemini" : "codex";
  return options.flatMap(({ machine: name, disabled, feed }) => feed !== undefined
    && (machine === ""
      ? !disabled && availableAgentKinds(feed).includes(automaticKind)
        && (automaticKind !== "gemini" || feed.launchModels?.gemini?.includes(GEMINI_HELIUM_MODEL) === true)
      : name === machine) ? [feed] : []);
}

export function usesGeminiModelEffort(
  kind: string,
  model: string | undefined,
): boolean {
  const suffixStart = model?.lastIndexOf("-") ?? -1;
  return kind === "gemini" && model !== undefined
    && suffixStart > 0 && agentKindAcceptsEffort(kind, model.slice(suffixStart + 1));
}

/** The draft as it is sent and saved: a level its model doesn't take is left to the agent. */
export function withModelEffort<Draft extends Readonly<{ kind: string; model: string; effort: string; resumeSessionId?: string; paidKey?: string }>>(
  draft: Draft,
  feeds: EffortFeeds,
): Draft {
  const offered: readonly string[] = effortOptionsForKind(draft.kind, draft.model.trim(), feeds, draft.resumeSessionId !== undefined, draft.paidKey);
  return draft.effort === "" || offered.includes(draft.effort) ? draft : { ...draft, effort: "" };
}

/** The chosen machine's reported list for that kind, or merged reachable lists on Automatic, falling back to the built-in table. */
export function knownModelsForKind(
  kind: string,
  feeds?: LaunchModelFeeds,
): readonly string[] {
  const agentKind = supportedKind(kind);
  if (agentKind === undefined) {
    return [];
  }
  if (!Array.isArray(feeds)) {
    return (feeds as LaunchModelFeed | undefined)?.launchModels?.[agentKind] ?? BUILT_IN_LAUNCH_MODELS[agentKind];
  }
  const lists = (feeds as readonly LaunchModelFeed[]).flatMap((feed) => {
    const reported = feed.launchModels?.[agentKind];
    return reported === undefined ? [] : [reported];
  });
  if (lists.length === 0) {
    return BUILT_IN_LAUNCH_MODELS[agentKind];
  }
  const merged = [...new Set(lists.flat())];
  if (agentKind === "gemini" && merged.includes(GEMINI_HELIUM_MODEL)) {
    return [GEMINI_HELIUM_MODEL, ...merged.filter((model) => model !== GEMINI_HELIUM_MODEL)];
  }
  return merged;
}

export function kindAcceptsEffort(kind: string, effort: string): boolean {
  return agentKindAcceptsEffort(kind, effort);
}
