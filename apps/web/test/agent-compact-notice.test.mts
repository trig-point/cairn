import assert from "node:assert/strict";
import test from "node:test";
import { chromium, type JSHandle, type Locator, type Page } from "playwright";

import type { CompactNoticeStory } from "./agent-compact-notice-harness.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

void test("Compact's notice still shows when session commands go away between the send and its answer", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const story = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/agent-compact-notice-harness.mts`) as typeof import("./agent-compact-notice-harness.mts");
      return harness.mountCompactNotice();
    }, sharedWebTestServerUrl());
    const button = page.getByRole("button", { name: "Compact" });
    await button.click();
    await story.evaluate((mounted) => mounted.read());
    await story.evaluate((mounted) => mounted.withdraw());
    await story.evaluate((mounted) => mounted.loseAnswer());
    await page.getByText("Compact delivery unknown").waitFor();
    assert.equal(await button.isDisabled(), true);
  } finally {
    await browser.close();
  }
});

void test("New conversation sends /clear only after its confirmation", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const story = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/agent-compact-notice-harness.mts`) as typeof import("./agent-compact-notice-harness.mts");
      return harness.mountCompactNotice();
    }, sharedWebTestServerUrl());
    const button = page.getByRole("button", { name: "New conversation" });
    const dialog = page.getByRole("alertdialog", { name: "New conversation confirmation" });
    await button.click();
    await dialog.getByRole("button", { name: "Cancel" }).click();
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), []);
    await button.click();
    await dialog.getByRole("button", { name: "Start" }).click();
    await page.getByText("Starting", { exact: true }).waitFor();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["/clear"]);
    assert.equal(await button.isDisabled(), true);
  } finally {
    await browser.close();
  }
});

void test("picking a model sends it for this session and shows why it was refused", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const story = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/agent-compact-notice-harness.mts`) as typeof import("./agent-compact-notice-harness.mts");
      return harness.mountCompactNotice();
    }, sharedWebTestServerUrl());
    await page.getByRole("combobox", { name: "Model" }).selectOption("opus");
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["/session-model opus"]);
    await page.getByText("Changing model", { exact: true }).waitFor();
    await story.evaluate((mounted) => mounted.refuse("Not in the model menu"));
    await page.getByText("Not in the model menu", { exact: true }).waitFor();
  } finally {
    await browser.close();
  }
});

/** The header's commands on an idle Claude agent, with a clock the test can step. */
async function withCommands(body: (parts: {
  page: Page; story: JSHandle<CompactNoticeStory>; button: Locator; dialog: Locator; start: Locator; cancel: Locator; rowFocused: () => Promise<unknown>;
}) => Promise<void>): Promise<void> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.clock.install();
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const story = await page.evaluateHandle(async (origin) => {
      const harness = await import(`${origin}/test/agent-compact-notice-harness.mts`) as typeof import("./agent-compact-notice-harness.mts");
      return harness.mountCompactNotice();
    }, sharedWebTestServerUrl());
    const button = page.getByRole("button", { name: "New conversation" });
    const dialog = page.getByRole("alertdialog", { name: "New conversation confirmation" });
    await body({
      page, story, button, dialog,
      start: dialog.getByRole("button", { name: "Start" }),
      cancel: dialog.getByRole("button", { name: "Cancel" }),
      rowFocused: () => page.waitForFunction(() => document.activeElement?.getAttribute("tabindex") === "-1"
        && document.activeElement.textContent?.includes("New conversation") === true),
    });
  } finally {
    await browser.close();
  }
}

void test("The New conversation question does not come back with the commands", async () => {
  await withCommands(async ({ story, button, dialog }) => {
    await button.click();
    await dialog.waitFor();
    await story.evaluate((mounted) => mounted.withdraw());
    await dialog.waitFor({ state: "detached" });
    await story.evaluate((mounted) => mounted.offer());
    await button.waitFor();
    assert.equal(await dialog.count(), 0);
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), []);
  });
});

void test("Start is off while the agent works or asks, and the question stays", async () => {
  await withCommands(async ({ story, button, dialog, start }) => {
    await button.click();
    for (const busy of ["work", "ask"] as const) {
      await story.evaluate((mounted, name) => mounted[name](), busy);
      assert.equal(await start.isDisabled(), true, busy);
      await story.evaluate((mounted) => mounted.rest());
      assert.equal(await start.isEnabled(), true, busy);
    }
    assert.equal(await dialog.count(), 1);
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), []);
  });
});

void test("Another session ends the New conversation question and its wait", async () => {
  await withCommands(async ({ page, story, button, dialog, start }) => {
    await button.click();
    await dialog.waitFor();
    await story.evaluate((mounted) => mounted.nextSession());
    await dialog.waitFor({ state: "detached" });
    await button.click();
    await start.click();
    await story.evaluate((mounted) => mounted.deliver());
    await page.getByText("Starting", { exact: true }).waitFor();
    await story.evaluate((mounted) => mounted.nextSession());
    await page.getByText("Starting", { exact: true }).waitFor({ state: "detached" });
    await page.clock.runFor(10_000);
    assert.equal(await page.getByText("New conversation not confirmed").count(), 0);
    assert.equal(await button.isEnabled(), true);
  });
});

void test("The focus lands on the button row when New conversation cannot take it", async () => {
  await withCommands(async ({ page, story, button, dialog, start, cancel, rowFocused }) => {
    await button.click();
    await cancel.click();
    await dialog.waitFor({ state: "detached" });
    await page.waitForFunction(() => document.activeElement?.textContent === "New conversation");
    await button.click();
    await story.evaluate((mounted) => mounted.work());
    await cancel.click();
    await rowFocused();
    await story.evaluate((mounted) => mounted.rest());
    await button.click();
    await start.click();
    await rowFocused();
    assert.deepEqual(await story.evaluate((mounted) => mounted.sent()), ["/clear"]);
  });
});
