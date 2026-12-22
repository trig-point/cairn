import type { IncomingMessage, ServerResponse } from "node:http";
import { normalizeRepositoryKey, REPOSITORY_MAP_PATH, type RepositoryMapResponse } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { OpenedMap } from "./architecture-maps.ts";
import { verifySettingsOperator } from "./settings-http.ts";

export type RepositoryMapRead = (repository: string) => Promise<OpenedMap | Readonly<{ kind: "unavailable" }>>;

/** The key of the one `repo=owner/name` value, or undefined for anything else in the query. */
function requestedRepository(url: string): string | undefined {
  const query = new URLSearchParams(url.slice(url.indexOf("?") + 1));
  const [value, ...rest] = query.getAll("repo");
  if (value === undefined || rest.length > 0 || [...query.keys()].length !== 1) return undefined;
  const key = normalizeRepositoryKey(value);
  // A web address also normalizes to a key; only the slug itself is accepted.
  return key === value.toLowerCase() ? key : undefined;
}

function reply(response: ServerResponse, status: number, body: RepositoryMapResponse | { error: string }): void {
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
