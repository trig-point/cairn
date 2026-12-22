import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser, type Page } from "playwright";

import { clientMessageSchema, parseServerMessage, type ClientMessage } from "@cairn/contract";

import { createTerminalTransport } from "../src/features/transport/terminals.ts";
import type { TerminalClient } from "../src/shared/fleet/terminals.ts";
import type { TerminalFormProps } from "../src/features/spawn/components/TerminalForm.tsx";
import type { FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";

let formModule!: { TerminalForm: ComponentType<TerminalFormProps> };
let groupModule!: typeof import("../src/features/fleet/components/TerminalGroup.tsx");
let contextModule!: typeof import("../src/shared/fleet/terminals.ts");

before(async function loadTerminalComponents() {
  [formModule, groupModule, contextModule] = await loadWebSsrModules([
    "/src/features/spawn/components/TerminalForm.tsx",
    "/src/features/fleet/components/TerminalGroup.tsx",
    "/src/shared/fleet/terminals.ts",
  ]) as [typeof formModule, typeof groupModule, typeof contextModule];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const ROW = { id: "one", nodeId: "mac", folder: "/work/build", label: "build", openedAt: 1, state: "open",
  paneId: "p1", terminalId: "t1" } as const;

function connected() {
  const sent: ClientMessage[] = [];
  // The schema drops unknown keys, so the frame is kept as it was sent and only checked against it.
  const transport = createTerminalTransport((text) => {
    const frame = JSON.parse(text) as ClientMessage;
    clientMessageSchema.parse(frame);
    sent.push(frame);
    return true;
  });
  transport.connect();
  transport.client.subscribe(() => undefined);
  const listRequest = sent[0];
  assert.equal(listRequest?.type, "terminal.list.subscribe");
  const receive = (message: Record<string, unknown>) => transport.receive(parseServerMessage(message));
  const list = (...terminals: unknown[]) => receive({ type: "terminal.list", requestId: listRequest.requestId, terminals });
  const lastId = () => (sent.at(-1) as Readonly<{ requestId: string }>).requestId;
  const openId = () => sent.findLast((message) => message.type === "terminal.open")?.id;
  return { sent, transport, client: transport.client, receive, list, listRequest, lastId, openId };
}
const FIELDS = { nodeId: "mac", workingDirectory: "build" } as const;

void test("nothing is asked for until a page shows terminals", () => {
  const sent: ClientMessage[] = [];
  const transport = createTerminalTransport((text) => { sent.push(clientMessageSchema.parse(JSON.parse(text))); return true; });
  transport.connect();
  assert.equal(sent.length, 0);
  transport.client.subscribe(() => undefined);
  transport.client.subscribe(() => undefined);
  assert.deepEqual(sent.map((message) => message.type), ["terminal.list.subscribe"]);
});

void test("an open on a page without the Terminals group asks for the list while it waits", async () => {
  const sent: ClientMessage[] = [];
  const transport = createTerminalTransport((text) => { sent.push(clientMessageSchema.parse(JSON.parse(text))); return true; });
  transport.connect();
  const opening = transport.client.open(FIELDS);
  const request = sent[0];
  assert.equal(request?.type, "terminal.open");
  const reply = { type: "terminal.opened", requestId: request.requestId, terminal: ROW };
  transport.receive(parseServerMessage(reply));
  assert.equal(await opening, null);
  assert.deepEqual(sent.map((message) => message.type), ["terminal.open", "terminal.list.subscribe"]);
});

void test("the list is asked for on each connection and dropped with it", () => {
  const { transport, client, list, sent } = connected();
  assert.equal(client.view(), undefined);
  assert.equal(list(ROW), true);
  assert.deepEqual(client.view(), { terminals: [ROW] });
  transport.disconnect();
  assert.equal(client.view(), undefined);
  transport.connect();
  assert.deepEqual(sent.map((message) => message.type), ["terminal.list.subscribe", "terminal.list.subscribe"]);
});

void test("a sign-in that ends takes the list away", () => {
  const { client, list, receive, listRequest } = connected();
  list(ROW);
  receive({ type: "error", requestId: listRequest.requestId, code: "unauthorized", message: "Operator sign-in required" });
  assert.equal(client.view(), undefined);
});

void test("a closed terminal leaves the list", async () => {
  const { sent, client, list, receive, lastId } = connected();
  list(ROW);
  const closing = client.close("one");
  assert.deepEqual(sent.at(-1), { type: "terminal.close", requestId: lastId(), id: "one" });
  list();
  receive({ type: "terminal.closed", requestId: lastId(), id: "one", alreadyGone: false });
  assert.equal(await closing, null);
  assert.deepEqual(client.view(), { terminals: [] });
});

void test("an open sends the machine, the folder and the label only", async () => {
  const { sent, client, receive, lastId, openId } = connected();
  const opening = client.open({ ...FIELDS, label: "build" });
  assert.deepEqual(sent.at(-1), { type: "terminal.open", requestId: lastId(), id: openId(), ...FIELDS, label: "build" });
  receive({ type: "terminal.opened", requestId: lastId(), terminal: ROW });
  assert.equal(await opening, null);
});

void test("a lost connection ends a close, and no open", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { transport, client } = connected();
  let ended: string | null | undefined;
  const opening = client.open(FIELDS).then((problem) => { ended = problem; });
  const closing = client.close("two");
  transport.disconnect();
  assert.equal(await closing, "Terminal close not confirmed");
  assert.equal(ended, undefined);
  context.mock.timers.tick(30_000);
  await opening;
  assert.equal(ended, "Terminal open not confirmed");
});

const feed = (fields: Partial<MachineFeed>): MachineFeed => ({ machine: "mac", machineName: "m1", feed: "live", since: null, ...fields });

function renderForm(machineFeed: MachineFeed): string {
  const snapshot: FleetSnapshot = { agents: [], feeds: [machineFeed], departures: [], transport: { state: "live", since: null, reason: null } };
  return renderToStaticMarkup(createElement(formModule.TerminalForm, { snapshot, initialDraft: { nodeId: "mac", workingDirectory: "build" } }));
}
const submitOff = (markup: string): boolean => /<button[^>]*type="submit"[^>]*disabled=""/u.test(markup);

void test("a machine without terminal support says to update Cairn there", () => {
  const without = renderForm(feed({ actionCapabilities: ["pane.input"] }));
  assert.ok(without.includes("Update Cairn on m1"));
  assert.ok(submitOff(without));
});

void test("a machine that has not said what it can do shows no update text and no usable button", () => {
  const unsaid = renderForm(feed({ actionCapabilities: [] }));
  assert.ok(!unsaid.includes("Update Cairn"));
  assert.ok(submitOff(unsaid));
});

void test("an offline machine cannot be chosen", () => {
  const offline = renderForm(feed({ feed: "dropped", since: "2026-12-22T00:00:00.000Z" }));
  assert.match(offline, /<option[^>]*value="mac"[^>]*disabled=""/u);
  assert.ok(submitOff(offline));
});

void test("a retry uses the same ID, and other fields or a confirmed open a new one", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { sent, client, receive, lastId, openId } = connected();
  const retried = async () => {
    const opening = client.open(FIELDS);
    context.mock.timers.tick(30_000);
    await opening;
    return openId();
  };
  const first = await retried();
  assert.equal(await retried(), first);
  const confirmed = client.open(FIELDS);
  receive({ type: "terminal.opened", requestId: lastId(), terminal: { ...ROW, id: first } });
  await confirmed;
  const next = await retried();
  assert.notEqual(next, first);
  void client.open({ ...FIELDS, workingDirectory: "other" });
  assert.notEqual(openId(), next);
  assert.ok(sent.every((message) => !("label" in message)));
});

const renderGroup = (client: TerminalClient): string => renderToStaticMarkup(createElement(contextModule.TerminalProvider,
  { value: client }, createElement(groupModule.TerminalGroup, { feeds: [feed({})] })));

void test("a signed-out viewer gets no Terminals group", () => {
  const { client, receive, listRequest } = connected();
  assert.equal(renderGroup(client), "");
  receive({ type: "error", requestId: listRequest.requestId, code: "unauthorized", message: "Operator sign-in required" });
  assert.equal(renderGroup(client), "");
});

void test("a rail row shows label, machine and opening, and builds no agent route", () => {
  const { client, list } = connected();
  const unopened = { id: "two", nodeId: "mac", folder: "/work/logs", label: "logs", openedAt: 2, state: "pending" };
  list(ROW, unopened);
  const markup = renderGroup(client);
  assert.match(markup, />build<.*>m1<.*>logs<.*>m1 · opening</su);
  assert.doesNotMatch(markup, /href=|\/agents\//u);
  assert.equal([...markup.matchAll(/<button[^>]*disabled=""/gu)].length, 1);
});

void test("a closed terminal leaves the rail", () => {
  const { client, list } = connected();
  list(ROW);
  assert.ok(renderGroup(client).includes(">build<"));
  list();
  assert.equal(renderGroup(client), "");
});


void test("a refused open and close answer with the sidecar's words", async () => {
  const { client, receive, lastId } = connected();
  const opening = client.open({ nodeId: "mac", workingDirectory: "nowhere" });
  receive({ type: "error", requestId: lastId(), code: "validation-failed", message: "Folder is invalid" });
  const closing = client.close("one");
  receive({ type: "error", requestId: lastId(), code: "not-found", message: "Close this terminal in Herdr" });
  assert.deepEqual([await opening, await closing], ["Folder is invalid", "Close this terminal in Herdr"]);
});

void test("a pending or unconfirmed reply ends nothing, and after thirty seconds the list names it", async (context) => {
  context.mock.timers.enable({ apis: ["setTimeout"] });
  const { client, list, receive, lastId, openId } = connected();
  let ended: string | null | undefined;
  const opening = client.open(FIELDS).then((problem) => { ended = problem; });
  receive({ type: "terminal.opened", requestId: lastId(), terminal: { ...ROW, id: openId(), state: "pending" } });
  receive({ type: "error", requestId: lastId(), code: "delivery-unconfirmed", message: "Terminal open not confirmed" });
  list({ ...ROW, id: openId(), state: "pending" });
  context.mock.timers.tick(29_999);
  await Promise.resolve();
  assert.equal(ended, undefined);
  context.mock.timers.tick(1);
  await opening;
  assert.equal(ended, "Terminal is still opening");
});

let browser: Browser;
before(async () => { browser = await chromium.launch({ headless: true }); }, { timeout: WEB_TEST_HANG_CEILING_MS });
after(async () => { await browser.close(); });

interface PageWire {
  readonly sent: ClientMessage[];
  receive(message: Record<string, unknown>): Promise<void>;
  reconnect(): Promise<void>;
}
declare global {
  interface Window { terminalWire: PageWire }
}

/** The real Spawn page over the real terminal transport, so a click and a lost reply are what a browser does. */
async function mountSpawnPage(width = 1280): Promise<Page> {
  const page = await browser.newPage({ viewport: { width, height: 800 } });
  await page.addInitScript("window.IS_REACT_ACT_ENVIRONMENT = true");
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async (origin) => {
    const load = async <Module,>(path: string) => await import(`${origin}${path}`) as Module;
    const { act, createElement, createRoot } = await load<{
      act: (callback: () => void) => Promise<void>;
      createElement: (type: unknown, props?: unknown, ...children: unknown[]) => ReactNode;
      createRoot: (container: HTMLElement) => { render: (children: ReactNode) => void };
    }>("/sign-out-shell-browser-harness.js");
    const story = await load<typeof import("../src/app/pages/storySupport.tsx")>("/src/app/pages/storySupport.tsx");
    const context = await load<typeof import("../src/shared/fleet/terminals.ts")>("/src/shared/fleet/terminals.ts");
    const transports = await load<typeof import("../src/features/transport/terminals.ts")>("/src/features/transport/terminals.ts");
    const fixtures = await load<typeof import("../src/shared/fleet/fixtureSource.ts")>("/src/shared/fleet/fixtureSource.ts");
    await load("/src/styles.css");
    const sent: ClientMessage[] = [];
    const transport = transports.createTerminalTransport((text) => { sent.push(JSON.parse(text) as ClientMessage); return true; });
    transport.connect();
    const base = fixtures.createFixtureSnapshot("allLive");
    const snapshot = { ...base, feeds: base.feeds.map((machineFeed) => ({ ...machineFeed, terminals: true, bypass: "allowed" as const,
      actionCapabilities: ["workspace.create", "agent.start", "pane.occupancy", "pane.readiness", "pane.close", "directory.list"] })) };
    const container = document.createElement("div");
    document.body.append(container);
    await act(() => createRoot(container).render(createElement(context.TerminalProvider, { value: transport.client },
      story.createPageStory("/agents/new", "allLive", { snapshot }))));
    window.terminalWire = {
      sent,
      receive: (message) => act(() => { transport.receive(message as never); }),
      reconnect: () => act(() => { transport.disconnect(); transport.connect(); }),
    };
  }, sharedWebTestServerUrl());
  return page;
}

async function fillTerminalForm(page: Page) {
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  const form = page.getByRole("region", { name: "Open terminal" });
  const machine = form.getByRole("combobox");
  await machine.selectOption(await machine.locator("option").nth(1).getAttribute("value"));
  await form.getByPlaceholder("/workspace/project").fill("/workspace/build");
  return { form, folder: form.getByPlaceholder("/workspace/project"), submit: form.getByRole("button", { name: "Open terminal" }) };
}

const showList = (page: Page, ...terminals: unknown[]) => page.evaluate(async (rows) => {
  const asked = window.terminalWire.sent.findLast((message) => message.type === "terminal.list.subscribe") as Readonly<{ requestId: string }>;
  await window.terminalWire.receive({ type: "terminal.list", requestId: asked.requestId, terminals: rows });
}, terminals);

const answer = (page: Page, message: Record<string, unknown>) => page.evaluate((reply) => window.terminalWire.receive(reply), message);
const openRequests = (page: Page) => page.evaluate(() => window.terminalWire.sent.flatMap((message) =>
  message.type === "terminal.open" ? [{ id: message.id, requestId: message.requestId }] : []));
async function viaMenu(page: Page, walk: string) {
  await page.locator('[data-walk="app-menu"]').click();
  await page.locator(`[data-walk="${walk}"]`).click();
}

void test("after a lost reply the form stays locked until the list shows the terminal open", async () => {
  const page = await mountSpawnPage();
  const { form, submit } = await fillTerminalForm(page);
  await submit.click();
  const [first] = await openRequests(page);
  await page.evaluate(() => window.terminalWire.reconnect());
  assert.equal(await form.getByRole("textbox").last().isDisabled(), true);
  await showList(page, { ...ROW, id: first?.id });
  assert.equal(await form.getByRole("status").textContent(), "Terminal opened");
  await page.close();
});

void test("a late reply to an answered open writes nothing over the next one", async () => {
  const page = await mountSpawnPage();
  const { form, submit } = await fillTerminalForm(page);
  await submit.click();
  const [first] = await openRequests(page);
  await showList(page, { ...ROW, id: first?.id });
  await form.getByText("Terminal opened").waitFor();
  await form.getByRole("textbox").last().fill("next");
  await submit.click();
  await answer(page, { type: "terminal.opened", requestId: first?.requestId, terminal: { ...ROW, id: first?.id } });
  assert.equal(await form.getByText("Terminal opened").count(), 0);
  await page.close();
});

void test("leaving the page and coming back uses the same ID for the same fields", async () => {
  const page = await mountSpawnPage();
  await (await fillTerminalForm(page)).submit.click();
  await viaMenu(page, "agents-nav");
  await viaMenu(page, "spawn-nav");
  await (await fillTerminalForm(page)).submit.click();
  const ids = (await openRequests(page)).map((request) => request.id);
  assert.equal(new Set(ids).size, 1);
  await page.close();
});

void test("switching to the agent form and back keeps both drafts", async () => {
  const page = await mountSpawnPage();
  const agentMachine = page.locator("#spawn-machine");
  await agentMachine.selectOption(await agentMachine.locator("option").nth(1).getAttribute("value"));
  await page.locator("#spawn-bypass").check();
  const { folder } = await fillTerminalForm(page);
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  assert.equal(await page.locator("#spawn-bypass").isChecked(), true);
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  assert.equal(await folder.inputValue(), "/workspace/build");
  await page.close();
});

void test("a hidden folder picker takes no keys", async () => {
  const page = await mountSpawnPage();
  const agentMachine = page.locator("#spawn-machine");
  await agentMachine.selectOption(await agentMachine.locator("option").nth(1).getAttribute("value"));
  await page.locator('[data-walk="spawn-working-directory"]').locator("..").getByRole("button", { name: "browse" }).click();
  const panel = page.locator('[data-walk="spawn-working-directory-panel"]');
  await panel.waitFor();
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Agent", exact: true }).click();
  assert.equal(await panel.count(), 1);
  await page.close();
});

void test("on a phone the hidden Terminal form asks for no list", async () => {
  const page = await mountSpawnPage(390);
  await page.locator("#spawn-machine").waitFor();
  assert.deepEqual(await page.evaluate(() => window.terminalWire.sent.map((message) => message.type)), []);
  await page.close();
});

void test("a confirmation does not come back with the list after a reconnect", async () => {
  const page = await mountSpawnPage();
  await showList(page, ROW);
  const rail = page.getByRole("complementary", { name: "Fleet" });
  await rail.getByRole("button", { name: "Close build" }).click();
  await page.evaluate(() => window.terminalWire.reconnect());
  await showList(page, ROW);
  assert.equal(await rail.getByText("Close build?").count(), 0);
  await page.close();
});

void test("focus returns to the Close button after Cancel, and stays in the rail after a close", async () => {
  const page = await mountSpawnPage();
  await showList(page, ROW);
  const rail = page.getByRole("complementary", { name: "Fleet" });
  const close = rail.getByRole("button", { name: "Close build" });
  await close.click();
  await rail.getByRole("button", { name: "Cancel" }).click();
  assert.equal(await close.evaluate((button) => button === document.activeElement), true);
  await close.click();
  await rail.getByText("Close build?").waitFor();
  await rail.getByRole("button", { name: "Close", exact: true }).click();
  await showList(page);
  assert.equal(await rail.evaluate((aside) => aside.contains(document.activeElement)), true);
  await page.close();
});
