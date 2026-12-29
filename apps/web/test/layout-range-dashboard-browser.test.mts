import assert from "node:assert/strict";
import test from "node:test";

import type { createElement as CreateElement, ComponentType } from "react";
import type { Page } from "playwright";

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
