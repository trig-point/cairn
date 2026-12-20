import type { ReactNode } from "react";
import type { Browser, Page } from "playwright";

import { sharedWebTestServerUrl } from "./shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./smoke-runtime.mts";
import { TOUCH_CONTROL_SELECTOR, TOUCH_EXEMPT_ATTRIBUTE, TOUCH_EXEMPT_REASONS } from "../../src/shared/touchTargets.ts";

/** Minimum tap target size (in CSS px, height and width) for coarse pointers. */
export const TOUCH_TARGET_MINIMUM_PX = 44;

export interface MeasuredControl {
  readonly name: string;
  readonly width: number;
  readonly height: number;
}

export type PageStoryScenario = "allLive" | "orchestratorWithQuestion";

interface PageStoryHarnessModule {
  readonly act: (callback: () => void | Promise<void>) => Promise<void>;
  readonly createElement: (type: unknown, props: unknown, ...children: unknown[]) => ReactNode;
  readonly createRoot: (container: HTMLElement) => { readonly render: (children: ReactNode) => void };
  readonly createPageStory: (initialEntry: string, scenario: PageStoryScenario, options?: unknown) => ReactNode;
  readonly ChatTranscriptProvider: unknown;
  readonly ChatTranscriptStore: new () => unknown;
}

interface FixtureModule {
  readonly createFixtureSnapshot: (scenario: PageStoryScenario) => {
    readonly agents: readonly Record<string, unknown>[];
    readonly feeds: readonly (Record<string, unknown> & { readonly actionCapabilities?: readonly string[] })[];
  };
}

interface StorySupportModule {
  readonly storySendTransport: () => Record<string, unknown>;
}

/** A page with touch emulation: Chromium then reports `(pointer: coarse)` and sends touch events. */
export async function openTouchPage(browser: Browser, viewport: { width: number; height: number }): Promise<Page> {
  const context = await browser.newContext({ viewport, hasTouch: true, isMobile: true });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  return page;
}

export interface PageStoryOptions {
  /** The interface zoom percent, applied the way the app's entry point applies a stored one. */
  readonly zoomPercent?: number;
  /**
   * Every machine serves conversations and takes images, and every agent names its harness, so the
   * agent page offers Chat (with an empty transcript), image attachments and the slash command picker.
   */
  readonly allFeatures?: boolean;
}

/** Renders the app's page story for a route on the shared test server, the way Storybook does. */
export async function mountPageStory(page: Page, route: string, scenario: PageStoryScenario, options: PageStoryOptions = {}): Promise<void> {
  const { zoomPercent = 100, allFeatures = false } = options;
  const origin = sharedWebTestServerUrl();
  await page.route("**/src/main.tsx", (request) => request.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${origin}/`, { waitUntil: "load" });
  await page.evaluate(async ({ harnessOrigin, storyRoute, storyScenario, zoom, allFeatures }) => {
    document.documentElement.style.setProperty("--ui-zoom", String(zoom / 100));
    const harness = await import(`${harnessOrigin}/session-replacement-browser-harness.js`) as unknown as PageStoryHarnessModule;
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const container = document.getElementById("root");
    if (container === null) {
      throw new Error("index.html has no #root");
    }
    const fixtures = await import(`${harnessOrigin}/src/shared/fleet/fixtureSource.ts`) as unknown as FixtureModule;
    const stories = await import(`${harnessOrigin}/src/app/pages/storySupport.tsx`) as unknown as StorySupportModule;
    const snapshot = fixtures.createFixtureSnapshot(storyScenario);
    const sendTransport = stories.storySendTransport();
    let story = harness.createPageStory(storyRoute, storyScenario, { snapshot, sendTransport });
    if (allFeatures) {
      const chatSnapshot = {
        ...snapshot,
        agents: snapshot.agents.map((agent) => ({ agentKind: "claude", ...agent })),
        feeds: snapshot.feeds.map((feed) => ({
          ...feed,
          promptAttachments: true,
          actionCapabilities: feed.actionCapabilities === undefined ? ["transcript.read"] : [...feed.actionCapabilities, "transcript.read"],
        })),
      };
      const transcript = {
        store: new harness.ChatTranscriptStore(),
        readTranscript: (_request: unknown, onSettle: (outcome: unknown) => void) => {
          queueMicrotask(() => onSettle({ kind: "page", items: [], cursor: "touch-cursor", reachedEnd: true }));
          return "touch-read";
        },
      };
      story = harness.createElement(
        harness.ChatTranscriptProvider,
        { value: transcript },
        harness.createPageStory(storyRoute, storyScenario, {
          snapshot: chatSnapshot,
          sendTransport: { ...sendTransport, attachmentsNegotiated: () => true },
        }),
      );
    }
    await harness.act(async () => {
      harness.createRoot(container).render(story);
      await Promise.resolve();
    });
  }, { harnessOrigin: origin, storyRoute: route, storyScenario: scenario, zoom: zoomPercent,
    allFeatures,
  });
  await page.locator("[data-layout-range]").first().waitFor();
}

export async function pointerIsCoarse(page: Page): Promise<boolean> {
  return page.evaluate(() => window.matchMedia("(pointer: coarse)").matches);
}

export interface ExemptControl {
  readonly name: string;
  readonly reason: string;
}

export interface TouchTargetReading {
  /** Each required selector that matched no measured control, so the page body was never read. */
  readonly missing: string[];
  /** Controls under the minimum width or height. */
  readonly undersized: MeasuredControl[];
  /** Controls cut off on either axis, where no scroll brings them under a finger. */
  readonly clipped: MeasuredControl[];
  /** Controls marked exempt from the touch floor with an allowed reason; not measured. */
  readonly exempt: ExemptControl[];
  /** Controls marked exempt with an empty or unknown reason. */
  readonly badExemptions: ExemptControl[];
  /** How many controls were measured. */
  readonly measuredCount: number;
}

export interface MeasureOptions {
  /** Controls from the page body that must be among those measured, so an empty page cannot pass. */
  readonly requiredSelectors?: readonly string[];
  /** Measures only controls inside the first element this matches. */
  readonly within?: string;
  /** Returns an empty reading instead of throwing when nothing is there to measure. */
  readonly allowEmpty?: boolean;
}

/**
 * Measures every rendered control the touch floor covers, outside the corpus reader, each named by
 * its tag and label. Radios and checkboxes are measured too, by their own box or their label's,
 * whichever is larger, since the label is their target. A visible control with no box counts as
 * undersized. An element marked data-touch-exempt is listed with its reason instead of measured.
 */
export async function measureTouchTargets(page: Page, options: MeasureOptions = {}): Promise<TouchTargetReading> {
  const { requiredSelectors = [], within = ":root", allowEmpty = false } = options;
  return page.evaluate(({ selector, exemptAttribute, allowedReasons, minimum, required, withinSelector, emptyAllowed }) => {
    const firstPresent = (...candidates: (string | null)[]): string => {
      for (const candidate of candidates) {
        if (candidate !== null && candidate.length > 0) {
          return candidate;
        }
      }
      return "";
    };
    const controlName = (element: Element): string => {
      const label = firstPresent(
        element.getAttribute("aria-label"),
        element.getAttribute("title"),
        element.getAttribute("placeholder"),
        element.textContent === null ? null : element.textContent.replace(/\s+/gu, " ").trim().slice(0, 40),
      );
      const marker = [...element.attributes]
        .filter((attribute) => attribute.name.startsWith("data-") && attribute.name !== "data-slot")
        .slice(0, 1)
        .map((attribute) => `[${attribute.name}]`)
        .join("");
      return `${element.tagName.toLowerCase()}${marker} "${label}"`;
    };
    const isChoice = (element: Element): element is HTMLInputElement =>
      element instanceof HTMLInputElement && (element.type === "radio" || element.type === "checkbox");
    const targetBoxes = (element: Element): DOMRect[] => {
      const boxes = [element.getBoundingClientRect()];
      if (isChoice(element) && element.labels !== null) {
        for (const label of element.labels) {
          boxes.push(label.getBoundingClientRect());
        }
      }
      return boxes;
    };
    const root = document.querySelector(withinSelector);
    if (root === null) {
      throw new Error(`nothing matches ${withinSelector}`);
    }
    // A story drawn larger than the window scrolls, so only the page's scrollable extent bounds a tap.
    const pageExtent = (axis: "x" | "y"): number => {
      const root = document.documentElement;
      const scrolls = [root, document.body].every((element) => !["hidden", "clip"].includes(getComputedStyle(element)[axis === "x" ? "overflowX" : "overflowY"]));
      const visible = axis === "x" ? root.clientWidth : root.clientHeight;
      return scrolls ? Math.max(axis === "x" ? root.scrollWidth : root.scrollHeight, visible) : visible;
    };
    const pageExtents = { x: pageExtent("x"), y: pageExtent("y") };
    /**
     * Whether part of a box can never be brought under a finger along one axis. A scroller it sits in
     * can bring it into view if it fits; an ancestor that hides overflow cuts it off; the page bounds the rest.
     */
    const cutOffAlong = (element: Element, box: DOMRect, axis: "x" | "y"): boolean => {
      let start = axis === "x" ? box.left : box.top;
      let end = axis === "x" ? box.right : box.bottom;
      for (let ancestor = element.parentElement; ancestor !== null && ancestor !== document.body && ancestor !== document.documentElement; ancestor = ancestor.parentElement) {
        const overflow = getComputedStyle(ancestor)[axis === "x" ? "overflowX" : "overflowY"];
        if (overflow === "visible") {
          continue;
        }
        const bounds = ancestor.getBoundingClientRect();
        const boundsStart = axis === "x" ? bounds.left : bounds.top;
        const boundsEnd = axis === "x" ? bounds.right : bounds.bottom;
        if (overflow === "auto" || overflow === "scroll") {
          if (end - start > boundsEnd - boundsStart + 0.5) {
            return true;
          }
          start = boundsStart;
          end = boundsEnd;
        } else if (start < boundsStart - 0.5 || end > boundsEnd + 0.5) {
          return true;
        }
      }
      const scrolled = axis === "x" ? window.scrollX : window.scrollY;
      return start < -scrolled - 0.5 || end > pageExtents[axis] - scrolled + 0.5;
    };
    const measured = new Set<Element>();
    const undersized: { name: string; width: number; height: number }[] = [];
    const clipped: { name: string; width: number; height: number }[] = [];
    const exempt: { name: string; reason: string }[] = [];
    const badExemptions: { name: string; reason: string }[] = [];
    const candidates = root.querySelectorAll(`${selector}, input[type="radio"], input[type="checkbox"]`);
    for (const element of candidates) {
      if (element.closest(".corpus-desktop") !== null) {
        continue;
      }
      if (!element.checkVisibility({ opacityProperty: true, visibilityProperty: true })) {
        continue;
      }
      const reason = element.getAttribute(exemptAttribute);
      if (reason !== null) {
        (allowedReasons.includes(reason) ? exempt : badExemptions).push({ name: controlName(element), reason });
        continue;
      }
      measured.add(element);
      const boxes = targetBoxes(element);
      const width = Math.max(...boxes.map((box) => box.width));
      const height = Math.max(...boxes.map((box) => box.height));
      const size = { name: controlName(element), width: Math.round(width), height: Math.round(height) };
      // Layout is subpixel; half a pixel of rounding does not mean a target is undersized or clipped.
      if (width < minimum - 0.5 || height < minimum - 0.5) {
        undersized.push(size);
      }
      if (boxes.some((box) => box.width > 0 && box.height > 0 && (cutOffAlong(element, box, "x") || cutOffAlong(element, box, "y")))) {
        clipped.push(size);
      }
    }
    if (measured.size === 0 && !emptyAllowed) {
      throw new Error(`no visible control inside ${withinSelector} to measure`);
    }
    const missing = required.filter((requiredSelector) =>
      ![...document.querySelectorAll(requiredSelector)].some((element) => measured.has(element)));
    return { missing, undersized, clipped, exempt, badExemptions, measuredCount: measured.size };
  }, {
    selector: TOUCH_CONTROL_SELECTOR,
    exemptAttribute: TOUCH_EXEMPT_ATTRIBUTE,
    allowedReasons: [...TOUCH_EXEMPT_REASONS] as string[],
    minimum: TOUCH_TARGET_MINIMUM_PX,
    required: requiredSelectors,
    withinSelector: within,
    emptyAllowed: allowEmpty,
  });
}
