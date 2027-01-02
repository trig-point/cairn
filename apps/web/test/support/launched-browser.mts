import { after, before } from "node:test";
import { chromium, type Browser, type BrowserContext, type Page } from "playwright";

import { sharedWebTestServerUrl, WEB_TEST_BLANK_PAGE_PATH } from "./shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./smoke-runtime.mts";

export let browser: Browser;
const cachedContexts = new Map<string, BrowserContext>();

/** Launches one browser for the calling test file and closes it after its last case. */
export function launchBrowser(): void {
  before(async () => { browser = await chromium.launch({ headless: true }); }, { timeout: WEB_TEST_HANG_CEILING_MS });
  after(async () => {
    cachedContexts.clear();
    await browser.close();
  });
}

/**
 * Opens a fresh page on the blank test document, sharing only the HTTP cache across same-kind contexts.
 * Clears cookies, storage, and IndexedDB so state from an earlier case cannot reach this one.
 */
export async function openCachedPage(
  options: Readonly<{ touch?: boolean; viewport?: { width: number; height: number } }> = {},
): Promise<Page> {
  const touch = options.touch ?? false;
  const key = touch ? "touch" : "desktop";
  const viewport = options.viewport ?? (touch ? { width: 390, height: 844 } : { width: 1280, height: 720 });
  let context = cachedContexts.get(key);
  if (context === undefined || context.pages().length > 0) {
    context = await browser.newContext({ hasTouch: touch, isMobile: touch });
    cachedContexts.set(key, context);
  }
  await context.clearCookies();
  let page = await context.newPage();
  await page.setViewportSize(viewport);
  await page.goto(`${sharedWebTestServerUrl()}${WEB_TEST_BLANK_PAGE_PATH}`, { waitUntil: "load" });
  const hasDatabase = await page.evaluate(async () => {
    localStorage.clear();
    sessionStorage.clear();
    return typeof indexedDB !== "undefined" && typeof indexedDB.databases === "function"
      && (await indexedDB.databases()).some(({ name }) => name !== undefined && name !== "");
  });
  if (hasDatabase) {
    await page.close();
    await context.close();
    context = await browser.newContext({ hasTouch: touch, isMobile: touch });
    cachedContexts.set(key, context);
    page = await context.newPage();
    await page.setViewportSize(viewport);
    await page.goto(`${sharedWebTestServerUrl()}${WEB_TEST_BLANK_PAGE_PATH}`, { waitUntil: "load" });
  }
  return page;
}
