import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { FleetHealthSnapshotMessage } from "@cairn/contract";
import { chromium, type Browser } from "playwright";

import { closeDashboardPage, openDashboardPage } from "./support/fleet-dashboard-page.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const fresh = { ageMs: 0, expiresInMs: 90_000 };
const readings: FleetHealthSnapshotMessage["readings"] = [
  { kind: "host", nodeId: "test-host", source: "host-reply", state: "live", ...fresh },
  { kind: "inference-gateway", nodeId: "test-host", route: "claude", source: "connector-probe", state: "live", ...fresh },
  { kind: "inference-gateway", nodeId: "test-host", route: "codex", source: "connector-probe", state: "live", ...fresh },
];

let browser: Browser;
before(async () => { browser = await chromium.launch(); }, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => { await browser.close(); });

void test("a balancer that cannot manage keys says so on its live row, with the reason by tap and by keyboard", async () => {
  const page = await openDashboardPage(browser, { width: 390, height: 844 },
    { route: "/fleet/health", health: true, context: { hasTouch: true, isMobile: true } });
  try {
    await page.getByRole("heading", { name: "Fleet Health" }).waitFor();
    await page.waitForFunction(() => window.publishStoryHealth !== undefined);
    await page.evaluate((rows) => window.publishStoryHealth!(rows, [
      { nodeId: "test-host", balancer: "claude", reason: "store-unreadable", removedNodeIds: [] },
      { nodeId: "test-host", balancer: "codex", reason: "container-mismatch", removedNodeIds: ["a-machine-taken-out-of-the-fleet"] },
      { nodeId: "test-host", balancer: "gemini", reason: "no-answer", removedNodeIds: [] },
    ]), readings);
    const row = (route: string) => page.locator("li", { hasText: `test-host · ${route}` });
    assert.match(await row("claude").innerText(), /Reachable/u);
    await row("claude").getByRole("button", { name: "Cannot manage keys" }).tap();
    await page.getByRole("dialog", { name: "Reason" }).getByText("Key store unreadable").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Reason" }).waitFor({ state: "detached" });
    await row("codex").getByRole("button", { name: "Key left: a-machine-taken-out-of-the-fleet" }).press("Enter");
    await page.getByRole("dialog", { name: "Reason" }).getByText("Unexpected container").waitFor();
    await page.keyboard.press("Escape");
    // Gemini has no probe row here, and its line shows all the same.
    assert.equal(await row("gemini").getByRole("button", { name: "Cannot manage keys" }).count(), 1);
  } finally {
    await closeDashboardPage(page);
  }
});
