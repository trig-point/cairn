import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { LINEAR_TICKET_PATH, LINEAR_WEB_ORIGIN, type LinearTicketRefusal } from "@cairn/contract";
import type { ReactNode } from "react";
import { chromium, type Browser, type Page, type Route } from "playwright";

import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

/**
 * Each test mounts an agent message through the real chat markdown renderer and the real ticket source. The host's
 * replies are intercepted at the network and the source's clock is stepped by hand, so no test waits on time.
 */
interface HarnessModules {
  readonly act: (callback: () => void | Promise<void>) => Promise<void>;
  readonly createElement: (type: unknown, props?: unknown, ...children: unknown[]) => ReactNode;
  readonly createRoot: (container: HTMLElement) => { render: (children: ReactNode) => void };
}

interface TicketHarness {
  /** The ticket keys the page has asked for, recorded as each lookup starts. */
  readonly reads: string[];
  advance(milliseconds: number): Promise<void>;
  /** Renders the same message again without the agent's repository, as a new session does. */
  dropRepository(): Promise<void>;
}

declare global {
  interface Window {
    ticketHarness: TicketHarness;
  }
}

const NOW = Date.parse("2026-12-22T12:00:00.000Z");
const TITLE = "Chat View shows a definition hover only on terms, and a web address in code text is a link";
const ticketAddress = (key: string): string => `${LINEAR_WEB_ORIGIN}/example/issue/${key}`;
const MESSAGE = `Fixed CAI-6476 and CAI-6477 today.\n\nAn [agent's own link](${ticketAddress("CAI-6478")}) is not looked up.`;

const readReply = (key: string) => ({
  outcome: "read",
  ticket: { key, title: TITLE, status: { name: "In Review", category: "started" }, project: "Web V1 fast follows", updatedAt: new Date(NOW - 12 * 60_000).toISOString() },
  readAt: new Date(NOW - 20_000).toISOString(),
});

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
});

/** The host's side: every lookup request is held until the test answers it. */
interface Host {
  answer(body: unknown, status?: number): Promise<void>;
}

async function mount(body: (page: Page, host: Host) => Promise<void>, text = MESSAGE, githubRepo?: string): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 }, hasTouch: true });
  context.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    const page = await context.newPage();
    const held: Route[] = [];
    let arrived: () => void = () => undefined;
    await context.route(`**${LINEAR_TICKET_PATH}`, (route) => {
      held.push(route);
      arrived();
    });
    await context.route(`${LINEAR_WEB_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "ticket" }));
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async ({ origin, messageText, start, repository }) => {
      const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as unknown as HarnessModules;
      const markdown = await import(`${origin}/@id/@cairn/chat-view/AgentMarkdown`) as typeof import("@cairn/chat-view/AgentMarkdown");
      const facts = await import(`${origin}/src/features/transport/ticket-facts.ts`) as typeof import("../src/features/transport/ticket-facts.ts");
      await import(`${origin}/src/styles.css`);
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = false;
      let now = start;
      const timers: Array<{ at: number; run: () => void; live: boolean }> = [];
      const source = facts.createTicketFactsSource(undefined, {
        now: () => now,
        schedule: (delay, run) => {
          const timer = { at: now + delay, run, live: true };
          timers.push(timer);
          return () => { timer.live = false; };
        },
      });
      const reads: string[] = [];
      const recorded = { ...source, read: (key: string) => { reads.push(key); return source.read(key); } };
      const control = (name: string): HTMLButtonElement => {
        const button = document.createElement("button");
        button.dataset["testControl"] = name;
        button.textContent = name;
        return button;
      };
      const chat = document.createElement("div");
      chat.dataset["testScroller"] = "";
      document.body.replaceChildren(control("before"), chat, control("after"));
      const teamKeys = { teams: [{ key: "CAI", workspace: "example", shared: false }], incomplete: null };
      // React's StrictMode element type; the harness exports no StrictMode, and Chat View runs under it in development.
      const message = (githubRepo: string | undefined) => createElement(Symbol.for("react.strict_mode"), null,
        createElement(markdown.AgentMarkdown, { text: messageText, githubRepo, teamKeys, ticketFacts: recorded }));
      const root = createRoot(chat);
      await act(() => root.render(message(repository)));
      window.ticketHarness = {
        reads,
        async dropRepository() {
          root.render(message(undefined));
          await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        },
        async advance(milliseconds) {
          now += milliseconds;
          for (let due = timers.find((timer) => timer.live && timer.at <= now); due !== undefined; due = timers.find((timer) => timer.live && timer.at <= now)) {
            due.live = false;
            due.run();
          }
          await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
        },
      };
    }, { origin: sharedWebTestServerUrl(), messageText: text, start: NOW, repository: githubRepo });
    await page.locator("a[data-ticket-link]").first().waitFor();
    await body(page, {
      async answer(reply, status = 200) {
        if (held.length === 0) {
          const ceiling = AbortSignal.timeout(WEB_TEST_HANG_CEILING_MS);
          await new Promise<void>((resolve, reject) => {
            arrived = resolve;
            ceiling.addEventListener("abort", () => reject(new Error("no ticket lookup request reached the host")), { once: true });
          });
        }
        await held.shift()?.fulfill({ status, contentType: "application/json", body: JSON.stringify(reply) });
      },
    });
  } finally {
    await context.close();
  }
}

const link = (page: Page, key: string) => page.locator(`a[data-ticket-link="${key}"]`);
const advance = (page: Page, milliseconds: number) => page.evaluate((step) => window.ticketHarness.advance(step), milliseconds);
const reads = (page: Page) => page.evaluate(() => [...window.ticketHarness.reads]);
const box = (page: Page) => page.locator("[data-ticket-popover][data-state=open] [data-hover-box]");
const shows = (page: Page, state: string) => page.locator(`[data-ticket-popover][data-state=open] [data-hover-state="${state}"]`).waitFor();
const closed = (page: Page) => page.locator("[data-ticket-popover]").waitFor({ state: "detached" });
const size = (page: Page) => box(page).evaluate((element: HTMLElement) => [element.offsetWidth, element.offsetHeight]);

async function hover(page: Page, key = "CAI-6476"): Promise<void> {
  await link(page, key).hover();
  await advance(page, 250);
}

async function unhover(page: Page): Promise<void> {
  await page.mouse.move(990, 690);
  await advance(page, 150);
  await closed(page);
}

async function focusByKeyboard(page: Page): Promise<void> {
  await page.locator('[data-test-control="before"]').focus();
  await page.keyboard.press("Tab");
}

void test("showing a message sends no lookup, and a pointer that rests on a ticket link sends one and shows the facts and their age", () => mount(async (page, host) => {
  await advance(page, 5_000);
  assert.deepEqual(await reads(page), []);
  await link(page, "CAI-6476").hover();
  await advance(page, 249);
  assert.deepEqual(await reads(page), [], "not before the pointer has rested");
  await advance(page, 1);
  assert.deepEqual(await reads(page), ["CAI-6476"]);
  await shows(page, "loading");
  assert.match(await box(page).innerText(), /Looking it up/u);
  await host.answer(readReply("CAI-6476"));
  await shows(page, "fresh");
  const shown = await box(page).innerText();
  for (const expected of ["CAI-6476", "In Review", TITLE, "Web V1 fast follows", "12 min ago", "Last checked", "25 sec ago"]) assert.ok(shown.includes(expected), expected);
  assert.equal(await box(page).getAttribute("data-hover-box"), "detailed");
  await unhover(page);
  assert.deepEqual(await reads(page), ["CAI-6476"]);
}));

void test("a link the agent wrote itself has no hover, also when it points at a ticket", () => mount(async (page) => {
  const own = page.locator(`a[href="${ticketAddress("CAI-6478")}"]`);
  await own.hover();
  await advance(page, 60_000);
  assert.deepEqual([await own.getAttribute("data-ticket-link"), await reads(page)], [null, []]);
}));

void test("a link that scrolls under a still mouse sends no lookup", () => mount(async (page) => {
  const at = await link(page, "CAI-6476").boundingBox();
  assert.ok(at !== null);
  const scroller = page.locator("[data-test-scroller]");
  // The pointer waits where the link will be once its container has scrolled by the added space.
  await scroller.evaluate((element: HTMLElement) => {
    Object.assign(element.style, { height: "300px", overflow: "auto" });
    Object.assign((element.firstElementChild as HTMLElement).style, { paddingTop: "150px", paddingBottom: "1000px" });
  });
  await page.mouse.move(at.x + at.width / 2, at.y + at.height / 2);
  await link(page, "CAI-6476").evaluate((element: HTMLElement) => element.addEventListener("pointerenter", () => { element.dataset["testEntered"] = ""; }, { once: true }));
  await scroller.evaluate((element) => { element.scrollTop = 150; });
  await page.locator("a[data-test-entered]").waitFor({ timeout: WEB_TEST_HANG_CEILING_MS }).catch((error: unknown) => {
    throw new Error("the scrolled link never got a pointer enter event", { cause: error });
  });
  await advance(page, 60_000);
  assert.deepEqual(await reads(page), []);
}));

void test("keyboard focus that stays sends one lookup, tabbing past sends none, and Enter follows the link", () => mount(async (page, host) => {
  await focusByKeyboard(page);
  await advance(page, 249);
  await page.keyboard.press("Tab");
  await advance(page, 249);
  await page.keyboard.press("Tab");
  await advance(page, 60_000);
  assert.deepEqual(await reads(page), []);
  await focusByKeyboard(page);
  await advance(page, 250);
  assert.deepEqual(await reads(page), ["CAI-6476"]);
  await host.answer(readReply("CAI-6476"));
  await shows(page, "fresh");
  const opened = page.context().waitForEvent("page");
  await page.keyboard.press("Enter");
  const tab = await opened;
  await tab.waitForURL(ticketAddress("CAI-6476"));
  await tab.close();
}));

void test("Escape and a leaving pointer close the box, and focus handed back to the link does not reopen it", () => mount(async (page, host) => {
  await hover(page);
  await host.answer(readReply("CAI-6476"));
  await shows(page, "fresh");
  await unhover(page);
  await focusByKeyboard(page);
  await advance(page, 250);
  await host.answer(readReply("CAI-6476"));
  await shows(page, "fresh");
  await page.keyboard.press("Escape");
  await closed(page);
  await advance(page, 60_000);
  assert.equal(await page.locator("[data-ticket-popover]").count(), 0);
  await link(page, "CAI-6476").tap();
  await shows(page, "fresh");
  await page.locator("[data-hover-link]").focus();
  await page.keyboard.press("Escape");
  await closed(page);
  // Radix hands focus back just after the box leaves the page.
  await page.waitForFunction(() => document.activeElement?.getAttribute("data-ticket-link") === "CAI-6476");
  await advance(page, 60_000);
  assert.equal(await page.locator("[data-ticket-popover]").count(), 0);
}));

void test("a refused, failed or slow lookup says so in the box's own size and the link still opens", () => mount(async (page, host) => {
  const words: ReadonlyArray<readonly [LinearTicketRefusal, string]> = [
    ["unavailable", "Ticket lookup is not available"],
    ["not-ready", "Linear connections are still loading"],
    ["not-connected", "This workspace is not connected"],
    ["shared-team", "Two workspaces share this team"],
    ["not-found", "Linear does not have this ticket"],
    ["quota", "The Linear limit is used up"],
    ["failed", "Linear did not answer"],
  ];
  const offline = "The lookup failed";
  for (const [reason, expected] of words) {
    await hover(page);
    await shows(page, "loading");
    assert.deepEqual(await size(page), [348, 204]);
    await host.answer({ outcome: "refused", reason });
    await shows(page, "refused");
    assert.equal((await box(page).getByRole("status").innerText()).trim(), expected);
    assert.deepEqual(await size(page), [348, 204], reason);
    await unhover(page);
  }
  await hover(page);
  await host.answer({}, 503);
  await shows(page, "offline");
  assert.equal((await box(page).getByRole("status").innerText()).trim(), offline);
  assert.deepEqual(await size(page), [348, 204]);
  await unhover(page);
  await hover(page);
  await advance(page, 9_999);
  await shows(page, "loading");
  await advance(page, 1);
  await shows(page, "offline");
  const opened = page.context().waitForEvent("page");
  await link(page, "CAI-6476").click();
  const tab = await opened;
  await tab.waitForURL(ticketAddress("CAI-6476"));
  await tab.close();
}));

void test("a newer read that fails keeps the last facts with their age, and a ticket that is gone drops them", () => mount(async (page, host) => {
  await hover(page);
  await host.answer(readReply("CAI-6476"));
  await shows(page, "fresh");
  assert.deepEqual(await size(page), [348, 204]);
  await unhover(page);
  await advance(page, 9 * 60_000);
  await hover(page);
  await host.answer({ outcome: "refused", reason: "failed" });
  await shows(page, "stale");
  const stale = await box(page).innerText();
  for (const expected of [TITLE, "In Review", "Refresh failed", "9 min old"]) assert.ok(stale.includes(expected), expected);
  assert.deepEqual(await size(page), [348, 204]);
  await unhover(page);
  await hover(page);
  assert.equal(await box(page).getAttribute("data-hover-state"), "fresh", "a new lookup drops the earlier failure");
  assert.equal((await box(page).innerText()).includes("Refresh failed"), false);
  await host.answer({ outcome: "refused", reason: "not-found" });
  await shows(page, "refused");
  assert.equal((await box(page).innerText()).includes(TITLE), false);
}));

void test("a message whose links change never shows one ticket's facts on another ticket's link", () => mount(async (page, host) => {
  await hover(page, "CAI-1");
  await host.answer(readReply("CAI-1"));
  await shows(page, "fresh");
  await unhover(page);
  await page.evaluate(() => window.ticketHarness.dropRepository());
  await page.locator('a[href*="/commit/"]').waitFor({ state: "detached" });
  await hover(page, "CAI-2");
  assert.equal(await box(page).getAttribute("data-hover-state"), "loading");
  assert.equal((await box(page).innerText()).includes(TITLE), false);
}, "Commit f373c26 fixed CAI-1 and CAI-2", "example/repo"));

void test("on a touch screen a tap opens the compact box, sends one lookup and leaves the page, and its bottom row opens the link", () => mount(async (page, host) => {
  const address = page.url();
  const pages = page.context().pages().length;
  await link(page, "CAI-6476").tap();
  await shows(page, "loading");
  assert.deepEqual(await size(page), [320, 142]);
  await link(page, "CAI-6476").tap();
  await advance(page, 60_000);
  assert.deepEqual(await reads(page), ["CAI-6476"]);
  assert.deepEqual([page.url(), page.context().pages().length], [address, pages]);
  await host.answer(readReply("CAI-6476"));
  await shows(page, "offline");
  assert.deepEqual(await size(page), [320, 142]);
  await page.mouse.click(990, 690);
  await closed(page);
  await link(page, "CAI-6476").tap();
  await host.answer(readReply("CAI-6476"));
  await shows(page, "fresh");
  assert.equal(await box(page).getAttribute("data-hover-box"), "compact");
  assert.deepEqual(await size(page), [320, 142]);
  const shown = await box(page).innerText();
  for (const expected of [TITLE, "In Review", "Web V1 fast follows · updated 13 min ago", "Fetched 1 min ago"]) assert.ok(shown.includes(expected), expected);
  const row = page.locator("[data-hover-link]");
  assert.ok((await row.evaluate((element: HTMLElement) => element.offsetHeight)) >= 44);
  const opened = page.context().waitForEvent("page");
  await row.tap();
  const tab = await opened;
  await tab.waitForURL(ticketAddress("CAI-6476"));
  await tab.close();
}));
