import type { ReactNode } from "react";
import { chromium, type Browser, type Page } from "playwright";

import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

export const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };

export interface PageStoryHarnessModule {
  readonly act: (callback: () => void | Promise<void>) => Promise<void>;
  readonly createRoot: (container: HTMLElement) => { readonly render: (children: ReactNode) => void };
  readonly createPageStory: (initialEntry: string, scenario: "allLive" | "orchestratorWithQuestion") => ReactNode;
}

export async function withBrowser(run: (browser: Browser) => Promise<void>): Promise<void> {
  const browser = await chromium.launch({ headless: true });
  try {
    await run(browser);
  } finally {
    await browser.close();
  }
}

export function readLayoutRange(page: Page): Promise<string | null> {
  return page.locator("[data-layout-range]").first().getAttribute("data-layout-range");
}

/**
 * Waits for the window to reach the new width, then two frames: media query change events fire in
 * the frame's rendering step and the hook's store update renders synchronously. Reading earlier
 * would see the attribute from before the resize whenever a step keeps the range.
 */
export async function resizeAndReadRange(page: Page, width: number, height = 915): Promise<string | null> {
  await page.setViewportSize({ width, height });
  await page.waitForFunction((targetWidth) => window.innerWidth === targetWidth, width);
  await page.evaluate(() => new Promise<void>((settle) => {
    requestAnimationFrame(() => requestAnimationFrame(() => settle()));
  }));
  return readLayoutRange(page);
}
