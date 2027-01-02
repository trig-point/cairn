import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { chromium, type Browser, type Page } from "playwright";

import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import type { AgentRestartsClient, MachineRestarts } from "../src/shared/fleet/agent-restarts.ts";
import type { AgentRow } from "../src/shared/fleet/model.ts";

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
    const client: AgentRestartsClient = (nodeId, dismiss, act) => {
      const what = act === undefined ? dismiss ?? "read" : `${act.switchStep}=${act.switchId}`;
      document.body.dataset.asked = `${document.body.dataset.asked ?? ""}${nodeId}:${what};`;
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
        harness.createElement(fleet.AgentsNotBack, { machines: feeds, agents })))));
    let agents: unknown[] = [];
    let held: unknown = machines;
    document.addEventListener("feeds", (event) => { held = (event as CustomEvent).detail; render(held); });
    document.addEventListener("agents", (event) => { agents = (event as CustomEvent).detail as unknown[]; render(held); });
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

const switched = (cairnAgentId: string, state: "waiting" | "stopped" | "closed", paneId?: string) => ({ ...entry(cairnAgentId),
  ...(paneId === undefined ? {} : { paneId }),
  switch: { id: `id-${cairnAgentId}`, permissionMode: "bypass" as const, state,
    ...(state === "stopped" ? { reason: "start-unconfirmed" as const } : {}),
    ...(state === "closed" ? { reason: "not-stopped" as const } : {}) } });

void test("an open switch is shown with Start and Cancel by its ID, and no command to copy", async () => {
  const page = await blankPage();
  await mountBlock(page, { member: [listed(switched("here", "stopped", "w1:p1"), switched("gone", "stopped"))] });
  const row = (name: string) => page.getByRole("listitem").filter({ hasText: name });
  await row("here").getByText("Start not confirmed").waitFor();
  await row("gone").getByText("Did not come back: pane gone").waitFor();
  assert.equal(await row("gone").getByRole("button", { name: "Start" }).count(), 0);
  assert.equal(await page.getByRole("button", { name: /^(Copy|Dismiss)$/u }).count(), 0);
  await row("here").getByRole("button", { name: "Start" }).click();
  await page.waitForFunction(() => document.body.dataset.asked?.includes("member:start=id-here;"));
  await row("gone").getByRole("button", { name: "Cancel" }).click();
  await page.waitForFunction(() => document.body.dataset.asked?.includes("member:cancel=id-gone;member:read;"));
  await page.close();
});

void test("after Start the row reads as switching until the list says otherwise", async () => {
  const page = await blankPage();
  const stopped = listed(switched("here", "stopped", "w1:p1"));
  await mountBlock(page, { member: [stopped, "hold"] });
  await page.getByRole("button", { name: "Start" }).click();
  await page.getByText("Switching to bypass").waitFor();
  assert.doesNotMatch(await page.getByRole("listitem").textContent() ?? "", /since/u);
  assert.equal(await page.getByRole("button", { name: "Cancel" }).count(), 0);
  await page.evaluate(() => { document.dispatchEvent(new Event("release")); });
  // The held answer is an "off" machine with nothing listed, so the block goes away.
  await page.getByRole("region").waitFor({ state: "detached" });
  assert.equal(await asked(page), "member:read;member:start=id-here;");
  await page.close();
});

void test("a replacement switch keeps its own state while an earlier Start settles", async () => {
  const page = await blankPage();
  await page.setViewportSize({ width: 900, height: 700 });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/session-replacement-browser-harness.js`) as unknown as Harness;
    const fixtures = await import(`${origin}/src/shared/fleet/fixtureSource.ts`) as typeof import("../src/shared/fleet/fixtureSource.ts");
    const snapshot = fixtures.createFixtureSnapshot("allLive");
    const first = { id: "switch-first", permissionMode: "bypass", state: "stopped", reason: "start-refused" } as const;
    const second = { id: "switch-second", permissionMode: "bypass", state: "stopped", reason: "start-unconfirmed" } as const;
    const agent = snapshot.agents.find((candidate) => candidate.name === "invoice-retry")!;
    const initial: AgentRow = { ...agent, occurrenceId: "example-occurrence", agentKind: "claude", away: true, agentSwitch: first };
    const withAgent = (current: AgentRow) => ({ ...snapshot, agents: snapshot.agents.map((candidate) => candidate.id === agent.id ? current : candidate) });
    const source = new fixtures.FixtureFleetSource("allLive", withAgent(initial));
    document.addEventListener("replace-switch", () => source.push(withAgent({ ...initial, name: "second-switch-row", agentSwitch: second })));
    const agentRestarts: AgentRestartsClient = (nodeId, _dismiss, action) => {
      if (action === undefined) return Promise.resolve({ nodeId, state: "off" });
      document.body.setAttribute(`data-request-${action.switchId}`, "sent");
      return new Promise((resolve) => {
        document.addEventListener(`release-${action.switchId}`, () => {
          const flush = harness.act as unknown as (callback: () => Promise<void>) => Promise<void>;
          void flush(async () => { resolve({ nodeId, state: "off" }); await Promise.resolve(); })
            .then(() => { document.body.setAttribute(`data-settled-${action.switchId}`, "yes"); })
            .catch((error: unknown) => console.error("Could not settle the request", error));
        }, { once: true });
      });
    };
    const container = document.createElement("div");
    document.body.append(container);
    harness.act(() => harness.createRoot(container).render(harness.createPageStory("/agents/session-invoice-retry", "allLive", {
      fleetSource: source, agentRestarts,
    } as never)));
  }, sharedWebTestServerUrl());
  const firstNote = page.getByRole("group", { name: "Permission switch of invoice-retry" });
  await firstNote.getByRole("button", { name: "Start" }).click();
  await firstNote.getByText("Switching to bypass").waitFor();
  await page.evaluate(() => { document.dispatchEvent(new Event("replace-switch")); });
  const note = page.getByRole("group", { name: "Permission switch of second-switch-row" });
  await note.waitFor();
  assert.equal(await note.getByRole("status").textContent(), "Start not confirmed");
  assert.equal(await note.getByRole("button", { name: "Start" }).count(), 1);
  assert.equal(await note.getByRole("button", { name: "Cancel" }).count(), 1);
  const menuReason = async () => {
    await page.locator('[data-agent-name="second-switch-row"]').click({ button: "right" });
    await page.getByRole("menuitem", { name: "Permissions" }).hover();
    const item = page.getByRole("menuitem", { name: "Switch to bypass permissions" });
    await item.waitFor();
    const reason = await item.getAttribute("title");
    await page.keyboard.press("Escape");
    if (await page.locator("[data-rail-row-menu]").count() > 0) await page.keyboard.press("Escape");
    await page.locator("[data-rail-row-menu]").waitFor({ state: "detached" });
    return reason;
  };
  assert.equal(await menuReason(), "Start not confirmed");
  await note.getByRole("button", { name: "Start" }).click();
  await note.getByText("Switching to bypass").waitFor();
  await page.waitForFunction(() => document.body.getAttribute("data-request-switch-second") === "sent");
  await page.evaluate(() => { document.dispatchEvent(new Event("release-switch-first")); });
  await page.waitForFunction(() => document.body.getAttribute("data-settled-switch-first") === "yes");
  assert.equal(await note.getByRole("status").textContent(), "Switching to bypass");
  assert.equal(await menuReason(), "Restarting");
  await page.evaluate(() => { document.dispatchEvent(new Event("release-switch-second")); });
  await page.waitForFunction(() => document.body.getAttribute("data-settled-switch-second") === "yes");
  await note.getByText("Start not confirmed").waitFor();
  assert.equal(await note.getByRole("button", { name: "Cancel" }).count(), 1);
  await page.close();
});

void test("a machine with restarts off still lists its open switches", async () => {
  const page = await blankPage();
  await mountBlock(page, { member: [{ ...listed(switched("here", "stopped", "w1:p1")), state: "off" }] });
  await page.getByRole("button", { name: "Start" }).waitFor();
  assert.equal(await page.getByRole("listitem").count(), 1);
  await page.close();
});

void test("a refused Cancel says so, and a closed switch leaves the entry dismissable", async () => {
  const page = await blankPage();
  const both = listed(switched("open", "waiting", "w1:p1"), switched("over", "closed", "w1:p2"));
  await mountBlock(page, { member: [both, { ...both, refused: "busy" }, both] });
  const row = (name: string) => page.getByRole("listitem").filter({ hasText: name });
  await row("over").getByText("Not switched: the agent did not stop").waitFor();
  await row("over").getByRole("button", { name: "Dismiss" }).waitFor();
  await row("open").getByRole("button", { name: "Cancel" }).click();
  await row("open").getByRole("alert").getByText("Not cancelled").waitFor();
  assert.equal(await row("open").getByRole("button", { name: "Cancel" }).count(), 1);
  await page.close();
});

void test("the list is read again when an agent's saved switch changes", async () => {
  const page = await blankPage();
  await mountBlock(page, { member: [listed(entry("first"))] });
  await page.getByRole("listitem").waitFor();
  const change = (state: string) => page.evaluate((value) => {
    document.dispatchEvent(new CustomEvent("agents", { detail: [{ id: "t1", machine: "member", agentSwitch: { id: "s1", state: value } }] }));
  }, state);
  await change("waiting");
  await page.waitForFunction(() => document.body.dataset.asked === "member:read;".repeat(2));
  await change("closed");
  await page.waitForFunction(() => document.body.dataset.asked === "member:read;".repeat(3));
  assert.equal(await asked(page), "member:read;".repeat(3));
  await page.close();
});

void test("a phone's agent list shows a running agent's open switch and cancels it by its ID", async () => {
  const page = await blankPage();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.evaluate(async (origin) => {
    const harness = await import(`${origin}/session-replacement-browser-harness.js`) as unknown as Harness;
    const fixtures = await import(`${origin}/src/shared/fleet/fixtureSource.ts`) as unknown as {
      createFixtureSnapshot: (scenario: string) => { agents: Record<string, unknown>[] } };
    const snapshot = fixtures.createFixtureSnapshot("allLive");
    const agents = snapshot.agents.map((agent, index) => index === 0
      ? { ...agent, agentSwitch: { id: "switch-1", permissionMode: "bypass", state: "waiting" } }
      // A finished switch has no line, so its row gets no frame.
      : index === 1 ? { ...agent, agentSwitch: { id: "switch-2", permissionMode: "bypass", state: "switched" } } : agent);
    const container = document.createElement("div");
    document.body.append(container);
    harness.act(() => harness.createRoot(container).render(harness.createPageStory("/", "allLive", {
      snapshot: { ...snapshot, agents },
      agentRestarts: (nodeId: string, _dismiss?: string, act?: { switchId: string; switchStep: string }) => {
        if (act !== undefined) document.body.dataset.acted = `${act.switchStep}=${act.switchId}`;
        return Promise.resolve({ nodeId, state: "listed", since: "2026-01-02T03:04:00.000Z", entries: [] });
      },
    } as never)));
  }, sharedWebTestServerUrl());
  const note = page.getByRole("group", { name: /^Permission switch of / });
  await note.getByText("Switching to bypass").waitFor();
  assert.equal(await page.locator(".fleet-dashboard__switched").count(), 1);
  await note.getByRole("button", { name: "Cancel" }).click();
  await page.waitForFunction(() => document.body.dataset.acted !== undefined);
  assert.equal(await page.locator("body").getAttribute("data-acted"), "cancel=switch-1");
  await page.close();
});

void test("a switch that a running agent's row shows is not listed as not back", async () => {
  const page = await blankPage();
  await mountBlock(page, { member: [listed(switched("running", "waiting", "w1:p1"), switched("ended", "stopped", "w1:p3"),
    switched("away", "stopped", "w1:p2"))] });
  const rows = page.getByRole("listitem");
  await rows.nth(2).waitFor();
  await page.evaluate(() => {
    document.dispatchEvent(new CustomEvent("agents", { detail: [
      { id: "t1", machine: "member", sessionId: "s1", agentSwitch: { id: "id-running", state: "waiting" } },
      // Its agent ended and it is still listed, with no session.
      { id: "t3", machine: "member", sessionId: null, agentSwitch: { id: "id-ended", state: "stopped" } }] }));
  });
  await rows.nth(2).waitFor({ state: "detached" });
  assert.match(await rows.first().textContent() ?? "", /^ended/u);
  assert.equal(await rows.first().getByRole("button", { name: "Start" }).count(), 1);
  await page.close();
});

void test("Not started is said only on a refusal, with the list sent beside it, and goes when the switch changes", async () => {
  const page = await blankPage();
  await page.clock.install();
  const stopped = listed(switched("here", "stopped", "w1:p1"));
  const waiting = listed(switched("here", "waiting", "w1:p1"));
  await mountBlock(page, { member: [stopped, { ...silent, unconfirmed: true }, stopped, { ...stopped, refused: "busy" }, waiting] });
  const start = page.getByRole("button", { name: "Start" });
  await start.click();
  await page.getByRole("alert").getByText("Not confirmed").waitFor();
  await start.click();
  await page.getByRole("alert").getByText("Not started").waitFor();
  await page.clock.runFor(10_000);
  await page.getByText("Switching to bypass").waitFor();
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.close();
});
