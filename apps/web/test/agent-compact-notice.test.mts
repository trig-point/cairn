import assert from "node:assert/strict";
import test from "node:test";
import { chromium } from "playwright";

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
