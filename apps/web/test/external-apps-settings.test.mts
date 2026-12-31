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
  appId: string; name: string; definitionVersion: number; sourceHash?: string; model: string; effort: string;
  corpusGrants: { sectionId: string }[]; tools: unknown[];
};
type KeyRow = { keyId: string; appId: string; label: string; createdAt: string; revokedAt: string | null; expiresAt: string | null };
type ConversationRow = { appId: string; appUserId: string; conversationId: string; workerNodeId: string; activeTurnId: string | null; updatedAt: string };
type StubState = { writes: { method: string; path: string; body: unknown }[]; sections: SectionRow[]; apps: AppRow[]; keys: KeyRow[]; conversations: ConversationRow[] };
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
    if (keyId === undefined && method === "POST") { const label = (body as { label: string }).label; state.keys.push({ keyId: "key-2", appId: "nowapp", label, createdAt: "2026-01-03T00:00:00.000Z", revokedAt: null, expiresAt: null }); return true; }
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
async function serveAppSurface(route: Route, state: StubState): Promise<void> {
  const request = route.request();
  const path = new URL(request.url()).pathname.slice(BASE.length);
  const method = request.method();
  const body: unknown = method === "GET" || request.postData() === null ? null : request.postDataJSON() as unknown;
  if (method !== "GET") state.writes.push({ method, path, body });
  if (method === "GET" && path === "/sections") return reply(route, 200, { sections: state.sections });
  if (method === "GET" && path === "/apps") return reply(route, 200, { apps: state.apps });
  if (method === "GET" && path === "/conversations") return reply(route, 200, { conversations: state.conversations });
  if (method === "GET" && path === "/apps/nowapp/keys") return reply(route, 200, { keys: state.keys });
  if (method === "POST" && path === "/apps/nowapp/keys") {
    const label = (body as { label: string }).label;
    return reply(route, 201, { keyId: "key-2", token: TOKEN, appId: "nowapp", label, createdAt: "2026-01-03T00:00:00.000Z", expiresAt: null });
  }
  if (handleSections(path, method, body, state)) return reply(route, 200, { saved: true });
  if (handleApps(path, method, body, state)) return reply(route, 200, { saved: true });
  if (handleConversations(path, method, body, state)) {
    return reply(route, 200, path === "/conversations/purge" ? { deleted: 1 } : { stopped: true });
  }
  return reply(route, 404, { error: "Not found" });
}
async function open(context: TestContext) {
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const tab = await browser.newPage();
  const state: StubState = {
    writes: [],
    sections: [{ sectionId: "docs-sec", name: "Docs", allowedPrefixes: ["docs"], includedPaths: ["docs/index.md"], excludedPrefixes: ["docs/private"] }],
    apps: [{ appId: "nowapp", name: "Now App", definitionVersion: 3, sourceHash: "abc123", model: "claude-sonnet", effort: "high", corpusGrants: [{ sectionId: "docs-sec" }], tools: [{}, {}] }],
    keys: [{ keyId: "key-1", appId: "nowapp", label: "production", createdAt: "2026-01-01T00:00:00.000Z", revokedAt: null, expiresAt: null }],
    conversations: [{ appId: "nowapp", appUserId: "user-1", conversationId: "conv-1", workerNodeId: "node-1", activeTurnId: "turn-1", updatedAt: "2026-01-02T00:00:00.000Z" }],
  };
  await tab.routeWebSocket(/./u, () => undefined);
  await tab.route(`${ORIGIN}/**`, (route) => servePage(route, new URL(route.request().url()).pathname));
  await tab.route(`${ORIGIN}${BASE}/**`, (route) => serveAppSurface(route, state));
  await tab.route(ORIGIN + PERSON_CHECK_PATH, (route) => route.fulfill({ json: { outcome: "not-local" } }));
  await tab.goto(`${ORIGIN}/settings`);
  const section = tab.locator("#external-apps");
  await section.getByRole("heading", { name: "External Apps" }).waitFor();
  return { tab, section, writes: state.writes };
}
void test("External Apps renders sections, definitions, keys, and conversations with disclosures", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, writes } = await open(context);
  await section.getByText("Docs", { exact: true }).waitFor();
  await section.getByText("docs-sec", { exact: true }).waitFor();
  await section.getByText(/corpus\.protectedPrefixes.*always override/u).waitFor();
  await section.getByText("Now App", { exact: true }).waitFor();
  await section.getByText("Definition version 3", { exact: true }).waitFor();
  await section.getByText(/Source hash abc123/u).waitFor();
  await section.getByText(/Claude session transcripts stay in owner-only folders/u).waitFor();
  await section.getByText("production", { exact: true }).waitFor();
  await section.getByText("conv-1", { exact: true }).waitFor();
  await section.getByText(/user-1/u).waitFor();
  assert.deepEqual(writes, []);
});
void test("section save and delete and definition import call the exact app-surface endpoints", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, writes } = await open(context);
  const form = section.getByRole("form", { name: "Save corpus section" });
  await form.getByLabel("Section ID").fill("newsec");
  await form.getByLabel("Name").fill("New Section");
  await form.getByLabel("Allowed prefixes").fill("guides");
  await form.getByRole("button", { name: "Save section" }).click();
  await section.getByText("Section saved", { exact: true }).waitFor();
  await section.getByText("New Section", { exact: true }).waitFor();
  const imported = {
    appId: "importedapp", name: "Imported App", definitionVersion: 1, model: "claude-sonnet", effort: "low",
    systemPrompt: "", tools: [], corpusGrants: [{ sectionId: "newsec" }],
    limits: { maxToolCalls: 1, turnTimeoutMs: 1, questionTimeoutMs: 1, idleStopMs: 1, maxConcurrentTurns: 1, maxBodyBytes: 1, maxContextNoteBytes: 1 },
  };
  const importForm = section.getByRole("form", { name: "Import app definition" });
  await importForm.getByLabel("App definition JSON").fill(JSON.stringify(imported));
  await importForm.getByRole("button", { name: "Import app definition" }).click();
  await section.getByText("App definition imported", { exact: true }).waitFor();
  await section.getByText("Imported App", { exact: true }).waitFor();
  await section.getByRole("button", { name: "Delete section docs-sec" }).click();
  await section.getByText("Section deleted", { exact: true }).waitFor();
  assert.equal(await section.getByText("Docs", { exact: true }).count(), 0);
  assert.deepEqual(writes, [
    { method: "PUT", path: "/sections/newsec", body: { name: "New Section", allowedPrefixes: ["guides"], includedPaths: [], excludedPrefixes: [] } },
    { method: "POST", path: "/apps/import", body: imported },
    { method: "DELETE", path: "/sections/docs-sec", body: null },
  ]);
});
void test("key mint modal shows the token once with both warnings and clears it on close", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, writes } = await open(context);
  await section.getByText("production", { exact: true }).waitFor();
  await section.getByRole("button", { name: "Mint key", exact: true }).click();
  const mintForm = section.getByRole("form", { name: "Mint app key" });
  await mintForm.getByLabel("Key label").fill("laptop");
  await mintForm.getByRole("button", { name: "Mint key", exact: true }).click();
  const dialog = section.getByRole("dialog", { name: "New app key" });
  await dialog.waitFor();
  const tokenBox = dialog.getByLabel("New app key token");
  assert.equal(await tokenBox.count(), 1);
  assert.equal(await tokenBox.inputValue(), TOKEN);
  await dialog.getByText(/only into trusted server-side app settings/u).waitFor();
  await dialog.getByText(/Never put it in browser or client code/u).waitFor();
  await dialog.getByText(/cannot be shown again/u).waitFor();
  await dialog.getByText(/X-Harborwall-App-User-Id is not proof/u).waitFor();
  await dialog.getByText(/never from browser input/u).waitFor();
  await dialog.getByText(/leaked app key exposes every user/u).waitFor();
  await dialog.getByRole("button", { name: "Copy key" }).click();
  await dialog.getByRole("button", { name: "Close" }).click();
  assert.equal(await section.getByRole("dialog").count(), 0);
  assert.equal(await section.getByText(TOKEN, { exact: true }).count(), 0);
  assert.equal(await section.locator(`textarea[value="${TOKEN}"]`).count(), 0);
  assert.deepEqual(writes, [{ method: "POST", path: "/apps/nowapp/keys", body: { label: "laptop" } }]);
});
void test("key revoke, conversation stop, and purge call the exact endpoints and refresh", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const { section, writes } = await open(context);
  await section.getByText("production", { exact: true }).waitFor();
  await section.getByRole("button", { name: "Revoke key production" }).click();
  await section.getByText(/Revoked/u).waitFor();
  assert.equal(await section.getByRole("button", { name: "Revoke key production" }).count(), 0);
  await section.getByRole("button", { name: "Stop conversation conv-1" }).click();
  await section.getByText("Conversation stopped", { exact: true }).waitFor();
  const purgeForm = section.getByRole("form", { name: "Purge conversations" });
  await purgeForm.getByLabel("App ID").fill("nowapp");
  await purgeForm.getByRole("button", { name: "Purge conversations" }).click();
  await section.getByText("Conversations purged", { exact: true }).waitFor();
  await section.getByText("No active conversations", { exact: true }).waitFor();
  assert.deepEqual(writes.slice(0, 3), [
    { method: "DELETE", path: "/apps/nowapp/keys/key-1", body: null },
    { method: "POST", path: "/conversations/conv-1/stop", body: null },
    { method: "POST", path: "/conversations/purge", body: { appId: "nowapp" } },
  ]);
});
