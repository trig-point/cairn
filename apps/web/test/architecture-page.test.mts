import assert from "node:assert/strict";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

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

// A box on a sectioned level is drawn once per section that connects to it; the first is the one in its own section.
const node = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`).first();
const search = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);

async function capture(page: Page, name: string): Promise<void> {
  if (screenshotDirectory === undefined || screenshotDirectory === "") return;
  await mkdir(screenshotDirectory, { recursive: true });
  await page.screenshot({ path: join(screenshotDirectory, `${name}.png`) });
}

void test("the page opens Cairn and then the sidecar, selects a part, and restores the view after a reload", async () => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/architecture`, { waitUntil: "load" });
    await mount(page);
    const details = page.getByRole("complementary", { name: "Details" });
    await node(page, "cairn").waitFor();
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Cairn");
    await capture(page, "system-level");

    await node(page, "cairn").click();
    await node(page, "sidecar").waitFor();
    assert.deepEqual(search(page), { level: "cairn" });
    await node(page, "sidecar").click();
    await node(page, "sidecar-web-server").waitFor();
    assert.deepEqual(search(page), { level: "sidecar" });
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Sidecar");
    await capture(page, "sidecar-parts");

    await node(page, "sidecar-web-server").click();
    await page.waitForURL((url) => url.searchParams.get("box") === "sidecar-web-server");
    await details.getByRole("heading", { level: 2, name: "Web server" }).waitFor();
    const outLinks = await details.getByRole("region", { name: "Out" }).getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    const onMain = (path: string) => `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}/blob/main/${path}`;
    assert.deepEqual(outLinks, [onMain("packages/sidecar/src/auth.ts"), onMain("packages/sidecar/src/sidecar.ts")]);
    await capture(page, "part-details");

    await page.reload({ waitUntil: "load" });
    await mount(page);
    await node(page, "sidecar-web-server").waitFor();
    assert.deepEqual(search(page), { level: "sidecar", box: "sidecar-web-server" });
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
    await page.goto(`${sharedWebTestServerUrl()}/architecture`, { waitUntil: "load" });
    await mount(page);
    const mainText = await page.getByRole("main").textContent({ timeout: WEB_TEST_HANG_CEILING_MS });
    assert.ok(mainText === "Open this page on a larger screen.", "Expected only the larger-screen line");
  } finally {
    await page.context().close();
  }
});

const PROGRAMS_LEVEL = "/architecture?level=cairn";
const WINDOW = { width: 1440, height: 900 };
// Cairn's programs level draws its five groups as 12, 11, 7, 10 and 9 boxes, stand-ins included.
const PROGRAMS_SECTION_BOXES = [12, 11, 7, 10, 9];
const PROGRAMS_BOXES = 49;

// The space between sections is set from the laid-out cards, so wait until the canvas height holds still.
async function settled(page: Page): Promise<void> {
  await page.evaluate(() => new Promise<void>((resolve) => {
    const canvas = document.querySelector('[role="region"][aria-label="Architecture map"]');
    let last = -1;
    let still = 0;
    const tick = () => {
      const height = canvas?.scrollHeight ?? 0;
      still = height === last ? still + 1 : 0;
      last = height;
      if (still >= 20) resolve(); else requestAnimationFrame(tick);
    };
    tick();
  }));
}

async function openPrograms(page: Page): Promise<void> {
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}${PROGRAMS_LEVEL}`, { waitUntil: "load" });
  await mount(page);
  // A section has laid out once it has cards and its canvas has fitted them into view; how many cards is asserted by the cases.
  await page.waitForFunction(() => {
    const sections = [...document.querySelectorAll("section[data-section]")];
    const fitted = (viewport: Element) => !/^translate\(0(px)?,\s*0(px)?\)\s*scale\(1\)$/u.test((viewport as HTMLElement).style.transform);
    return sections.length > 0 && sections.every((section) => section.querySelector(".react-flow__node") !== null && [...section.querySelectorAll(".react-flow__viewport")].every(fitted));
  });
  await settled(page);
}

async function groupsOf(levelId: string): Promise<{ readonly name: string; readonly boxes: readonly string[] }[]> {
  const model = JSON.parse(await readFile(new URL("../src/features/architecture/cairn-architecture.json", import.meta.url), "utf8")) as { levels: { level: string | null; groups: { name: string; boxes: string[] }[] }[] };
  return model.levels.find((entry) => entry.level === levelId)?.groups ?? assert.fail(`no groups for ${levelId}`);
}

void test("Cairn's programs level is drawn as its groups in order on one scrolling canvas with a section index, and no window-height stretch of it shows more than 12 boxes", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    const groups = await groupsOf("cairn");
    const index = page.getByRole("navigation", { name: "Sections" }).getByRole("button");
    assert.deepEqual(await index.evaluateAll((buttons) => buttons.map((button) => button.textContent?.replace(/\s+/gu, " ").trim())), groups.map((group, position) => `${String(position + 1)}. ${group.name} ${String(PROGRAMS_SECTION_BOXES[position])} boxes`), "the index names the groups in order with their box counts");
    assert.equal(await page.locator("section[data-section]").count(), groups.length);
    const widest = await page.evaluate(() => {
      const canvas = document.querySelector('[role="region"][aria-label="Architecture map"]');
      if (canvas === null) throw new Error("no canvas");
      const origin = canvas.getBoundingClientRect().top - canvas.scrollTop;
      const spans = [...canvas.querySelectorAll(".react-flow__node")].map((card) => {
        const rect = card.getBoundingClientRect();
        return { top: rect.top - origin, bottom: rect.bottom - origin };
      });
      const stretch = window.innerHeight;
      const starts = spans.flatMap((span) => [span.top - stretch + 0.01, span.bottom - 0.01]);
      return Math.max(...starts.map((start) => spans.filter((span) => span.bottom > start && span.top < start + stretch).length));
    });
    assert.ok(widest > 0 && widest <= 12, `widest window-height stretch shows ${String(widest)} boxes`);
    await capture(page, "programs-sections-top");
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
    const { longest, view, sections } = await page.evaluate(() => {
      const canvas = document.querySelector('[role="region"][aria-label="Architecture map"]');
      if (canvas === null) throw new Error("no canvas");
      const spans = [...canvas.querySelectorAll(".react-flow__node")].map((card) => {
        const rect = card.getBoundingClientRect();
        return { top: rect.top, bottom: rect.bottom };
      }).sort((first, second) => first.top - second.top);
      let reach = spans[0]?.bottom ?? 0;
      let widest = 0;
      for (const span of spans.slice(1)) {
        widest = Math.max(widest, span.top - reach);
        reach = Math.max(reach, span.bottom);
      }
      return { longest: widest, view: canvas.clientHeight, sections: document.querySelectorAll("section[data-section]").length };
    });
    assert.equal(sections, PROGRAMS_SECTION_BOXES.length);
    assert.ok(longest < view, `a stretch of ${String(Math.round(longest))} px has no card, and the canvas shows ${String(view)} px`);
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
    const cards = await page.locator(".react-flow__node").evaluateAll((all) => all.map((card) => {
      const frame = card.querySelector(".diagram-card")?.getBoundingClientRect();
      const canvas = card.closest(".diagram")?.getBoundingClientRect();
      const bounds = card.getBoundingClientRect();
      const description = card.querySelector(".diagram-card-description");
      const chips = card.querySelector(".diagram-card-chips")?.getBoundingClientRect();
      return {
        id: card.getAttribute("data-id"),
        inside: canvas !== undefined && bounds.left >= canvas.left + 16 && bounds.right <= canvas.right - 16,
        description: description?.textContent ?? null,
        cut: description === null ? true : description.scrollHeight > description.clientHeight,
        chipsInside: frame !== undefined && chips !== undefined && chips.bottom <= frame.bottom + 1,
      };
    }));
    assert.equal(cards.length, PROGRAMS_BOXES);
    assert.deepEqual(cards.filter((card) => card.description !== model.boxes.find((box) => box.id === card.id)?.description), []);
    assert.deepEqual(cards.filter((card) => card.cut || !card.chipsInside).map((card) => card.id), []);
    assert.deepEqual(cards.filter((card) => !card.inside).map((card) => card.id), [], "a card sits within 16 px of its canvas edge or past it");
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
    await page.getByRole("region", { name: "Architecture map" }).evaluate((canvas) => {
      const spans = [...canvas.querySelectorAll("section[data-section]")].map((section) => [...section.querySelectorAll(".react-flow__node")].map((card) => card.getBoundingClientRect()));
      const origin = canvas.getBoundingClientRect().top - canvas.scrollTop;
      const end = Math.max(...(spans[0] ?? []).map((rect) => rect.bottom)) - origin;
      const start = Math.min(...(spans[1] ?? []).map((rect) => rect.top)) - origin;
      canvas.scrollTop = (end + start) / 2 - canvas.clientHeight / 2;
    });
    await index.locator('button[aria-current="location"]').filter({ hasText: /^[12]\./u }).waitFor();
    await capture(page, "programs-boundary-1-2");
  } finally {
    await context.close();
  }
});

void test("the wheel over a section scrolls the canvas instead of zooming that section", async () => {
  const context = await browser.newContext({ viewport: WINDOW });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await openPrograms(page);
    const box = await page.getByRole("region", { name: "Architecture map" }).boundingBox();
    assert.ok(box !== null);
    const transform = () => page.locator(".react-flow__viewport").first().evaluate((element) => (element as HTMLElement).style.transform);
    const before = await transform();
    await page.mouse.move(box.x + box.width / 2, box.y + 120);
    await page.mouse.wheel(0, 300);
    await page.waitForFunction(() => (document.querySelector('[role="region"][aria-label="Architecture map"]')?.scrollTop ?? 0) > 0);
    assert.equal(await transform(), before);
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
    await settled(page);
    assert.deepEqual(await tops(), before.tops);
  } finally {
    await context.close();
  }
});
