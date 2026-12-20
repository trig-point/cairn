#!/usr/bin/env node
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import type { Page } from "playwright";
import { test } from "../support/fixtures.mts";

test.use({ webBuildDirectory: fileURLToPath(new URL("../../../apps/web/dist", import.meta.url)) });

async function shellModule(page: Page, url: string): Promise<string> {
  const response = await page.request.get(url, { maxRedirects: 0 });
  assert.equal(response.status(), 200, `${url} must serve the app shell`);
  assert.match(response.headers()["content-type"] ?? "", /^text\/html\b/u, `${url} must serve HTML`);
  await page.setContent(await response.text());
  const modules = await page.locator('script[type="module"][src]').evaluateAll((scripts) => scripts.map((script) => script.getAttribute("src")));
  assert.equal(modules.length, 1, `${url} must carry one module script`);
  return modules[0]!;
}

void test("journey 13: deep links serve the same app shell and a missing asset is a 404 @smoke", async ({ harness, page }) => {
  // The sidecar serves the built app on its browser port, the same server a deployed origin reaches.
  const origin = harness.plane!.address.replace(/^ws:/u, "http:");
  const member = harness.plane!.members[0]!;
  const root = await shellModule(page, `${origin}/`);
  assert.equal(await shellModule(page, `${origin}/agents/on/${member}/journey-spa-check`), root);
  assert.equal(await shellModule(page, `${origin}/corpus/inbox`), root);
  const module = await page.request.get(new URL(root, origin).href);
  assert.equal(module.status(), 200, `${root} must be served`);
  assert.match(module.headers()["content-type"] ?? "", /javascript/u);
  const missing = await page.request.get(`${origin}/assets/journey-missing-asset.js`, { maxRedirects: 0 });
  assert.equal(missing.status(), 404);
  assert.doesNotMatch(missing.headers()["content-type"] ?? "", /^text\/html\b/u, "a missing asset must not fall back to the app shell");
});
