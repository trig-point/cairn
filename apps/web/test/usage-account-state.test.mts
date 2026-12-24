import assert from "node:assert/strict";
import test, { before } from "node:test";
import type { ProviderAccountsResult } from "@cairn/contract";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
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
  } }, { status: "available", observedAt, accounts: [live("Work", "a"), live("Work", "b"), live(null, "c")] }));
  assert.match(rows[1] ?? "", />Work \(1\)<.*>Work \(2\)<.*>Unnamed account 1</su);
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
