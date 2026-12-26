import { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import type { RepositoryRow } from "@cairn/contract";
import { GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";

import type { MachineFeed } from "../../src/shared/fleet/model.ts";
import { sharedWebTestServerUrl } from "./shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./smoke-runtime.mts";
import { type Host, mount, serveHost, WINDOW } from "./architecture-page.mts";

export let browser: Browser;

export const CLOCK_START = Date.parse("2026-03-05T12:00:00Z");

/** Each test file that opens pages calls this once, for its own browser. */
export function useBrowser(): void {
  before(async () => {
    browser = await chromium.launch({ headless: true });
  }, { timeout: WEB_TEST_HANG_CEILING_MS });

  after(async () => {
    await browser.close();
  });
}

export const listed = (repository: string, onboarding: RepositoryRow["onboarding"], map: RepositoryRow["map"], lastReadAt: string | null): RepositoryRow =>
  ({ repository, onboarding, map, lastReadAt, lastSeenAt: "2026-03-04T20:30:00Z" });
export const PULL_REQUEST = `${GITHUB_WEB_ORIGIN}/octo/new-tool/pull/12`;

export async function onHost(host: Host, path: string, check: (page: Page, asked: string[]) => Promise<void>, clock = false, feeds: MachineFeed[] = [], hasTouch = false): Promise<void> {
  const context = await browser.newContext({ viewport: WINDOW, hasTouch });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    if (clock) {
      await page.clock.install({ time: CLOCK_START });
      // Real time passes until the pause lands, so the margin is the longest a case may take.
      await page.clock.pauseAt(CLOCK_START + WEB_TEST_HANG_CEILING_MS);
    }
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    const asked = await serveHost(page, host);
    await page.goto(`${sharedWebTestServerUrl()}${path}`, { waitUntil: "load" });
    await mount(page, feeds);
    await check(page, asked);
  } finally {
    await context.close();
  }
}

export const repositoryRow = (page: Page, repository: string) => page.locator(`tr[data-repository="${repository}"]`);
