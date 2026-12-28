import assert from "node:assert/strict";
import test from "node:test";
import type { ReactNode } from "react";
import { chromium } from "playwright";

import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

interface HarnessModules {
  readonly act: (callback: () => void | Promise<void>) => Promise<void>;
  readonly createElement: (type: unknown, props?: unknown, ...children: unknown[]) => ReactNode;
  readonly createRoot: (container: HTMLElement) => { render: (children: ReactNode) => void };
}

/** Draws the real chat once, answering its first read with `outcome`, and returns what it shows. */
async function drawn(outcome: unknown): Promise<{ text: string; buttons: number }> {
  const browser = await chromium.launch({ headless: true });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    return await page.evaluate(async ({ origin, outcome }) => {
      const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as unknown as HarnessModules;
      const chat = await import(`${origin}/src/features/chat/AgentChat.tsx`) as typeof import("../src/features/chat/AgentChat.tsx");
      const transport = await import(`${origin}/src/features/chat/transport.ts`) as typeof import("../src/features/chat/transport.ts");
      await import(`${origin}/src/styles.css`);
      (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
      const host = document.createElement("div");
      host.style.cssText = "display: flex; flex-direction: column; height: 800px";
      document.body.replaceChildren(host);
      const value = {
        store: new transport.ChatTranscriptStore(),
        readTranscript: (_request: unknown, settle: (answer: never) => void) => {
          queueMicrotask(() => settle(outcome as never));
          return "read-1";
        },
      } as unknown as import("../src/features/chat/transport.ts").ChatTranscriptTransport;
      await act(() => {
        createRoot(host).render(createElement(transport.ChatTranscriptProvider, { value }, createElement(chat.AgentChat, {
          active: true, paneId: "pane", sessionId: "session-a", toolCalls: true, agentName: "agent", bare: true,
          nodeId: "orbit", vendor: "muse", fullOutput: { kind: "available" }, onShowToolCalls: () => undefined,
        })));
      });
      await act(() => {
        for (const row of host.querySelectorAll<HTMLElement>("[aria-expanded=false]")) row.click();
      });
      return { text: host.innerText, buttons: host.querySelectorAll("[data-chat-full-output]").length };
    }, { origin: sharedWebTestServerUrl(), outcome });
  } finally {
    await browser.close();
  }
}

const tool = (itemId: string, noFullOutput: boolean) => ({
  kind: "tool", itemId, revision: 1, recordedAt: null, toolName: "bash", inputSummary: "seq 1 2", text: "1", abandoned: false,
  clip: { clipped: true, shownBytes: 1, totalBytes: 9 }, ...(noFullOutput ? { noFullOutput: true } : {}),
});

void test("a clipped call offers full output only where its reader can read it", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const { buttons } = await drawn({ kind: "page", items: [tool("with", false), tool("without", true)], cursor: "c", reachedEnd: true });
  assert.equal(buttons, 1);
});

void test("a Muse conversation that cannot be read says so in a few words", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const { text } = await drawn({ kind: "refused", code: "transcript-refused", message: "refused", transcriptRefusal: "reader-unavailable" });
  assert.match(text, /Muse can.t be read right now/u);
});
