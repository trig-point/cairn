import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import type { GroupedArchitectureModel } from "@cairn/contract/architecture";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { capture, openPrograms, PROGRAMS_LEVEL, setZoom, WINDOW } from "./support/architecture-page.mts";
import { layoutLevel } from "../src/features/architecture/levels.ts";
import type { MapInput } from "../src/shared/keel-map/keelMap.ts";

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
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
  await onLevel(PROGRAMS_LEVEL, skippingLine(2, "connector", "herdr"));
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

void test("the finished box opens on a click and folds again, the keyboard following, and a refresh fits again when the finished box is outside the viewport", async () => {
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
    await page.locator(".react-flow__node").filter({ hasText: "8 done" }).waitFor();
    await page.waitForFunction((selector) => {
      const box = document.querySelector(selector)?.getBoundingClientRect();
      const canvas = document.querySelector(".tracked-map__canvas")?.getBoundingClientRect();
      return box !== undefined && canvas !== undefined && box.left >= canvas.left && box.right <= canvas.right
        && box.top >= canvas.top && box.bottom <= canvas.bottom;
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
