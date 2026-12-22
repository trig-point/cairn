import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";
import { CAIRN_SOURCE_REPOSITORY, GITHUB_WEB_ORIGIN } from "@cairn/contract/config-values";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const screenshotDirectory = process.env.CAIRN_ARCHITECTURE_SCREENSHOT_DIR;
let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
});

async function mount(page: Page): Promise<void> {
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/test/support/architecture-browser-harness.mts`) as typeof import("./support/architecture-browser-harness.mts");
    harness.mountArchitecture(document.getElementById("root") ?? document.body);
  }, sharedWebTestServerUrl());
}

const node = (page: Page, id: string) => page.locator(`.react-flow__node[data-id="${id}"]`);
const search = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);

async function capture(page: Page, name: string): Promise<void> {
  if (screenshotDirectory === undefined || screenshotDirectory === "") return;
  await mkdir(screenshotDirectory, { recursive: true });
  await page.screenshot({ path: join(screenshotDirectory, `${name}.png`) });
}

void test("the page opens Cairn and then the sidecar, selects a part, and restores the view after a reload", async () => {
  const context = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await context.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/architecture`, { waitUntil: "load" });
    await mount(page);
    const details = page.getByRole("complementary", { name: "Details" });
    await node(page, "cairn").waitFor();
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Cairn");
    await capture(page, "system-level");

    await node(page, "cairn").click();
    await node(page, "sidecar").waitFor();
    assert.deepEqual(search(page), { level: "cairn" });
    await node(page, "sidecar").click();
    await node(page, "sidecar-web-server").waitFor();
    assert.deepEqual(search(page), { level: "sidecar" });
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Sidecar");
    await capture(page, "sidecar-parts");

    await node(page, "sidecar-web-server").click();
    await page.waitForURL((url) => url.searchParams.get("box") === "sidecar-web-server");
    await details.getByRole("heading", { level: 2, name: "Web server" }).waitFor();
    const outLinks = await details.getByRole("region", { name: "Out" }).getByRole("link").evaluateAll((links) => links.map((link) => link.getAttribute("href")));
    const onMain = (path: string) => `${GITHUB_WEB_ORIGIN}/${CAIRN_SOURCE_REPOSITORY}/blob/main/${path}`;
    assert.deepEqual(outLinks, [onMain("packages/sidecar/src/auth.ts"), onMain("packages/sidecar/src/sidecar.ts")]);
    await capture(page, "part-details");

    await page.reload({ waitUntil: "load" });
    await mount(page);
    await node(page, "sidecar-web-server").waitFor();
    assert.deepEqual(search(page), { level: "sidecar", box: "sidecar-web-server" });
    assert.equal(await details.getByRole("heading", { level: 2 }).textContent(), "Web server");
    assert.equal(await page.getByRole("navigation", { name: "Levels" }).locator('[aria-current="page"]').textContent(), "Sidecar");
  } finally {
    await context.close();
  }
});


void test("the Architecture URL asks for a larger screen below 640 pixels", async () => {
  const page = await browser.newPage({ viewport: { width: 639, height: 900 } });
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/architecture`, { waitUntil: "load" });
    await mount(page);
    const mainText = await page.getByRole("main").textContent({ timeout: WEB_TEST_HANG_CEILING_MS });
    assert.ok(mainText === "Open this page on a larger screen.", "Expected only the larger-screen line");
  } finally {
    await page.context().close();
  }
});
