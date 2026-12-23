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
    const markdownModule = await import(`${origin}/@id/@cairn/chat-view/AgentMarkdown`) as typeof import("@cairn/chat-view/AgentMarkdown");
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

// The full row between the half rows makes one unbroken bar, if and only if the three rows touch.
// Wide enough to overflow a phone.
const HALF_BLOCK_ROWS = ["▄", "█", "▀"].map((glyph) => glyph.repeat(120));

/** Ink pixels down one column through the second character of the block: their count, and the height they span. */
async function inkColumn(page: Page): Promise<{ readonly ink: number; readonly span: number }> {
  const pre = page.locator("[data-chat-code-block] pre");
  const sampleX = await pre.evaluate((element) => {
    const range = document.createRange();
    range.setStart(element.querySelector("code")!.firstChild!, 1);
    range.setEnd(element.querySelector("code")!.firstChild!, 2);
    const glyph = range.getBoundingClientRect();
    return (glyph.left + glyph.width / 2 - element.getBoundingClientRect().left) / element.getBoundingClientRect().width;
  });
  const png = (await pre.screenshot()).toString("base64");
  return page.evaluate(async ({ image, across }) => {
    const bitmap = await createImageBitmap(await (await fetch(`data:image/png;base64,${image}`)).blob());
    const context = new OffscreenCanvas(bitmap.width, bitmap.height).getContext("2d")!;
    context.drawImage(bitmap, 0, 0);
    const column = context.getImageData(Math.floor(bitmap.width * across), 0, 1, bitmap.height).data;
    const brightness = (row: number): number => column[row * 4]! + column[row * 4 + 1]! + column[row * 4 + 2]!;
    const inked = Array.from({ length: bitmap.height }, (_, row) => row).filter((row) => Math.abs(brightness(row) - brightness(0)) > 200);
    return { ink: inked.length, span: inked.length === 0 ? 0 : inked.at(-1)! - inked[0]! + 1 };
  }, { image: png, across: sampleX });
}

void test("rows of half blocks in a code block touch each other at every zoom and on a phone", async () => {
  const drawing = HALF_BLOCK_ROWS.join("\n");
  const page = await mountAgentMessage(["```", drawing, "```"].join("\n"), "works");
  try {
    const session = await page.context().newCDPSession(page);
    // 667 CSS pixels at scale 1.5 is what a 1000 pixel window shows at 150 percent zoom.
    for (const [width, deviceScaleFactor] of [[1000, 1], [667, 1.5], [390, 3]] as const) {
      await session.send("Emulation.setDeviceMetricsOverride", { width, height: 800, deviceScaleFactor, mobile: false });
      const column = await inkColumn(page);
      assert.ok(column.ink > 20 * deviceScaleFactor, `three rows are drawn at width ${width}: ${JSON.stringify(column)}`);
      assert.equal(column.ink, column.span, `no gap between the rows at width ${width}`);
    }
    const scrolls = await page.locator("[data-chat-code-block] pre").evaluate((element) => element.scrollWidth > element.clientWidth);
    assert.equal(scrolls, true, "a wide drawing scrolls sideways on a phone");
    await page.evaluate(() => window.copyHarness.clickCopy(0));
    assert.deepEqual(await page.evaluate(() => window.copyHarness.written), [drawing]);
  } finally {
    await page.close();
  }
});

void test("a code block with progress bars but no block drawing keeps its line height", async () => {
  const blocks = [
    ["pnpm install", "[████████░░░░] 66%", "done"],
    // Two bare bars are still output, not a drawing.
    ["████████░░░░", "██████░░░░░░"],
  ];
  const page = await mountAgentMessage(blocks.map((lines) => ["```", ...lines, "```"].join("\n")).join("\n\n"), "works");
  try {
    const styles = await page.evaluate(() => Array.from(document.querySelectorAll("[data-chat-code-block] pre"), (pre) => {
      const { fontSize, lineHeight } = getComputedStyle(pre);
      return { fontSize, lineHeight };
    }));
    assert.deepEqual(styles, blocks.map(() => ({ fontSize: "13px", lineHeight: "18.85px" })));
  } finally {
    await page.close();
  }
});
