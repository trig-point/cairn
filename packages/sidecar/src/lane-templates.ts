import { readFile } from "node:fs/promises";
import type { IncomingMessage, ServerResponse } from "node:http";
import {
  LANE_TEMPLATES_PATH,
  LaneTemplateError,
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
  if (request.method !== "POST") return reply(response, 405, { error: "Method not allowed" });
  const origin = request.headers.origin;
  if (origin === undefined || !config.allowedOrigins.some((allowed) => canonicalBrowserOrigin(allowed) === origin)) {
    return reply(response, 403, { error: "Lane template save refused" });
  }
  const parsed = savedLaneTemplateSchema.safeParse(await readSettingsJson(request));
  if (!parsed.success) return reply(response, 400, { error: "Invalid template" });
  const { id, ...fields } = parsed.data;
  let entry: LaneTemplate | undefined;
  try {
    entry = parseLaneTemplatesText(JSON.stringify({ [id]: fields }), "request").get(id);
  } catch (error: unknown) {
    if (error instanceof LaneTemplateError) return reply(response, 400, { error: "Invalid template" });
    throw error;
  }
  if (entry === undefined) return reply(response, 400, { error: "Invalid template" });
  const saved = entry;
  await serialize(async () => {
    const next = new Map(await readTemplateMap(filePath)).set(id, saved);
    if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
    await writeConfigFileAtomically(filePath, `${JSON.stringify(Object.fromEntries(next), null, 2)}\n`, { replaceExisting: true });
    reply(response, 200, { templates: toSavedLaneTemplates(next) });
  });
}
