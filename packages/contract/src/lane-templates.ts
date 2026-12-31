import { z } from "zod";
import { AGENT_EFFORT_LEVELS, agentKindAcceptsEffort, isAgentEffortLevel } from "./agent-effort.ts";
import { SUPPORTED_AGENT_KINDS, supportedAgentKindFor } from "./agent-kinds.ts";
import { isValidAgentName } from "./agent-name.ts";

export const LANE_TEMPLATES_PATH = "/api/lanes/templates";
export const LANE_TEMPLATES_FILE_NAME = "lane-templates.json";

const ALLOWED_TEMPLATE_FIELDS: ReadonlySet<string> = new Set(["agentName", "machine", "kind", "folder", "model", "effort"]);
const CONTROL_CHAR = /\p{Cc}/u;
const INVALID_ID_CHAR = /[\s\p{Cc}]/u;

type MutableLaneTemplate = { agentName?: string; machine?: string; kind?: string; folder?: string; model?: string; effort?: string; bypass?: true; orchestrator?: true };
export type LaneTemplate = Readonly<MutableLaneTemplate>;

export const savedLaneTemplateSchema = z.strictObject({
  id: z.string().min(1),
  agentName: z.string().refine(isValidAgentName).optional(),
  machine: z.string().min(1).optional(),
  kind: z.enum(SUPPORTED_AGENT_KINDS).optional(),
  folder: z.string().min(1).optional(),
  model: z.string().min(1).optional(),
  effort: z.enum(AGENT_EFFORT_LEVELS).optional(),
  // Only true is stored; the web still asks for one confirmation before a bypass start.
  bypass: z.literal(true).optional(),
  // Only true is stored; absent is a lane.
  orchestrator: z.literal(true).optional(),
});

export const laneTemplatesResponseSchema = z.strictObject({
  templates: z.array(savedLaneTemplateSchema),
});

export const laneTemplateDeleteSchema = z.strictObject({ id: z.string().min(1) });
export const laneTemplateRenameSchema = z.strictObject({ id: z.string().min(1), to: z.string().min(1) });

export type SavedLaneTemplate = z.infer<typeof savedLaneTemplateSchema>;

export class LaneTemplateError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "LaneTemplateError";
  }
}

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function assignTemplateField(target: MutableLaneTemplate, key: string, value: string): void {
  if (key === "agentName") target.agentName = value;
  else if (key === "machine") target.machine = value;
  else if (key === "kind") target.kind = value;
  else if (key === "folder") target.folder = value;
  else if (key === "model") target.model = value;
  else if (key === "effort") target.effort = value;
}

function validateTemplateSemantics(id: string, template: LaneTemplate, filePath: string): void {
  if (template.agentName !== undefined && !isValidAgentName(template.agentName)) {
    throw new LaneTemplateError(`malformed lane templates file ${filePath}: template "${id}" has invalid agent name`);
  }
  if (template.machine !== undefined && /\s/u.test(template.machine)) {
    throw new LaneTemplateError(`malformed lane templates file ${filePath}: template "${id}" has invalid machine "${template.machine}"`);
  }
  const resolvedKind = template.kind === undefined ? undefined : supportedAgentKindFor(template.kind);
  if (template.kind !== undefined && resolvedKind === undefined) {
    throw new LaneTemplateError(`malformed lane templates file ${filePath}: template "${id}" has unknown kind "${template.kind}"`);
  }
  if (template.effort !== undefined && !isAgentEffortLevel(template.effort)) {
    throw new LaneTemplateError(`malformed lane templates file ${filePath}: template "${id}" has unknown effort "${template.effort}"`);
  }
  if (resolvedKind !== undefined && template.effort !== undefined && !agentKindAcceptsEffort(resolvedKind, template.effort)) {
    throw new LaneTemplateError(`malformed lane templates file ${filePath}: template "${id}" effort "${template.effort}" is not supported for kind "${template.kind}"`);
  }
}

function parseTemplateEntry(id: string, raw: unknown, filePath: string): LaneTemplate {
  if (!isPlainObject(raw)) throw new LaneTemplateError(`malformed lane templates file ${filePath}: template "${id}" must be an object`);
  const entries = Object.entries(raw);
  if (entries.length === 0) throw new LaneTemplateError(`malformed lane templates file ${filePath}: template "${id}" has no fields`);
  const parsed: MutableLaneTemplate = {};
  for (const [key, value] of entries) {
    if (key === "bypass" || key === "orchestrator") {
      if (value !== true) throw new LaneTemplateError(`malformed lane templates file ${filePath}: template "${id}" field "${key}" must be true when present`);
      parsed[key] = true;
      continue;
    }
    if (!ALLOWED_TEMPLATE_FIELDS.has(key)) throw new LaneTemplateError(`lane templates file ${filePath}: template "${id}" has unknown field "${key}"`);
    if (typeof value !== "string" || value.trim().length === 0 || CONTROL_CHAR.test(value)) {
      throw new LaneTemplateError(`malformed lane templates file ${filePath}: template "${id}" field "${key}" must be a non-empty single-line string`);
    }
    assignTemplateField(parsed, key, value);
  }
  validateTemplateSemantics(id, parsed, filePath);
  return parsed;
}

export function parseLaneTemplatesText(rawText: string, filePath: string): ReadonlyMap<string, LaneTemplate> {
  let parsed: unknown;
  try { parsed = JSON.parse(rawText) as unknown; } catch {
    throw new LaneTemplateError(`malformed lane templates file ${filePath}: invalid JSON`);
  }
  if (!isPlainObject(parsed)) throw new LaneTemplateError(`malformed lane templates file ${filePath}: expected a JSON object`);
  const templates = new Map<string, LaneTemplate>();
  for (const [id, entry] of Object.entries(parsed)) {
    if (id.length === 0 || INVALID_ID_CHAR.test(id)) {
      throw new LaneTemplateError(`malformed lane templates file ${filePath}: invalid template id ${JSON.stringify(id)}`);
    }
    templates.set(id, parseTemplateEntry(id, entry, filePath));
  }
  return templates;
}

export function toSavedLaneTemplates(templates: ReadonlyMap<string, LaneTemplate>): SavedLaneTemplate[] {
  const rows: SavedLaneTemplate[] = [];
  for (const [id, template] of templates) {
    const kind = template.kind === undefined ? undefined : supportedAgentKindFor(template.kind);
    const effort = template.effort !== undefined && isAgentEffortLevel(template.effort) ? template.effort : undefined;
    rows.push({
      id,
      ...(template.agentName === undefined ? {} : { agentName: template.agentName }),
      ...(template.machine === undefined ? {} : { machine: template.machine }),
      ...(kind === undefined ? {} : { kind }),
      ...(template.folder === undefined ? {} : { folder: template.folder }),
      ...(template.model === undefined ? {} : { model: template.model }),
      ...(effort === undefined ? {} : { effort }),
      ...(template.bypass === true ? { bypass: true as const } : {}),
      ...(template.orchestrator === true ? { orchestrator: true as const } : {}),
    });
  }
  return rows;
}

export async function requestLaneTemplates({ accessToken, signal }: Readonly<{
  accessToken: string | undefined;
  signal?: AbortSignal;
}>): Promise<SavedLaneTemplate[]> {
  const headers = new Headers(accessToken === undefined ? undefined : { authorization: `Bearer ${accessToken}` });
  const response = await fetch(LANE_TEMPLATES_PATH, { headers, cache: "no-store", mode: "same-origin", redirect: "error", signal: signal ?? null });
  if (!response.ok) throw new Error(`Lane templates request failed (${response.status})`);
  return laneTemplatesResponseSchema.parse(await response.json()).templates;
}

async function writeLaneTemplates(accessToken: string | undefined, method: "POST" | "PATCH" | "DELETE", body: unknown): Promise<Response> {
  const headers = new Headers({ "content-type": "application/json", ...(accessToken === undefined ? {} : { authorization: `Bearer ${accessToken}` }) });
  return await fetch(LANE_TEMPLATES_PATH, { method, headers, body: JSON.stringify(body), cache: "no-store", mode: "same-origin", redirect: "error" });
}

/** Adds or replaces one template; the reply carries the whole saved list. */
export async function saveLaneTemplate({ accessToken, template }: Readonly<{
  accessToken: string | undefined;
  template: SavedLaneTemplate;
}>): Promise<SavedLaneTemplate[]> {
  const response = await writeLaneTemplates(accessToken, "POST", template);
  if (!response.ok) throw new Error(`Lane template save failed (${response.status})`);
  return laneTemplatesResponseSchema.parse(await response.json()).templates;
}

export async function renameLaneTemplate({ accessToken, id, to }: Readonly<{
  accessToken: string | undefined;
  id: string;
  to: string;
}>): Promise<SavedLaneTemplate[]> {
  const response = await writeLaneTemplates(accessToken, "PATCH", { id, to });
  if (response.status === 409) throw new LaneTemplateError("Name already in use");
  if (!response.ok) throw new LaneTemplateError("Could not rename");
  return laneTemplatesResponseSchema.parse(await response.json()).templates;
}

export async function deleteLaneTemplate({ accessToken, id }: Readonly<{
  accessToken: string | undefined;
  id: string;
}>): Promise<SavedLaneTemplate[]> {
  const response = await writeLaneTemplates(accessToken, "DELETE", { id });
  if (!response.ok) throw new Error(`Lane template delete failed (${response.status})`);
  return laneTemplatesResponseSchema.parse(await response.json()).templates;
}
