import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import type { AgentRestartsClient, MachineRestarts } from "../src/shared/fleet/agent-restarts.ts";

interface Harness {
  readonly act: (callback: () => void) => void;
  readonly createElement: (type: unknown, props: object, ...children: unknown[]) => unknown;
  readonly createRoot: (container: Element) => { render(element: unknown): void };
  readonly createPageStory: (entry: string, scenario: string, options: { agentRestarts: AgentRestartsClient }) => unknown;
}

let browser: Browser;

before(async () => { browser = await chromium.launch({ headless: true }); }, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => { await browser.close(); });

async function blankPage(): Promise<Page> {
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  return page;
}

void test("Home shows each machine's agents that did not come back", async () => {
  const page = await blankPage();
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/session-replacement-browser-harness.js`) as unknown as Harness;
    const container = document.createElement("div");
    document.body.append(container);
    harness.act(() => harness.createRoot(container).render(harness.createPageStory("/", "allLive", {
      agentRestarts: (nodeId) => Promise.resolve({ nodeId, state: "listed", since: "2026-01-02T03:04:00.000Z",
        entries: [{ cairnAgentId: "lost", name: "lost-lane", kind: "claude", reason: "no conversation to resume", working: false }] }),
    })));
  }, sharedWebTestServerUrl());
  const block = page.getByRole("region", { name: /^Not back on / }).first();
  await block.getByText("lost-lane").waitFor();
  assert.match(await block.textContent() ?? "", /no conversation to resume/u);
  await page.close();
});

/** Mounts the block for one machine that lists no agent, answering from `replies` in order (the last one repeats). */
async function mountBlock(page: Page, replies: MachineRestarts[]): Promise<void> {
  await page.evaluate(async ({ origin, replies }) => {
    const harness = await import(`${origin}/session-replacement-browser-harness.js`) as unknown as Harness;
    const fleet = await import(`${origin}/src/features/fleet/index.ts`) as unknown as { AgentsNotBack: unknown; AgentRestartsProvider: unknown };
    const client: AgentRestartsClient = (_nodeId, dismiss) => {
      document.body.dataset.asked = `${document.body.dataset.asked ?? ""}${dismiss ?? "read"};`;
      return Promise.resolve((replies.length > 1 ? replies.shift() : replies[0]) as MachineRestarts);
    };
    const container = document.createElement("div");
    document.body.append(container);
    harness.act(() => harness.createRoot(container).render(harness.createElement(fleet.AgentRestartsProvider, { value: client },
      harness.createElement(fleet.AgentsNotBack, { machines: [{ machine: "member", feed: "live", since: null }], agents: [] }))));
  }, { origin: sharedWebTestServerUrl(), replies });
}

const asked = (page: Page): Promise<string | null> => page.locator("body").getAttribute("data-asked");

const entry = (cairnAgentId: string) => ({ cairnAgentId, name: cairnAgentId, kind: "claude", reason: "pane gone",
  working: true, command: `cairn lane resume ${cairnAgentId}` });
const listed = (...ids: string[]): MachineRestarts => ({ nodeId: "member", state: "listed",
  since: "2026-01-02T03:04:00.000Z", entries: ids.map(entry) });

void test("a machine with entries and no live agent lists them, and Dismiss removes one or shows why not", async () => {
  const page = await blankPage();
  await mountBlock(page, [listed("first", "second"), listed("second"), listed("second"),
    { ...listed("second"), refused: "the agent is restarting" }]);
  const block = page.getByRole("region", { name: "Not back on member" });
  const rows = block.getByRole("listitem");
  await rows.nth(1).waitFor();
  assert.match(await rows.first().textContent() ?? "", /first · pane gone · since .*cairn lane resume first/u);
  await rows.first().getByRole("button", { name: "Dismiss" }).click();
  await rows.nth(1).waitFor({ state: "detached" });
  assert.match(await rows.first().textContent() ?? "", /^second/u);
  await rows.first().getByRole("button", { name: "Dismiss" }).click();
  await block.getByRole("alert").getByText("the agent is restarting").waitFor();
  assert.equal(await rows.count(), 1);
  await page.close();
});

void test("a waiting machine is asked again until it answers otherwise, then not again", async () => {
  const page = await blankPage();
  await page.clock.install();
  await mountBlock(page, [{ nodeId: "member", state: "waiting" }, listed("first")]);
  await page.getByRole("heading", { name: "member: Waiting for Herdr" }).waitFor();
  assert.equal(await asked(page), "read;");
  await page.clock.runFor(10_000);
  await page.getByRole("listitem").waitFor();
  await page.clock.runFor(60_000);
  assert.equal(await asked(page), "read;read;");
  await page.close();
});
