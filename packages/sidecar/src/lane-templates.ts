import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  LANE_TEMPLATES_PATH,
  LaneTemplateError,
  laneTemplateDeleteSchema,
  laneTemplateRenameSchema,
  parseLaneTemplatesText,
  savedLaneTemplateSchema,
  toSavedLaneTemplates,
  type LaneTemplate,
  type SavedLaneTemplate,
} from "@cairn/contract";
import { canonicalBrowserOrigin, type CairnConfig } from "@cairn/contract/config";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import type { AccessAssertionVerifier } from "./access/index.ts";
import { readSettingsJson, verifySettingsOperator } from "./settings-http.ts";

async function readTemplateMap(filePath: string): Promise<ReadonlyMap<string, LaneTemplate>> {
  const text = await readFile(filePath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  return text === undefined ? new Map() : parseLaneTemplatesText(text, filePath);
}

function reply(
  response: ServerResponse,
  status: number,
  body: { templates: readonly SavedLaneTemplate[] } | { error: string },
): void {
  if (response.destroyed) return;
  response.writeHead(status, {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
  });
  response.end(JSON.stringify(body));
}

export function createLaneTemplatesHandler(
  config: CairnConfig["sidecar"],
  filePath: string,
  verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  // Saves run one at a time so two quick saves cannot drop each other's entry.
  let saving: Promise<void> = Promise.resolve();
  return (request, response) => {
    if (request.url !== LANE_TEMPLATES_PATH) return false;
    void serve(request, response, config, filePath, verifier, (save) => {
      const next = saving.then(save);
      saving = next.catch(() => undefined);
      return next;
    }).catch(() => {
      if (!response.headersSent) reply(response, 503, { error: "Lane templates unavailable" });
    });
    return true;
  };
}

async function serve(
  request: IncomingMessage,
  response: ServerResponse,
  config: CairnConfig["sidecar"],
  filePath: string,
  verifier: AccessAssertionVerifier | undefined,
  serialize: (save: () => Promise<void>) => Promise<void>,
): Promise<void> {
  const live = await verifySettingsOperator(request, config, verifier);
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  if (request.method === "GET") {
    const templates = toSavedLaneTemplates(await readTemplateMap(filePath));
    return live() ? reply(response, 200, { templates }) : reply(response, 403, { error: "Operator sign-in required" });
  }
  if (request.method !== "POST" && request.method !== "PATCH" && request.method !== "DELETE") {
    return reply(response, 405, { error: "Method not allowed" });
  }
  const origin = request.headers.origin;
  if (origin === undefined || !config.allowedOrigins.some((allowed) => canonicalBrowserOrigin(allowed) === origin)) {
    return reply(response, 403, { error: "Lane template save refused" });
  }
  const change = templateChange(request.method, await readSettingsJson(request));
  if (change === undefined) return reply(response, 400, { error: "Invalid template" });
  await serialize(async () => {
    const next = change(await readTemplateMap(filePath));
    if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
    if ("status" in next) return reply(response, next.status, { error: next.error });
    await writeConfigFileAtomically(filePath, `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`, { replaceExisting: true });
    reply(response, 200, { templates: toSavedLaneTemplates(next) });
  });
}

type TemplateChange = (current: ReadonlyMap<string, LaneTemplate>) =>
  ReadonlyMap<string, LaneTemplate> | Readonly<{ status: 404 | 409; error: string }>;

/** A stored entry under this ID, or undefined when the file could not hold it. */
function storableEntry(id: string, fields: object): LaneTemplate | undefined {
  try {
    return parseLaneTemplatesText(JSON.stringify({ [id]: fields }), "request").get(id);
  } catch (error: unknown) {
    if (error instanceof LaneTemplateError) return undefined;
    throw error;
  }
}

/** Undefined when the request body is not one this method accepts. */
function templateChange(method: "POST" | "PATCH" | "DELETE", body: unknown): TemplateChange | undefined {
  if (method === "DELETE") {
    const parsed = laneTemplateDeleteSchema.safeParse(body);
    // Another tab may have deleted it first, which leaves what was asked for.
    return parsed.success ? (current) => new Map([...current].filter(([id]) => id !== parsed.data.id)) : undefined;
  }
  if (method === "PATCH") {
    const parsed = laneTemplateRenameSchema.safeParse(body);
    if (!parsed.success) return undefined;
    const { id, to } = parsed.data;
    // Any stored entry proves the new ID alone is one the file can hold.
    if (storableEntry(to, { kind: "codex" }) === undefined) return undefined;
    return (current) => {
      if (!current.has(id)) return { status: 404, error: "Template not found" };
      if (to !== id && current.has(to)) return { status: 409, error: "Name already in use" };
      return new Map([...current].map(([key, entry]) => [key === id ? to : key, entry]));
    };
  }
  const parsed = savedLaneTemplateSchema.safeParse(body);
  if (!parsed.success) return undefined;
  const { id, ...fields } = parsed.data;
  const saved = storableEntry(id, fields);
  return saved === undefined ? undefined : (current) => new Map(current).set(id, saved);
}
