import type { IncomingMessage, ServerResponse } from "node:http";
import { APP_SURFACE_CONTRACT_VERSION as VERSION, APP_SURFACE_HTTP_ERRORS, APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import { APP_SETTINGS_SCHEMAS } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "../access/index.ts";
import type { CorpusReadResult } from "@cairn/contract/fleet";
import type { CorpusSectionReadRequest, CorpusSectionReadScope } from "../corpus-read/index.ts";
import { readSettingsJson, replySettings } from "../settings-http.ts";
import { carriesSecret, createAppAuth } from "./auth.ts";
import type { openAppSurfaceStore } from "./store.ts";
import { APP_PATH, appError, appHeaders, type AppRequestTarget } from "./request.ts";
const versionPath = `${APP_PATH}/v${VERSION}`;
export type AppSurfaceOptions = {
  store: Awaited<ReturnType<typeof openAppSurfaceStore>>;
  canonicalNodeId?: string | undefined;
  readCorpusSection?: ((appId: string, scope: CorpusSectionReadScope, request: CorpusSectionReadRequest) => Promise<CorpusReadResult>) | undefined;
  rateLimits?: Parameters<typeof createAppAuth>[1];
};
const defaultRateLimits = { failures: { max: 30, milliseconds: 60_000 }, requests: { max: 120, milliseconds: 60_000 } };
const conversationRoutesMounted = false;
const routes = new Map([
  [`${versionPath}/capabilities`, "GET"], [`${versionPath}/corpus/search`, "POST"],
  [`${versionPath}/corpus/doc`, "GET"], [`${versionPath}/corpus/list`, "GET"],
]);
export function readAppDefinition(store: AppSurfaceOptions["store"], appId: string) {
  const row = store.getDefinition(appId);
  return row === null ? null : schemas.appDefinition.parse(JSON.parse(row.definitionJson));
}
export function createAppSurfaceHandler(options: AppSurfaceOptions, access: AccessAssertionVerifier | undefined) {
  const auth = createAppAuth(options.store, options.rateLimits ?? defaultRateLimits);
  return (request: IncomingMessage, response: ServerResponse, target: AppRequestTarget) => {
    for (const [name, value] of Object.entries(appHeaders)) response.setHeader(name, value);
    void serve(request, response, target).catch((error: unknown) => {
      if (response.headersSent) response.destroy(error instanceof Error ? error : undefined);
      else if (!response.destroyed) appError(response, "internal_error");
    });
  };
  async function serve(request: IncomingMessage, response: ServerResponse, { path, query }: AppRequestTarget) {
    if (request.method === "OPTIONS") return appError(response, "method_not_allowed");
    if (access === undefined) return appError(response, "not_found");
    const identity = await access.verify(request.headers);
    if (identity.kind !== "anonymous" || (identity.serviceExpiresAt ?? 0) <= Date.now()) return appError(response, "not_found");
    if (unsupportedVersion(path, request.headers["x-harborwall-contract-version"])) return appError(response, "unsupported_contract_version");
    const method = routes.get(path);
    if (method === undefined) return appError(response, "not_found");
    if (request.method !== method) return appError(response, "method_not_allowed");
    const credential = auth.verify(request.headers.authorization, {
      ...(request.socket.remoteAddress === undefined ? {} : { socketIp: request.socket.remoteAddress }),
      verifiedAppAccess: { connectingIp: request.headers["cf-connecting-ip"] },
    }, new Date());
    if (!credential.ok) return appError(response, credential.code);
    const definition = readAppDefinition(options.store, credential.appId);
    if (definition === null) return appError(response, "invalid_api_key");
    const { appId, definitionVersion, sourceHash, limits, corpusGrants } = definition;
    if (path === `${versionPath}/capabilities`) {
      if (query !== "") return appError(response, "validation_failed");
      return replySettings(response, 200, schemas.capabilities.parse({
        contractVersion: VERSION, appId, definitionVersion, sourceHash,
        capabilities: { agent: conversationRoutesMounted, questions: conversationRoutesMounted, toolCallbacks: conversationRoutesMounted,
          stop: conversationRoutesMounted, resume: conversationRoutesMounted, images: false, corpus: corpusGrants.length > 0 },
        limits: schemas.capabilities.shape.limits.strip().parse(limits),
      }), carriesSecret);
    }
    if (corpusGrants.length === 0) return appError(response, "corpus_not_granted");
    const maxBytes = Math.min(limits.maxBodyBytes, APP_SETTINGS_SCHEMAS.maxBodyBytes);
    if (Number(request.headers["content-length"]) > maxBytes) return appError(response, "payload_too_large");
    const read = parseRead(path, query, method === "POST" ? await readSettingsJson(request, maxBytes) : undefined);
    if (read === undefined) return appError(response, "validation_failed");
    const { canonicalNodeId, readCorpusSection } = options;
    if (canonicalNodeId === undefined || readCorpusSection === undefined) return appError(response, "not_found");
    const sections = () => options.store.listSections().filter(section => corpusGrants.some(grant => section.sectionId === grant.sectionId));
    const snapshot = sections();
    if (!snapshot.length) return appError(response, "not_found");
    const result = await readSections(snapshot, canonicalNodeId, read, scope => readCorpusSection(appId, scope, read));
    if (JSON.stringify(readAppDefinition(options.store, appId)) !== JSON.stringify(definition) ||
        JSON.stringify(sections()) !== JSON.stringify(snapshot)) return appError(response, "not_found");
    return typeof result === "string" ? appError(response, result) : replySettings(response, 200, result, carriesSecret);
  }
}
function unsupportedVersion(path: string, header: string | string[] | undefined) {
  const version = /^v\d+(?=\/|$)/u.exec(path.slice(APP_PATH.length + 1))?.[0];
  return (version !== undefined && version !== `v${VERSION}`) || (header !== undefined && header !== VERSION);
}
function parseRead(path: string, query: string, body: unknown): CorpusSectionReadRequest | undefined {
  const params = new URLSearchParams(query);
  if (params.size !== new Set(params.keys()).size) return undefined;
  const fields = Object.fromEntries(params.entries());
  if (path.endsWith("/search")) {
    if (params.size > 0) return undefined;
    if (typeof body === "object" && body !== null && "scope" in body) delete body.scope;
    const parsed = schemas.corpusSearchRequest.safeParse(body);
    return parsed.success && parsed.data.query.trim() ? { type: "corpus.section.search", arguments: parsed.data } : undefined;
  }
  if (path.endsWith("/doc")) {
    const parsed = schemas.corpusDocRequest.safeParse(fields);
    return parsed.success ? { type: "corpus.section.get", arguments: parsed.data } : undefined;
  }
  const parsed = schemas.corpusListRequest.safeParse(fields.limit === undefined ? fields :
    { ...fields, limit: /^\d+$/u.test(fields.limit) ? Number(fields.limit) : NaN });
  return parsed.success ? { type: "corpus.section.list", arguments: parsed.data } : undefined;
}
async function readSections(sections: ReturnType<AppSurfaceOptions["store"]["listSections"]>, canonicalNodeId: string, read: CorpusSectionReadRequest,
  relay: (scope: CorpusSectionReadScope) => Promise<CorpusReadResult>): Promise<keyof typeof APP_SURFACE_HTTP_ERRORS | object> {
  const docs = new Map<string, ReturnType<typeof schemas.corpusListResponse.parse>["docs"][number]>();
  const hits = new Map<string, ReturnType<typeof schemas.corpusSearchResponse.parse>["hits"][number]>();
  let searchMode: "hybrid" | "keyword-only" = "hybrid";
  for (const section of sections) {
    const result = await relay({ canonicalNodeId, allowedPrefixes: JSON.parse(section.allowedPrefixesJson) as string[],
      includedPaths: JSON.parse(section.includedPathsJson) as string[], excludedPrefixes: JSON.parse(section.excludedPrefixesJson) as string[] });
    if (result.outcome === "refused") {
      if (result.refusal === "NOT_FOUND" && read.type === "corpus.section.get") continue;
      return corpusRefusals.get(result.refusal) ?? "worker_node_offline";
    }
    if (result.isError) return "internal_error";
    const value: unknown = JSON.parse(result.text);
    if (read.type === "corpus.section.get") return schemas.corpusDocResponse.parse(value);
    if (read.type === "corpus.section.list") {
      schemas.corpusListResponse.parse(value).docs.forEach(doc => docs.set(doc.path, doc));
    } else {
      const page = schemas.corpusSearchResponse.parse(value);
      searchMode = page.searchMode === "keyword-only" ? page.searchMode : searchMode;
      page.hits.forEach(hit => { if (!hits.has(hit.path)) hits.set(hit.path, hit); });
    }
  }
  switch (read.type) {
    case "corpus.section.get": return "not_found";
    case "corpus.section.list": return { docs: [...docs.values()].slice(0, read.arguments.limit) };
    case "corpus.section.search": return { hits: [...hits.values()].slice(0, read.arguments.limit), searchMode };
  }
}
const corpusRefusals = new Map<string, keyof typeof APP_SURFACE_HTTP_ERRORS>([["NOT_FOUND", "not_found"], ["read-limit-reached", "rate_limited"]]);
