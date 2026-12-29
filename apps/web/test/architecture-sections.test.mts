import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";

import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { CAIRN_SOURCE_REPOSITORY } from "@cairn/contract/config-values";
import { capture, CANVAS, fitMarks, layoutSelect, NO_COPY, openPrograms, serveHost, settleAfter, setZoom, WINDOW } from "./support/architecture-page.mts";

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
});

const CONNECTOR_LEVEL = "/architecture?level=connector";

// Cairn's programs level draws its six groups as 12, 12, 5, 12, 12 and 11 boxes, stand-ins included.
const PROGRAMS_SECTION_BOXES = [12, 12, 5, 12, 12, 11];
const PROGRAMS_BOXES = 64;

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
      "Fleet control": 1, "Agent sessions": 0, "Stored state": 0, "Corpus and session moves": 1, Commands: 1, "Optional services": 0,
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
    const labels = [/^1\. Fleet control/u, /^2\. Agent sessions/u, /^3\. Stored state/u, /^4\. Corpus and session moves/u, /^5\. Commands/u, /^6\. Optional services/u];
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
