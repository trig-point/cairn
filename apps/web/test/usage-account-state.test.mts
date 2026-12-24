import assert from "node:assert/strict";
import test, { before } from "node:test";
import type { ProviderAccountsResult } from "@cairn/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium } from "playwright";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import type { ProviderSettingsSection } from "../src/features/settings/providers/ProviderSettingsSection.tsx";
import type { UsageReading } from "../src/features/transport/index.ts";
import type { AccountRow } from "../src/features/usage/index.tsx";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let Row: typeof AccountRow;
let Section: typeof ProviderSettingsSection;
before(async () => {
  const [usagePage, settings] = await loadWebSsrModules([
    "/src/features/usage/index.tsx", "/src/features/settings/providers/ProviderSettingsSection.tsx",
  ]);
  ({ AccountRow: Row } = usagePage as { AccountRow: typeof AccountRow });
  ({ ProviderSettingsSection: Section } = settings as { ProviderSettingsSection: typeof ProviderSettingsSection });
});

void test("the Usage page names each account state under the label and nothing for an active one", () => {
  const observedAt = "2026-11-22T06:00:00.000Z";
  const window = { status: "unavailable" } as const;
  for (const [accountState, line] of [
    ["active", undefined], ["sign-in-required", "Needs sign-in"], ["refused", "Access refused"],
    ["off", "Turned off"], ["unknown", "State unknown"],
  ] as const) {
    const markup = renderToStaticMarkup(createElement(Row, { account: {
      provider: "claude", displayLabel: "Work", observedAt, accountState, fiveHour: window, weekly: window } }));
    const lines = [...markup.matchAll(/<\/h3>(?:<p[^>]*>([^<]*)<\/p>)?<\/div>/gu)].map((match) => match[1]);
    assert.deepEqual(lines, [line], accountState);
  }
});

const observedAt = "2026-11-22T06:00:00.000Z";
const weekly = { status: "unavailable" } as const;
const account = (displayLabel: string, accountState: "active" | "refused") => ({
  provider: "claude" as const, displayLabel, observedAt, accountState, fiveHour: weekly, weekly });

function settingsMarkup(reading: UsageReading, codexList?: ProviderAccountsResult, client = new QueryClient(), accessSession = true): string {
  if (codexList !== undefined) client.setQueryData(["settings", "provider-accounts", "codex"], codexList);
  client.setQueryData(["settings", "providers"], { claude: "cli", codex: "cli", muse: "cli", antigravity: "cli" });
  const usage = { read: () => reading, subscribe: () => () => undefined, activate: () => () => undefined, refresh: () => undefined };
  return renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(Section, { accessToken: undefined, accessSession, usage, fleetLive: true })));
}
const providerRows = (markup: string): string[] => markup.split("<li class=\"grid gap-2 border-t").slice(1);

void test("the Claude row in Settings lists its accounts with their states", () => {
  const rows = providerRows(settingsMarkup({ kind: "ready", providers: {
    claude: { status: "fresh", observedAt, accounts: [account("Work", "active"), account("Home", "refused")] },
    codex: { status: "unconfigured" },
  } }));
  assert.match(rows[0] ?? "", /aria-label="Claude accounts".*>Work<\/h3><\/div>.*>Home<\/h3><p[^>]*>Access refused</su);
  assert.doesNotMatch(rows.slice(2).join(""), /accounts|Usage not configured/u, "Muse and Antigravity have no list");
});

void test("a Settings row for an unread provider shows its reason and not an empty list", () => {
  const rows = providerRows(settingsMarkup({ kind: "ready", providers: {
    claude: { status: "unavailable", reason: "waiting-for-observation", lastObservedAt: null },
    codex: { status: "unconfigured" },
  } }));
  assert.match(rows[0] ?? "", /Waiting for usage/u);
  assert.match(rows[1] ?? "", />Usage not configured</u);
  assert.doesNotMatch(rows.join(""), /No accounts|<ul/u);
});

void test("Settings keeps the CLI and API choice and says once that usage is missing", () => {
  for (const [kind, line] of [
    ["loading", "Loading usage"], ["disconnected", "Loading usage"],
    ["denied", "Usage access denied"], ["unavailable", "Usage unavailable"],
  ] as const) {
    const markup = settingsMarkup({ kind });
    assert.equal(markup.split(`>${line}<`).length - 1, 1, kind);
    assert.equal(markup.match(/<select/gu)?.length, 4, kind);
  }
});

void test("the Codex row in Settings lists codex-lb's own accounts and numbers the ones that look alike", () => {
  const live = (displayLabel: string | null, handle: string) =>
    ({ handle, accountState: "active", displayLabel, fiveHour: weekly, weekly }) as const;
  const rows = providerRows(settingsMarkup({ kind: "ready", providers: {
    claude: { status: "unconfigured" }, codex: { status: "unconfigured" },
  } }, { status: "available", observedAt, accounts: [live("Work", "aaaa1"), live("Work", "bbbb1"), live(null, "cccc1"), live("Unnamed account dddd", "eeee1"), live(null, "dddd1")] }));
  assert.match(rows[1] ?? "", />Work \(aaaa\)<.*>Work \(bbbb\)<.*>Unnamed account cccc<.*>Unnamed account dddd<.*>Unnamed account dddd1</su);
  assert.doesNotMatch(rows[1] ?? "", /Usage not configured|Live list unavailable/u);
});

void test("a Codex list that cannot be read says why and keeps the Usage rows", () => {
  const rows = providerRows(settingsMarkup({ kind: "ready", providers: {
    claude: { status: "unconfigured" },
    codex: { status: "fresh", observedAt, accounts: [{ ...account("Work", "active"), provider: "codex" }] },
  } }, { status: "unavailable", reason: "authentication-failed" }));
  assert.match(rows[1] ?? "", /Live list unavailable: login refused<.*>Work</su);
});

void test("a window whose reset has passed is marked stale in the live Codex list", () => {
  const past = { status: "available", percentUsed: 40, resetAt: "2000-01-01T00:00:00.000Z", measuredAt: null } as const;
  const rows = providerRows(settingsMarkup({ kind: "ready", providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } },
    { status: "available", observedAt, accounts: [{ handle: "a", accountState: "active", displayLabel: "Work", fiveHour: past, weekly: { status: "unavailable" } }] }));
  assert.match(rows[1] ?? "", />Stale</u);
});

void test("a host without an Access session does not ask for the Codex list", () => {
  const reading = { kind: "ready", providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } } as const;
  for (const accessSession of [true, false]) {
    const client = new QueryClient();
    const rows = providerRows(settingsMarkup(reading, undefined, client, accessSession));
    const query = client.getQueryCache().find({ queryKey: ["settings", "provider-accounts", "codex"] });
    assert.equal((query?.options as { enabled?: boolean } | undefined)?.enabled, accessSession);
    assert.doesNotMatch(rows[1] ?? "", /Live list unavailable/u);
  }
});

void test("Remove asks first and shows the list read back", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const window = { status: "unavailable" } as const;
  const row = (handle: string) => ({ handle: handle.repeat(43), accountState: "active", displayLabel: null, fiveHour: window, weekly: window });
  const stored = [row("a"), row("b")].map((entry, index) => index === 0 ? entry : { ...entry, handle: `aaaa${"b".repeat(39)}` });
  const sent: unknown[] = [];
  await page.route("**/settings/provider-accounts", (route) => {
    const request = route.request().postDataJSON() as { op: string; handle?: string };
    if (request.op === "list") return route.fulfill({ json: { status: "available", observedAt, accounts: stored } });
    sent.push(request);
    stored.splice(stored.findIndex((account) => account.handle === request.handle), 1);
    return route.fulfill({ json: { status: "done" } });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountCodexAccounts(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountCodexAccounts(container);
  }, sharedWebTestServerUrl());

  // The two handles start alike, so each row carries one more character.
  const second = page.getByRole("listitem").filter({ hasText: "Unnamed account aaaab" });
  await second.getByRole("button", { name: "Remove" }).click();
  await page.getByText("Remove Unnamed account aaaab?").waitFor();
  assert.deepEqual(sent, [], "asking sends nothing");
  await page.context().setOffline(true);
  // Two clicks before the page can redraw.
  await page.getByRole("button", { name: "Confirm removal" }).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  // Offline, the change still ends now: nothing is held back to be sent later.
  await page.getByText(/^(?:Removed|Not confirmed)$/u).waitFor();
  await page.context().setOffline(false);
  await second.waitFor({ state: "detached" });
  assert.deepEqual(sent, [{ balancer: "codex", op: "remove", handle: `aaaa${"b".repeat(39)}` }]);
  await page.getByText("Unnamed account aaaaa", { exact: true }).waitFor();
});

void test("saving an unchanged name sends nothing and closes the editor", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const window = { status: "unavailable" } as const;
  const stored = [{ handle: "a".repeat(43), accountState: "active", displayLabel: "Work", fiveHour: window, weekly: window }];
  const sent: unknown[] = [];
  await page.route("**/settings/provider-accounts", (route) => {
    const request = route.request().postDataJSON() as { op: string };
    if (request.op === "list") return route.fulfill({ json: { status: "available", observedAt, accounts: stored } });
    sent.push(request);
    return route.fulfill({ json: { status: "done" } });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountCodexAccounts(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountCodexAccounts(container);
  }, sharedWebTestServerUrl());
  await page.getByRole("button", { name: "Rename" }).click();
  await page.getByRole("textbox", { name: "New name for Work" }).fill("  Work  ");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("textbox").waitFor({ state: "detached" });
  assert.deepEqual(sent, []);
});

void test("Settings lists endpoints, shows the key command and says when an endpoint changed", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const endpoint = { name: "local", baseUrl: "http://127.0.0.1:1234/v1", models: ["model-a"], enabled: true, revision: "a".repeat(43) };
  let stored = [endpoint];
  const sent: unknown[] = [];
  await page.route("**/settings/provider-endpoints", (route) => {
    const request = route.request().postDataJSON() as { op: string };
    if (request.op === "list") return route.fulfill({ json: { status: "available", endpoints: stored } });
    sent.push(request);
    stored = [{ ...endpoint, models: ["model-b"], revision: "b".repeat(43) }];
    return route.fulfill({ json: { status: "changed" } });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountGatewayEndpoints(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountGatewayEndpoints(container);
  }, sharedWebTestServerUrl());
  await page.getByText("cairn model-gateway endpoint key <name>").waitFor();
  await page.getByRole("button", { name: "Rename" }).click();
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("textbox").waitFor({ state: "detached" });
  assert.deepEqual(sent, [], "an unchanged name sends nothing");
  // Two clicks before the page can redraw.
  await page.getByRole("button", { name: "Turn off" }).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await page.getByText("Not saved. Check the list, then try again").waitFor();
  await page.getByText("model-b").waitFor();
  assert.deepEqual(sent, [{ balancer: "endpoints", op: "off", name: "local", revision: "a".repeat(43) }]);
});

void test("a gateway without endpoints shows no Endpoints section", () => {
  const client = new QueryClient();
  client.setQueryData(["settings", "provider-endpoints"], { status: "unavailable", reason: "not-configured" });
  const reading = { kind: "ready", providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } } as const;
  assert.doesNotMatch(settingsMarkup(reading, undefined, client), /endpoint/iu);
  client.setQueryData(["settings", "provider-endpoints"], { status: "available", endpoints: [] });
  assert.match(settingsMarkup(reading, undefined, client), /No endpoints/u);
});
