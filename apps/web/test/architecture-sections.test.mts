import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import type { GroupedArchitectureModel } from "@cairn/contract/architecture";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { CAIRN_SOURCE_REPOSITORY } from "@cairn/contract/config-values";
import { capture, fitMarks, layoutSelect, NO_COPY, openPrograms, PROGRAMS_LEVEL, serveHost, WINDOW } from "./support/architecture-page.mts";
import { layoutLevel } from "../src/features/architecture/levels.ts";
import type { MapInput } from "../src/shared/keel-map/keelMap.ts";

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
});

const CONNECTOR_LEVEL = "/architecture?level=connector";

// Cairn's programs level draws its five groups as 12, 12, 12, 12 and 10 boxes, stand-ins included.
const PROGRAMS_SECTION_BOXES = [12, 12, 12, 12, 10];
const PROGRAMS_BOXES = 58;

async function groupsOf(levelId: string): Promise<{ readonly name: string; readonly boxes: readonly string[] }[]> {
  const model = JSON.parse(await readFile(new URL("../src/features/architecture/cairn-architecture.json", import.meta.url), "utf8")) as { levels: { level: string | null; groups: { name: string; boxes: string[] }[] }[] };
  return model.levels.find((entry) => entry.level === levelId)?.groups ?? assert.fail(`no groups for ${levelId}`);
}

/** The boxes and lines each section draws, and where its boxes sit. */
const drawing = (page: Page) => page.locator("section[data-section]").evaluateAll((sections) => sections.map((section) => {
  const cards = [...section.querySelectorAll<HTMLElement>(".react-flow__node")];
  return {
    boxes: cards.map((card) => card.getAttribute("data-id") ?? "").sort(),
    lines: [...section.querySelectorAll(".react-flow__edge")].map((edge) => edge.getAttribute("aria-label") ?? "").sort(),
    places: cards.map((card) => card.style.transform),
  };
}));
type Drawing = Awaited<ReturnType<typeof drawing>>;
const content = (sections: Drawing) => sections.map(({ boxes, lines }) => ({ boxes, lines }));
const places = (sections: Drawing) => sections.map((section) => section.places);

const CANVAS = '[role="region"][aria-label="Architecture map"]';

/**
 * Runs a change, then waits for the page to report not ready and ready again, so the new measurement is what is read.
 * Returns each section's space above it (px) when the page first reported not ready.
 */
async function settleAfter(page: Page, change: () => Promise<void>): Promise<number[]> {
  await page.evaluate((selector) => {
    const canvas = document.querySelector(selector);
    const seen = window as unknown as { gapsWhenNotReady?: number[] | undefined };
    seen.gapsWhenNotReady = undefined;
    new MutationObserver(() => {
      if (canvas?.getAttribute("data-sections-ready") !== "false" || seen.gapsWhenNotReady !== undefined) return;
      seen.gapsWhenNotReady = [...document.querySelectorAll("section[data-section]")].map((section) => Number.parseFloat(getComputedStyle(section).marginTop));
    }).observe(canvas ?? document, { attributes: true, attributeFilter: ["data-sections-ready"] });
  }, CANVAS);
  await change();
  await page.waitForFunction((selector) => (window as unknown as { gapsWhenNotReady?: number[] | undefined }).gapsWhenNotReady !== undefined && document.querySelector(selector)?.getAttribute("data-sections-ready") === "true", CANVAS);
  return page.evaluate(() => (window as unknown as { gapsWhenNotReady: number[] }).gapsWhenNotReady);
}

/** The same change another tab makes to the zoom setting. */
const setZoom = (page: Page, percent: number) => settleAfter(page, () => page.evaluate((value) => {
  localStorage.setItem("cairn.ui.zoom", String(value));
  window.dispatchEvent(new StorageEvent("storage", { key: "cairn.ui.zoom", storageArea: localStorage }));
}, percent));

const markSize = (mark: string) => mark.split(" ").at(-1);

const resizeTo = (page: Page, height: number) => settleAfter(page, () => page.setViewportSize({ width: WINDOW.width, height }));

/** The most cards any stretch of the canvas as tall as its visible area touches. */
const widestStretch = (page: Page) => page.evaluate((selector) => {
  const canvas = document.querySelector(selector);
  if (canvas === null) throw new Error("no canvas");
  const origin = canvas.getBoundingClientRect().top - canvas.scrollTop;
  const spans = [...canvas.querySelectorAll(".react-flow__node")].map((card) => {
    const rect = card.getBoundingClientRect();
    return { top: rect.top - origin, bottom: rect.bottom - origin };
  });
  const stretch = canvas.clientHeight;
  const starts = spans.flatMap((span) => [span.top - stretch + 0.01, span.bottom - 0.01]);
  return Math.max(...starts.map((start) => spans.filter((span) => span.bottom > start && span.top < start + stretch).length));
}, CANVAS);

/** The longest run of canvas, between the first and last card, with no card in it, and the height the canvas shows. */
const longestEmpty = (page: Page) => page.evaluate((selector) => {
  const canvas = document.querySelector(selector);
  if (canvas === null) throw new Error("no canvas");
  const spans = [...canvas.querySelectorAll(".react-flow__node")].map((card) => {
    const rect = card.getBoundingClientRect();
    return { top: rect.top, bottom: rect.bottom };
  }).sort((first, second) => first.top - second.top);
  let reach = spans[0]?.bottom ?? 0;
  let longest = 0;
  for (const span of spans.slice(1)) {
    longest = Math.max(longest, span.top - reach);
    reach = Math.max(reach, span.bottom);
  }
  return { longest, view: canvas.clientHeight };
}, CANVAS);

/** Scrolls the canvas so the space between section `upper` and the next one sits in the middle of its view. */
const scrollToBoundary = (page: Page, upper: number) => page.getByRole("region", { name: "Architecture map" }).evaluate((canvas, position) => {
  const spans = [...canvas.querySelectorAll("section[data-section]")].map((section) => [...section.querySelectorAll(".react-flow__node")].map((card) => card.getBoundingClientRect()));
  const origin = canvas.getBoundingClientRect().top - canvas.scrollTop;
  const end = Math.max(...(spans[position] ?? []).map((rect) => rect.bottom)) - origin;
  const start = Math.min(...(spans[position + 1] ?? []).map((rect) => rect.top)) - origin;
  canvas.scrollTop = (end + start) / 2 - canvas.clientHeight / 2;
}, upper);

void test("Cairn's programs level is drawn as its groups in order on one scrolling canvas with a section index, and no stretch of it as tall as the canvas shows more than 12 boxes", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await serveHost(page, { rows: [], maps: { [CAIRN_SOURCE_REPOSITORY]: NO_COPY }, layouts: {} });
    await openPrograms(page);
    const groups = await groupsOf("cairn");
    const index = page.getByRole("navigation", { name: "Sections" }).getByRole("button");
    assert.deepEqual(await index.evaluateAll((buttons) => buttons.map((button) => button.textContent?.replace(/\s+/gu, " ").trim())), groups.map((group, position) => `${String(position + 1)}. ${group.name} ${String(PROGRAMS_SECTION_BOXES[position])} boxes`), "the index names the groups in order with their box counts");
    assert.equal(await page.locator("section[data-section]").count(), groups.length);
    const firstMarks = await fitMarks(page);
    const widest = await widestStretch(page);
    assert.ok(widest > 0 && widest <= 12, `widest canvas-height stretch shows ${String(widest)} boxes`);
    await capture(page, "programs-sections-top");
    const layered = await drawing(page);
    assert.ok(layered.flatMap((section) => section.lines).length > 0);
    await settleAfter(page, () => layoutSelect(page).selectOption("force").then(() => undefined));
    const force = await drawing(page);
    assert.deepEqual(content(force), content(layered), "Force draws the same boxes and lines");
    assert.notDeepEqual(places(force), places(layered));
    const forced = await widestStretch(page);
    assert.ok(forced > 0 && forced <= 12, `in Force the widest canvas-height stretch shows ${String(forced)} boxes`);
    await settleAfter(page, () => layoutSelect(page).selectOption("layered").then(() => undefined));
    const marksAgain = await fitMarks(page);
    const gapsWhileFitting = await resizeTo(page, 600);
    const shorter = await widestStretch(page);
    assert.ok(shorter > 0 && shorter <= 12, `after the window shrinks to 600 high the widest canvas-height stretch shows ${String(shorter)} boxes`);
    // Until the new fit is ready each section keeps its last measured gap, so no screen briefly shows more boxes.
    assert.ok(gapsWhileFitting.some((gap) => gap > 0), `every section lost its gap while the window shrank: ${gapsWhileFitting.join(", ")}`);
    await capture(page, "programs-short-window");
    await resizeTo(page, WINDOW.height);
    const againMarks = await fitMarks(page);
    assert.deepEqual(againMarks.map(markSize), firstMarks.map(markSize), "the panes are back at their first size");
    assert.deepEqual(againMarks.filter((mark, position) => mark === marksAgain[position]), [], "two finished fits at one pane size leave different marks");
    await setZoom(page, 150);
    const zoomed = await widestStretch(page);
    assert.ok(zoomed > 0 && zoomed <= 12, `at 150 percent zoom the widest canvas-height stretch shows ${String(zoomed)} boxes`);
    await openPrograms(page, CONNECTOR_LEVEL);
    const connector = await widestStretch(page);
    assert.ok(connector > 0 && connector <= 12, `on the connector level at 150 percent zoom the widest canvas-height stretch shows ${String(connector)} boxes`);
  } finally {
    await context.close();
  }
});

void test("scrolling the programs level from top to bottom never passes a canvas-height stretch with no card", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    const { longest, view } = await longestEmpty(page);
    const sections = await page.locator("section[data-section]").count();
    assert.equal(sections, PROGRAMS_SECTION_BOXES.length);
    assert.ok(longest < view, `a stretch of ${String(Math.round(longest))} px has no card, and the canvas shows ${String(view)} px`);
    await resizeTo(page, 600);
    const shorter = await longestEmpty(page);
    assert.ok(shorter.longest < shorter.view, `after the window shrinks to 600 high a stretch of ${String(Math.round(shorter.longest))} px has no card, and the canvas shows ${String(shorter.view)} px`);
    await resizeTo(page, WINDOW.height);
    await setZoom(page, 150);
    const zoomed = await longestEmpty(page);
    assert.ok(zoomed.longest < zoomed.view, `at 150 percent zoom a stretch of ${String(Math.round(zoomed.longest))} px has no card, and the canvas shows ${String(zoomed.view)} px`);
    await openPrograms(page, CONNECTOR_LEVEL);
    const connector = await longestEmpty(page);
    assert.ok(connector.longest < connector.view, `on the connector level at 150 percent zoom a stretch of ${String(Math.round(connector.longest))} px has no card, and the canvas shows ${String(connector.view)} px`);
  } finally {
    await context.close();
  }
});

void test("an outside box stands in in each section that connects to it and in no other", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    const groups = await groupsOf("cairn");
    const sections = page.locator("section[data-section]");
    // The operator reaches fleet control, the session move and the commands; agent sessions and optional services never connect to it.
    const operatorIn = await sections.evaluateAll((all) => all.map((section) => section.querySelectorAll('.react-flow__node[data-id="operator"]').length));
    assert.deepEqual(Object.fromEntries(groups.map((group, position) => [group.name, operatorIn[position]])), {
      "Fleet control": 1, "Agent sessions": 0, "Corpus and session moves": 1, Commands: 1, "Optional services": 0,
    });
    const dimmedLine = page.getByText("Dimmed boxes belong to other groups.", { exact: true });
    assert.equal(await dimmedLine.count(), 1);
    const standIn = sections.nth(0).locator('.react-flow__node[data-id="operator"]');
    assert.equal(await standIn.getAttribute("aria-label"), "Operator, person, outside this view");
    assert.equal(await sections.nth(0).locator('.react-flow__node[data-id="sidecar"]').getAttribute("aria-label"), "Sidecar, program");
    await page.getByRole("navigation", { name: "Levels" }).getByRole("button", { name: "System" }).click();
    await page.locator('.react-flow__node[data-id="cairn"]').waitFor();
    assert.equal(await dimmedLine.count(), 0, "a level on one screen has no line");
  } finally {
    await context.close();
  }
});

void test("every card on a sectioned level lies inside its section canvas and shows its whole description inside the card", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    const model = JSON.parse(await readFile(new URL("../src/features/architecture/cairn-architecture.json", import.meta.url), "utf8")) as { boxes: { id: string; description: string }[] };
    const checkCards = async (when: string) => {
      const cards = await page.locator(".react-flow__node").evaluateAll((all) => all.map((card) => {
        const frame = card.querySelector(".diagram-card")?.getBoundingClientRect();
        const canvas = card.closest(".diagram")?.getBoundingClientRect();
        const bounds = card.getBoundingClientRect();
        const description = card.querySelector(".diagram-card-description");
        const chips = card.querySelector(".diagram-card-chips")?.getBoundingClientRect();
        return {
          id: card.getAttribute("data-id"),
          inside: canvas !== undefined && bounds.left >= canvas.left + 16 && bounds.right <= canvas.right - 16 && bounds.top >= canvas.top && bounds.bottom <= canvas.bottom,
          description: description?.textContent ?? null,
          cut: description === null ? true : description.scrollHeight > description.clientHeight,
          chipsInside: frame !== undefined && chips !== undefined && chips.bottom <= frame.bottom + 1,
          titleCut: Array.from(card.querySelectorAll<HTMLElement>(".diagram-card-title, .diagram-card-action")).some((part) => part.scrollWidth > part.clientWidth || (frame !== undefined && part.getBoundingClientRect().right > frame.right)),
        };
      }));
      assert.equal(cards.length, PROGRAMS_BOXES, when);
      assert.deepEqual(cards.filter((card) => card.description !== model.boxes.find((box) => box.id === card.id)?.description), [], when);
      assert.deepEqual(cards.filter((card) => card.cut || card.titleCut || !card.chipsInside).map((card) => card.id), [], `${when}: a title, description or chip is cut off`);
      assert.deepEqual(cards.filter((card) => !card.inside).map((card) => card.id), [], `${when}: a card sits within 16 px of its canvas edge or past it`);
    };
    await checkCards("at 100 percent zoom");
    await setZoom(page, 80);
    await checkCards("at 80 percent zoom");
    await setZoom(page, 150);
    await checkCards("at 150 percent zoom");
    await capture(page, "programs-zoom-150");
    await scrollToBoundary(page, 1);
    await capture(page, "programs-boundary-2-3-zoom-150");
    await resizeTo(page, 600);
    await checkCards("at 150 percent zoom in a window 600 high");
  } finally {
    await context.close();
  }
});

void test("a section index button scrolls the canvas to its section and marks it as the current one", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    const index = page.getByRole("navigation", { name: "Sections" });
    assert.match(await index.locator('button[aria-current="location"]').textContent() ?? "", /^1\. Fleet control/u);
    const headingOffsets = () => page.evaluate(() => {
      const frame = document.querySelector('[role="region"][aria-label="Architecture map"]')?.getBoundingClientRect().top ?? 0;
      return [...document.querySelectorAll("[data-section-head]")].map((heading) => Math.round(heading.getBoundingClientRect().top - frame));
    });
    const labels = [/^1\. Fleet control/u, /^2\. Agent sessions/u, /^3\. Corpus and session moves/u, /^4\. Commands/u, /^5\. Optional services/u];
    for (const [position, label] of labels.entries()) {
      await index.getByRole("button", { name: label }).click();
      await index.locator('button[aria-current="location"]').filter({ hasText: label }).waitFor();
      const offsets = await headingOffsets();
      assert.ok(Math.abs(offsets[position] ?? Number.NaN) < 1, `the chosen section heading sits at the top of the canvas, offset ${String(offsets[position])}`);
      await capture(page, `programs-jump-${String(position + 1)}`);
    }
    await scrollToBoundary(page, 0);
    await index.locator('button[aria-current="location"]').filter({ hasText: /^[12]\./u }).waitFor();
    await capture(page, "programs-boundary-1-2");
  } finally {
    await context.close();
  }
});

void test("the wheel over a section scrolls the canvas, and its zoom buttons or ctrl with the wheel zoom only that section", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    const canvas = page.getByRole("region", { name: "Architecture map" });
    const sections = page.locator("section[data-section]");
    const first = sections.first();
    const transforms = () => sections.locator(".react-flow__viewport").evaluateAll((views) => views.map((view) => (view as HTMLElement).style.transform));
    const scale = async () => Number(/scale\(([\d.]+)\)/u.exec((await transforms())[0] ?? "")?.[1]);
    const scrollTop = () => canvas.evaluate((element) => element.scrollTop);
    const places = () => sections.evaluateAll((all) => all.map((section) => (section as HTMLElement).offsetTop));
    const changedFrom = (previous: string) => page.waitForFunction((value) => document.querySelector<HTMLElement>("section[data-section] .react-flow__viewport")?.style.transform !== value, previous);
    /** Runs a change to the first section and returns its scale afterwards. */
    const zoomed = async (change: () => Promise<void>) => {
      const [previous = ""] = await transforms();
      await change();
      await changedFrom(previous);
      return scale();
    };
    const box = await canvas.boundingBox();
    assert.ok(box !== null);
    const [unwheeled] = await transforms();
    await page.mouse.move(box.x + box.width / 2, box.y + 120);
    await page.mouse.wheel(0, 300);
    await page.waitForFunction(() => (document.querySelector('[role="region"][aria-label="Architecture map"]')?.scrollTop ?? 0) > 0);
    assert.equal((await transforms())[0], unwheeled, "a plain wheel turn leaves the zoom alone");
    await canvas.evaluate((element) => { element.scrollTop = 0; });

    const others = (await transforms()).slice(1);
    const tops = await places();
    const card = first.locator(".react-flow__node").first();
    const fitted = { scale: await scale(), width: (await card.boundingBox())?.width ?? Number.NaN };
    const buttonIn = await zoomed(() => first.getByRole("button", { name: "Zoom In" }).click());
    assert.ok(buttonIn > fitted.scale, "Zoom In enlarges its section");
    assert.ok(((await card.boundingBox())?.width ?? 0) > fitted.width, "a card in a zoomed section is larger on screen");
    assert.ok(await zoomed(() => first.getByRole("button", { name: "Zoom Out" }).click()) < buttonIn, "Zoom Out shrinks its section");

    await page.evaluate(() => {
      window.addEventListener("wheel", (event) => { (window as unknown as { lastWheel: WheelEvent }).lastWheel = event; }, { capture: true });
    });
    const beforeWheel = { scale: await scale(), scroll: await scrollTop() };
    await page.mouse.move(box.x + box.width / 2, box.y + 120);
    await page.keyboard.down("Control");
    const wheelIn = await zoomed(() => page.mouse.wheel(0, -200));
    await page.keyboard.up("Control");
    assert.ok(wheelIn > beforeWheel.scale, "ctrl with the wheel enlarges the section under the pointer");
    assert.equal(await page.evaluate(() => (window as unknown as { lastWheel: WheelEvent }).lastWheel.defaultPrevented), true, "the browser is not left to zoom the page");
    assert.equal(await scrollTop(), beforeWheel.scroll);
    await capture(page, "section-zoomed-in");

    const pane = await first.locator(".diagram").boundingBox();
    assert.ok(pane !== null);
    await zoomed(async () => {
      await page.mouse.move(pane.x + 8, pane.y + 8);
      await page.mouse.down();
      await page.mouse.move(pane.x + 208, pane.y + 78, { steps: 8 });
      await page.mouse.up();
    });
    assert.deepEqual((await transforms()).slice(1), others, "no other section zooms or pans");
    assert.deepEqual(await places(), tops, "no section moves");
  } finally {
    await context.close();
  }
});

void test("dragging inside a section pans that diagram and moves no section", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    const tops = () => page.evaluate(() => {
      const canvas = document.querySelector('[role="region"][aria-label="Architecture map"]');
      const origin = (canvas?.getBoundingClientRect().top ?? 0) - (canvas?.scrollTop ?? 0);
      return [...document.querySelectorAll("section[data-section]")].map((section) => Math.round(section.getBoundingClientRect().top - origin));
    });
    const second = page.locator("section[data-section]").nth(1);
    const view = () => second.locator(".react-flow__viewport").evaluate((element) => (element as HTMLElement).style.transform);
    const before = { tops: await tops(), view: await view() };
    await page.getByRole("navigation", { name: "Sections" }).getByRole("button", { name: /^2\./u }).click();
    const canvas = await second.locator(".diagram").boundingBox();
    assert.ok(canvas !== null);
    await page.mouse.move(canvas.x + 8, canvas.y + 8);
    await page.mouse.down();
    await page.mouse.move(canvas.x + 208, canvas.y + 78, { steps: 8 });
    await page.mouse.up();
    await page.waitForFunction((previous) => document.querySelectorAll("section[data-section]")[1]?.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform !== previous, before.view);
    // Choosing another section scrolls and updates the index after the pan's frames, so the tops are read once the pan has been handled.
    const index = page.getByRole("navigation", { name: "Sections" });
    await index.getByRole("button", { name: /^3\./u }).click();
    await index.locator('button[aria-current="location"]').filter({ hasText: /^3\./u }).waitFor();
    assert.deepEqual(await tops(), before.tops);
  } finally {
    await context.close();
  }
});

const SIDECAR_LEVEL = "/architecture?level=sidecar";

type DrawnLine = {
  readonly section: string;
  readonly source: string;
  readonly target: string;
  /** Cards it does not end on that a point of the drawn path lies inside. */
  readonly crosses: readonly string[];
  /** How far, in screen pixels, the two ends of the path are from the border of their own cards. */
  readonly offEnds: number;
  /** The drawn path's length in screen pixels. */
  readonly length: number;
  readonly insideCanvas: boolean;
};

/** Every line of every section, read from the drawn path in points at most 2 px apart. */
const drawnLines = (page: Page): Promise<DrawnLine[]> => page.locator("section[data-section]").evaluateAll((sections) => sections.flatMap((section) => {
  const cards = new Map([...section.querySelectorAll(".react-flow__node")].map((card) => [card.getAttribute("data-id") ?? "", card.getBoundingClientRect()]));
  const pane = section.querySelector(".diagram")?.getBoundingClientRect();
  return [...section.querySelectorAll(".react-flow__edge")].map((edge) => {
    const [, source = "", target = ""] = /^Edge from (\S+) to (\S+)$/u.exec(edge.getAttribute("aria-label") ?? "") ?? [];
    const path = edge.querySelector<SVGPathElement>("path.react-flow__edge-path");
    const matrix = path?.getScreenCTM();
    if (path === null || matrix === null || matrix === undefined || pane === undefined) throw new Error(`no drawn path from ${source} to ${target}`);
    const length = path.getTotalLength();
    const steps = Math.max(1, Math.ceil((length * matrix.a) / 2));
    const points = Array.from({ length: steps + 1 }, (_value, step) => path.getPointAtLength((length * step) / steps).matrixTransform(matrix));
    const fromBorder = (point: DOMPoint | undefined, id: string) => {
      const card = cards.get(id);
      if (point === undefined || card === undefined) return Number.POSITIVE_INFINITY;
      const outside = Math.hypot(Math.max(card.left - point.x, 0, point.x - card.right), Math.max(card.top - point.y, 0, point.y - card.bottom));
      return outside > 0 ? outside : Math.min(point.x - card.left, card.right - point.x, point.y - card.top, card.bottom - point.y);
    };
    return {
      section: section.querySelector("[data-section-head]")?.textContent ?? "",
      source,
      target,
      crosses: [...cards].filter(([id, card]) => id !== source && id !== target
        && points.some((point) => point.x > card.left + 1 && point.x < card.right - 1 && point.y > card.top + 1 && point.y < card.bottom - 1)).map(([id]) => id),
      offEnds: Math.max(fromBorder(points[0], source), fromBorder(points.at(-1), target)),
      length: length * matrix.a,
      insideCanvas: points.every((point) => point.x >= pane.left && point.x <= pane.right && point.y >= pane.top && point.y <= pane.bottom),
    };
  });
}));

const named = (line: DrawnLine) => `${line.section}: ${line.source} -> ${line.target}`;
const emptyLines = (lines: readonly DrawnLine[]) => lines.filter((line) => !(line.length > 0)).map(named);
const crossingLines = (lines: readonly DrawnLine[]) => lines.filter((line) => line.crosses.length > 0).map((line) => `${named(line)} crosses ${line.crosses.join(", ")}`);

/** How many lines each level draws over all its sections, so a level that drew none cannot pass. */
async function expectedLines(levelId: string): Promise<number> {
  const model = JSON.parse(await readFile(new URL("../src/features/architecture/cairn-architecture.json", import.meta.url), "utf8")) as GroupedArchitectureModel;
  const layout = layoutLevel(model, model.boxes.find((box) => box.id === levelId) ?? null);
  return layout.kind === "sections" ? layout.sections.reduce((sum, section) => sum + section.lines.length, 0) : assert.fail(`${levelId} is not sectioned`);
}

async function captureSections(page: Page, prefix: string): Promise<void> {
  const index = page.getByRole("navigation", { name: "Sections" }).getByRole("button");
  for (let position = 0; position < await index.count(); position += 1) {
    await index.nth(position).click();
    await capture(page, `${prefix}-section-${String(position + 1)}`);
  }
}

async function onLevel(path: string, check: (page: Page) => Promise<void>): Promise<void> {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page, path);
    await check(page);
  } finally {
    await context.close();
  }
}

void test("no line on the programs level or the sidecar's parts level crosses a card it does not end on", async () => {
  const crossings: string[] = [];
  const read = (levelId: string) => async (page: Page) => {
    const lines = await drawnLines(page);
    assert.equal(lines.length, await expectedLines(levelId), `lines drawn on ${levelId}`);
    assert.deepEqual(emptyLines(lines), [], `a line on ${levelId} is drawn with no length`);
    crossings.push(...crossingLines(lines));
    await captureSections(page, `lines-${levelId}`);
  };
  await onLevel(PROGRAMS_LEVEL, read("cairn"));
  await onLevel(SIDECAR_LEVEL, read("sidecar"));
  assert.deepEqual(crossings, []);
});

/** The line between two cards of one section, which have at least a card's width of columns between them. */
const skippingLine = (position: number, source: string, target: string) => async (page: Page) => {
  const gap = await page.locator("section[data-section]").nth(position).evaluate((section, [first, second]) => {
    const rect = (id: string) => section.querySelector(`.react-flow__node[data-id="${id}"]`)?.getBoundingClientRect() ?? new DOMRect();
    const [left, right] = [rect(first ?? ""), rect(second ?? "")].sort((one, other) => one.left - other.left);
    return (right?.left ?? 0) - (left?.right ?? 0) - (left?.width ?? 0);
  }, [source, target]);
  assert.ok(gap > 0, `${source} and ${target} have a column between them`);
  const line = (await drawnLines(page)).find((drawn) => drawn.source === source && drawn.target === target);
  assert.ok(line !== undefined, `no line from ${source} to ${target}`);
  assert.deepEqual(line.crosses, [], named(line));
};

void test("a line back across two columns and a forward line that skips one each cross no card", async () => {
  await onLevel(SIDECAR_LEVEL, skippingLine(0, "cloudflare", "sidecar-web-server"));
  await onLevel(PROGRAMS_LEVEL, skippingLine(1, "connector", "herdr"));
});

const endsAndStaysInside = (levelId: string) => async (page: Page) => {
  const check = async (when: string) => {
    const lines = await drawnLines(page);
    assert.equal(lines.length, await expectedLines(levelId), `lines drawn on ${levelId} ${when}`);
    assert.deepEqual(emptyLines(lines), [], `a line is drawn with no length ${when}`);
    assert.deepEqual(lines.filter((line) => line.offEnds > 2).map(named), [], `a line ends away from its card ${when}`);
    assert.deepEqual(lines.filter((line) => !line.insideCanvas).map(named), [], `a line leaves its canvas ${when}`);
  };
  await check("at 100 percent");
  await setZoom(page, 150);
  await check("at 150 percent");
  await capture(page, `lines-${levelId}-zoom-150`);
};

void test("every line starts and ends on its own cards' borders and stays inside its section canvas at 100 and 150 percent zoom", async () => {
  await onLevel(PROGRAMS_LEVEL, endsAndStaysInside("cairn"));
  await onLevel(SIDECAR_LEVEL, endsAndStaysInside("sidecar"));
});

/**
 * Four sections across five waves, whose last tasks also wait on the first section's first task. ELK routes some of those
 * long lines below the lowest card, and the map is taller than a wide, short window allows at full zoom.
 */
const skippingMap: MapInput = {
  criticalPath: [],
  tasks: [0, 1, 2, 3].flatMap((row) => [1, 2, 3, 4, 5].map((wave) => ({
    task: `r${String(row)}c${String(wave)}`, name: "Step", ticket: null, wave, state: "waiting", section: { id: `s${String(row)}`, label: `S${String(row)}` },
    dependsOn: [
      ...(wave > 1 ? [`r${String(row)}c${String(wave - 1)}`] : []),
      ...(wave > 2 ? [`r${String(row)}c1`] : []),
      ...(wave === 5 && row > 0 ? ["r0c1"] : []),
    ],
  }))),
};

async function openMap(page: Page, map: MapInput, zoomPercent = 100): Promise<void> {
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/tracked-work`, { waitUntil: "load" });
  await page.evaluate(async ([origin, input, zoom]) => {
    localStorage.setItem("cairn.ui.zoom", zoom ?? "");
    const harness = await import(`${origin ?? ""}/test/support/architecture-browser-harness.mts`) as typeof import("./support/architecture-browser-harness.mts");
    harness.mountMap(document.getElementById("root") ?? document.body, JSON.parse(input ?? "null") as Parameters<typeof harness.mountMap>[1]);
  }, [sharedWebTestServerUrl(), JSON.stringify(map), String(zoomPercent)]);
}

void test("a folded Tracked Work box shows both its not read and its not found count in full, two digits each, at 150 percent zoom", async () => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 700 } });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    type Task = MapInput["tasks"][number];
    const states: Task["state"][] = Array.from({ length: 275 }, (_, index) => (index < 99 ? "done" : index < 187 ? "not-read" : "not-found"));
    const section = { id: "1", label: "1. Board" };
    const first = states.map((state, index): Task => ({ task: `1.${index + 1}`, name: "Step", ticket: null, dependsOn: [], wave: 1, state, section }));
    const map: MapInput = { criticalPath: [], tasks: [...first, { task: "2.1", name: "Step", ticket: null, dependsOn: first.map(({ task }) => task), wave: 2, state: "waiting", section }] };
    await openMap(page, map, 150);
    const box = page.locator('.react-flow__node[data-id="fold:1:1"] .diagram-card');
    await box.waitFor();
    const chips = await box.locator(".diagram-chip").evaluateAll((all) => all.map((chip) => {
      const [bounds, card] = [chip.getBoundingClientRect(), chip.closest(".diagram-card")!.getBoundingClientRect()];
      return { text: chip.textContent, whole: chip.scrollWidth <= chip.clientWidth && bounds.right <= card.right && bounds.bottom <= card.bottom };
    }));
    await capture(page, "tracked-work-map-unread-counts-150");
    assert.deepEqual(chips, ["99 of 275 done", "88 not read", "88 not found"].map((text) => ({ text, whole: true })));
  } finally {
    await context.close();
  }
});

void test("a Tracked Work map line routed beyond the outermost card stays inside a wide, short canvas", async () => {
  const context = await browser.newContext({ viewport: { width: 2400, height: 600 } });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openMap(page, skippingMap);
    await page.locator(".react-flow__edge").first().waitFor({ state: "attached" });
    await page.waitForFunction(() => !/^translate\(0(px)?,\s*0(px)?\)\s*scale\(1\)$/u.test(document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform ?? "translate(0px, 0px) scale(1)"));
    const lines = await drawnLines(page);
    await capture(page, "tracked-work-map-skipping-lines");
    assert.equal(lines.length, 31);
    const beyondCards = await page.locator("section[data-section]").evaluate((section) => {
      const cards = [...section.querySelectorAll(".react-flow__node")].map((card) => card.getBoundingClientRect());
      const paths = [...section.querySelectorAll(".react-flow__edge-path")].map((path) => path.getBoundingClientRect());
      return paths.some((path) => path.top < Math.min(...cards.map((card) => card.top)) || path.bottom > Math.max(...cards.map((card) => card.bottom)));
    });
    assert.ok(beyondCards, "a line runs above the highest card or below the lowest");
    assert.deepEqual(lines.filter((line) => !line.insideCanvas).map(named), []);
  } finally {
    await context.close();
  }
});

/** Two finished steps, then one open step on a long ticket title. */
const foldingMap = (last: "waiting" | "done"): MapInput => {
  const section = { id: "1", label: "1. Board" };
  const step = (task: string, wave: number, state: "waiting" | "done", dependsOn: string[]): MapInput["tasks"][number] =>
    ({ task, name: "Keep the scrollback after a reconnect", ticket: null, dependsOn, wave, state, section });
  // The last step also depends on the first, so one line skips the open box between them.
  return { criticalPath: last === "done" ? [] : ["1.3", "1.4"], tasks: [step("1.1", 1, "done", []), step("1.2", 2, "done", ["1.1"]), step("1.3", 3, last, ["1.2"]), step("1.4", 4, last, ["1.3", "1.1"])] };
};

const finishedCard = '.react-flow__node[data-id="fold:finished"]';

/** Open work several columns long, marked at its far end, so the map opens with the finished box far out of view. */
const longMap = (last: "waiting" | "done"): MapInput => {
  const { tasks } = foldingMap(last);
  const more = [5, 6, 7, 8].map((wave) => ({ ...tasks[3]!, task: `1.${String(wave)}`, wave, dependsOn: [`1.${String(wave - 1)}`] }));
  return { criticalPath: last === "done" ? [] : ["1.8"], tasks: [...tasks, ...more] };
};

void test("the finished box opens on a click and folds again, the keyboard following, and a refresh that finishes the work keeps the box in view", async () => {
  const context = await browser.newContext({ viewport: { width: 1200, height: 700 } });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openMap(page, longMap("waiting"));
    // Out of the view, where a pointer cannot reach it.
    await page.locator(finishedCard).dispatchEvent("click");
    const fold = page.getByRole("button", { name: "Fold 2 done" });
    await page.locator('.react-flow__node[data-id="fold:1:1"]').waitFor();
    assert.equal(await fold.evaluate((button) => button === document.activeElement), true);
    await fold.click();
    await page.locator(finishedCard).waitFor();
    assert.equal(await page.locator("select").evaluate((select) => select === document.activeElement), true);
    assert.match(await page.locator('[data-id="fold:1:3"] .diagram-card').getAttribute("title") ?? "", /^Wave 3 · 1\. Board\n0 of 1 done\n1\.3 Keep/u);
    await page.evaluate(async ([origin, input]) => {
      const harness = await import(`${origin ?? ""}/test/support/architecture-browser-harness.mts`) as typeof import("./support/architecture-browser-harness.mts");
      harness.mountMap(document.getElementById("root") ?? document.body, JSON.parse(input ?? "null") as MapInput);
    }, [sharedWebTestServerUrl(), JSON.stringify(longMap("done"))]);
    await page.getByText("All 8 tasks done").waitFor();
    await page.waitForFunction((selector) => {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      const canvas = document.querySelector(".tracked-map__canvas")?.getBoundingClientRect();
      return box !== undefined && canvas !== undefined && box.left >= canvas.left && box.right <= canvas.right && box.top >= canvas.top && box.bottom <= canvas.bottom;
    }, finishedCard);
  } finally {
    await context.close();
  }
});

void test("on a phone at 150 percent zoom the boxes run downwards and each fits inside the map", async () => {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openMap(page, foldingMap("waiting"), 150);
    await page.waitForFunction(() => !/^translate\(0(px)?,\s*0(px)?\)\s*scale\(1\)$/u.test(document.querySelector<HTMLElement>(".react-flow__viewport")?.style.transform ?? "translate(0px, 0px) scale(1)"));
    const canvas = await page.locator(".tracked-map__canvas").boundingBox() ?? assert.fail("no canvas");
    const finished = await page.locator(finishedCard).boundingBox() ?? assert.fail("no finished box");
    const open = await page.locator('[data-id="fold:1:3"]').boundingBox() ?? assert.fail("no open box");
    const last = await page.locator('[data-id="fold:1:4"]').boundingBox() ?? assert.fail("no last box");
    assert.ok(last.y >= open.y + open.height && last.x >= canvas.x && last.x + last.width <= canvas.x + canvas.width, `last box at ${String(last.x)}`);
    await capture(page, "tracked-work-map-phone-150");
    assert.ok(open.y >= finished.y + finished.height, "the open box is below the finished one");
    assert.ok(open.x >= canvas.x && open.x + open.width <= canvas.x + canvas.width, `box ${String(open.width)} in ${String(canvas.width)}`);
  } finally {
    await context.close();
  }
});
