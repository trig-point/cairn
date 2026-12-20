import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import type { ReactNode } from "react";
import { chromium, type Browser, type Page } from "playwright";

import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

/**
 * Each test mounts one agent message through the real chat markdown renderer and replaces
 * navigator.clipboard.writeText with a recorder, so the copied text is read back exactly.
 */
interface HarnessModules {
  readonly act: (callback: () => void | Promise<void>) => Promise<void>;
  readonly createElement: (type: unknown, props?: unknown, ...children: unknown[]) => ReactNode;
  readonly createRoot: (container: HTMLElement) => { render: (children: ReactNode) => void; unmount: () => void };
}

interface CopyHarness {
  readonly written: string[];
  clickCopy(blockIndex: number): Promise<void>;
}

declare global {
  interface Window {
    copyHarness: CopyHarness;
  }
}

let browser: Browser;

before(async () => {
  browser = await chromium.launch({ headless: true });
}, { timeout: WEB_TEST_HANG_CEILING_MS });

after(async () => {
  await browser.close();
});

async function mountAgentMessage(text: string, clipboard: "works" | "refuses"): Promise<Page> {
  const page = await browser.newPage({ viewport: { width: 1000, height: 800 } });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async ({ origin, messageText, clipboardMode }) => {
    const harnessModule = await import(`${origin}/sign-out-shell-browser-harness.js`) as unknown as HarnessModules;
    const markdownModule = await import(`${origin}/src/features/chat/AgentMarkdown.tsx`) as typeof import("../src/features/chat/AgentMarkdown.tsx");
    await import(`${origin}/src/styles.css`);
    const { act, createElement, createRoot } = harnessModule;
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const written: string[] = [];
    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: (copied: string): Promise<void> => {
          if (clipboardMode === "refuses") {
            return Promise.reject(new DOMException("Write permission denied.", "NotAllowedError"));
          }
          written.push(copied);
          return Promise.resolve();
        },
      },
    });
    const container = document.createElement("div");
    document.body.append(container);
    const root = createRoot(container);
    await act(() => root.render(createElement("div", { "data-test-message": "agent" }, createElement(markdownModule.AgentMarkdown, { text: messageText }))));
    window.copyHarness = {
      written,
      async clickCopy(blockIndex) {
        const buttons = document.querySelectorAll<HTMLButtonElement>("[data-chat-code-copy]");
        await act(async () => {
          buttons[blockIndex]?.click();
          await Promise.resolve();
        });
      },
    };
  }, { origin: sharedWebTestServerUrl(), messageText: text, clipboardMode: clipboard });
  return page;
}

const FOUR_BLOCKS = [
  "Run these:",
  "",
  "```",
  "pnpm install --frozen-lockfile",
  "```",
  "",
  "```sh",
  "cd /tmp/work",
  "ls -la",
  "git status",
  "```",
  "",
  "```yaml",
  "  indented: two",
  "    deeper: four",
  "```",
  "",
  "````md",
  "Use `pnpm test` here:",
  "```",
  "echo inner",
  "```",
  "````",
].join("\n");

// Written out by hand, never derived from the renderer: what a paste should produce.
const EXPECTED_COPIES = [
  "pnpm install --frozen-lockfile",
  "cd /tmp/work\nls -la\ngit status",
  "  indented: two\n    deeper: four",
  "Use `pnpm test` here:\n```\necho inner\n```",
];

void test("every fenced block has a Copy button that writes exactly the block's text", async () => {
  const page = await mountAgentMessage(FOUR_BLOCKS, "works");
  try {
    const buttons = await page.evaluate(() => Array.from(document.querySelectorAll<HTMLButtonElement>("[data-chat-code-copy]"), (button) => ({
      label: button.getAttribute("aria-label"),
      type: button.type,
      insideBlock: button.closest("[data-chat-code-block]")?.querySelector("pre") !== null,
    })));
    assert.deepEqual(buttons, EXPECTED_COPIES.map(() => ({ label: "Copy", type: "button", insideBlock: true })));
    for (const [blockIndex] of EXPECTED_COPIES.entries()) {
      await page.evaluate((index) => window.copyHarness.clickCopy(index), blockIndex);
    }
    assert.deepEqual(await page.evaluate(() => window.copyHarness.written), EXPECTED_COPIES);
  } finally {
    await page.close();
  }
});
