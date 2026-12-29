import assert from "node:assert/strict";
import test from "node:test";

import type { createElement as CreateElement, ComponentType } from "react";
import type { Page } from "playwright";

import type { ProjectDetail, TrackedWorkPage } from "@cairn/contract/tracked-work-page";
import { trackedWorkSamplePage, webV1WorstCasePage } from "@cairn/contract/tracked-work-page/testing";

import type { FleetOverviewProps } from "../src/features/fleet/overview/FleetOverview.tsx";
import { overviewBoard } from "../src/features/fleet/overview/overviewModel.ts";
import type { RailGroupsDocument } from "../src/features/fleet/railGroups.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";

import { LAYOUT_VIEWPORTS } from "./support/layout-viewports.mts";
import { closeDashboardPage, openDashboardPage } from "./support/fleet-dashboard-page.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { ceiling, resizeAndReadRange, withBrowser, type PageStoryHarnessModule } from "./layout-range-browser-helpers.mts";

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

const memberId = (index: number): string => `${String(index).padStart(8, "0")}-1111-4111-8111-111111111111`;

function fleetRow(name: string, index: number, overrides: Partial<AgentRow> = {}): AgentRow {
  return {
    id: `term-${name}`, name, machine: "mac", parentId: null, sessionId: `session-${name}`, paneId: `pane-${name}`, questionId: null,
    liveness: "live", assignment: "waiting", quietSeconds: 5, asOf: null, feed: "live", cairnAgentId: memberId(index), ...overrides,
  };
}

// Enough cards that the last ones are far below a short window.
const scrollRows = [
  ...Array.from({ length: 12 }, (_, index) => fleetRow(`orch-${String(index)}`, index, { role: "orchestrator" })),
  fleetRow("loose", 20),
];

interface OverviewWindow {
  showOverview(document: RailGroupsDocument | null, rows?: AgentRow[]): Promise<void>;
}

/** Mounts the wide page in its own short scrolling box; null stands for groups not yet read. */
async function mountOverview(page: Page, fragment: string, firstRows: AgentRow[] = scrollRows): Promise<void> {
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async ({ origin, rows, fragment }) => {
    const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as PageStoryHarnessModule & { readonly createElement: typeof CreateElement };
    const { FleetOverview } = await import(`${origin}/src/features/fleet/overview/FleetOverview.tsx`) as { FleetOverview: ComponentType<FleetOverviewProps> };
    await import(`${origin}/src/styles.css`);
    const box = document.createElement("div");
    box.id = "overview-box";
    box.style.cssText = "height:320px;overflow:auto;overflow-anchor:none";
    document.body.replaceChildren(box);
    const root = createRoot(box);
    const view = window as unknown as OverviewWindow;
    view.showOverview = (groups, shown = rows) => act(() => { root.render(createElement(FleetOverview, {
      rows: shown, fragment, machineFeeds: [{ machine: "mac", feed: "live", since: null }],
      railGroups: { read: groups === null ? { kind: "unreadable" } : { kind: "valid", document: groups }, writable: true, notSaved: false },
      onAgentSelect: () => undefined, onPreSessionSelect: () => undefined,
    })); });
    await view.showOverview(null);
  }, { origin: sharedWebTestServerUrl(), rows: firstRows, fragment });
}

function showGroups(page: Page, groups: RailGroupsDocument): Promise<void> {
  return page.evaluate((document) => (window as unknown as OverviewWindow).showOverview(document), groups);
}

/** Waits until the highlighted card stands at the top of the scrolling box, under the column heads. */
async function cardReachesTop(page: Page): Promise<void> {
  await page.waitForFunction(() => {
    const box = document.querySelector("#overview-box");
    const card = document.querySelector('[data-overview-card][data-highlighted="true"]');
    if (box === null || card === null) return false;
    const offset = card.getBoundingClientRect().top - box.getBoundingClientRect().top;
    return box.scrollTop > 0 && offset >= 0 && offset < 80;
  });
}

void test("a link lands on its card again when the groups arrive, unless the reader has scrolled", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const anchor = overviewBoard(scrollRows, null).ungrouped[9]?.anchor ?? "";
    // The group takes the named card up the board.
    const behind: RailGroupsDocument = { version: 2, revision: 2, groups: [{ id: "g", name: "G", memberIds: [0, 1, 2, 3, 4, 9].map(memberId), expanded: true }] };
    await mountOverview(page, anchor);
    await cardReachesTop(page);
    await showGroups(page, behind);
    await cardReachesTop(page);

    await mountOverview(page, anchor);
    await cardReachesTop(page);
    await page.locator("#overview-box").hover();
    const before = await page.locator("#overview-box").evaluate((box) => box.scrollTop);
    await page.mouse.wheel(0, -200);
    await page.waitForFunction((top) => (document.querySelector("#overview-box")?.scrollTop ?? top) < top, before);
    const chosen = await page.locator("#overview-box").evaluate((box) => box.scrollTop);
    await showGroups(page, behind);
    await twoFrames(page);
    assert.equal(await page.locator("#overview-box").evaluate((box) => box.scrollTop), chosen);
  });
});

/** Two frames, by which any effect of the last render has run. */
function twoFrames(page: Page): Promise<void> {
  return page.evaluate(() => new Promise<void>((settle) => {
    requestAnimationFrame(() => requestAnimationFrame(() => settle()));
  }));
}

void test("a link to a grouped card with no orchestrator finds it", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const groups: RailGroupsDocument = {
      version: 2, revision: 1,
      groups: [{ id: "g", name: "G", memberIds: [0, 1, 2, 3, 4, 5, 20, 6, 7, 8, 9, 10, 11].map(memberId), expanded: true }],
    };
    await mountOverview(page, overviewBoard(scrollRows, groups).groups[0]?.cards.find((card) => card.head === null)?.anchor ?? "");
    await showGroups(page, groups);
    await cardReachesTop(page);
    assert.equal(await page.locator('[data-overview-card][data-highlighted="true"] [data-overview-lane]').getAttribute("data-overview-lane"), "loose");
  });
});

void test("a reader who scrolls before the linked card exists is not pulled to it", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const anchor = overviewBoard(scrollRows, null).ungrouped[9]?.anchor ?? "";
    await mountOverview(page, anchor, scrollRows.filter((agent) => agent.name !== "orch-9"));
    await page.locator("#overview-box").hover();
    await page.mouse.wheel(0, 100);
    await page.waitForFunction(() => (document.querySelector("#overview-box")?.scrollTop ?? 0) > 0);
    const chosen = await page.locator("#overview-box").evaluate((box) => box.scrollTop);
    await page.evaluate((rows) => (window as unknown as OverviewWindow).showOverview(null, rows), scrollRows);
    await twoFrames(page);
    assert.equal(await page.locator("#overview-box").evaluate((box) => box.scrollTop), chosen);
  });
});

const selected = (page: TrackedWorkPage): ProjectDetail => (page.selection.kind === "project" ? page.selection.detail : assert.fail("the sample selects a project"));

/** One box with one short task, and one with four tasks whose titles each need more than one line. */
function unevenKeel(): ProjectDetail {
  const base = selected(webV1WorstCasePage).keel!.tasks[0]!;
  const task = (number: string, wave: number, title: string, dependsOn: string[]) => ({ ...base, task: number, section: 1, wave, title, dependsOn, state: "ready" as const, ticket: null });
  const long = [1, 2, 3, 4].map((index) => task(`2.${index}`, 2,
    `Step ${index} reads every field of the saved records again, compares each field with the last successful response, and names the records that the host could not read after the connection returned`, ["1.1"]));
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
      const texts = [...document.querySelectorAll<HTMLElement>(".react-flow__node :is(.diagram-card, .diagram-card-title, .diagram-card-line, .diagram-chip)")];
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
  const { below } = await readUnevenMap({ width: 390, height: 844 });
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
    assert.match(reading.warnings, /^\d+ warnings$/u);
    assert.deepEqual([reading.warningsCut, reading.out, reading.nameCut], [false, false, false]);
    await closeDashboardPage(page);
  });
});

void test("CAI-7813: at 1280 a missing map keeps its own words beside the counted warnings, and the name stands whole", ceiling, async () => {
  await withBrowser(async (browser) => {
    const detail = { ...unevenKeel(), keel: null, noAccess: ["acme"] };
    const page = await openDashboardPage(browser, { width: 1280, height: 800 }, { trackedWork: true, route: "/tracked-work?project=antigravity", trackedWorkDetail: detail });
    await page.locator(".tracked-work-project__warnings").waitFor();
    const reading = await page.evaluate(() => {
      const name = document.querySelector<HTMLElement>(".tracked-work-project__name")!;
      (name.querySelector("a") ?? name).textContent = "Web fleet pages, asks and alerts";
      const row = document.querySelector<HTMLElement>(".tracked-work-project__row")!;
      const note = row.querySelector<HTMLElement>(".tracked-work-project__map-note")!;
      return {
        said: [note.innerText, row.querySelector<HTMLElement>(".tracked-work-project__warnings")!.innerText],
        noteCut: note.scrollWidth > note.clientWidth,
        nameCut: [name, ...name.children].some((part) => part.scrollWidth > part.clientWidth + 1 || part.scrollHeight > part.clientHeight + 1),
        out: [...row.children].some((part) => part.getBoundingClientRect().right > row.getBoundingClientRect().right + 1),
      };
    });
    assert.deepEqual(reading, { said: ["Keel not set up", "1 warning"], noteCut: false, nameCut: false, out: false });
    const heard = await page.locator(".tracked-work-project__header").ariaSnapshot();
    assert.equal(heard.split("acme").length - 1, 0, heard);
    await closeDashboardPage(page);
  });
});

void test("CAI-7813: touch can reach the Numbers and Details buttons at 390 pixels", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDashboardPage(browser, { width: 390, height: 844 }, {
      context: { hasTouch: true, isMobile: true }, trackedWork: true, route: "/tracked-work?project=antigravity",
      trackedWorkDetail: { ...unevenKeel(), noAccess: ["acme"] }, trackedWorkNumbers: { directorWait: { state: "not-read" } },
    });
    const numbers = page.getByRole("button", { name: /^Numbers/u });
    const details = page.getByRole("button", { name: "Details" });
    await numbers.waitFor();
    await details.waitFor();
    for (const button of [numbers, details]) {
      const box = await button.boundingBox();
      assert.ok(box !== null && box.height >= 44, `${await button.innerText()} is ${String(box?.height)} px tall`);
    }
    await closeDashboardPage(page);
  });
});

void test("CAI-7813: finishing the last task preserves the map viewport with finished groups open", ceiling, async () => {
  await withBrowser(async (browser) => {
    const base = unevenKeel();
    const keel = base.keel!;
    const detail: ProjectDetail = {
      ...base,
      keel: { ...keel, tasks: keel.tasks.map((task, index) => ({ ...task, state: index === 0 ? "done" : "ready" })) },
    };
    const page = await openDashboardPage(browser, { width: 1280, height: 800 }, {
      trackedWork: true, route: "/tracked-work?project=antigravity", trackedWorkDetail: detail,
    });
    await page.getByRole("tab", { name: "Map" }).click();
    await page.getByLabel("1 done, open to show the finished groups", { exact: true }).click();
    await page.locator(".react-flow__node").nth(1).waitFor();
    const viewport = page.locator(".react-flow__viewport");
    const transform = () => viewport.evaluate((element) => (element as HTMLElement).style.transform);
    const beforeZoom = await transform();
    await page.getByRole("button", { name: /^zoom out$/iu }).click();
    await page.waitForFunction((before) => document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform !== before, beforeZoom);
    const zoomed = await transform();
    const finished: ProjectDetail = {
      ...detail, keel: { ...keel, tasks: keel.tasks.map((task) => ({ ...task, state: "done" })) },
    };
    await page.evaluate((next) => window.refreshTrackedWork!(next), finished);
    await page.getByText("All 5 tasks done").waitFor();
    await page.getByRole("button", { name: "Fold 5 done" }).waitFor();
    await page.locator(".react-flow__node .diagram-chip").getByText("4 of 4 done", { exact: true }).waitFor();
    assert.equal(await transform(), zoomed);
    assert.equal(await page.locator(".react-flow__viewport").evaluate((view) => {
      const canvas = view.closest(".diagram")!.getBoundingClientRect();
      return [...view.querySelectorAll(".diagram-card")].some((card) => {
        const box = card.getBoundingClientRect();
        return box.left >= canvas.left && box.right <= canvas.right && box.top >= canvas.top && box.bottom <= canvas.bottom;
      });
    }), true);
    await closeDashboardPage(page);
  });
});

void test("CAI-7813: the map wraps task chips and fits them inside the measured card", ceiling, async () => {
  await withBrowser(async (browser) => {
    const base = unevenKeel();
    const keel = base.keel!;
    const waitsFor = "The operator to confirm the recorded ticket details and choose which of the outstanding work items can proceed";
    const detail: ProjectDetail = {
      ...base, keel: { ...keel, tasks: keel.tasks.map((task) => task.task === "2.1" ? { ...task, waitsFor } : task) },
    };
    const page = await openDashboardPage(browser, { width: 1280, height: 800 }, {
      trackedWork: true, route: "/tracked-work?project=antigravity", trackedWorkDetail: detail,
    });
    await page.getByRole("tab", { name: "Map" }).click();
    await page.locator(".tracked-map__choose select").selectOption({ label: "1. Build" });
    const card = page.locator(".react-flow__node[data-id='task:2.1'] .diagram-card");
    await card.waitFor();
    const dimensions = await card.evaluate((element) => {
      const drawn = element as HTMLElement;
      const chip = drawn.querySelector<HTMLElement>(".diagram-chip:last-child")!;
      const measured = [...document.querySelectorAll<HTMLElement>(".diagram-measure .diagram-card")]
        .find((candidate) => candidate.textContent === drawn.textContent)!;
      return {
        cuts: [drawn, chip].some((part) => part.scrollHeight > part.clientHeight + 1 || part.scrollWidth > part.clientWidth + 1),
        drawnHeight: drawn.offsetHeight,
        measuredHeight: measured.offsetHeight,
      };
    });
    assert.equal(dimensions.cuts, false);
    assert.equal(dimensions.drawnHeight, dimensions.measuredHeight);
    await closeDashboardPage(page);
  });
});
