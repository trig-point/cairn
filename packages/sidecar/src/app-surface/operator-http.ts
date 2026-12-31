import type { IncomingMessage, ServerResponse } from "node:http";
import { CHANGE_APP_DEFINITION, CHANGE_APP_SECTION, IMPORT_APP_DEFINITION, MINT_APP_KEY, REVOKE_APP_KEY } from "@cairn/contract";
import { APP_SURFACE_SCHEMAS as schemas } from "@cairn/contract/app-surface";
import { APP_SETTINGS_SCHEMAS } from "@cairn/contract/config";
import type { AccessAssertionVerifier } from "../access/index.ts";
import { checkPersonRequest, personCheckCompleted, personWriteRefusal } from "../person-check-http.ts";
import { readSettingsJson, replySettings, savesCredentialsFromPage, verifySettingsOperator } from "../settings-http.ts";
import { carriesSecret, mintAppKey } from "./auth.ts";
import { createAppSurfaceHandler, readAppDefinition, type AppSurfaceOptions } from "./http.ts";
import { APP_SETTINGS_PATH, type MountAppSurface } from "./request.ts";
const segment = "[A-Za-z0-9_-]+";
const resource = new RegExp(`^/(sections|apps)(?:/(${segment})(?:/(keys)(?:/(${segment}))?)?)?$`, "u");
const resourceId = new RegExp(`^${segment}$`, "u");
type Store = AppSurfaceOptions["store"];
type Reply = [status: number, body: object, mint?: true];
const notFound: Reply = [404, { error: "Not found" }];
const invalid: Reply = [400, { error: "Invalid request" }];
const changed = (ok: boolean): Reply => ok ? [200, { saved: true }] : notFound;
const found = (body: object | null | undefined): Reply => body == null ? notFound : [200, body];
const sectionView = (row: ReturnType<Store["listSections"]>[number]) => ({
  sectionId: row.sectionId, name: row.name, allowedPrefixes: JSON.parse(row.allowedPrefixesJson) as unknown,
  includedPaths: JSON.parse(row.includedPathsJson) as unknown, excludedPrefixes: JSON.parse(row.excludedPrefixesJson) as unknown,
});
export function mountAppSurface(options: Omit<AppSurfaceOptions, "store"> & { store: Store | undefined }): MountAppSurface | undefined {
  const { store } = options;
  return store === undefined ? undefined : (appAccess, operator, origins) =>
    ({ app: createAppSurfaceHandler({ ...options, store }, appAccess), settings: createAppSettingsHandler(store, operator, origins) });
}

function createAppSettingsHandler(store: Store, verifier: AccessAssertionVerifier | undefined, origins: readonly string[]) {
  let writing = false;
  return (request: IncomingMessage, response: ServerResponse, path: string) => {
    const reply = ([status, body, mint]: Reply) => replySettings(response, status, body, mint === true ? undefined : carriesSecret);
    void serve(request, path, () => response.destroyed).then(reply).catch((error: unknown) => {
      if (response.headersSent) response.destroy(error instanceof Error ? error : undefined);
      else if (!response.destroyed) reply([503, { error: "App settings unavailable" }]);
    });
  };
  async function serve(request: IncomingMessage, path: string, disconnected: () => boolean): Promise<Reply> {
    const method = request.method;
    const match = resource.exec(path.slice(APP_SETTINGS_PATH.length));
    if (match === null) return notFound;
    const [, collection, id, keys, keyId] = match;
    if (collection === "sections" && keys !== undefined) return notFound;
    const liveOperator = await verifySettingsOperator(request, verifier);
    if (!liveOperator()) return [403, { error: "Operator sign-in required" }];

    const section = collection === "sections";
    if (method === "GET") return read(store, section, id, keys, keyId);
    const action = actionFor(method, section, id, keys, keyId);
    if (action === undefined || id === undefined) return [405, { error: "Method not allowed" }];
    if (!await savesCredentialsFromPage(request, origins, verifier)) return [403, { error: "Origin refused" }];
    const body = method === "DELETE" ? null : await readSettingsJson(request, APP_SETTINGS_SCHEMAS.maxBodyBytes);
    if (body === undefined || carriesSecret(JSON.stringify(body))) return invalid;
    if (writing) return [409, { error: "Another app settings change is in progress" }];
    writing = true;
    try {
      let result: Reply = [403, personWriteRefusal];
      const checked = await checkPersonRequest(request, verifier, action, { method, path, body }, live => {
        if (live() && liveOperator() && !disconnected()) result = write(store, section, id, keyId, action, method, body);
        return Promise.resolve();
      }, origins);
      return personCheckCompleted(checked) ? result : [403, personWriteRefusal];
    } finally {
      writing = false;
    }
  }
}

function actionFor(method: string | undefined, section: boolean, id?: string, keys?: string, keyId?: string) {
  if (keys !== undefined) return keyId === undefined ? (method === "POST" ? MINT_APP_KEY : undefined)
    : method === "DELETE" ? REVOKE_APP_KEY : undefined;
  if (method === "PUT" || method === "DELETE") return section ? CHANGE_APP_SECTION : CHANGE_APP_DEFINITION;
  if (!section && id === "import" && method === "POST") return IMPORT_APP_DEFINITION;
  return undefined;
}
function read(store: Store, section: boolean, id?: string, keys?: string, keyId?: string): Reply {
  if (section) {
    const rows = store.listSections().map(sectionView);
    return id === undefined ? [200, { sections: rows }] : found(rows.find(row => row.sectionId === id));
  }
  if (id === undefined) return [200, { apps: [...new Set(store.listDefinitions().map(row => row.appId))].map(appId => readAppDefinition(store, appId)) }];
  if (keys === undefined) return found(readAppDefinition(store, id));
  if (store.getDefinition(id) === null) return notFound;
  const rows = store.listKeys(id);
  return keyId === undefined ? [200, { keys: rows }] : found(rows.find(row => row.keyId === keyId));
}
function write(store: Store, section: boolean, id: string, keyId: string | undefined,
  action: string, method: string | undefined, body: unknown): Reply {
  const now = new Date(), at = now.toISOString();
  if (section) {
    if (method === "DELETE") return changed(store.deleteSection(id));
    const parsed = APP_SETTINGS_SCHEMAS.section.safeParse(body);
    if (!parsed.success) return invalid;
    const { name, allowedPrefixes, includedPaths, excludedPrefixes } = parsed.data;
    store.putSection({ sectionId: id, name, allowedPrefixesJson: JSON.stringify(allowedPrefixes), includedPathsJson: JSON.stringify(includedPaths),
      excludedPrefixesJson: JSON.stringify(excludedPrefixes), createdAt: at, updatedAt: at });
    return changed(true);
  }
  if (action === REVOKE_APP_KEY) return keyId === undefined ? notFound : changed(store.revokeKey(id, keyId, at));
  if (action === MINT_APP_KEY) {
    const parsed = APP_SETTINGS_SCHEMAS.key.safeParse(body);
    if (!parsed.success || (parsed.data.expiresAt !== undefined && Date.parse(parsed.data.expiresAt) <= now.getTime())) return invalid;
    const key = mintAppKey(store, id, parsed.data.label, now, parsed.data.expiresAt === undefined ? undefined : new Date(parsed.data.expiresAt));
    return key === null ? notFound : [201, key, true];
  }
  if (method === "DELETE") return changed(store.deleteApp(id, at));
  const parsed = schemas.appDefinition.safeParse(body);
  if (!parsed.success || !resourceId.test(parsed.data.appId) ||
    (action !== IMPORT_APP_DEFINITION && parsed.data.appId !== id)) return invalid;
  const { appId, definitionVersion, corpusGrants } = parsed.data;
  const current = store.getDefinition(appId);
  const previous = readAppDefinition(store, appId);
  const narrows = previous?.corpusGrants.some(old => !corpusGrants.some(grant => old.sectionId === grant.sectionId)) === true;
  const ok = store.addDefinition({ appId, definitionVersion, grantVersion: (current?.grantVersion ?? 1) + Number(narrows),
    definitionJson: JSON.stringify(parsed.data), createdAt: current?.createdAt ?? at, updatedAt: at }, narrows, current?.definitionVersion);
  return ok ? changed(true) : [409, { error: "Definition version conflict" }];
}
