import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  GITHUB_COMMIT_PATH, GITHUB_PULL_REQUEST_PATH, GITHUB_WEB_ORIGIN, LINEAR_TICKET_PATH, LINEAR_WEB_ORIGIN,
  type GitHubCommit, type GitHubLookupRefusal, type GitHubPullRequest, type LinearTicketRefusal,
} from "@cairn/contract";
import type { ReactNode } from "react";
import { chromium, type Browser, type Page, type Route } from "playwright";

import { closeDashboardPage, openDashboardPage } from "./support/fleet-dashboard-page.mts";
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
  /** The ticket keys, pull requests and commits the page has asked for, recorded as each lookup starts. */
  readonly reads: string[];
  advance(milliseconds: number): Promise<void>;
  /** Renders the same message again without the agent's repository, as a new session does. */
  dropRepository(): Promise<void>;
  /** Replaces the page's live agents, as a fleet change does. */
  setAgents(agents: readonly StoryAgent[]): Promise<void>;
  /** The agent pages the links asked the app to open. */
  readonly opened: string[];
  /** How many times a message under the provider has rendered. */
  renders(): number;
}

type StoryAgent = Readonly<{ name: string; machine: string; href: string; state: string; doing: string }>;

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

// The URL the dev server gives the renderer's own import, so both share the live agent contexts.
const AGENT_MODULE = `/@fs${pathToFileURL(fileURLToPath(import.meta.resolve("@cairn/chat-view/agentHover"))).pathname}`;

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

async function mount(body: (page: Page, host: Host) => Promise<void>, text = MESSAGE, githubRepo?: string, agents: readonly StoryAgent[] = []): Promise<void> {
  const context = await browser.newContext({ viewport: { width: 1000, height: 700 }, hasTouch: true });
  context.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    const page = await context.newPage();
    const held: Route[] = [];
    let arrived: () => void = () => undefined;
    for (const path of [LINEAR_TICKET_PATH, GITHUB_PULL_REQUEST_PATH, GITHUB_COMMIT_PATH]) {
      await context.route(`**${path}`, (route) => {
        held.push(route);
        arrived();
      });
    }
    await context.route(`${GITHUB_WEB_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "github" }));
    await context.route(`${LINEAR_WEB_ORIGIN}/**`, (route) => route.fulfill({ status: 200, contentType: "text/plain", body: "ticket" }));
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async ({ origin, agentModule, messageText, start, repository, liveAgents }) => {
      const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as unknown as HarnessModules;
      const markdown = await import(`${origin}/@id/@cairn/chat-view/AgentMarkdown`) as typeof import("@cairn/chat-view/AgentMarkdown");
      const facts = await import(`${origin}/src/features/transport/ticket-facts.ts`) as typeof import("../src/features/transport/ticket-facts.ts");
      const live = await import(`${origin}${agentModule}`) as typeof import("@cairn/chat-view/agentHover");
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
      const recorded: typeof source = {
        ...source,
        read: (key) => { reads.push(key); return source.read(key); },
        readPullRequest: (name, number) => { reads.push(`${name}#${String(number)}`); return source.readPullRequest(name, number); },
        readCommit: (name, hash) => { reads.push(`${name}@${hash}`); return source.readCommit(name, hash); },
      };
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
      const opened: string[] = [];
      let shown = liveAgents;
      let renders = 0;
      const counted = createElement(markdown.AgentMarkdown, { text: "", renderMarkdown: () => { renders += 1; return null; } });
      const message = (githubRepo: string | undefined) => createElement(Symbol.for("react.strict_mode"), null,
        createElement(live.LiveAgentsProvider, { agents: shown.map((agent) => ({ ...agent, open: (href: string) => { opened.push(href); } })) },
          createElement(markdown.AgentMarkdown, { text: messageText, githubRepo, teamKeys, ticketFacts: recorded }), counted));
      const root = createRoot(chat);
      await act(() => root.render(message(repository)));
      const painted = () => new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
      window.ticketHarness = {
        reads,
        opened,
        renders: () => renders,
        async setAgents(next) {
          shown = next;
          root.render(message(repository));
          await painted();
        },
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
    }, { origin: sharedWebTestServerUrl(), messageText: text, start: NOW, repository: githubRepo, liveAgents: agents, agentModule: AGENT_MODULE });
    await page.locator("a[aria-haspopup=dialog]").first().waitFor();
    await body(page, {
      async answer(reply, status = 200) {
        if (held.length === 0) {
          const ceiling = AbortSignal.timeout(WEB_TEST_HANG_CEILING_MS);
          await new Promise<void>((resolve, reject) => {
            arrived = resolve;
            ceiling.addEventListener("abort", () => reject(new Error("no lookup request reached the host")), { once: true });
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

void test("a refused, failed or slow lookup says so in a box no taller than its words, and the link still opens", () => mount(async (page, host) => {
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
    assert.deepEqual(await openSize(page), [348, 0]);
    await host.answer({ outcome: "refused", reason });
    await shows(page, "refused");
    assert.equal((await box(page).getByRole("status").innerText()).trim(), expected);
    assert.deepEqual(await openSize(page), [348, 0], reason);
    await unhover(page);
  }
  await hover(page);
  await host.answer({}, 503);
  await shows(page, "offline");
  assert.equal((await box(page).getByRole("status").innerText()).trim(), offline);
  assert.deepEqual(await openSize(page), [348, 0]);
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
  assert.deepEqual(await openSize(page), [348, 0]);
  await unhover(page);
  await advance(page, 9 * 60_000);
  await hover(page);
  await host.answer({ outcome: "refused", reason: "failed" });
  await shows(page, "stale");
  const stale = await box(page).innerText();
  for (const expected of [TITLE, "In Review", "Refresh failed", "9 min old"]) assert.ok(stale.includes(expected), expected);
  assert.deepEqual(await openSize(page), [348, 0]);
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
  assert.deepEqual(await openSize(page), [320, 0]);
  await link(page, "CAI-6476").tap();
  await advance(page, 60_000);
  assert.deepEqual(await reads(page), ["CAI-6476"]);
  assert.deepEqual([page.url(), page.context().pages().length], [address, pages]);
  await host.answer(readReply("CAI-6476"));
  await shows(page, "offline");
  assert.deepEqual(await openSize(page), [320, 0]);
  await page.mouse.click(990, 690);
  await closed(page);
  await link(page, "CAI-6476").tap();
  await host.answer(readReply("CAI-6476"));
  await shows(page, "fresh");
  assert.equal(await box(page).getAttribute("data-hover-box"), "compact");
  assert.deepEqual(await openSize(page), [320, 0]);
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

const GITHUB_MESSAGE = `Opened #157 with commit f373c26.\n\n[agent's own link](${GITHUB_WEB_ORIGIN}/example/repo/pull/158) is not looked up.`;
const PULL_REQUEST_TITLE = "Show definitions only on terms, and make web addresses in code links";
const pullRequest = (facts: Partial<GitHubPullRequest> = {}): GitHubPullRequest => ({
  title: PULL_REQUEST_TITLE,
  state: "open",
  checks: { state: "running", counts: { passed: 11, failed: 0, skipped: 0, running: 1 } },
  reviewDecision: "changes-requested",
  ...facts,
});
const pullRequestReply = (facts?: Partial<GitHubPullRequest>) => ({ outcome: "read", pullRequest: pullRequest(facts), readAt: new Date(NOW - 20_000).toISOString() });
const commitReply = (facts: Partial<GitHubCommit> = {}) => ({
  outcome: "read",
  commit: { firstLine: "Leave a short hash without a definition", author: "Sam Rivera", authoredAt: "2026-12-22T04:14:00Z", ...facts },
  readAt: new Date(NOW - 20_000).toISOString(),
});

const pullRequestLink = (page: Page) => page.locator('a[data-pull-request-link="example/repo#157"]');
const commitLink = (page: Page) => page.locator('a[data-commit-link="f373c26"]');
const openBox = (page: Page) => page.locator("[role=dialog][data-state=open] [data-hover-box]");
const openState = (page: Page, state: string) => page.locator(`[role=dialog][data-state=open] [data-hover-state="${state}"]`).waitFor();
/** The open box's width, and how much empty height it has: past its padding under the last line, or under its last row. */
const openSize = (page: Page) => openBox(page).evaluate((element: HTMLElement) => {
  const body = element.querySelector(":scope > .flex-auto")!;
  const lines = document.createRange();
  lines.selectNodeContents(body);
  const rowsEnd = element.lastElementChild!.getBoundingClientRect().bottom + element.clientTop;
  const empty = body.getBoundingClientRect().bottom - Number.parseFloat(getComputedStyle(body).paddingBottom) - lines.getBoundingClientRect().bottom;
  return [element.offsetWidth, Math.round(Math.max(empty, element.getBoundingClientRect().bottom - rowsEnd) / 4) * 4];
});

async function rest(page: Page, target: ReturnType<typeof pullRequestLink>): Promise<void> {
  await target.hover();
  await advance(page, 250);
}

/** Answers the lookup and waits for text only its facts carry; an earlier answer's box already reads as fresh. */
async function answerAndShow(page: Page, host: Host, reply: unknown, newText: string): Promise<void> {
  await host.answer(reply);
  await openBox(page).getByText(newText).first().waitFor();
}

async function leave(page: Page): Promise<void> {
  await page.mouse.move(990, 690);
  await advance(page, 150);
  await page.locator("[role=dialog]").waitFor({ state: "detached" });
}

void test("an open pull request shows its title, state, checks and reviews in both boxes", () => mount(async (page, host) => {
  await rest(page, pullRequestLink(page));
  assert.deepEqual(await reads(page), ["example/repo#157"]);
  assert.deepEqual(await openSize(page), [348, 0]);
  await host.answer(pullRequestReply());
  await openState(page, "fresh");
  const detailed = await openBox(page).innerText();
  assert.equal((await openBox(page).textContent())?.includes("example/repo#157"), true);
  for (const expected of ["Open", "Changes requested", PULL_REQUEST_TITLE, "11 passed", "1 running", "0 failed", "20 sec ago"]) assert.ok(detailed.includes(expected), expected);
  assert.equal(detailed.includes("skipped"), false);
  assert.deepEqual(await openBox(page).locator("[data-check]").evaluateAll((pieces) => pieces.map((piece) => piece.getAttribute("data-check"))), [...Array<string>(11).fill("passed"), "running"]);
  assert.deepEqual(await openSize(page), [348, 0]);
  await leave(page);
  await pullRequestLink(page).tap();
  await answerAndShow(page, host, pullRequestReply({ title: `${PULL_REQUEST_TITLE}, tapped` }), ", tapped");
  assert.equal(await openBox(page).getAttribute("data-hover-box"), "compact");
  const compact = await openBox(page).innerText();
  for (const expected of [PULL_REQUEST_TITLE, "Changes requested", "Open · 11 checks passed, 1 running", "Fetched 20 sec ago"]) assert.ok(compact.includes(expected), expected);
  assert.equal(await page.locator("[data-hover-link]").textContent().then((row) => row?.includes("example/repo#157")), true);
  assert.deepEqual(await openSize(page), [320, 0]);
}, GITHUB_MESSAGE, "example/repo"));

void test("what leads for a pull request follows its checks, then its review, and a closed or merged one leads with that", () => mount(async (page, host) => {
  const counts = (passed: number, failed: number, running: number, skipped = 0) => ({ passed, failed, skipped, running });
  const rows: ReadonlyArray<readonly [Partial<GitHubPullRequest>, string, string, number]> = [
    [{ checks: { state: "failed", counts: counts(4, 2, 1) } }, "2 checks failed", "failure", 7],
    [{ checks: { state: "failed" } }, "Checks failed", "failure", 0],
    [{}, "Changes requested", "changes", 12],
    [{ reviewDecision: "approved" }, "1 check running", "plain", 12],
    [{ reviewDecision: "review-required", checks: { state: "running" } }, "Checks running", "plain", 0],
    [{ reviewDecision: "review-required", checks: { state: "passed", counts: counts(3, 0, 0, 1) } }, "Review required", "plain", 4],
    [{ reviewDecision: "approved", checks: { state: "passed" } }, "Approved", "plain", 0],
    [{ reviewDecision: "none", checks: { state: "passed", counts: counts(200, 0, 0, 1) } }, "Checks passed", "plain", 60],
    [{ reviewDecision: "none", checks: { state: "none" } }, "No checks", "plain", 0],
    [{ reviewDecision: "none", checks: { state: "unknown" } }, "Checks not readable", "plain", 0],
    [{ state: "merged", checks: { state: "failed", counts: counts(0, 100, 0) } }, "Merged", "plain", 60],
    [{ state: "closed" }, "Closed", "plain", 12],
  ];
  for (const [facts, lead, tone, pieces] of rows) {
    await rest(page, pullRequestLink(page));
    await host.answer(pullRequestReply(facts));
    const heading = openBox(page).locator("[data-hover-lead]");
    await heading.getByText(lead, { exact: true }).waitFor();
    assert.deepEqual([await heading.innerText(), await heading.getAttribute("data-hover-lead"), await openBox(page).locator("[data-check]").count()], [lead, tone, pieces]);
    assert.deepEqual(await openSize(page), [348, 0], lead);
    if (pieces === 60) assert.equal(await openBox(page).locator('[data-check="skipped"]').count(), lead === "Merged" ? 0 : 1, "a kind with any check keeps a piece");
    await leave(page);
  }
}, GITHUB_MESSAGE, "example/repo"));

void test("a commit shows the first line of its message, its author and date, in both boxes", () => mount(async (page, host) => {
  await rest(page, commitLink(page));
  assert.deepEqual(await reads(page), ["example/repo@f373c26"]);
  await host.answer(commitReply());
  await openState(page, "fresh");
  const detailed = await openBox(page).innerText();
  for (const expected of ["f373c26", "Leave a short hash without a definition", "Author", "Sam Rivera", "Dec 21, 11:14 PM ET", "20 sec ago"]) assert.ok(detailed.includes(expected), expected);
  assert.deepEqual(await openSize(page), [348, 0]);
  await leave(page);
  await rest(page, commitLink(page));
  await host.answer(commitReply({ firstLine: "", author: null }));
  await openBox(page).getByText("No message").waitFor();
  assert.equal((await openBox(page).innerText()).includes("Author"), false);
  assert.deepEqual(await openSize(page), [348, 0]);
  await leave(page);
  await commitLink(page).tap();
  await answerAndShow(page, host, commitReply(), "Sam Rivera");
  const compact = await openBox(page).innerText();
  for (const expected of ["Leave a short hash without a definition", "Sam Rivera", "Dec 21, 11:14 PM ET", "f373c26"]) assert.ok(compact.includes(expected), expected);
  assert.deepEqual(await openSize(page), [320, 0]);
}, GITHUB_MESSAGE, "example/repo"));

void test("a refused GitHub lookup says why, and only one that leaves nothing to read drops the earlier facts", () => mount(async (page, host) => {
  const words: ReadonlyArray<readonly [GitHubLookupRefusal, string, boolean]> = [
    ["unavailable", "GitHub lookup is not available", false],
    ["quota", "The GitHub limit is used up", false],
    ["failed", "GitHub did not answer", false],
    ["not-connected", "Cairn does not know this repository", true],
    ["no-access", "No access to this repository", true],
    ["not-found", "GitHub does not have this pull request", true],
  ];
  for (const [reason, expected] of words) {
    await rest(page, pullRequestLink(page));
    await host.answer({ outcome: "refused", reason });
    await openState(page, "refused");
    assert.equal((await openBox(page).getByRole("status").innerText()).trim(), expected);
    await leave(page);
  }
  for (const [reason, , drops] of words) {
    await rest(page, pullRequestLink(page));
    await answerAndShow(page, host, pullRequestReply({ title: `${PULL_REQUEST_TITLE}, before ${reason}` }), `before ${reason}`);
    await leave(page);
    await rest(page, pullRequestLink(page));
    await host.answer({ outcome: "refused", reason });
    await openState(page, drops ? "refused" : "stale");
    assert.equal((await openBox(page).innerText()).includes(PULL_REQUEST_TITLE), !drops, reason);
    await leave(page);
  }
  await rest(page, commitLink(page));
  await host.answer({ outcome: "refused", reason: "not-found" });
  await openState(page, "refused");
  assert.equal((await openBox(page).getByRole("status").innerText()).trim(), "GitHub does not have this commit");
}, GITHUB_MESSAGE, "example/repo"));

void test("an offline pull request or commit lookup says so and both links still open", () => mount(async (page, host) => {
  const own = page.locator(`a[href="${GITHUB_WEB_ORIGIN}/example/repo/pull/158"]`);
  assert.equal(await own.getAttribute("aria-haspopup"), null);
  for (const [target, address] of [[pullRequestLink(page), "example/repo/pull/157"], [commitLink(page), "example/repo/commit/f373c26"]] as const) {
    await rest(page, target);
    await host.answer({}, 503);
    await openState(page, "offline");
    assert.equal((await openBox(page).getByRole("status").innerText()).trim(), "The lookup failed");
    const opened = page.context().waitForEvent("page");
    await target.click();
    const tab = await opened;
    await tab.waitForURL(`${GITHUB_WEB_ORIGIN}/${address}`);
    await tab.close();
    await leave(page);
  }
}, GITHUB_MESSAGE, "example/repo"));

const setZoom = (page: Page, zoom: number) => page.evaluate((value) => document.documentElement.style.setProperty("--ui-zoom", String(value)), zoom);

/** The open box's lines of text that an element's edge cuts through, and clamped text given less than its lines. */
const cutLines = (page: Page) => openBox(page).evaluate((root: HTMLElement) => {
  const cut: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node !== null; node = walker.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(node);
    for (const line of range.getClientRects()) {
      for (let up = node.parentElement; up !== null && up !== root.parentElement; up = up.parentElement) {
        if (getComputedStyle(up).overflow === "visible") continue;
        const { bottom } = up.getBoundingClientRect();
        if (line.top < bottom - 1 && line.bottom > bottom + 1.5) cut.push(`${node.textContent ?? ""} (${getComputedStyle(node.parentElement!).fontFamily}: line ${line.top}-${line.bottom}, edge ${bottom})`);
      }
    }
  }
  for (const clamp of root.querySelectorAll<HTMLElement>("[class*=line-clamp]")) {
    const range = document.createRange();
    range.selectNodeContents(clamp);
    const lines = [...range.getClientRects()];
    const shown = lines.filter((line) => line.bottom <= clamp.getBoundingClientRect().bottom + 1.5).length;
    if (shown < Math.min(lines.length, 2)) cut.push(`${String(shown)} of ${String(lines.length)} lines: ${clamp.textContent ?? ""}`);
  }
  return cut;
});

const LONG_MESSAGE = "Keep every page of a long ordered list in one place, and say which page is missing when one of them cannot be read";

/** A second font whose letters need more room than the usual ones: its box is one and a half times its size. */
async function useTallFont(page: Page, width = 100): Promise<void> {
  await page.addStyleTag({ content: `@font-face { font-family: tall; src: local("DejaVu Sans"), local("Liberation Sans"), local("Arial"); ascent-override: 115%; descent-override: 35%; size-adjust: ${String(width)}%; } :root { --font-sans: tall !important; } body { font-family: tall !important; }` });
  assert.equal(await page.evaluate(async () => (await document.fonts.load("16px tall")).length), 1);
}

void test("a long commit message with an author shows two whole lines in both boxes, at every zoom", () => mount(async (page, host) => {
  for (const [font, zoom] of [["usual", 1], ["usual", 1.25], ["usual", 1.5], ["tall", 1], ["tall", 1.25], ["tall", 1.5]] as const) {
    if (font === "tall" && zoom === 1) await useTallFont(page);
    await setZoom(page, zoom);
    await rest(page, commitLink(page));
    await answerAndShow(page, host, commitReply({ firstLine: `${LONG_MESSAGE} (${font} ${zoom} detailed)` }), `(${font} ${zoom} detailed)`);
    assert.deepEqual(await cutLines(page), [], `detailed, ${font} font at ${zoom}`);
    await leave(page);
    await commitLink(page).tap();
    await answerAndShow(page, host, commitReply({ firstLine: `${LONG_MESSAGE} (${font} ${zoom} compact)` }), `(${font} ${zoom} compact)`);
    assert.deepEqual(await cutLines(page), [], `compact, ${font} font at ${zoom}`);
    await page.mouse.click(990, 690);
    await page.locator("[role=dialog]").waitFor({ state: "detached" });
  }
}, GITHUB_MESSAGE, "example/repo"));

const compactDetails = (page: Page) => openBox(page).locator("[data-hover-details]").textContent();

void test("the compact box gives a pull request's state, then its review, then its checks", () => mount(async (page, host) => {
  await pullRequestLink(page).tap();
  await host.answer(pullRequestReply({ state: "draft", checks: { state: "failed", counts: { passed: 4, failed: 2, skipped: 0, running: 0 } } }));
  await openState(page, "fresh");
  assert.equal(await compactDetails(page), "Draft · Changes requested · 4 passed");
}, GITHUB_MESSAGE, "example/repo"));

void test("a pull request without a review decision never says that nobody reviewed it", () => mount(async (page, host) => {
  for (const state of ["open", "merged", "closed"] as const) {
    await rest(page, pullRequestLink(page));
    await answerAndShow(page, host, pullRequestReply({ title: `${state} detailed`, state, reviewDecision: "none", checks: { state: "none" } }), `${state} detailed`);
    const detailed = await openBox(page).innerText();
    assert.equal(detailed.includes("No review decision"), true, state);
    assert.equal(detailed.split("No checks").length, 2, "the words stand once");
    await leave(page);
    await pullRequestLink(page).tap();
    await answerAndShow(page, host, pullRequestReply({ title: `${state} compact`, state, reviewDecision: "none", checks: { state: "none" } }), `${state} compact`);
    assert.doesNotMatch(await openBox(page).innerText(), /review/iu, state);
    await page.mouse.click(990, 690);
    await page.locator("[role=dialog]").waitFor({ state: "detached" });
  }
}, GITHUB_MESSAGE, "example/repo"));

/** What is missing from the compact box's bottom row, leaves the box, or is cut there though it has to stay whole. */
const rowFaults = (page: Page) => page.locator("[data-hover-link]").evaluate((row: HTMLElement) => {
  const faults: string[] = [];
  const { right: edge, bottom } = row.closest("[data-hover-box]")!.getBoundingClientRect();
  if (row.querySelector("[data-hover-age]") === null) faults.push("the age is missing");
  const [name, number] = row.querySelectorAll<HTMLElement>("span.underline");
  for (const element of row.querySelectorAll<HTMLElement>("span, [data-hover-age]")) {
    if (element.getBoundingClientRect().right > Math.min(edge, row.getBoundingClientRect().right) + 0.5) faults.push(`outside: ${element.textContent}`);
    if (element.getBoundingClientRect().bottom > bottom + 0.5) faults.push(`below the box: ${element.textContent}`);
    if (element !== name && element.scrollWidth > element.clientWidth) faults.push(`cut: ${element.textContent}`);
  }
  if (number?.textContent !== "#157") faults.push("no number");
  if ((name?.clientWidth ?? 0) < 24) faults.push("the repository is gone");
  return faults;
});

const LONG_REPOSITORY = "example/a-repository-with-a-very-long-name-indeed";

void test("a long repository is cut before the pull request's number", () => mount(async (page, host) => {
  const link = page.locator(`a[data-pull-request-link="${LONG_REPOSITORY}#157"]`);
  await link.tap();
  await host.answer(pullRequestReply());
  await openState(page, "fresh");
  await page.mouse.click(990, 690);
  await page.locator("[role=dialog]").waitFor({ state: "detached" });
  await advance(page, 59 * 60_000);
  await link.tap();
  await host.answer({ outcome: "refused", reason: "failed" });
  await openState(page, "stale");
  const parts = await page.locator("[data-hover-link]").evaluate((row: HTMLElement) => {
    const whole = (text: string) => [...row.querySelectorAll("span")].find((span) => span.textContent === text);
    const number = whole("#157");
    const name = row.querySelector<HTMLElement>("span.underline") ?? undefined;
    return number === undefined || name === undefined ? undefined : {
      numberWhole: number.scrollWidth <= number.clientWidth && number.getBoundingClientRect().right <= row.getBoundingClientRect().right,
      nameCut: name.scrollWidth > name.clientWidth,
    };
  });
  assert.deepEqual(parts, { numberWhole: true, nameCut: true });
  // A truncated element clips below its own edge, which is where an underline is drawn.
  const underlineRoom = await page.locator("[data-hover-link] span.underline").evaluateAll((spans) => spans.map((span) => {
    const range = document.createRange();
    range.selectNodeContents(span);
    return span.getBoundingClientRect().bottom - range.getBoundingClientRect().bottom >= 1.5;
  }));
  assert.deepEqual(underlineRoom, [true, true], "the underline under both parts of the link is drawn");
  for (const zoom of [1, 1.25, 1.5]) {
    await setZoom(page, zoom);
    assert.deepEqual(await rowFaults(page), [], `at ${zoom}`);
  }
  await page.setViewportSize({ width: 320, height: 700 });
  for (const zoom of [1, 1.25, 1.5]) {
    await setZoom(page, zoom);
    assert.deepEqual(await rowFaults(page), [], `320 px wide at ${zoom}`);
  }
  // A font this much wider leaves the age wider than the row.
  await useTallFont(page, 135);
  assert.deepEqual(await rowFaults(page), [], "320 px wide, a wider font, at 1.5");
}, GITHUB_MESSAGE, LONG_REPOSITORY));

/** Which side of its link the open box is on, the gap between them, and whether its frame takes a pointer at its far edge. */
const placement = (page: Page) => openBox(page).evaluate((element: HTMLElement) => {
  const frame = element.closest<HTMLElement>("[role=dialog]")!;
  const { left, width, top, bottom } = frame.getBoundingClientRect();
  const card = element.getBoundingClientRect(), anchor = document.querySelector("a[aria-expanded=true]")!.getBoundingClientRect();
  const above = frame.dataset["side"] === "top";
  const farEdge = document.elementFromPoint(left + width / 2, above ? top + 4 : bottom - 4);
  return { above, gap: Math.round(above ? anchor.top - card.bottom : card.top - anchor.bottom), takesPointer: farEdge?.closest("[data-radix-popper-content-wrapper]") != null };
});

/** Opens the box of a link at this height in the window and lets its facts arrive. */
const staysPut = (linkTop: number, above: boolean) => mount(async (page, host) => {
  const box = (await link(page, "CAI-6476").boundingBox())!;
  await page.addStyleTag({ content: `[data-test-scroller] { padding-top: ${String(linkTop - box.y)}px; }` });
  await hover(page);
  await shows(page, "loading");
  await page.waitForFunction(() => document.querySelector("[role=dialog]")!.getAnimations().length === 0);
  assert.deepEqual(await placement(page), { above, gap: 4, takesPointer: false }, "while it loads");
  await host.answer(readReply("CAI-6476"));
  await shows(page, "fresh");
  assert.deepEqual(await placement(page), { above, gap: 4, takesPointer: false }, "with its facts");
});

void test("the box stays against its link, on the side where it opened, when the facts arrive", async () => {
  await staysPut(530, true);
  await staysPut(300, false);
});

const BUILDER: StoryAgent = { name: "lane-7", machine: "Studio", href: "/agents/session-lane-7?node=studio", state: "working", doing: "working · 3m" };
const AGENT_MESSAGE = "I handed the fix to lane-7 and told the director.";
const agentLink = (page: Page, name = "lane-7") => page.locator(`a[data-agent-link="${name}"]`);
const agentBox = (page: Page) => page.locator("[data-agent-popover][data-state=open] [data-hover-box]");
const setAgents = (page: Page, agents: readonly StoryAgent[]) => page.evaluate((next) => window.ticketHarness.setAgents(next), agents);
const linkedNames = (page: Page) => page.locator("a[data-agent-link]").allTextContents();

void test("one live agent's name links and shows its machine and state in both boxes, with no lookup", () => mount(async (page) => {
  assert.deepEqual(await linkedNames(page), ["lane-7"], "a plain word is not a name to link");
  await rest(page, agentLink(page));
  const detailed = await agentBox(page).innerText();
  for (const expected of ["lane-7", "Studio", "working · 3m"]) assert.ok(detailed.includes(expected), expected);
  assert.equal(await agentBox(page).locator("> div:first-child > span:last-child").textContent(), "working");
  assert.doesNotMatch(detailed, /Fetched|Last checked/u);
  assert.deepEqual(await openSize(page), [348, 0]);
  await leave(page);
  await agentLink(page).tap();
  const compact = await agentBox(page).innerText();
  for (const expected of ["lane-7", "Studio", "working · 3m"]) assert.ok(compact.includes(expected), expected);
  assert.equal(await agentBox(page).locator(".contents > span:nth-child(2)").textContent(), "working");
  assert.deepEqual([await agentBox(page).getAttribute("data-hover-box"), await openSize(page)], ["compact", [320, 0]]);
  await page.locator("[data-agent-popover] [data-hover-link]").click();
  await agentLink(page).click();
  assert.deepEqual(await page.evaluate(() => window.ticketHarness.opened), [BUILDER.href, BUILDER.href]);
  assert.deepEqual([await agentLink(page).getAttribute("href"), await reads(page)], [BUILDER.href, []]);
  await page.mouse.click(990, 690);
  await useTallFont(page);
  await page.setViewportSize({ width: 320, height: 700 });
  await setZoom(page, 1.5);
  await agentLink(page).tap();
  assert.deepEqual(await cutLines(page), [], "compact, a wider font, 320 px at 1.5");
}, AGENT_MESSAGE, undefined, [BUILDER, { ...BUILDER, name: "director" }]));

void test("a name two agents have, or none, stays plain text, and a link goes when the second one appears", () => mount(async (page) => {
  await setAgents(page, [BUILDER, { ...BUILDER, machine: "Laptop" }]);
  assert.deepEqual(await linkedNames(page), []);
  await setAgents(page, []);
  assert.deepEqual(await linkedNames(page), []);
  assert.equal((await page.locator("[data-chat-markdown]").first().innerText()).trim(), AGENT_MESSAGE);
}, AGENT_MESSAGE, undefined, [BUILDER]));

void test("an agent that leaves stops being a link and its open box closes, and a new state renders no message", () => mount(async (page) => {
  const before = await page.evaluate(() => window.ticketHarness.renders());
  await rest(page, agentLink(page));
  await setAgents(page, [{ ...BUILDER, state: "idle", doing: "idle · 1m" }]);
  await agentBox(page).getByText("idle · 1m").waitFor();
  assert.equal(await page.evaluate(() => window.ticketHarness.renders()), before);
  await setAgents(page, []);
  await page.locator("[role=dialog]").waitFor({ state: "detached" });
  assert.deepEqual(await linkedNames(page), []);
}, AGENT_MESSAGE, undefined, [BUILDER]));

const SECOND: StoryAgent = { ...BUILDER, name: "lane-8", href: "/agents/session-lane-8?node=studio" };

void test("an open box never moves to another agent when a name before it leaves or joins", () => mount(async (page) => {
  const detached = () => page.locator("[role=dialog]").waitFor({ state: "detached" });
  await rest(page, agentLink(page));
  await setAgents(page, [SECOND]);
  await detached();
  await leave(page);
  await rest(page, agentLink(page, "lane-8"));
  await agentBox(page).waitFor();
  await setAgents(page, [BUILDER, SECOND]);
  assert.equal(await page.locator("[data-agent-popover][data-state=open]", { hasText: "lane-7" }).count(), 0);
  await leave(page);
  await rest(page, agentLink(page));
  await agentBox(page).waitFor();
  const cleared = "/agents/session-lane-7-cleared?node=studio";
  await setAgents(page, [{ ...BUILDER, href: cleared }, SECOND]);
  await detached();
  assert.equal(await agentLink(page).getAttribute("href"), cleared);
  const link = await agentLink(page).boundingBox();
  assert.ok(link !== null);
  await page.mouse.move(link.x + 2, link.y + link.height / 2);
  await advance(page, 250);
  assert.equal(await page.locator("[data-agent-popover]").count(), 1, "the mouse still on the name opens the new session's box");
}, "Ask lane-7 and then lane-8.", undefined, [BUILDER, SECOND]));

void test("when an agent is cleared, its open box closes and the keyboard focus is on its name", () => mount(async (page) => {
  const cleared = "/agents/session-lane-7-cleared?node=studio";
  const clearedOnce = async (href: string): Promise<void> => {
    await setAgents(page, [{ ...BUILDER, href }]);
    await page.locator("[role=dialog]").waitFor({ state: "detached" });
    await page.waitForFunction((link) => link === document.activeElement, await agentLink(page).elementHandle());
    assert.equal(await agentLink(page).getAttribute("href"), href);
    await advance(page, 250);
    assert.equal(await page.locator("[role=dialog]").count(), 0, "the returned focus opens nothing");
  };
  await page.locator('[data-test-control="before"]').focus();
  await page.keyboard.press("Tab");
  await advance(page, 250);
  await agentBox(page).waitFor();
  await clearedOnce(cleared);
  await agentLink(page).tap();
  await page.locator("[data-agent-popover] [data-hover-link]").focus();
  await clearedOnce(BUILDER.href);
}, AGENT_MESSAGE, undefined, [BUILDER]));

const AROUND_NAMES = [
  "Ask lane-7, or `lane-7`, about it.",
  "Not xlane-7, lane-70, lane-7-old, Lane-7, src/lane-7, lane-7.md or https://localhost/lane-7",
  "```\nlane-7\n```",
].join("\n\n");

void test("a name links whole and in its own spelling, never inside a longer word, a path, an address or a code block", () => mount(async (page) => {
  assert.deepEqual(await linkedNames(page), ["lane-7", "lane-7"]);
  assert.equal(await page.locator("code a[data-agent-link]").count(), 1);
}, AROUND_NAMES, undefined, [BUILDER]));

void test("a ticket key wins over an agent of the same name", () => mount(async (page) => {
  assert.equal(await link(page, "CAI-6476").count(), 1);
  assert.deepEqual(await linkedNames(page), []);
}, "See CAI-6476.", undefined, [{ ...BUILDER, name: "CAI-6476" }]));

void test("in the open chat an agent's name opens its page as its Fleet row does", async () => {
  const page = await openDashboardPage(browser, { width: 1280, height: 800 }, { route: "/agents/session-claude-cairn-orch", hovers: true });
  try {
    const named = page.locator('[data-chat-markdown] a[data-agent-link="cairn-web-cai-2565"]');
    await named.hover();
    await page.evaluate(() => window.storyHovers!.advance(250));
    const shown = await agentBox(page).innerText();
    for (const expected of ["jetliner", "question"]) assert.ok(shown.includes(expected), expected);
    await named.click();
    await page.locator('[data-agent-name="cairn-web-cai-2565"][aria-current]').first().waitFor();
    assert.equal(await page.evaluate(() => window.dashboardHistory!.location.pathname), "/agents/session-cairn-web-cai-2565");
  } finally {
    await closeDashboardPage(page);
  }
});
