import type { IncomingMessage, ServerResponse } from "node:http";
import { REPOSITORY_LIST_PATH, type RepositoryRow } from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import { CAIRN_SOURCE_REPOSITORY } from "@cairn/contract/config-values";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { RepositoryListing } from "./architecture-store.ts";
import { verifySettingsOperator } from "./settings-http.ts";

export type RepositoryRecordRead = () => Promise<RepositoryListing | Readonly<{ kind: "unavailable" }>>;

const rank = ({ repository }: RepositoryRow): number => repository === CAIRN_SOURCE_REPOSITORY ? 0 : 1;

/** No map is read yet, so every status is unread. */
function rows(repositories: Extract<RepositoryListing, { kind: "read" }>["repositories"]): RepositoryRow[] {
  return repositories
    .map(({ repository, lastSeenAt }): RepositoryRow => ({ repository, onboarding: { state: "unread" }, map: { state: "unread" }, lastReadAt: null, lastSeenAt }))
    .sort((left, right) => rank(left) - rank(right) || (left.repository < right.repository ? -1 : 1));
}

function reply(response: ServerResponse, status: number, body: { repositories: RepositoryRow[] } | { error: string }): void {
  if (response.destroyed) return;
  response.writeHead(status, { "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
  response.end(JSON.stringify(body));
}

export function createRepositoryListHandler(
  config: CairnConfig["sidecar"],
  readRepositories: RepositoryRecordRead,
  verifier: AccessAssertionVerifier | undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return (request, response) => {
    if (request.url?.split("?")[0] !== REPOSITORY_LIST_PATH) return false;
    void serve(request, response, config, readRepositories, verifier).catch(() => {
      if (!response.headersSent) reply(response, 503, { error: "Repository record unavailable" });
    });
    return true;
  };
}

async function serve(
  request: IncomingMessage, response: ServerResponse, config: CairnConfig["sidecar"],
  readRepositories: RepositoryRecordRead, verifier: AccessAssertionVerifier | undefined,
): Promise<void> {
  const live = await verifySettingsOperator(request, config, verifier);
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  if (request.method !== "GET") return reply(response, 405, { error: "Method not allowed" });
  const record = await readRepositories();
  if (!live()) return reply(response, 403, { error: "Operator sign-in required" });
  if (record.kind !== "read") return reply(response, 503, { error: `Repository record ${record.kind}` });
  reply(response, 200, { repositories: rows(record.repositories) });
}
