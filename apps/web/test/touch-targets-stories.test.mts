import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { after, before, test } from "node:test";

import { chromium, type Browser, type BrowserContext, type Page } from "playwright";
import { PRODUCT_NAME } from "@cairn/contract/config-values";

import { FLEET_RAIL_TOUCH_EXEMPT_REASON } from "../src/shared/touchTargets.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { closeStaticServer, startStaticServer, type StaticServer } from "./support/static-server.mts";
import { openStorybookBuild, type StorybookBuild } from "./support/storybook-build.mts";
import { measureTouchTargets, TOUCH_TARGET_MINIMUM_PX, type ExemptControl, type MeasuredControl } from "./support/touch-targets.mts";
import { STORYBOOK_STORY_FILES_ENV } from "./support/web-test-plan.mts";

const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };
const workersPerViewport = 3;

const scanViewports = [
  { name: "phone-412x915", width: 412, height: 915 },
  { name: "inner-portrait-984x1092", width: 984, height: 1092 },
] as const;

/** Stories also measured on a desktop window, where they draw a layout of their own. */
const desktopStoryIds: ReadonlySet<string> = new Set(["shared-needsyoustrip-touch--eight-items", "fleet-railinshell--resizable", "app-pages-homepage--fleet-overview"]);
const desktopViewport = { name: "desktop-1280x900", width: 1280, height: 900 } as const;

/** Stories whose rem-sized minimums are measured again at the 80 percent interface zoom. */
const zoomedImportPaths = ["/app/pages/SettingsPage", "/features/settings/", "/app/pages/AgentPage", "/features/agent/"] as const;

/** The corpus reader keeps its own layout until it gets a touch pass; it is outside this scan. */
const skippedImportPaths = ["/features/corpus/"] as const;

interface RequiredControl {
  readonly role: "button" | "link" | "textbox" | "region" | "status";
  readonly name: string;
}

/** A control only one layout draws, such as the phone's: required at that window size only. */
type LayoutControl = (RequiredControl | { readonly selector: string }) & {
  readonly onlyAt: typeof scanViewports[number]["name"] | typeof desktopViewport.name;
};

/**
 * Controls each named story must draw and the scan must measure at 44 px, so a state the story
 * fails to draw fails the scan. CSS-only controls are named by a selector.
 */
const requiredControls: ReadonlyMap<string, readonly (RequiredControl | LayoutControl | { readonly selector: string })[]> = new Map([
  ["access-loginpage--tunnel-access", [{ role: "link", name: "Sign in to Cloudflare again" }]],
  // The phone's top bar names the orchestrator without the overview link.
  ["app-pages-agentpage--orchestrator-open", [{ role: "link", name: "lanes overview", onlyAt: "inner-portrait-984x1092" }]],
  // Only a desktop window draws the overview; the lanes and the orchestrator's own row open agents.
  ["app-pages-homepage--fleet-overview", [
    { selector: "button[data-overview-lane]", onlyAt: "desktop-1280x900" },
    { selector: "button[data-overview-head]", onlyAt: "desktop-1280x900" },
  ]],
  // Both scan sizes draw the app bar, whose name link is the way home from every page.
  ["app-shell--composed-chrome", [{ role: "link", name: `${PRODUCT_NAME} home` }]],
  ["app-buildrevisionnotice--newer-build-available", [{ role: "button", name: "Reload" }]],
  ["chat-chatpanel-touch--link-and-short-output", [{ role: "region", name: "output of exec_command" }]],
  ["chat-chatpanel-touch--standalone-link", [{ role: "link", name: "open the retry steps" }]],
  ["shared-needsyoustrip-touch--eight-items", [{ selector: "button[data-selected]" }, { selector: "[data-dismiss-input-unknown]" }]],
  // Only a desktop-width window mounts the rail's resize handle; its hit box overlaps the rail's edge.
  ["fleet-railinshell--resizable", [{ selector: ".fleet-rail__resize-handle", onlyAt: "desktop-1280x900" }]],
  ["settings-fleetsettingssection-touch--value-editor-open", [{ role: "textbox", name: "Pin MODEL_LANE on jetliner" }]],
  ["agent-agentsurface--input-unknown-beside-refusal", [{ selector: "[data-keyboard-hint]" }, { selector: "p[data-input-unknown]" }]],
  ["chat-chatpanel--footer-working", [{ selector: "[data-chat-footer-terminal]" }]],
  ["chat-fulloutput--clipped-with-control", [{ role: "button", name: "Show full output" }]],
  ["chat-fulloutput--whole", [{ role: "button", name: "Hide full output" }]],
  ["chat-chatpanel--tool-calls-off-with-markers", [{ selector: "[data-chat-hidden-calls] button" }]],
  ["chat-chatpanel--messages-missing", [{ role: "button", name: "Load them" }]],
  // Only the phone's shorter log scrolls far enough to leave the newest reply out of view.
  ["chat-chatpanel--jump-to-latest", [{ role: "button", name: "Jump to latest", onlyAt: "phone-412x915" }]],
  ["chat-chatpanel--read-failed", [{ role: "button", name: "Try again" }, { role: "button", name: "Open Terminal" }]],
  ["chat-chatpanel--machine-cannot-serve-chat", [{ role: "button", name: "Open Terminal" }]],
  ["chat-code-block-copy--reply", [{ role: "button", name: "Copy" }]],
  ["chat-view-code-block-copy-button--alone", [{ role: "button", name: "Copy" }]],
  ["terminal-terminalpane-touch--scrolled-up", [{ role: "button", name: "Back to live" }]],
  ["agent-agentdeparted--departed-pane-closed", [{ role: "button", name: "back to the board" }]],
  ["app-pages-agentpage--stuck-starting", [{ role: "button", name: "Kill" }, { role: "button", name: "Forget" }]],
  ["fleet-railrowmenu-touch--open", [{ selector: "[data-rail-row-menu] [role=menuitem]" }]],
  ["agent-agentsurface--phone-chat-with-question", [
    { selector: "[data-chat-tool-toggle]", onlyAt: "phone-412x915" },
    { selector: "[data-composer-layout=row] button", onlyAt: "phone-412x915" },
    { selector: "[data-composer-layout=row] textarea", onlyAt: "phone-412x915" },
  ]],
  ["agent-agentsurface--phone-kill-confirm", [{ selector: "[role=alertdialog] button", onlyAt: "phone-412x915" }]],
  ["agent-agentsurface-phone-touch--rename-open", [{ selector: ".rename-field__input", onlyAt: "phone-412x915" }]],
]);

/**
 * Story files whose stories draw no control at all. Every other file must measure at least one, so a
 * story that failed to draw its state cannot pass on an empty reading.
 */
const controlFreeStoryFiles: ReadonlySet<string> = new Set([
  "./src/app/components/CenterEmpty.stories.tsx",
  "./src/features/kill/components/KillProcessPanel.stories.tsx",
  "./src/shared/ZeroSizeRootPaintProof.stories.tsx",
  "./src/shared/components/MachineFeedsStrip.stories.tsx",
  // Test contract corrected because: CAI-2578 moves the terminal's size buttons, its only controls, to Settings.
  "./src/features/terminal/TerminalPane.stories.tsx",
]);

/** Stories that must show an exempt control with this reason, so an exemption cannot vanish unseen. */
const requiredExemptions: ReadonlyMap<string, string> = new Map([
  ["chat-chatpanel-touch--link-and-short-output", "inline-link"],
  ["fleet-railrowmenu-touch--open", FLEET_RAIL_TOUCH_EXEMPT_REASON],
]);

interface StoryEntry {
  readonly id: string;
  readonly importPath: string;
}

interface StoryFailure {
  readonly story: string;
  readonly missing: string[];
  readonly undersized: MeasuredControl[];
  readonly clipped: MeasuredControl[];
  readonly badExemptions: ExemptControl[];
}

function readStoryEntries(indexSource: string): StoryEntry[] {
  const parsed = JSON.parse(indexSource) as { entries?: Record<string, { type?: unknown; id?: unknown; importPath?: unknown }> };
  assert.ok(parsed.entries !== undefined, "the Storybook index has entries");
  const entries: StoryEntry[] = [];
  for (const entry of Object.values(parsed.entries)) {
    if (entry.type !== "story") {
      continue;
    }
    assert.ok(typeof entry.id === "string" && typeof entry.importPath === "string", "every story entry has an id and import path");
    entries.push({ id: entry.id, importPath: entry.importPath });
  }
  return entries;
}

async function waitForTouchLayout(page: Page): Promise<void> {
  await page.evaluate(() => {
    const probe = document.createElement("button");
    probe.hidden = true;
    probe.dataset.touchLayoutProbe = "";
    document.body.append(probe);
  });
  try {
    // Storybook can finish rendering before the shared coarse-pointer styles have applied.
    await page.waitForFunction((minimum) => {
      const probe = document.querySelector("[data-touch-layout-probe]");
      if (probe === null || !window.matchMedia("(pointer: coarse)").matches) {
        return false;
      }
      const style = getComputedStyle(probe);
      return style.minWidth === `${String(minimum)}px` && style.minHeight === `${String(minimum)}px`;
    }, TOUCH_TARGET_MINIMUM_PX);
    await page.evaluate(async () => { await document.fonts.ready; });
  } finally {
    await page.locator("[data-touch-layout-probe]").evaluate((probe) => probe.remove());
  }
}

/** Waits for the story's render, play function and touch styles; an errored render fails the scan. */
async function openStory(page: Page, port: number, storyId: string): Promise<void> {
  await page.goto(`http://127.0.0.1:${String(port)}/iframe.html?id=${encodeURIComponent(storyId)}&viewMode=story`, { waitUntil: "load" });
  const phase = await page.waitForFunction(() => {
    const preview = (window as unknown as { __STORYBOOK_PREVIEW__?: { currentRender?: { phase?: string } } }).__STORYBOOK_PREVIEW__;
    const current = preview === undefined || preview.currentRender === undefined ? undefined : preview.currentRender.phase;
    return current === "finished" || current === "errored" || current === "aborted" ? current : false;
  });
  assert.equal(await phase.jsonValue(), "finished", `${storyId} rendered`);
  await waitForTouchLayout(page);
}

/**
 * Marks each required control so the measurement can confirm it was among those measured. Read after
 * the story's render settles, so a state the story never drew is reported as missing, not waited on.
 */
async function markRequiredControls(page: Page, storyId: string, viewportName: string): Promise<{ selectors: string[]; undrawn: string[] }> {
  const required = requiredControls.get(storyId);
  const selectors: string[] = [];
  const undrawn: string[] = [];
  if (required === undefined) {
    return { selectors, undrawn };
  }
  await page.evaluate(() => new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame()))));
  for (const [position, control] of required.entries()) {
    if ("onlyAt" in control && control.onlyAt !== viewportName) {
      continue;
    }
    const matches = "selector" in control ? page.locator(control.selector) : page.getByRole(control.role, { name: control.name });
    const visible = await matches.filter({ visible: true }).all();
    const [first] = visible;
    if (first === undefined) {
      undrawn.push("selector" in control ? control.selector : `${control.role} "${control.name}"`);
      continue;
    }
    await first.evaluate((element, marker) => element.setAttribute("data-touch-required", marker), String(position));
    selectors.push(`[data-touch-required="${String(position)}"]`);
  }
  return { selectors, undrawn };
}

async function scanStory(page: Page, story: StoryEntry, viewportName: string, zoomed: boolean): Promise<{ failure: StoryFailure | null; measured: number; exempt: ExemptControl[] }> {
  if (zoomed) {
    await page.evaluate(() => {
      document.querySelectorAll("[data-touch-required]").forEach((element) => element.removeAttribute("data-touch-required"));
      document.documentElement.style.setProperty("--ui-zoom", "0.8");
    });
  }
  const { selectors: requiredSelectors, undrawn } = await markRequiredControls(page, story.id, viewportName);
  // The whole body, so menus and dialogs that portal outside #storybook-root are measured too.
  const reading = await measureTouchTargets(page, { requiredSelectors, within: "body", allowEmpty: true });
  const exemptReason = requiredExemptions.get(story.id);
  const missing = exemptReason === undefined || reading.exempt.some((control) => control.reason === exemptReason)
    ? [...undrawn, ...reading.missing]
    : [...undrawn, ...reading.missing, `an exempt control with reason ${exemptReason}`];
  const failed = missing.length > 0 || reading.undersized.length > 0 || reading.clipped.length > 0 || reading.badExemptions.length > 0;
  return {
    failure: failed
      ? { story: `${story.id} at ${viewportName}${zoomed ? " at 80 percent zoom" : ""}`, missing, undersized: reading.undersized, clipped: reading.clipped, badExemptions: reading.badExemptions }
      : null,
    measured: reading.measuredCount,
    exempt: reading.exempt,
  };
}

// The build and its index are read at load, so each story file gets its own test and hang ceiling.
const storybookBuild: StorybookBuild = await openStorybookBuild("cairn-touch-stories-");
const entries = readStoryEntries(await readFile(resolve(storybookBuild.directory, "index.json"), "utf8"));
const scanned = entries.filter((entry) => !skippedImportPaths.some((path) => entry.importPath.includes(path)));
const storyFiles = [...new Set(scanned.map((entry) => entry.importPath))].sort();
let staticServer: StaticServer;
let browser: Browser;
let measuredTotal = 0;
const exemptByReason = new Map<string, Set<string>>();

before(async () => {
  staticServer = await startStaticServer(storybookBuild.directory, { cacheBuiltAssets: true });
  browser = await chromium.launch({ headless: true });
});

after(async () => {
  console.log(`touch-scan stories=${String(scanned.length)} skipped=${String(entries.length - scanned.length)} files=${String(storyFiles.length)} controlsMeasured=${String(measuredTotal)}`);
  for (const [reason, stories] of exemptByReason) {
    console.log(`touch-scan exempt reason=${reason} stories=${[...stories].sort().join(",")}`);
  }
  await browser.close();
  await closeStaticServer(staticServer.server);
  await storybookBuild.release();
});

type ScanViewport = typeof scanViewports[number] | typeof desktopViewport;

/** Scans every story at one window size; returns how many controls it measured. */
async function scanViewport(stories: readonly StoryEntry[], viewport: ScanViewport, failures: StoryFailure[]): Promise<number> {
  let measuredHere = 0;
  const jobs = [...stories];
  const context: BrowserContext = await browser.newContext({ viewport: { width: viewport.width, height: viewport.height }, hasTouch: true, isMobile: true });
  const worker = async (): Promise<void> => {
    const page = await context.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    assert.equal(await page.evaluate(() => window.matchMedia("(pointer: coarse)").matches), true, "touch emulation reports a coarse pointer");
    for (let story = jobs.shift(); story !== undefined; story = jobs.shift()) {
      await openStory(page, staticServer.port, story.id);
      const zoomLevels = zoomedImportPaths.some((path) => story.importPath.includes(path)) ? [false, true] : [false];
      for (const zoomed of zoomLevels) {
        const result = await scanStory(page, story, viewport.name, zoomed);
        measuredHere += result.measured;
        if (result.failure !== null) {
          failures.push(result.failure);
        }
        for (const exempt of result.exempt) {
          const exemptStories = exemptByReason.get(exempt.reason);
          if (exemptStories === undefined) exemptByReason.set(exempt.reason, new Set([story.id]));
          else exemptStories.add(story.id);
        }
      }
    }
    await page.close();
  };
  await Promise.all(Array.from({ length: Math.min(workersPerViewport, jobs.length) }, worker));
  await context.close();
  measuredTotal += measuredHere;
  return measuredHere;
}

void test("the Chat View package's story is in the built index whenever the build selects it", () => {
  const selection = process.env[STORYBOOK_STORY_FILES_ENV];
  const selected = selection === undefined || selection.length === 0 || selection.includes("packages/chat-view/src/CodeBlockCopy.stories.tsx");
  assert.equal(entries.some((entry) => entry.id === "chat-view-code-block-copy-button--alone"), selected);
});

for (const storyFile of storyFiles) {
  void test(`on a touch screen, every control in ${storyFile} is at least 44 px or exempt for an allowed reason`, ceiling, async () => {
    const stories = scanned.filter((entry) => entry.importPath === storyFile);
    const failures: StoryFailure[] = [];
    let measuredInFile = 0;
    for (const viewport of scanViewports) {
      measuredInFile += await scanViewport(stories, viewport, failures);
    }
    const desktopStories = stories.filter((story) => desktopStoryIds.has(story.id));
    if (desktopStories.length > 0) {
      measuredInFile += await scanViewport(desktopStories, desktopViewport, failures);
    }
    failures.sort((first, second) => first.story.localeCompare(second.story));
    assert.deepEqual({ failures, measuredAny: measuredInFile > 0 }, { failures: [], measuredAny: !controlFreeStoryFiles.has(storyFile) });
  });
}
