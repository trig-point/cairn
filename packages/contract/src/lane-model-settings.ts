import { z } from "zod";
import { agentKindAcceptsEffort, GEMINI_HELIUM_MODEL, GEMINI_MODEL_EFFORT_SUFFIX, geminiEffortsInModelName } from "./agent-effort.ts";
import { SUPPORTED_AGENT_KINDS } from "./agent-kinds.ts";

export const LANE_MODEL_SETTINGS_PATH = "/api/lanes/model-settings";
export const LANE_MODEL_SETTINGS_FILE_NAME = "lane-model-settings.json";
export const LANE_MODEL_SETTINGS_CACHE_PREFIX = "lane-model-settings-";
export const LANE_MODEL_SETTINGS_UNSET = "unset";
export const LANE_MODEL_SETTINGS_MAX_STEPS = 32;

const provider = z.enum(SUPPORTED_AGENT_KINDS);
const model = z.string().regex(/^[a-z0-9][a-z0-9._:/-]{0,127}$/iu);
const step = z.strictObject({ model, effort: z.string(), neverByItself: z.literal(true).optional() });
const pointer = z.number().int().nonnegative();
const line = z.strictObject({
  steps: z.array(step).min(1).max(LANE_MODEL_SETTINGS_MAX_STEPS),
  starts: z.strictObject({ helper: pointer, normal: pointer, hard: pointer, orchestrator: pointer }),
  // Automatic retries skip any neverByItself step before this ceiling.
  workerRetryThrough: pointer,
});

type Invalid = (path: (number | string)[], message: string) => void;
function validateLine(kind: z.infer<typeof provider>, { steps, starts, workerRetryThrough }: z.infer<typeof line>, invalid: Invalid) {
  const path = ["providers", kind];
  if (steps[workerRetryThrough] === undefined || steps[workerRetryThrough].neverByItself) {
    invalid([...path, "workerRetryThrough"], "Choose a step eligible for automatic retries");
  }
  for (const [role, index] of Object.entries(starts)) {
    if (steps[index] === undefined || steps[index].neverByItself || (role !== "orchestrator" && index > workerRetryThrough)) {
      invalid([...path, "starts", role], "Choose a step eligible for automatic starts");
    }
  }
  const pairs = new Set<string>();
  for (const [index, entry] of steps.entries()) {
    const modelEfforts = kind === "gemini"
      ? geminiEffortsInModelName(GEMINI_MODEL_EFFORT_SUFFIX.exec(entry.model)?.[1] ?? entry.model)
      : undefined;
    const allowed = modelEfforts !== undefined
      ? modelEfforts.some(effort => effort === entry.effort)
      : entry.effort !== "minimal" && agentKindAcceptsEffort(kind, entry.effort);
    if (!allowed) invalid([...path, "steps", index, "effort"], "Unknown effort for this model");
    const pair = JSON.stringify([entry.model, entry.effort]);
    if (pairs.has(pair)) invalid([...path, "steps", index], "Duplicate step");
    pairs.add(pair);
  }
}

export const laneModelSettingsSchema = z.strictObject({
  version: z.literal(1),
  providers: z.record(provider, line),
  newLanes: z.strictObject({ providers: z.array(provider).min(1).max(SUPPORTED_AGENT_KINDS.length) }),
}).superRefine((settings, context) => {
  const invalid = (path: (number | string)[], message: string) => context.addIssue({ code: "custom", path, message });
  if (new Set(settings.newLanes.providers).size !== settings.newLanes.providers.length) {
    invalid(["newLanes", "providers"], "Duplicate provider");
  }
  for (const kind of SUPPORTED_AGENT_KINDS) validateLine(kind, settings.providers[kind], invalid);
});

const revision = z.string().regex(/^(?:unset|[a-f0-9]{64})$/u);
const saved = z.strictObject({ document: laneModelSettingsSchema, savedBy: z.string(), savedAt: z.iso.datetime() });
export const laneModelSettingsFileSchema = saved.extend({ saveId: z.uuid() });
const fresh = saved.extend({
  status: z.literal("fresh"), revision, readAt: z.iso.datetime(),
  notOffered: z.array(z.strictObject({ provider, model })),
});
const unset = z.strictObject({ status: z.literal("not-set"), revision: z.literal(LANE_MODEL_SETTINGS_UNSET), readAt: z.iso.datetime() });
export const laneModelSettingsAnswerSchema = z.discriminatedUnion("status", [
  fresh, unset,
  z.strictObject({ status: z.literal("saved-copy"), copy: z.union([fresh.omit({ notOffered: true }), unset]) }),
  z.strictObject({ status: z.literal("unreadable"), error: z.string(), revision: revision.optional() }),
]);
export const laneModelSettingsWriteSchema = z.strictObject({ revision, document: laneModelSettingsSchema.nullable() });
export type LaneModelSettings = z.infer<typeof laneModelSettingsSchema>;
export type LaneModelProviderLine = z.infer<typeof line>;
export type LaneModelStep = z.infer<typeof step>;
export type LaneModelStartRole = keyof LaneModelProviderLine["starts"];
export type LaneModelSettingsAnswer = z.infer<typeof laneModelSettingsAnswerSchema>;
export type LaneModelSettingsWrite = z.infer<typeof laneModelSettingsWriteSchema>;

// Starting values shown in Settings before anything is saved on the host.
export const DEFAULT_LANE_MODEL_SETTINGS: LaneModelSettings = laneModelSettingsSchema.parse({
  version: 1,
  providers: {
    claude: {
      steps: [
        { model: "claude-opus-5-6", effort: "low" }, { model: "claude-opus-5-6", effort: "medium" },
        { model: "claude-opus-5-6", effort: "high" }, { model: "claude-opus-5-6", effort: "xhigh" },
      ],
      starts: { helper: 0, normal: 0, hard: 0, orchestrator: 2 }, workerRetryThrough: 3,
    },
    codex: {
      steps: [
        { model: "gpt-6.1-terra", effort: "high" }, { model: "gpt-6.1-terra", effort: "xhigh" },
        { model: "gpt-6.2-sol", effort: "medium" },
        { model: "gpt-6.2-sol", effort: "high" }, { model: "gpt-6.2-sol", effort: "xhigh" }, { model: "gpt-6.2-sol", effort: "max" },
      ],
      starts: { helper: 0, normal: 1, hard: 2, orchestrator: 3 }, workerRetryThrough: 5,
    },
    gemini: {
      steps: [
        { model: GEMINI_HELIUM_MODEL, effort: "minimal" }, { model: GEMINI_HELIUM_MODEL, effort: "low" },
        { model: GEMINI_HELIUM_MODEL, effort: "medium" }, { model: GEMINI_HELIUM_MODEL, effort: "high" }, { model: GEMINI_HELIUM_MODEL, effort: "xhigh" },
        { model: "gemini-4-neon", effort: "high" }, { model: "gemini-4-neon", effort: "xhigh", neverByItself: true },
      ],
      starts: { helper: 2, normal: 3, hard: 4, orchestrator: 5 }, workerRetryThrough: 4,
    },
    muse: {
      steps: [
        { model: "muse-ember-1.1", effort: "high" }, { model: "muse-ember-1.1", effort: "xhigh" },
        { model: "muse-ember-1.1", effort: "max" },
      ],
      starts: { helper: 0, normal: 2, hard: 2, orchestrator: 2 }, workerRetryThrough: 2,
    },
  },
  newLanes: { providers: ["muse", "codex", "gemini", "claude"] },
});
