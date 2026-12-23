import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser } from "playwright";

import type { FleetSnapshot } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

declare global {
  interface Window { agePage: (startingSeconds: number) => void }
}

let browser!: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); }, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => { await browser.close(); });

void test("a starting agent past 120 seconds keeps its terminal and draft, with one Kill and Forget", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const page = await browser.newPage();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const load = (path: string) => import(/* @vite-ignore */ `${origin}${path}`);
    const { createElement, createRoot, createPageStory, spawnedAgentWithoutSession: spawned, spawnedAgentWithoutSessionSnapshot } =
      await load("/kill-confirmation-hook-harness.js") as Readonly<{
        createElement: typeof import("react").createElement;
        createRoot: typeof import("react-dom/client").createRoot;
        createPageStory: typeof import("../src/app/pages/storySupport.tsx").createPageStory;
        spawnedAgentWithoutSession: typeof import("../src/app/pages/storySupport.tsx").spawnedAgentWithoutSession;
        spawnedAgentWithoutSessionSnapshot: typeof import("../src/app/pages/storySupport.tsx").spawnedAgentWithoutSessionSnapshot;
      }>;
    const { FixtureFleetSource } = await load("/src/shared/fleet/fixtureSource.ts") as typeof import("../src/shared/fleet/fixtureSource.ts");
    // Only a ready agent takes a draft, and a ready one is never stuck, so it stops being ready as it turns 121.
    const aged = (startingSeconds: number): FleetSnapshot => {
      const snapshot = spawnedAgentWithoutSessionSnapshot();
      return { ...snapshot, agents: snapshot.agents.map((agent) => agent.id === spawned.agentId ? { ...agent, startingSeconds, inputReady: startingSeconds < 120 } : agent) };
    };
    const source = new FixtureFleetSource("allLive", aged(119));
    window.agePage = (startingSeconds) => source.push(aged(startingSeconds));
    const host = document.createElement("div");
    host.style.height = "700px";
    document.body.append(host);
    createRoot(host).render(createElement("div", { style: { height: "100%" } }, createPageStory(spawned.routePath, "allLive", { fleetSource: source })));
  }, sharedWebTestServerUrl());
  const terminal = page.locator(".xterm");
  await terminal.waitFor();
  const draft = page.locator("textarea:not(.xterm-helper-textarea)");
  await draft.fill("half typed");
  const terminalBefore = await terminal.elementHandle();
  const draftBefore = await draft.elementHandle();
  assert.equal(await page.getByRole("region", { name: "Agent stuck" }).count(), 0);
  await page.evaluate(() => window.agePage(121));
  const warning = page.getByRole("region", { name: "Agent stuck" });
  await warning.getByText("starting for 2m").waitFor();
  assert.equal(await terminal.evaluate((now, then) => now === then, terminalBefore), true);
  assert.equal(await draft.evaluate((now, then) => now === then, draftBefore), true);
  assert.equal(await draft.inputValue(), "half typed");
  assert.equal(await page.getByRole("button", { name: /^kill$/iu }).count(), 1);
  assert.equal(await warning.getByRole("button", { name: "Forget" }).count(), 1);
  assert.equal(await page.getByText("No terminal for this agent").count(), 0);
  await page.close();
});
