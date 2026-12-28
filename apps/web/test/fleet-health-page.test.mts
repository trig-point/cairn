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
      { nodeId: "test-host", balancer: "claude", reason: "store-unreadable", removedNodeIds: [], withoutKeyNodeIds: [] },
      { nodeId: "test-host", balancer: "codex", reason: "container-mismatch", removedNodeIds: ["a-machine-taken-out-of-the-fleet"], withoutKeyNodeIds: ["a-machine-just-added"] },
      { nodeId: "test-host", balancer: "gemini", reason: "no-answer", removedNodeIds: [], withoutKeyNodeIds: [] },
    ]), readings);
    const row = (route: string) => page.locator("li", { hasText: `test-host · ${route}` });
    assert.match(await row("claude").innerText(), /Reachable/u);
    const claudeReason = row("claude").getByRole("button", { name: "Cannot manage keys" });
    await claudeReason.tap();
    await page.getByRole("dialog", { name: "Reason" }).getByText("Key store unreadable").waitFor();
    await page.keyboard.press("Escape");
    await page.getByRole("dialog", { name: "Reason" }).waitFor({ state: "detached" });
    // The popover gives the focus back in a timer after it has left the page; that would close a reason opened before it.
    await claudeReason.and(page.locator(":focus")).waitFor();
    await row("codex").getByRole("button", { name: "Key left: a-machine-taken-out-of-the-fleet · No key: a-machine-just-added" }).press("Enter");
    await page.getByRole("dialog", { name: "Reason" }).getByText("Unexpected container").waitFor();
    await page.keyboard.press("Escape");
    // Gemini has no probe row here, and its line shows all the same.
    assert.equal(await row("gemini").getByRole("button", { name: "Cannot manage keys" }).count(), 1);
    await page.setViewportSize({ width: 1280, height: 800 });
  } finally {
    await closeDashboardPage(page);
  }
});

void test("an absent key check reads as not checked where a gateway is configured, and as nothing without one", async () => {
  const page = await openDashboardPage(browser, { width: 390, height: 844 }, { route: "/fleet/health", health: true });
  try {
    await page.getByRole("heading", { name: "Fleet Health" }).waitFor();
    await page.waitForFunction(() => window.publishStoryHealth !== undefined);
    await page.evaluate((rows) => window.publishStoryHealth!(rows), readings);
    await page.getByText("Keys not checked").first().waitFor();
    assert.equal(await page.getByText("Keys not checked").count(), 2);
    await page.getByRole("button", { name: "Refresh" }).click();
    const withoutGateway: FleetHealthSnapshotMessage["readings"] = [readings[0]!,
      { kind: "inference-gateway", nodeId: "test-host", source: "fleet-config", state: "disabled", reason: "not-configured", ...fresh }];
    await page.evaluate((rows) => window.publishStoryHealth!(rows), withoutGateway);
    await page.getByText("Disabled").waitFor();
    assert.equal(await page.getByText("Keys not checked").count(), 0);
  } finally {
    await closeDashboardPage(page);
  }
});

const memberFeed = (nodeId: string): FleetHealthSnapshotMessage["readings"][number] =>
  ({ kind: "member-feed", nodeId, source: "feed-authority", state: "live", ...fresh });
const sections = async (route: string, rows: FleetHealthSnapshotMessage["readings"]) => {
  const page = await openDashboardPage(browser, { width: 390, height: 844 }, { route, health: true });
  try {
    await page.waitForFunction(() => window.publishStoryHealth !== undefined);
    await page.evaluate((readingRows) => window.publishStoryHealth!(readingRows), rows);
    await page.getByRole("heading", { name: "Services" }).waitFor();
    return {
      headings: await page.locator("main h2, main h3").allInnerTexts(),
      allMembers: await page.getByRole("link", { name: "All members" }).count(),
      missed: await page.getByText("No health section").count(),
    };
  } finally {
    await closeDashboardPage(page);
  }
};

void test("one computer stands on Fleet Health as the host, with no Members section", async () => {
  const shown = await sections("/fleet/health", [readings[0]!, memberFeed("test-host")]);
  assert.deepEqual(shown.headings, ["Services", "Host", "test-host"]);
});

void test("beside other machines the host comes first under Host, and the member filter and the hash still reach it", async () => {
  const rows = [memberFeed("another"), readings[0]!, memberFeed("test-host")];
  assert.deepEqual((await sections("/fleet/health", rows)).headings, ["Services", "Host", "test-host", "Members", "another"]);
  assert.deepEqual(await sections("/fleet/health?member=test-host", rows),
    { headings: ["Services", "Host", "test-host"], allMembers: 1, missed: 0 });
  assert.deepEqual(await sections("/fleet/health?member=another", rows),
    { headings: ["Services", "Members", "another"], allMembers: 1, missed: 0 });
  assert.equal((await sections("/fleet/health#test-host", rows)).missed, 0);
});

void test("each machine shows its free disk space, a low one is marked, and an unread or old reading is not read", async () => {
  const page = await openDashboardPage(browser, { width: 390, height: 844 }, { route: "/fleet/health", health: true });
  const space = (freeBytes: number, low: boolean) => ({ freeBytes, totalBytes: 926e9, limitBytes: 46e9, low, recovered: !low });
  const disks: NonNullable<FleetHealthSnapshotMessage["disks"]> = [
    { nodeId: "test-host", name: "test-host", use: "state", ...fresh, space: space(300e9, false) }, { nodeId: "test-host", name: "test-host", use: "lanes", ...fresh, space: space(291e6, true) },
    { nodeId: "failed", name: "failed", use: "state", ...fresh }, { nodeId: "old", name: "old", use: "state", ageMs: 90_000, expiresInMs: 0, space: space(1e9, true) },
  ];
  const nodes = ["test-host", "failed", "old", "no-row"];
  try {
    await page.waitForFunction(() => window.publishStoryHealth !== undefined);
    await page.evaluate(({ rows, diskRows }) => window.publishStoryHealth!(rows, undefined, diskRows),
      { rows: [readings[0]!, ...nodes.map(memberFeed)], diskRows: disks });
    await page.getByRole("heading", { name: "Services" }).waitFor();
    const shown = await Promise.all(nodes.map(async nodeId =>
      (await page.getByRole("region", { name: nodeId }).locator("li", { hasText: "isk" }).allInnerTexts()).map(text => text.split(/\s*\n\s*/u))));
    assert.deepEqual(shown, [[["Disk", "300 GB free of 926 GB"], ["Lanes disk", "Low", "291 MB free of 926 GB"]],
      [["Disk", "Not read"]], [["Disk", "Not read"]], [["Disk", "Not read"]]]);
  } finally {
    await closeDashboardPage(page);
  }
});
