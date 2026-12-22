import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizeRepositoryKey, REPOSITORY_LAYOUT_PATH, REPOSITORY_MAP_PATH, repositoryLayoutSaveSchema, type RepositoryMapResponse } from "@cairn/contract";
import { canonicalBrowserOrigin, type CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { OpenedMap, RepositoryMaps } from "./architecture-maps.ts";
import { readSettingsJson, verifySettingsOperator } from "./settings-http.ts";

export type RepositoryMapRead = (repository: string) => Promise<OpenedMap | Readonly<{ kind: "unavailable" }>>;

export type RepositoryLayoutSave = (...setting: Parameters<RepositoryMaps["setLayout"]>) => Promise<Awaited<ReturnType<RepositoryMaps["setLayout"]>> | "unavailable">;

/** The key of the one `repo=owner/name` value, or undefined for anything else in the query. */
function requestedRepository(url: string): string | undefined {
  const [entry, ...rest] = new URLSearchParams(url.slice(url.indexOf("?") + 1));
  if (entry?.[0] !== "repo" || rest.length > 0) return undefined;
  const value = entry[1];
  const key = normalizeRepositoryKey(value);
  // A web address also normalizes to a key; only the slug itself is accepted.
  return key === value.toLowerCase() ? key : undefined;
}

function reply(response: ServerResponse, status: number, body: RepositoryMapResponse | { saved: true } | { error: string }): void {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(body));
}

export function createRepositoryMapHandler(
  config: CairnConfig["sidecar"],
  readMap: RepositoryMapRead,
  verifier: AccessAssertionVerifier | undefined,
  diagnostics: (message: string) => void,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url?.split("?")[0] !== REPOSITORY_MAP_PATH) return false;
    void serve(request, response, config, readMap, verifier).catch((error: unknown) => {
      diagnostics(`Repository map request failed: ${String(error)}`);
      if (!response.headersSent) reply(response, 503, { error: "Repository record unavailable" });
    });
    return true;
  };
}

async function serve(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  readMap: RepositoryMapRead, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const live = await verifySettingsOperator(request, config, verifier);
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  if (request.method !== "GET") return reply(response, 405, { error: "Method not allowed" });
  const repository = requestedRepository(request.url ?? "");
  if (repository === undefined) return reply(response, 400, { error: "One repo=owner/name is required" });
  const opened = await readMap(repository);
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  if (opened.kind === "map") return reply(response, 200, opened.response);
  if (opened.kind === "unknown") return reply(response, 404, { error: "Unknown repository" });
  reply(response, 503, { error: `Repository record ${opened.kind}` });
}

export function createRepositoryLayoutHandler(
  config: CairnConfig["sidecar"],
  saveLayout: RepositoryLayoutSave,
  verifier: AccessAssertionVerifier | undefined,
  diagnostics: (message: string) => void,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url !== REPOSITORY_LAYOUT_PATH) return false;
    void serveSave(request, response, config, saveLayout, verifier).catch((error: unknown) => {
      diagnostics(`Repository layout request failed: ${String(error)}`);
      if (!response.headersSent) reply(response, 503, { error: "Repository record unavailable" });
    });
    return true;
  };
}

async function serveSave(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  saveLayout: RepositoryLayoutSave, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const live = await verifySettingsOperator(request, config, verifier);
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  if (request.method !== "POST") return reply(response, 405, { error: "Method not allowed" });
  const origin = request.headers.origin;
  if (origin === undefined || !config.allowedOrigins.some(allowed => canonicalBrowserOrigin(allowed) === origin)) {
    return reply(response, 403, { error: "Repository layout save refused" });
  }
  const parsed = repositoryLayoutSaveSchema.safeParse(await readSettingsJson(request));
  if (!parsed.success) return reply(response, 400, { error: "Invalid layout setting" });
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  const outcome = await saveLayout(parsed.data.repository, parsed.data.layout);
  if (outcome === "saved") return reply(response, 200, { saved: true });
  if (outcome === "unknown") return reply(response, 404, { error: "Unknown repository" });
  reply(response, 503, { error: `Repository record ${outcome}` });
}
