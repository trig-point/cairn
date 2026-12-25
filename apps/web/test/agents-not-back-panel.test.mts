import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import type { AgentRestartsClient, MachineRestarts } from "../src/shared/fleet/agent-restarts.ts";

interface Harness {
  readonly act: (callback: () => void) => void;
  readonly QueryClient: new () => object;
  readonly QueryClientProvider: unknown;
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
        entries: [{ cairnAgentId: "lost", name: "lost-lane", kind: "claude", reason: "no saved conversation for its folder", working: false }] }),
    })));
  }, sharedWebTestServerUrl());
  const block = page.getByRole("region", { name: /^Not back on / }).first();
  await block.getByText("lost-lane").waitFor();
  assert.match(await block.textContent() ?? "", /no saved conversation for its folder/u);
  await page.close();
});

type Reply = MachineRestarts | "fail" | "hold";
interface Machine { readonly machine: string; readonly feed: "live" | "unreachable"; readonly since: null }

const live = (machine: string): Machine => ({ machine, feed: "live", since: null });

/**
 * Mounts the block for machines that list no agent. Each answers from its replies in order, the last one
 * repeating; "hold" answers only when the page sends a "release" event.
 */
async function mountBlock(page: Page, replies: Record<string, Reply[]>, machines = [live("member")]): Promise<void> {
  await page.evaluate(async ({ origin, replies, machines }) => {
    const harness = await import(`${origin}/session-replacement-browser-harness.js`) as unknown as Harness;
    const fleet = await import(`${origin}/src/features/fleet/index.ts`) as unknown as { AgentsNotBack: unknown; AgentRestartsProvider: unknown };
    const client: AgentRestartsClient = (nodeId, dismiss) => {
      document.body.dataset.asked = `${document.body.dataset.asked ?? ""}${nodeId}:${dismiss ?? "read"};`;
      const queue = replies[nodeId] as Reply[];
      const next = (queue.length > 1 ? queue.shift() : queue[0]) as Reply;
      if (next === "fail") return Promise.reject(new Error("socket detail"));
      if (next === "hold") {
        return new Promise((resolve) => document.addEventListener("release",
          () => resolve({ nodeId, state: "off" }), { once: true }));
      }
      return Promise.resolve(next);
    };
    const container = document.createElement("div");
    document.body.append(container);
    const root = harness.createRoot(container);
    const queries = new harness.QueryClient();
    const render = (feeds: unknown) => harness.act(() => root.render(harness.createElement(harness.QueryClientProvider, { client: queries },
      harness.createElement(fleet.AgentRestartsProvider, { value: client },
        harness.createElement(fleet.AgentsNotBack, { machines: feeds, agents: [] })))));
    document.addEventListener("feeds", (event) => render((event as CustomEvent).detail));
    render(machines);
  }, { origin: sharedWebTestServerUrl(), replies, machines });
}

const feeds = (page: Page, machines: Machine[]) =>
  page.evaluate((detail) => { document.dispatchEvent(new CustomEvent("feeds", { detail })); }, machines);
const asked = async (page: Page): Promise<string> => await page.locator("body").getAttribute("data-asked") ?? "";

const entry = (cairnAgentId: string, reason = "no pane") => ({ cairnAgentId, name: cairnAgentId, kind: "claude", reason,
  working: true, command: `cairn lane resume ${cairnAgentId}` });
const listed = (...entries: ReturnType<typeof entry>[]): MachineRestarts => ({ nodeId: "member", state: "listed",
  since: "2026-01-02T03:04:00.000Z", entries });
const silent: MachineRestarts = { nodeId: "member", state: "no-answer", reason: "not connected" };
const waiting: MachineRestarts = { nodeId: "member", state: "waiting" };

void test("a machine with entries and no live agent lists them, and Dismiss removes the one it names or says it did not", async () => {
  const page = await blankPage();
  await mountBlock(page, { member: [listed(entry("first"), entry("second")), listed(entry("second")),
    { ...listed(entry("second")), refused: "still waiting for Herdr" }] });
  const block = page.getByRole("region", { name: "Not back on member" });
  const rows = block.getByRole("listitem");
  await rows.nth(1).waitFor();
  assert.match(await rows.first().textContent() ?? "", /first · no pane · since Jan .*cairn lane resume first/u);
  await rows.first().getByRole("button", { name: "Dismiss" }).click();
  await rows.nth(1).waitFor({ state: "detached" });
  assert.match(await rows.first().textContent() ?? "", /^second/u);
  await rows.first().getByRole("button", { name: "Dismiss" }).click();
  assert.equal(await block.getByRole("alert").textContent(), "Not dismissed");
  assert.equal(await rows.count(), 1);
  assert.equal(await asked(page), "member:read;member:first;member:second;");
  await page.close();
});

void test("a dismissal that fails reads the list again", async () => {
  const page = await blankPage();
  await mountBlock(page, { member: [listed(entry("first")), "fail", listed()] });
  await page.getByRole("button", { name: "Dismiss" }).click();
  await page.getByRole("region").waitFor({ state: "detached" });
  assert.equal(await asked(page), "member:read;member:first;member:read;");
  await page.close();
});

void test("Not dismissed stays with its own entry while other entries are dismissed", async () => {
  const page = await blankPage();
  const [first, second, third] = [entry("first"), entry("second"), entry("third")];
  const all = listed(first, second, third);
  await mountBlock(page, { member: [all, "fail", all, silent, all, listed(first, second), listed(second)] });
  const row = (name: string) => page.getByRole("listitem").filter({ hasText: `cairn lane resume ${name}` });
  const dismiss = (name: string) => row(name).getByRole("button", { name: "Dismiss" }).click();
  await dismiss("first");
  await row("first").getByRole("alert").getByText("Not dismissed").waitFor();
  await dismiss("second");
  await row("second").getByRole("alert").getByText("Not dismissed").waitFor();
  assert.equal(await row("first").getByRole("alert").count(), 1);
  await dismiss("third");
  await row("third").waitFor({ state: "detached" });
  assert.equal(await page.getByRole("alert").count(), 2);
  await dismiss("first");
  await row("first").waitFor({ state: "detached" });
  assert.equal(await row("second").getByRole("alert").count(), 1);
  await page.close();
});

void test("a failed first read from a live machine is asked again by itself", async () => {
  const page = await blankPage();
  await page.clock.install();
  await mountBlock(page, { member: ["fail", silent, listed(entry("first"))] });
  await page.getByRole("alert").getByText("No answer").waitFor();
  await page.clock.runFor(10_000);
  await page.waitForFunction(() => document.body.dataset.asked === "member:read;member:read;");
  await page.getByRole("alert").getByText("No answer").waitFor();
  await page.clock.runFor(10_000);
  await page.getByRole("listitem").waitFor();
  await page.clock.runFor(60_000);
  assert.equal(await asked(page), "member:read;".repeat(3));
  await page.close();
});

void test("a Dismiss answered waiting goes on reading until the list is back", async () => {
  const page = await blankPage();
  await page.clock.install();
  await mountBlock(page, { member: [listed(entry("first"), entry("second")), waiting, listed(entry("second"))] });
  await page.getByRole("listitem").filter({ hasText: "resume first" }).getByRole("button", { name: "Dismiss" }).click();
  await page.getByRole("heading", { name: "member: Restarting agents" }).waitFor();
  await page.clock.runFor(10_000);
  await page.getByRole("listitem").waitFor();
  assert.equal(await asked(page), "member:read;member:first;member:read;");
  await page.close();
});

void test("a silent machine keeps what was listed, and one that is offline with nothing listed adds no line", async () => {
  const page = await blankPage();
  const away: Machine = { machine: "away", feed: "unreachable", since: null };
  await mountBlock(page, { member: [listed(entry("first")), silent, listed(entry("first"))], quiet: ["fail"], away: ["fail"] },
    [live("member"), live("quiet"), away]);
  await page.getByRole("region", { name: "Not back on quiet" }).getByRole("alert").getByText("No answer").waitFor();
  await feeds(page, [{ machine: "member", feed: "unreachable", since: null }, live("quiet"), away]);
  const block = page.getByRole("region", { name: "Not back on member" });
  await block.getByRole("alert").getByText("No answer", { exact: true }).waitFor();
  assert.equal(await block.getByRole("listitem").count(), 1);
  assert.equal(await page.getByRole("region", { name: "Not back on away" }).count(), 0);
  await feeds(page, [live("member"), live("quiet"), away]);
  await block.getByRole("alert").waitFor({ state: "detached" });
  await page.close();
});

void test("a waiting machine is asked again, through a failed read, until it answers otherwise", async () => {
  const page = await blankPage();
  await page.clock.install();
  await mountBlock(page, { member: [waiting, "fail", silent, listed(entry("first"))] });
  await page.getByRole("heading", { name: "member: Restarting agents" }).waitFor();
  for (const reads of [2, 3]) {
    await page.clock.runFor(10_000);
    await page.getByRole("alert").waitFor();
    assert.equal(await asked(page), "member:read;".repeat(reads));
  }
  await page.clock.runFor(10_000);
  await page.getByRole("listitem").waitFor();
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.clock.runFor(60_000);
  assert.equal(await asked(page), "member:read;".repeat(4));
  await page.close();
});

void test("an entry still being restarted is read again until its reason is final", async () => {
  const page = await blankPage();
  await page.clock.install();
  await mountBlock(page, { member: [listed(entry("first", "restarting")), listed(entry("first", "waiting")),
    listed(entry("first", "waiting for you"))] });
  const row = page.getByRole("listitem");
  await row.getByText("first · restarting").waitFor();
  await page.clock.runFor(10_000);
  await row.getByText("first · waiting ·").waitFor();
  await page.clock.runFor(10_000);
  await row.getByText("first · waiting for you").waitFor();
  await page.clock.runFor(60_000);
  assert.equal(await asked(page), "member:read;".repeat(3));
  await page.close();
});

void test("a change during a read reads again, and the older answer is dropped", async () => {
  const page = await blankPage();
  await mountBlock(page, { member: ["hold", listed(entry("first"))] });
  await page.waitForFunction(() => document.body.dataset.asked === "member:read;");
  await feeds(page, [{ machine: "member", feed: "unreachable", since: null }]);
  await page.getByRole("listitem").waitFor();
  await page.evaluate(() => { document.dispatchEvent(new Event("release")); });
  await feeds(page, [live("member")]);
  await page.waitForFunction(() => document.body.dataset.asked === "member:read;".repeat(3));
  assert.equal(await page.getByRole("listitem").count(), 1);
  await page.close();
});
