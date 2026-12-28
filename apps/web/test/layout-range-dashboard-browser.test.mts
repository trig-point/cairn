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

/** Opens the map at this size and reads what is cut, how tall the boxes are, and where the map and the boxes stand. */
async function readUnevenMap(viewport: { readonly width: number; readonly height: number }) {
  let reading!: Readonly<{ cut: (string | null)[]; heights: number[]; below: boolean; mapTop: number }>;
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, viewport, { trackedWork: true, route: "/tracked-work?project=antigravity", trackedWorkDetail: unevenKeel() });
    await page.getByRole("tab", { name: "Map" }).click();
    await page.locator(".react-flow__node .diagram-card").nth(1).waitFor();
    reading = await page.evaluate(() => {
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
    await closeDashboardPage(page);
  });
  assert.deepEqual(reading.cut, []);
  assert.ok(reading.heights[1]! > reading.heights[0]! * 2, `the boxes are ${reading.heights.join(" and ")} tall`);
  return reading;
}

void test("CAI-7813: on a wide screen the map starts high, each box is as tall as its own text, and nothing is cut", ceiling, async () => {
  const { mapTop } = await readUnevenMap({ width: 1920, height: 1080 });
  assert.ok(mapTop <= 270, `the map starts at ${String(mapTop)}`);
});

void test("CAI-7813: on a phone the boxes are stacked, each as tall as its own text, and nothing is cut", ceiling, async () => {
  const { below } = await readUnevenMap({ width: 412, height: 915 });
  assert.ok(below, "the second box stands under the first");
});

void test("CAI-7813: the numbers row opens as it was left on this computer, and keeps the next choice", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, { width: 1280, height: 800 }, {
      trackedWork: true, route: "/tracked-work?project=antigravity", trackedWorkNumbers: { directorWait: { state: "not-read" } },
      prepare: async (context) => { await context.addInitScript(() => { localStorage.setItem("cairn.trackedWork.numbersOpen", "1"); }); },
    });
    const row = page.getByRole("button", { name: /^Numbers/u });
    assert.equal(await row.getAttribute("aria-expanded"), "true");
    await row.click();
    assert.deepEqual([await row.getAttribute("aria-expanded"), await page.evaluate(() => localStorage.getItem("cairn.trackedWork.numbersOpen"))], ["false", "0"]);
    await closeDashboardPage(page);
  });
});

void test("CAI-7813: at 1280 four warnings are only a count, and the project's name stands whole", ceiling, async () => {
  await withBrowser(async (browser) => {
    const detail = { ...unevenKeel(), noAccess: ["acme", "example-org", "third-org", "fourth-org"] };
    const page = await openDashboardPage(browser, { width: 1280, height: 800 }, { trackedWork: true, route: "/tracked-work?project=antigravity", trackedWorkDetail: detail });
    await page.locator(".tracked-work-project__warnings").waitFor();
    const reading = await page.evaluate(() => {
      const name = document.querySelector<HTMLElement>(".tracked-work-project__name")!;
      (name.querySelector("a") ?? name).textContent = "Web fleet pages, asks and alerts";
      const row = document.querySelector<HTMLElement>(".tracked-work-project__row")!;
      const warnings = row.querySelector<HTMLElement>(".tracked-work-project__warnings")!;
      const edges = [...row.children].map((part) => part.getBoundingClientRect());
      return {
        warnings: warnings.innerText, warningsCut: warnings.scrollWidth > warnings.clientWidth,
        rows: new Set(edges.map((box) => Math.round((box.top + box.bottom) / 2 / 20))).size,
        out: edges.some((box) => box.right > row.getBoundingClientRect().right + 1),
        // The link cuts its own text, so the heading alone would read as whole.
        nameCut: [name, ...name.children].some((part) => part.scrollWidth > part.clientWidth + 1 || part.scrollHeight > part.clientHeight + 1),
        headerHeight: row.offsetHeight,
      };
    });
    console.log(`HEADER ${JSON.stringify(reading)}`);
    assert.match(reading.warnings, /^\d+ warnings$/u);
    assert.deepEqual([reading.warningsCut, reading.out, reading.nameCut], [false, false, false]);
    if (process.env.HEADER_SHOT !== undefined) await page.screenshot({ path: process.env.HEADER_SHOT });
    await closeDashboardPage(page);
  });
});
