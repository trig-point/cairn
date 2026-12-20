import type { Page } from "playwright";

import { WEB_TEST_HANG_CEILING_MS } from "./smoke-runtime.mts";

const APP_MENU_SELECTOR = '[data-walk="app-menu"]';

/**
 * Spawn, corpus and settings sit in the app bar menu. This opens the menu when the link is not
 * already on screen, so a timed click that follows measures the navigation and not the menu.
 */
export async function revealAppMenuLink(page: Page, selector: string, timeout = WEB_TEST_HANG_CEILING_MS): Promise<void> {
  const link = page.locator(selector).first();
  if (await link.isVisible()) {
    return;
  }
  await page.locator(APP_MENU_SELECTOR).click({ timeout });
  await link.waitFor({ state: "visible", timeout });
}

export async function clickAppMenuLink(page: Page, selector: string, timeout = WEB_TEST_HANG_CEILING_MS): Promise<void> {
  await revealAppMenuLink(page, selector, timeout);
  await page.locator(selector).first().click({ timeout });
}

/** The fleet shell is up once its app bar menu button is, whatever the range. */
export async function waitForAppMenu(page: Page, timeout = WEB_TEST_HANG_CEILING_MS): Promise<void> {
  await page.locator(APP_MENU_SELECTOR).waitFor({ timeout });
}
