import assert from "node:assert/strict";
import { test } from "node:test";
import { parseMuseUsage, readMuseUsage } from "../src/muse-usage.ts";

// The reply `muse usage --json` gave on Dec 27.
const REPLY = JSON.stringify({ schemaVersion: 1, allowance: { tier: "Muse Code Max Usage",
  window: { usedPercent: 2, resetsAtMs: 1793306726000 }, weekly: { usedPercent: 26, resetsAtMs: 1793577600000 },
  asOfMs: 1793301503920, source: "mint" }, reason: null, hint: null });

void test("a real Muse reply gives the tier, both percentages and their times", () => {
  assert.deepEqual(parseMuseUsage(REPLY), { status: "read", tier: "Muse Code Max Usage", measuredAt: new Date(1793301503920).toISOString(),
    fiveHour: { percentUsed: 2, resetAt: new Date(1793306726000).toISOString() },
    weekly: { percentUsed: 26, resetAt: new Date(1793577600000).toISOString() } });
});

void test("signed out, malformed and not installed each read as their reason, never as 0 percent", async () => {
  const unavailable = (reason: string) => ({ status: "unavailable", reason });
  assert.deepEqual(parseMuseUsage("not logged in: run `muse login` first"), unavailable("signed-out"));
  assert.deepEqual(parseMuseUsage(JSON.stringify({ schemaVersion: 1, allowance: null, reason: "not logged in" })), unavailable("signed-out"));
  for (const reply of ["{", REPLY.replace('"usedPercent":2,', ""), REPLY.replace('"schemaVersion":1', '"schemaVersion":2'),
    REPLY.replace("Muse Code Max Usage", "someone@example.com")]) {
    assert.deepEqual(parseMuseUsage(reply), unavailable("failed"));
  }
  assert.deepEqual(await readMuseUsage({ environment: {}, platform: process.platform, signal: new AbortController().signal,
    resolve: () => Promise.resolve({ found: false, command: "muse", absent: true, detail: "" }) }), unavailable("not-installed"));
});
