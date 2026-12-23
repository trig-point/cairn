import assert from "node:assert/strict";
import test from "node:test";
import type { ComponentType, createElement as CreateElement } from "react";

import type { AgentSurfaceProps } from "../src/features/agent/components/AgentSurface.tsx";
import { NOTICE_VISIBLE_MS } from "../src/features/agent/stopControl.ts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { ceiling, resizeAndReadRange, withBrowser, type PageStoryHarnessModule } from "./layout-range-browser-helpers.mts";
import { mountPageStory, openTouchPage, TOUCH_TARGET_MINIMUM_PX } from "./support/touch-targets.mts";

void test("a touch drag across the 44 px resize handle changes the rail width without scrolling the page or selecting text", ceiling, async () => {
  await withBrowser(async (browser) => {
    const handle = ".fleet-rail__resize-handle";
    for (const [width, height] of [[884, 1104], [1104, 884], [840, 370], [768, 1024], [1280, 900]] as const) {
      const page = await openTouchPage(browser, { width, height });
      await mountPageStory(page, "/agents/session-ad-hoc-grep", "allLive");
      assert.equal(await page.locator(handle).isVisible(), true, `missing resize handle at ${width}x${height}`);
      const handleBox = await page.locator(handle).boundingBox();
      assert.ok(handleBox);
      assert.ok(handleBox.width >= TOUCH_TARGET_MINIMUM_PX && handleBox.height >= TOUCH_TARGET_MINIMUM_PX, JSON.stringify(handleBox));
      const before = Number(await page.locator(handle).getAttribute("data-rail-width"));
      const start = { x: handleBox.x + handleBox.width / 2, y: handleBox.y + handleBox.height / 2 };
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: [start] });
      for (const step of [20, 40, 60]) {
        await cdp.send("Input.dispatchTouchEvent", { type: "touchMove", touchPoints: [{ x: start.x - step, y: start.y + step / 4 }] });
      }
      await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
      await page.locator(`${handle}[data-rail-width="${before - 60}"]`).waitFor();
      const after = await page.evaluate(() => ({
        scrollX: window.scrollX,
        scrollY: window.scrollY,
        resizing: document.documentElement.classList.contains("cairn-rail-resizing"),
      }));
      assert.deepEqual(after, { scrollX: 0, scrollY: 0, resizing: false });
      assert.equal(await page.evaluate(() => window.getSelection()?.toString()), "");
      const stripX = handleBox.x + handleBox.width - 3;
      await page.mouse.move(stripX - 60, start.y);
      await page.mouse.down();
      await page.mouse.move(stripX, start.y);
      await page.mouse.up();
      await page.locator(`${handle}[data-rail-width="${before}"]`).waitFor();
      console.log(`${width}x${height}: ${handleBox.width}x${handleBox.height} CSS px, Fleet ${before} -> ${before - 60} touch -> ${before} mouse`);
      await page.context().close();
    }
  });
});

void test("a capped Fleet rail keeps its saved width until the divider moves", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await browser.newPage({ viewport: { width: 640, height: 915 } });
    const key = "cairn.rail.width";
    await page.addInitScript((storageKey) => localStorage.setItem(storageKey, "560"), key);
    await mountPageStory(page, "/agents/session-ad-hoc-grep", "allLive");
    const handle = page.getByRole("separator", { name: "Fleet rail width" });
    const box = await handle.boundingBox();
    assert.ok(box);
    const drag = async (delta: number): Promise<void> => {
      const startX = box.x + box.width / 2;
      const startY = box.y + box.height / 2;
      await page.mouse.move(startX, startY);
      await page.mouse.down();
      await page.mouse.move(startX + delta, startY);
      await page.mouse.up();
    };
    assert.equal(await handle.getAttribute("aria-valuenow"), "448");
    assert.deepEqual(await page.locator("main").evaluate((main) => [main.clientWidth, document.documentElement.scrollWidth]), [192, 640]);
    await drag(20);
    assert.equal(await page.evaluate((storageKey) => localStorage.getItem(storageKey), key), "560");
    await resizeAndReadRange(page, 1280);
    assert.equal(await handle.getAttribute("aria-valuenow"), "560");
    await resizeAndReadRange(page, 640);
    await drag(-20);
    assert.equal(await handle.getAttribute("aria-valuenow"), "428");
    assert.equal(await page.evaluate((storageKey) => localStorage.getItem(storageKey), key), "428");
  });
});


void test("the shell menu omits Architecture below 640 pixels", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await browser.newPage({ viewport: { width: 639, height: 915 } });
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(sharedWebTestServerUrl(), { waitUntil: "load" });
    await page.evaluate(async (origin) => {
      const { createRoot, createShellStory } = await import(`${origin}/sign-out-shell-browser-harness.js`) as {
        createRoot: typeof import("react-dom/client").createRoot;
        createShellStory: (mode: "none") => import("react").ReactNode;
      };
      createRoot(document.getElementById("root") ?? document.body).render(createShellStory("none"));
    }, sharedWebTestServerUrl());
    await page.getByRole("button", { name: "Menu" }).click();
    await page.getByRole("menuitem", { name: "Settings" }).waitFor();
    assert.equal(await page.getByRole("menuitem", { name: "Architecture" }).count(), 0);
  });
});

void test("on the inner screen notices show beside Kill without resizing the page, and Sent goes away while a failure stays", ceiling, async () => {
  await withBrowser(async (browser) => {
    for (const collapsed of [false, true]) {
      const page = await browser.newPage({ viewport: { width: 984, height: 1092 } });
      await page.clock.install();
      await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
      await page.addInitScript((value) => localStorage.setItem("cairn.agent.headerCollapsed", value), String(collapsed));
      await page.goto(sharedWebTestServerUrl() + "/", { waitUntil: "load" });
      const show = async (status: "none" | "seen" | "failed"): Promise<{ boxes: string; notice: string }> => {
        await page.evaluate(async ({ origin, nextStatus }) => {
          const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as PageStoryHarnessModule & { readonly createElement: typeof CreateElement };
          const { AgentSurface } = await import(`${origin}/src/features/agent/components/AgentSurface.tsx`) as { AgentSurface: ComponentType<AgentSurfaceProps> };
          const stories = await import(`${origin}/src/features/agent/components/AgentSurface.stories.tsx`) as { ChatEchoPendingSeenInPane: { args: AgentSurfaceProps } };
          await import(`${origin}/src/styles.css`);
          const { args } = stories.ChatEchoPendingSeenInPane;
          const sends = nextStatus === "none" ? [] : [{ ...args.sends![0]!, status: nextStatus, ...(nextStatus === "seen" ? { seenAt: new Date().toISOString() } : {}) }];
          const host = document.createElement("div");
          host.style.cssText = "height: 100vh";
          document.body.replaceChildren(host);
          await act(() => createRoot(host).render(createElement(AgentSurface, { ...args, sends })));
        }, { origin: sharedWebTestServerUrl(), nextStatus: status });
        return read();
      };
      const read = (): Promise<{ boxes: string; notice: string }> => page.evaluate(() => {
        const boxes = ["[data-agent-top-bar]", "[data-agent-frame-slot] [data-chat-view]"].map((selector) => {
          const { top, height } = document.querySelector(selector)!.getBoundingClientRect();
          return `${top} ${height}`;
        });
        return { boxes: boxes.join(", "), notice: document.querySelector("[data-agent-controls] [data-agent-notices]")!.textContent ?? "" };
      });
      const quiet = await show("none");
      assert.equal(quiet.notice, "");
      assert.deepEqual(await show("seen"), { ...quiet, notice: "Sent" });
      const arrow = page.getByRole("button", { name: `${collapsed ? "Expand" : "Collapse"} agent header` });
      const [bar, handle] = await Promise.all([page.locator("[data-agent-top-bar]").boundingBox(), arrow.boundingBox()]);
      assert.ok(bar && handle);
      assert.equal(handle.x, bar.x, "the arrow stays at the start of the header");
      const neighbour = collapsed ? arrow : page.locator("[data-agent-top-bar] button").filter({ hasText: "Kill" }).first();
      const [beside, sent] = await Promise.all([neighbour.boundingBox(), page.getByText("Sent", { exact: true }).boundingBox()]);
      assert.ok(beside && sent);
      assert.ok(sent.x >= beside.x + beside.width && sent.x < beside.x + beside.width + 24, JSON.stringify({ beside, sent }));
      assert.ok(sent.y >= beside.y && sent.y + sent.height <= beside.y + beside.height, JSON.stringify({ beside, sent }));
      await page.clock.runFor(NOTICE_VISIBLE_MS);
      assert.deepEqual(await read(), quiet);
      assert.deepEqual(await show("failed"), { ...quiet, notice: "Send failed" });
      await page.clock.runFor(NOTICE_VISIBLE_MS);
      assert.deepEqual(await read(), { ...quiet, notice: "Send failed" });
      await page.close();
    }
  });
});
