import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Page } from "playwright";

import { clientMessageSchema, parseServerMessage, type ClientMessage } from "@cairn/contract";

import { createTerminalTransport } from "../src/features/transport/terminals.ts";
import type { TerminalClient } from "../src/shared/fleet/terminals.ts";
import type { TerminalFormProps } from "../src/features/spawn/components/TerminalForm.tsx";
import type { FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { LAYOUT_VIEWPORTS } from "./support/layout-viewports.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { browser, launchBrowser } from "./support/launched-browser.mts";
import { answerAttach, emit, mountTerminalPage, nthSent, ROW, sentOf, typedOf, typingPage, type Wire } from "./support/terminal-page.mts";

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
  assert.deepEqual(client.view(), { terminals: [], denied: true });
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
  const first = openId();
  const second = client.open({ ...FIELDS, label: "build" });
  assert.notEqual(openId(), first);
  receive({ type: "terminal.opened", requestId: lastId(), terminal: ROW });
  assert.equal(await second, null);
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
  assert.equal(ended, "Not confirmed. Check Terminals first.");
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

const renderGroup = (client: TerminalClient): string => renderToStaticMarkup(createElement(contextModule.TerminalProvider,
  { value: client }, createElement(groupModule.TerminalGroup, { feeds: [feed({})] })));

void test("a signed-out viewer gets no Terminals group", () => {
  const { client, receive, listRequest } = connected();
  assert.equal(renderGroup(client), "");
  receive({ type: "error", requestId: listRequest.requestId, code: "unauthorized", message: "Operator sign-in required" });
  assert.equal(renderGroup(client), "");
});

void test("a rail row shows label, machine and opening, and leads to its terminal page", () => {
  const { client, list } = connected();
  const unopened = { id: "two", nodeId: "mac", folder: "/work/logs", label: "logs", openedAt: 2, state: "pending" };
  list(ROW, unopened);
  const markup = renderGroup(client);
  assert.match(markup, />build<.*>m1<.*>logs<.*>m1 · opening</su);
  assert.deepEqual([...markup.matchAll(/href="([^"]*)"/gu)].map((match) => match[1]), ["/terminals/one", "/terminals/two"]);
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

void test("a pending or unconfirmed reply ends nothing, and after thirty seconds even a pending row reads not confirmed", async (context) => {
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
  assert.equal(ended, "Not confirmed. Check Terminals first.");
});

launchBrowser();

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

void test("a scrollback read names the terminal and lands in the terminals' own store", () => {
  const { client, receive, sent, lastId } = connected();
  assert.notEqual(client.recent.readRecent("terminal", "one"), null);
  assert.deepEqual(sent.at(-1), { type: "terminal.recent.read", requestId: lastId(), id: "one" });
  receive({ type: "terminal.recent", requestId: lastId(), id: "one", text: "first\r\nsecond\r\n", truncated: false });
  const read = client.recent.store.get("terminal", "one");
  assert.deepEqual(read?.kind === "rows" ? read.rows : read, ["first", "second"]);
});

const paste = (page: Page, text: string) => page.locator(".xterm-helper-textarea").evaluate((textarea, pasted) => {
  const clipboardData = new DataTransfer();
  clipboardData.setData("text/plain", pasted);
  textarea.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
}, text);

void test("typed keys and a paste reach the terminal in order, and Ctrl+Enter sends a return and no key name", async () => {
  const page = await typingPage();
  await page.keyboard.press("l");
  await page.keyboard.press("s");
  await page.keyboard.press("Control+Enter");
  await paste(page, "one\ntwo");
  await paste(page, " \n");
  await nthSent(page, "terminal.keys", 5);
  assert.deepEqual(await typedOf(page), ["l", "s", "\r", "\u001b[200~one\rtwo\u001b[201~", "\u001b[200~ \r\u001b[201~"]);
  const [first] = await sentOf(page, "terminal.keys");
  assert.deepEqual(Object.keys(first as Wire).sort(), ["data", "id", "requestId", "type"]);
  assert.equal((first as Wire).id, "one");
  await page.close();
});

void test("typed text is not sent again after an unconfirmed or unauthorized answer, and the page shows why", async () => {
  for (const [code, message] of [["delivery-unconfirmed", "Terminal input not confirmed"], ["unauthorized", "Operator sign-in required"]] as const) {
    const page = await typingPage();
    await page.keyboard.press("x");
    const typed = await nthSent(page, "terminal.keys", 1);
    await emit(page, { type: "error", requestId: typed.requestId, code, message });
    await page.getByRole("alert").getByText(message, { exact: true }).waitFor();
    await page.evaluate(() => window.terminalPage.drop());
    await page.keyboard.press("y");
    await page.getByRole("alert").getByText("Not sent", { exact: true }).waitFor();
    await answerAttach(page, 2, "again");
    assert.deepEqual(await typedOf(page), ["x"]);
    await page.close();
  }
});

const note = (page: Page, words: string) => page.getByRole("alert").getByText(words, { exact: true });

void test("the note about text that did not arrive stays until a return or Ctrl+C is typed", async () => {
  for (const ending of ["Enter", "Control+c"]) {
    const page = await typingPage();
    await page.keyboard.press("x");
    const typed = await nthSent(page, "terminal.keys", 1);
    await emit(page, { type: "error", requestId: typed.requestId, code: "internal", message: "Terminal input failed" });
    await note(page, "Terminal input failed").waitFor();
    await page.keyboard.press("y");
    await paste(page, "one\ntwo");
    await nthSent(page, "terminal.keys", 3);
    assert.equal(await note(page, "Terminal input failed").count(), 1);
    await page.keyboard.press(ending);
    await note(page, "Terminal input failed").waitFor({ state: "detached" });
    await page.evaluate(() => window.terminalPage.drop());
    await page.keyboard.press(ending);
    await note(page, "Not sent").waitFor();
    await page.close();
  }
});

void test("text still unanswered when the connection breaks reads as not confirmed, and is not sent again", async () => {
  const page = await typingPage();
  await page.keyboard.press("a");
  const answered = await nthSent(page, "terminal.keys", 1);
  await emit(page, { type: "terminal.keys.accepted", requestId: answered.requestId, id: "one" });
  await page.evaluate(() => window.terminalPage.drop());
  await answerAttach(page, 2, "again");
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("b");
  await nthSent(page, "terminal.keys", 2);
  await page.evaluate(() => window.terminalPage.drop());
  await answerAttach(page, 3, "back");
  await note(page, "Terminal input not confirmed").waitFor();
  assert.deepEqual(await typedOf(page), ["a", "b"]);
  await page.close();
});

void test("a paste whose clipboard read is refused says Not pasted", async () => {
  const page = await typingPage();
  await page.evaluate(() => {
    Object.defineProperty(navigator, "clipboard", { configurable: true, value: { readText: () => Promise.reject(new Error("denied")) } });
  });
  await page.keyboard.press("Control+Shift+V");
  await note(page, "Not pasted").waitFor();
  assert.deepEqual(await typedOf(page), []);
  await page.close();
});

void test("the agent page asks for the terminal list when it opens, on a phone too", async () => {
  // The mount returns only once the list has been asked for.
  const page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry", touch: true });
  assert.equal(await page.getByLabel("Kill confirmation").count(), 0);
  await page.close();
});

void test("an answer that xterm gives by itself is not sent", async () => {
  const page = await typingPage();
  // A cursor position query, which xterm answers on its own, then text that proves it was drawn.
  await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence: 2, full: false,
    epochReason: "resubscribe", geometry: { width: 80, height: 24 }, data: Buffer.from("\u001b[6nqueried").toString("base64") });
  await page.getByText("queried").first().waitFor();
  await page.keyboard.press("z");
  await nthSent(page, "terminal.keys", 1);
  assert.deepEqual(await typedOf(page), ["z"]);
  await page.close();
});

void test("a touch screen wider than a phone fits above the keyboard, and fills the page again after", async () => {
  const page = await mountTerminalPage(undefined, { touch: true, viewport: { width: 900, height: 420 } });
  await page.evaluate((row) => window.terminalPage.list(row), ROW);
  await answerAttach(page, 1);
  const height = () => page.locator('[aria-label="Terminal"]').evaluate((section) => section.getBoundingClientRect().height);
  const before = await height();
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => 200 });
    window.visualViewport?.dispatchEvent(new Event("resize"));
  });
  // The page ends at the keyboard's edge and keeps the header above it in sight.
  await page.waitForFunction(() => document.querySelector('[aria-label="Terminal"]')?.getBoundingClientRect().bottom === 200);
  // A browser zoom leaves a fraction of a pixel between the two heights, which is no keyboard.
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => window.innerHeight - 0.6 });
    window.visualViewport?.dispatchEvent(new Event("resize"));
  });
  await page.waitForFunction(() => document.querySelector<HTMLElement>('[aria-label="Terminal"]')?.style.height === "");
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => window.innerHeight });
    window.visualViewport?.dispatchEvent(new Event("resize"));
  });
  await page.waitForFunction((full) => document.querySelector('[aria-label="Terminal"]')?.getBoundingClientRect().height === full, before);
  assert.equal(await height(), before);
  await page.close();
});

void test("a touch screen has the key row, and the page fits above the on-screen keyboard", async () => {
  const page = await mountTerminalPage(undefined, { touch: true });
  await page.evaluate((row) => window.terminalPage.list(row), ROW);
  await answerAttach(page, 1);
  await page.getByRole("toolbar", { name: "Terminal keys" }).getByRole("button", { name: /esc/iu }).click();
  await nthSent(page, "terminal.keys", 1);
  assert.deepEqual(await typedOf(page), ["\u001b"]);
  await page.evaluate(() => {
    Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => 400 });
    window.visualViewport?.dispatchEvent(new Event("resize"));
  });
  await page.waitForFunction(() => document.querySelector('[aria-label="Terminal"]')?.getBoundingClientRect().height === 400);
  await page.close();
});

const KEY_BAR_LINES = `${Array.from({ length: 23 }, (_, row) => `row ${String(row)}`).join("\r\n")}\r\nlast-line`;

/** What the page measures, for a failure to say where the bar and the last line stand. */
const keyBarReading = (page: Page) => page.evaluate(() => {
  const box = (element: Element | null | undefined) => {
    const rect = element?.getBoundingClientRect();
    return rect === undefined ? null : { top: rect.top, bottom: rect.bottom, height: rect.height };
  };
  const rows = [...document.querySelectorAll(".xterm-rows > div")];
  const scroller = document.querySelector("[data-soft-keyboard] > div");
  return {
    window: window.innerHeight,
    bar: box(document.querySelector("[data-terminal-key-row]")),
    line: box(rows.findLast((row) => row.textContent?.includes("last-line"))),
    row: box(rows[0])?.height,
    cursor: box(document.querySelector(".xterm-helper-textarea")),
    scroller: box(scroller),
    scrollTop: scroller?.scrollTop,
    pane: box(scroller?.firstElementChild),
  };
});

/** Answers each attach and size as the host does, whenever the page sends one, with `text` on the screen. */
const hostAnswering = (page: Page, text: string) => page.evaluate((data) => {
  const { sent, emit } = window.terminalPage;
  const record = sent.push.bind(sent);
  let geometry = { width: 40, height: 24 };
  let epoch = 0;
  let sequence = 0;
  const answerOne = (message: (typeof sent)[number]) => {
    const { type, requestId, operatorTerminalId, nodeId, paneId, sessionId } = message;
    // An operator terminal is named by its ID, an agent's pane by its pane, and two replies ask for more.
    const agent = operatorTerminalId === undefined;
    const pane = agent ? { paneId } : { operatorTerminalId };
    const answer = { requestId, ...pane };
    if (type === "pane.attach") queueMicrotask(() => {
      geometry = (message.geometry ?? geometry) as typeof geometry;
      epoch += 1;
      sequence = 1;
      emit({ ...answer, type: "pane.attached", sequence, ...(agent ? { sessionId, epoch } : {}) });
      emit({ ...answer, type: "pane.snapshot", epoch, sequence, truncated: false, full: true, epochReason: "resubscribe", geometry, data });
    });
    if (type === "pane.resize") queueMicrotask(() => {
      geometry = message.geometry as typeof geometry;
      window.terminalAskedRows = geometry.height;
      emit({ ...answer, type: "pane.resized", outcome: "applied", geometry, ...(agent ? { nodeId } : {}) });
      sequence += 1;
      emit({ type: "pane.output", ...pane, epoch, sequence, full: true, epochReason: "resize", geometry, data });
    });
  };
  window.terminalOutput = (text) => {
    const { paneId } = sent.findLast((message) => message.type === "pane.attach")!;
    sequence += 1;
    emit({ type: "pane.output", paneId, epoch, sequence, full: false, epochReason: "resubscribe", geometry,
      data: btoa(String.fromCharCode(...new TextEncoder().encode(text))) });
  };
  // An agent page can send its first attach and size before this host is there.
  sent.forEach(answerOne);
  sent.push = (...messages) => {
    messages.forEach(answerOne);
    return record(...messages);
  };
}, Buffer.from(text).toString("base64"));

/** Gives the page `to` pixels of height as a phone keyboard does, in either of its two forms. */
async function shrinkPage(page: Page, kind: "visual viewport" | "window", width: number, to: number): Promise<void> {
  if (kind === "window") await page.setViewportSize({ width, height: to });
  else await page.evaluate((shown) => {
    Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => shown });
    window.visualViewport?.dispatchEvent(new Event("resize"));
  }, to);
}

/** Opens the keyboard over one page both ways, taps Enter under it, and closes it again. */
async function assertKeyBarAboveKeyboard(path: string, screenName: string, covered = 420): Promise<void> {
  const screen = LAYOUT_VIEWPORTS.find((candidate) => candidate.name === screenName);
  assert.ok(screen !== undefined, screenName);
  const { width, height } = screen;
  const page = await mountTerminalPage(undefined, { path, touch: true, viewport: { width, height } });
  const agent = path !== "/terminals/one";
  await hostAnswering(page, KEY_BAR_LINES);
  if (agent) await page.getByRole("tab", { name: "Terminal" }).click();
  else await page.evaluate((row) => window.terminalPage.list(row), ROW);
  // The page takes its own size, maybe twice, and each can attach again; a key is taken once that is over.
  // The pane box can still hold the height it had before the bottom strip stood, so the rows must fit the corrected box.
  await page.waitForFunction(() => {
    const region = document.querySelector("[data-soft-keyboard]");
    const host = region?.querySelector(".xterm")?.parentElement;
    const grid = host?.querySelector(".xterm-screen")?.getBoundingClientRect().height;
    const rows = document.querySelectorAll(".xterm-rows > div").length;
    if (!region || !host || !grid || region.firstElementChild?.firstElementChild?.clientHeight !== region.clientHeight) return false;
    const spare = host.clientHeight - grid;
    return spare > -1 && spare < grid / rows && window.terminalAskedRows === rows
      && document.querySelector('[data-terminal-state="attached"]') !== null;
  });
  await page.locator(".xterm-helper-textarea").focus();
  // An agent takes no blank paste; the first return below would be counted after it.
  if (agent) {
    await paste(page, " \n");
    await page.locator('[data-terminal-key="enter"]').tap();
    await nthSent(page, "agent.keys", 1);
    assert.equal((await sentOf(page, "agent.paste")).length, 0);
  }
  // The shell's own bottom strip stands under the page on the wider screen.
  const rest = await page.locator("[data-terminal-key-row]").evaluate((bar) => bar.getBoundingClientRect().bottom);
  const visible = height - covered;
  const barBottom = (at: number) => page.waitForFunction((edge) => Math.abs(
    (document.querySelector("[data-terminal-key-row]")?.getBoundingClientRect().bottom ?? 0) - edge) <= 1, at);
  const openAndClose = async (kind: "visual viewport" | "window"): Promise<void> => {
    const where = `${path} ${screenName}, ${kind} shrinks`;
    const shrink = (to: number) => shrinkPage(page, kind, width, to);
    const resizes = (await sentOf(page, "pane.resize")).length;
    const returns = () => page.evaluate(() => window.terminalPage.sent.filter((message) => JSON.stringify(message).includes('"\\r"')).length);
    const sentReturns = await returns();
    const paneHeight = () => page.evaluate(() => document.querySelector("[data-soft-keyboard] > * > *")?.getBoundingClientRect().height ?? 0);
    const heldFrom = await paneHeight();
    await shrink(visible);
    try {
      await barBottom(visible);
      await page.waitForFunction(() => {
        const bar = document.querySelector("[data-terminal-key-row]")?.getBoundingClientRect();
        const line = [...document.querySelectorAll(".xterm-rows > div")].findLast((row) => row.textContent?.includes("last-line"))
          ?.getBoundingClientRect();
        return bar !== undefined && line !== undefined && line.bottom <= bar.top + 1 && line.top >= 0;
      });
    } catch (error) {
      throw new Error(`${where}: ${JSON.stringify(await keyBarReading(page))}`, { cause: error });
    }
    const enter = page.locator('[data-terminal-key="enter"]');
    const box = await enter.boundingBox();
    assert.ok(box !== null && box.x >= 0 && box.x + box.width <= width && box.y + box.height <= visible + 1, where);
    await enter.tap();
    await page.waitForFunction((count) => window.terminalPage.sent
      .filter((message) => JSON.stringify(message).includes('"\\r"')).length === count, sentReturns + 1);
    assert.equal(await page.locator(".xterm-helper-textarea").evaluate((field) => field === document.activeElement), true, where);
    assert.equal((await sentOf(page, "pane.resize")).length, resizes, where);
    await shrink(height);
    await barBottom(rest);
    // The bar can be back a frame before the box is, and a keyboard opening in that frame holds the short box.
    await page.waitForFunction((full) => Math.abs(
      (document.querySelector("[data-soft-keyboard] > * > *")?.getBoundingClientRect().height ?? 0) - full) <= 1, heldFrom);
  };
  await openAndClose("visual viewport");
  await openAndClose("window");
  await page.close();
}

void test("the key bar stays above an open keyboard, on both pages and both Fold screens", async () => {
  await assertKeyBarAboveKeyboard("/terminals/one", "phone-412x915");
  await assertKeyBarAboveKeyboard("/agents/session-invoice-retry", "phone-412x915");
  await assertKeyBarAboveKeyboard("/terminals/one", "inner-portrait-984x1092");
  await assertKeyBarAboveKeyboard("/agents/session-invoice-retry", "inner-portrait-984x1092");
  // Too little room for the header, terminal and composer together, so the agent page itself overflows.
  await assertKeyBarAboveKeyboard("/agents/session-invoice-retry", "phone-412x915", 700);
});

// Drawn with wrapping off, so a rule is as wide as the terminal, whatever that is.
const RULE = `\u001b[?7l${"─".repeat(200)}\u001b[?7h`;
const OLDER = Array.from({ length: 80 }, (_, row) => `older output ${String(row)}`);
/** Screens at a question. The first row under the last rule is where each question starts. */
const PERMISSION = [RULE, "  Bash command", "", "    rm -r build", "    Remove the build folder", "", "  Do you want to proceed?",
  "  ❯ 1. Yes", "    2. Yes, and don't ask again", "    3. No", "", "  Esc to cancel · Tab to amend"];
const CHOICES = [RULE, " ☐ Colour", "", "Which colour do you want?", "", "❯ 1. Red", "     The first", "  2. Blue", "     The second",
  "  3. Green", "     The third", "  4. Type something.", RULE, "  5. Chat about this", "", "Enter to select · ↑/↓ to navigate · Esc to cancel"];
const EXITING = ["❯ /exit", "", RULE, "  Background work is running", "  The following will stop:", "",
  "  shell · first scheduled task", "  shell · second scheduled task", "", "  ❯ 1. Exit and stop tasks", "    2. Stay", "",
  "  enter to confirm · esc to cancel"];
// Neither dashes set in from the edge nor a short run of them is one of Claude's rules.
const LONG_COMMAND = [RULE, "  Bash command", "", "    cat <<'END'", `    ${"─".repeat(20)}`, "──────────",
  ...Array.from({ length: 10 }, (_, line) => `    line ${String(line)}`), "    END", "", "  Do you want to proceed?",
  "  ❯ 1. Yes", "    2. No", "", "  Esc to cancel"];

/** The rows among `wanted` that no finger or eye can reach now: off the screen, under the keyboard or covered. */
const rowsOutOfSight = (page: Page, wanted: readonly string[]) => page.evaluate((texts) => {
  const edge = Math.min(window.innerHeight, window.visualViewport!.height);
  const viewBottom = document.querySelector("[data-terminal-view]")!.getBoundingClientRect().bottom;
  const rows = [...document.querySelectorAll(".xterm-rows > div")];
  return texts.filter((text) => {
    const box = rows.findLast((row) => (row.textContent ?? "").trimEnd() === text.trimEnd())?.getBoundingClientRect();
    return box === undefined || box.top < 0 || box.bottom > Math.min(edge, viewBottom) + 1
      || document.elementFromPoint(box.left + 5, box.top + box.height / 2)?.closest(".xterm") == null;
  });
}, wanted);
const inSight = (page: Page, row: string) => page.waitForFunction((text) => {
  const found = [...document.querySelectorAll(".xterm-rows > div")].findLast((line) => (line.textContent ?? "").trimEnd() === text);
  const box = found?.getBoundingClientRect();
  return box !== undefined && document.elementFromPoint(box.left + 5, box.top + box.height / 2)?.closest(".xterm") != null;
}, row.trimEnd());
/** Waits for each of the two signs to be there or gone. */
async function assertSigns(page: Page, above: boolean, below: boolean): Promise<void> {
  await page.getByText("More above").waitFor({ state: above ? "visible" : "hidden" });
  await page.getByText("More below").waitFor({ state: below ? "visible" : "hidden" });
}
/** How far the two boxes over the terminal are scrolled. */
const scrolled = (page: Page) => page.evaluate(() => ["[data-terminal-view]", "[data-terminal-state]"]
  .map((box) => document.querySelector(box)!.scrollTop));

async function askedPage(screen: readonly string[], agentKind: "claude" | "codex" = "claude") {
  const page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry", touch: true, fontSize: 15, agentKind });
  await hostAnswering(page, [...OLDER, "", ...screen].join("\r\n"));
  await page.getByRole("tab", { name: "Terminal" }).click();
  await page.waitForFunction(() => window.terminalAskedRows === document.querySelectorAll(".xterm-rows > div").length
    && document.querySelector('[data-terminal-state="attached"]') !== null);
  const prompt = page.getByPlaceholder("ask the agent to do something");
  await prompt.fill("half a prompt");
  await page.evaluate(() => window.terminalPage.ask("question-1"));
  const answer = page.locator('[data-walk="agent-answer-composer"]');
  await answer.fill("half an answer");
  return { page, prompt, answer, keyRow: page.locator("[data-terminal-key-row]") };
}

/**
 * The question arrives with the keyboard closed, and the keyboard then opens over it. `rest` says where
 * the question's last row is then: one swipe away at most, surely out of sight, or far down. How tall a row
 * is differs by system, so a short question may fit whole on one and not on another.
 */
async function assertQuestionAboveKeyboard(screen: readonly string[], kind: "visual viewport" | "window",
  rest: "fits or one swipe" | "one swipe" | "swipes"): Promise<void> {
  const where = `${screen[screen.indexOf(RULE) + 1]!.trim()}, ${kind} shrinks`;
  const [width, height, visible] = [390, 844, 508];
  const { page, prompt, answer, keyRow } = await askedPage(screen);
  const resizes = (await sentOf(page, "pane.resize")).length;
  const shrink = (to: number) => shrinkPage(page, kind, width, to);
  const wanted = screen.slice(screen.indexOf(RULE)).filter((row) => row !== "" && row !== RULE && row.length < 36);
  await shrink(visible);
  await keyRow.waitFor({ state: "hidden" });
  await prompt.waitFor({ state: "hidden" });
  await page.locator("[data-agent-notices]").waitFor({ state: "hidden" });
  await inSight(page, wanted[0]!);
  const unseen = await rowsOutOfSight(page, wanted);
  if (rest !== "fits or one swipe") assert.notDeepEqual(unseen, [], `${where}: the case needs a taller question`);
  await assertSigns(page, false, unseen.length > 0);
  if (unseen.length > 0) {
    for (let swipes = 0; swipes < (rest === "swipes" ? 6 : 1); swipes += 1) await swipe(page, -250);
    await inSight(page, wanted.at(-1)!);
    await assertSigns(page, true, false);
    if (rest !== "swipes") assert.deepEqual(await rowsOutOfSight(page, unseen), [], `${where}: not one swipe away`);
    const left = await scrolled(page);
    await page.evaluate(() => window.terminalOutput!("\u001b7\u001b[1;1Hnews\u001b8"));
    await page.getByText("news").first().waitFor({ state: "attached" });
    await page.evaluate(() => window.visualViewport?.dispatchEvent(new Event("resize")));
    assert.deepEqual(await scrolled(page), left, `${where}: a reader was pulled back`);
  }
  for (const control of [answer, page.locator('[data-walk="agent-answer-send"]')]) {
    const box = await control.boundingBox();
    assert.ok(box !== null && box.y >= 0 && box.y + box.height <= visible + 1, where);
  }
  await shrink(height);
  await keyRow.waitFor();
  assert.equal(await prompt.inputValue(), "half a prompt", where);
  // With the keyboard closed again, the picker's last row is in view, as before.
  await inSight(page, screen.at(-1)!.length < 36 ? screen.at(-1)! : wanted.at(-1)!);
  await assertSigns(page, false, false);
  assert.equal(await answer.inputValue(), "half an answer", where);
  assert.equal((await sentOf(page, "pane.resize")).length, resizes, where);
  await page.close();
}

void test("an open question is read from its start above a phone keyboard, with a sign on the side that is hidden", async () => {
  await assertQuestionAboveKeyboard(PERMISSION, "window", "fits or one swipe");
  await assertQuestionAboveKeyboard(PERMISSION, "visual viewport", "fits or one swipe");
  await assertQuestionAboveKeyboard(CHOICES, "window", "one swipe");
  await assertQuestionAboveKeyboard(CHOICES, "visual viewport", "one swipe");
  await assertQuestionAboveKeyboard(EXITING, "window", "fits or one swipe");
  await assertQuestionAboveKeyboard(LONG_COMMAND, "window", "swipes");
});

void test("where no question start is known, the view stays at the last line and says there is more above", async () => {
  const { page } = await askedPage([RULE, ...Array.from({ length: 20 }, (_, line) => `codex ${String(line)}`), "  press enter to confirm"], "codex");
  await shrinkPage(page, "window", 390, 508);
  await inSight(page, "  press enter to confirm");
  await assertSigns(page, true, false);
  await page.close();
});

void test("typing into the terminal at a question keeps the line in use, and a tap reaches the prompt box", async () => {
  const { page, prompt, keyRow } = await askedPage(CHOICES);
  await shrinkPage(page, "window", 390, 508);
  await keyRow.waitFor({ state: "hidden" });
  await page.locator(".xterm-helper-textarea").focus();
  await keyRow.waitFor();
  const typed = Array.from({ length: 12 }, (_, line) => `typed ${String(line)}`);
  await page.evaluate((text) => window.terminalOutput!(`\r\n${text}`), typed.join("\r\n"));
  await inSight(page, typed.at(-1)!);
  // Some phones give a tapped button no focus, so losing it must move nothing.
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await prompt.tap();
  await page.waitForFunction(() => document.activeElement?.getAttribute("placeholder") === "ask the agent to do something");
  await page.locator('[data-walk="agent-answer-composer"]').tap();
  await keyRow.waitFor({ state: "hidden" });
  await page.evaluate(() => (document.activeElement as HTMLElement).blur());
  await page.evaluate(() => window.visualViewport?.dispatchEvent(new Event("resize")));
  assert.equal(await keyRow.isVisible(), false);
  assert.equal(await prompt.isVisible(), false);
  // Back in the prompt box, then on to Answer: the button must not move from under the finger.
  await page.setViewportSize({ width: 390, height: 844 });
  await prompt.tap();
  await shrinkPage(page, "window", 390, 508);
  const send = page.locator('[data-walk="agent-answer-send"]');
  await send.evaluate((button) => button.addEventListener("click", () => button.setAttribute("data-tapped", "")));
  await send.tap();
  await page.locator('[data-walk="agent-answer-send"][data-tapped]').waitFor({ state: "attached" });
  await page.close();
});

void test("a page too short for the question does not scroll for a key row that gave way", async () => {
  const { page, keyRow } = await askedPage(PERMISSION);
  await shrinkPage(page, "window", 390, 370);
  await keyRow.waitFor({ state: "hidden" });
  await inSight(page, "  Bash command");
  assert.equal(await page.locator("[data-agent-surface-layout]").evaluate((surface) => surface.scrollTop), 0);
  await page.close();
});

void test("a page scrolled past the question's start says so where the person answers", async () => {
  const { page, keyRow } = await askedPage(PERMISSION);
  await shrinkPage(page, "window", 390, 250);
  await keyRow.waitFor({ state: "hidden" });
  await inSight(page, "  Bash command");
  await assertSigns(page, false, true);
  const surface = page.locator("[data-agent-surface-layout]");
  await surface.evaluate((box) => { box.scrollTop = box.scrollHeight; });
  const label = page.getByText("More above");
  await label.waitFor();
  const [sign, send] = await Promise.all([label.boundingBox(), page.locator('[data-walk="agent-answer-send"]').boundingBox()]);
  assert.ok(sign !== null && send !== null && sign.y >= 0 && sign.y + sign.height <= 251 && Math.abs(sign.y - send.y) < send.height,
    JSON.stringify({ sign, send }));
  await surface.evaluate((box) => { box.scrollTop = 0; });
  await label.waitFor({ state: "hidden" });
  await page.close();
});

void test("a change of height places the question again, and leaves a reader who swiped where they are", async () => {
  const { page } = await askedPage(CHOICES);
  /** A keyboard that changes height, such as for a notice or a suggestion bar, once the page has taken it. */
  const resize = async (height: number) => {
    const room = () => page.locator("[data-terminal-view]").evaluate((view) => view.clientHeight);
    const before = await room();
    await shrinkPage(page, "window", 390, height);
    await page.waitForFunction((was) => document.querySelector("[data-terminal-view]")!.clientHeight !== was, before);
    await page.evaluate(() => new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done))));
  };
  await shrinkPage(page, "window", 390, 508);
  await inSight(page, " ☐ Colour");
  await resize(470);
  await inSight(page, " ☐ Colour");
  await assertSigns(page, false, true);
  await swipe(page, -250);
  await assertSigns(page, true, false);
  const left = await scrolled(page);
  await resize(440);
  assert.deepEqual(await scrolled(page), left);
  await page.close();
});

void test("typed answer text outlives its question going for a moment, and not another question", async () => {
  const { page, answer } = await askedPage(PERMISSION);
  await page.evaluate(() => window.terminalPage.ask(null));
  await answer.waitFor({ state: "detached" });
  await page.evaluate(() => window.terminalPage.ask("question-1"));
  await answer.waitFor();
  assert.equal(await answer.inputValue(), "half an answer");
  await page.evaluate(() => window.terminalPage.ask("question-2"));
  await page.waitForFunction(() => document.querySelector<HTMLTextAreaElement>('[data-walk="agent-answer-composer"]')?.value === "");
  await page.close();
});

/** The text each send carried, in order, over either page's send path. */
const textSent = (page: Page) => page.evaluate(() => window.terminalPage.sent.flatMap((message) => {
  if (message.type === "terminal.keys") return [message.data as string];
  return message.type === "agent.keys"
    ? [(message.keys as unknown[]).find((part) => ["ls", "pwd", "x", "\r", "\u0003", "\u001b[1;5D"].includes(part as string)) as string]
    : [];
}));

/** Composes text the way a phone keyboard does, then taps keys of the bar while it is still open. */
async function assertKeyFollowsComposedText(path: string): Promise<void> {
  const page = await mountTerminalPage(undefined, { path, touch: true });
  if (path === "/terminals/one") {
    await page.evaluate((row) => window.terminalPage.list(row), ROW);
    await answerAttach(page, 1);
  } else {
    await page.getByRole("tab", { name: "Terminal" }).click();
    const { requestId, paneId, geometry } = await nthSent(page, "pane.attach", 1);
    await emit(page, { type: "pane.snapshot", requestId, paneId, epoch: 1, sequence: 0, truncated: false, full: true,
      epochReason: "resubscribe", geometry, data: Buffer.from("ready").toString("base64") });
    await page.getByText("ready").first().waitFor();
  }
  const field = page.locator(".xterm-helper-textarea");
  await field.focus();
  const keyboard = await page.context().newCDPSession(page);
  const compose = (text: string) => keyboard.send("Input.imeSetComposition", { text, selectionStart: text.length, selectionEnd: text.length });
  const tap = (key: string) => page.locator(`[data-terminal-key="${key}"]`).tap();
  await compose("ls");
  await tap("enter");
  // An insert with no key events, as some keyboards send after a space or a suggestion.
  await keyboard.send("Input.insertText", { text: "x" });
  await compose("pwd");
  await tap("enter");
  await tap("enter");
  await compose("ls");
  await tap("ctrl");
  await tap("left");
  await tap("ctrl");
  await compose("c");
  await tap("enter");
  const expected = ["ls", "\r", "x", "pwd", "\r", "\r", "ls", "\u001b[1;5D", "\u0003", "\r"];
  await page.waitForFunction(() => JSON.stringify(window.terminalPage.sent).split('"\\r"').length > 4);
  assert.deepEqual(await textSent(page), expected, path);
  // A field that is not focused is not blurred, so its composition ends later, by itself.
  await field.evaluate((textarea: HTMLTextAreaElement) => {
    textarea.blur();
    textarea.dispatchEvent(new CompositionEvent("compositionstart"));
    textarea.value += "pwd";
  });
  await tap("enter");
  await field.evaluate((textarea) => textarea.dispatchEvent(new CompositionEvent("compositionend")));
  await tap("enter");
  await page.waitForFunction(() => JSON.stringify(window.terminalPage.sent).split('"\\r"').length > 6);
  assert.deepEqual(await textSent(page), [...expected, "pwd", "\r", "\r"], path);
  await field.focus();
  assert.equal(await field.evaluate((textarea) => textarea === document.activeElement), true, path);
  await page.close();
}

void test("a key of the bar follows the text a phone keyboard is still composing, which goes out once", async () => {
  await assertKeyFollowsComposedText("/terminals/one");
  await assertKeyFollowsComposedText("/agents/session-invoice-retry");
});

/** A point of the terminal that a finger can reach: inside the held box and the window, above the key bar. */
const fingerStart = (page: Page) => page.getByLabel("Terminal output").evaluate((screen) => {
  const own = screen.getBoundingClientRect();
  const held = screen.closest("[data-soft-keyboard] > *")?.getBoundingClientRect();
  const row = document.querySelector("[data-terminal-key-row]")?.getBoundingClientRect();
  // A key row that gave way to a question has no box.
  const bar = row?.height === 0 ? undefined : row;
  const from = Math.max(0, own.top, held?.top ?? 0);
  const to = Math.min(window.innerHeight, own.bottom, held?.bottom ?? window.innerHeight, bar?.top ?? window.innerHeight);
  return { x: own.x + own.width / 2, y: from + (to - from) / 4, height: to - from };
});

/** One finger down the terminal, or a tap where `by` is zero. */
async function swipe(page: Page, by: number): Promise<void> {
  const { x: middle, y: top, height } = await fingerStart(page);
  assert.ok(height > 0, "no part of the terminal is in reach of a finger");
  const finger = await page.context().newCDPSession(page);
  // Stamped here: a slow page would else stretch the gap to the first move into a long press.
  const down = Date.now() / 1_000;
  const touch = (type: "touchStart" | "touchMove" | "touchEnd", y: number | undefined, step: number) =>
    finger.send("Input.dispatchTouchEvent", { type, touchPoints: y === undefined ? [] : [{ x: middle, y }], timestamp: down + step / 100 });
  await touch("touchStart", top, 0);
  for (let step = 1; by !== 0 && step <= 4; step += 1) await touch("touchMove", top + by * step / 4, step);
  await touch("touchEnd", undefined, 5);
  await finger.detach();
}

async function assertSwipeReadsOlderRows(path: string): Promise<void> {
  const page = await mountTerminalPage(undefined, { path, touch: true });
  let shownPane = "";
  let shownGeometry: unknown;
  if (path === "/terminals/one") {
    await page.evaluate((row) => window.terminalPage.list(row), ROW);
    await answerAttach(page, 1);
  } else {
    await page.getByRole("tab", { name: "Terminal" }).click();
    const { requestId, paneId, geometry } = await nthSent(page, "pane.attach", 1);
    await emit(page, { type: "pane.snapshot", requestId, paneId, epoch: 1, sequence: 0, truncated: false, full: true,
      epochReason: "resubscribe", geometry, data: Buffer.from("ready").toString("base64") });
    shownPane = paneId as string;
    shownGeometry = geometry;
    await page.getByText("ready").first().waitFor();
  }
  const reads = () => page.evaluate(() => window.terminalPage.sent.filter((message) => message.type.includes(".recent")).length);
  const field = page.locator(".xterm-helper-textarea");
  const focused = () => field.evaluate((textarea) => textarea === document.activeElement);
  await field.evaluate((textarea: HTMLTextAreaElement) => textarea.blur());
  const before = await reads();
  await swipe(page, 200);
  await page.waitForFunction((count) => window.terminalPage.sent.filter((message) => message.type.includes(".recent")).length > count, before);
  assert.equal(await reads(), before + 1, path);
  await page.getByText(/^older-\d+/u).first().waitFor();
  const back = page.getByRole("button", { name: "Back to live" });
  // How far the button's foot stands above the pane's foot: its own margin, unless it is raised.
  const footGap = () => page.evaluate(() => {
    const button = document.querySelector("[data-terminal-back-to-live]")!.getBoundingClientRect();
    const pane = document.querySelector("[data-soft-keyboard] > * > *")!.getBoundingClientRect();
    return Math.round(pane.bottom - button.bottom);
  });
  await back.waitFor();
  const restingGap = await footGap();
  const fullSize = page.viewportSize()!;
  assert.equal(await focused(), false, `${path}: a swipe opens no keyboard`);
  assert.deepEqual(await textSent(page), [], path);
  await swipe(page, 0);
  await page.waitForFunction(() => document.activeElement?.classList.contains("xterm-helper-textarea") === true);
  assert.equal(await reads(), before + 1, `${path}: a tap reads nothing`);
  // With the keyboard open over a screen whose cursor stands high, the way back stays in sight.
  await page.setViewportSize({ width: 390, height: 424 });
  const inSight = () => page.waitForFunction(() => {
    const button = document.querySelector("[data-terminal-back-to-live]")?.getBoundingClientRect();
    const box = document.querySelector("[data-soft-keyboard] > *")?.getBoundingClientRect();
    return button !== undefined && box !== undefined && button.bottom <= box.bottom + 1 && button.top >= box.top;
  });
  await inSight();
  // Output that arrives while the reader is up in history moves neither the box nor the reader.
  const boxTop = () => page.locator("[data-soft-keyboard] > *").first().evaluate((box) => box.scrollTop);
  await page.locator("[data-soft-keyboard] > *").first().evaluate((box) => { box.scrollTop = 0; });
  await inSight();
  // The keyboard closes under a reader, with no output and no scroll to place the button again.
  await page.setViewportSize(fullSize);
  await page.waitForFunction((gap) => {
    const button = document.querySelector("[data-terminal-back-to-live]")!.getBoundingClientRect();
    const pane = document.querySelector("[data-soft-keyboard] > * > *")!.getBoundingClientRect();
    return Math.abs(pane.bottom - button.bottom - gap) <= 1;
  }, restingGap);
  await page.setViewportSize({ width: 390, height: 424 });
  await inSight();
  // The output ends by turning mouse reporting on, which xterm marks once it has parsed all of it.
  const mouseReporting = page.locator(".xterm.enable-mouse-events");
  assert.equal(await mouseReporting.count(), 0);
  await emit(page, path === "/terminals/one"
    ? { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence: 2, full: false, epochReason: "resubscribe",
      geometry: { width: 80, height: 24 }, data: Buffer.from("\r\n".repeat(30) + "later-line\u001b[?1000h").toString("base64") }
    : { type: "pane.output", paneId: shownPane, epoch: 1, sequence: 1, full: false, epochReason: "resubscribe",
      geometry: shownGeometry, data: Buffer.from("\r\n".repeat(30) + "later-line\u001b[?1000h").toString("base64") });
  await mouseReporting.waitFor();
  // A keyboard that changes height runs the hold again, which must leave a reader where they are.
  await page.evaluate(() => window.visualViewport?.dispatchEvent(new Event("resize")));
  assert.equal(await boxTop(), 0, `${path}: the box moved under a reader`);
  await back.tap();
  await back.waitFor({ state: "detached" });
  await page.waitForFunction(() => {
    const line = [...document.querySelectorAll(".xterm-rows > div")].findLast((row) => row.textContent?.includes("later-line"))
      ?.getBoundingClientRect();
    const box = document.querySelector("[data-soft-keyboard] > *")?.getBoundingClientRect();
    return line !== undefined && box !== undefined && line.bottom <= box.bottom + 1 && line.top >= box.top - 1;
  });
  // Towards live with the screen at its foot, the held box takes the whole swipe.
  await page.getByLabel("Terminal output").evaluate((screen) => { screen.scrollTop = screen.scrollHeight; });
  await page.locator("[data-soft-keyboard] > *").first().evaluate((box) => { box.scrollTop = 0; });
  const atLive = await reads();
  await swipe(page, -100);
  await page.waitForFunction(() => (document.querySelector("[data-soft-keyboard] > *")?.scrollTop ?? 0) > 0);
  assert.equal(await reads(), atLive, `${path}: a swipe towards live reads nothing`);
  await page.close();
}

void test("a finger swipe down a terminal reads older output once on both pages, and a tap reads none", async () => {
  await assertSwipeReadsOlderRows("/terminals/one");
  await assertSwipeReadsOlderRows("/agents/session-invoice-retry");
});

/** The agent page's terminal at desktop size, with the pointer on its text. */
async function wheeledAgentTerminal(screenOnlyReads: number): Promise<Page> {
  const page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry" });
  await page.getByRole("tab", { name: "Terminal" }).click();
  const { requestId, paneId, geometry } = await nthSent(page, "pane.attach", 1);
  await emit(page, { type: "pane.snapshot", requestId, paneId, epoch: 1, sequence: 0, truncated: false, full: true,
    epochReason: "resubscribe", geometry, data: Buffer.from("ready").toString("base64") });
  await page.getByText("ready").first().waitFor();
  await page.evaluate((reads) => { window.terminalScreenOnlyReads = reads; }, screenOnlyReads);
  await page.locator(".xterm-screen").hover({ position: { x: 100, y: 20 } });
  return page;
}

void test("the mouse wheel reads again after a history read that brought only the screen", async () => {
  const page = await wheeledAgentTerminal(1);
  await page.clock.install();
  await page.mouse.wheel(0, -100);
  await page.getByRole("button", { name: "Back to live" }).waitFor();
  await page.clock.fastForward(1_000);
  await page.mouse.wheel(0, -100);
  await page.getByText(/^older-\d+/u).first().waitFor();
  assert.equal((await sentOf(page, "agent.recent")).length, 2);
  await page.close();
});

/** Puts the pointer in the strip of the terminal's box that its rows leave empty. */
async function hoverBelowRows(page: Page): Promise<void> {
  const strip = await page.locator(".xterm").evaluate((terminal) => {
    const box = terminal.parentElement!.getBoundingClientRect();
    const below = terminal.getBoundingClientRect().bottom;
    return { x: box.x + 100, y: (below + box.bottom) / 2, height: box.bottom - below };
  });
  assert.ok(strip.height > 1, `no room below the last row: ${String(strip.height)} px`);
  await page.mouse.move(strip.x, strip.y);
}

/** Turns the wheel once and says whether the page stopped the browser from also scrolling what is around it. */
async function turnStopped(page: Page): Promise<boolean> {
  await page.evaluate(() => {
    delete document.body.dataset.turnStopped;
    window.addEventListener("wheel", (turn) => {
      if (turn.isTrusted) document.body.dataset.turnStopped = String(turn.defaultPrevented);
    }, { once: true });
  });
  await page.mouse.wheel(0, -100);
  await page.waitForFunction(() => document.body.dataset.turnStopped !== undefined);
  return await page.evaluate(() => document.body.dataset.turnStopped === "true");
}

/** Has the agent's program change the terminal's mode, and waits until xterm has drawn past it. */
async function agentWrites(page: Page, data: string): Promise<void> {
  const { paneId, geometry } = await nthSent(page, "pane.attach", 1);
  await emit(page, { type: "pane.output", paneId, epoch: 1, sequence: 1, full: false, epochReason: "resubscribe", geometry,
    data: Buffer.from(`${data}\u001b[Hmode-set`).toString("base64") });
  await page.getByText("mode-set").first().waitFor();
}

for (const [program, mode] of [["on the other screen", "\u001b[?1049h"], ["taking the mouse itself", "\u001b[?1000h\u001b[?1006h"]] as const) {
  void test(`a wheel turn below the rows is left alone for a program ${program}`, async () => {
    const page = await wheeledAgentTerminal(0);
    await agentWrites(page, mode);
    await hoverBelowRows(page);
    assert.equal(await turnStopped(page), false);
    assert.deepEqual(await sentOf(page, "agent.keys"), []);
    await page.close();
  });
}

void test("a wheel turn below the terminal's last row moves the view", async () => {
  const page = await wheeledAgentTerminal(0);
  await page.mouse.wheel(0, -100);
  await page.getByText(/^older-\d+/u).first().waitFor();
  await hoverBelowRows(page);
  const rows = () => page.locator(".xterm-rows").innerText();
  const before = await rows();
  assert.equal(await turnStopped(page), true);
  await page.waitForFunction((shown) => (document.querySelector(".xterm-rows") as HTMLElement).innerText !== shown, before);
  await page.close();
});

void test("the kill dialog names no terminal while the only other terminal is still opening", async () => {
  const page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry" });
  const { paneId, terminalId, ...opening } = { ...ROW, nodeId: "orbit", state: "pending" };
  assert.ok(paneId !== undefined && terminalId !== undefined);
  await page.evaluate((row) => window.terminalPage.list(row), opening);
  await page.getByRole("complementary", { name: "Fleet" }).getByText("build").first().waitFor();
  await page.locator('[data-walk="agent-kill"]').click();
  const dialog = page.getByLabel("Kill confirmation");
  await dialog.waitFor();
  assert.equal(await dialog.getByText(/closes terminal/u).count(), 0);
  await page.close();
});

void test("the kill dialog names the terminal for an agent inside one, and only then", async () => {
  for (const inside of [true, false]) {
    const page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry" });
    const agent = await page.evaluate(async () => {
      const { createFixtureSnapshot } = await import(/* @vite-ignore */ `${location.origin}/src/shared/fleet/fixtureSource.ts`) as typeof import("../src/shared/fleet/fixtureSource.ts");
      const found = createFixtureSnapshot("allLive").agents.find((row) => row.sessionId === "session-invoice-retry");
      return found === undefined ? undefined : { machine: found.machine, paneId: found.paneId };
    });
    assert.ok(agent !== undefined, "the fixture has the agent");
    await page.evaluate((row) => window.terminalPage.list(row),
      { ...ROW, nodeId: agent.machine, paneId: inside ? agent.paneId : "another-pane" });
    await page.getByRole("complementary", { name: "Fleet" }).getByText("build").first().waitFor();
    await page.locator('[data-walk="agent-kill"]').click();
    const dialog = page.getByLabel("Kill confirmation");
    await dialog.waitFor();
    assert.equal(await dialog.getByText("This closes terminal build").count(), inside ? 1 : 0);
    await page.close();
  }
});

void test("Kill confines input until it is dismissed or confirmed", async () => {
  const page = await wheeledAgentTerminal(0);
  try {
    const kill = page.locator('[data-walk="agent-kill"]');
    const dialog = page.getByLabel("Kill confirmation");
    const cancel = dialog.getByRole("button", { name: "Cancel" });
    const confirm = dialog.getByRole("button", { name: "Confirm" });
    const focused = (button: typeof kill) => button.evaluate((element) => element === document.activeElement);
    const composer = page.locator('[data-walk="agent-composer"]');
    const box = await composer.boundingBox();
    assert.ok(box);

    await kill.click();
    assert.equal(await focused(cancel), true);
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focused(confirm), true);
    await page.keyboard.press("Tab");
    assert.equal(await focused(cancel), true);

    await dialog.focus();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    assert.equal(await focused(composer), false);
    const terminal = page.locator(".xterm-helper-textarea");
    await terminal.focus();
    assert.equal(await focused(terminal), false);
    await page.keyboard.type("blocked");
    await page.keyboard.press("Enter");
    assert.equal(await dialog.isVisible(), true);
    assert.equal(await composer.inputValue(), "");
    assert.deepEqual(await sentOf(page, "agent.keys"), []);
    assert.deepEqual(await sentOf(page, "agent.paste"), []);

    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.matches('[data-walk="agent-kill"]'));
    await kill.click();
    await cancel.click();
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.matches('[data-walk="agent-kill"]'));
    assert.deepEqual(await sentOf(page, "agent.kill"), []);

    await kill.click();
    await confirm.click();
    await dialog.waitFor({ state: "hidden" });
    assert.equal((await sentOf(page, "agent.kill")).length, 1);
  } finally {
    await page.close();
  }
});

void test("Kill can be cancelled after a machine join is answered", async () => {
  const page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry", touch: true });
  try {
    await page.locator('[data-walk="agent-kill"]').click();
    const kill = page.getByLabel("Kill confirmation");
    await kill.waitFor();
    await page.evaluate(() => window.terminalPage.join());
    const approve = page.getByRole("button", { name: "Approve" });
    await approve.waitFor();
    const box = await approve.boundingBox();
    assert.ok(box);
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    assert.deepEqual((await sentOf(page, "fleet.join.answer")).map((message) => message.decision), ["approve"]);
    await approve.waitFor({ state: "hidden" });
    await kill.getByRole("button", { name: "Cancel" }).click();
    await kill.waitFor({ state: "hidden" });
    assert.deepEqual(await sentOf(page, "agent.kill"), []);
  } finally {
    await page.close();
  }
});

void test("Kill closes when the agent leaves the fleet", async () => {
  const page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry" });
  try {
    await page.locator('[data-walk="agent-kill"]').click();
    const dialog = page.getByLabel("Kill confirmation");
    await dialog.waitFor();
    await page.evaluate(() => window.terminalPage.agentFleet({ rosterComplete: true }, false));
    await dialog.waitFor({ state: "detached" });
    assert.deepEqual(await sentOf(page, "agent.kill"), []);
  } finally {
    await page.close();
  }
});

void test("a terminal server error opens its details by touch and keyboard", async () => {
  const page = await mountTerminalPage(undefined, { touch: true, viewport: { width: 390, height: 844 } });
  await page.evaluate((row) => window.terminalPage.list(row), ROW);
  const attach = await nthSent(page, "pane.attach", 1);
  await emit(page, { type: "error", requestId: attach.requestId, code: "feed-unavailable", message: "Shell session expired" });
  const trigger = page.getByRole("button", { name: "The host reported a terminal error." });
  const details = page.getByText("Server error (feed-unavailable): Shell session expired");
  await trigger.waitFor();
  assert.equal(await trigger.evaluate((element) => getComputedStyle(element).whiteSpace), "normal");
  assert.ok((await trigger.boundingBox())!.height >= 44);
  assert.equal(await details.isVisible(), false);
  await trigger.tap();
  assert.equal(await trigger.getAttribute("aria-expanded"), "true");
  await details.waitFor();
  assert.equal(await page.getByRole("dialog", { name: "Terminal error details" }).getByText("The host reported a terminal error.").count(), 1);
  await trigger.press("Escape");
  await details.waitFor({ state: "hidden" });
  await trigger.press("Enter");
  await details.waitFor();
  await page.close();
});

const qualifiedAgent = "/agents/session-invoice-retry?node=orbit&occurrence=occurrence-invoice-retry";

void test("an unconfirmed Stop stays visible through a disconnect and reconnect", async () => {
  const page = await mountTerminalPage({ guardedStop: true }, { path: qualifiedAgent, agentKind: "claude" });
  try {
    await page.clock.install();
    await page.evaluate(() => window.terminalPage.ask(null));
    const stop = page.getByRole("button", { name: "stop agent", exact: true });
    await stop.click();
    await page.evaluate(() => {
      window.terminalPage.drop();
      window.terminalPage.agentFleet({ feed: "unreachable" }, false);
    });
    const notice = page.locator("[data-keyboard-hint]").getByText("Stop unconfirmed", { exact: true });
    await notice.waitFor();
    await page.clock.fastForward(7_000);
    assert.equal(await notice.isVisible(), true);
    await page.evaluate(() => {
      window.terminalPage.reconnect();
      window.terminalPage.agentFleet({});
    });
    await stop.waitFor();
    assert.equal(await notice.isVisible(), true);
  } finally {
    await page.close();
  }
});

void test("the working agent offers guarded Stop while another tab holds it", async () => {
  const page = await mountTerminalPage({ guardedStop: true }, { path: qualifiedAgent, agentKind: "claude", leaseOwner: "other-tab" });
  try {
    await page.evaluate(() => window.terminalPage.ask(null));
    await page.getByRole("button", { name: "stop agent", exact: true }).click();
    assert.equal((await nthSent(page, "agent.keys", 1)).type, "agent.keys");
  } finally {
    await page.close();
  }
});

void test("an open working agent keeps its screen and draft while its machine is away", async () => {
  const page = await mountTerminalPage({ guardedStop: true }, { path: qualifiedAgent, agentKind: "claude" });
  await page.evaluate(() => window.terminalPage.ask(null));
  await page.getByRole("tab", { name: "Terminal" }).click();
  const { requestId, paneId, geometry } = await nthSent(page, "pane.attach", 1);
  await emit(page, { type: "pane.snapshot", requestId, paneId, epoch: 1, sequence: 0, truncated: false, full: true,
    epochReason: "resubscribe", geometry, data: Buffer.from("last screen").toString("base64") });
  const screen = page.locator(".xterm-rows").getByText("last screen");
  await screen.waitFor();
  const draft = page.locator("textarea:not(.xterm-helper-textarea)");
  const stop = page.getByRole("button", { name: "stop agent", exact: true });
  await stop.click();
  const keysBefore = await sentOf(page, "agent.keys");
  assert.equal(keysBefore.length, 1);
  await draft.fill("/");
  const picker = page.locator("#agent-slash-picker");
  await picker.waitFor();
  await emit(page, { type: "pane.resync-required", paneId, epoch: 1, sequence: 1,
    epochReason: "frame-too-large", reason: "frame-too-large" });
  const failure = page.getByRole("button", { name: /Reload to reconnect/ });
  await failure.waitFor();
  await page.evaluate(() => window.terminalPage.agentFleet({ feed: "unreachable" }, false));
  const notice = page.getByText("orbit is not connected", { exact: true }).first();
  await notice.or(page.getByRole("region", { name: "Agent not found" })).waitFor();
  assert.equal(await notice.isVisible(), true);
  assert.equal(await page.getByText("orbit is not connected", { exact: true }).count(), 1);
  assert.equal(await failure.count(), 0);
  assert.equal(await page.getByText("Machine feed unreachable", { exact: true }).count(), 0);
  assert.equal(await page.locator("[data-terminal-state-line]").count(), 0);
  assert.equal(await screen.isVisible(), true);
  assert.equal(await draft.inputValue(), "/");
  assert.equal(await draft.isDisabled(), true);
  assert.equal(await picker.count(), 0);
  assert.equal(await page.getByRole("button", { name: /^(kill|stop agent)$/iu }).count(), 0);
  await page.locator(".xterm-helper-textarea").press("A");
  assert.deepEqual(await sentOf(page, "agent.keys"), keysBefore);
  const send = page.getByRole("button", { name: "Send", exact: true });
  assert.equal(await send.isDisabled(), true);
  await page.evaluate(() => window.terminalPage.agentFleet({ rosterComplete: false }));
  const waiting = page.getByText("Waiting for the machine's agent list.", { exact: true }).first();
  await waiting.or(stop).waitFor();
  assert.equal(await waiting.isVisible(), true);
  await page.locator(".xterm-helper-textarea").press("B");
  assert.deepEqual(await sentOf(page, "agent.keys"), keysBefore);
  await page.evaluate(() => window.terminalPage.agentFleet({ rosterComplete: true }, true, true));
  await page.waitForFunction(() => window.terminalPage.agentRoute().includes("occurrence=occurrence-returned"));
  assert.equal(await picker.count(), 0);
  assert.equal(await draft.inputValue(), "/");
  await stop.click();
  await nthSent(page, "agent.keys", 2);
  await send.click();
  assert.equal((await nthSent(page, "agent.prompt", 1)).type, "agent.prompt");
  await page.close();
});

void test("a page opened during a machine outage shows only the connection notice", async () => {
  const page = await mountTerminalPage(undefined, { path: qualifiedAgent, away: true });
  const notice = page.getByText("orbit is not connected", { exact: true }).first();
  await notice.or(page.getByRole("region", { name: "Agent not found" })).waitFor();
  assert.equal(await notice.isVisible(), true);
  assert.equal(await page.locator(".xterm, textarea").count(), 0);
  await page.close();
});

void test("an agent page waits for the list and then follows the returning launch", async () => {
  const page = await mountTerminalPage(undefined, { path: qualifiedAgent, away: true });
  await page.getByText("orbit is not connected", { exact: true }).first().waitFor();
  await page.evaluate(() => window.terminalPage.agentFleet({ rosterComplete: false }, true, true));
  const waiting = page.getByText("Waiting for the machine's agent list.", { exact: true }).first();
  await waiting.or(page.getByRole("region", { name: "Agent not found" })).waitFor();
  assert.equal(await waiting.isVisible(), true);
  await page.evaluate(() => window.terminalPage.agentFleet({ rosterComplete: true }, true, true));
  await page.getByRole("tab", { name: "Terminal" }).or(page.getByRole("region", { name: "Agent not found" })).waitFor();
  assert.equal(await page.getByRole("tab", { name: "Terminal" }).isVisible(), true);
  await page.waitForFunction(() => window.terminalPage.agentRoute().includes("occurrence=occurrence-returned"));
  await page.close();
});

void test("a complete list without the agent shows Agent not found", async () => {
  const page = await mountTerminalPage(undefined, { path: qualifiedAgent, away: true });
  await page.getByText("orbit is not connected", { exact: true }).first().waitFor();
  await page.evaluate(() => window.terminalPage.agentFleet({ rosterComplete: false }, false));
  const waiting = page.getByText("Waiting for the machine's agent list.", { exact: true }).first();
  await waiting.or(page.getByRole("region", { name: "Agent not found" })).waitFor();
  assert.equal(await waiting.isVisible(), true);
  await page.evaluate(() => window.terminalPage.agentFleet({ rosterComplete: true }, false));
  await page.getByRole("region", { name: "Agent not found" }).waitFor();
  await page.close();
});
