import {
  GEMINI_HELIUM_MODELS, GEMINI_MODEL_EFFORT_SUFFIX, LANE_MODEL_SETTINGS_MAX_STEPS, SUPPORTED_AGENT_KINDS,
  geminiEffortsInModelName, laneModelSettingsSchema,
  type AgentEffortLevel, type LaneModelProviderLine, type LaneModelSettings, type LaneModelStartRole,
  type LaneModelStep, type SupportedAgentKind,
} from "@cairn/contract";
import type { MachineFeed } from "../../../shared/fleet/model.ts";
import { effortOptionsForKind, knownModelsForKind } from "../../spawn/index.ts";

export const PROVIDER_ORDER: readonly SupportedAgentKind[] = SUPPORTED_AGENT_KINDS;
export const PROVIDER_LABELS: Readonly<Record<SupportedAgentKind, string>> = { claude: "Claude", codex: "Codex", gemini: "Gemini", muse: "Muse" };
export const START_ROLE_LABELS: Readonly<Record<LaneModelStartRole, string>> = { helper: "Helper", normal: "Normal", hard: "Hard", orchestrator: "Crew leader" };
export const START_ROLES = Object.keys(START_ROLE_LABELS) as readonly LaneModelStartRole[];
export const AUTO_CEILING_LABEL = "Goes up to here by itself";
export const MANUAL_ONLY_LABEL = "Only by hand";
export const NOT_OFFERED_LABEL = "Not offered now";
export type NotOfferedEntry = Readonly<{ provider: SupportedAgentKind; model: string }>;
export type StepEditResult = Readonly<{ ok: true; settings: LaneModelSettings }> | Readonly<{ ok: false; error: string }>;

const withLine = (settings: LaneModelSettings, provider: SupportedAgentKind, line: LaneModelProviderLine): LaneModelSettings =>
  ({ ...settings, providers: { ...settings.providers, [provider]: line } });
export const rowHasMark = (line: LaneModelProviderLine, index: number): boolean =>
  line.workerRetryThrough === index || START_ROLES.some((role) => line.starts[role] === index);
export const rowMarkLabels = (line: LaneModelProviderLine, index: number): readonly string[] => [
  ...START_ROLES.filter((role) => line.starts[role] === index).map((role) => START_ROLE_LABELS[role]),
  ...(line.workerRetryThrough === index ? [AUTO_CEILING_LABEL] : []),
  ...(line.steps[index]?.neverByItself === true ? [MANUAL_ONLY_LABEL] : []),
];
export const canRemoveStep = (line: LaneModelProviderLine, index: number): boolean =>
  line.steps.length > 1 && line.steps[index] !== undefined
    && line.steps.some((step, candidate) => candidate !== index && step.neverByItself !== true);

/** Hands a removed row's marks to the next cheaper allowed row, or the next pricier one if none exists. */
function fallbackAllowedIndex(steps: readonly LaneModelStep[], removedIndex: number, maxIndex: number): number {
  for (let candidate = Math.min(removedIndex - 1, maxIndex); candidate >= 0; candidate -= 1) {
    if (steps[candidate]?.neverByItself !== true) return candidate;
  }
  for (let candidate = removedIndex; candidate <= maxIndex; candidate += 1) {
    if (steps[candidate]?.neverByItself !== true) return candidate;
  }
  return 0;
}

export function moveProviderStep(settings: LaneModelSettings, provider: SupportedAgentKind, index: number, direction: -1 | 1): LaneModelSettings | null {
  const line = settings.providers[provider];
  const target = index + direction;
  const moved = line.steps[index];
  const swapped = line.steps[target];
  if (moved === undefined || swapped === undefined) return null;
  const remap = (pointer: number): number => pointer === index ? target : pointer === target ? index : pointer;
  const ceiling = remap(line.workerRetryThrough);
  const starts: Record<LaneModelStartRole, number> = {
    helper: remap(line.starts.helper), normal: remap(line.starts.normal),
    hard: remap(line.starts.hard), orchestrator: remap(line.starts.orchestrator),
  };
  // Refuse a swap that would place Helper, Normal or Hard past the automatic ceiling.
  if (starts.helper > ceiling || starts.normal > ceiling || starts.hard > ceiling) return null;
  const steps = [...line.steps];
  steps[index] = swapped;
  steps[target] = moved;
  return withLine(settings, provider, { steps, starts, workerRetryThrough: ceiling });
}

export function removeProviderStep(settings: LaneModelSettings, provider: SupportedAgentKind, index: number): LaneModelSettings | null {
  const line = settings.providers[provider];
  if (!canRemoveStep(line, index)) return null;
  const steps = line.steps.filter((_step, candidate) => candidate !== index);
  const shift = (pointer: number, maxIndex: number): number =>
    pointer === index ? fallbackAllowedIndex(steps, index, maxIndex) : pointer > index ? pointer - 1 : pointer;
  const ceiling = shift(line.workerRetryThrough, steps.length - 1);
  const clamp = (pointer: number): number => Math.min(shift(pointer, ceiling), ceiling);
  const starts: Record<LaneModelStartRole, number> = {
    helper: clamp(line.starts.helper), normal: clamp(line.starts.normal),
    hard: clamp(line.starts.hard), orchestrator: shift(line.starts.orchestrator, steps.length - 1),
  };
  return withLine(settings, provider, { steps, workerRetryThrough: ceiling, starts });
}

export function setProviderMark(settings: LaneModelSettings, provider: SupportedAgentKind, mark: LaneModelStartRole | "ceiling", index: number): LaneModelSettings | null {
  const line = settings.providers[provider];
  if (line.steps[index] === undefined || line.steps[index].neverByItself === true) return null;
  if (mark === "ceiling") {
    const starts: Record<LaneModelStartRole, number> = {
      helper: Math.min(line.starts.helper, index), normal: Math.min(line.starts.normal, index),
      hard: Math.min(line.starts.hard, index), orchestrator: line.starts.orchestrator,
    };
    return withLine(settings, provider, { ...line, workerRetryThrough: index, starts });
  }
  const ceiling = mark === "orchestrator" ? line.workerRetryThrough : Math.max(line.workerRetryThrough, index);
  return withLine(settings, provider, { ...line, starts: { ...line.starts, [mark]: index }, workerRetryThrough: ceiling });
}

export function toggleStepManualOnly(settings: LaneModelSettings, provider: SupportedAgentKind, index: number): LaneModelSettings | null {
  const line = settings.providers[provider];
  const current = line.steps[index];
  if (current === undefined || (current.neverByItself !== true && rowHasMark(line, index))) return null;
  const updated: LaneModelStep = current.neverByItself === true ? { model: current.model, effort: current.effort } : { model: current.model, effort: current.effort, neverByItself: true };
  return withLine(settings, provider, { ...line, steps: line.steps.map((step, candidate) => candidate === index ? updated : step) });
}

function validateCandidate(candidate: LaneModelSettings): StepEditResult {
  const parsed = laneModelSettingsSchema.safeParse(candidate);
  if (parsed.success) return { ok: true, settings: parsed.data };
  const message = parsed.error.issues[0]?.message;
  return { ok: false, error: message === "Duplicate step" ? "Row already exists"
    : message === "Unknown effort for this model" ? "Effort not supported for this model" : "Enter a valid model name" };
}

export function addProviderStep(settings: LaneModelSettings, provider: SupportedAgentKind, rawModel: string, effort: string): StepEditResult {
  const line = settings.providers[provider];
  if (line.steps.length >= LANE_MODEL_SETTINGS_MAX_STEPS) return { ok: false, error: "Too many rows" };
  return validateCandidate(withLine(settings, provider, { ...line, steps: [...line.steps, { model: rawModel.trim(), effort }] }));
}

export function updateProviderStep(settings: LaneModelSettings, provider: SupportedAgentKind, index: number, rawModel: string, effort: string): StepEditResult {
  const line = settings.providers[provider];
  const current = line.steps[index];
  if (current === undefined) return { ok: false, error: "Row missing" };
  const updated: LaneModelStep = current.neverByItself === true ? { model: rawModel.trim(), effort, neverByItself: true } : { model: rawModel.trim(), effort };
  return validateCandidate(withLine(settings, provider, { ...line, steps: line.steps.map((step, candidate) => candidate === index ? updated : step) }));
}

export function toggleNewLaneProvider(settings: LaneModelSettings, provider: SupportedAgentKind): LaneModelSettings | null {
  const active = settings.newLanes.providers;
  if (active.includes(provider)) return active.length <= 1 ? null : { ...settings, newLanes: { providers: active.filter((entry) => entry !== provider) } };
  return { ...settings, newLanes: { providers: [...active, provider] } };
}

export function moveNewLaneProvider(settings: LaneModelSettings, provider: SupportedAgentKind, direction: -1 | 1): LaneModelSettings | null {
  const active = [...settings.newLanes.providers];
  const index = active.indexOf(provider);
  const target = index + direction;
  if (active[index] === undefined || active[target] === undefined) return null;
  [active[index], active[target]] = [active[target], active[index]];
  return { ...settings, newLanes: { providers: active } };
}

/** Collects reported models across machines, falling back to the shared built-in list when none reported. */
export function providerModelChoices(provider: SupportedAgentKind, feeds: readonly MachineFeed[]): readonly string[] {
  const reporting = feeds.filter((feed) => feed.launchModels?.[provider] !== undefined);
  const raw = reporting.length > 0 ? reporting.flatMap((feed) => knownModelsForKind(provider, feed)) : knownModelsForKind(provider);
  return [...new Set(provider === "gemini" ? raw.map((name) => {
    const base = GEMINI_MODEL_EFFORT_SUFFIX.exec(name)?.[1];
    return base !== undefined && geminiEffortsInModelName(base) !== undefined ? base : name;
  }) : raw)];
}

/** Reuses the start form's effort rules plus Gemini's per-model effort limits from the contract. */
export function providerEffortChoices(provider: SupportedAgentKind, model: string, feeds: readonly MachineFeed[]): readonly AgentEffortLevel[] {
  const trimmed = model.trim();
  if (provider === "gemini") {
    const base = GEMINI_MODEL_EFFORT_SUFFIX.exec(trimmed)?.[1] ?? trimmed;
    return geminiEffortsInModelName(base) ?? effortOptionsForKind("gemini", base);
  }
  if (provider === "codex") {
    const matching = feeds.filter((feed) => feed.codexModelEfforts?.some((entry) => entry.model === trimmed) === true);
    return matching.length > 0 ? effortOptionsForKind("codex", trimmed, matching) : effortOptionsForKind("codex", trimmed);
  }
  return effortOptionsForKind(provider, trimmed);
}

/** Checks live reported machine lists first; falls back to the host's list before feeds arrive. */
export function isModelNotOffered(
  provider: SupportedAgentKind, step: LaneModelStep, feeds: readonly MachineFeed[], serverNotOffered: readonly NotOfferedEntry[],
): boolean {
  const lists = feeds.flatMap((feed) => feed.launchModels?.[provider] === undefined ? [] : [feed.launchModels[provider]]);
  if (lists.length === 0) return serverNotOffered.some((entry) => entry.provider === provider && entry.model === step.model);
  if (provider === "gemini" && GEMINI_HELIUM_MODELS.some((helium) => helium === step.model)) return false;
  return !lists.some((list) => list.some((offer) => offer === step.model || (provider === "gemini" && offer === `${step.model}-${step.effort}`)));
}

export function suggestedNewStep(settings: LaneModelSettings, provider: SupportedAgentKind, feeds: readonly MachineFeed[]) {
  const line = settings.providers[provider];
  const existing = new Set(line.steps.map((step) => JSON.stringify([step.model, step.effort])));
  const candidates = [...new Set([...providerModelChoices(provider, feeds), ...line.steps.map((step) => step.model)])];
  for (const model of candidates) {
    for (const effort of providerEffortChoices(provider, model, feeds)) if (!existing.has(JSON.stringify([model, effort]))) return { model, effort };
  }
  const fallbackModel = candidates[0] ?? "";
  return { model: fallbackModel, effort: providerEffortChoices(provider, fallbackModel, feeds)[0] ?? "medium" };
}

export const describeSettingsDiff = (theirs: LaneModelSettings | null, mine: LaneModelSettings | null) => ({
  newLanesChanged: JSON.stringify(theirs?.newLanes.providers ?? null) !== JSON.stringify(mine?.newLanes.providers ?? null),
  changedProviders: PROVIDER_ORDER.filter((provider) => JSON.stringify(theirs?.providers[provider] ?? null) !== JSON.stringify(mine?.providers[provider] ?? null)),
});
