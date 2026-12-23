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
  await page.getByText("Stuck starts", { exact: true }).first().click();
  const panel = page.getByRole("region", { name: /^Stuck starts on / }).first();
  await panel.getByRole("button", { name: "Check starts" }).click();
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
