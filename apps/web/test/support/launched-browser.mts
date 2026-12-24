import { after, before } from "node:test";
import { chromium, type Browser } from "playwright";

import { WEB_TEST_HANG_CEILING_MS } from "./smoke-runtime.mts";

export let browser: Browser;

/** Launches one browser for the calling test file and closes it after its last case. */
export function launchBrowser(): void {
  before(async () => { browser = await chromium.launch({ headless: true }); }, { timeout: WEB_TEST_HANG_CEILING_MS });
  after(async () => { await browser.close(); });
}
