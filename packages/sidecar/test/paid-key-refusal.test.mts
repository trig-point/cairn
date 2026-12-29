import assert from "node:assert/strict";
import test from "node:test";
import type { ProviderAccountsResult } from "@cairn/contract";
import { GATEWAY_ROUTE_LABEL, type LaunchRoutes } from "@cairn/contract/fleet";
import { createPaidKeyRefusal } from "../src/gateway-accounts.ts";

const row = (displayLabel: string, paid: boolean) => ({ handle: "a".repeat(43), accountState: "off" as const, displayLabel, ...(paid ? { paidKey: { switchedOn: false } } : {}) });
const listed = (...accounts: ReturnType<typeof row>[]): ProviderAccountsResult => ({ status: "available", observedAt: "2026-12-25T00:00:00.000Z", accounts });
const gateway: LaunchRoutes = { claude: { route: "configured", label: GATEWAY_ROUTE_LABEL } };

void test("a paid start needs that exact paid row on a machine whose Claude goes through the gateway", async () => {
  const unread = "Paid keys could not be read. Try again.";
  const absent = "Paid key work is not in Settings.";
  for (const [name, routes, accounts, expected] of [
    ["the row is there, switched off", gateway, listed(row("paid-work", true)), undefined],
    ["only another key", gateway, listed(row("paid-other", true)), absent],
    ["a subscription with the same label", gateway, listed(row("paid-work", false)), absent],
    ["only subscriptions", gateway, listed(row("Personal", false)), absent],
    ["the list is unavailable", gateway, { status: "unavailable", reason: "unreachable" } as const, unread],
    ["the list was not asked", gateway, undefined, unread],
    ["no gateway on that machine", {}, listed(row("paid-work", true)), "This machine has no gateway for a paid key."],
    ["a gateway route that cannot be used", { claude: { route: "unusable", reason: "key file missing" } } as const, listed(row("paid-work", true)),
      "The claude launch route on machine member is unusable: key file missing"],
  ] as const) {
    const refusal = createPaidKeyRefusal({ launchRoutesFor: () => routes, listAccounts: () => Promise.resolve(accounts) });
    const result = await refusal("member", "work");
    assert.deepEqual(result, expected === undefined ? undefined : { message: expected, scope: expected === absent ? "start" : "machine" }, name);
  }
});
