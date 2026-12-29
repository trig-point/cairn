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
  // The box belongs to the chat view, which opens even while this agent has no conversation.
  await page.getByRole("tab", { name: "Chat · unavailable" }).click();
  await draft.fill("half typed");
  await page.getByRole("tab", { name: "Terminal" }).click();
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

void test("the agent page names the machine before and after its pane closes", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const page = await browser.newPage();
  context.after(() => page.close());
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(sharedWebTestServerUrl());
  await page.evaluate(async (origin) => {
    const load = (path: string) => import(/* @vite-ignore */ `${origin}${path}`);
    const { createRoot, createPageStory, LeaseStateStore } = await load("/kill-confirmation-hook-harness.js") as {
      createRoot: typeof import("react-dom/client").createRoot;
      createPageStory: typeof import("../src/app/pages/storySupport.tsx").createPageStory;
      LeaseStateStore: typeof import("../src/features/lease/index.ts").LeaseStateStore;
    };
    const { createFixtureSnapshot, FixtureFleetSource } = await load("/src/shared/fleet/fixtureSource.ts") as typeof import("../src/shared/fleet/fixtureSource.ts");
    const snapshot = createFixtureSnapshot("allLive");
    const nodeId = "orbit";
    const sessionId = "session-invoice-retry";
    const feeds = snapshot.feeds.map((feed) => feed.machine === nodeId ? { ...feed, machineName: "Office host" } : feed);
    const source = new FixtureFleetSource("allLive", { ...snapshot, feeds });
    const leases = new LeaseStateStore();
    leases.setConnectionIdentity("operator");
    const key = { nodeId, sessionId };
    leases.beginClaim(key, "claim-1");
    leases.receive({ type: "lease.granted", ...key, requestId: "claim-1", ownerId: "operator", epoch: 1, expiresAt: "2099-01-01T00:00:00.000Z" });
    window.addEventListener("fixture-pane-closed", () => {
      source.push({
        ...snapshot, feeds,
        agents: snapshot.agents.filter((agent) => agent.sessionId !== sessionId),
        departures: [{ machine: nodeId, sessionId, agentId: "invoice-retry", occurrenceId: "invoice-launch", name: "invoice-retry", reason: "pane-closed" }],
      });
    }, { once: true });
    const host = document.createElement("div");
    document.body.append(host);
    createRoot(host).render(createPageStory(`/agents/${sessionId}`, "allLive", {
      fleetSource: source, leaseTransport: { store: leases, claimLease: () => false, releaseLease: () => false },
    }));
  }, sharedWebTestServerUrl());
  const launch = page.locator("[data-agent-launch]:visible").first();
  await launch.waitFor();
  assert.match(await launch.innerText(), /^Office host ·/u);
  await page.evaluate(() => window.dispatchEvent(new Event("fixture-pane-closed")));
  const departed = page.getByRole("region", { name: "Agent departed" });
  await departed.waitFor();
  assert.equal(await departed.getByText("on Office host", { exact: true }).count(), 1);
});
