import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { LIFTED_STOPS_API_PATH } from "@cairn/contract/lifted-stops";
import { PRODUCT_NAME } from "@cairn/contract/config-values";
import { GITHUB_ACCESS_SECTION_ID, GITHUB_APPS_PATH, LINEAR_ACCESS_SECTION_ID, SIDECAR_HEALTHZ_PATH, STUCK_STARTS_SECTION_ID } from "@cairn/contract";
import { categoryForHash, resolveInitialSettingsCategory, searchHasGitHubAppCode, SETTINGS_ANCHOR_TO_CATEGORY, SETTINGS_CATEGORIES } from "../src/app/pages/settingsCategories.ts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

interface PageStoryHarnessModule {
  readonly act: (cb: () => void | Promise<void>) => Promise<void>;
  readonly createRoot: (el: Element) => { render(el: unknown): void };
  readonly createPageStory: (entry: string, scenario: "allLive", options?: Record<string, unknown>) => unknown;
}
const EXPECTED_CATEGORY_LABELS = ["Appearance", "Display & Chat", "Models", "Providers", "GitHub & Linear", "External Apps", "Machines & Fleet", "Safety & Access"];
let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); }, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => { await browser.close(); });

async function mountStoryOnPage(page: Page, entry: string): Promise<void> {
  await page.evaluate(async ({ origin, storyEntry }) => {
    const harness = await import(`${origin}/session-replacement-browser-harness.js`) as unknown as PageStoryHarnessModule;
    const container = document.createElement("div");
    document.body.replaceChildren(container);
    await harness.act(() => {
      harness.createRoot(container).render(harness.createPageStory(storyEntry, "allLive", {
        accessSession: true,
        stuckStarts: (command: { nodeId: string }) => Promise.resolve({ type: "agent.spawn.stuck.listed", requestId: "r1", nodeId: command.nodeId, starts: [] }),
      }));
    });
  }, { origin: sharedWebTestServerUrl(), storyEntry: entry });
  await page.getByRole("heading", { name: "Settings", exact: true }).waitFor();
}

async function openSettingsStory(viewport: { width: number; height: number }, entry: string): Promise<{ page: Page; close: () => Promise<void> }> {
  const context = await browser.newContext({ viewport });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.route(`**${SIDECAR_HEALTHZ_PATH}`, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ status: "ok", version: "0.26.0", build: "5c040ab496adddb149a7594cf52b5693eb7fd40f", ready: true }) }));
  await page.route((url) => url.pathname === GITHUB_APPS_PATH, (route) => route.fulfill({ status: 200, contentType: "application/json", body: JSON.stringify({ apps: [], unreadable: [] }) }));
  await page.route((url) => url.pathname === LIFTED_STOPS_API_PATH || url.pathname.startsWith("/api/"), (route) => route.fulfill({ status: 404, contentType: "application/json", body: "{}" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await mountStoryOnPage(page, entry);
  return { page, close: () => context.close() };
}

void test("settings anchor lookup table covers all six anchors and resolves OAuth return", () => {
  assert.deepEqual(SETTINGS_ANCHOR_TO_CATEGORY, { [GITHUB_ACCESS_SECTION_ID]: "github-linear", [LINEAR_ACCESS_SECTION_ID]: "github-linear", "github-apps": "github-linear", "external-apps": "external-apps", models: "models", [STUCK_STARTS_SECTION_ID]: "safety-access" });
  assert.deepEqual(Object.keys(SETTINGS_ANCHOR_TO_CATEGORY).sort(), ["external-apps", "github-access", "github-apps", "linear-access", "models", "stuck-starts"]);
  assert.deepEqual([categoryForHash("#github-access"), categoryForHash("linear-access"), categoryForHash("#safety-access"), categoryForHash("#providers"), categoryForHash("#machines-fleet"), categoryForHash("#unknown-anchor")], ["github-linear", "github-linear", "safety-access", "providers", "machines-fleet", undefined]);
  assert.deepEqual([searchHasGitHubAppCode("?code=abc&state=xyz"), searchHasGitHubAppCode("?code=abc"), searchHasGitHubAppCode("")], [true, true, false]);
  assert.deepEqual([resolveInitialSettingsCategory("", true), resolveInitialSettingsCategory("#models", true), resolveInitialSettingsCategory("", false)], ["github-linear", "models", "appearance"]);
  assert.deepEqual(SETTINGS_CATEGORIES.map((entry) => entry.label), EXPECTED_CATEGORY_LABELS);
});

void test("Settings flat left rail switches categories, shows accurate scope badges without rail subtext, pins version footer, and keeps Fleet settings Models", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const { page, close } = await openSettingsStory({ width: 1440, height: 900 }, "/settings");
  try {
    assert.equal(await page.locator('aside.fleet-rail, [aria-label="Fleet"]').count(), 0);
    const rail = page.locator("[data-settings-rail]");
    const railButtons = rail.getByRole("button");
    const visibleBadges = page.locator("[data-scope-badge]").filter({ visible: true });
    assert.deepEqual(await railButtons.allTextContents(), EXPECTED_CATEGORY_LABELS);
    assert.equal(await rail.locator("h2, h3, hr").count(), 0);
    for (const [label, scopes] of [
      ["Appearance", ["This browser"]], ["Display & Chat", ["This browser"]], ["Models", ["Fleet-wide"]], ["Providers", ["Fleet-wide"]],
      ["GitHub & Linear", ["Host"]], ["External Apps", ["Host"]], ["Machines & Fleet", ["Fleet-wide"]], ["Safety & Access", ["Fleet-wide", "Fleet-wide", "Fleet-wide"]],
    ] as const) {
      await rail.getByRole("button", { name: label, exact: true }).click();
      assert.deepEqual(await visibleBadges.allTextContents(), [...scopes], label);
    }
    await page.getByRole("heading", { name: "Agent documents", exact: true }).waitFor();
    assert.equal(await page.getByText("Corpus approval unavailable", { exact: true }).isVisible(), true);
    await page.getByRole("heading", { name: "Starts that have to wait", exact: true }).waitFor();
    await page.getByText("Stops can't be read", { exact: true }).waitFor();
    await rail.getByRole("button", { name: "Machines & Fleet", exact: true }).click();
    await page.getByRole("heading", { name: "Fleet settings", exact: true }).waitFor();
    assert.equal(await page.getByRole("heading", { name: "Models", exact: true }).isVisible(), true);
    await page.getByRole("tab", { name: "orbit", exact: true }).click();
    assert.deepEqual(await visibleBadges.allTextContents(), ["Machine: orbit"]);
    await page.getByRole("tab", { name: "Fleet defaults", exact: true }).click();
    assert.deepEqual(await visibleBadges.allTextContents(), ["Fleet-wide"]);
    const version = rail.locator("[data-version-stamp]");
    await version.waitFor();
    assert.equal(await version.textContent(), `${PRODUCT_NAME} v0.26.0 (5c040ab4)`);
    const [railBox, versionBox, lastButtonBox] = await Promise.all([rail.boundingBox(), version.boundingBox(), railButtons.last().boundingBox()]);
    assert.ok(railBox !== null && versionBox !== null && lastButtonBox !== null && versionBox.y > lastButtonBox.y + lastButtonBox.height + 100 && Math.abs((railBox.y + railBox.height) - (versionBox.y + versionBox.height)) <= 24);
  } finally { await close(); }
});

void test("switching Settings categories preserves unsaved input and machine tab state", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const { page, close } = await openSettingsStory({ width: 1440, height: 900 }, "/settings");
  try {
    const rail = page.locator("[data-settings-rail]");
    await rail.getByRole("button", { name: "GitHub & Linear", exact: true }).click();
    const ownerInput = page.locator("#github-apps").getByLabel("Owner").first();
    await ownerInput.fill("draft-org");
    await rail.getByRole("button", { name: "Machines & Fleet", exact: true }).click();
    await page.getByRole("tab", { name: "orbit", exact: true }).click();
    await rail.getByRole("button", { name: "Appearance", exact: true }).click();
    assert.deepEqual([await ownerInput.isVisible(), await page.getByRole("textbox", { name: "Owner" }).count()], [false, 0]);
    await rail.getByRole("button", { name: "GitHub & Linear", exact: true }).click();
    assert.equal(await ownerInput.inputValue(), "draft-org");
    await rail.getByRole("button", { name: "Machines & Fleet", exact: true }).click();
    assert.equal(await page.getByRole("tab", { name: "orbit", exact: true }).getAttribute("aria-selected"), "true");
  } finally { await close(); }
});

void test("Settings deep links and OAuth return activate the matching category without trapping navigation", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const cases = [
    ["/settings#github-access", "github-linear", "#github-access"], ["/settings#linear-access", "github-linear", "#linear-access"],
    ["/settings#github-apps", "github-linear", "#github-apps"], ["/settings#external-apps", "external-apps", "#external-apps"],
    ["/settings#models", "models", "#models"], ["/settings#stuck-starts", "safety-access", "#stuck-starts"],
    ["/settings#safety-access", "safety-access", "#stuck-starts"], ["/settings#providers", "providers", "#providers-heading"],
    ["/settings#machines-fleet", "machines-fleet", "#fleet-settings-heading"], ["/settings?code=abc&state=xyz", "github-linear", "#github-apps"],
  ] as const;
  const { page, close } = await openSettingsStory({ width: 1440, height: 900 }, "/settings");
  try {
    for (const [entry, categoryId, selector] of cases) {
      await mountStoryOnPage(page, entry);
      assert.equal(await page.locator(`[data-settings-rail] [data-settings-category="${categoryId}"]`).getAttribute("aria-current"), "page", entry);
      await page.locator(selector).waitFor();
    }
    await page.locator('[data-settings-rail] [data-settings-category="appearance"]').click();
    assert.equal(await page.locator('[data-settings-rail] [data-settings-category="appearance"]').getAttribute("aria-current"), "page");
    await mountStoryOnPage(page, "/settings#models");
    await page.locator("#models").waitFor();
    await page.evaluate(() => { window.location.hash = "#github-access"; });
    await page.locator("#github-access").waitFor();
    assert.equal(await page.locator('[data-settings-rail] [data-settings-category="github-linear"]').getAttribute("aria-current"), "page");
  } finally { await close(); }
});

void test("Settings on phone shows 44px category buttons with no page horizontal overflow, scrolls active pill into view, and renders bottom version footer", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const { page, close } = await openSettingsStory({ width: 390, height: 844 }, "/settings#stuck-starts");
  try {
    assert.equal(await page.locator("[data-settings-rail]").count(), 0);
    const nav = page.locator("[data-settings-phone-nav]");
    const pills = nav.getByRole("button");
    assert.deepEqual(await pills.allTextContents(), EXPECTED_CATEGORY_LABELS);
    for (let index = 0; index < EXPECTED_CATEGORY_LABELS.length; index += 1) {
      const box = await pills.nth(index).boundingBox();
      assert.ok(box !== null && box.height >= 44, `${EXPECTED_CATEGORY_LABELS[index]} height=${String(box?.height)}`);
    }
    const [navBox, activeBox] = await Promise.all([nav.boundingBox(), nav.locator('[aria-current="page"]').boundingBox()]);
    assert.ok(navBox !== null && activeBox !== null && activeBox.x >= navBox.x - 1 && activeBox.x + activeBox.width <= navBox.x + navBox.width + 1);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth) <= 0);
    await nav.getByRole("button", { name: "Display & Chat", exact: true }).click();
    await page.getByRole("heading", { name: "Interface zoom", exact: true }).waitFor();
    await page.locator("main [data-version-stamp]").waitFor();
  } finally { await close(); }
});
