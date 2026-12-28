import assert from "node:assert/strict";
import test from "node:test";

import { dashboardStorySnapshot } from "../src/features/fleet/dashboard/dashboardStoryFleet.ts";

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

void test("the page never scrolls, however long the Fleet list or the rail is", ceiling, async () => {
  await withBrowser(async (browser) => {
    const fleet = dashboardStorySnapshot();
    const source = fleet.agents.find((row) => row.sessionId !== null && row.parentId === null)!;
    const agents = Array.from({ length: 60 }, (_, index) => ({
      ...source,
      id: `long-${String(index)}`,
      name: `long-${String(index)}`,
      sessionId: `session-long-${String(index)}`,
      paneId: `pane-long-${String(index)}`,
      role: "orchestrator" as const,
    }));
    const snapshot = { ...fleet, agents };
    const narrow = { width: 620, height: 800 };
    for (const [route, viewports, list] of [
      ["/", [narrow, ...LAYOUT_VIEWPORTS], "main"],
      ["/agents/session-long-0", LAYOUT_VIEWPORTS.filter(({ range }) => range !== "phone"), "[data-rail-scroller]"],
    ] as const) {
      const page = await openDashboardPage(browser, narrow, { route, snapshot });
      for (const { width, height } of viewports) {
        const size = `${route} at ${String(width)}x${String(height)}`;
        await resizeAndReadRange(page, width, height);
        await page.locator(list).getByText("long-59", { exact: true }).first().waitFor({ state: "attached" });
        const reading = await page.evaluate((selector) => {
          const excess = (element: Element): number => element.scrollHeight - element.clientHeight;
          const asDrawn = excess(document.documentElement);
          // Stands for the next hidden element at the end of a row, in the list and in the rail.
          const probes = [...document.querySelectorAll("main, [data-rail-scroller]")].map((scroller) => {
            const probe = scroller.appendChild(document.createElement("span"));
            probe.style.cssText = "position: absolute; top: 200vh; width: 1px; height: 1px";
            return probe;
          });
          const withHiddenText = excess(document.documentElement);
          probes.forEach((probe) => probe.remove());
          return { asDrawn, withHiddenText, listScrolls: excess(document.querySelector(selector)!) > 0 };
        }, list);
        assert.deepEqual(reading, { asDrawn: 0, withHiddenText: 0, listScrolls: true }, size);
      }
      await closeDashboardPage(page);
    }
  });
});
