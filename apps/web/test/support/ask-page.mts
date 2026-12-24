import type { Page } from "playwright";
import { LINEAR_TEAM_KEYS_PATH, LINEAR_TICKET_PATH, type OperatorAsk } from "@cairn/contract";

import { closeDashboardPage, openDashboardPage, type DashboardPageOptions } from "./fleet-dashboard-page.mts";
import { browser } from "./launched-browser.mts";

export const TEXT = "The rename failed with `EBUSY`, tracked in CAI-6476.";
export const TITLE = "Show the hovers on every page";
export const WHEN = "2026-12-22T12:00:00.000Z";
export const storedAsk: OperatorAsk = {
  id: "ask_HOVER", machine: "mac", crew: "web", title: "Rename failed", body: TEXT, options: ["Retry"],
  createdAt: WHEN, updatedAt: WHEN, status: "open", answer: null,
};

export async function withPage(options: DashboardPageOptions, body: (page: Page) => Promise<void>, viewport = { width: 1280, height: 800 }): Promise<void> {
  const page = await openDashboardPage(browser, viewport, {
    asks: 0, hovers: true, ...options,
    prepare: async (context) => {
      await context.route(`**${LINEAR_TEAM_KEYS_PATH}`, (route) => route.fulfill({
        json: { teams: [{ key: "CAI", workspace: "example", shared: false }], incomplete: null },
      }));
      await context.route(`**${LINEAR_TICKET_PATH}`, (route) => route.fulfill({
        json: {
          outcome: "read", readAt: WHEN,
          ticket: { key: "CAI-6476", title: TITLE, status: { name: "In Review", category: "started" }, project: "Chat View", updatedAt: WHEN },
        },
      }));
    },
  });
  try {
    await body(page);
  } finally {
    await closeDashboardPage(page);
  }
}

export const sentFrames = (page: Page, type: string) => page.evaluate((wanted) => window.storyAsks!.sent.filter(frame => frame.type === wanted), type);
export async function nextFrame(page: Page, type: string, after = 0) {
  await page.waitForFunction(([wanted, count]) => window.storyAsks!.sent.filter(frame => frame.type === wanted).length > Number(count), [type, after] as const);
  return (await sentFrames(page, type))[after]!;
}
