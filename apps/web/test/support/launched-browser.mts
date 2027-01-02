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
  let context = cachedContexts.get(key);
  if (context === undefined || context.pages().length > 0) {
    context = await browser.newContext({ hasTouch: touch, isMobile: touch });
    cachedContexts.set(key, context);
  }
  await context.clearCookies();
  const page = await context.newPage();
  await page.setViewportSize(options.viewport ?? (touch ? { width: 390, height: 844 } : { width: 1280, height: 720 }));
  await page.goto(`${sharedWebTestServerUrl()}${WEB_TEST_BLANK_PAGE_PATH}`, { waitUntil: "load" });
  const databaseNames = await page.evaluate(async () => {
    localStorage.clear();
    sessionStorage.clear();
    if (typeof indexedDB === "undefined" || typeof indexedDB.databases !== "function") return [];
    const names = (await indexedDB.databases()).map(({ name }) => name).filter((name): name is string => name !== undefined && name !== "");
    if (names.length === 0) return [];
    const status = new Map<string, string>();
    (window as unknown as { __cairnDbDeletes?: Map<string, string> }).__cairnDbDeletes = status;
    for (const name of names) {
      status.set(name, "pending");
      const request = indexedDB.deleteDatabase(name);
      request.onsuccess = () => { status.set(name, "done"); };
      request.onerror = () => { status.set(name, `error:${request.error?.message ?? "unknown"}`); };
      request.onblocked = () => { status.set(name, "blocked"); };
    }
    return names;
  });
  if (databaseNames.length > 0) {
    try {
      await page.waitForFunction((names) => {
        const status = (window as unknown as { __cairnDbDeletes?: Map<string, string> }).__cairnDbDeletes;
        return names.every((name) => status?.get(name) !== "pending" && status?.get(name) !== "blocked");
      }, databaseNames, { timeout: WEB_TEST_HANG_CEILING_MS });
    } catch (error) {
      const stuck = await page.evaluate((names) => {
        const status = (window as unknown as { __cairnDbDeletes?: Map<string, string> }).__cairnDbDeletes;
        return names.filter((name) => status?.get(name) === "pending" || status?.get(name) === "blocked");
      }, databaseNames);
      throw new Error(`Timed out deleting IndexedDB databases: ${stuck.join(", ")}`, { cause: error });
    }
    const failed = await page.evaluate((names) => {
      const status = (window as unknown as { __cairnDbDeletes?: Map<string, string> }).__cairnDbDeletes;
      delete (window as unknown as { __cairnDbDeletes?: Map<string, string> }).__cairnDbDeletes;
      return names.filter((name) => status?.get(name) !== "done").map((name) => `${name} (${status?.get(name) ?? "unknown"})`);
    }, databaseNames);
    if (failed.length > 0) throw new Error(`Failed to delete IndexedDB databases: ${failed.join(", ")}`);
  }
  return page;
}
