import assert from "node:assert/strict";
import { dirname } from "node:path";
import { mkdir } from "node:fs/promises";
import test from "node:test";

import { chromium, type Browser, type Page } from "playwright";

import { webConfig } from "../src/app/config.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { closeStaticServer, startStaticServer, type StaticServer } from "./support/static-server.mts";
import { openStorybookBuild, type StorybookBuild } from "./support/storybook-build.mts";

const storyId = "spawn-spawnform--reset-form";
const renderTimeoutMs = WEB_TEST_HANG_CEILING_MS;
const screenshotPath = process.env.CAIRN_SPAWN_FORM_COPY_SCREENSHOT_PATH;

function storyUrl(port: number): string {
  return `http://127.0.0.1:${String(port)}/iframe.html?id=${encodeURIComponent(storyId)}&viewMode=story&globals=theme:light`;
}

async function openResetFormStory(browser: Browser, staticServer: StaticServer): Promise<Page> {
  const page = await browser.newPage({ colorScheme: "light" });
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.goto(storyUrl(staticServer.port), { timeout: renderTimeoutMs, waitUntil: "load" });
  await page.locator("#storybook-root > *").first().waitFor({ state: "attached", timeout: renderTimeoutMs });
  return page;
}

async function captureScreenshot(page: Page): Promise<void> {
  if (screenshotPath === undefined || screenshotPath.length === 0) {
    return;
  }
  await mkdir(dirname(screenshotPath), { recursive: true });
  await page.screenshot({ path: screenshotPath, fullPage: true });
  console.log(`spawn-form-copy-screenshot ${screenshotPath}`);
}

async function withSpawnFormStory(
  callback: (page: Page) => Promise<void>,
): Promise<void> {
  let storybookBuild: StorybookBuild | undefined;
  let browser: Browser | undefined;
  let staticServer: StaticServer | undefined;
  try {
    storybookBuild = await openStorybookBuild("cairn-spawn-form-copy-storybook-");
    staticServer = await startStaticServer(storybookBuild.directory);
    browser = await chromium.launch({ headless: true });
    const page = await openResetFormStory(browser, staticServer);
    try {
      await callback(page);
    } finally {
      await page.close();
    }
  } finally {
    await browser?.close();
    if (staticServer !== undefined) {
      await closeStaticServer(staticServer.server);
    }
    await storybookBuild?.release();
  }
}

void test("Reset form clears the visible name and stored draft", async () => {
  await withSpawnFormStory(async (page) => {
    const resetButton = page.getByRole("button", { name: "Reset form", exact: true });
    await resetButton.waitFor({ state: "visible", timeout: renderTimeoutMs });
    await captureScreenshot(page);

    const nameInput = page.locator("#spawn-name");
    await nameInput.fill("draft-to-forget");
    await page.waitForFunction(
      (storageKey) => window.sessionStorage.getItem(storageKey)?.includes('"name":"draft-to-forget"') === true,
      webConfig.spawnDraftStorageKey,
      { timeout: renderTimeoutMs },
    );
    const storedDraftBeforeReset = await page.evaluate(
      (storageKey) => window.sessionStorage.getItem(storageKey),
      webConfig.spawnDraftStorageKey,
    );
    assert.ok(storedDraftBeforeReset?.includes('"name":"draft-to-forget"'));

    await resetButton.click();
    await page.waitForFunction(
      (storageKey) => window.sessionStorage.getItem(storageKey) === null,
      webConfig.spawnDraftStorageKey,
      { timeout: renderTimeoutMs },
    );
    assert.equal(await nameInput.inputValue(), "");
    assert.equal(
      await page.evaluate(
        (storageKey) => window.sessionStorage.getItem(storageKey),
        webConfig.spawnDraftStorageKey,
      ),
      null,
    );
  });
});
