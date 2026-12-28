import assert from "node:assert/strict";
import test from "node:test";

import type { ProjectDetail, TrackedWorkPage } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage, webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";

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

const selected = (page: TrackedWorkPage): ProjectDetail => (page.selection.kind === "project" ? page.selection.detail : assert.fail("the sample selects a project"));

/** One box with one short task, and one with four tasks whose titles each need more than one line. */
function unevenKeel(): ProjectDetail {
  const base = selected(webV1WorstCasePage).keel!.tasks[0]!;
  const task = (number: string, wave: number, title: string, dependsOn: string[]) => ({ ...base, task: number, section: 1, wave, title, dependsOn, state: "ready" as const, ticket: null });
  const long = [1, 2, 3, 4].map((index) => task(`2.${index}`, 2, `Step ${index} reads every record again and says which one it could not read`, ["1.1"]));
  return { ...selected(trackedWorkSamplePage("antigravity")), keel: { sections: [{ section: 1, title: "Build" }], criticalPath: [], openCriticalPath: [], tasks: [task("1.1", 1, "Start", []), ...long] } };
}

for (const [name, viewport] of [["wide screen", { width: 1920, height: 1080 }], ["phone", { width: 412, height: 915 }]] as const) {
  void test(`CAI-7813: on a ${name} each map box is as tall as its own text, and no title or task is cut`, ceiling, async () => {
    await withBrowser(async (browser) => {
      const page = await openDashboardPage(browser, viewport, { trackedWork: true, route: "/tracked-work?project=antigravity", trackedWorkDetail: unevenKeel() });
      await page.getByRole("tab", { name: "Map" }).click();
      const cards = page.locator(".react-flow__node .diagram-card");
      await cards.nth(1).waitFor();
      const reading = await page.evaluate(() => {
        const drawn = [...document.querySelectorAll<HTMLElement>(".react-flow__node .diagram-card")];
        const texts = [...document.querySelectorAll<HTMLElement>(".react-flow__node :is(.diagram-card, .diagram-card-title, .diagram-card-line)")];
        const boxes = drawn.map((card) => card.getBoundingClientRect()).sort((left, right) => left.height - right.height);
        return {
          cut: texts.filter((text) => text.scrollHeight > text.clientHeight + 1 || text.scrollWidth > text.clientWidth + 1).map((text) => text.textContent),
          heights: drawn.map((card) => card.offsetHeight).sort((left, right) => left - right),
          below: boxes[1]!.top >= boxes[0]!.bottom,
          mapTop: document.querySelector(".tracked-map__canvas")!.getBoundingClientRect().top,
        };
      });
      assert.deepEqual(reading.cut, []);
      assert.ok(reading.heights[1]! > reading.heights[0]! * 2, `the boxes are ${reading.heights.join(" and ")} tall`);
      if (name === "phone") assert.ok(reading.below, "the second box stands under the first");
      else assert.ok(reading.mapTop <= viewport.height / 4, `the map starts at ${String(reading.mapTop)}`);
      await closeDashboardPage(page);
    });
  });
}
