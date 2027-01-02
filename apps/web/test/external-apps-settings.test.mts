import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { readFile } from "node:fs/promises";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { PERSON_CHECK_PATH } from "@cairn/contract";
import { WEB_CONTENT_SECURITY_POLICY, WEB_REFERRER_POLICY } from "@cairn/contract/web-content-policy";
import { chromium, type Route } from "playwright";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
const ORIGIN = `https://${["cairn", "test"].join(".")}`;
const BASE = "/api/settings/app-surface";
const dist = fileURLToPath(new URL("../dist/", import.meta.url));
const TYPES = new Map([[".js", "text/javascript"], [".css", "text/css"], [".svg", "image/svg+xml"], [".png", "image/png"]]);
const TOKEN = "hwapp_v1_" + "testsecret123";
type SectionRow = { sectionId: string; name: string; allowedPrefixes: string[]; includedPaths: string[]; excludedPrefixes: string[] };
type AppRow = {
  appId: string; name: string; kind: string; definitionVersion: number; sourceHash?: string; model: string; effort: string; systemPrompt: string;
  corpusGrants: { sectionId: string; access: string }[]; tools: unknown[]; limits: Record<string, number>; images?: unknown;
};
type Faults = { getStatus?: Record<string, number>; writeStatus?: number | undefined; mintBody?: object | undefined; personMessage?: string | undefined; malformedGet?: string | undefined; mintNull?: boolean; nestedError?: boolean; purgeBad?: boolean; keysHang?: boolean; nullRow?: string | undefined };
type KeyRow = { keyId: string; appId: string; label: string; createdAt: string; revokedAt: string | null; expiresAt: string | null };
type ConversationRow = { appId: string; appUserId: string; conversationId: string; workerNodeId: string; activeTurnId: string | null; updatedAt: string };
type StubState = { writes: { method: string; path: string; body: unknown }[]; faults: Faults; personChecks: number; sections: SectionRow[]; apps: AppRow[]; keys: KeyRow[]; conversations: ConversationRow[] };
async function servePage(route: Route, path: string): Promise<void> {
  if (extname(path) !== "") {
    return route.fulfill({ contentType: TYPES.get(extname(path)) ?? "application/octet-stream", body: await readFile(join(dist, path)) });
  }
  return route.fulfill({
    contentType: "text/html",
    headers: { "content-security-policy": WEB_CONTENT_SECURITY_POLICY, "referrer-policy": WEB_REFERRER_POLICY },
    body: await readFile(join(dist, "index.html")),
  });
}
function reply(route: Route, status: number, body: object): Promise<void> {
  return route.fulfill({ status, contentType: "application/json", body: JSON.stringify(body) });
}
function handleSections(path: string, method: string, body: unknown, state: StubState): boolean {
  if (path === "/sections" && method === "GET") return true;
  const match = /^\/sections\/([^/]+)$/u.exec(path);
  const sectionId = match?.[1];
  if (sectionId === undefined) return false;
  const at = state.sections.findIndex((row) => row.sectionId === sectionId);
  if (method === "PUT") { const saved = { sectionId, ...(body as Omit<SectionRow, "sectionId">) }; if (at >= 0) state.sections[at] = saved; else state.sections.push(saved); return true; }
  if (method === "DELETE" && at >= 0) state.sections.splice(at, 1);
  if (method === "DELETE") return true;
  return false;
}
function handleApps(path: string, method: string, body: unknown, state: StubState): boolean {
  if (path === "/apps/import" && method === "POST") { state.apps.push(body as AppRow); return true; }
  const keysMatch = /^\/apps\/([^/]+)\/keys(?:\/([^/]+))?$/u.exec(path);
  if (keysMatch?.[1] === "nowapp") {
    const keyId = keysMatch[2];
    if (keyId !== undefined && method === "DELETE") { const row = state.keys.find((key) => key.keyId === keyId); if (row !== undefined) row.revokedAt = "2026-01-04T00:00:00.000Z"; return true; }
    return false;
  }
  const appMatch = /^\/apps\/([^/]+)$/u.exec(path);
  const appId = appMatch?.[1];
  if (appId !== undefined && method === "DELETE") {
    const at = state.apps.findIndex((row) => row.appId === appId);
    if (at >= 0) state.apps.splice(at, 1);
    return true;
  }
  return false;
}
function handleConversations(path: string, method: string, body: unknown, state: StubState): boolean {
  if (path === "/conversations/purge" && method === "POST") {
    const target = body as { appId: string; appUserId?: string };
    for (let index = state.conversations.length - 1; index >= 0; index -= 1) {
      const row = state.conversations[index]!;
      if (row.appId === target.appId && (target.appUserId === undefined || row.appUserId === target.appUserId)) {
        state.conversations.splice(index, 1);
      }
    }
    return true;
  }
  return /^\/conversations\/([^/]+)\/stop$/u.test(path) && method === "POST";
}
function faultFor(state: StubState, method: string, path: string): readonly [number, object] | undefined { if (method === "GET" && state.faults.malformedGet === path) return [200, { bad: "payload" }]; if (method === "GET" && state.faults.nullRow === path) return [200, path === "/apps" ? { apps: [{ ...state.apps[0]!, corpusGrants: [null] }] } : { sections: [null] }]; const status = method === "GET" ? state.faults.getStatus?.[path] : state.faults.writeStatus; if (status === undefined) return undefined;
  const message = method === "GET" ? "Operator sign-in required" : ({ 400: "Invalid request", 409: "Another app settings change is in progress", 503: "App settings unavailable" } as Record<number, string>)[status] ?? "Request refused"; return [status, state.faults.nestedError === true && method !== "GET" ? { error: { message } } : { error: message }]; }
async function serveAppSurface(route: Route, state: StubState): Promise<void> {
  const request = route.request();
  const path = new URL(request.url()).pathname.slice(BASE.length);
  const method = request.method();
  const body: unknown = method === "GET" || request.postData() === null ? null : request.postDataJSON() as unknown;
  if (method !== "GET") state.writes.push({ method, path, body });
  const fault = faultFor(state, method, path); if (fault !== undefined) return reply(route, fault[0], fault[1]);
  if (method === "GET" && path === "/apps/nowapp/keys" && state.faults.keysHang === true) return new Promise<void>(() => undefined); const listBody = method === "GET" ? ({ "/sections": { sections: state.sections }, "/apps": { apps: state.apps }, "/conversations": { conversations: state.conversations }, "/apps/nowapp/keys": { keys: state.keys } } as Record<string, object>)[path] : undefined; if (listBody !== undefined) return reply(route, 200, listBody);
  if (method === "POST" && path === "/apps/nowapp/keys") {
    const label = (body as { label: string }).label;
    state.keys.push({ keyId: `key-${state.keys.length + 1}`, appId: "nowapp", label, createdAt: "2026-01-03T00:00:00.000Z", revokedAt: null, expiresAt: null });
    if (state.faults.mintNull === true) return route.fulfill({ status: 201, contentType: "text/plain", body: "not json" });
    return reply(route, 201, state.faults.mintBody ?? { keyId: "key-2", key: TOKEN, appId: "nowapp", label, createdAt: "2026-01-03T00:00:00.000Z", expiresAt: null });
  }
  if (handleSections(path, method, body, state)) return reply(route, 200, { saved: true });
  if (handleApps(path, method, body, state)) return reply(route, 200, { saved: true });
  if (handleConversations(path, method, body, state)) {
    return path === "/conversations/purge" && state.faults.purgeBad === true ? route.fulfill({ status: 200, contentType: "text/plain", body: "not json" }) : reply(route, 200, path === "/conversations/purge" ? { deleted: 1 } : { stopped: true });
  }
  return reply(route, 404, { error: "Not found" });
}
async function open(context: TestContext, faults: Faults = {}) {
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const tab = await browser.newPage();
  const state: StubState = {
    writes: [], faults, personChecks: 0,
    sections: [{ sectionId: "docs-sec", name: "Docs", allowedPrefixes: ["docs"], includedPaths: ["docs/index.md"], excludedPrefixes: ["docs/private"] }],
    apps: [{ appId: "nowapp", name: "Now App", kind: "claude", definitionVersion: 3, sourceHash: "abc123", model: "claude-sonnet", effort: "high", systemPrompt: "", corpusGrants: [{ sectionId: "docs-sec", access: "read" }], tools: [{ name: "search", description: "Search", inputSchema: {} }], limits: { maxToolCalls: 5, turnTimeoutMs: 1000, questionTimeoutMs: 1000, idleStopMs: 1000, maxConcurrentTurns: 2, maxBodyBytes: 4096, maxContextNoteBytes: 1024 } }],
    keys: [{ keyId: "key-1", appId: "nowapp", label: "production", createdAt: "2026-01-01T00:00:00.000Z", revokedAt: null, expiresAt: null }],
    conversations: [{ appId: "nowapp", appUserId: "user-1", conversationId: "conv-1", workerNodeId: "node-1", activeTurnId: "turn-1", updatedAt: "2026-01-02T00:00:00.000Z" }],
  };
  await tab.routeWebSocket(/./u, () => undefined);
  await tab.route(`${ORIGIN}/**`, (route) => servePage(route, new URL(route.request().url()).pathname));
  await tab.route(`${ORIGIN}${BASE}/**`, (route) => serveAppSurface(route, state));
  await tab.route(ORIGIN + PERSON_CHECK_PATH, (route) => { state.personChecks += 1; return route.fulfill({ json: state.faults.personMessage === undefined ? { outcome: "not-local" } : { outcome: "local", message: state.faults.personMessage } }); });
  await tab.goto(`${ORIGIN}/settings#external-apps`);
  const section = tab.locator("#external-apps");
  await section.getByRole("heading", { name: "External Apps" }).waitFor();
  const openPane = async (name: string) => { await section.getByRole("tab", { name }).click(); };
  return { tab, section, writes: state.writes, state, personChecks: () => state.personChecks, openPane };
}
void test("External Apps shows photo limits and retention only for opted-in apps", { timeout: WEB_TEST_HANG_CEILING_MS }, async context => {
  const { tab, section, state } = await open(context);
  const app = state.apps[0]!;
  await section.getByText("Now App", { exact: true }).waitFor();
  assert.equal(await section.getByText(/photos|24 hours/iu).count(), 0);
  const images = { maxCount: 2, maxBytes: 1024 * 1024, mediaTypes: ["image/jpeg", "image/png"] };
  app.images = images;
  await tab.reload();
  await section.getByText("Now App", { exact: true }).waitFor();
  const row = section.getByRole("listitem").filter({ hasText: "Now App" });
  assert.ok(await row.getByText("Photos: 2 per turn, 1 MB each, JPEG or PNG, 20 per conversation").isVisible());
  assert.ok(await row.getByText(/owner-only session files on the worker.*deleted.*purged.*about 24 hours/iu).isVisible());
  app.images = { ...images, maxBytes: 4095 };
  await tab.reload();
  await section.getByText("Now App", { exact: true }).waitFor();
  assert.ok(await row.getByText(/3\.9 KB each/u).isVisible());
  app.images = { ...images, maxCount: 0 };
  await tab.reload();
  const failure = section.getByText(/Could not load app definitions: Unexpected response format/u);
  await failure.or(section.getByText("Now App", { exact: true })).waitFor();
  assert.ok(await failure.isVisible());
});
void test("External Apps renders sections, definitions, keys, and conversations with disclosures", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, writes, openPane } = await open(context);
  assert.equal(await section.getByRole("form", { name: "Import app definition" }).count(), 0);
  await openPane("Corpus Sections"); await section.getByText("Docs", { exact: true }).waitFor(); await section.getByText("docs-sec", { exact: true }).waitFor();
  assert.equal(await section.getByRole("form", { name: "Save corpus section" }).count(), 0);
  await section.getByText(/corpus\.protectedPrefixes.*always override/u).waitFor(); await openPane("Apps & Keys"); await section.getByText("Now App", { exact: true }).waitFor();
  await section.getByText("Definition version 3", { exact: true }).waitFor(); await section.getByText(/Source hash abc123/u).waitFor();
  await section.getByText(/Claude session transcripts stay in owner-only folders/u).waitFor(); await section.getByText("production", { exact: true }).waitFor();
  await openPane("Conversations"); await section.getByText("conv-1", { exact: true }).waitFor(); await section.getByText(/user-1/u).waitFor();
  assert.equal(await section.getByRole("form", { name: "Purge conversations" }).count(), 0);
  await openPane("Apps & Keys"); await section.getByRole("group", { name: "Keys for nowapp" }).waitFor(); await section.getByRole("button", { name: /Revoke key production key-1/u }).waitFor();
  assert.deepEqual(writes, []);
});
void test("section save and delete and definition import call the exact app-surface endpoints", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, writes, openPane } = await open(context);
  await openPane("Corpus Sections"); await section.getByRole("button", { name: "Grant section" }).click();
  const form = section.getByRole("form", { name: "Save corpus section" }); await form.getByLabel("Section ID").fill("newsec");
  await form.getByLabel("Name").fill("New Section"); await form.getByLabel("Allowed prefixes").fill("guides");
  await form.getByRole("button", { name: "Save section" }).click(); await section.getByText("Section saved", { exact: true }).waitFor();
  await section.getByText("New Section", { exact: true }).waitFor();
  const imported = {
    appId: "importedapp", name: "Imported App", kind: "claude", definitionVersion: 1, model: "claude-sonnet", effort: "low",
    systemPrompt: "", tools: [], corpusGrants: [{ sectionId: "newsec", access: "read" }],
    limits: { maxToolCalls: 1, turnTimeoutMs: 1, questionTimeoutMs: 1, idleStopMs: 1, maxConcurrentTurns: 1, maxBodyBytes: 1, maxContextNoteBytes: 1 },
  };
  await openPane("Apps & Keys"); await section.getByRole("button", { name: "Add app" }).click();
  const importForm = section.getByRole("form", { name: "Import app definition" });
  await importForm.getByLabel("App definition JSON").fill(JSON.stringify(imported));
  await importForm.getByRole("button", { name: "Import app definition" }).click();
  await section.getByText("App definition imported", { exact: true }).waitFor();
  await section.getByText("Imported App", { exact: true }).waitFor();
  await openPane("Corpus Sections"); await section.getByRole("button", { name: "Delete section docs-sec" }).click();
  await section.getByText(/purges conversations whose app grant included this section/u).waitFor();
  await section.getByRole("button", { name: "Confirm delete section docs-sec" }).click();
  await section.getByText("Section deleted", { exact: true }).waitFor();
  assert.equal(await section.getByText("Docs", { exact: true }).count(), 0);
  await openPane("Apps & Keys"); await section.getByRole("button", { name: "Mint key for nowapp" }).click(); await section.getByRole("button", { name: "Delete app nowapp" }).click();
  await section.getByText(/revokes its keys and purges its conversations/u).waitFor();
  await section.getByRole("button", { name: "Confirm delete app nowapp" }).click();
  await section.getByText("App definition deleted", { exact: true }).waitFor();
  assert.equal(await section.getByRole("form", { name: "Mint app key" }).count(), 0);
  assert.deepEqual(writes, [
    { method: "PUT", path: "/sections/newsec", body: { name: "New Section", allowedPrefixes: ["guides"], includedPaths: [], excludedPrefixes: [] } },
    { method: "POST", path: "/apps/import", body: imported },
    { method: "DELETE", path: "/sections/docs-sec", body: null }, { method: "DELETE", path: "/apps/nowapp", body: null },
  ]);
});
void test("key mint modal shows the token once with both warnings and clears it on close", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, tab, writes, state } = await open(context);
  await section.getByText("production", { exact: true }).waitFor(); state.faults.keysHang = true; await section.getByRole("button", { name: "Mint key for nowapp" }).click();
  const mintForm = section.getByRole("form", { name: "Mint app key" }); await mintForm.getByLabel("Key label").fill("laptop");
  await mintForm.getByRole("button", { name: "Mint key", exact: true }).click(); const dialog = tab.getByRole("dialog", { name: "New app key" });
  await dialog.waitFor(); const tokenBox = dialog.getByLabel("New app key token");
  assert.equal(await tokenBox.count(), 1); assert.equal(await tokenBox.inputValue(), TOKEN);
  await dialog.getByText(/only into trusted server-side app settings/u).waitFor(); await dialog.getByText(/Never put it in browser or client code/u).waitFor();
  await dialog.getByText(/cannot be shown again/u).waitFor(); await dialog.getByText(/X-Harborwall-App-User-Id is not proof/u).waitFor();
  await dialog.getByText(/never from browser input/u).waitFor(); await dialog.getByText(/leaked app key exposes every user/u).waitFor();
  await dialog.getByRole("button", { name: "Copy key" }).click();
  await dialog.getByText(/Copied|Copy failed/u).waitFor();
  await dialog.getByRole("button", { name: "Close" }).click();
  assert.equal(await tab.getByRole("dialog").count(), 0);
  assert.equal(await tab.locator("#external-apps").getByText(TOKEN, { exact: true }).count(), 0);
  assert.equal(await dialog.getByLabel("New app key token").count(), 0);
  assert.deepEqual(writes, [{ method: "POST", path: "/apps/nowapp/keys", body: { label: "laptop" } }]);
});
void test("key revoke, conversation stop, and purge call the exact endpoints and refresh", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, tab, writes, state, openPane } = await open(context);
  await section.getByText("production", { exact: true }).waitFor();
  const conversationGets: string[] = []; tab.on("request", (request) => { if (request.method() === "GET" && request.url().includes("/conversations")) conversationGets.push(request.url()); });
  await section.getByRole("button", { name: "Revoke key production" }).click();
  await section.getByText(/stops active turns using this key/u).waitFor(); assert.equal(await section.getByText(/Revoked/u).count(), 0);
  await section.getByRole("button", { name: "Confirm revoke key production" }).click();
  await section.getByText("Key revoked", { exact: true }).waitFor(); assert.ok(conversationGets.length > 0);
  assert.equal(await section.getByRole("button", { name: "Revoke key production" }).count(), 0);
  await openPane("Conversations"); await section.getByRole("button", { name: "Stop conversation conv-1" }).click(); await section.getByText("Conversation stopped", { exact: true }).waitFor();
  await section.getByRole("button", { name: "Purge conversations" }).click();
  const purgeForm = section.getByRole("form", { name: "Purge conversations" }); state.faults.personMessage = "Confirm on this device";
  await purgeForm.getByLabel("App ID").fill("nowapp"); await purgeForm.getByLabel("App user ID (optional)").fill("user-1");
  await purgeForm.getByRole("button", { name: "Purge conversations" }).click(); await purgeForm.getByText(/only conversations for user user-1 of nowapp/u).waitFor();
  const conversationsBeforePurgeCancel = conversationGets.length; await purgeForm.getByRole("button", { name: "Confirm purge" }).click(); await tab.getByRole("dialog").getByText(/for user user-1 only/u).waitFor();
  await tab.getByRole("button", { name: "Cancel" }).click(); state.faults.personMessage = undefined; await section.getByText("Confirm on this device", { exact: true }).waitFor(); assert.equal(conversationGets.length, conversationsBeforePurgeCancel);
  await purgeForm.getByLabel("App user ID (optional)").fill(""); await purgeForm.getByRole("button", { name: /purge/iu }).click();
  await purgeForm.getByText(/ALL users of nowapp/u).waitFor(); assert.equal(writes.filter((write) => write.path === "/conversations/purge").length, 0);
  assert.equal(await section.getByText("No active conversations", { exact: true }).count(), 0);
  await purgeForm.getByRole("button", { name: "Confirm purge" }).click();
  await section.getByText(/Purged 1 conversations\. Worker transcript cleanup is queued/u).waitFor();
  await section.getByText("No active conversations", { exact: true }).waitFor();
  assert.deepEqual(writes.slice(0, 3), [
    { method: "DELETE", path: "/apps/nowapp/keys/key-1", body: null },
    { method: "POST", path: "/conversations/conv-1/stop", body: null },
    { method: "POST", path: "/conversations/purge", body: { appId: "nowapp" } },
  ]);
  state.faults.purgeBad = true; await purgeForm.getByLabel("App ID").fill("nowapp"); await purgeForm.getByRole("button", { name: /purge conversations/iu }).click();
  await purgeForm.getByText(/ALL users of nowapp/u).waitFor(); await purgeForm.getByRole("button", { name: "Confirm purge" }).click(); await section.getByText(/unexpected format/u).waitFor(); assert.equal(await section.getByText("Purged 0 conversations", { exact: true }).count(), 0);
});
void test("failed loads show an error with Reload instead of empty states", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, state, tab, openPane } = await open(context, { getStatus: { "/sections": 403, "/apps": 503, "/conversations": 503 } });
  await openPane("Corpus Sections"); await section.getByText(/Could not load corpus sections: Operator sign-in required/u).waitFor();
  await openPane("Apps & Keys"); await section.getByText(/Could not load app definitions/u).waitFor();
  await openPane("Conversations"); await section.getByText(/Could not load active conversations/u).waitFor();
  assert.equal(await section.getByText("No corpus sections", { exact: true }).count(), 0); assert.equal(await section.getByText("No app definitions", { exact: true }).count(), 0);
  assert.equal(await section.getByText("No active conversations", { exact: true }).count(), 0); state.faults.getStatus = {};
  await openPane("Corpus Sections"); await section.getByRole("button", { name: "Reload" }).click(); await section.getByText("Docs", { exact: true }).waitFor();
  await openPane("Apps & Keys"); await section.getByRole("button", { name: "Reload" }).click(); await section.getByText("Now App", { exact: true }).waitFor();
  await openPane("Conversations"); await section.getByRole("button", { name: "Reload" }).click(); await section.getByText("conv-1", { exact: true }).waitFor();
  await openPane("Corpus Sections"); await section.getByRole("button", { name: "Grant section" }).click();
  const form = section.getByRole("form", { name: "Save corpus section" }); state.faults.malformedGet = "/sections";
  await form.getByLabel("Section ID").fill("badsec"); await form.getByLabel("Name").fill("Bad Sec"); await form.getByLabel("Allowed prefixes").fill("guides");
  await form.getByRole("button", { name: "Save section" }).click(); await section.getByText(/Could not load corpus sections/u).waitFor();
  assert.equal(await section.getByText("Docs", { exact: true }).count(), 0); assert.equal(await section.getByText("No corpus sections", { exact: true }).count(), 0);
  state.faults.malformedGet = undefined; state.faults.getStatus = { "/sections": 503 };
  await section.getByRole("button", { name: "Grant section" }).click();
  await form.getByLabel("Section ID").fill("errsec"); await form.getByLabel("Name").fill("Err Sec"); await form.getByLabel("Allowed prefixes").fill("guides");
  await form.getByRole("button", { name: "Save section" }).click(); await section.getByText(/Could not load corpus sections: Operator sign-in required/u).waitFor();
  assert.equal(await section.getByText("Docs", { exact: true }).count(), 0);
  state.faults.getStatus = {}; state.faults.nullRow = "/sections"; await section.getByRole("button", { name: "Reload" }).first().click(); await section.getByText(/Could not load corpus sections: Unexpected response format/u).waitFor();
  assert.equal(await section.getByText("No corpus sections", { exact: true }).count(), 0); assert.equal(await section.getByText("Docs", { exact: true }).count(), 0); assert.ok(await section.getByRole("button", { name: "Reload" }).first().isVisible());
  state.faults.nullRow = undefined; await section.getByRole("button", { name: "Reload" }).first().click(); await section.getByText("Docs", { exact: true }).waitFor(); state.faults.nullRow = "/apps"; await tab.reload(); await section.getByText(/Could not load app definitions: Unexpected response format/u).waitFor(); assert.equal(await section.getByText("Now App", { exact: true }).count(), 0); assert.equal(await section.getByText("No app definitions", { exact: true }).count(), 0); assert.ok(await section.getByRole("button", { name: "Reload" }).first().isVisible()); state.faults.nullRow = undefined; await section.getByRole("button", { name: "Reload" }).first().click(); await section.getByText("Now App", { exact: true }).waitFor(); state.conversations[0]!.updatedAt = "bad-date"; await tab.reload(); await section.getByRole("heading", { name: "External Apps" }).waitFor(); await openPane("Conversations"); await section.getByText(/Could not load active conversations: Unexpected response format/u).waitFor(); assert.equal(await section.getByText("conv-1", { exact: true }).count(), 0); assert.equal(await section.getByText("No active conversations", { exact: true }).count(), 0); assert.ok(await section.getByRole("button", { name: "Reload" }).first().isVisible()); state.conversations[0]!.updatedAt = "2026-01-02T00:00:00.000Z"; await section.getByRole("button", { name: "Reload" }).first().click(); await section.getByText("conv-1", { exact: true }).waitFor();
});
void test("write refusals show the server message and a cancelled confirmation keeps its message", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, state, personChecks, openPane } = await open(context, { writeStatus: 400 });
  await openPane("Corpus Sections"); await section.getByRole("button", { name: "Grant section" }).click();
  const form = section.getByRole("form", { name: "Save corpus section" });
  await form.getByLabel("Section ID").fill("newsec"); await form.getByLabel("Name").fill("New Section"); await form.getByLabel("Allowed prefixes").fill("guides");
  for (const [status, message] of [[400, "Invalid request"], [409, "Another app settings change is in progress"], [503, "App settings unavailable"]] as const) { state.faults.writeStatus = status; await form.getByRole("button", { name: "Save section" }).click(); await section.getByText(message, { exact: true }).waitFor(); }
  state.faults.nestedError = true; state.faults.writeStatus = 409; await form.getByRole("button", { name: "Save section" }).click();
  await section.getByText("Another app settings change is in progress", { exact: true }).waitFor(); state.faults.nestedError = false;
  state.faults.writeStatus = undefined; state.faults.personMessage = "Sign in again"; await form.getByRole("button", { name: "Save section" }).click(); await section.getByText("Sign in again", { exact: true }).waitFor();
  assert.equal(personChecks(), 5); assert.deepEqual(state.writes.map((write) => write.path), ["/sections/newsec", "/sections/newsec", "/sections/newsec", "/sections/newsec"]);
});
void test("invalid section IDs and app definitions are refused before person confirmation", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, tab, writes, personChecks, openPane } = await open(context); const consoleText: string[] = []; tab.on("console", (message) => consoleText.push(message.text()));
  await openPane("Corpus Sections"); await section.getByRole("button", { name: "Grant section" }).click();
  const form = section.getByRole("form", { name: "Save corpus section" });
  await form.getByLabel("Section ID").fill("Bad Section!"); await form.getByLabel("Name").fill("Bad"); await form.getByLabel("Allowed prefixes").fill("guides");
  await form.getByRole("button", { name: "Save section" }).click();
  await section.getByText(/Section ID can only use lowercase/u).waitFor();
  await openPane("Apps & Keys"); await section.getByRole("button", { name: "Add app" }).click();
  const importForm = section.getByRole("form", { name: "Import app definition" });
  await importForm.getByLabel("App definition JSON").fill("{not json " + "hwapp_v1_" + "pastedsecret"); await importForm.getByRole("button", { name: "Import app definition" }).click(); await section.getByText("App definition JSON is not valid JSON", { exact: true }).waitFor();
  await importForm.getByLabel("App definition JSON").fill("{}"); await importForm.getByRole("button", { name: "Import app definition" }).click(); await section.getByText(/App definition is not valid\. Check its fields/u).waitFor();
  assert.deepEqual(writes, []); assert.equal(personChecks(), 0); assert.equal(consoleText.some((text) => text.includes("hwapp_v1_" + "pastedsecret")), false);
});
void test("clipboard failure selects the minted key for manual copy", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, tab } = await open(context);
  await section.getByText("production", { exact: true }).waitFor(); await section.getByRole("button", { name: "Mint key for nowapp" }).click();
  const mintForm = section.getByRole("form", { name: "Mint app key" });
  await mintForm.getByLabel("Key label").fill("laptop"); await mintForm.getByRole("button", { name: "Mint key", exact: true }).click();
  const dialog = tab.getByRole("dialog", { name: "New app key" }); await dialog.waitFor();
  await tab.evaluate(() => { Object.defineProperty(navigator, "clipboard", { configurable: true, value: { writeText: () => Promise.reject(new Error("denied")) } }); }); await dialog.getByRole("button", { name: "Copy key" }).click();
  await dialog.getByText(/Copy failed: select and copy manually/u).waitFor();
  assert.equal(await dialog.getByLabel("New app key token").evaluate((box) => (box as HTMLTextAreaElement).selectionEnd > (box as HTMLTextAreaElement).selectionStart), true);
});
void test("a malformed mint response shows no key, and leaving the page clears a shown key", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, tab, state } = await open(context, { mintBody: { keyId: "key-9", appId: "nowapp", label: "laptop", createdAt: "2026-01-03T00:00:00.000Z", expiresAt: null }, getStatus: { "/apps/nowapp/keys": 403 } });
  await section.getByText(/Could not load app keys: Operator sign-in required/u).waitFor(); assert.equal(await section.getByText("No keys", { exact: true }).count(), 0); state.faults.getStatus = {};
  await section.getByRole("button", { name: "Reload" }).click(); await section.getByText("production", { exact: true }).waitFor();
  await section.getByRole("button", { name: "Mint key for nowapp" }).click(); const mintForm = section.getByRole("form", { name: "Mint app key" });
  await mintForm.getByLabel("Key label").fill("laptop"); await mintForm.getByRole("button", { name: "Mint key", exact: true }).click();
  await section.getByText(/unexpected format/u).waitFor(); assert.equal(await tab.getByRole("dialog").count(), 0); state.faults.mintBody = undefined;
  await mintForm.getByRole("button", { name: "Mint key", exact: true }).click();
  await tab.getByRole("dialog", { name: "New app key" }).waitFor();
  await tab.reload();
  await tab.locator("#external-apps").getByRole("heading", { name: "External Apps" }).waitFor();
  assert.equal(await tab.getByRole("dialog").count(), 0);
  state.faults.mintNull = true; await section.getByRole("button", { name: "Mint key for nowapp" }).click();
  const nullForm = section.getByRole("form", { name: "Mint app key" }); await nullForm.getByLabel("Key label").fill("nullkey"); await nullForm.getByRole("button", { name: "Mint key", exact: true }).click();
  await section.getByText(/unexpected format/u).waitFor(); assert.equal(await tab.getByRole("dialog").count(), 0);
  await section.getByText("nullkey", { exact: true }).waitFor();
});
