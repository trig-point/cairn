import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test, { before } from "node:test";
import { BALANCER_PAGES, PERSON_CHECK_PATH, PERSON_CHECK_REFUSED, PROVIDER_KEYS_REASON_TEXT, RESET_NEWS_SOURCES, SAVE_PROVIDER_KEY, type BalancerMachines, type ProviderAccountsResult, type ResetNewsStatus } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser, type Page } from "playwright";
import { closeDashboardPage, openDashboardPage } from "./support/fleet-dashboard-page.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import type { providerKeyNotice } from "../src/features/settings/providers/GeminiKeys.tsx";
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

void test("a Settings row names each account state under the label and nothing for an active one", () => {
  for (const [accountState, line] of [
    ["active", undefined], ["sign-in-required", "Needs sign-in"], ["refused", "Access refused"],
    ["off", "Turned off"], ["unknown", "State unknown"],
  ] as const) {
    const markup = renderToStaticMarkup(createElement(Row, { account: { displayLabel: "Work", accountState } }));
    const lines = [...markup.matchAll(/<\/h3>(?:<p[^>]*>([^<]*)<\/p>)?<\/div>/gu)].map((match) => match[1]);
    assert.deepEqual(lines, [line], accountState);
  }
});

const observedAt = "2026-11-22T06:00:00.000Z";
const weekly = { status: "unavailable" } as const;
const account = (displayLabel: string, accountState: "active" | "refused") => ({
  provider: "claude" as const, displayLabel, observedAt, accountState, fiveHour: weekly, weekly });

function settingsMarkup(reading: UsageReading, codexList?: ProviderAccountsResult, client = new QueryClient(), operator = true): string {
  if (codexList !== undefined) client.setQueryData(["settings", "provider-accounts", "codex"], codexList);
  const usage = { read: () => reading, subscribe: () => () => undefined, activate: () => () => undefined, refresh: () => undefined };
  return renderToStaticMarkup(createElement(QueryClientProvider, { client },
    createElement(Section, { operator, usage, fleetLive: true })));
}
const providerRows = (markup: string): string[] => markup.split("<li class=\"grid gap-2 border-t").slice(1);
const links = (markup: string) => [...markup.matchAll(/<a [^>]*href="([^"]*)"[^>]*>([^<]*)<\/a>/gu)].map((match) => [match[2], match[1]]);
const lines = (row: string) => [...row.matchAll(/<(?:p|div) role="status"[^>]*>([^<]*)/gu)].map((match) => match[1]);
const docs = `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}/blob/main/docs/`;
const claudeSetup = ["Set up shared accounts", `${docs}claude-accounts-in-settings.md#set-up-shared-accounts`];
const codexSetup = ["Set up shared accounts", `${docs}codex-accounts-in-settings.md#set-up-shared-accounts`];
const loginSetup = ["Set up the login", `${docs}codex-accounts-in-settings.md#set-it-up`];
const paidSetup = ["Set up the gateway", `${docs}gemini-keys-in-settings.md#paid-openai-key`];

void test("the Claude row in Settings shows one pool line and no copied account list", () => {
  const rows = providerRows(settingsMarkup({ kind: "ready", providers: {
    claude: { status: "fresh", observedAt, accounts: [account("Work", "active"), account("Home", "refused")] },
    codex: { status: "unconfigured" },
  } }));
  assert.match(rows[0] ?? "", />0 of 1 accounts can take requests, 1 not known</su);
  assert.doesNotMatch(rows[0] ?? "", /aria-label="Claude accounts">|>Work<\/h3>/u);
});

void test("a Settings row for an unread provider shows its reason and not an empty list", () => {
  const rows = providerRows(settingsMarkup({ kind: "ready", providers: {
    claude: { status: "unavailable", reason: "waiting-for-observation", lastObservedAt: null },
    codex: { status: "unconfigured" },
  } }));
  assert.match(rows[0] ?? "", /Reading accounts/u);
  assert.match(rows[1] ?? "", />No shared accounts in use</u);
  assert.doesNotMatch(rows.join(""), /No accounts|<ul/u);
});

void test("Settings offers no CLI or API choice and says once that usage is missing", () => {
  for (const [kind, line] of [
    ["loading", "Loading usage"], ["disconnected", "Loading usage"],
    ["denied", "Usage access denied"], ["unavailable", "Usage unavailable"],
  ] as const) {
    const markup = settingsMarkup({ kind });
    assert.equal(markup.split(`>${line}<`).length - 1, 1, kind);
    assert.equal(providerRows(markup).length, 2, kind);
    assert.doesNotMatch(markup, />(?:CLI|API)<\/option>/u, kind);
  }
});

void test("the Codex row in Settings lists codex-lb's own accounts and numbers the ones that look alike", () => {
  const live = (displayLabel: string | null, handle: string) =>
    ({ handle, accountState: "active", displayLabel }) as const;
  const rows = providerRows(settingsMarkup({ kind: "ready", providers: {
    claude: { status: "unconfigured" }, codex: { status: "unconfigured" },
  } }, { status: "available", observedAt, accounts: [live("Work", "aaaa1"), live("Work", "bbbb1"), live(null, "cccc1"), live("Unnamed account dddd", "eeee1"), live(null, "dddd1")] }));
  assert.match(rows[1] ?? "", />Work \(aaaa\)<.*>Work \(bbbb\)<.*>Unnamed account cccc<.*>Unnamed account dddd<.*>Unnamed account dddd1</su);
  assert.doesNotMatch(rows[1] ?? "", /Account list not set up|Live list unavailable/u);
});

void test("a Codex list that cannot be read says why and shows no copied account rows", () => {
  const rows = providerRows(settingsMarkup({ kind: "ready", providers: {
    claude: { status: "unconfigured" },
    codex: { status: "fresh", observedAt, accounts: [{ ...account("Work", "active"), provider: "codex" }] },
  } }, { status: "unavailable", reason: "authentication-failed" }));
  assert.match(rows[1] ?? "", /Live list unavailable: login refused</u);
  assert.match(rows[1] ?? "", />0 of 1 accounts can take requests, 1 not known</su);
  assert.doesNotMatch(rows[1] ?? "", />Work<\/h3>/u);
  const missing = providerRows(settingsMarkup({ kind: "ready", providers: {
    claude: { status: "unconfigured" }, codex: { status: "unavailable", reason: "read-failed", lastObservedAt: null },
  } }, { status: "unavailable", reason: "login-file-unusable" }));
  assert.match(missing[1] ?? "", /Live list unavailable: no usable codex-lb login</u);
});

void test("a Claude list that cannot be read says why and shows no copied account rows, and a host without one says nothing", () => {
  const reading: UsageReading = { kind: "ready", providers: { codex: { status: "unconfigured" },
    claude: { status: "fresh", observedAt, accounts: [account("Work", "active")] } } };
  const claudeRow = (reason: "read-failed" | "not-configured") => {
    const client = new QueryClient();
    client.setQueryData(["settings", "provider-accounts", "claude"], { status: "unavailable", reason });
    return providerRows(settingsMarkup(reading, undefined, client))[0] ?? "";
  };
  assert.match(claudeRow("read-failed"), /Live list unavailable: read failed</u);
  assert.doesNotMatch(claudeRow("read-failed"), />Work<\/h3>/u);
  assert.doesNotMatch(claudeRow("not-configured"), /Live list unavailable/u);
  assert.match(claudeRow("not-configured"), />0 of 1 accounts can take requests, 1 not known</su);
  assert.doesNotMatch(claudeRow("not-configured"), />Work<\/h3>/u);
});

void test("a Settings row with no account to show says which case applies", () => {
  const waiting = { status: "unavailable", reason: "waiting-for-observation", lastObservedAt: null } as const;
  const unconfigured = { status: "unconfigured" } as const;
  const stale = { status: "unavailable", reason: "stale", lastObservedAt: observedAt } as const;
  const rowsFor = (usage: typeof waiting | typeof unconfigured | typeof stale, list?: ProviderAccountsResult, operator = true) => {
    const client = new QueryClient();
    if (list !== undefined) for (const balancer of ["claude", "codex"]) client.setQueryData(["settings", "provider-accounts", balancer], list);
    return providerRows(settingsMarkup({ kind: "ready", providers: { claude: usage, codex: usage } }, undefined, client, operator)).slice(0, 2);
  };
  const empty: ProviderAccountsResult = { status: "available", observedAt, accounts: [] };
  for (const [usage, list, codexLines, claudeLines] of [
    [waiting, empty, ["Reading accounts", "No accounts"], ["Reading accounts", "No accounts"]],
    [unconfigured, { status: "unavailable", reason: "not-configured" },
      ["No shared accounts in use", "Agents use their machine&#x27;s own sign-in"],
      ["No shared accounts in use", "Agents use their machine&#x27;s own sign-in"]],
    [waiting, undefined, ["Reading accounts"], ["Reading accounts"]],
    [stale, undefined, ["Accounts out of date"], ["Accounts out of date"]],
    [unconfigured, { status: "unavailable", reason: "unreachable" },
      ["No shared accounts in use", "Live list unavailable: gateway machine unreachable"],
      ["No shared accounts in use", "Live list unavailable: gateway machine unreachable"]],
  ] as const) {
    const [claudeRow = "", codexRow = ""] = rowsFor(usage, list);
    assert.deepEqual(lines(claudeRow), claudeLines);
    assert.deepEqual(lines(codexRow), codexLines);
    assert.equal(claudeRow.includes(">Add account<"), list?.status === "available");
  }
  const client = new QueryClient();
  client.setQueryData(["settings", "provider-accounts", "claude"], { status: "unavailable", reason: "not-configured" });
  const listed = providerRows(settingsMarkup({ kind: "ready", providers: {
    claude: { status: "fresh", observedAt, accounts: [account("Work", "active")] }, codex: unconfigured } }, undefined, client))[0] ?? "";
  assert.doesNotMatch(listed, /own sign-in/u);
  assert.doesNotMatch(listed, />Work<\/h3>/u);
  assert.deepEqual(links(listed), []);
  const [bareClaude = "", bareCodex = ""] = rowsFor(unconfigured, { status: "unavailable", reason: "not-configured" });
  assert.deepEqual([links(bareClaude), links(bareCodex)], [[claudeSetup], [codexSetup]]);
  for (const row of rowsFor(waiting, empty)) assert.deepEqual(links(row), []);
  const noLogin = rowsFor(unconfigured, { status: "unavailable", reason: "no-login" })[1] ?? "";
  assert.deepEqual(lines(noLogin), ["No shared accounts in use", "No codex-lb login for Harborwall"]);
  assert.deepEqual(links(noLogin), [loginSetup]);
  for (const row of rowsFor(waiting, undefined, false)) {
    assert.deepEqual(lines(row), ["Reading accounts"]);
    assert.doesNotMatch(row, /<button/u);
  }
});

void test("Codex's paid key says what it needs without a gateway that has Gemini, and links there", () => {
  const codexRow = (keys: object) => {
    const client = new QueryClient();
    client.setQueryData(["settings", "provider-keys", "codex"], keys);
    return providerRows(settingsMarkup({ kind: "ready", providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } }, undefined, client))[1] ?? "";
  };
  const bare = codexRow({ status: "unavailable", reason: "not-configured" });
  assert.match(bare, />Needs a gateway that includes Gemini</u);
  assert.deepEqual(links(bare), [paidSetup]);
  assert.deepEqual(links(codexRow({ status: "unavailable", reason: "unreachable" })), []);
  const held = codexRow({ status: "paid", names: [] });
  assert.doesNotMatch(held, /Needs a gateway/u);
  assert.deepEqual(links(held), []);
});

void test("a gateway without Claude or Codex says so on that row, and never that all is well", () => {
  const client = new QueryClient();
  for (const balancer of ["claude", "codex"]) client.setQueryData(["settings", "provider-accounts", balancer], { status: "unavailable", reason: "not-in-gateway" });
  const reading: UsageReading = { kind: "ready", providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } };
  const rows = providerRows(settingsMarkup(reading, undefined, client)).slice(0, 2);
  assert.deepEqual(rows.map((row) => lines(row)), [["No shared accounts in use", "Gateway doesn&#x27;t include Claude: agents can&#x27;t start"], ["No shared accounts in use", "Gateway doesn&#x27;t include Codex: agents can&#x27;t start"]]);
  assert.deepEqual(rows.map((row) => links(row).map(([text, href = ""]) => [text, href.slice(docs.length)])), [
    [["Add it to the gateway", "wiki/install/day-two.md#include-another-agent-kind-in-the-gateway"]],
    [["Add it to the gateway", "wiki/install/day-two.md#include-another-agent-kind-in-the-gateway"]],
  ]);
  // Fresh accounts, as a balancer taken out of the gateway still reports them.
  const fresh: UsageReading = { kind: "ready", providers: {
    claude: { status: "fresh", observedAt, accounts: [account("Work", "active")] },
    codex: { status: "fresh", observedAt, accounts: [{ ...account("Work", "active"), provider: "codex" }] } } };
  for (const row of providerRows(settingsMarkup(fresh, undefined, client)).slice(0, 2)) {
    assert.deepEqual(links(row).map(([text]) => text), ["Add it to the gateway"]);
    assert.match(row, />0 of 1 accounts can take requests, 1 not known</su);
    assert.doesNotMatch(row, />Work<\/h3>/u);
  }
});

void test("the Gemini accounts stay hidden without a gateway and with one that leaves Gemini out", () => {
  const reading: UsageReading = { kind: "ready", providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } };
  for (const [reason, shown] of [["not-configured", false], ["not-in-gateway", false], ["unreachable", true]] as const) {
    const client = new QueryClient();
    client.setQueryData(["settings", "provider-accounts", "gemini"], { status: "unavailable", reason });
    assert.equal(settingsMarkup(reading, undefined, client).includes("gemini-accounts-heading"), shown, reason);
  }
});

void test("each Settings setup link points at a heading of its page", () => {
  const slug = (heading: string) => heading.toLowerCase().replace(/[^a-z0-9 -]/gu, "").replace(/ /gu, "-");
  const client = new QueryClient();
  for (const balancer of ["claude", "codex"]) client.setQueryData(["settings", "provider-accounts", balancer], { status: "unavailable", reason: "not-configured" });
  client.setQueryData(["settings", "provider-keys", "codex"], { status: "unavailable", reason: "not-configured" });
  const reading: UsageReading = { kind: "ready", providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } };
  const rendered = links(settingsMarkup(reading, undefined, client));
  const login = links(settingsMarkup(reading, { status: "unavailable", reason: "no-login" }));
  const lacking = new QueryClient();
  for (const balancer of ["claude", "codex"]) lacking.setQueryData(["settings", "provider-accounts", balancer], { status: "unavailable", reason: "not-in-gateway" });
  const added = links(settingsMarkup(reading, undefined, lacking));
  const targets = new Set([...rendered, ...login, ...added].filter(([, href = ""]) => href.startsWith(docs)).map(([, href = ""]) => href));
  assert.equal(targets.size, 5);
  for (const href of targets) {
    const [page = "", anchor] = href.slice(docs.length).split("#");
    const headings = readFileSync(new URL(`../../../docs/${page}`, import.meta.url), "utf8").match(/^#{1,6} .+$/gmu) ?? [];
    assert.ok(headings.map((line) => slug(line.replace(/^#+ /u, ""))).includes(anchor ?? ""), href);
  }
});

void test("a Settings row keeps each account's state and sign-in, shows no numbers and links its balancer's page", () => {
  const listed: ProviderAccountsResult = { status: "available", observedAt, accounts: [
    { handle: "aaaa1", accountState: "sign-in-required", displayLabel: "Work" },
  ] };
  const machine = { machine: "gateway-box" };
  const reading: UsageReading = { kind: "ready", providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } },
    balancers: { claude: machine, codex: machine, gemini: machine } };
  const client = new QueryClient();
  client.setQueryData(["settings", "provider-accounts", "claude"], listed);
  const markup = settingsMarkup(reading, listed, client);
  for (const row of providerRows(markup).slice(0, 2)) {
    assert.match(row, />Needs sign-in<.*>Sign in again</su);
    assert.match(row, />Opens on gateway-box</u);
    assert.doesNotMatch(row, /%|Resets|Last read|5-hour|Weekly/u);
  }
  assert.deepEqual(links(markup).filter(([, href = ""]) => href.startsWith("http://")),
    [["Open TeamClaude", BALANCER_PAGES.claude.url], ["Open codex-lb", BALANCER_PAGES.codex.url],
      ["Open CLIProxyAPI", BALANCER_PAGES.gemini.url]]);
  assert.match(markup, /<code>cairn model-gateway open gemini<\/code>/u);
  assert.deepEqual(links(settingsMarkup({ ...reading, balancers: {} })).filter(([, href = ""]) => href.startsWith("http://")), []);
});

void test("each provider row shows its pool line, an empty summary slot and the usage link, with no account email", () => {
  const week = { status: "available" as const, percentUsed: 10, resetAt: null, measuredAt: observedAt, stale: false };
  const machine = { machine: "gateway-box" };
  const reading: UsageReading = { kind: "ready", providers: {
    claude: { status: "fresh", observedAt, accounts: [{ ...account("Work", "active"), weekly: week }] },
    codex: { status: "unconfigured" } },
    balancers: { claude: machine, codex: machine, gemini: machine } };
  const client = new QueryClient();
  client.setQueryData(["settings", "provider-accounts", "claude"], { status: "available", observedAt,
    accounts: [{ handle: "aaaa1", accountState: "active", displayLabel: "sam@work" }] });
  const markup = settingsMarkup(reading, undefined, client);
  assert.doesNotMatch(markup, /sam@work/u);
  assert.match(markup, /Unnamed account aaaa/u);
  const rows = providerRows(markup);
  assert.match(rows[0] ?? "", />1 of 1 accounts can take requests</su);
  const poolAt = (rows[0] ?? "").indexOf("can take requests");
  const slotAt = (rows[0] ?? "").indexOf("data-provider-summary=\"claude\"");
  assert.ok(poolAt >= 0 && slotAt > poolAt);
  for (const provider of ["claude", "codex", "gemini"]) {
    assert.equal(markup.split(`data-provider-summary="${provider}"`).length - 1, 1, provider);
  }
  assert.match(markup, /data-provider-summary="claude"[^>]*><\/p>/u);
  assert.doesNotMatch(markup, /data-provider-summary="(?:claude|codex|gemini)"[^>]*>[^<]+%/u);
  assert.deepEqual(links(markup).filter(([text]) => text === "Usage"), [["Usage", "/usage"]]);
  assert.deepEqual(links(markup).filter(([, href = ""]) => href.startsWith("http://")),
    [["Open TeamClaude", BALANCER_PAGES.claude.url], ["Open codex-lb", BALANCER_PAGES.codex.url],
      ["Open CLIProxyAPI", BALANCER_PAGES.gemini.url]]);
});

void test("Settings only asks for provider lists for a signed-in person", () => {
  const reading = { kind: "ready", providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } } as const;
  for (const operator of [true, false]) {
    const client = new QueryClient();
    const rows = providerRows(settingsMarkup(reading, undefined, client, operator));
    const query = client.getQueryCache().find({ queryKey: ["settings", "provider-accounts", "codex"] });
    assert.equal((query?.options as { enabled?: boolean } | undefined)?.enabled, operator);
    assert.doesNotMatch(rows[1] ?? "", /Live list unavailable/u);
  }
});

void test("Remove asks first and shows the list read back", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const row = (handle: string) => ({ handle: handle.repeat(43), accountState: "active", displayLabel: null });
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
  const stored = [{ handle: "a".repeat(43), accountState: "active", displayLabel: "Work" }];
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

void test("Sign in again shows the code until the flow ends", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.clock.install();
  let state = "sign-in-required";
  let outcome = "pending";
  let lists = 0;
  let starts = 0;
  let added = false;
  let renamed: () => void = () => undefined;
  const rename = new Promise<void>((resolve) => { renamed = resolve; });
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => { release = resolve; });
  const code = { status: "code", url: "https://auth.openai.com/codex/device" };
  await page.route("**/settings/provider-accounts", async (route) => {
    const request = route.request().postDataJSON() as { op: string; attemptId?: string };
    if (request.op === "list") {
      lists += 1;
      return route.fulfill({ json: { status: "available", observedAt,
        accounts: [{ handle: "a".repeat(43), accountState: state, displayLabel: "Work" },
          ...(added ? [{ handle: "b".repeat(43), accountState: "active", displayLabel: "Spare" }] : [])] } });
    }
    if (request.op === "rename") {
      await rename;
      return route.fulfill({ json: { status: "done" } });
    }
    if (request.op === "sign-in-status") {
      return route.fulfill({ json: outcome === "paused" ? { status: "unavailable", reason: "authentication-failed" }
        : outcome === "added" ? { status: "done", handle: "b".repeat(43) } : { status: outcome } });
    }
    starts += 1;
    if (starts === 1) await held;
    return route.fulfill({ json: { ...code, attemptId: String(starts).repeat(22), code: `CODE-0000${starts}` } });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountCodexAccounts(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountCodexAccounts(container);
  }, sharedWebTestServerUrl());
  // Two clicks before the page can redraw.
  await page.getByRole("button", { name: "Sign in again" }).evaluate((button: HTMLButtonElement) => { button.click(); button.click(); });
  await page.getByText("Starting", { exact: true }).waitFor();
  for (const name of ["Sign in again", "Add account", "Rename", "Remove"]) assert.equal(await page.getByRole("button", { name }).isDisabled(), true, name);
  release();
  await page.getByText("CODE-00001").waitFor();
  assert.equal(await page.getByRole("link", { name: code.url }).getAttribute("href"), code.url);
  assert.equal(starts, 1);
  const before = lists;
  const read = page.waitForResponse((response) => (response.request().postDataJSON() as { op?: string } | null)?.op === "list");
  await page.clock.fastForward(61_000);
  await read;
  assert.ok(lists > before, "the list was read again");
  await page.getByText("CODE-00001").waitFor();
  await page.getByRole("button", { name: "Close" }).click();
  await page.getByText("The code works until it expires").waitFor();
  await page.getByRole("button", { name: "Sign in again" }).click();
  await page.getByText("CODE-00002").waitFor();
  // A login paused for a while does not end a flow whose code is live.
  outcome = "paused";
  await page.clock.runFor(4_000);
  await page.getByText("Cannot check", { exact: true }).waitFor();
  await page.getByText("CODE-00002").waitFor();
  outcome = "done";
  state = "active";
  await page.clock.runFor(4_000);
  await page.getByText("Signed in", { exact: true }).waitFor();
  assert.equal(await page.getByText("CODE-00002").count(), 0);
  await page.getByRole("button", { name: "Sign in again" }).waitFor({ state: "detached" });
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByText("A listed account is refreshed").waitFor();
  assert.equal(starts, 2, "asking sends nothing");
  outcome = "pending";
  // While a rename runs nothing starts a sign-in.
  await page.getByRole("button", { name: "Rename" }).click();
  await page.getByRole("textbox").fill("Office");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByRole("button", { name: "Save", disabled: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Show code" }).isDisabled(), true);
  renamed();
  await page.getByText("Renamed", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Show code" }).click();
  await page.getByText("CODE-00003").waitFor();
  assert.equal(await page.getByText("Renamed", { exact: true }).count(), 0);
  added = true;
  outcome = "added";
  await page.clock.runFor(4_000);
  await page.getByText("Added Spare", { exact: true }).waitFor();
});

void test("a Claude sign-in takes the pasted code, clears it and gives a new link for a wrong account", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const url = (state: string) => `https://claude.ai/oauth/authorize?redirect_uri=${encodeURIComponent("https://console.anthropic.com/oauth/code/callback")}&state=${state}`;
  const link = { status: "link", attemptId: "1".repeat(22) };
  const sent: unknown[] = [];
  let pasted = 0;
  await page.route("**/settings/provider-accounts", (route) => {
    const request = route.request().postDataJSON() as { op: string };
    if (request.op === "list") return route.fulfill({ json: { status: "available", observedAt,
      accounts: [{ handle: "a".repeat(43), accountState: "sign-in-required", displayLabel: "Work" }] } });
    sent.push(request);
    if (request.op === "sign-in") return route.fulfill({ json: { ...link, url: url("one"), wrongAccount: false } });
    pasted += 1;
    return route.fulfill({ json: pasted === 1 ? { status: "unavailable", reason: "paste-refused" }
      : pasted === 2 ? { ...link, url: url("two"), wrongAccount: true } : { status: "done" } });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountClaudeAccounts(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountClaudeAccounts(container);
  }, sharedWebTestServerUrl());
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByText("A listed account is refreshed").waitFor();
  assert.deepEqual(sent, [], "asking sends nothing");
  await page.getByRole("button", { name: "Cancel" }).click();
  await page.getByRole("button", { name: "Sign in again" }).click();
  const field = page.getByLabel("Code");
  assert.equal(await field.getAttribute("type"), "password");
  await field.fill("part");
  await page.getByRole("button", { name: "Send code" }).click();
  await page.getByText("Paste the whole code from this link", { exact: true }).waitFor();
  assert.equal(await field.inputValue(), "", "a sent code leaves the field, on the same link too");
  await field.fill("  made-up#one  ");
  await page.getByRole("button", { name: "Send code" }).click();
  await page.getByText("Wrong account", { exact: true }).waitFor();
  assert.equal(await page.getByRole("link").getAttribute("href"), url("two"));
  assert.equal(await field.inputValue(), "");
  await field.fill("made-up#two");
  await page.getByRole("button", { name: "Send code" }).click();
  await page.getByText("Signed in", { exact: true }).waitFor();
  assert.equal(await field.count(), 0);
  assert.deepEqual(sent.slice(1).map((request) => (request as { code: string }).code), ["part", "made-up#one", "made-up#two"]);
});

void test("the Claude sign-in form outlives a failed list read and closes only when the sign-in ended", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const url = `https://claude.ai/oauth/authorize?redirect_uri=${encodeURIComponent("https://console.anthropic.com/oauth/code/callback")}&state=one`;
  let listFails = false;
  const answers = ["read-failed", "unknown-account"];
  const sent: string[] = [];
  await page.route("**/settings/provider-accounts", (route) => {
    const request = route.request().postDataJSON() as { op: string };
    if (request.op === "list") return route.fulfill({ json: listFails ? { status: "unavailable", reason: "read-failed" }
      : { status: "available", observedAt, accounts: [] } });
    sent.push(request.op);
    if (request.op === "add") return route.fulfill({ json: { status: "link", attemptId: "1".repeat(22), url, wrongAccount: false } });
    return route.fulfill({ json: { status: "unavailable", reason: answers.shift() } });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountClaudeAccounts(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountClaudeAccounts(container);
  }, sharedWebTestServerUrl());
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByRole("button", { name: "Show link" }).click();
  const field = page.getByLabel("Code");
  await field.fill("two words");
  await page.getByRole("button", { name: "Send code" }).click();
  await page.getByText("Paste the whole code from this link", { exact: true }).waitFor();
  assert.deepEqual(sent, ["add"], "a code the contract refuses is not sent");
  await field.fill("kept");
  listFails = true;
  await page.evaluate(() => window.dispatchEvent(new Event("visibilitychange")));
  await page.getByText(/^Live list unavailable/u).waitFor();
  assert.equal(await field.inputValue(), "kept");
  const answered = page.waitForResponse((response) => response.request().postData()?.includes("sign-in-code") === true);
  await page.getByRole("button", { name: "Send code" }).click();
  await answered;
  await page.getByRole("button", { name: "Send code", disabled: false }).waitFor();
  await field.fill("again");
  await page.getByRole("button", { name: "Send code" }).click();
  await field.waitFor({ state: "detached" });
});

void test("a Claude account is removed after asking, renamed, and an open sign-in for a removed one closes", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const url = `https://claude.ai/oauth/authorize?redirect_uri=${encodeURIComponent("https://console.anthropic.com/oauth/code/callback")}&state=one`;
  let label = "Work";
  let gone = false;
  const sent: unknown[] = [];
  await page.route("**/settings/provider-accounts", (route) => {
    const request = route.request().postDataJSON() as { op: string; label?: string };
    if (request.op === "list") return route.fulfill({ json: { status: "available", observedAt,
      accounts: gone ? [] : [{ handle: "a".repeat(43), accountState: "sign-in-required", displayLabel: label }] } });
    sent.push(request);
    if (request.op === "sign-in") return route.fulfill({ json: { status: "link", attemptId: "1".repeat(22), url, wrongAccount: false } });
    if (request.op === "rename" && request.label === "Taken") return route.fulfill({ json: { status: "unavailable", reason: "write-refused" } });
    if (request.op === "rename") label = request.label!; else gone = true;
    return route.fulfill({ json: { status: "done" } });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountClaudeAccounts(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountClaudeAccounts(container);
  }, sharedWebTestServerUrl());
  await page.getByRole("button", { name: "Rename" }).click();
  await page.getByLabel("New name for Work").fill("Spare");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText("Renamed", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Sign in again" }).click();
  await page.getByLabel("Code").waitFor();
  await page.getByRole("button", { name: "Rename" }).click();
  await page.getByLabel("New name for Spare").fill("Taken");
  await page.getByRole("button", { name: "Save" }).click();
  await page.getByText("Refused", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Code").count(), 0, "a refused change closes the form too");
  await page.getByRole("button", { name: "Sign in again" }).click();
  await page.getByLabel("Code").waitFor();
  await page.getByRole("button", { name: "Remove" }).click();
  await page.getByText("Remove Spare?").waitFor();
  assert.equal(sent.length, 4, "asking sends nothing");
  await page.getByRole("button", { name: "Confirm removal" }).click();
  await page.getByText("Removed", { exact: true }).waitFor();
  await page.getByText("No accounts", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Code").count(), 0);
  assert.deepEqual(sent.map((request) => (request as { balancer: string; op: string }).balancer), ["claude", "claude", "claude", "claude", "claude"]);
});

void test("No accounts stays away until the read after a change lists the accounts", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const attemptId = "1".repeat(22);
  const url = `https://claude.ai/oauth/authorize?redirect_uri=${encodeURIComponent("https://console.anthropic.com/oauth/code/callback")}&state=one`;
  for (const [mount, steps, added] of [
    ["mountClaudeAccounts", ["Add account", "Show link", "Send code"], { status: "link", attemptId, url, wrongAccount: false }],
    ["mountCodexAccounts", ["Add account", "Show code"], { status: "code", url: "https://auth.openai.com/codex/device", attemptId, code: "CODE-00001" }],
  ] as const) {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    let lists = 0;
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => { release = resolve; });
    await page.route("**/settings/provider-accounts", async (route) => {
      const { op } = route.request().postDataJSON() as { op: string };
      if (op === "add") return route.fulfill({ json: added });
      if (op !== "list") return route.fulfill({ json: { status: "done", handle: "b".repeat(43) } });
      lists += 1;
      if (lists === 1) return route.fulfill({ json: { status: "available", observedAt, accounts: [] } });
      await held;
      return route.fulfill({ json: { status: "unavailable", reason: "read-failed" } });
    });
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async ({ origin, name, reading }) => {
      const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as Record<string, (container: Element, snapshot: unknown) => void>;
      const container = document.createElement("div");
      document.body.replaceChildren(container);
      harness[name]?.(container, reading);
    }, { origin: sharedWebTestServerUrl(), name: mount, reading: { status: "fresh", observedAt, accounts: [] } });
    const none = page.getByText(/^No accounts/u);
    await none.waitFor();
    for (const name of steps) {
      if (name === "Send code") await page.getByLabel("Code").fill("made-up#one");
      await page.getByRole("button", { name }).click();
    }
    await page.getByText("Added", { exact: true }).waitFor();
    assert.equal(await none.count(), 0, `${mount}: while the list is read`);
    release();
    await page.getByText("Live list unavailable: read failed").waitFor();
    assert.equal(await none.count(), 0, `${mount}: after the read failed`);
    await page.close();
  }
});

function serveWebAddressPersonCheck(page: Page, observe?: (check: { action: string; content: string }) => void) {
  return page.route(`**${PERSON_CHECK_PATH}`, (route) => {
    observe?.(route.request().postDataJSON() as { action: string; content: string });
    return route.fulfill({ json: { outcome: "not-local" } });
  });
}

void test("a pasted Gemini key is sent once, leaves the field, and the page claims only what the host says", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const canary = ["AIzaSy", "Canary-Zq9vKx", "Wm4tRcJd2wXeHs8"].join("");
  const answers: (number | object)[] = [401, 403, { status: "added", fingerprint: "a".repeat(64) }];
  const sent: string[] = [];
  const checks: { action: string; content: string }[] = [];
  let fingerprints: string[] = [];
  let debugOn = true;
  await serveWebAddressPersonCheck(page, check => { checks.push(check); });
  await page.route("**/settings/provider-keys", (route) => {
    const request = route.request().postDataJSON() as { op: string; key?: string };
    if (request.op === "list") return route.fulfill({ json: debugOn ? { status: "unavailable", reason: "debug-on" } : { status: "available", fingerprints } });
    sent.push(request.key!);
    const answer = answers.shift()!;
    if (typeof answer === "number") return route.fulfill({ status: answer, json: { error: "refused" } });
    fingerprints = ["a".repeat(64)];
    return route.fulfill({ json: answer });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountGeminiKeys(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountGeminiKeys(container);
  }, sharedWebTestServerUrl());
  await page.getByText("Turn off NODE_DEBUG to add keys").waitFor();
  assert.equal(await page.getByLabel("Google API key").count(), 0, "debug output leaves no field to paste into");
  debugOn = false;
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountGeminiKeys(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountGeminiKeys(container);
  }, sharedWebTestServerUrl());
  await page.getByText("No keys. Paste a Google API key to add one.").waitFor();
  const field = page.getByLabel("Google API key");
  assert.equal(await field.getAttribute("type"), "password");
  assert.equal(await field.getAttribute("autocomplete"), "new-password");
  // Longer than the contract allows: it is refused whole, never cut to fit and sent.
  await field.fill("A".repeat(1025));
  await page.getByRole("button", { name: "Add key" }).click();
  await page.getByText(/^(Not a valid key|Not confirmed)$/u).waitFor();
  assert.deepEqual(sent, []);
  await field.fill("short");
  await page.getByRole("button", { name: "Add key" }).click();
  await page.getByText("Not a valid key", { exact: true }).waitFor();
  assert.equal(await field.inputValue(), "", "a refused value leaves the field");
  assert.deepEqual(sent, []);
  for (const told of ["Not confirmed", "Not added", "Added"]) {
    await field.fill(`  ${canary}  `);
    await page.getByRole("button", { name: "Add key" }).click();
    await page.getByText(told, { exact: true }).waitFor();
    assert.equal(await field.inputValue(), "", told);
  }
  await page.getByText("a".repeat(64), { exact: true }).waitFor();
  assert.deepEqual(sent, [canary, canary, canary]);
  assert.equal(checks.length, sent.length);
  for (const check of checks) {
    assert.match(check.content, /^[a-f0-9]{64}$/u);
    assert.deepEqual(check, { action: SAVE_PROVIDER_KEY, content: checks[0]!.content });
  }
  assert.equal(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, document.body.innerHTML]).includes("Zq9vKx")), false);
});

void test("a poll with no answer says so, and the page stops after the longest a code lives", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.clock.install();
  let answered = true;
  let polls = 0;
  await page.route("**/settings/provider-accounts", (route) => {
    const request = route.request().postDataJSON() as { op: string };
    if (request.op === "list") return route.fulfill({ json: { status: "available", observedAt, accounts: [] } });
    if (request.op === "add") return route.fulfill({ json: { status: "code", url: "https://auth.openai.com/codex/device", attemptId: "1".repeat(22), code: "CODE-00001" } });
    polls += 1;
    return answered ? route.fulfill({ json: { status: "pending" } }) : route.fulfill({ status: 403, json: { error: "Operator sign-in required" } });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountCodexAccounts(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountCodexAccounts(container);
  }, sharedWebTestServerUrl());
  await page.getByRole("button", { name: "Add account" }).click();
  await page.getByRole("button", { name: "Show code" }).click();
  await page.getByText("Waiting", { exact: true }).waitFor();
  answered = false;
  await page.clock.runFor(4_000);
  await page.getByText("Cannot check", { exact: true }).waitFor();
  assert.equal(await page.getByText("Waiting", { exact: true }).count(), 0);
  await page.clock.fastForward(60 * 60_000);
  await page.getByText("Not confirmed", { exact: true }).waitFor();
  assert.equal(await page.getByText("CODE-00001").count(), 0);
  const asked = polls;
  await page.clock.runFor(20_000);
  assert.equal(polls, asked, "no poll after the end");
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

void test("paid keys are listed apart, added by name and key, and removed after asking", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const madeUp = ["sk", "ant", "made", "up", "Zq9vKxWm4tRcJd2wXeHs8"].join("-");
  const handle = "h".repeat(43);
  const row = { handle, accountState: "active", displayLabel: "paid-work", paidKey: { switchedOn: true } };
  const sent: object[] = [];
  await serveWebAddressPersonCheck(page);
  await page.route("**/settings/provider-accounts", (route) => {
    const request = route.request().postDataJSON() as { op: string };
    if (request.op !== "list") { sent.push(request); return route.fulfill({ json: { status: "done" } }); }
    return route.fulfill({ json: { status: "available", observedAt: "2026-12-24T06:00:00.000Z", accounts: [row] } });
  });
  await page.route("**/settings/provider-keys", (route) => {
    const request = route.request().postDataJSON() as { op: string };
    if (request.op === "list") return route.fulfill({ json: { status: "available", fingerprints: [] } });
    sent.push(request);
    return route.fulfill({ json: { status: "added", fingerprint: "a".repeat(64) } });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountClaudeAccounts(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountClaudeAccounts(container);
  }, sharedWebTestServerUrl());
  await page.getByText("No accounts", { exact: true }).waitFor();
  for (const text of ["work", "May be used automatically", "Set the spending limit at Anthropic"]) await page.getByText(text, { exact: true }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Rename" }).count(), 0);
  const field = page.getByLabel("Anthropic API key");
  assert.equal(await field.getAttribute("type"), "password");
  assert.equal(await field.getAttribute("maxlength"), null);
  await page.getByLabel("Paid key name").fill("Not Allowed");
  await field.fill(madeUp);
  await page.getByRole("button", { name: "Add paid key" }).click();
  await page.getByText("Name: a-z, 0-9 and hyphens, up to 32", { exact: true }).waitFor();
  assert.equal(await field.inputValue(), "");
  assert.deepEqual(sent, []);
  await page.getByLabel("Paid key name").fill("spare");
  await field.fill("made-up-google-value-0123");
  await page.getByRole("button", { name: "Add paid key" }).click();
  await page.getByText("This is not an Anthropic key", { exact: true }).waitFor();
  assert.deepEqual(sent, []);
  await field.fill(madeUp);
  await page.getByRole("button", { name: "Add paid key" }).click();
  await page.getByText("Added", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("button", { name: "Confirm remove" }).click();
  await page.getByText("Removed", { exact: true }).waitFor();
  assert.deepEqual(sent, [{ balancer: "claude", op: "add", name: "spare", key: madeUp }, { balancer: "claude", op: "remove", handle }]);
  assert.equal(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, document.body.innerHTML]).includes("Zq9vKx")), false);
});

void test("Codex's paid key is added by name, listed, and removed after asking", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const madeUp = ["sk", "made", "up", "Zq9vKxWm4tRcJd2wXeHs8"].join("-");
  const sent: object[] = [];
  let names: string[] = [];
  let gemini = false;
  await serveWebAddressPersonCheck(page);
  await page.route("**/settings/provider-keys", (route) => {
    const request = route.request().postDataJSON() as { op: string; name: string };
    if (request.op === "list") return route.fulfill({ json: gemini ? { status: "paid", names } : { status: "unavailable", reason: "not-configured" } });
    sent.push(request);
    names = request.op === "add" ? [request.name] : [];
    return route.fulfill({ json: request.op === "add" ? { status: "added", fingerprint: "a".repeat(64) } : { status: "removed" } });
  });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  const mount = () => page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountCodexPaidKeys(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountCodexPaidKeys(container);
  }, sharedWebTestServerUrl());
  await mount();
  await page.getByText("Needs a gateway that includes Gemini", { exact: true }).waitFor();
  assert.equal(await page.getByLabel("OpenAI API key").count(), 0);
  gemini = true;
  await mount();
  await page.getByText("Set the spending limit at OpenAI", { exact: true }).waitFor();
  const field = page.getByLabel("OpenAI API key");
  assert.equal(await field.getAttribute("maxlength"), null);
  await page.getByLabel("Paid key name").fill("work");
  await field.fill(["sk", "ant", "made", "up", "0123456789"].join("-"));
  await page.getByRole("button", { name: "Add paid key" }).click();
  await page.getByText("This is not an OpenAI key", { exact: true }).waitFor();
  assert.deepEqual(sent, []);
  await field.fill(madeUp);
  await page.getByRole("button", { name: "Add paid key" }).click();
  await page.getByText("Added", { exact: true }).waitFor();
  await page.getByText("Paid key", { exact: true }).last().waitFor();
  await page.getByRole("button", { name: "Remove" }).click();
  await page.getByText("Remove work? Delete the key at OpenAI too.", { exact: true }).waitFor();
  await page.getByRole("button", { name: "Confirm remove" }).click();
  await page.getByText("Removed. Delete the key at OpenAI too", { exact: true }).waitFor();
  assert.deepEqual(sent, [{ balancer: "codex", op: "add", name: "work", key: madeUp }, { balancer: "codex", op: "remove", name: "work" }]);
  assert.equal(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, document.body.innerHTML]).includes("Zq9vKx")), false);
});

void test("the Gemini row shows each Google account state, keeps a key beside it, and hides nothing it cannot read", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const row = (letter: string, accountState: string) => ({ handle: letter.repeat(43), accountState, displayLabel: "Google account" });
  const paused = (letter: string, until: string | null) => ({ ...row(letter, "active"), pause: { until } });
  await page.clock.setFixedTime(new Date("2026-11-22T18:00:00.000Z"));
  let accounts: object = { status: "available", observedAt, accounts: [row("a", "active"), row("b", "sign-in-required"), row("c", "refused"), row("d", "unknown"),
    paused("e", "2026-11-22T20:10:00.000Z"), paused("f", "2026-11-23T20:10:00.000Z"), paused("g", null)] };
  let fingerprints: string[] = [];
  let gate = Promise.resolve();
  await page.route("**/settings/provider-accounts", async (route) => { await gate; return route.fulfill({ json: accounts }); });
  await page.route("**/settings/provider-keys", (route) => route.fulfill({ json: { status: "available", fingerprints } }));
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  const mount = async () => {
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async (origin) => {
      const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountGeminiRow(container: Element): void };
      const container = document.createElement("div");
      document.body.replaceChildren(container);
      harness.mountGeminiRow(container);
    }, sharedWebTestServerUrl());
  };
  await mount();
  const rows = page.getByRole("list", { name: "Gemini accounts" }).getByRole("listitem");
  await rows.first().waitFor();
  assert.deepEqual(await rows.locator("p").allInnerTexts(), ["Running", "Needs sign-in", "Google blocked it", "State unknown",
    "Paused by its quota until 3:10 PM ET", "Paused by its quota until Nov 23, 3:10 PM ET", "Paused by its quota"]);
  assert.deepEqual(await Promise.all([0, 1, 2, 3].map((index) => rows.nth(index).getByRole("button", { name: "Sign in again" }).count())), [0, 1, 0, 1]);
  assert.equal(await page.getByRole("button", { name: "Rename" }).count(), 0);
  assert.equal(await page.getByLabel("Google API key").count(), 0);
  assert.equal(await page.getByText(/No keys|5-hour|Weekly|not configured/iu).count(), 0);
  fingerprints = ["a".repeat(64)];
  await mount();
  await page.getByText("a".repeat(64), { exact: true }).waitFor();
  await rows.first().waitFor();
  await page.getByLabel("Google API key").waitFor({ state: "detached" });
  accounts = { status: "unavailable", reason: "read-failed" };
  await mount();
  await page.getByText("Account list unavailable: read failed", { exact: true }).waitFor();
  await page.getByText("a".repeat(64), { exact: true }).waitFor();
  assert.equal(await page.getByText("No accounts").count(), 0);
  assert.equal(await page.getByLabel("Google API key").count(), 0);
  accounts = { status: "available", observedAt, accounts: [] };
  let release = () => {};
  gate = new Promise<void>((done) => { release = done; });
  await mount();
  await page.getByText("a".repeat(64), { exact: true }).waitFor();
  assert.equal(await page.getByLabel("Google API key").count(), 0);
  release();
  await page.getByLabel("Google API key").waitFor();
});

void test("a Google sign-in sends the pasted address once, reads the list before offering another, and removal of the last account says what stops", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const account = { handle: "a".repeat(43), accountState: "active", displayLabel: "Google account" };
  const address = "http://localhost:51121/oauth-callback?state=made-up&code=made-up-Zq9vKx";
  const link = { status: "link", attemptId: "1".repeat(22), wrongAccount: false,
    url: `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent("http://localhost:51121/oauth-callback")}&state=made-up` };
  let listed: object[] = [];
  let held: (() => void) | undefined;
  let hold = false;
  let answer1: (() => void) | undefined;
  const frames = () => page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  const sent: { op: string; code?: string }[] = [];
  const answers: object[] = [{ status: "unavailable", reason: "sign-in-expired" }, { status: "done", handle: account.handle }, { status: "done", handle: account.handle }];
  await page.route("**/settings/provider-accounts", async (route) => {
    const request = route.request().postDataJSON() as { op: string; code?: string };
    if (request.op === "list") {
      if (hold) await new Promise<void>((release) => { held = release; });
      return route.fulfill({ json: { status: "available", observedAt, accounts: listed } });
    }
    sent.push(request);
    if (request.op === "add") return route.fulfill({ json: link });
    if (request.op === "remove") listed = [];
    if (request.op === "remove") return route.fulfill({ json: { status: "done" } });
    const answer = answers.shift()!;
    if (answers.length === 1) await new Promise<void>((release) => { answer1 = release; });
    hold = answers.length >= 1;
    if (answers.length < 2) listed = [account];
    return route.fulfill({ json: answer });
  });
  await serveWebAddressPersonCheck(page);
  await page.route("**/settings/provider-keys", (route) => route.fulfill({ json: { status: "available", fingerprints: [] } }));
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountGeminiRow(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountGeminiRow(container);
  }, sharedWebTestServerUrl());
  const add = page.getByRole("button", { name: "Add account" });
  const field = page.getByLabel("Address");
  const paste = async () => {
    await add.click();
    await page.getByRole("button", { name: "Show link" }).click();
    assert.equal(await field.getAttribute("placeholder"), "Paste the address");
    await page.getByRole("button", { name: "Send address", disabled: false }).waitFor();
    assert.equal(await page.getByLabel("Google API key").count(), 0, "no key field beside an open sign-in");
    await field.fill(`  ${address}  `);
    await page.getByRole("button", { name: "Send address" }).click();
  };
  const keysRead = page.waitForResponse("**/settings/provider-keys");
  await paste();
  await page.getByText("Link expired", { exact: true }).waitFor();
  await (await keysRead).finished();
  await frames();
  assert.equal(await add.isDisabled(), true, "no new sign-in before the list is read");
  assert.equal(await page.getByLabel("Google API key").count(), 0, "no key field beside a list from before the paste");
  hold = false;
  held!();
  await page.getByRole("button", { name: "Add account", disabled: false }).waitFor();
  held = undefined;
  const answering = page.waitForRequest((request) => request.url().endsWith("/settings/provider-accounts")
    && (request.postDataJSON() as { op: string }).op === "sign-in-code");
  await paste();
  await answering;
  await frames();
  assert.equal(await page.getByLabel("Google API key").count(), 0, "no key field while the paste is under way");
  while (answer1 === undefined) await new Promise((done) => setImmediate(done));
  answer1();
  while (held === undefined) await new Promise((done) => setImmediate(done));
  await frames();
  assert.equal(await page.getByText("Added", { exact: true }).count(), 0, "not said before the list is read");
  hold = false;
  (held as () => void)();
  await page.getByText("Added", { exact: true }).waitFor();
  assert.equal(await field.count(), 0);
  await page.getByRole("button", { name: "Add account", disabled: false }).waitFor();
  await paste();
  await page.getByText("Already signed in", { exact: true }).waitFor();
  assert.deepEqual(sent.filter((request) => request.op === "sign-in-code").map((request) => request.code), [address, address, address]);
  await page.getByRole("button", { name: "Remove" }).click();
  await page.getByText("Without a key, Gemini through the gateway stops on every machine", { exact: true }).waitFor();
  assert.equal(sent.some((request) => request.op === "remove"), false, "asking sends nothing");
  hold = true;
  held = undefined;
  const reading = page.waitForRequest((request) => request.url().endsWith("/settings/provider-accounts") && (request.postDataJSON() as { op: string }).op === "list");
  await page.getByRole("button", { name: "Confirm removal" }).click();
  await reading;
  // Two frames, so anything set before the read has been drawn.
  await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  assert.equal(await page.getByText("Removed", { exact: true }).count(), 0, "not said beside the old row");
  while (held === undefined) await new Promise((done) => setImmediate(done));
  hold = false;
  (held as () => void)();
  await page.getByText("Removed", { exact: true }).waitFor();
  await page.getByText("No accounts", { exact: true }).waitFor();
  await page.getByLabel("Google API key").waitFor();
  hold = true;
  held = undefined;
  await page.getByLabel("Google API key").fill("made-up-key-0123456789");
  const keysReadAgain = page.waitForResponse((response) => response.url().endsWith("/settings/provider-keys")
    && (response.request().postDataJSON() as { op: string }).op === "list");
  await page.getByRole("button", { name: "Add key" }).click();
  await (await keysReadAgain).finished();
  while (held === undefined) await new Promise((done) => setImmediate(done));
  await frames();
  assert.equal(await page.getByLabel("Google API key").count(), 0, "no key field until the list is read after a key");
  hold = false;
  (held as () => void)();
  await page.getByLabel("Google API key").waitFor();
  await frames();
  assert.equal(await page.getByLabel("Google API key").evaluate(element => document.activeElement === element), true, "focus returns after the accounts refresh");
  assert.equal(await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }, location.href, document.body.innerHTML]).includes("Zq9vKx")), false);
});

/** Signs account a in, removes it, signs b in, then a again: each was once the only row that read "Google account". */
async function twoGoogleAccountsAfterReturn(page: Page) {
  const listed = new Map<string, object>();
  const coming = ["a", "b", "a"].map((letter) => letter.repeat(43));
  const removed: string[] = [];
  const link = { status: "link", attemptId: "1".repeat(22), wrongAccount: false,
    url: `https://accounts.google.com/o/oauth2/v2/auth?redirect_uri=${encodeURIComponent("http://localhost:51121/oauth-callback")}&state=made-up` };
  await page.route("**/settings/provider-accounts", (route) => {
    const request = route.request().postDataJSON() as { op: string; handle?: string };
    // By handle, as the gateway lists by file name.
    if (request.op === "list") return route.fulfill({ json: { status: "available", observedAt, accounts: [...listed.keys()].sort().map((handle) => listed.get(handle)) } });
    if (request.op === "add") return route.fulfill({ json: link });
    if (request.op === "remove") {
      removed.push(request.handle!);
      listed.delete(request.handle!);
      return route.fulfill({ json: { status: "done" } });
    }
    const handle = coming.shift()!;
    listed.set(handle, { handle, accountState: "active", displayLabel: "Google account" });
    return route.fulfill({ json: { status: "done", handle } });
  });
  await page.route("**/settings/provider-keys", (route) => route.fulfill({ json: { status: "available", fingerprints: [] } }));
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/codex-accounts-browser-harness.js`) as { mountGeminiRow(container: Element): void };
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    harness.mountGeminiRow(container);
  }, sharedWebTestServerUrl());
  const rows = page.getByRole("list", { name: "Gemini accounts" }).getByRole("listitem");
  const signIn = async (count: number) => {
    await page.getByRole("button", { name: "Add account", disabled: false }).click();
    await page.getByRole("button", { name: "Show link" }).click();
    await page.getByLabel("Address").fill("http://localhost:51121/oauth-callback?state=made-up&code=made-up");
    await page.getByRole("button", { name: "Send address" }).click();
    await rows.nth(count - 1).waitFor();
    await page.getByRole("button", { name: "Add account", disabled: false }).waitFor();
  };
  await signIn(1);
  await rows.getByRole("button", { name: "Remove" }).click();
  await page.getByRole("button", { name: "Confirm removal" }).click();
  await page.getByText("No accounts", { exact: true }).waitFor();
  await signIn(1);
  await signIn(2);
  return { rows, removed, names: () => rows.locator("h4").allInnerTexts() };
}

void test("no two Google account rows read the same after one was removed and signed in again", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const { names } = await twoGoogleAccountsAfterReturn(page);
  assert.deepEqual(await names(), ["Google account", "Google account (bbbb)"]);
});

void test("Remove names a Google account as its row does and takes away the account whose row was pressed", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  const { rows, removed, names } = await twoGoogleAccountsAfterReturn(page);
  const pressed = rows.nth(1);
  const name = await pressed.locator("h4").innerText();
  await pressed.getByRole("button", { name: "Remove" }).click();
  await pressed.getByText(`Remove ${name}?`, { exact: true }).waitFor();
  assert.equal(name, "Google account (bbbb)");
  await pressed.getByRole("button", { name: "Confirm removal" }).click();
  await page.getByText("Removed", { exact: true }).waitFor();
  assert.deepEqual(await names(), ["Google account"]);
  assert.deepEqual(removed, ["a".repeat(43), "b".repeat(43)]);
});

void test("the Usage page links each installed balancer on its machine, and says none only when it knows", async () => {
  const unconfigured = { status: "unconfigured" } as const;
  const ready = (balancers?: BalancerMachines): UsageReading =>
    ({ kind: "ready", providers: { claude: unconfigured, codex: unconfigured }, ...(balancers === undefined ? {} : { balancers }) });
  const on = { machine: "gateway-box" };
  const gemini = "For the key, first run there: cairn model-gateway open gemini";
  const browser = await chromium.launch();
  const shown = async (usage: UsageReading) => {
    const page = await openDashboardPage(browser, { width: 390, height: 844 }, { route: "/usage", usage });
    try {
      await page.getByRole("heading", { name: "Usage", level: 1 }).waitFor();
      return {
        text: await page.locator("main h2, main a, main p").allInnerTexts(),
        links: await page.locator("main a").evaluateAll((found) => found.map((link) =>
          [link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel")])),
      };
    } finally {
      await closeDashboardPage(page);
    }
  };
  const opened = (...ids: ("claude" | "codex" | "gemini")[]) => ids.map((id) => [BALANCER_PAGES[id].url, "_blank", "noreferrer"]);
  try {
    for (const [label, usage, text, links] of [
      ["all three", ready({ claude: on, codex: on, gemini: on }),
        ["Claude", "Open TeamClaude", "Opens on gateway-box", "Codex", "Open codex-lb", "Opens on gateway-box",
          "Gemini and Muse", "Open CLIProxyAPI", "Opens on gateway-box", gemini], opened("claude", "codex", "gemini")],
      ["one, on a machine with no name", ready({ codex: {} }), ["Codex", "Open codex-lb", "Opens on the gateway machine"], opened("codex")],
      ["none", ready({}), ["No shared accounts in use"], []],
      ["a host that does not say", ready(), ["Usage unavailable"], []],
      ["not read yet", { kind: "loading" }, ["Loading usage"], []],
    ] as const) {
      assert.deepEqual(await shown(usage), { text, links }, label);
    }
  } finally {
    await browser.close();
  }
});

async function shownUsagePage(browser: Browser, usage: UsageReading) {
  const page = await openDashboardPage(browser, { width: 390, height: 844 }, { route: "/usage", usage });
  try {
    await page.getByRole("heading", { name: "Usage", level: 1 }).waitFor();
    return {
      text: await page.locator("main h2, main a, main p").allInnerTexts(),
      links: await page.locator("main a").evaluateAll((found) => found.map((link) =>
        [link.getAttribute("href"), link.getAttribute("target"), link.getAttribute("rel"), link.textContent?.trim()])),
    };
  } finally {
    await closeDashboardPage(page);
  }
}

const usagePageBalancerLinks = [
  [BALANCER_PAGES.claude.url, "_blank", "noreferrer", "Open TeamClaude"],
  [BALANCER_PAGES.codex.url, "_blank", "noreferrer", "Open codex-lb"],
  [BALANCER_PAGES.gemini.url, "_blank", "noreferrer", "Open CLIProxyAPI"],
];
const usagePageResetLinks = [RESET_NEWS_SOURCES.si, RESET_NEWS_SOURCES.when].map((source) => [source.url, "_blank", "noreferrer", source.name]);
const usagePageReady = (resetNews?: ResetNewsStatus): UsageReading => ({
  kind: "ready",
  providers: { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } },
  balancers: { claude: { machine: "gateway-box" }, codex: { machine: "gateway-box" }, gemini: { machine: "gateway-box" } },
  ...(resetNews === undefined ? {} : { resetNews }),
});

void test("the Usage page shows an announced reset beside the balancer links", async () => {
  const browser = await chromium.launch();
  try {
    const cases: Array<readonly [string, ResetNewsStatus, string]> = [
      ["one provider", { si: "read", when: "read", announced: ["codex"] }, "Codex reset announced"],
      ["two providers", { si: "read", when: "read", announced: ["codex", "gemini"] }, "Codex, Gemini reset announced"],
    ];
    for (const [label, resetNews, headline] of cases) {
      const shown = await shownUsagePage(browser, usagePageReady(resetNews));
      assert.ok(shown.text.includes(headline), label);
      assert.deepEqual(shown.links, [...usagePageResetLinks, ...usagePageBalancerLinks], label);
    }
  } finally {
    await browser.close();
  }
});

void test("the Usage page shows unread reset news, and nothing extra when it is quiet or absent", async () => {
  const browser = await chromium.launch();
  try {
    const cases: Array<readonly [string, ResetNewsStatus | undefined, string | undefined]> = [
      ["absent", undefined, undefined],
      ["quiet", { si: "read", when: "read", announced: [] }, undefined],
      ["both unread", { si: "unread", when: "unread", announced: [] }, "Reset news not read"],
      ["quiet with posts", { si: "read", when: "read", posts: "read", announced: [] }, undefined],
      ["nothing read", { si: "unread", when: "unread", posts: "unpaid", announced: [] }, "Reset news not read · SocialData unpaid"],
      ["only posts incomplete", { si: "unread", when: "unread", posts: "incomplete", announced: [] }, "Reset news read · SI Resets not read · WhenAIReset not read · SocialData incomplete"],
      ["posts unpaid", { si: "read", when: "read", posts: "unpaid", announced: [] }, "Reset news read · SocialData unpaid"],
      ["only posts read", { si: "unread", when: "unread", posts: "read", announced: [] }, "Reset news read · SI Resets not read · WhenAIReset not read"],
      ["SI Resets unread", { si: "unread", when: "read", announced: ["codex"] }, "Codex reset announced · SI Resets not read"],
      ["WhenAIReset unread", { si: "read", when: "unread", announced: [] }, "Reset news read · WhenAIReset not read"],
    ];
    for (const [label, resetNews, headline] of cases) {
      const shown = await shownUsagePage(browser, usagePageReady(resetNews));
      if (headline === undefined) {
        assert.equal(shown.text.some((line) => line.includes("Reset news") || line.includes("reset announced")), false, label);
        assert.deepEqual(shown.links, usagePageBalancerLinks, label);
      } else {
        assert.ok(shown.text.includes(headline), label);
        const posts = RESET_NEWS_SOURCES.posts;
        const postLinks = resetNews?.posts === undefined ? [] : [[posts.url, "_blank", "noreferrer", posts.name]];
        assert.deepEqual(shown.links, [...usagePageResetLinks, ...postLinks, ...usagePageBalancerLinks], label);
      }
    }
  } finally {
    await browser.close();
  }
});

void test("the Usage page shows reset news beside a status line", async () => {
  const browser = await chromium.launch();
  const unconfigured = { claude: { status: "unconfigured" }, codex: { status: "unconfigured" } } as const;
  try {
    const cases: Array<readonly [string, UsageReading, string, string]> = [
      ["no balancers", { kind: "ready", providers: unconfigured, balancers: {},
        resetNews: { si: "read", when: "read", announced: ["codex"] } }, "No shared accounts in use", "Codex reset announced"],
      ["balancers unknown", { kind: "ready", providers: unconfigured,
        resetNews: { si: "unread", when: "unread", announced: [] } }, "Usage unavailable", "Reset news not read"],
    ];
    for (const [label, usage, status, headline] of cases) {
      const shown = await shownUsagePage(browser, usage);
      assert.ok(shown.text.includes(status), label);
      assert.ok(shown.text.includes(headline), label);
      assert.deepEqual(shown.links, usagePageResetLinks, label);
    }
    const quiet = await shownUsagePage(browser, { kind: "ready", providers: unconfigured, balancers: {},
      resetNews: { si: "read", when: "read", announced: [] } });
    assert.ok(quiet.text.includes("No shared accounts in use"), "quiet");
    assert.deepEqual(quiet.links, [], "quiet");
  } finally {
    await browser.close();
  }
});

void test("provider key refusal reports when the device key was saved first", async () => {
  const [module] = await loadWebSsrModules(["/src/features/settings/providers/GeminiKeys.tsx"]);
  const notice = (module as { providerKeyNotice: typeof providerKeyNotice }).providerKeyNotice;
  const request = { op: "add", balancer: "gemini", key: "test-value" } as const;
  const reply = { status: "unavailable", reason: PERSON_CHECK_REFUSED } as const;
  assert.equal(notice(request, reply, PROVIDER_KEYS_REASON_TEXT, true), "Device key saved. Provider key save cancelled.");
  assert.equal(notice(request, reply, PROVIDER_KEYS_REASON_TEXT), PROVIDER_KEYS_REASON_TEXT[PERSON_CHECK_REFUSED]);
  assert.equal(notice(request, { ...reply, message: "Host refusal" }, PROVIDER_KEYS_REASON_TEXT, true), "Device key saved. Host refusal");
  assert.equal(notice(request, { ...reply, reason: "write-refused" }, PROVIDER_KEYS_REASON_TEXT, true), "Device key saved. Not added");
});
