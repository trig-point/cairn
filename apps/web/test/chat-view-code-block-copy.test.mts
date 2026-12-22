import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { ReactNode } from "react";
import { chromium, type Browser } from "playwright";

import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

interface HarnessModules {
  readonly createElement: (type: unknown, props?: unknown, ...children: unknown[]) => ReactNode;
  readonly createRoot: (container: HTMLElement) => { render: (children: ReactNode) => void };
}

declare global {
  interface Window {
    packageCopies: string[];
  }
}

const ceiling = { timeout: WEB_TEST_HANG_CEILING_MS };
let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, ceiling);

after(async () => {
  await browser.close();
});

void test("the Chat View package's copy button copies its block and is styled by the app's style sheet", ceiling, async () => {
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async (origin) => {
      const { createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as unknown as HarnessModules;
      const { CodeBlockWithCopy } = await import(`${origin}/@id/@cairn/chat-view/CodeBlockCopy`) as typeof import("@cairn/chat-view/CodeBlockCopy");
      await import(`${origin}/src/styles.css`);
      window.packageCopies = [];
      Object.defineProperty(navigator, "clipboard", {
        configurable: true,
        value: { writeText: (copied: string): Promise<void> => (window.packageCopies.push(copied), Promise.resolve()) },
      });
      const container = document.createElement("div");
      document.body.append(container);
      createRoot(container).render(createElement(CodeBlockWithCopy, null, "ls -la\n"));
    }, sharedWebTestServerUrl());
    const button = page.getByRole("button", { name: "Copy" });
    // The package's transparent border overrides what the app's quiet button would draw.
    assert.equal(await button.evaluate((element) => getComputedStyle(element).borderTopColor), "rgba(0, 0, 0, 0)");
    await button.click();
    await page.waitForFunction(() => window.packageCopies.length > 0);
    assert.deepEqual(await page.evaluate(() => window.packageCopies), ["ls -la"]);
  } finally {
    await page.close();
  }
});
