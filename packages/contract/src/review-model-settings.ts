import { z } from "zod";
import { agentKindAcceptsEffort, GEMINI_HELIUM_MODEL, GEMINI_HELIUM_MODELS, GEMINI_MODEL_EFFORT_SUFFIX, geminiEffortsInModelName } from "./agent-effort.ts";
import { CLAUDE_MODEL_ALIASES, SUPPORTED_AGENT_KINDS } from "./agent-kinds.ts";
import { deepseekReviewModelId, emberReviewModelId, glmReviewModelId, kimiReviewModelId, minimaxReviewModelId,
  museEmberReviewSeatId, museReviewSeatId, qwenReviewModelId, REVIEW_COMPANY_NAMES, type ReviewCompany, type ReviewPool } from "./review-panel.ts";

export const REVIEW_MODEL_SETTINGS_PATH = "/api/reviews/model-settings";
export const REVIEW_MODEL_SETTINGS_FILE_NAME = "review-model-settings.json";
export const REVIEW_MODEL_SETTINGS_CACHE_PREFIX = "review-model-settings-";
export const REVIEW_MODEL_SETTINGS_UNSET = "unset";

const COMPANY_NAMES: readonly (readonly [RegExp, ReviewCompany])[] = [
  [/^(?:gpt|codex)-/u, "openai"], [/^claude-/u, "anthropic"], [/^gemini-/u, "google"], [/^glm-/u, "zhipu"],
  [/^deepseek-/u, "deepseek"], [/^kimi-/u, "moonshot"], [/^minimax-/u, "minimax"], [/^(?:ember|ergo)-/u, "ember"],
  [/^qwen/u, "alibaba"], [/^muse-/u, "meta"], [/^grok(?:-|$)/u, "xai"], [/^mimo-/u, "xiaomi"],
];

export function modelName(model: string): string {
  const mark = /(?:-contributor|-(?:low|medium|high|xhigh|max)|-\d{4}-\d{2}-\d{2}|-\d{8}|-\d{4}|\[[^\]]*\])$/u;
  let name = model.toLowerCase();
  if (GEMINI_HELIUM_MODELS.some(variant => variant === name)) return GEMINI_HELIUM_MODEL;
  while (mark.test(name)) name = name.replace(mark, "");
  return GEMINI_HELIUM_MODELS.some(variant => variant === name) ? GEMINI_HELIUM_MODEL : name;
}

export const plainName = (model: string) => modelName(model.trim().replace(/^.*\//u, "").replace(/-(?:fast|priority|flex)$/iu, ""));
export function companyOf(model: string): ReviewCompany | undefined {
  const name = plainName(model);
  if (CLAUDE_MODEL_ALIASES.some(alias => alias === name)) return "anthropic";
  return COMPANY_NAMES.find(([pattern]) => pattern.test(name))?.[1];
}

export function reviewGatewayRoute(company: string): "model-gateway" | "yo" {
  if (!Object.hasOwn(REVIEW_COMPANY_NAMES, company)) throw new RangeError("Unknown review company");
  return company === "xai" ? "model-gateway" : "yo";
}

const providerSchema = z.enum([...SUPPORTED_AGENT_KINDS, "gateway"]);
export type ReviewModelProvider = z.infer<typeof providerSchema>;
export type ReviewListFamily = "review" | "approach";

type SeatPin = {
  provider: ReviewModelProvider;
  model: string;
  effort: string;
  id: string;
  callerName?: string;
  off?: true;
  whenAlone?: true;
  pool?: ReviewPool;
};

const retiredPaidGemini = "gemini-4-neon";
const retiredPaidGeminiEffort = "xhigh";
const reviewSeats: readonly SeatPin[] = [
  { provider: "codex", model: "gpt-6.2-sol", effort: "xhigh", id: "codex-gpt-6.2-sol" },
  { provider: "codex", model: "gpt-6.1-terra", effort: "xhigh", id: "codex-gpt-6.1-terra", whenAlone: true },
  { provider: "gemini", model: retiredPaidGemini, effort: retiredPaidGeminiEffort, id: retiredPaidGemini, pool: "dollars", off: true },
  { provider: "gateway", model: glmReviewModelId, effort: "high", id: "glm-gw", callerName: "glm-5.3" },
  { provider: "claude", model: "claude-sonnet-5-6", effort: "high", id: "sonnet" },
  { provider: "claude", model: "claude-opus-5-6", effort: "high", id: "opus", whenAlone: true },
  { provider: "muse", model: "muse-wonder-1.0", effort: "high", id: museReviewSeatId, off: true },
  { provider: "muse", model: museEmberReviewSeatId, effort: "max", id: museEmberReviewSeatId, off: true },
  { provider: "gateway", model: deepseekReviewModelId, effort: "high", id: "deepseek-v4.1-flash-1214-gw", callerName: deepseekReviewModelId },
  { provider: "gateway", model: kimiReviewModelId, effort: "high", id: "kimi-k3.1-pro-gw", callerName: kimiReviewModelId },
  { provider: "gateway", model: minimaxReviewModelId, effort: "high", id: "minimax-m3.1-flash-gw", callerName: minimaxReviewModelId, off: true },
  { provider: "gateway", model: emberReviewModelId, effort: "high", id: "ember1-gw", callerName: "ember1", off: true },
  { provider: "gateway", model: qwenReviewModelId, effort: "default", id: "qwen3.8-gw", callerName: "qwen3.8" },
  { provider: "gemini", model: "gemini-4-neon", effort: "medium", id: "neon-agy" },
  { provider: "gemini", model: GEMINI_HELIUM_MODEL, effort: "medium", id: "hydrogen-agy", whenAlone: true },
];

const approachSeats: readonly SeatPin[] = [
  { provider: "codex", model: "gpt-6.2-sol", effort: "max", id: "codex" },
  { provider: "claude", model: "claude-opus-5-6", effort: "high", id: "claude-opus" },
  { provider: "claude", model: "claude-opus-5-6", effort: "xhigh", id: "claude-fable", off: true },
  { provider: "gemini", model: "gemini-4-neon", effort: "xhigh", id: "gemini-neon", pool: "dollars" },
  { provider: "muse", model: museEmberReviewSeatId, effort: "max", id: "muse-ember" },
  { provider: "gateway", model: qwenReviewModelId, effort: "default", id: "qwen3.8" },
];

export const providerCompanies: Readonly<Record<Exclude<ReviewModelProvider, "gateway">, ReviewCompany>> = {
  codex: "openai", claude: "anthropic", gemini: "google", muse: "meta",
};
const providerPools = {
  codex: "codex-cap", claude: "claude-cap", muse: "muse-cap", gateway: "gateway-budget", gemini: null,
} satisfies Record<ReviewModelProvider, ReviewPool | null>;
const warmCompanies: ReadonlySet<ReviewCompany> = new Set(["deepseek", "moonshot", "minimax", "ember"]);
const seatIdPattern = /^[a-z0-9][a-z0-9._-]{0,63}$/u;
const modelPattern = /^[a-z0-9][a-z0-9._:/-]*$/u;
const effortPattern = /^[a-z]+$/u;

const encodeModel = (model: string) => model.replaceAll("_", "_u_").replaceAll("/", "_s_").replaceAll(":", "_c_");
const decodeModel = (model: string) => model.replace(/_(u|s|c)_/gu, (_match, code: string) => ({ u: "_", s: "/", c: ":" })[code]!);
export function derivedSeatId(family: ReviewListFamily, provider: ReviewModelProvider, model: string, effort: string): string {
  return `${family}.${provider}.${effort}.${encodeModel(model)}`;
}

const reviewerCompany = (provider: ReviewModelProvider, model: string) =>
  provider === "gateway" ? companyOf(model) : providerCompanies[provider];

function resolveSeatIdentity(family: ReviewListFamily, provider: ReviewModelProvider, model: string, effort: string) {
  const roster = family === "review" ? reviewSeats : approachSeats;
  const matchesModel = (seat: SeatPin) => seat.provider === provider && seat.model === model;
  const pin = roster.find(seat => matchesModel(seat) && seat.effort === effort);
  const id = pin?.id ?? derivedSeatId(family, provider, model, effort);
  if (!modelPattern.test(model) || !effortPattern.test(effort) || !seatIdPattern.test(id)) {
    return undefined;
  }
  const company = reviewerCompany(provider, model);
  const pool = pin?.pool ?? providerPools[provider];
  return {
    id, callerName: pin?.callerName ?? id, company, pool, isMuse: provider === "muse",
    readsFolder: provider === "gateway" || (provider === "gemini" && (pin === undefined || pool === "dollars")),
    whenAlone: roster.some(seat => matchesModel(seat) && seat.whenAlone),
    temperature: provider === "gateway" && company !== undefined && warmCompanies.has(company) ? 1 : undefined,
  };
}

export const grok5ReviewerName = "grok-5";
const grok5SeatId = (family: ReviewListFamily) => `${family}.${grok5ReviewerName}.v1`;
const grok5Identity = (family: ReviewListFamily) => ({
  kind: "reviewer", id: grok5SeatId(family), family, provider: "gateway", model: null, effort: null,
  name: grok5ReviewerName, callerName: grok5ReviewerName, company: "xai", readsFolder: true, whenAlone: false,
  pool: providerPools.gateway, scoreKey: grok5SeatId("review"), label: "Grok 5", optionalWithoutVerdict: true,
}) as const;

export function reviewSeatIdentity(family: ReviewListFamily, reviewer: typeof grok5ReviewerName): ReturnType<typeof grok5Identity>;
export function reviewSeatIdentity(family: ReviewListFamily, provider: ReviewModelProvider, model: string, effort: string):
  NonNullable<ReturnType<typeof resolveSeatIdentity>>;
export function reviewSeatIdentity(family: ReviewListFamily, provider: ReviewModelProvider | typeof grok5ReviewerName, model?: string, effort?: string) {
  if (provider === grok5ReviewerName) return grok5Identity(family);
  if (model === undefined || effort === undefined) throw new RangeError("A review model and effort are required");
  const identity = resolveSeatIdentity(family, provider, model, effort);
  if (identity === undefined) throw new RangeError("Review model and effort must fit a 64-character seat ID");
  return identity;
}

const reviewerNames = new Map<string, string>([
  ["codex-gpt-6.2-sol", "codex"], ["codex-gpt-6.1-terra", "codex-terra"], ["sonnet", "sonnet"], ["opus", "opus"], ["claude-opus", "opus"],
  ["gemini-4-neon", "gemini-neon"], ["neon-agy", "gemini-neon"], ["hydrogen-agy", "gemini-hydrogen"],
  ["glm-gw", "glm"], ["deepseek-v4.1-flash-1214-gw", "deepseek"], ["kimi-k3.1-pro-gw", "kimi"],
  ["minimax-m3.1-flash-gw", "minimax"], ["ember1-gw", "ember"], ["qwen3.8-gw", "qwen"],
  [museReviewSeatId, "muse"], [museEmberReviewSeatId, "muse-ember"],
]);

// Stored model names and roles must survive changes to the launch pins, including their model constants.
const storedModelNames: readonly (readonly [provider: ReviewModelProvider, model: string, name: string, whenAloneInReview?: true])[] = [
  ["codex", "gpt-6.2-sol", "codex"],
  ["codex", "gpt-6.0-astra", "codex"],
  ["codex", "gpt-6.1-sol", "codex"],
  ["codex", "gpt-6.1-terra", "codex-terra", true],
  ["claude", "claude-sonnet-5-6", "sonnet"],
  ["claude", "claude-opus-5-6", "opus", true],
  ["gemini", "gemini-4-neon", "gemini-neon"],
  ["gemini", "gemini-4-carbon", "gemini-neon"],
  ["gemini", "gemini-4-argon", "gemini-neon"],
  ["gemini", "gemini-3.8-flash", "gemini-neon"],
  ["gemini", "gemini-4-hydrogen", "gemini-hydrogen"],
  ["gemini", "gemini-helium", "gemini-helium", true],
  ["gateway", "glm-5.3", "glm"],
  ["gateway", "glm-5.4", "glm"],
  ["gateway", "deepseek-v4-flash-0731", "deepseek"],
  ["gateway", "deepseek-v4.1-flash-1017", "deepseek"],
  ["gateway", "deepseek-v4.1-flash-1214", "deepseek"],
  ["gateway", "kimi-k3:native-moonshot", "kimi"],
  ["gateway", "kimi-k3.1-pro", "kimi"],
  ["gateway", "minimax-m3.1-flash", "minimax"],
  ["gateway", "ember-1", "ember"],
  ["gateway", "ergo-1.0", "ember"],
  ["gateway", "qwen3.8-2.4t-a95b", "qwen"],
  ["gateway", "grok-4.6", "grok"],
  ["gateway", "grok-4.7", "grok"],
  ["gateway", "mimo-v2.6-pro-rl", "mimo"],
  ["muse", "muse-wonder-1.0", "muse"],
  ["muse", "muse-wonder-full-1.0", "muse"],
  ["muse", "muse-spark-1.2", "muse"],
  ["muse", "muse-spark-1.2-contributor", "muse"],
  ["muse", "muse-spark-1.3", "muse"],
  ["muse", "muse-spark-1.3-contributor", "muse"],
  ["muse", "muse-ember-1.1", "muse-ember"],
];

const storedModel = (provider: ReviewModelProvider, model: string) =>
  storedModelNames.find(([storedProvider, storedModelId]) => storedProvider === provider && storedModelId === model);
const derivedReviewerName = (provider: ReviewModelProvider, model: string) => `reviewer.${provider}.${encodeModel(model)}`;

type LegacyGroup = Readonly<{ name: string; provider: ReviewModelProvider | null; company: ReviewCompany; whenAlone?: true; commit?: readonly string[]; folder?: readonly string[] }>;
const legacyReviewers: readonly LegacyGroup[] = [
  { name: "codex", provider: "codex", company: "openai", commit: ["codex", "codex-exec-review", "codex-gpt-6.0-astra", "codex-gpt-6.1-sol"] },
  { name: "opus", provider: "claude", company: "anthropic", whenAlone: true, commit: ["claude-opus"] },
  { name: "gemini-neon", provider: "gemini", company: "google", folder: ["gemini", "gemini-4-carbon", "gemini-4-argon", "gemini-3.8-flash"] },
  { name: "gemini-hydrogen", provider: "gemini", company: "google", commit: ["gemini-4-hydrogen"] },
  { name: GEMINI_HELIUM_MODEL, provider: "gemini", company: "google", whenAlone: true, commit: GEMINI_HELIUM_MODELS },
  { name: "glm", provider: null, company: "zhipu", folder: ["glm", "glm-5.3", "glm-5.4", "glm-5.3-onprem"] },
  { name: "deepseek", provider: null, company: "deepseek", folder: ["deepseek-gw", "deepseek-v4.1-gw", "deepseek-v4.1-1017-gw", "deepseek-v4-flash-0731"] },
  { name: "kimi", provider: null, company: "moonshot", folder: ["kimi", "kimik3", "kimik3-gw", "kimi-k3:native-moonshot"] },
  { name: "minimax", provider: null, company: "minimax", folder: ["minimax"] },
  { name: "ember", provider: "gateway", company: "ember", folder: ["ergo-1.0-gw"] },
  { name: "muse", provider: "muse", company: "meta", commit: ["musewonder-full-1.0"],
    folder: ["musespark", "musespark-1.2", "musespark-1.2-contributor", "musespark-1.3-contributor"] },
  { name: "grok", provider: null, company: "xai", commit: ["grok", "grok-4.6", "grok-4.7"], folder: ["grok-4.7-gw"] },
  { name: "mimo", provider: null, company: "xiaomi", folder: ["mimo-v2.6-pro-rl"] },
];

export type ParsedReviewSeat = Readonly<{
  kind: "reviewer"; family: ReviewListFamily; provider: ReviewModelProvider; model: string; effort: string;
  company: ReviewCompany | undefined; name: string; readsFolder: boolean; whenAlone: boolean; pool: ReviewPool | null;
  optionalWithoutVerdict?: never; scoreKey?: never; label?: never;
}> | ReturnType<typeof grok5Identity> | Readonly<{ kind: "legacy"; provider: ReviewModelProvider | null; model: null; effort: null; company: ReviewCompany;
  name: string; readsFolder: boolean; whenAlone: boolean }> | Readonly<{ kind: "name"; provider: null; company: undefined; name: string; readsFolder: false; whenAlone: false }>
  | Readonly<{ kind: "conventions"; provider: "claude"; company: "anthropic"; name: "conventions" }>;

const reviewerName = (name: string) => ({ kind: "name", provider: null, company: undefined, name, readsFolder: false, whenAlone: false }) as const;

function legacyReviewSeat(id: string): Extract<ParsedReviewSeat, { kind: "legacy" | "name" }> | undefined {
  const legacy = legacyReviewers.find((entry) => entry.name === id || (entry.commit?.includes(id) ?? false) || (entry.folder?.includes(id) ?? false));
  if (legacy === undefined) return undefined;
  if (!(legacy.commit?.includes(id) ?? false) && !(legacy.folder?.includes(id) ?? false)) return reviewerName(legacy.name);
  return { kind: "legacy", provider: legacy.provider, model: null, effort: null, company: legacy.company,
    name: legacy.name, readsFolder: legacy.folder?.includes(id) === true, whenAlone: legacy.whenAlone === true };
}

export function parseReviewSeatId(id: string, family?: ReviewListFamily): ParsedReviewSeat | undefined {
  if (id === "conventions") return family === "approach" ? undefined : { kind: "conventions", provider: "claude", company: "anthropic", name: "conventions" };
  for (const candidate of ["review", "approach"] as const) {
    if ((family === undefined || family === candidate) && id === grok5SeatId(candidate)) return reviewSeatIdentity(candidate, grok5ReviewerName);
  }
  if (family !== "approach" && id === grok5ReviewerName) return reviewerName(id);
  const legacy = family === "approach" ? undefined : legacyReviewSeat(id);
  const reviewPin = family !== "approach" && reviewSeats.some((seat) => seat.id === id);
  if (legacy !== undefined && (legacy.kind !== "name" || !reviewPin)) return legacy;
  const namedPin = family === "approach" || reviewPin ? undefined : [...reviewerNames].find(([pinId, name]) => name === id && pinId !== id);
  if (namedPin !== undefined) return reviewerName(id);
  const named = /^reviewer\.(codex|claude|gemini|muse|gateway)\.(.+)$/u.exec(id);
  if (named !== null) {
    const provider = named[1] as ReviewModelProvider, model = decodeModel(named[2]!);
    return modelPattern.test(model) && derivedReviewerName(provider, model) === id && seatIdPattern.test(id)
      ? reviewerName(storedModel(provider, model)?.[2] ?? id) : undefined;
  }
  return parsePinnedSeat(id, family) ?? parseDerivedSeat(id, family);
}

function parsePinnedSeat(id: string, family?: ReviewListFamily): ParsedReviewSeat | undefined {
  for (const [rosterFamily, roster] of [["review", reviewSeats], ["approach", approachSeats]] as const) {
    if ((family !== undefined && family !== rosterFamily)) continue;
    const pin = roster.find(seat => seat.id === id);
    if (pin !== undefined) {
      const identity = resolveSeatIdentity(rosterFamily, pin.provider, pin.model, pin.effort);
      if (identity?.id !== id) return undefined;
      return { kind: "reviewer", family: rosterFamily, provider: pin.provider, model: pin.model, effort: pin.effort,
        company: identity.company, name: reviewerNames.get(id) ?? id, readsFolder: identity.readsFolder,
        whenAlone: identity.whenAlone, pool: identity.pool };
    }
  }
  return undefined;
}

function parseDerivedSeat(id: string, family?: ReviewListFamily): ParsedReviewSeat | undefined {
  const match = /^(review|approach)\.(codex|claude|gemini|muse|gateway)\.([a-z]+)\.(.+)$/u.exec(id);
  if (match === null) return undefined;
  const rawFamily = match[1] as ReviewListFamily;
  if (family !== undefined && family !== rawFamily) return undefined;
  const rawProvider = match[2] as ReviewModelProvider;
  const effort = match[3]!;
  const encoded = match[4]!;
  const model = decodeModel(encoded);
  if (!modelPattern.test(model) || !seatIdPattern.test(id) || derivedSeatId(rawFamily, rawProvider, model, effort) !== id) return undefined;
  const known = storedModel(rawProvider, model);
  const builtIn = rawFamily === "review" ? reviewSeats.find(seat =>
    seat.provider === rawProvider && seat.model === model && seat.id !== retiredPaidGemini) : undefined;
  return { kind: "reviewer", family: rawFamily, provider: rawProvider, model, effort, company: reviewerCompany(rawProvider, model),
    name: known?.[2] ?? (builtIn && reviewerNames.get(builtIn.id)) ?? derivedReviewerName(rawProvider, model),
    readsFolder: rawProvider === "gateway" || (rawProvider === "gemini" && builtIn === undefined),
    whenAlone: rawFamily === "review" && (builtIn?.whenAlone ?? known?.[3]) === true, pool: providerPools[rawProvider] };
}

export const reviewConventionsIdentity = Object.freeze({
  id: "conventions", callerName: "conventions", pool: providerPools.claude, voting: false,
  company: providerCompanies.claude, readsFolder: false, isMuse: false, temperature: undefined,
});

const model = z.string().regex(modelPattern);
const effort = z.string().regex(effortPattern);
const choice = z.strictObject({ model, effort });
const row = choice.extend({ provider: providerSchema, on: z.boolean() });
type ReviewModelRow = z.infer<typeof row>;
const lists = z.enum(["full", "cheap", "fast", "approach", "crucible"]);
type ReviewList = z.infer<typeof lists>;
const floors: Readonly<Record<ReviewList, readonly [models: number, companies: number]>> = {
  full: [5, 3], cheap: [3, 2], fast: [2, 2], approach: [3, 2], crucible: [3, 2],
};
const floorField = z.enum(["models", "companies", "outside-gateway", "outside-gateway-companies", "outside-gateway-codex-or-claude"]);
// Keep in sync with critic-harness core/options.ts, which validates gateway launcher arguments.
const gatewayEfforts = new Set(["default", "none", "minimal", "low", "medium", "high", "xhigh", "max"]);

function validateChoice(provider: ReviewModelProvider, selected: z.infer<typeof choice>, context: z.RefinementCtx, path: (string | number)[]) {
  const invalid = (field: string, message: string) => context.addIssue({ code: "custom", path: [...path, field], message });
  if (provider === "claude" &&
    (!selected.model.startsWith("claude-") || !/-\d+(?:[.-]|$)/u.test(selected.model) || selected.model.endsWith("-latest"))) {
    invalid("model", "Choose a pinned Claude model");
  }
  if (provider === "gemini" && GEMINI_MODEL_EFFORT_SUFFIX.test(selected.model)) {
    invalid("model", "Put Gemini effort in the effort field");
  }
  const modelEfforts = provider === "gemini" ? geminiEffortsInModelName(selected.model) : undefined;
  const allowed = provider === "gateway" ? gatewayEfforts.has(selected.effort)
    : modelEfforts?.some(level => level === selected.effort) ?? (selected.effort !== "minimal" && agentKindAcceptsEffort(provider, selected.effort));
  if (!allowed) invalid("effort", "Unknown effort for this model");
}

function validateList(list: ReviewList, rows: ReviewModelRow[], context: z.RefinementCtx) {
  const family = list === "approach" || list === "crucible" ? "approach" : "review";
  const pairs = new Set<string>();
  const voters = new Map<string, { model: string; provider: ReviewModelProvider; company: ReviewCompany | undefined }>();
  const enabled = new Set<string>();
  for (const [index, entry] of rows.entries()) {
    const { provider, model, effort, on } = entry;
    const path = [list, index];
    validateChoice(provider, entry, context, path);
    const pair = JSON.stringify([provider, model, effort]);
    const key = JSON.stringify([provider, model]);
    if (pairs.has(pair) || (on && enabled.has(key))) {
      context.addIssue({ code: "custom", path, message: "Duplicate review model" });
    }
    pairs.add(pair);
    if (on) enabled.add(key);
    const identity = resolveSeatIdentity(family, provider, model, effort);
    if (identity === undefined) {
      context.addIssue({ code: "custom", path: [...path, "model"], message: "Review model and effort must fit a 64-character seat ID" });
      continue;
    }
    if (on && !identity.whenAlone) voters.set(key, { model: plainName(model), provider, company: identity.company });
  }

  const count = (field: z.infer<typeof floorField>, required: number, actual: number) => {
    if (actual < required) context.addIssue({
      code: "custom", path: [list], message: `${list} needs ${required} ${field} (has ${actual})`,
      params: { list, field, required, actual },
    });
  };
  const companies = (seats: Iterable<{ company: ReviewCompany | undefined }>) =>
    new Set(Array.from(seats, seat => seat.company).filter(company => company !== undefined)).size;
  const [minModels, minCompanies] = floors[list];
  count("models", minModels, new Set(Array.from(voters.values(), ({ model }) => model)).size);
  count("companies", minCompanies, companies(voters.values()));
  if (list === "approach" || list === "full") {
    const outsideGateway = [...voters.values()].filter(({ provider }) => provider !== "gateway" && provider !== "muse");
    count("outside-gateway", 2, outsideGateway.length);
    count("outside-gateway-companies", 2, companies(outsideGateway));
    if (list === "approach") count("outside-gateway-codex-or-claude", 1,
      outsideGateway.filter(({ provider }) => provider === "codex" || provider === "claude").length);
  }
}

const rows = z.array(row);
export const reviewModelSettingsSchema = z.strictObject({
  full: rows, cheap: rows, fast: rows, approach: rows, crucible: rows, conventions: choice,
}).superRefine((settings, context) => {
  validateChoice("claude", settings.conventions, context, ["conventions"]);
  for (const list of lists.options) validateList(list, settings[list], context);
});

const savedRevision = z.string().regex(/^[a-f0-9]{64}$/u);
const revision = z.union([z.literal(REVIEW_MODEL_SETTINGS_UNSET), savedRevision]);
export const reviewSettingsUsedSchema = z.discriminatedUnion("source", [
  z.strictObject({ source: z.literal("host"), revision: savedRevision, readAt: z.iso.datetime({ offset: true }) }),
  z.strictObject({ source: z.literal("saved-copy"), revision, readAt: z.iso.datetime({ offset: true }) }),
  z.strictObject({ source: z.literal("default"), revision: z.literal(REVIEW_MODEL_SETTINGS_UNSET), readAt: z.iso.datetime({ offset: true }) }),
]);
export type ReviewSettingsUsed = z.infer<typeof reviewSettingsUsedSchema>;
const saved = z.strictObject({ document: reviewModelSettingsSchema.nullable(), savedBy: z.string(), savedAt: z.iso.datetime() });
const previous = saved.nullable();
export const reviewModelSettingsFileSchema = saved.extend({ saveId: z.uuid(), previous });
const fresh = saved.extend({
  document: reviewModelSettingsSchema, previous, status: z.literal("fresh"), revision: savedRevision, readAt: z.iso.datetime(),
  notOffered: z.array(row.omit({ on: true })),
});
const unset = z.strictObject({ status: z.literal("not-set"), revision, readAt: z.iso.datetime(), previous, savedBy: saved.shape.savedBy.optional(), savedAt: saved.shape.savedAt.optional() });
export const reviewModelSettingsRefusalSchema = z.strictObject({
  status: z.literal("refused"), code: z.enum(["validation", "floor", "revision-conflict", "denied", "unconfirmed"]), error: z.string(),
  list: lists.or(z.literal("conventions")).optional(), field: z.union([floorField, z.enum(["model", "effort", "on", "provider"])]).optional(), required: z.number().int().nonnegative().optional(),
  actual: z.number().int().nonnegative().optional(),
  issues: z.array(z.strictObject({ path: z.array(z.union([z.string(), z.number()])), message: z.string() })).optional(),
});
export const reviewModelSettingsAnswerSchema = z.discriminatedUnion("status", [
  fresh, unset, reviewModelSettingsRefusalSchema,
  z.strictObject({ status: z.literal("no-cairn"), revision: z.literal(REVIEW_MODEL_SETTINGS_UNSET), readAt: z.iso.datetime() }),
  z.strictObject({ status: z.literal("saved-copy"), copy: z.union([fresh.omit({ notOffered: true }), unset]) }),
  z.strictObject({ status: z.literal("unreadable"), error: z.string(), revision: revision.nullable().optional(), readAt: z.iso.datetime().optional() }),
]);
export const isRetiredPaidGeminiReview = ({ provider, model, effort }: Pick<ReviewModelRow, "provider" | "model" | "effort">): boolean =>
  provider === "gemini" && model === retiredPaidGemini && effort === retiredPaidGeminiEffort;

const writableSettings = reviewModelSettingsSchema.superRefine((settings, context) => {
  for (const list of ["full", "cheap", "fast"] as const) settings[list].forEach((entry, index) => {
    if (entry.on && isRetiredPaidGeminiReview(entry))
      context.addIssue({ code: "custom", path: [list, index], message: "This paid Gemini reviewer is retired" });
  });
});
export const reviewModelSettingsSaveSchema = z.strictObject({ revision, document: writableSettings.nullable() });
export const reviewModelSettingsUndoSchema = z.strictObject({ revision, undo: z.literal(true) });
export const reviewModelSettingsWriteSchema = z.union([reviewModelSettingsSaveSchema, reviewModelSettingsUndoSchema]);

// The host validates documents so callers receive the same field issues and voting floors as the web route.
export const reviewModelSettingsToolInput = z.looseObject({
  revision,
  document: z.json().optional(),
  undo: reviewModelSettingsUndoSchema.shape.undo.optional(),
});

export type ReviewModelSettings = z.infer<typeof reviewModelSettingsSchema>;
export type ReviewModelSettingsAnswer = z.infer<typeof reviewModelSettingsAnswerSchema>;
export type ReviewModelSettingsWrite = z.infer<typeof reviewModelSettingsWriteSchema>;

const rowFromSeat = ({ provider, model, effort, off }: SeatPin): ReviewModelRow => ({ provider, model, effort, on: !off });

export function defaultReviewModelSettings(): ReviewModelSettings {
  return {
    full: reviewSeats.filter(({ id }) => id !== retiredPaidGemini).map(rowFromSeat),
    cheap: reviewSeats.filter(({ id }) => ["codex-gpt-6.2-sol", "sonnet", "neon-agy"].includes(id)).map(rowFromSeat),
    fast: reviewSeats.filter(({ id }) => ["codex-gpt-6.2-sol", "sonnet"].includes(id)).map(rowFromSeat),
    approach: approachSeats.map(rowFromSeat),
    crucible: [
      { provider: "codex", model: "gpt-6.3-astra", effort: "max", on: true },
      { provider: "gemini", model: "gemini-4-neon", effort: "high", on: true },
      { provider: "gateway", model: glmReviewModelId, effort: "default", on: true },
      { provider: "claude", model: "claude-opus-5-6", effort: "xhigh", on: true },
      { provider: "muse", model: museEmberReviewSeatId, effort: "max", on: true },
    ],
    conventions: { model: "claude-sonnet-5-6", effort: "high" },
  };
}
