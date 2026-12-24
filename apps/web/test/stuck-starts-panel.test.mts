import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Locator, type Page } from "playwright";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import type { StuckStartsClient } from "../src/shared/fleet/stuck-starts.ts";

interface MountHarnessModule {
  readonly act: (callback: () => void) => void;
  readonly createRoot: (container: Element) => { render(element: unknown): void };
  readonly createPageStory: (entry: string, scenario: string, options: { stuckStarts: StuckStartsClient }) => unknown;
}

interface PanelHarnessModule {
  readonly act: (callback: () => void) => void;
  readonly createElement: (type: unknown, props: object, ...children: unknown[]) => unknown;
  readonly createRoot: (container: Element) => { render(element: unknown): void };
}

const HELD = "Launch slot is still held";
let browser: Browser;

before(async () => { browser = await chromium.launch({ headless: true }); }, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => { await browser.close(); });

/** The fake plane holds one stuck start; after a release that keeps the slot it lists it as held, fails once, then has freed it. */
async function mountPanel(releaseKeepsSlot: boolean): Promise<{ page: Page; panel: Locator }> {
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async ({ harnessOrigin, releaseKeepsSlot, message }) => {
    const harness = await import(`${harnessOrigin}/session-replacement-browser-harness.js`) as unknown as MountHarnessModule;
    const start = { startAttemptId: "attempt", name: "director" };
    let listed: (typeof start & { held?: boolean })[] = [start];
    let heldLists = 0;
    const answer = (command: Parameters<StuckStartsClient>[0]): Awaited<ReturnType<StuckStartsClient>> => {
      const reply = { requestId: "request", nodeId: command.nodeId };
      if (command.type === "agent.spawn.stuck.list") {
        if (listed[0]?.held === true) heldLists += 1;
        if (heldLists === 2) throw new Error("Start list unavailable");
        if (heldLists > 2) listed = [];
        return { ...reply, type: "agent.spawn.stuck.listed", starts: listed };
      }
      const result = { ...reply, type: "agent.spawn.release.result" as const, startAttemptId: command.startAttemptId };
      if (!command.confirmed) return { ...result, outcome: "confirm", confirmationToken: "token", message: "Release this start?" };
      listed = releaseKeepsSlot ? [{ ...start, held: true }] : [];
      return { ...result, outcome: "operator-release", ...(releaseKeepsSlot ? { message } : {}) };
    };
    const container = document.createElement("div");
    document.body.append(container);
    harness.act(() => harness.createRoot(container).render(harness.createPageStory("/", "allLive", {
      stuckStarts: (command) => new Promise((resolve) => { resolve(answer(command)); }),
    })));
  }, { harnessOrigin: sharedWebTestServerUrl(), releaseKeepsSlot, message: HELD });
  const panel = page.getByRole("region", { name: /^Stuck starts on / }).first();
  await panel.getByRole("listitem").waitFor();
  return { page, panel };
}

async function replied(panel: Locator): Promise<void> {
  await panel.getByText("Checking start").waitFor({ state: "detached" });
}

async function release(panel: Locator): Promise<void> {
  await panel.getByRole("button", { name: "Check pane" }).click();
  await panel.getByRole("button", { name: "Release", exact: true }).click();
  await replied(panel);
}

void test("a release that keeps the slot held leaves the row marked until the plane stops listing it", async () => {
  const { page, panel } = await mountPanel(true);
  await release(panel);
  const row = panel.getByRole("listitem").filter({ hasText: "director" });
  assert.equal(await row.getByText(HELD).count(), 1);
  assert.equal(await row.getByRole("button").count(), 0);

  await panel.getByRole("button", { name: "Refresh" }).click();
  await replied(panel);
  assert.equal(await row.getByText(HELD).count(), 1);

  await panel.getByRole("button", { name: "Refresh" }).click();
  await replied(panel);
  assert.equal(await panel.getByRole("alert").textContent(), "Start list unavailable");
  assert.equal(await row.getByText(HELD).count(), 1);

  await panel.getByRole("button", { name: "Refresh" }).click();
  await replied(panel);
  assert.equal(await panel.getByRole("listitem").count(), 0);
  assert.equal(await panel.getByText("No stuck starts").count(), 1);
  await page.close();
});

void test("a release that frees the slot removes the row", async () => {
  const { page, panel } = await mountPanel(false);
  await release(panel);
  assert.equal(await panel.getByRole("listitem").count(), 0);
  assert.equal(await panel.getByText("No stuck starts").count(), 1);
  await page.close();
});

void test("Home loads the list, reloads it, and keeps an open Release question through a reload and a disconnect", async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.clock.install();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/session-replacement-browser-harness.js`) as unknown as PanelHarnessModule;
    const fleet = await import(`${origin}/src/features/fleet/index.ts`) as unknown as { StuckStarts: unknown; StuckStartsProvider: unknown };
    let lists = 0;
    const client: StuckStartsClient = (command) => {
      const reply = { requestId: "request", nodeId: command.nodeId };
      if (command.type === "agent.spawn.release") {
        if (command.confirmed) return Promise.reject(new Error("Clear unconfirmed"));
        return Promise.resolve({ ...reply, type: "agent.spawn.release.result", startAttemptId: command.startAttemptId,
          outcome: "confirm", confirmationToken: "token", message: "Release this start?" });
      }
      lists += 1;
      return Promise.resolve({ ...reply, type: "agent.spawn.stuck.listed", starts: [
        { startAttemptId: "attempt", name: `director ${lists}` },
        { startAttemptId: "settled", name: "gone", settled: true, reason: "Terminal closed before the start was confirmed" },
      ] });
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = harness.createRoot(container);
    const render = (value: StuckStartsClient | undefined) => harness.act(() => root.render(harness.createElement(fleet.StuckStartsProvider,
      { value }, harness.createElement(fleet.StuckStarts, { machines: [{ machine: "member" }] }))));
    document.addEventListener("panel-connection", (event) => render((event as CustomEvent<boolean>).detail ? client : undefined));
    render(client);
  }, sharedWebTestServerUrl());
  const connect = (connected: boolean) => page.evaluate((next) => { document.dispatchEvent(new CustomEvent("panel-connection", { detail: next })); }, connected);
  const panel = page.getByRole("region", { name: "Stuck starts on member" });
  await panel.getByText("director 1").waitFor();
  const settled = panel.getByRole("listitem").filter({ hasText: "Terminal closed before the start was confirmed" });
  assert.equal(await settled.getByRole("button").count(), 0);
  assert.match(await settled.textContent() ?? "", / · ended/u);
  await panel.getByRole("button", { name: "Check pane" }).click();
  await panel.getByRole("button", { name: "Release", exact: true }).waitFor();
  await page.clock.runFor(30_000);
  await panel.getByText("director 2").waitFor();
  assert.equal(await panel.getByText("Release this start?").count(), 1);
  await connect(false);
  assert.equal(await panel.getByRole("button", { name: "Release", exact: true }).isDisabled(), true);
  await connect(true);
  await panel.getByText("director 3").waitFor();
  assert.equal(await panel.getByRole("button", { name: "Release", exact: true }).isEnabled(), true);
  await panel.getByRole("button", { name: "Release", exact: true }).click();
  await panel.getByRole("alert").waitFor();
  await page.clock.runFor(30_000);
  await panel.getByText("director 4").waitFor();
  assert.equal(await panel.getByRole("alert").textContent(), "Clear unconfirmed");
  await page.close();
});

void test("a list of ended starts only stays closed on Home", async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/session-replacement-browser-harness.js`) as unknown as PanelHarnessModule;
    const fleet = await import(`${origin}/src/features/fleet/index.ts`) as unknown as { StuckStarts: unknown; StuckStartsProvider: unknown };
    const client: StuckStartsClient = (command) => Promise.resolve({ requestId: "request", nodeId: command.nodeId,
      type: "agent.spawn.stuck.listed", starts: [{ startAttemptId: "settled", name: "gone", settled: true }] });
    const container = document.createElement("div");
    document.body.append(container);
    harness.act(() => harness.createRoot(container).render(harness.createElement(fleet.StuckStartsProvider,
      { value: client }, harness.createElement(fleet.StuckStarts, { machines: [{ machine: "member" }] }))));
  }, sharedWebTestServerUrl());
  await page.locator("li").filter({ hasText: "gone" }).waitFor({ state: "attached" });
  assert.equal(await page.locator("details").getAttribute("open"), null);
  await page.close();
});
