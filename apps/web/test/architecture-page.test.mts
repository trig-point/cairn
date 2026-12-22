import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Locator, type Page } from "playwright";
import type { GroupedArchitectureModel } from "@cairn/contract/architecture";
import { REPOSITORY_LIST_PATH, REPOSITORY_MAP_PATH, type RepositoryMapResponse, type RepositoryRow } from "@cairn/contract";
import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { layoutLevel } from "../src/features/architecture/levels.ts";
import { REFRESH_RECHECK_MS } from "../src/features/architecture/repositoryQueries.ts";

const screenshotDirectory = process.env.CAIRN_ARCHITECTURE_SCREENSHOT_DIR;
let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
});

async function mount(page: Page): Promise<void> {
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/test/support/architecture-browser-harness.mts`) as typeof import("./support/architecture-browser-harness.mts");
    harness.mountArchitecture(document.getElementById("root") ?? document.body);
  }, sharedWebTestServerUrl());
}

// A box on a sectioned level is drawn once per section that connects to it, in section order. The first match is the box's own
// only when no earlier section draws it as a stand-in, which holds for every box these tests open.
const node = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`).first();
const search = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);

async function capture(page: Page, name: string): Promise<void> {
  if (screenshotDirectory === undefined || screenshotDirectory === "") return;
  await mkdir(screenshotDirectory, { recursive: true });
  await page.screenshot({ path: join(screenshotDirectory, `${name}.png`), animations: "disabled" });
}

void test("the page opens Cairn and then the sidecar, selects a part, and restores the view after a reload", async () => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await serveHost(page, { rows: [], maps: { [CAIRN_SOURCE_REPOSITORY]: NO_COPY } });
    await page.goto(`${sharedWebTestServerUrl()}/architecture?repo=${encodeURIComponent(CAIRN_SOURCE_REPOSITORY)}`, { waitUntil: "load" });
    await mount(page);
    const details = page.getByRole("complementary", { name: "Details" });
    await node(page, "cairn").waitFor();
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Cairn");
    await capture(page, "system-level");

    await node(page, "cairn").click();
    await details.getByRole("button", { name: "View Cairn parts" }).click();
    await node(page, "sidecar").waitFor();
    assert.deepEqual(search(page), { repo: CAIRN_SOURCE_REPOSITORY, level: "cairn" });
    await node(page, "sidecar").click();
    await details.getByRole("button", { name: "View Sidecar parts" }).click();
    await node(page, "sidecar-web-server").waitFor();
    assert.deepEqual(search(page), { repo: CAIRN_SOURCE_REPOSITORY, level: "sidecar" });
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Sidecar");
    await capture(page, "sidecar-parts");

    await node(page, "sidecar-web-server").click();
    await page.waitForURL((url) => url.searchParams.get("box") === "sidecar-web-server");
    await details.getByRole("heading", { level: 2, name: "Web server" }).waitFor();
    await details.getByRole("tab", { name: "Connections" }).click();
    const outLinks = await details.getByRole("region", { name: "Out" }).getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    const onMain = (path: string) => `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}/blob/main/${path}`;
    assert.deepEqual(outLinks, [onMain("packages/sidecar/src/auth.ts"), onMain("packages/sidecar/src/sidecar.ts"), onMain("packages/sidecar/src/architecture-map-source.ts")]);
    await capture(page, "part-details");

    await page.reload({ waitUntil: "load" });
    await mount(page);
    await node(page, "sidecar-web-server").waitFor();
    assert.deepEqual(search(page), { repo: CAIRN_SOURCE_REPOSITORY, level: "sidecar", box: "sidecar-web-server" });
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Web server");
    assert.equal(await page.getByRole("navigation", { name: "Levels" }).locator('[aria-current="page"]').textContent(), "Sidecar");
  } finally {
    await context.close();
  }
});


void test("the Architecture URL asks for a larger screen below 640 pixels", async () => {
  const page = await browser.newPage({ viewport: { width: 639, height: 900 } });
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    const asked = await serveHost(page, { rows: [], maps: {} });
    await page.goto(`${sharedWebTestServerUrl()}/architecture?repo=${encodeURIComponent(OLD)}`, { waitUntil: "load" });
    await mount(page);
    await page.getByText("Open this page on a larger screen.").waitFor({ timeout: WEB_TEST_HANG_CEILING_MS });
    assert.equal(await page.getByRole("main").textContent(), "Open this page on a larger screen.");
    await askSentinel(page);
    assert.deepEqual(asked, [SENTINEL]);
  } finally {
    await page.context().close();
  }
});

const PROGRAMS_LEVEL = "/architecture?level=cairn";
const CONNECTOR_LEVEL = "/architecture?level=connector";
const WINDOW = { width: 1440, height: 900 };
// Cairn's programs level draws its five groups as 12, 11, 8, 11 and 9 boxes, stand-ins included.
const PROGRAMS_SECTION_BOXES = [12, 11, 8, 11, 9];
const PROGRAMS_BOXES = 51;

// The page marks the canvas once every section is fitted, measured and spaced.
async function settled(page: Page): Promise<void> {
  await page.locator('[role="region"][aria-label="Architecture map"][data-sections-ready="true"]').waitFor();
}

async function openPrograms(page: Page, path = PROGRAMS_LEVEL): Promise<void> {
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}${path}`, { waitUntil: "load" });
  await mount(page);
  await settled(page);
}

async function groupsOf(levelId: string): Promise<{ readonly name: string; readonly boxes: readonly string[] }[]> {
  const model = JSON.parse(await readFile(new URL("../src/features/architecture/cairn-architecture.json", import.meta.url), "utf8")) as { levels: { level: string | null; groups: { name: string; boxes: string[] }[] }[] };
  return model.levels.find((entry) => entry.level === levelId)?.groups ?? assert.fail(`no groups for ${levelId}`);
}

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

/** Each section's fit mark, "<fit number> <width>x<height>". */
const fitMarks = (page: Page) => page.locator("section[data-section] .diagram").evaluateAll((panes) => panes.map((pane) => (pane as HTMLElement).dataset.fit ?? ""));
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
    await openPrograms(page);
    const groups = await groupsOf("cairn");
    const index = page.getByRole("navigation", { name: "Sections" }).getByRole("button");
    assert.deepEqual(await index.evaluateAll((buttons) => buttons.map((button) => button.textContent?.replace(/\s+/gu, " ").trim())), groups.map((group, position) => `${String(position + 1)}. ${group.name} ${String(PROGRAMS_SECTION_BOXES[position])} boxes`), "the index names the groups in order with their box counts");
    assert.equal(await page.locator("section[data-section]").count(), groups.length);
    const firstMarks = await fitMarks(page);
    const widest = await widestStretch(page);
    assert.ok(widest > 0 && widest <= 12, `widest canvas-height stretch shows ${String(widest)} boxes`);
    await capture(page, "programs-sections-top");
    const gapsWhileFitting = await resizeTo(page, 600);
    const shorter = await widestStretch(page);
    assert.ok(shorter > 0 && shorter <= 12, `after the window shrinks to 600 high the widest canvas-height stretch shows ${String(shorter)} boxes`);
    // Until the new fit is ready each section keeps its last measured gap, so no screen briefly shows more boxes.
    assert.ok(gapsWhileFitting.some((gap) => gap > 0), `every section lost its gap while the window shrank: ${gapsWhileFitting.join(", ")}`);
    await capture(page, "programs-short-window");
    await resizeTo(page, WINDOW.height);
    const againMarks = await fitMarks(page);
    assert.deepEqual(againMarks.map(markSize), firstMarks.map(markSize), "the panes are back at their first size");
    assert.deepEqual(againMarks.filter((mark, position) => mark === firstMarks[position]), [], "two finished fits at one pane size leave different marks");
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
    // The operator reaches fleet control, agent sessions and the commands; the corpus and optional services never connect to it.
    const operatorIn = await sections.evaluateAll((all) => all.map((section) => section.querySelectorAll('.react-flow__node[data-id="operator"]').length));
    assert.deepEqual(Object.fromEntries(groups.map((group, position) => [group.name, operatorIn[position]])), {
      "Fleet control": 1, "Agent sessions": 1, Corpus: 0, Commands: 1, "Optional services": 0,
    });
    const standIn = sections.nth(0).locator('.react-flow__node[data-id="operator"]');
    assert.equal(await standIn.getAttribute("aria-label"), "Operator, person, outside this view");
    assert.equal(await sections.nth(0).locator('.react-flow__node[data-id="sidecar"]').getAttribute("aria-label"), "Sidecar, program");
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
    const labels = [/^1\. Fleet control/u, /^2\. Agent sessions/u, /^3\. Corpus/u, /^4\. Commands/u, /^5\. Optional services/u];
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

const levelCrumbs = (page: Page) => page.getByRole("navigation", { name: "Levels" });
const panel = (page: Page) => page.getByRole("complementary", { name: "Details" });
const atSearch = (page: Page, expected: Record<string, string>) => page.waitForURL((url) => JSON.stringify(Object.fromEntries(url.searchParams)) === JSON.stringify(expected));
// The page draws the selected card's mark with a style rule, so the computed border is what shows it.
const borderOf = (page: Page, id: string) => node(page, id).locator(".diagram-card").evaluate((card) => getComputedStyle(card).borderTopColor);

/** The contrast of a card's selection ring against the canvas, with every opacity on the element that draws it applied. */
const ringContrast = (page: Page, id: string) => node(page, id).evaluate((card) => {
  const context = document.createElement("canvas").getContext("2d", { willReadFrequently: true });
  if (context === null) throw new Error("no 2d context");
  const rgb = (color: string) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    return Array.from(context.getImageData(0, 0, 1, 1).data.slice(0, 3));
  };
  const luminance = (channels: readonly number[]) => channels
    .map((channel) => (channel / 255 <= 0.04045 ? channel / 255 / 12.92 : ((channel / 255 + 0.055) / 1.055) ** 2.4))
    .reduce((sum, channel, index) => sum + channel * ([0.2126, 0.7152, 0.0722][index] ?? 0), 0);
  const ring = [card, card.querySelector(".diagram-card")].find((element) => element !== null && getComputedStyle(element).boxShadow !== "none");
  if (ring === undefined || ring === null) return 0;
  const color = /^(.*?\))/u.exec(getComputedStyle(ring).boxShadow)?.[1] ?? "";
  let opacity = 1;
  for (let element: Element | null = ring; element !== null; element = element.parentElement) opacity *= Number(getComputedStyle(element).opacity);
  const pane = card.closest(".diagram");
  if (pane === null) throw new Error("no diagram");
  const behind = rgb(getComputedStyle(pane).getPropertyValue("--xy-background-color").trim());
  const seen = rgb(color).map((channel, index) => channel * opacity + (behind[index] ?? 0) * (1 - opacity));
  const [light = 0, dark = 0] = [luminance(seen), luminance(behind)].sort((first, second) => second - first);
  return (light + 0.05) / (dark + 0.05);
});

void test("choosing a box with parts selects and marks it without opening it or fitting any diagram again", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    const marks = await fitMarks(page);
    const plain = await borderOf(page, "sidecar");
    await node(page, "sidecar").click();
    await atSearch(page, { level: "cairn", box: "sidecar" });
    await panel(page).getByRole("heading", { level: 2, name: "Sidecar" }).waitFor();
    assert.notEqual(await borderOf(page, "sidecar"), plain);
    await node(page, "connector").focus();
    await page.keyboard.press("Enter");
    await atSearch(page, { level: "cairn", box: "connector" });
    await panel(page).getByRole("heading", { level: 2, name: "Connector" }).waitFor();
    await settled(page);
    assert.equal(await borderOf(page, "sidecar"), plain);
    assert.deepEqual(await fitMarks(page), marks);
    await capture(page, "selected-connector");
    const describedBy = await node(page, "connector").getAttribute("aria-describedby") ?? "";
    assert.equal(await page.locator(`[id="${describedBy}"]`).first().textContent(), "Enter chooses the card. Escape returns to the diagram.");
    // The operator only stands in on this level, so its card is muted.
    await node(page, "operator").click();
    await atSearch(page, { level: "cairn", box: "operator" });
    await panel(page).getByRole("heading", { level: 2, name: "Operator" }).waitFor();
    await page.emulateMedia({ colorScheme: "light" });
    const light = await ringContrast(page, "operator");
    assert.ok(light >= 3, `the light ring on a muted card is ${light.toFixed(2)} to 1`);
    await capture(page, "selected-stand-in-light");
    await page.emulateMedia({ colorScheme: "dark" });
    const dark = await ringContrast(page, "operator");
    assert.ok(dark >= 3, `the dark ring on a muted card is ${dark.toFixed(2)} to 1`);
    await capture(page, "selected-stand-in-dark");
  } finally {
    await context.close();
  }
});

/** Presses the sidecar card's parts button, waits for its level, goes back, and returns where the page was each time. */
async function openSidecarFromCard(press: (page: Page, button: ReturnType<Page["getByRole"]>) => Promise<void>) {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    await press(page, node(page, "sidecar").getByRole("button", { name: "View Sidecar parts" }));
    await node(page, "sidecar-web-server").waitFor();
    await atSearch(page, { level: "sidecar" });
    const opened = search(page);
    await page.goBack();
    await atSearch(page, { level: "cairn", box: "sidecar" });
    return { opened, back: search(page) };
  } finally {
    await context.close();
  }
}

const SIDECAR_THERE_AND_BACK = { opened: { level: "sidecar" }, back: { level: "cairn", box: "sidecar" } };

void test("the card's parts button opens the level on click, and Back returns with that box selected", async () => {
  assert.deepEqual(await openSidecarFromCard((_page, button) => button.click()), SIDECAR_THERE_AND_BACK);
});

void test("the card's parts button opens the level on Enter, and Back returns with that box selected", async () => {
  const pressEnter = async (page: Page, button: ReturnType<Page["getByRole"]>) => {
    await button.focus();
    await page.keyboard.press("Enter");
  };
  assert.deepEqual(await openSidecarFromCard(pressEnter), SIDECAR_THERE_AND_BACK);
});

void test("switching tabs keeps the summary where it is, and Details is shown first", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page, "/architecture?level=cairn&box=sidecar");
    const details = panel(page);
    const summary = async () => ({
      heading: await details.getByRole("heading", { level: 2 }).boundingBox(),
      action: await details.getByRole("button", { name: "View Sidecar parts" }).boundingBox(),
    });
    const before = await summary();
    await details.getByRole("tablist", { name: "Box information" }).waitFor();
    assert.equal(await details.getByRole("tab", { selected: true }).textContent(), "Details");
    await details.getByRole("region", { name: "Code" }).waitFor();
    assert.equal(await details.getByRole("region", { name: "Out" }).count(), 0);
    await capture(page, "sidecar-selected-details");
    await details.getByRole("tab", { name: "Connections" }).click();
    await details.getByRole("region", { name: "Out" }).waitFor();
    await details.getByRole("region", { name: "In" }).waitFor();
    assert.equal(await details.getByRole("region", { name: "Code" }).count(), 0);
    assert.deepEqual(await summary(), before);
    await capture(page, "sidecar-selected-connections");
  } finally {
    await context.close();
  }
});

void test("the breadcrumb returns to the originating level with the box selected", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page, "/architecture?level=cairn&box=sidecar");
    await panel(page).getByRole("button", { name: "View Sidecar parts" }).click();
    await node(page, "sidecar-web-server").waitFor();
    await capture(page, "sidecar-parts-level");
    await levelCrumbs(page).getByRole("button", { name: "Cairn" }).click();
    await atSearch(page, { level: "cairn", box: "sidecar" });
    await panel(page).getByRole("heading", { level: 2, name: "Sidecar" }).waitFor();
    assert.deepEqual(search(page), { level: "cairn", box: "sidecar" });
    await settled(page);
    await capture(page, "back-on-programs");
  } finally {
    await context.close();
  }
});

void test("a program opened as a stand-in keeps its own crumbs, and Back returns to the level it was opened from", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/architecture?level=sidecar`, { waitUntil: "load" });
    await mount(page);
    await node(page, "connector").getByRole("button", { name: "View Connector parts" }).click();
    await atSearch(page, { level: "connector" });
    await levelCrumbs(page).locator('[aria-current="page"]').filter({ hasText: "Connector" }).waitFor();
    assert.deepEqual(await levelCrumbs(page).getByRole("button").allTextContents(), ["System", "Cairn"]);
    await page.goBack();
    await atSearch(page, { level: "sidecar", box: "connector" });
    await panel(page).getByRole("heading", { level: 2, name: "Connector" }).waitFor();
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
const skippingMap = {
  criticalPath: [],
  tasks: [0, 1, 2, 3].flatMap((row) => [1, 2, 3, 4, 5].map((wave) => ({
    task: `r${String(row)}c${String(wave)}`, ticket: null, wave, state: "waiting", section: { id: `s${String(row)}`, label: `S${String(row)}` },
    dependsOn: [
      ...(wave > 1 ? [`r${String(row)}c${String(wave - 1)}`] : []),
      ...(wave > 2 ? [`r${String(row)}c1`] : []),
      ...(wave === 5 && row > 0 ? ["r0c1"] : []),
    ],
  }))),
};

void test("a Tracked Work map line routed beyond the outermost card stays inside a wide, short canvas", async () => {
  const context = await browser.newContext({ viewport: { width: 2400, height: 600 } });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/tracked-work`, { waitUntil: "load" });
    await page.evaluate(async ([origin, input]) => {
      const harness = await import(`${origin ?? ""}/test/support/architecture-browser-harness.mts`) as typeof import("./support/architecture-browser-harness.mts");
      harness.mountMap(document.getElementById("root") ?? document.body, JSON.parse(input ?? "null") as Parameters<typeof harness.mountMap>[1]);
    }, [sharedWebTestServerUrl(), JSON.stringify(skippingMap)]);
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

const OLD = "octo/old-tool";
const COMMIT = "a1".repeat(20);
const NO_COPY: RepositoryMapResponse = { model: null, commit: null, refreshing: false };
const SENTINEL = "/api/architecture/sentinel";

const storedPointers = [{ path: "src dir/a#b.ts", symbol: "start(" }];
const storedBox = (id: string, kind: "system" | "program", parent: string | null, name: string) =>
  ({ id, kind, name, technology: "TypeScript", description: "A stored box.", details: "A stored box.", parent, pointers: storedPointers });
const STORED: NonNullable<RepositoryMapResponse["model"]> = {
  boxes: [storedBox("widget", "system", null, "Widget"), storedBox("server", "program", "widget", "Server")],
  connections: [],
  levels: [{ level: null, groups: [{ name: "All", boxes: ["widget"] }] }, { level: "widget", groups: [{ name: "All", boxes: ["server"] }] }],
};
const DRAWABLE: RepositoryMapResponse = { model: STORED, commit: COMMIT, refreshing: false };

const listed = (repository: string, onboarding: RepositoryRow["onboarding"], map: RepositoryRow["map"], lastReadAt: string | null): RepositoryRow =>
  ({ repository, onboarding, map, lastReadAt, lastSeenAt: "2026-03-04T20:30:00Z" });
const PULL_REQUEST = `${GITHUB_WEB_ORIGIN}/octo/new-tool/pull/12`;
const ROWS: RepositoryRow[] = [
  listed(CAIRN_SOURCE_REPOSITORY, { state: "onboarded" }, { state: "accepted" }, null),
  listed("octo/broken", { state: "not-onboarded" }, { state: "invalid", reason: "box \"a\" has no name" }, null),
  listed("octo/empty", { state: "not-onboarded" }, { state: "no-map" }, null),
  listed("octo/new-tool", { state: "onboarding", step: "Drafting the map", pullRequest: PULL_REQUEST }, { state: "unread" }, null),
  listed(OLD, { state: "onboarded" }, { state: "could-not-check" }, "2026-01-02T03:04:00Z"),
  listed("octo/quiet", { state: "unread" }, { state: "could-not-check" }, null),
];

type Host = {
  /** Undefined makes the list request fail. */
  readonly rows: readonly RepositoryRow[] | undefined;
  /** What the list answers from its second request on, when that differs. */
  readonly later?: readonly RepositoryRow[];
  /** A repository with no entry is one the host refuses; a list of replies is given out in order, the last one kept. */
  readonly maps: Readonly<Record<string, RepositoryMapResponse | readonly RepositoryMapResponse[]>>;
};

/** Stands in for the host's two routes and returns what the page asked, in order. */
async function serveHost(page: Page, host: Host): Promise<string[]> {
  const asked: string[] = [];
  await page.route("**/api/architecture/**", (route) => {
    const url = new URL(route.request().url());
    const repository = url.searchParams.get("repo");
    asked.push(repository === null ? url.pathname : `${url.pathname} ${repository}`);
    if (url.pathname === SENTINEL) return route.fulfill({ json: {} });
    if (url.pathname === REPOSITORY_LIST_PATH) {
      const rows = asked.filter((entry) => entry === REPOSITORY_LIST_PATH).length > 1 ? host.later ?? host.rows : host.rows;
      return rows === undefined ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { repositories: rows } });
    }
    const replies = [host.maps[repository ?? ""] ?? []].flat();
    const reply = replies[Math.min(asked.filter((entry) => entry === asked.at(-1)).length, replies.length) - 1];
    return reply === undefined ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: reply });
  });
  return asked;
}

/** A request the test makes itself, so that any the page made before it has been seen. */
const askSentinel = (page: Page) => page.evaluate((path) => fetch(path).then(() => undefined), SENTINEL);
const mapAsk = (repository: string) => `${REPOSITORY_MAP_PATH} ${repository}`;

async function onHost(host: Host, path: string, check: (page: Page, asked: string[]) => Promise<void>, clock = false): Promise<void> {
  const context = await browser.newContext({ viewport: WINDOW });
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
    await mount(page);
    await check(page, asked);
  } finally {
    await context.close();
  }
}

const CLOCK_START = Date.parse("2026-03-05T12:00:00Z");

/** Moves a stopped clock in small steps until the page shows what is waited for; drawing and query updates need timers. */
async function stepUntil(page: Page, shown: Locator): Promise<void> {
  while (!(await shown.first().isVisible())) await page.clock.runFor(10);
}

const repositoryRow = (page: Page, repository: string) => page.locator(`tr[data-repository="${repository}"]`);
const openMap = (page: Page, repository: string) => page.getByRole("link", { name: `Open map of ${repository}` }).click();
const listedNames = (page: Page) => page.locator("tr[data-repository]").evaluateAll((rows) => rows.map((row) => row.getAttribute("data-repository")));

void test("the address with nothing in it lists every repository in the host's order with its status and times", async () => {
  await onHost({ rows: ROWS, maps: {} }, "/architecture", async (page, asked) => {
    await repositoryRow(page, OLD).waitFor();
    assert.deepEqual(await listedNames(page), ROWS.map((entry) => entry.repository));
    const text = async (repository: string) => await repositoryRow(page, repository).innerText();
    assert.match(await text(OLD), /octo\s+old-tool\s+Last used Mar 4, 3:30 PM ET[\s\S]*Onboarded[\s\S]*Read Jan 1, 10:04 PM ET[\s\S]*Could not check the map/u);
    assert.match(await text("octo/new-tool"), /Onboarding\s+Drafting the map #12/u);
    assert.doesNotMatch(await text("octo/new-tool"), /Never read|Updated|Read [A-Z]/u);
    assert.equal(await repositoryRow(page, "octo/new-tool").getByRole("link", { name: "#12" }).getAttribute("href"), PULL_REQUEST);
    assert.match(await text("octo/empty"), /Not onboarded/u);
    assert.match(await text("octo/quiet"), /Not read yet[\s\S]*Could not check the map/u);
    await repositoryRow(page, "octo/broken").getByText("Map invalid").click();
    await repositoryRow(page, "octo/broken").getByText('box "a" has no name').waitFor();
    await page.getByText("Not counted: earlier work, and starts without a checked GitHub repository.").waitFor();
    const filters = page.getByRole("group", { name: "Status" }).getByRole("button");
    assert.deepEqual(await filters.allInnerTexts(), ["All 6", "Onboarded 2", "Onboarding 1", "Not onboarded 2"]);
    await filters.filter({ hasText: "Not onboarded" }).click();
    assert.deepEqual(await listedNames(page), ["octo/broken", "octo/empty"]);
    await capture(page, "repository-list");
    assert.deepEqual(asked, [REPOSITORY_LIST_PATH]);
  });
});

void test("a repository from before opens its stored copy with the time it was read and links its files at that commit", async () => {
  await onHost({ rows: ROWS, maps: { [OLD]: DRAWABLE } }, "/architecture", async (page, asked) => {
    await openMap(page, OLD);
    await node(page, "widget").waitFor();
    assert.deepEqual(search(page), { repo: OLD });
    await page.getByText("Read Jan 1, 10:04 PM ET. Latest check failed", { exact: true }).waitFor();
    const code = panel(page).getByRole("region", { name: "Code" }).getByRole("link");
    assert.equal(await code.getAttribute("href"), `${GITHUB_WEB_ORIGIN}/${OLD}/blob/${COMMIT}/src%20dir/a%23b.ts`);
    await askSentinel(page);
    assert.deepEqual(asked, [REPOSITORY_LIST_PATH, mapAsk(OLD), REPOSITORY_LIST_PATH, SENTINEL]);
  });
});

void test("a refresh, back and forward restore the chosen repository and level, and another repository starts at its system level", async () => {
  await onHost({ rows: ROWS, maps: { [OLD]: DRAWABLE, "octo/new-tool": DRAWABLE } }, "/architecture", async (page) => {
    await openMap(page, OLD);
    await node(page, "widget").getByRole("button", { name: "View Widget parts" }).click();
    await atSearch(page, { repo: OLD, level: "widget" });
    await levelCrumbs(page).getByRole("button", { name: "System" }).click();
    await atSearch(page, { repo: OLD, box: "widget" });
    await panel(page).getByRole("button", { name: "View Widget parts" }).click();
    await node(page, "server").click();
    await atSearch(page, { repo: OLD, level: "widget", box: "server" });
    await page.reload({ waitUntil: "load" });
    await mount(page);
    await panel(page).getByRole("heading", { level: 2, name: "Server" }).waitFor();
    assert.deepEqual(search(page), { repo: OLD, level: "widget", box: "server" });
    await page.getByRole("link", { name: "Repositories" }).click();
    await openMap(page, "octo/new-tool");
    await node(page, "widget").waitFor();
    assert.deepEqual(search(page), { repo: "octo/new-tool" });
    const reread = page.waitForRequest((request) => new URL(request.url()).pathname === REPOSITORY_LIST_PATH);
    await page.goBack();
    await reread;
    await repositoryRow(page, OLD).waitFor();
    await page.goBack();
    await panel(page).getByRole("heading", { level: 2, name: "Server" }).waitFor();
    assert.deepEqual(search(page), { repo: OLD, level: "widget", box: "server" });
    await page.goForward();
    await repositoryRow(page, OLD).waitFor();
  });
});

void test("a repository with no map to draw says why in one line and draws nothing", async () => {
  const cases = [
    { repository: "octo/broken", line: "This map is invalid.", reason: 'box "a" has no name' },
    { repository: "octo/empty", line: "This repository has no map.", reason: undefined },
    { repository: "octo/quiet", line: "The map could not be checked.", reason: undefined },
    { repository: "octo/new-tool", line: "The map is not read yet.", reason: undefined },
  ];
  await onHost({ rows: ROWS, maps: Object.fromEntries(cases.map((entry) => [entry.repository, NO_COPY])) }, "/architecture", async (page) => {
    for (const { repository, line, reason } of cases) {
      await openMap(page, repository);
      await page.getByRole("main").getByText(line, { exact: true }).waitFor();
      assert.equal(await page.locator(".react-flow__node").count(), 0, repository);
      if (reason !== undefined) {
        await page.locator("details > summary").click();
        await page.getByRole("main").getByText(reason).waitFor();
        await capture(page, "invalid-map");
      } else {
        assert.equal(await page.locator("details").count(), 0, repository);
      }
      await page.getByRole("link", { name: "Repositories" }).click();
    }
  });
});

async function askedOnceMore(trigger: (page: Page) => Promise<unknown>): Promise<void> {
  const reading: RepositoryMapResponse = { model: null, commit: null, refreshing: true };
  await onHost({ rows: ROWS, maps: { "octo/new-tool": [reading, { ...DRAWABLE, refreshing: true }] } }, "/architecture?repo=octo/new-tool", async (page, asked) => {
    await stepUntil(page, page.getByText("Reading the map."));
    await askSentinel(page);
    assert.deepEqual(asked, [REPOSITORY_LIST_PATH, mapAsk("octo/new-tool"), REPOSITORY_LIST_PATH, SENTINEL]);
    const second = page.waitForResponse((response) => response.url().includes(REPOSITORY_MAP_PATH));
    await trigger(page);
    await second;
    await stepUntil(page, node(page, "widget"));
    await page.clock.runFor(REFRESH_RECHECK_MS * 3);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await askSentinel(page);
    assert.equal(asked.filter((entry) => entry === mapAsk("octo/new-tool")).length, 2);
    assert.equal(asked.filter((entry) => entry === REPOSITORY_LIST_PATH).length, 3);
  }, true);
}

void test("a map still being read is asked for once more after the delay, and not again", () =>
  askedOnceMore((page) => page.clock.runFor(REFRESH_RECHECK_MS)));

void test("a map still being read is asked for once more after window focus, and not again", () =>
  askedOnceMore((page) => page.evaluate(() => window.dispatchEvent(new Event("focus")))));

void test("Cairn is listed and draws its bundled map when the host's list cannot be read", async () => {
  const reading: RepositoryMapResponse = { ...DRAWABLE, refreshing: true };
  await onHost({ rows: undefined, maps: { [OLD]: reading } }, `/architecture?repo=${encodeURIComponent(OLD)}`, async (page, asked) => {
    await stepUntil(page, node(page, "widget"));
    // A map that is taken down and drawn again would lose this mark.
    await page.locator("[data-architecture-map]").evaluate((drawn) => drawn.setAttribute("data-first-drawing", ""));
    const second = page.waitForResponse((response) => response.url().includes(REPOSITORY_MAP_PATH));
    const reread = page.waitForResponse((response) => response.url().endsWith(REPOSITORY_LIST_PATH));
    await page.clock.runFor(REFRESH_RECHECK_MS);
    await Promise.all([second, reread]);
    await askSentinel(page);
    await page.clock.runFor(100);
    assert.equal(await page.locator("[data-first-drawing]").count(), 1);
    assert.equal(asked.filter((entry) => entry === mapAsk(OLD)).length, 2);
    await page.getByRole("link", { name: "Repositories" }).click();
    await stepUntil(page, page.getByText("Repository list unavailable."));
    assert.deepEqual(await listedNames(page), [CAIRN_SOURCE_REPOSITORY]);
    await openMap(page, CAIRN_SOURCE_REPOSITORY);
    await stepUntil(page, node(page, "cairn"));
    assert.deepEqual(search(page), { repo: CAIRN_SOURCE_REPOSITORY });
  }, true);
});

const NEVER_READ = listed("octo/fresh", { state: "unread" }, { state: "unread" }, null);

void test("a map reply newer than the list is shown with the time the list then gives it", async () => {
  const later = [listed("octo/fresh", { state: "onboarded" }, { state: "accepted" }, "2026-01-02T03:04:00Z")];
  await onHost({ rows: [NEVER_READ], later, maps: { "octo/fresh": DRAWABLE } }, "/architecture?repo=octo/fresh", async (page) => {
    await page.getByText("Read Jan 1, 10:04 PM ET", { exact: true }).waitFor();
    assert.equal(await page.locator("[data-architecture-map]").count(), 1);
  });
});

void test("a first map that turned out invalid says so though the list was older", async () => {
  const later = [listed("octo/fresh", { state: "not-onboarded" }, { state: "invalid", reason: "box \"b\" has no name" }, null)];
  await onHost({ rows: [NEVER_READ], later, maps: { "octo/fresh": NO_COPY } }, "/architecture?repo=octo/fresh", async (page) => {
    await page.getByText("This map is invalid.", { exact: true }).waitFor();
    await page.locator("details > summary").click();
    await page.getByText('box "b" has no name').waitFor();
    assert.equal(await page.locator(".react-flow__node").count(), 0);
  });
});

void test("Cairn is listed first when the host's list does not have it", async () => {
  await onHost({ rows: ROWS.slice(4, 5), maps: {} }, "/architecture", async (page) => {
    await repositoryRow(page, OLD).waitFor();
    assert.deepEqual(await listedNames(page), [CAIRN_SOURCE_REPOSITORY, OLD]);
  });
});

void test("an unlisted repository shows Cairn's map with one line and keeps the address", async () => {
  await onHost({ rows: ROWS, maps: {} }, "/architecture?repo=octo/gone&level=cairn", async (page, asked) => {
    await page.getByText("Repository not listed.").waitFor();
    await settled(page);
    assert.deepEqual(search(page), { repo: "octo/gone", level: "cairn" });
    assert.deepEqual(asked, [REPOSITORY_LIST_PATH]);
  });
});

void test("a link with a level and no repository shows Cairn's map and asks the host nothing", async () => {
  await onHost({ rows: ROWS, maps: {} }, "/architecture?level=sidecar", async (page, asked) => {
    await node(page, "sidecar-web-server").waitFor();
    await levelCrumbs(page).getByRole("button", { name: "Cairn" }).click();
    await atSearch(page, { level: "cairn", box: "sidecar" });
    await askSentinel(page);
    assert.deepEqual(asked, [SENTINEL]);
  });
});
