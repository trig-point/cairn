import assert from "node:assert/strict";
import test from "node:test";
import type { Browser, FileChooser, Locator, Page } from "playwright";
import type { ComponentType, createElement as CreateElement } from "react";

import type { AgentSurfaceProps } from "../src/features/agent/components/AgentSurface.tsx";
import { NOTICE_VISIBLE_MS } from "../src/features/agent/stopControl.ts";
import { LAST_OUTPUT_READ_FLOOR_MS, LAST_OUTPUT_REFRESH_MS } from "../src/features/fleet/lastOutput.ts";
import type { StuckStartsClient } from "../src/shared/fleet/stuck-starts.ts";
import { dashboardStorySnapshot } from "../src/features/fleet/dashboard/dashboardStoryFleet.ts";
import { LAYOUT_VIEWPORTS } from "./support/layout-viewports.mts";
import { closeDashboardPage, openDashboardPage } from "./support/fleet-dashboard-page.mts";
import { agentItem, page as transcriptPage, toolItem } from "./support/transcript-test-support.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { ceiling, resizeAndReadRange, withBrowser, type PageStoryHarnessModule } from "./layout-range-browser-helpers.mts";
import { mountPageStory, openTouchPage, TOUCH_TARGET_MINIMUM_PX } from "./support/touch-targets.mts";

void test("home keeps its rows and a two-page output read through a rerender and browser drop", ceiling, async () => {
  await withBrowser(async (browser) => {
    const original = dashboardStorySnapshot();
    const agents = original.agents.filter((agent) => ["claude-cairn-orch", "cairn-web-cai-2566"].includes(agent.name)).map((agent) => agent.name === "claude-cairn-orch"
      ? { ...agent, assignment: "working" as const, occurrenceId: "working-one" }
      : { ...agent, assignment: "question" as const, questionId: "question-one", occurrenceId: "question-one" });
    const snapshot = { ...original, agents, feeds: original.feeds.filter((feed) => feed.machine === "mac") };
    for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }]) {
      const transcript = { sessionId: "session-claude-cairn-orch", page: transcriptPage([toolItem()], false, "older"), nextPage: transcriptPage([agentItem("Dispatched cairn-web-cai-2565; watching its status file.")]) };
      const page = await openDashboardPage(browser, viewport, { route: "/", snapshot, wire: "fleet", transcript });
      await page.clock.runFor(50);
      assert.deepEqual(await page.evaluate(() => window.storyTranscriptCursors?.()), [null]);
      await page.evaluate(() => window.storyFleet!.receive({ type: "agent.feed.status", nodeId: "mac", status: "feed-available", actionCapabilities: ["transcript.read"], machineName: "Updated" }));
      await page.clock.runFor(LAST_OUTPUT_READ_FLOOR_MS);
      assert.deepEqual(await page.evaluate(() => window.storyTranscriptCursors?.()), [null, "older"]);
      await page.clock.resume();
      await page.evaluate(() => document.documentElement.style.setProperty("--cairn-titlebar-inset-right", "96px"));
      const output = page.getByText("Dispatched cairn-web-cai-2565; watching its status file.");
      await output.waitFor();
      const item = page.locator(".needs-you-strip__item"); await item.waitFor();
      const rows = page.locator('[data-overview-head], [data-overview-lane], [data-agent-id]');
      const positions = () => rows.evaluateAll((elements) => elements.map((element) => {
        const box = element.getBoundingClientRect(); return [box.x, box.y, box.width, box.height];
      }));
      const beforeRows = await positions(); assert.equal(beforeRows.length, 2);
      const reads = await page.evaluate(() => window.storyTranscriptReads?.());
      await page.evaluate(async () => window.storyFleet?.disconnect());
      assert.equal(await output.isVisible(), true);
      assert.equal(await item.getAttribute("data-stale"), "false");
      await page.clock.runFor(5_000);
      const notice = await page.locator(".cairn-transport-notice").boundingBox();
      assert.ok(notice !== null && notice.x + notice.width <= viewport.width - 96);
      const covered = await page.locator("button, input, textarea, select, a, [role=button]").evaluateAll((controls) => {
        const noticeBox = document.querySelector(".cairn-transport-notice")!.getBoundingClientRect();
        return controls.filter((control) => { const box = control.getBoundingClientRect(); return box.width > 0 && box.height > 0 && box.left < noticeBox.right && box.right > noticeBox.left && box.top < noticeBox.bottom && box.bottom > noticeBox.top; }).map((control) => control.getAttribute("aria-label") ?? control.textContent);
      });
      assert.deepEqual(covered, []);
      assert.equal(await output.isVisible(), true);
      assert.equal(await item.getAttribute("data-stale"), "true");
      assert.equal((await item.textContent())?.includes("as of unavailable"), false);
      assert.deepEqual(await positions(), beforeRows);
      await page.clock.runFor(LAST_OUTPUT_REFRESH_MS);
      assert.equal(await page.evaluate(() => window.storyTranscriptReads?.()), reads);
      await page.evaluate(async () => window.storyFleet?.reconnect());
      assert.equal(await page.evaluate(() => window.storyTranscriptReads?.()), reads);
      assert.deepEqual(await positions(), beforeRows);
      await closeDashboardPage(page);
    }
  });
});

void test("the agent page keeps its look through a drop and refuses presses", ceiling, async () => {
  await withBrowser(async (browser) => {
    const original = dashboardStorySnapshot();
    const agents = original.agents.filter((agent) => ["claude-cairn-orch", "cairn-web-cai-2565"].includes(agent.name)).map((agent) => agent.name === "claude-cairn-orch"
      ? { ...agent, assignment: "working" as const, occurrenceId: "occurrence-working-one" }
      : agent);
    const snapshot = {
      ...original, agents,
      feeds: original.feeds.filter((feed) => ["mac", "jetliner"].includes(feed.machine))
        .map((feed) => feed.machine === "mac" ? { ...feed, guardedStop: true, clearLine: true } : feed),
    };
    const transcript = { sessionId: "session-claude-cairn-orch", page: transcriptPage([toolItem()], false, "older"), nextPage: transcriptPage([agentItem("Working on the drop.")]) };
    for (const [viewport, context] of [
      [{ width: 1280, height: 900 }, {}],
      [{ width: 390, height: 844 }, { hasTouch: true, isMobile: true }],
    ] as const) {
      const page = await openDashboardPage(browser, viewport, {
        route: "/agents/session-claude-cairn-orch", snapshot, wire: "fleet", transcript, context, sessionCommands: true,
        heldLeases: [{ nodeId: "mac", sessionId: "session-claude-cairn-orch", ownerId: "story-operator" }],
      });
      await page.clock.runFor(50);
      await page.clock.resume();
      const composer = page.locator("[data-composer-slot] textarea").first();
      await composer.waitFor();
      assert.equal(await composer.isEnabled(), true);
      const visibleStops = (): Promise<{ text: string; box: number[]; disabled: boolean }[]> => page.locator('button[data-walk="agent-stop"]').evaluateAll((elements) => elements.flatMap((element) => {
        const rect = element.getBoundingClientRect();
        return rect.width > 0 ? [{ text: element.textContent?.trim() ?? "", box: [rect.x, rect.y, rect.width, rect.height], disabled: (element as HTMLButtonElement).disabled }] : [];
      }));
      const stateOf = async (locator: Locator): Promise<{ box: number[] | null; disabled: boolean }> => locator.first().evaluate((element) => {
        const rect = element.getBoundingClientRect();
        return { box: rect.width > 0 ? [rect.x, rect.y, rect.width, rect.height] : null, disabled: (element as HTMLButtonElement).disabled };
      });
      const model = page.locator('select[aria-label="Model"]');
      const newConversation = page.locator("button", { hasText: "New conversation" });
      const kill = page.locator('[data-walk="agent-kill"]');
      const chatStopsBefore = await visibleStops();
      assert.deepEqual(chatStopsBefore.map((stop) => [stop.text, stop.disabled]), [["stop", false]]);
      // A working agent's Model and New conversation are off already; the drop must not move them.
      const modelBefore = await stateOf(model);
      assert.equal(modelBefore.disabled, true);
      const newConversationBefore = await stateOf(newConversation);
      assert.equal(newConversationBefore.disabled, true);
      const killBefore = await stateOf(kill);
      const lookOf = (locator: Locator): Promise<{ opacity: string; visibility: string; disabled: boolean }> => locator.first().evaluate((element) => {
        const style = getComputedStyle(element);
        return { opacity: style.opacity, visibility: style.visibility, disabled: (element as HTMLButtonElement).disabled };
      });
      const stopLookBefore = await lookOf(page.locator('[data-composer-slot] button[data-walk="agent-stop"]'));
      const killLookBefore = await lookOf(kill);
      const inertOf = (locator: Locator): Promise<boolean> => locator.evaluate((element) => {
        let node: Element | null = element;
        while (node !== null) {
          if ((node as HTMLElement).inert === true) return true;
          node = node.parentElement;
        }
        return false;
      });
      assert.equal(await page.locator("[data-terminal-key-row]").count(), 0);
      await page.locator('[data-view-tab="terminal"]').click();
      const headerStopsBefore = await visibleStops();
      assert.deepEqual(headerStopsBefore.map((stop) => [stop.text, stop.disabled]), [["Stop", false]]);
      await page.locator('[data-view-tab="chat"]').click();
      await page.evaluate(async () => window.storyFleet?.disconnect());
      // The first five seconds must look unchanged; only presses refuse, and they say why.
      assert.deepEqual(await visibleStops(), chatStopsBefore);
      assert.equal(await composer.isEnabled(), true);
      assert.deepEqual(await stateOf(model), modelBefore);
      assert.deepEqual(await stateOf(newConversation), newConversationBefore);
      assert.deepEqual(await stateOf(kill), killBefore);
      assert.deepEqual(await lookOf(page.locator('[data-composer-slot] button[data-walk="agent-stop"]')), stopLookBefore);
      assert.deepEqual(await lookOf(kill), killLookBefore);
      assert.equal(await inertOf(kill), false);
      await composer.fill("hello drop");
      await page.locator('[data-composer-slot] button[data-walk="agent-stop"]').click();
      await page.getByText(/Keystroke refused/).waitFor();
      assert.equal(await composer.inputValue(), "hello drop");
      await page.getByRole("button", { name: "Send" }).click();
      await page.getByText("Keyboard disconnected").first().waitFor();
      assert.equal(await composer.inputValue(), "hello drop");
      assert.equal(await page.locator("[data-terminal-key-row]").count(), 0);
      await page.locator('[data-view-tab="terminal"]').click();
      assert.deepEqual(await visibleStops(), headerStopsBefore);
      await page.locator('[data-view-tab="chat"]').click();
      await page.clock.runFor(5_000);
      await page.locator(".cairn-transport-notice").waitFor();
      const stripItem = page.locator(".needs-you-strip__item").first();
      if (await stripItem.count() > 0) assert.equal(await stripItem.getAttribute("data-stale"), "true");
      assert.deepEqual((await visibleStops()).map((stop) => stop.box), chatStopsBefore.map((stop) => stop.box));
      assert.equal(await composer.isDisabled(), true);
      assert.deepEqual((await visibleStops()).map((stop) => stop.disabled), [true]);
      assert.equal(await inertOf(kill), true);
      assert.equal((await lookOf(kill)).visibility, "hidden");
      await closeDashboardPage(page);
    }
    // An idle agent's Model and New conversation start enabled, so the drop can be seen to leave them alone.
    const idleSnapshot = {
      ...snapshot,
      agents: agents.map((agent) => agent.name === "claude-cairn-orch" ? { ...agent, assignment: "waiting" as const, liveness: "idle" as const } : agent),
    };
    const idlePage = await openDashboardPage(browser, { width: 1280, height: 900 }, {
      route: "/agents/session-claude-cairn-orch", snapshot: idleSnapshot, wire: "fleet", transcript, sessionCommands: true,
      heldLeases: [{ nodeId: "mac", sessionId: "session-claude-cairn-orch", ownerId: "story-operator" }],
    });
    await idlePage.clock.runFor(50);
    await idlePage.clock.resume();
    const stateOfIdle = async (locator: Locator): Promise<{ box: number[] | null; disabled: boolean; opacity: string; visibility: string }> => locator.first().evaluate((element) => {
      const rect = element.getBoundingClientRect();
      const style = getComputedStyle(element);
      return { box: rect.width > 0 ? [rect.x, rect.y, rect.width, rect.height] : null, disabled: (element as HTMLButtonElement).disabled, opacity: style.opacity, visibility: style.visibility };
    });
    const idleModel = idlePage.locator('select[aria-label="Model"]');
    const idleNewConversation = idlePage.locator("button", { hasText: "New conversation" });
    const idleCompact = idlePage.locator("button", { hasText: "Compact" });
    await idlePage.locator("[data-composer-slot] textarea").first().waitFor();
    await idlePage.waitForFunction(() => document.querySelector<HTMLSelectElement>('select[aria-label="Model"]')?.disabled === false);
    const idleModelBefore = await stateOfIdle(idleModel);
    const idleNewConversationBefore = await stateOfIdle(idleNewConversation);
    const idleCompactBefore = await stateOfIdle(idleCompact);
    assert.deepEqual([idleModelBefore.disabled, idleNewConversationBefore.disabled], [false, false]);
    assert.equal(idleCompactBefore.disabled, true);
    await idlePage.evaluate(async () => window.storyFleet?.disconnect());
    assert.deepEqual(await stateOfIdle(idleModel), idleModelBefore);
    assert.deepEqual(await stateOfIdle(idleNewConversation), idleNewConversationBefore);
    assert.deepEqual(await stateOfIdle(idleCompact), idleCompactBefore);
    await idleNewConversation.click();
    await idlePage.getByRole("button", { name: "Start" }).click();
    await idlePage.getByText(/New conversation refused/).waitFor();
    await idleModel.selectOption({ index: 1 });
    await idlePage.getByText("Keyboard disconnected").first().waitFor();
    assert.deepEqual(await stateOfIdle(idleModel), idleModelBefore);
    await idlePage.clock.runFor(5_000);
    assert.deepEqual((await stateOfIdle(idleModel)).disabled, true);
    assert.deepEqual((await stateOfIdle(idleNewConversation)).disabled, true);
    assert.deepEqual((await stateOfIdle(idleCompact)).disabled, true);
    assert.deepEqual((await stateOfIdle(idleModel)).box, idleModelBefore.box);
    assert.deepEqual((await stateOfIdle(idleNewConversation)).box, idleNewConversationBefore.box);
    await closeDashboardPage(idlePage);
  });
});

async function openDropAgentPage(browser: Browser, wire: "fleet" | "keyboard" = "fleet") {
  const original = dashboardStorySnapshot();
  const agents = original.agents.filter((agent) => ["claude-cairn-orch", "cairn-web-cai-2565"].includes(agent.name))
    .map((agent) => agent.name === "claude-cairn-orch" ? { ...agent, assignment: "working" as const, occurrenceId: "occurrence-working-one" } : agent);
  const snapshot = {
    ...original, agents,
    feeds: original.feeds.filter((feed) => ["mac", "jetliner"].includes(feed.machine)).map((feed) => feed.machine === "mac" ? { ...feed, guardedStop: true, clearLine: true } : feed),
  };
  const transcript = { sessionId: "session-claude-cairn-orch", page: transcriptPage([toolItem()], false, "older"), nextPage: transcriptPage([agentItem("Working on the drop.")]) };
  const page = await openDashboardPage(browser, { width: 1280, height: 900 }, {
    route: "/agents/session-claude-cairn-orch", snapshot, wire, transcript, sessionCommands: wire === "fleet",
    heldLeases: [{ nodeId: "mac", sessionId: "session-claude-cairn-orch", ownerId: "story-operator" }],
  });
  await page.clock.runFor(50);
  await page.clock.resume();
  await page.locator("[data-composer-slot] textarea").first().waitFor();
  return page;
}

async function navigateTo(page: Page, path: string): Promise<void> {
  await page.evaluate((target) => {
    window.history.pushState({}, "", target);
    window.dispatchEvent(new PopStateEvent("popstate"));
  }, path);
}

void test("an ended agent does not come back when the page returns during a drop", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDropAgentPage(browser);
    try {
      assert.equal(await page.locator('[data-walk="agent-stop"]').count(), 1);
      await navigateTo(page, "/");
      await page.evaluate(async () => window.storyFleet?.receive({
        type: "agent.gone", nodeId: "mac", agentId: "term-claude-cairn-orch",
        sessionId: "session-claude-cairn-orch", paneId: "pane-claude-cairn-orch",
        occurrenceId: "occurrence-working-one", reason: "pane-closed",
      }));
      await page.evaluate(async () => window.storyFleet?.disconnect());
      await page.clock.runFor(2_000);
      await navigateTo(page, "/agents/session-claude-cairn-orch");
      await page.getByRole("region", { name: "Agent departed" }).waitFor();
      assert.equal(await page.locator('[data-walk="agent-stop"]').count(), 0);
    } finally {
      await closeDashboardPage(page);
    }
  });
});

void test("signing out and an answer from another host empty the held picture", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDropAgentPage(browser);
    try {
      await page.evaluate(async () => window.storyFleet?.answerFromHost("mac"));
      const stripItem = page.locator(".needs-you-strip__item").first();
      assert.equal(await stripItem.getAttribute("data-stale"), "false");
      await page.evaluate(async () => window.storyFleet?.disconnect());
      await page.clock.runFor(6_000);
      assert.equal(await stripItem.getAttribute("data-stale"), "true");
      await page.evaluate(async () => { await window.storyFleet?.reconnect(); await window.storyFleet?.answerFromHost("jetliner"); });
      await page.waitForFunction(() => document.querySelector(".needs-you-strip__item")?.getAttribute("data-stale") === "false", undefined, { timeout: 15_000 });
    } finally {
      await closeDashboardPage(page);
    }
    const signedOut = await openDropAgentPage(browser);
    try {
      await signedOut.evaluate(async () => window.storyFleet?.disconnect());
      await signedOut.clock.runFor(1_000);
      assert.equal(await signedOut.locator('[data-walk="agent-stop"]').count(), 1);
      await signedOut.evaluate(async () => window.storyFleet?.signOut());
      await signedOut.getByText("Your sign-in was not accepted.").waitFor();
      assert.equal(await signedOut.locator('[data-walk="agent-stop"]').count(), 0);
    } finally {
      await closeDashboardPage(signedOut);
    }
  });
});

void test("the real connection readings hold their look through a drop and presses send nothing", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openDropAgentPage(browser, "keyboard");
    try {
      page.setDefaultTimeout(10_000);
      const sent = () => page.evaluate(() => window.storyWire!.sent.filter((frame) => frame.type === "session.keys" || frame.type === "session.input").length);
      const effortUp = page.locator('[aria-label="Raise effort"]');
      const textarea = page.locator("[data-composer-slot] textarea").first();
      assert.equal(await effortUp.count(), 1);
      assert.equal(await textarea.isDisabled(), false);
      const stopsBefore = await page.locator('[data-walk="agent-stop"]').count();
      await page.evaluate(() => window.storyWire!.drop());
      assert.equal(await effortUp.count(), 1);
      assert.equal(await textarea.isDisabled(), false);
      assert.equal(await page.locator('[data-walk="agent-stop"]').count(), stopsBefore);
      const before = await sent();
      await effortUp.click();
      await page.getByText("Effort change not sent").waitFor();
      await textarea.fill("hold this");
      await textarea.press("Enter");
      assert.equal(await textarea.inputValue(), "hold this");
      assert.equal(await sent(), before);
      await page.evaluate(() => window.storyWire!.reconnect());
      await effortUp.click();
      assert.equal(await sent(), before);
      assert.equal(await textarea.isDisabled(), false);
    } finally {
      await closeDashboardPage(page);
    }
  });
});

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

void test("the app bar menu button sits to the left of the Harborwall name and the Back link", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(sharedWebTestServerUrl(), { waitUntil: "load" });
    await page.evaluate(async (origin) => {
      await import(`${origin}/src/styles.css`);
      const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as PageStoryHarnessModule & { readonly createElement: typeof CreateElement };
      const { AuthProvider } = await import(`${origin}/src/app/auth.ts`) as typeof import("../src/app/auth.ts");
      const { Shell } = await import(`${origin}/src/app/layout/Shell.tsx`) as typeof import("../src/app/layout/Shell.tsx");
      await act(() => createRoot(document.getElementById("root") ?? document.body).render(
        createElement(AuthProvider, { value: {}, children: createElement(Shell, { backToAgents: true, center: createElement("div") }) }),
      ));
    }, sharedWebTestServerUrl());
    const menu = page.locator('[data-walk="app-menu"]');
    const brand = page.locator(".cairn-app-bar__home");
    const back = page.locator('[data-walk="back-to-agents"]');
    await menu.waitFor();
    await back.waitFor();
    const order = await page.evaluate(() => {
      const menuButton = document.querySelector('[data-walk="app-menu"]');
      const backLink = document.querySelector('[data-walk="back-to-agents"]');
      const brandName = document.querySelector(".cairn-app-bar__home");
      const before = (first: Element | null, second: Element | null): boolean =>
        first !== null && second !== null && (first.compareDocumentPosition(second) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0;
      return { menuBeforeBack: before(menuButton, backLink), menuBeforeBrand: before(menuButton, brandName) };
    });
    assert.deepEqual(order, { menuBeforeBack: true, menuBeforeBrand: true });
    const headerStyle = await page.locator(".cairn-app-bar").evaluate((header) => {
      const style = getComputedStyle(header);
      return { columnGap: style.columnGap, paddingLeft: style.paddingLeft, paddingRight: style.paddingRight };
    });
    assert.deepEqual(headerStyle, { columnGap: "12px", paddingLeft: "8px", paddingRight: "16px" });
    const [menuBox, backBox, brandBox] = await Promise.all([menu.boundingBox(), back.boundingBox(), brand.boundingBox()]);
    assert.ok(menuBox && backBox && brandBox);
    assert.ok(menuBox.x >= 8, JSON.stringify(menuBox));
    assert.ok(menuBox.x + menuBox.width <= backBox.x, JSON.stringify({ menuBox, backBox }));
    assert.ok(menuBox.x + menuBox.width <= brandBox.x, JSON.stringify({ menuBox, brandBox }));
  });
});

void test("the app bar menu opens under its button at the left edge and stays in the viewport", ceiling, async () => {
  await withBrowser(async (browser) => {
    for (const width of [1280, 412, 220]) {
      const page = await browser.newPage({ viewport: { width, height: 900 } });
      await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
      await page.goto(sharedWebTestServerUrl(), { waitUntil: "load" });
      await page.evaluate(async (origin) => {
        await import(`${origin}/src/styles.css`);
        const { createRoot, createShellStory } = await import(`${origin}/sign-out-shell-browser-harness.js`) as {
          createRoot: typeof import("react-dom/client").createRoot;
          createShellStory: (mode: "none") => import("react").ReactNode;
        };
        createRoot(document.getElementById("root") ?? document.body).render(createShellStory("none"));
      }, sharedWebTestServerUrl());
      const trigger = page.locator('[data-walk="app-menu"]');
      const menuContent = page.locator('[role="menu"]');
      await trigger.waitFor();
      const headerStyle = await page.locator(".cairn-app-bar").evaluate((header) => {
        const style = getComputedStyle(header);
        return { columnGap: style.columnGap, paddingLeft: style.paddingLeft, paddingRight: style.paddingRight };
      });
      assert.deepEqual(headerStyle, { columnGap: "12px", paddingLeft: "8px", paddingRight: "16px" }, `${String(width)} px wide`);
      await trigger.click();
      await page.getByRole("menuitem", { name: "Settings" }).waitFor();
      assert.equal(await menuContent.getAttribute("data-align"), "start", `${String(width)} px wide`);
      const [triggerBox, menuBox] = await Promise.all([trigger.boundingBox(), page.locator(".cairn-app-bar__menu").boundingBox()]);
      assert.ok(triggerBox && menuBox, `${String(width)} px wide`);
      assert.ok(Math.abs(menuBox.x - triggerBox.x) <= 1, `${String(width)} px wide: ${JSON.stringify({ triggerBox, menuBox })}`);
      assert.ok(menuBox.x >= 8, `${String(width)} px wide: ${JSON.stringify(menuBox)}`);
      assert.ok(menuBox.y >= triggerBox.y + triggerBox.height, `${String(width)} px wide: ${JSON.stringify({ triggerBox, menuBox })}`);
      assert.ok(menuBox.x + menuBox.width <= width - 8, `${String(width)} px wide: ${JSON.stringify(menuBox)}`);
      if (width === 220) {
        assert.ok(menuBox.width <= 204, JSON.stringify(menuBox));
      }
      if (width === 1280) {
        // With the button shifted right, align end would clamp to the viewport edge instead of the button.
        await page.keyboard.press("Escape");
        await menuContent.waitFor({ state: "detached" });
        await page.locator(".cairn-app-bar").evaluate((header) => header.setAttribute("style", "padding-left: 120px;"));
        await trigger.click();
        await page.getByRole("menuitem", { name: "Settings" }).waitFor();
        assert.equal(await menuContent.getAttribute("data-align"), "start");
        const [shiftedTriggerBox, shiftedMenuBox] = await Promise.all([trigger.boundingBox(), page.locator(".cairn-app-bar__menu").boundingBox()]);
        assert.ok(shiftedTriggerBox && shiftedMenuBox);
        assert.ok(Math.abs(shiftedMenuBox.x - shiftedTriggerBox.x) <= 1, JSON.stringify({ shiftedTriggerBox, shiftedMenuBox }));
        assert.ok(shiftedMenuBox.y >= shiftedTriggerBox.y + shiftedTriggerBox.height, JSON.stringify({ shiftedTriggerBox, shiftedMenuBox }));
      }
      if (width === 412) {
        // With the button pushed right, collision padding keeps the menu off both viewport edges.
        await page.keyboard.press("Escape");
        await menuContent.waitFor({ state: "detached" });
        await page.locator(".cairn-app-bar").evaluate((header) => header.setAttribute("style", "padding-left: 300px;"));
        await trigger.click();
        await page.getByRole("menuitem", { name: "Settings" }).waitFor();
        assert.equal(await menuContent.getAttribute("data-align"), "start");
        const collisionMenuBox = await page.locator(".cairn-app-bar__menu").boundingBox();
        assert.ok(collisionMenuBox);
        assert.ok(collisionMenuBox.x >= 8 && collisionMenuBox.x + collisionMenuBox.width <= width - 8, JSON.stringify(collisionMenuBox));
      }
      await page.close();
    }
  });
});

type NoticeState = "none" | "seen" | "failed" | "crowded" | "refused";
interface HeaderReading { readonly boxes: string; readonly notice: string }

/** The agent page alone at the inner screen's size, in a column as wide as asked, on a clock that the test steps. */
async function openAgentPage(browser: Browser, collapsed: boolean): Promise<{
  page: Page;
  read: () => Promise<HeaderReading>;
  show: (state: NoticeState, columnWidth?: number) => Promise<HeaderReading>;
}> {
  const page = await browser.newPage({ viewport: { width: 984, height: 1092 } });
  await page.clock.install();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.addInitScript((value) => localStorage.setItem("cairn.agent.headerCollapsed", value), String(collapsed));
  await page.goto(sharedWebTestServerUrl() + "/", { waitUntil: "load" });
  const read = (): Promise<HeaderReading> => page.evaluate(() => {
    const boxes = ["[data-agent-top-bar]", "[data-agent-frame-slot] [data-chat-view]"].map((selector) => {
      const { top, height } = document.querySelector(selector)!.getBoundingClientRect();
      return `${top} ${height}`;
    });
    return { boxes: boxes.join(", "), notice: document.querySelector("[data-agent-controls] [data-agent-notices]")!.textContent ?? "" };
  });
  const show = async (state: NoticeState, columnWidth = 984): Promise<HeaderReading> => {
    await page.evaluate(async ({ origin, nextState, width }) => {
      const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as PageStoryHarnessModule & { readonly createElement: typeof CreateElement };
      const { AgentSurface } = await import(`${origin}/src/features/agent/components/AgentSurface.tsx`) as { AgentSurface: ComponentType<AgentSurfaceProps> };
      const stories = await import(`${origin}/src/features/agent/components/AgentSurface.stories.tsx`) as Record<"ChatEchoPendingSeenInPane" | "StaleDroppedFeed", { args: AgentSurfaceProps }>;
      await import(`${origin}/src/styles.css`);
      const { args } = stories.ChatEchoPendingSeenInPane;
      const sends = nextState === "none" || nextState === "refused" ? [] : [{ ...args.sends![0]!, status: nextState === "seen" ? "seen" as const : "failed" as const, ...(nextState === "seen" ? { seenAt: new Date().toISOString() } : {}) }];
      const crowd = nextState !== "crowded" && nextState !== "refused" ? {} : {
        onSendPrompt: () => false,
        machineFeed: stories.StaleDroppedFeed.args.machineFeed,
        terminal: { ...args.terminal, notConnected: true, onRetry: () => undefined, resetReason: "overflow", scrollbackLabel: "Older lines are not loaded" },
      };
      const host = document.createElement("div");
      host.style.cssText = `height: 100vh; width: ${width}px`;
      document.body.replaceChildren(host);
      await act(() => createRoot(host).render(createElement(AgentSurface, { ...args, ...crowd, sends })));
    }, { origin: sharedWebTestServerUrl(), nextState: state, width: columnWidth });
    return read();
  };
  return { page, read, show };
}

void test("a failed send stays whole among other notices, Retry too where it fits, and a narrow header keeps its height", ceiling, async () => {
  await withBrowser(async (browser) => {
    for (const collapsed of [false, true]) {
      const { page, show } = await openAgentPage(browser, collapsed);
      for (const columnWidth of [664, 500, 400, 330]) {
        const quiet = await show("none", columnWidth);
        const crowded = await show("crowded", columnWidth);
        assert.equal(crowded.boxes, quiet.boxes, `${String(columnWidth)} px wide`);
        const cut = await page.evaluate(() => {
          const row = document.querySelector("[data-agent-notices]")!.getBoundingClientRect();
          const failed = document.querySelector("[data-send-outcome-line]")!;
          const retry = document.querySelector("[data-terminal-not-connected] button")!;
          return {
            failed: failed.scrollWidth > failed.clientWidth + 1 || failed.getBoundingClientRect().right > row.right,
            retry: retry.getBoundingClientRect().right > Math.min(row.right, retry.parentElement!.getBoundingClientRect().right),
          };
        });
        assert.equal(cut.failed, false, `Send failed is cut, ${String(columnWidth)} px wide`);
        assert.ok(columnWidth < 500 || !cut.retry, `Retry is cut, ${String(columnWidth)} px wide`);
        await show("refused", columnWidth);
        const box = page.getByRole("combobox", { name: "Message to the agent" });
        await box.fill("review the diff");
        await box.press("Enter");
        const refusal = page.locator("[data-agent-notices] [data-composer-status]");
        await refusal.waitFor({ state: "attached" });
        assert.equal(await refusal.evaluate((element) => element.scrollWidth > element.clientWidth + 1 || element.clientWidth === 0), false, `Not sent is cut, ${String(columnWidth)} px wide`);
      }
      await page.close();
    }
  });
});

void test("on the inner screen notices show beside Kill without resizing the page, and Sent goes away while a failure stays", ceiling, async () => {
  await withBrowser(async (browser) => {
    for (const collapsed of [false, true]) {
      const { page, read, show } = await openAgentPage(browser, collapsed);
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

/** The composer with images offered, on a touch screen or with a mouse. */
async function openComposer(browser: Browser, width: number, touch: boolean): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 844 }, hasTouch: touch, isMobile: touch });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(sharedWebTestServerUrl() + "/", { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    await import(`${origin}/src/styles.css`);
    const harness = await import(`${origin}/test/agent-composer-draft-strict-harness.mts`) as typeof import("./agent-composer-draft-strict-harness.mts");
    const host = document.createElement("div");
    document.body.replaceChildren(host);
    harness.mountComposerDraftsFixture(host);
  }, sharedWebTestServerUrl());
  await page.getByRole("tab", { name: "Chat" }).click();
  await page.getByRole("button", { name: "Attach image" }).waitFor();
  return page;
}

void test("on a touch screen the image button offers Take photo and Choose photo, and with a mouse it opens the picker", ceiling, async () => {
  await withBrowser(async (browser) => {
    for (const [width, touch] of [[390, true], [360, true], [1280, false]] as const) {
      const page = await openComposer(browser, width, touch);
      const attach = page.getByRole("button", { name: "Attach image" });
      const take = page.getByRole("button", { name: "Take photo" });
      assert.equal(await page.locator("input[type=file][capture]").count(), touch ? 1 : 0, `${String(width)} px`);
      assert.equal(await take.count(), 0);
      if (!touch) {
        const chooser = page.waitForEvent("filechooser");
        await attach.click();
        assert.equal(await (await chooser).element().getAttribute("capture"), null);
        assert.equal(await take.count(), 0);
        await page.close();
        continue;
      }
      await attach.tap();
      const lines = await Promise.all([take, page.getByRole("button", { name: "Choose photo" })].map(async (line) => (await line.boundingBox())!.height));
      assert.ok(lines.every((height) => height >= TOUCH_TARGET_MINIMUM_PX), JSON.stringify(lines));
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
      await page.keyboard.press("Escape");
      await take.waitFor({ state: "detached" });
      await page.waitForFunction(() => document.activeElement?.getAttribute("aria-label") === "Attach image");
      await attach.tap();
      await take.waitFor();
      await page.touchscreen.tap(width / 2, 100);
      await take.waitFor({ state: "detached" });
      await page.close();
    }
  });
});

void test("a photo is attached like a picked image, and a camera closed without one changes nothing", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await openComposer(browser, 390, true);
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==", "base64");
    const previews = page.getByRole("list", { name: "Attached images" }).getByRole("img");
    /** Taps the line and returns what the input it opened asks the phone for. */
    const openFrom = async (line: "Take photo" | "Choose photo"): Promise<(string | null)[]> => {
      await page.getByRole("button", { name: "Attach image" }).tap();
      const chooser = page.waitForEvent("filechooser");
      await page.getByRole("button", { name: line }).tap();
      const input = (await chooser).element();
      await page.getByRole("button", { name: line }).waitFor({ state: "detached" });
      return Promise.all(["accept", "capture"].map((name) => input.getAttribute(name)));
    };
    await page.locator("textarea").fill("Look.");
    assert.deepEqual(await openFrom("Choose photo"), ["image/png,image/jpeg", null]);
    await page.locator("[data-prompt-attachment-input]").setInputFiles({ name: "picked.png", mimeType: "image/png", buffer: png });
    await previews.first().waitFor();
    assert.deepEqual(await openFrom("Take photo"), ["image/png,image/jpeg", "environment"]);
    const camera = page.locator("[data-prompt-camera-input]");
    await camera.setInputFiles([]);
    await camera.setInputFiles({ name: "photo.png", mimeType: "image/png", buffer: png });
    await previews.nth(1).waitFor();
    assert.deepEqual(await previews.evaluateAll((images) => images.map((image) => image.getAttribute("alt"))), ["picked.png", "photo.png"]);
    assert.equal(await page.locator("textarea").inputValue(), "Look.");
    await page.getByRole("button", { name: "Remove photo.png" }).tap();
    await previews.nth(1).waitFor({ state: "detached" });
  });
});

type SurfaceState = "ready" | "noImages" | "asked" | "queued" | "dropped" | "offline" | "unanswered" | "choosing" | "gone";

/** The agent page on a touch screen, redrawn in place as support, the feed and questions change. */
async function openChangingSurface(browser: Browser): Promise<{ page: Page; show: (state: SurfaceState) => Promise<void>; sent: () => Promise<string[]> }> {
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, hasTouch: true, isMobile: true });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(sharedWebTestServerUrl() + "/", { waitUntil: "load" });
  const show = (state: SurfaceState): Promise<void> => page.evaluate(async ({ origin, next }) => {
    const { act, createElement, createRoot } = await import(`${origin}/sign-out-shell-browser-harness.js`) as PageStoryHarnessModule & { readonly createElement: typeof CreateElement };
    const { AgentSurface } = await import(`${origin}/src/features/agent/components/AgentSurface.tsx`) as { AgentSurface: ComponentType<AgentSurfaceProps> };
    const stories = await import(`${origin}/src/features/agent/components/AgentSurface.stories.tsx`) as Record<"LiveNoQuestion" | "LiveQuestionWithTextField", { args: AgentSurfaceProps }>;
    await import(`${origin}/src/styles.css`);
    const held = window as unknown as { surfaceRoot?: ReturnType<typeof createRoot>; surfaceSent: string[] };
    if (held.surfaceRoot === undefined) {
      const host = document.createElement("div");
      host.style.height = "100vh";
      document.body.replaceChildren(host);
      held.surfaceRoot = createRoot(host);
      held.surfaceSent = [];
    }
    const record = (kind: string) => (text: string): boolean => held.surfaceSent.push(`${kind}:${text}`) > 0;
    const awaited = { ...stories.LiveNoQuestion.args.machineFeed, promptAttachmentsAwaited: true };
    const table: Record<SurfaceState, Partial<Pick<AgentSurfaceProps, "agent" | "attachmentsAvailable" | "machineFeed" | "question">>> = {
      ready: {},
      noImages: { attachmentsAvailable: false },
      asked: { attachmentsAvailable: false, question: stories.LiveQuestionWithTextField.args.question ?? null },
      queued: { attachmentsAvailable: false, question: { ...stories.LiveQuestionWithTextField.args.question!, needsOpen: true } },
      gone: {},
      // As a cut connection leaves the page: the feed dropped and the image offer withdrawn.
      offline: { attachmentsAvailable: false, machineFeed: awaited, agent: { ...stories.LiveNoQuestion.args.agent, feed: "dropped" as const } },
      // The connection is back and the box enabled, before the machine's status.
      unanswered: { attachmentsAvailable: false, machineFeed: awaited },
      // A waiting question without a text field, so the box still says it sends a prompt.
      choosing: { attachmentsAvailable: false, question: { id: "choice", acceptsText: false, needsOpen: true } },
      dropped: { agent: { ...stories.LiveNoQuestion.args.agent, feed: "dropped" as const } },
    };
    const changes = table[next];
    const { Toaster } = await import(`${origin}/src/shared/ui/index.ts`) as typeof import("../src/shared/ui/index.ts");
    const surface = next === "gone" ? null : createElement(AgentSurface, {
      ...stories.LiveNoQuestion.args, attachmentsAvailable: true, onSendPrompt: record("prompt"), onAnswer: (_questionId: string, answer: string) => { record("answer")(answer); }, ...changes,
    });
    await act(() => held.surfaceRoot!.render(createElement("div", { style: { height: "100%" } }, createElement(Toaster, { position: "top-center" }), surface)));
  }, { origin: sharedWebTestServerUrl(), next: state });
  await show("ready");
  return { page, show, sent: () => page.evaluate(() => (window as unknown as { surfaceSent: string[] }).surfaceSent) };
}

const PHOTO = { name: "photo.png", mimeType: "image/png", buffer: Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgYGD4DwABBAEAfbLI3wAAAABJRU5ErkJggg==", "base64") };

async function openCamera(page: Page, line = "Take photo"): Promise<FileChooser> {
  await page.getByRole("button", { name: "Attach image" }).tap();
  const chooser = page.waitForEvent("filechooser");
  await page.getByRole("button", { name: line }).tap();
  return chooser;
}

void test("a photo still arrives when image support drops and returns while the camera is open", ceiling, async () => {
  await withBrowser(async (browser) => {
    const { page, show } = await openChangingSurface(browser);
    const camera = await openCamera(page);
    await show("noImages");
    await show("dropped");
    await camera.setFiles(PHOTO);
    await page.getByRole("img", { name: "photo.png" }).waitFor();
    assert.equal(await page.getByText("Photo not added").count(), 0);
  });
});

void test("a photo that arrives under a text question is refused and leaves where the typed text goes", ceiling, async () => {
  await withBrowser(async (browser) => {
    const { page, show, sent } = await openChangingSurface(browser);
    await page.getByRole("combobox", { name: "Message to the agent" }).fill("Look.");
    const camera = await openCamera(page);
    await show("asked");
    await camera.setFiles(PHOTO);
    await page.getByText("Photo not added").waitFor();
    assert.equal(await page.getByRole("img", { name: "photo.png" }).count(), 0);
    await page.getByRole("combobox", { name: "Message to the agent" }).press("Enter");
    assert.deepEqual(await sent(), [], "the prompt text does not become the answer");
    await show("ready");
    await page.getByRole("combobox", { name: "Message to the agent" }).press("Enter");
    assert.deepEqual(await sent(), ["prompt:Look."]);
  });
});

void test("the choice stays closed after image support returns, and its lines are disabled with the composer", ceiling, async () => {
  await withBrowser(async (browser) => {
    const { page, show } = await openChangingSurface(browser);
    const take = page.getByRole("button", { name: "Take photo" });
    await page.getByRole("button", { name: "Attach image" }).tap();
    await take.waitFor();
    await show("dropped");
    assert.deepEqual([await take.isDisabled(), await page.getByRole("button", { name: "Choose photo" }).isDisabled()], [true, true]);
    await show("noImages");
    await show("ready");
    assert.equal(await take.count(), 0);
  });
});

/** Picks on the input the camera opened, which may no longer be on the page. */
async function returnPhoto(camera: FileChooser): Promise<void> {
  await camera.element().evaluate((input, bytes) => {
    const transfer = new DataTransfer();
    transfer.items.add(new File([new Uint8Array(bytes)], "photo.png", { type: "image/png" }));
    (input as HTMLInputElement).files = transfer.files;
    input.dispatchEvent(new Event("change", { bubbles: true }));
  }, [...PHOTO.buffer]);
}

for (const line of ["Take photo", "Choose photo"]) {
  void test(`${line}: a photo that returns while the connection is down is in the box and stays`, ceiling, async () => {
    await withBrowser(async (browser) => {
      const { page, show, sent } = await openChangingSurface(browser);
      await page.getByRole("combobox", { name: "Message to the agent" }).fill("Look.");
      const picker = await openCamera(page, line);
      await show("offline");
      await returnPhoto(picker);
      const photo = page.getByRole("img", { name: "photo.png" });
      await photo.or(page.getByText("Photo not added")).waitFor();
      assert.equal(await photo.count(), 1);
      assert.equal(await page.getByText("Photo not added").count(), 0);
      await show("ready");
      assert.equal(await photo.count(), 1);
      assert.equal(await page.locator("textarea").inputValue(), "Look.");
      assert.deepEqual(await sent(), [], "nothing is sent by itself");
    });
  });
}

for (const line of ["Take photo", "Choose photo"]) {
  void test(`${line}: a photo that returns before the machine's status is in the box`, ceiling, async () => {
    await withBrowser(async (browser) => {
      const { page, show } = await openChangingSurface(browser);
      const picker = await openCamera(page, line);
      await show("offline");
      await show("unanswered");
      assert.equal(await page.locator("textarea").isEnabled(), true);
      await returnPhoto(picker);
      const photo = page.getByRole("img", { name: "photo.png" });
      await photo.or(page.getByText("Photo not added")).waitFor();
      assert.equal(await photo.count(), 1);
    });
  });
}

void test("a photo that returns as the connection comes back is in the box", ceiling, async () => {
  await withBrowser(async (browser) => {
    const { page, show } = await openChangingSurface(browser);
    const camera = await openCamera(page);
    await show("offline");
    await Promise.all([show("ready"), returnPhoto(camera)]);
    const photo = page.getByRole("img", { name: "photo.png" });
    await photo.or(page.getByText("Photo not added")).waitFor();
    assert.equal(await photo.count(), 1);
  });
});

void test("a page loaded anew under the camera keeps the text and says Photo not added until an edit", ceiling, async () => {
  await withBrowser(async (browser) => {
    const { page, show } = await openChangingSurface(browser);
    const box = page.getByRole("combobox", { name: "Message to the agent" });
    await box.fill("Look.");
    await openCamera(page);
    await page.reload({ waitUntil: "load" });
    await show("ready");
    assert.equal(await box.inputValue(), "Look.");
    const words = page.getByRole("status").filter({ hasText: "Photo not added" });
    await words.waitFor();
    await box.fill("Look again.");
    await words.waitFor({ state: "detached" });
  });
});

void test("a photo that returns while a question without a text field waits is refused aloud", ceiling, async () => {
  await withBrowser(async (browser) => {
    const { page, show } = await openChangingSurface(browser);
    const camera = await openCamera(page);
    await show("choosing");
    await returnPhoto(camera);
    await page.getByText("Photo not added").waitFor();
    assert.equal(await page.getByRole("img", { name: "photo.png" }).count(), 0);
  });
});

void test("a photo that returns after the composer is gone is in that agent's box", ceiling, async () => {
  await withBrowser(async (browser) => {
    const { page, show } = await openChangingSurface(browser);
    const camera = await openCamera(page);
    await show("gone");
    await returnPhoto(camera);
    await show("ready");
    const photo = page.getByRole("img", { name: "photo.png" });
    await photo.or(page.getByText("Photo not added")).waitFor();
    assert.equal(await photo.count(), 1);
  });
});

void test("the refusal of a late photo is inside the visible page on a phone, however far its rows are scrolled", ceiling, async () => {
  await withBrowser(async (browser) => {
    const { page, show } = await openChangingSurface(browser);
    // Without the slide-in, the toast is measured where it rests.
    await page.emulateMedia({ reducedMotion: "reduce" });
    const camera = await openCamera(page);
    await show("asked");
    await page.evaluate(() => document.querySelectorAll("*").forEach((element) => { element.scrollLeft = element.scrollWidth; }));
    await returnPhoto(camera);
    const toast = page.locator("[data-sonner-toast]", { hasText: "Photo not added" });
    await toast.and(page.locator("[data-mounted=true]")).waitFor();
    const box = (await toast.boundingBox())!;
    assert.ok(box.x >= 0 && box.x + box.width <= 390 && box.y >= 0, JSON.stringify(box));
    const composer = (await page.getByRole("form", { name: "Message to the agent" }).boundingBox())!;
    assert.ok(box.y + box.height <= composer.y, "the toast leaves the message box and Send free");
  });
});

void test("a photo that returns while a queued question waits to be opened is refused aloud", ceiling, async () => {
  await withBrowser(async (browser) => {
    const { page, show } = await openChangingSurface(browser);
    const camera = await openCamera(page);
    await show("queued");
    await returnPhoto(camera);
    await page.getByText("Photo not added").waitFor();
    assert.equal(await page.getByRole("img", { name: "photo.png" }).count(), 0);
  });
});

void test("the page never scrolls, however long the Fleet list or the rail is", ceiling, async () => {
  await withBrowser(async (browser) => {
    const fleet = dashboardStorySnapshot();
    const source = fleet.agents.find((row) => row.sessionId !== null && row.parentId === null)!;
    const agents = Array.from({ length: 60 }, (_, index) => ({
      ...source,
      id: `long-${String(index)}`,
      name: `long-${String(index)}`,
      sessionId: `session-long-${String(index)}`,
      paneId: `pane-long-${String(index)}`,
      role: "orchestrator" as const,
    }));
    const snapshot = { ...fleet, agents };
    const narrow = { width: 620, height: 800 };
    for (const [route, viewports, list] of [
      ["/", [narrow, ...LAYOUT_VIEWPORTS], "main"],
      ["/agents/session-long-0", LAYOUT_VIEWPORTS.filter(({ range }) => range !== "phone"), "[data-rail-scroller]"],
    ] as const) {
      const page = await openDashboardPage(browser, narrow, { route, snapshot });
      for (const { width, height } of viewports) {
        const size = `${route} at ${String(width)}x${String(height)}`;
        await resizeAndReadRange(page, width, height);
        await page.locator(list).getByText("long-59", { exact: true }).first().waitFor({ state: "attached" });
        const reading = await page.evaluate((selector) => {
          const excess = (element: Element): number => element.scrollHeight - element.clientHeight;
          const asDrawn = excess(document.documentElement);
          // Stands for the next hidden element at the end of a row, in the list and in the rail.
          const probes = [...document.querySelectorAll("main, [data-rail-scroller]")].map((scroller) => {
            const probe = scroller.appendChild(document.createElement("span"));
            probe.style.cssText = "position: absolute; top: 200vh; width: 1px; height: 1px";
            return probe;
          });
          const withHiddenText = excess(document.documentElement);
          probes.forEach((probe) => probe.remove());
          return { asDrawn, withHiddenText, listScrolls: excess(document.querySelector(selector)!) > 0 };
        }, list);
        assert.deepEqual(reading, { asDrawn: 0, withHiddenText: 0, listScrolls: true }, size);
      }
      await closeDashboardPage(page);
    }
  });
});

void test("Settings has Stuck starts, open, at its own address, and Home has none at any width", ceiling, async () => {
  await withBrowser(async (browser) => {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    const show = (route: string) => page.evaluate(async ({ origin, route }) => {
      const harness = await import(`${origin}/session-replacement-browser-harness.js`) as unknown as PageStoryHarnessModule & {
        readonly createPageStory: (entry: string, scenario: "allLive", options: { stuckStarts: StuckStartsClient }) => import("react").ReactNode;
      };
      const client: StuckStartsClient = (command) => Promise.resolve({ requestId: "request", nodeId: command.nodeId,
        type: "agent.spawn.stuck.listed", starts: [] });
      const container = document.createElement("div");
      document.body.replaceChildren(container);
      await harness.act(() => { harness.createRoot(container).render(harness.createPageStory(route, "allLive", { stuckStarts: client })); });
    }, { origin: sharedWebTestServerUrl(), route });

    for (const { width, height } of LAYOUT_VIEWPORTS) {
      await page.setViewportSize({ width, height });
      await show("/");
      await page.locator("[data-fleet-overview], [data-fleet-dashboard]").first().waitFor();
      assert.equal(await page.getByText("Stuck starts").count(), 0, `${String(width)} px`);
    }

    await show("/settings#stuck-starts");
    const section = page.locator("#stuck-starts");
    await section.getByText("No stuck starts").first().waitFor();
    assert.equal(await section.getByRole("heading", { name: "Stuck starts" }).isVisible(), true);
    assert.equal(await section.locator("details, summary").count(), 0);
    await page.waitForFunction(() => {
      const { top } = document.getElementById("stuck-starts")!.getBoundingClientRect();
      return top >= 0 && top < window.innerHeight;
    });
  });
});
