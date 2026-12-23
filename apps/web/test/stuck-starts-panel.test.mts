import assert from "node:assert/strict";
import test from "node:test";
import { chromium, type Browser, type Page } from "playwright";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import type { StuckStartsClient } from "../src/shared/fleet/stuck-starts.ts";

interface MountHarnessModule {
  readonly act: (callback: () => void) => void;
  readonly createElement: (component: unknown, props: unknown, ...children: unknown[]) => unknown;
  readonly createRoot: (container: Element) => { render(element: unknown): void };
  readonly StuckStarts: unknown;
  readonly StuckStartsProvider: unknown;
}

const HELD = "Launch slot is still held";

/** One stuck start; each confirmed release answers with the next queued message, and Refresh then lists nothing. */
async function mountPanel(browser: Browser, releaseMessages: readonly (string | null)[]): Promise<Page> {
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async ({ harnessOrigin, releaseMessages }) => {
    const harness = await import(`${harnessOrigin}/stuck-starts-browser-harness.js`) as unknown as MountHarnessModule;
    const queued = [...releaseMessages];
    let listed = false;
    const answer = (command: Parameters<StuckStartsClient>[0]): Awaited<ReturnType<StuckStartsClient>> => {
      const reply = { requestId: "request", nodeId: command.nodeId };
      if (command.type === "agent.spawn.stuck.list") {
        const starts = listed ? [] : [{ startAttemptId: "attempt", name: "director" }];
        listed = true;
        return { ...reply, type: "agent.spawn.stuck.listed", starts };
      }
      const result = { ...reply, type: "agent.spawn.release.result" as const, startAttemptId: command.startAttemptId };
      if (!command.confirmed) return { ...result, outcome: "confirm", confirmationToken: "token", message: "Release this start?" };
      const message = queued.shift();
      return { ...result, outcome: "operator-release", ...(message == null ? {} : { message }) };
    };
    const request: StuckStartsClient = (command) => Promise.resolve(answer(command));
    const container = document.createElement("div");
    document.body.append(container);
    harness.act(() => harness.createRoot(container).render(harness.createElement(harness.StuckStartsProvider, { value: request },
      harness.createElement(harness.StuckStarts, { machines: [{ machine: "orbit" }] }))));
  }, { harnessOrigin: sharedWebTestServerUrl(), releaseMessages });
  await page.getByText("Stuck starts", { exact: true }).click();
  await page.getByRole("button", { name: "Check starts" }).click();
  return page;
}

async function release(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Check pane" }).click();
  await page.getByRole("button", { name: "Release", exact: true }).click();
  await page.getByRole("button", { name: "Release", exact: true }).waitFor({ state: "detached" });
}

void test("a release that keeps the slot held leaves the row with its message, through a Refresh", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await mountPanel(browser, [HELD]);
    await release(page);
    const row = page.getByRole("listitem").filter({ hasText: "director" });
    assert.equal(await row.count(), 1);
    assert.equal(await row.getByText(HELD).count(), 1);

    await page.getByRole("button", { name: "Refresh" }).click();
    await page.getByRole("status").filter({ hasText: "Checking start" }).waitFor({ state: "detached" });
    assert.equal(await row.getByText(HELD).count(), 1);
    assert.equal(await page.getByText("No stuck starts").count(), 0);
  } finally {
    await browser.close();
  }
});

void test("a later release that frees a held slot removes the row", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await mountPanel(browser, [HELD, null]);
    await release(page);
    assert.equal(await page.getByRole("listitem").count(), 1);
    await release(page);
    assert.equal(await page.getByRole("listitem").count(), 0);
    assert.equal(await page.getByText("No stuck starts").count(), 1);
  } finally {
    await browser.close();
  }
});
