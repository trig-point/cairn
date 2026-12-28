import assert from "node:assert/strict";
import test from "node:test";

import { LAYOUT_VIEWPORTS } from "./support/layout-viewports.mts";
import { closeDashboardPage, openDashboardPage } from "./support/fleet-dashboard-page.mts";
import { ceiling, resizeAndReadRange, withBrowser } from "./layout-range-browser-helpers.mts";

void test("the home page shows the dashboard without horizontal scroll below desktop and the overview at desktop", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, { width: 412, height: 915 });
    const readings: unknown[] = [];
    for (const viewport of LAYOUT_VIEWPORTS) {
      await resizeAndReadRange(page, viewport.width, viewport.height);
      await page.locator("[data-fleet-overview], [data-fleet-dashboard]").first().waitFor();
      readings.push(await page.evaluate(() => ({
        size: `${String(window.innerWidth)}x${String(window.innerHeight)}`,
        range: document.querySelector("[data-layout-range]")?.getAttribute("data-layout-range"),
        dashboard: document.querySelectorAll("[data-fleet-dashboard]").length,
        overview: document.querySelectorAll("[data-fleet-overview]").length,
        rail: document.querySelectorAll('aside[aria-label="Fleet"]').length,
        ...window.innerWidth < 1181 ? {
          horizontalScroll: [document.documentElement, ...document.querySelectorAll("main")]
            .some((element) => element.scrollWidth > element.clientWidth),
        } : {},
      })));
    }
    assert.deepEqual(LAYOUT_VIEWPORTS.map(({ name, range }) => [name, range]), [
      ["phone-412x915", "phone"],
      ["inner-portrait-984x1092", "inner"],
      ["inner-landscape-1092x984", "inner"],
      ["desktop-1280x900", "desktop"],
    ]);
    assert.deepEqual(readings, [
      { size: "412x915", range: "phone", dashboard: 1, overview: 0, rail: 0, horizontalScroll: false },
      { size: "984x1092", range: "inner", dashboard: 1, overview: 0, rail: 0, horizontalScroll: false },
      { size: "1092x984", range: "inner", dashboard: 1, overview: 0, rail: 0, horizontalScroll: false },
      { size: "1280x900", range: "desktop", dashboard: 0, overview: 1, rail: 0 },
    ]);
    await closeDashboardPage(page);
  });
});
