import { CHANGE_APP_DEFINITION, CHANGE_APP_SECTION, EDIT_APP_KEY, IMPORT_APP_DEFINITION, MINT_APP_KEY, REVOKE_APP_KEY, STOP_APP_CONVERSATION, PURGE_APP_CONVERSATIONS } from "@cairn/contract";
import { checkPersonRequest, personCheckCompleted, personWriteRefusal } from "../person-check-http.ts";
import type { IncomingMessage, ServerResponse } from "node:http";
import { APP_SURFACE_CONTRACT_VERSION as VERSION, APP_SURFACE_HTTP_ERRORS, APP_SURFACE_SCHEMAS as schemas, resolveImageLimits } from "@cairn/contract/app-surface";
import { APP_SETTINGS_SCHEMAS } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "../access/index.ts";
import type { CorpusReadResult } from "@cairn/contract/fleet";
import type { CorpusSectionReadRequest, CorpusSectionReadScope } from "../corpus-read/index.ts";
import { readSettingsJson, replySettings, savesCredentialsFromPage, verifySettingsOperator } from "../settings-http.ts";
import { appUserIdHeader, carriesSecret, createAppAuth, mintAppKey, mintKey } from "./auth.ts";
import { createConversationHandler, type ConversationOptions } from "./conversations-http.ts";
import type { openAppSurfaceStore } from "./store.ts";
import { APP_PATH, APP_SETTINGS_PATH, appError, appReply, isConversationPath, parseRequestTarget, type AppRequestTarget, type MountAppSurface } from "./request.ts";
const versionPath = `${APP_PATH}/v${VERSION}`, capabilitiesPath = `${versionPath}/capabilities`;
export type AppSurfaceOptions = {
  mountConversationRoutes?: boolean;
  photoUploads?: boolean;
  conversations?: ConversationOptions;
  loadStore: () => Store | Promise<Store>;
  report?: ((message: string) => void) | undefined;
  canonicalNodeId?: string | undefined;
  readCorpusSection?: ((appId: string, scope: CorpusSectionReadScope, request: CorpusSectionReadRequest) => Promise<CorpusReadResult>) | undefined;
  rateLimits?: Parameters<typeof createAppAuth>[1];
};
type Store = Awaited<ReturnType<typeof openAppSurfaceStore>>;
const oversized = Symbol("oversized app body");
const defaultRateLimits = { failures: { max: 30, milliseconds: 60_000 }, requests: { max: 120, milliseconds: 60_000 } };
const routes = new Map([["capabilities", "GET"], ["corpus/search", "POST"], ["corpus/doc", "GET"], ["corpus/list", "GET"]]
  .map(([route, method]) => [`${versionPath}/${route}`, method]));
function readAppDefinition(store: Store, appId: string) {
  const row = store.getDefinition(appId);
  return row && schemas.appDefinition.parse(JSON.parse(row.definitionJson));
}
async function readAppAccessExpiry(access: AccessAssertionVerifier | undefined, headers: IncomingMessage["headers"]) {
  const identity = await access?.verify(headers);
  return identity?.kind === "anonymous" ? identity.serviceExpiresAt : undefined;
}
type AppTransport = "access" | "tls";
function appPeer(request: IncomingMessage, transport: AppTransport) {
  return { socketIp: request.socket.remoteAddress,
    ...(transport === "access" ? { verifiedAppAccess: { connectingIp: request.headers["cf-connecting-ip"] } } : {}) };
}
function createAppSurfaceHandler(options: AppSurfaceOptions, access: AccessAssertionVerifier | undefined) {
  const conversationRoutesMounted = options.mountConversationRoutes ?? true;
  const conversationAvailable = conversationRoutesMounted && options.conversations !== undefined;
  const conversations = createConversationHandler(options.conversations, options.photoUploads === true, options.report);
  let auth: ReturnType<typeof createAppAuth> | undefined;
  const handler = (transport: AppTransport) => (request: IncomingMessage, response: ServerResponse, target: AppRequestTarget) => {
    void serve(request, response, target, transport).catch((error: unknown) => {
      options.report?.(`App request failed (${error instanceof Error ? error.name : "unknown"})`);
      if (response.destroyed) return;
      if (response.headersSent) response.destroy();
      else appError(response, "internal_error");
    });
  };
  async function serve(request: IncomingMessage, response: ServerResponse, { path, query }: AppRequestTarget, transport: AppTransport) {
    const conversation = isConversationPath(path);
    if (conversation && !conversationRoutesMounted) return appError(response, "not_found");
    if (request.method === "OPTIONS") return appError(response, "method_not_allowed");
    const accessExpiresAt = transport === "access" ? await readAppAccessExpiry(access, request.headers) : undefined;
    if (transport === "access" && (accessExpiresAt === undefined || accessExpiresAt <= Date.now())) return appError(response, "not_found");
    if (unsupportedVersion(path, request.headers["x-harborwall-contract-version"])) return appError(response, "unsupported_contract_version");
    const method = routes.get(path);
    if (!conversation && method === undefined) return appError(response, "not_found");
    if (!conversation && request.method !== method) return appError(response, "method_not_allowed");
    const store = await options.loadStore();
    auth ??= createAppAuth(store, options.rateLimits ?? defaultRateLimits);
    const credential = auth.verify(request.headers.authorization, appPeer(request, transport), new Date());
    if (!credential.ok) return appError(response, credential.code);
    const definition = readAppDefinition(store, credential.appId);
    if (definition === null) return appError(response, "invalid_api_key");
    if (conversation) return conversations(request, response, { path, query }, store, definition, credential.keyId, accessExpiresAt);
    return serveCorpus(request, response, path, query, method, store, definition, credential.keyId);
  }
  async function serveCorpus(request: IncomingMessage, response: ServerResponse, path: string, query: string, method: string | undefined,
    store: Store, definition: NonNullable<ReturnType<typeof readAppDefinition>>, keyId: string) {
    const { appId, limits, corpusGrants } = definition;
    const maxBodyBytes = Math.min(limits.maxBodyBytes, APP_SETTINGS_SCHEMAS.maxBodyBytes);
    if (path === capabilitiesPath) {
      if (query !== "") return appError(response, "validation_failed");
      const images = conversationAvailable && options.photoUploads === true && definition.images !== undefined
        ? resolveImageLimits(definition.images, maxBodyBytes) : undefined;
      return appReply(response, 200, {
        contractVersion: VERSION, appId, definitionVersion: definition.definitionVersion, sourceHash: definition.sourceHash,
        capabilities: { agent: conversationAvailable, questions: conversationAvailable, toolCallbacks: conversationAvailable,
          stop: conversationAvailable, resume: conversationAvailable, images: images !== undefined, corpus: corpusGrants.length > 0 },
        limits: schemas.capabilities.shape.limits.strip().parse({ ...limits, maxBodyBytes, ...(images === undefined ? {} : { images }) }),
      });
    }
    if (corpusGrants.length === 0) return appError(response, "corpus_not_granted");
    const body = method === "POST" ? await readSettingsJson(request, maxBodyBytes, oversized) : undefined;
    if (body === oversized) return appError(response, "payload_too_large");
    const read = parseRead(path, query, body);
    if (read === undefined) return appError(response, "validation_failed");
    const { canonicalNodeId, readCorpusSection } = options;
    if (canonicalNodeId === undefined || readCorpusSection === undefined) return appError(response, "worker_node_offline");
    const sections = () => store.listSections().filter(section => corpusGrants.some(grant => section.sectionId === grant.sectionId));
    const snapshot = sections();
    if (snapshot.length === 0) return appError(response, "not_found");
    const result = await readSections(snapshot, canonicalNodeId, read, scope => readCorpusSection(appId, scope, read));
    if (store.getKey(keyId)?.revokedAt !== null) return appError(response, "invalid_api_key");
    if (JSON.stringify(readAppDefinition(store, appId)) !== JSON.stringify(definition) ||
        JSON.stringify(sections()) !== JSON.stringify(snapshot)) return appError(response, "not_found");
    return typeof result === "string" ? appError(response, result) : appReply(response, 200, result);
  }
  return { app: handler("access"), appTls: handler("tls") };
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
async function readSections(sections: ReturnType<Store["listSections"]>, canonicalNodeId: string, read: CorpusSectionReadRequest,
  relay: (scope: CorpusSectionReadScope) => Promise<CorpusReadResult>): Promise<keyof typeof APP_SURFACE_HTTP_ERRORS | object> {
  const docs: ReturnType<typeof schemas.corpusListResponse.parse>["docs"][] = [];
  const hits: ReturnType<typeof schemas.corpusSearchResponse.parse>["hits"][] = [];
  let keywordOnly = false;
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
    if (read.type === "corpus.section.list") docs.push(schemas.corpusListResponse.parse(value).docs);
    else {
      const page = schemas.corpusSearchResponse.parse(value);
      keywordOnly ||= page.searchMode === "keyword-only";
      hits.push(page.hits);
    }
  }
  if (read.type === "corpus.section.get") return "not_found";
  return read.type === "corpus.section.list" ? { docs: interleave(docs, read.arguments.limit) }
    : { hits: interleave(hits, read.arguments.limit), searchMode: keywordOnly ? "keyword-only" : "hybrid" };
}
function interleave<Entry extends { path: string }>(pages: Entry[][], limit?: number) {
  const ranked = pages.flatMap(page => page.map((entry, index) => ({ entry, index }))).sort((left, right) => left.index - right.index);
  const seen = new Set<string>();
  return ranked.map(({ entry }) => entry).filter(entry => !seen.has(entry.path) && seen.add(entry.path)).slice(0, limit);
}
const corpusRefusals = new Map<string, keyof typeof APP_SURFACE_HTTP_ERRORS>([["NOT_FOUND", "not_found"], ["read-limit-reached", "rate_limited"]]);
const segment = "[a-z0-9_-]+", resourceId = new RegExp(`^${segment}$`, "u");
const resource = new RegExp(`^/(sections|apps)(?:/(${segment})(?:/(keys)(?:/(${segment}))?)?)?$`, "u");
const managedKeyResource = new RegExp(`^/keys(?:/(${segment}))?$`, "u");
const conversationResource = new RegExp(`^(?:GET /conversations|POST /conversations(?:/(${segment})/stop|(/purge)))$`, "u");
type Reply = [number, object, true?];
const notFound: Reply = [404, { error: "Not found" }], invalid: Reply = [400, { error: "Invalid request" }];
const found = (body: object | null | undefined): Reply => body == null ? notFound : [200, body];
const changed = (ok: boolean): Reply => found(ok ? { saved: true } : null);
const sectionView = (row: ReturnType<Store["listSections"]>[number]) => ({
  sectionId: row.sectionId, name: row.name, allowedPrefixes: JSON.parse(row.allowedPrefixesJson) as unknown,
  includedPaths: JSON.parse(row.includedPathsJson) as unknown, excludedPrefixes: JSON.parse(row.excludedPrefixesJson) as unknown,
});
export function mountAppSurface(options: AppSurfaceOptions): MountAppSurface {
  return (appAccess, operator, origins) => ({ ...createAppSurfaceHandler(options, appAccess), settings: createAppSettingsHandler(options, operator, origins) });
}
function createAppSettingsHandler({ loadStore, report, conversations, photoUploads = false }: AppSurfaceOptions, verifier: AccessAssertionVerifier | undefined, origins: readonly string[]) {
  let writing = false;
  return (request: IncomingMessage, response: ServerResponse, path: string) => {
    const reply = ([status, body, mint]: Reply) => replySettings(response, status, body, mint === true ? undefined : carriesSecret);
    void serve(request, path, () => response.destroyed).then(reply).catch((error: unknown) => {
      report?.(`App settings request failed (${error instanceof Error ? error.name : "unknown"})`);
      if (!response.destroyed && !response.headersSent) reply([503, { error: "App settings unavailable" }]);
    });
  };
  async function serve(request: IncomingMessage, path: string, disconnected: () => boolean): Promise<Reply> {
    const { method } = request, relative = path.slice(APP_SETTINGS_PATH.length), conversation = conversationResource.exec(`${method} ${relative}`);
    const managedKey = managedKeyResource.exec(relative), managedKeyId = managedKey?.[1];
    const [, conversationId, purge] = conversation ?? [], [, collection, id, keys, keyId] = resource.exec(relative) ?? [];
    if (conversation === null && managedKey === null && collection === undefined) return notFound;
    const section = collection === "sections";
    if (section && keys !== undefined) return notFound;
    const liveOperator = await verifySettingsOperator(request, verifier);
    if (!liveOperator()) return [403, { error: "Operator sign-in required" }];
    if (method === "GET") {
      const store = await loadStore();
      if (managedKey !== null) return readManagedKeys(store, managedKeyId);
      if (conversation === null) return read(store, section, id, keys, keyId);
      return readConversations(store, liveOperator, disconnected);
    }
    if (purge && parseRequestTarget(request)?.query !== "") return invalid;
    const action = managedKey !== null ? managedKeyAction(method, managedKeyId)
      : purge ? PURGE_APP_CONVERSATIONS : conversationId ? STOP_APP_CONVERSATION : actionFor(method, section, id, keys, keyId);
    if (action === undefined) return [405, { error: "Method not allowed" }];
    return checkedWrite(request, path, action, conversationId !== undefined, async (body, live) => {
      const store = await loadStore(), relay = managedKey !== null || action === MINT_APP_KEY ? undefined : await conversations?.openRelay();
      if (!live() || !liveOperator() || disconnected()) return [403, personWriteRefusal];
      if (managedKey !== null) return writeManagedKey(store, managedKeyId, action, body);
      if (conversationId !== undefined) return stopConversation(store, relay, conversationId);
      const target = purge === undefined ? undefined : purgeTarget(body);
      const result: Reply = target !== undefined ? [200, { deleted: store.purgeConversations(...target, new Date().toISOString()) }]
        : id === undefined ? invalid : write(store, section, id, keyId, action, method, body, photoUploads);
      if (result[0] === 200 && relay !== undefined) {
        relay.fence(); void relay.purgePending().catch(error => report?.(`App purge failed (${error instanceof Error ? error.name : "unknown"})`));
      }
      return result;
    });
  }
  async function checkedWrite(request: IncomingMessage, path: string, action: string, skipBody: boolean,
    execute: (body: unknown, live: () => boolean) => Promise<Reply>): Promise<Reply> {
    if (!await savesCredentialsFromPage(request, origins, verifier)) return [403, { error: "Origin refused" }];
    const { method } = request;
    const body = method === "DELETE" || skipBody ? null : await readSettingsJson(request, APP_SETTINGS_SCHEMAS.maxBodyBytes);
    if (body === undefined || carriesSecret(JSON.stringify(body))) return invalid;
    if (writing) return [409, { error: "Another app settings change is in progress" }];
    writing = true;
    try {
      let result: Reply = [403, personWriteRefusal];
      const checked = await checkPersonRequest(request, verifier, action, { method, path, body }, async live => {
        result = await execute(body, live);
      }, origins);
      return personCheckCompleted(checked) ? result : [403, personWriteRefusal];
    } finally { writing = false; }
  }
  async function stopConversation(store: Store, relay: Awaited<ReturnType<ConversationOptions["openRelay"]>>, conversationId: string): Promise<Reply> {
    const chat = store.operatorConversations().find(row => row.conversationId === conversationId);
    if (chat === undefined) return notFound;
    try {
      const stopped = await relay?.stop(chat.workerNodeId, conversationId, chat.activeTurnId ?? undefined);
      if (stopped !== undefined) return "accepted" in stopped ? [200, { stopped: true }] : [503, { error: "Stop failed" }];
    } catch (error) { report?.(`App stop failed (${error instanceof Error ? error.name : "unknown"})`); }
    return [503, { error: "Worker unavailable" }];
  }
}
const readConversations = (store: Store, live: () => boolean, disconnected: () => boolean): Reply =>
  live() && !disconnected() ? [200, { conversations: store.operatorConversations() }] : [403, { error: "Operator sign-in required" }];
function purgeTarget(body: unknown) {
  if (body === null || typeof body !== "object" || !("appId" in body) || typeof body.appId !== "string" || !resourceId.test(body.appId)) return;
  if (Object.keys(body).some(key => key !== "appId" && key !== "appUserId")) return;
  const appUserId = "appUserId" in body && typeof body.appUserId === "string" ? appUserIdHeader(body.appUserId) : null;
  if ("appUserId" in body && appUserId === null) return;
  return [body.appId, appUserId] as const;
}
function managedKeyAction(method: string | undefined, keyId: string | undefined) {
  if (keyId === undefined) return method === "POST" ? MINT_APP_KEY : undefined;
  if (method === "PUT") return EDIT_APP_KEY;
  return method === "DELETE" ? REVOKE_APP_KEY : undefined;
}
function readManagedKeys(store: Store, keyId: string | undefined): Reply {
  const keys = store.listManagedKeys();
  return keyId === undefined ? [200, { keys }] : found(keys.find(key => key.keyId === keyId));
}
function writeManagedKey(store: Store, keyId: string | undefined, action: string, body: unknown): Reply {
  const now = new Date();
  if (action === REVOKE_APP_KEY) return changed(keyId !== undefined && store.revokeManagedKey(keyId, now.toISOString()));
  const parsed = APP_SETTINGS_SCHEMAS.managedKey.safeParse(body);
  if (!parsed.success || (parsed.data.expiresAt !== null && Date.parse(parsed.data.expiresAt) <= now.getTime())) return invalid;
  if (keyId !== undefined) return changed(store.editManagedKey(keyId, parsed.data));
  const key = mintKey(parsed.data, now, record => store.addManagedKey(record));
  return key === null ? notFound : [201, key, true];
}
function actionFor(method: string | undefined, section: boolean, id?: string, keys?: string, keyId?: string) {
  if (id === undefined) return undefined;
  if (keys !== undefined) return keyId === undefined ? (method === "POST" ? MINT_APP_KEY : undefined)
    : method === "DELETE" ? REVOKE_APP_KEY : undefined;
  if (method === "PUT" || method === "DELETE") return section ? CHANGE_APP_SECTION : CHANGE_APP_DEFINITION;
  return !section && id === "import" && method === "POST" ? IMPORT_APP_DEFINITION : undefined;
}
function read(store: Store, section: boolean, id?: string, keys?: string, keyId?: string): Reply {
  if (section) {
    const rows = store.listSections().map(sectionView);
    return id === undefined ? [200, { sections: rows }] : found(rows.find(row => row.sectionId === id));
  }
  if (id === undefined) return [200, { apps: [...new Set(store.listDefinitions().map(row => row.appId))].map(appId => readAppDefinition(store, appId)) }];
  if (keys === undefined) return found(readAppDefinition(store, id));
  if (store.getDefinition(id) === null) return notFound;
  const rows = store.listKeys(id); return keyId === undefined ? [200, { keys: rows }] : found(rows.find(row => row.keyId === keyId));
}
function write(store: Store, section: boolean, id: string, keyId: string | undefined,
  action: string, method: string | undefined, body: unknown, photoUploads: boolean): Reply {
  const now = new Date(), at = now.toISOString();
  if (section) {
    if (method === "DELETE") return changed(store.deleteSection(id, at));
    const parsed = APP_SETTINGS_SCHEMAS.section.safeParse(body);
    if (!parsed.success) return invalid;
    const { name, allowedPrefixes, includedPaths, excludedPrefixes } = parsed.data;
    store.putSection({ sectionId: id, name, allowedPrefixesJson: JSON.stringify(allowedPrefixes), includedPathsJson: JSON.stringify(includedPaths),
      excludedPrefixesJson: JSON.stringify(excludedPrefixes), createdAt: at, updatedAt: at });
    return changed(true);
  }
  if (action === REVOKE_APP_KEY) return changed(keyId !== undefined && store.revokeKey(id, keyId, at));
  if (action === MINT_APP_KEY) {
    const parsed = APP_SETTINGS_SCHEMAS.key.safeParse(body);
    if (!parsed.success || (parsed.data.expiresAt !== undefined && Date.parse(parsed.data.expiresAt) <= now.getTime())) return invalid;
    const key = mintAppKey(store, id, parsed.data.label, now, parsed.data.expiresAt === undefined ? undefined : new Date(parsed.data.expiresAt));
    return key === null ? notFound : [201, key, true];
  }
  if (method === "DELETE") return changed(store.deleteApp(id, at));
  const parsed = schemas.appDefinition.safeParse(body);
  if (!parsed.success || (!photoUploads && parsed.data.images !== undefined) || !resourceId.test(parsed.data.appId) ||
    (action !== IMPORT_APP_DEFINITION && parsed.data.appId !== id)) return invalid;
  const { appId, definitionVersion, corpusGrants } = parsed.data;
  const current = store.getDefinition(appId), previous = readAppDefinition(store, appId);
  const narrows = previous?.corpusGrants.some(old => !corpusGrants.some(grant => old.sectionId === grant.sectionId)) ?? false;
  const ok = store.addDefinition({ appId, definitionVersion,
    definitionJson: JSON.stringify(parsed.data), createdAt: current?.createdAt ?? at, updatedAt: at }, narrows, current?.definitionVersion);
  return ok ? changed(true) : [409, { error: "Definition version conflict" }];
}
