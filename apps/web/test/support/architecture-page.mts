import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { Page } from "playwright";
import { REPOSITORY_LAYOUT_PATH, REPOSITORY_LIST_PATH, REPOSITORY_ONBOARDING_PATH, REPOSITORY_ONBOARDING_RELEASE_PATH, type RepositoryLayout, type RepositoryMapResponse, type RepositoryRow } from "@cairn/contract";

import type { MachineFeed } from "../../src/shared/fleet/model.ts";
import { sharedWebTestServerUrl } from "./shared-web-test-server.mts";

const screenshotDirectory = process.env.CAIRN_ARCHITECTURE_SCREENSHOT_DIR;

export async function mount(page: Page, feeds: MachineFeed[] = []): Promise<void> {
  await page.evaluate(async ({ origin, machines }) => {
    const harness = await import(`${origin}/test/support/architecture-browser-harness.mts`) as typeof import("./architecture-browser-harness.mts");
    harness.mountArchitecture(document.getElementById("root") ?? document.body, machines);
  }, { origin: sharedWebTestServerUrl(), machines: feeds });
}

export async function changeFeeds(page: Page, feeds: MachineFeed[]): Promise<void> {
  await page.evaluate(async ({ origin, machines }) => {
    const harness = await import(`${origin}/test/support/architecture-browser-harness.mts`) as typeof import("./architecture-browser-harness.mts");
    harness.setFeeds(machines);
  }, { origin: sharedWebTestServerUrl(), machines: feeds });
}

// A box on a sectioned level is drawn once per section that connects to it, in section order. The first match is the box's own
// only when no earlier section draws it as a stand-in, which holds for every box these tests open.
export const node = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`).first();
export const search = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);

export async function capture(page: Page, name: string): Promise<void> {
  if (screenshotDirectory === undefined || screenshotDirectory === "") return;
  await mkdir(screenshotDirectory, { recursive: true });
  await page.screenshot({ path: join(screenshotDirectory, `${name}.png`), animations: "disabled" });
}

export const PROGRAMS_LEVEL = "/architecture?level=cairn";

export const WINDOW = { width: 1440, height: 900 };

// The page marks the canvas once every section is fitted, measured and spaced.
export async function settled(page: Page): Promise<void> {
  await page.locator('[role="region"][aria-label="Architecture map"][data-sections-ready="true"]').waitFor();
}

export async function openPrograms(page: Page, path = PROGRAMS_LEVEL): Promise<void> {
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}${path}`, { waitUntil: "load" });
  await mount(page);
  await settled(page);
}

/** Each section's fit mark, "<fit number> <width>x<height>". */
export const fitMarks = (page: Page) => page.locator("section[data-section] .diagram").evaluateAll((panes) => panes.map((pane) => (pane as HTMLElement).dataset.fit ?? ""));

export const layoutSelect = (page: Page) => page.getByRole("combobox", { name: "Repository layout" });
export const levelCrumbs = (page: Page) => page.getByRole("navigation", { name: "Levels" });
export const panel = (page: Page) => page.getByRole("complementary", { name: "Details" });
export const atSearch = (page: Page, expected: Record<string, string>) => page.waitForURL((url) => JSON.stringify(Object.fromEntries(url.searchParams)) === JSON.stringify(expected));

export const OLD = "octo/old-tool";
export const NO_COPY: RepositoryMapResponse = { model: null, commit: null, refreshing: false, layout: "layered" };
export const SENTINEL = "/api/architecture/sentinel";

export type Host = {
  /** Undefined makes the list request fail. */
  rows: readonly RepositoryRow[] | undefined;
  /** What the list answers from its second request on, when that differs. */
  readonly later?: readonly RepositoryRow[];
  /** What every list reply says about the host still looking. */
  refreshing?: boolean;
  /** A repository with no entry is one the host refuses; a list of replies is given out in order, the last one kept. */
  readonly maps: Readonly<Record<string, RepositoryMapResponse | readonly RepositoryMapResponse[]>>;
  /** A repository whose map request the host cannot answer. */
  readonly failing?: string;
  /** Layouts the host holds; a save adds to them. */
  readonly layouts?: Record<string, RepositoryLayout>;
  /** Set while the host fails every save. */
  refusesSaves?: boolean;
  /** Answers both onboarding routes; undefined simulates a lost answer. */
  readonly onboarding?: (path: string, body: unknown) => { readonly status: number; readonly json: object } | undefined;
};

/** Stands in for the host's routes and returns what the page asked, in order. */
export async function serveHost(page: Page, host: Host): Promise<string[]> {
  const asked: string[] = [];
  await page.route("**/api/architecture/**", (route) => {
    const url = new URL(route.request().url());
    const repository = url.searchParams.get("repo");
    asked.push(repository === null ? url.pathname : `${url.pathname} ${repository}`);
    if (url.pathname === SENTINEL) return route.fulfill({ json: {} });
    if (url.pathname === REPOSITORY_LAYOUT_PATH) {
      const saved = route.request().postDataJSON() as { repository: string; layout: RepositoryLayout };
      if (host.refusesSaves === true || host.layouts === undefined) return route.fulfill({ status: 503, json: {} });
      host.layouts[saved.repository] = saved.layout;
      return route.fulfill({ json: { saved: true } });
    }
    if (url.pathname === REPOSITORY_ONBOARDING_PATH || url.pathname === REPOSITORY_ONBOARDING_RELEASE_PATH) {
      const answer = host.onboarding?.(url.pathname, route.request().postDataJSON());
      return answer === undefined ? route.abort() : route.fulfill(answer);
    }
    if (url.pathname === REPOSITORY_LIST_PATH) {
      const rows = asked.filter((entry) => entry === REPOSITORY_LIST_PATH).length > 1 ? host.later ?? host.rows : host.rows;
      return rows === undefined ? route.fulfill({ status: 503, json: {} }) : route.fulfill({ json: { repositories: rows, refreshing: host.refreshing ?? false } });
    }
    if (repository !== null && repository === host.failing) return route.fulfill({ status: 503, json: {} });
    const replies = [host.maps[repository ?? ""] ?? []].flat();
    const reply = replies[Math.min(asked.filter((entry) => entry === asked.at(-1)).length, replies.length) - 1];
    return reply === undefined ? route.fulfill({ status: 404, json: {} }) : route.fulfill({ json: { ...reply, layout: host.layouts?.[repository ?? ""] ?? reply.layout } });
  });
  return asked;
}

/** A request the test makes itself, so that any the page made before it has been seen. */
export const askSentinel = (page: Page) => page.evaluate((path) => fetch(path).then(() => undefined), SENTINEL);

export const CANVAS = '[role="region"][aria-label="Architecture map"]';

/**
 * Runs a change, then waits for the page to report not ready and ready again, so the new measurement is what is read.
 * Returns each section's space above it (px) when the page first reported not ready.
 */
export async function settleAfter(page: Page, change: () => Promise<void>): Promise<number[]> {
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
export const setZoom = (page: Page, percent: number) => settleAfter(page, () => page.evaluate((value) => {
  localStorage.setItem("cairn.ui.zoom", String(value));
  window.dispatchEvent(new StorageEvent("storage", { key: "cairn.ui.zoom", storageArea: localStorage }));
}, percent));
