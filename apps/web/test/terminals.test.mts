import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { Page } from "playwright";

import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, UPDATE_RUNNING_CLOSE, clientMessageSchema, parseServerMessage, type ClientMessage } from "@cairn/contract";

import { createTerminalTransport } from "../src/features/transport/terminals.ts";
import type { TerminalClient } from "../src/shared/fleet/terminals.ts";
import type { TerminalFormProps } from "../src/features/spawn/components/TerminalForm.tsx";
import type { FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { browser, launchBrowser } from "./support/launched-browser.mts";
import { emit, mountTerminalPage, nthSent, ROW, sentOf, wheeledAgentTerminal } from "./support/terminal-page.mts";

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
  const { sent, transport, client, list, receive, lastId } = connected();
  list(ROW);
  const closing = client.close("one");
  assert.deepEqual(sent.at(-1), { type: "terminal.close", requestId: lastId(), id: "one" });
  receive({ type: "terminal.closed", requestId: lastId(), id: "one", alreadyGone: false });
  assert.equal(await closing, null);
  assert.deepEqual(client.view(), { terminals: [] });
  const dropped = { state: "down", since: null, reason: null, displayGrace: { drop: 1, active: [1] } } as const;
  client.display.update(dropped); transport.disconnect();
  assert.deepEqual(client.display.read(client.view(), dropped).value, { terminals: [] });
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
  assert.ok(without.includes("Update Harborwall on m1"));
  assert.ok(submitOff(without));
});

void test("a machine that has not said what it can do shows no update text and no usable button", () => {
  const unsaid = renderForm(feed({ actionCapabilities: [] }));
  const updateNotice = /Update .+ on .+/u;
  assert.match("Update Cairn on m1", updateNotice);
  assert.doesNotMatch(unsaid, updateNotice);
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
  interface Window {
    terminalWire: PageWire;
    terminalGrace: { drop: () => Promise<void>; reconnect: (rows: unknown[]) => Promise<void>; closes: () => number; refuseClose: () => Promise<void>;
      show: (visible: boolean) => Promise<void>; update: (rows: unknown[]) => Promise<void>; host: (id: string) => Promise<void>; signOut: () => Promise<void>; connect: () => Promise<void> };
    terminalFeedback: {
      drop: () => Promise<void>;
      reconnect: () => Promise<void>;
      connectPending: () => Promise<void>;
      connectPendingWithoutHeld: () => Promise<void>;
      fresh: () => Promise<void>;
      connecting: () => Promise<void>;
      pulse: () => Promise<void>;
      bounce: () => Promise<void>;
      closes: () => number;
      refuseClose: () => Promise<void>;
    };
  }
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

void test("a refused close of a going update offers Stop update, which sends the word to stop it", async () => {
  const page = await mountSpawnPage();
  await showList(page, ROW);
  const rail = page.getByRole("complementary", { name: "Fleet" });
  await rail.getByRole("button", { name: "Close build" }).click();
  await rail.getByRole("button", { name: "Close", exact: true }).click();
  await page.evaluate(async (message) => {
    const asked = window.terminalWire.sent.findLast((frame) => frame.type === "terminal.close") as Readonly<{ requestId: string }>;
    await window.terminalWire.receive({ type: "error", requestId: asked.requestId, code: "validation-failed", message });
  }, UPDATE_RUNNING_CLOSE);
  await rail.getByText(UPDATE_RUNNING_CLOSE).waitFor();
  await rail.getByRole("button", { name: "Stop update" }).click();
  const closes = await page.evaluate(() => window.terminalWire.sent.filter((frame) => frame.type === "terminal.close"));
  assert.deepEqual(closes.map((frame) => "stopUpdate" in frame && frame.stopUpdate), [false, true]);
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

void test("the agent page asks for the terminal list when it opens, on a phone too", async () => {
  // The mount returns only once the list has been asked for.
  const page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry", touch: true });
  assert.equal(await page.getByLabel("Kill confirmation").count(), 0);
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
    const box = await page.locator(".xterm-screen").boundingBox();
    assert.ok(box);

    await kill.click();
    assert.equal(await focused(cancel), true);
    await page.keyboard.press("Shift+Tab");
    assert.equal(await focused(confirm), true);
    await page.keyboard.press("Tab");
    assert.equal(await focused(cancel), true);

    await dialog.focus();
    await page.mouse.click(box.x + box.width / 2, box.y + box.height / 2);
    const terminal = page.locator(".xterm-helper-textarea");
    await terminal.focus();
    assert.equal(await focused(terminal), false);
    await page.keyboard.type("blocked");
    await page.keyboard.press("Enter");
    assert.equal(await dialog.isVisible(), true);
    assert.deepEqual(await sentOf(page, "agent.keys"), []);
    assert.deepEqual(await sentOf(page, "agent.paste"), []);

    await page.keyboard.press("Escape");
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.matches('[data-walk="agent-kill"]'));
    await page.getByRole("tab", { name: /^Chat/u }).click();
    const composer = page.locator('[data-walk="agent-composer"]');
    const composerBox = await composer.boundingBox();
    assert.ok(composerBox);
    await kill.click();
    await page.mouse.click(composerBox.x + composerBox.width / 2, composerBox.y + composerBox.height / 2);
    assert.equal(await focused(composer), false);
    await page.keyboard.type("blocked");
    assert.equal(await composer.inputValue(), "");
    await cancel.click();
    await dialog.waitFor({ state: "hidden" });
    await page.waitForFunction(() => document.activeElement?.matches('[data-walk="agent-kill"]'));
    assert.deepEqual(await sentOf(page, "agent.kill"), []);

    await kill.click();
    await confirm.click();
    await dialog.waitFor({ state: "hidden" });
    // The Kill button is off now, so the row of buttons takes the focus.
    await page.waitForFunction(() => document.activeElement?.matches("[data-agent-controls]"));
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
  await page.getByRole("tab", { name: "Chat" }).click();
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
  await page.getByRole("tab", { name: "Terminal" }).click();
  assert.equal(await screen.isVisible(), true);
  assert.equal(await draft.inputValue(), "/");
  assert.equal(await draft.isDisabled(), true);
  assert.equal(await picker.count(), 0);
  assert.equal(await page.getByRole("button", { name: /^(kill|stop agent)$/iu }).count(), 0);
  await page.locator(".xterm-helper-textarea").press("A");
  assert.deepEqual(await sentOf(page, "agent.keys"), keysBefore);
  await page.getByRole("tab", { name: "Chat" }).click();
  const send = page.getByRole("button", { name: "Send", exact: true });
  assert.equal(await send.isDisabled(), true);
  await page.getByRole("tab", { name: "Terminal" }).click();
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
  assert.equal(await stop.isEnabled(), true);
  await stop.click();
  await nthSent(page, "agent.keys", 2);
  await page.getByRole("tab", { name: "Chat" }).click();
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

void test("the terminal view has no message box and one Stop at the top, and a change of view keeps the draft and the terminal's size", async () => {
  const page = await mountTerminalPage({ guardedStop: true }, { path: qualifiedAgent, agentKind: "claude" });
  try {
    await page.evaluate(() => window.terminalPage.ask(null));
    const box = page.getByRole("combobox", { name: "Message to the agent" });
    const stop = page.getByRole("button", { name: "stop agent", exact: true });
    await page.getByRole("tab", { name: "Chat" }).click();
    await box.fill("Look.");
    const stopInBox = () => stop.evaluate((button) => button.closest("[data-composer-slot]") !== null);
    assert.deepEqual([await stop.count(), await stopInBox()], [1, true], "the chat keeps its Stop in the box");
    await page.getByRole("tab", { name: "Terminal" }).click();
    const { requestId, paneId, geometry } = await nthSent(page, "pane.attach", 1);
    await emit(page, { type: "pane.snapshot", requestId, paneId, epoch: 1, sequence: 0, truncated: false, full: true,
      epochReason: "resubscribe", geometry, data: Buffer.from("ready").toString("base64") });
    await page.getByText("ready").first().waitFor();
    await nthSent(page, "pane.resize", 1);
    const terminal = await page.locator(".xterm").elementHandle();
    assert.equal(await box.count(), 0);
    assert.deepEqual([await stop.count(), await stopInBox()], [1, false]);
    // A size goes out only after the terminal's resize delay, so the test steps that clock.
    await page.clock.install();
    const terminalSettles = async (): Promise<void> => {
      // Answers after the page's own size observers have run for the new layout.
      await terminal!.evaluate((element) => new Promise<void>((resolve) => {
        new ResizeObserver((_entries, observer) => { observer.disconnect(); resolve(); }).observe(element);
      }));
      await page.clock.runFor(1_000);
    };
    const lastSize = async () => (await sentOf(page, "pane.resize")).at(-1)!.geometry;
    const size = await lastSize();
    const sizes = (await sentOf(page, "pane.resize")).length;
    await page.getByRole("tab", { name: "Chat" }).click();
    await terminalSettles();
    assert.deepEqual(await lastSize(), size, "the chat view sends no smaller size");
    assert.equal(await box.inputValue(), "Look.");
    await page.getByRole("tab", { name: "Terminal" }).click();
    await terminalSettles();
    assert.deepEqual(await lastSize(), size, "the terminal view sends no other size");
    assert.equal((await sentOf(page, "pane.resize")).length, sizes, "no size is sent for a change of view");
    assert.equal(await terminal!.evaluate((element) => element === document.querySelector(".xterm")), true);
    await stop.click();
    assert.equal((await nthSent(page, "agent.keys", 1)).type, "agent.keys");
  } finally {
    await page.close();
  }
});

void test("at phone width an open or collapsed header shows one Stop in either view, and its coming adds no height", async (context) => {
  const page = await mountTerminalPage({ guardedStop: true }, { path: qualifiedAgent, agentKind: "claude", touch: true });
  try {
    const stop = page.getByRole("button", { name: "stop agent", exact: true });
    const header = async () => (await page.locator("[data-agent-top-bar]").boundingBox())!.height;
    await page.getByRole("tab", { name: "Terminal" }).click();
    const idle = await header();
    const withoutStop = await page.locator("[data-agent-top-bar]").evaluate((bar) => {
      const button = bar.querySelector<HTMLButtonElement>('[data-walk="agent-stop"]');
      if (button === null) throw new Error("Missing reserved Stop button");
      const display = button.style.display;
      button.style.display = "none";
      try {
        return bar.getBoundingClientRect().height;
      } finally {
        button.style.display = display;
      }
    });
    assert.equal(idle, withoutStop, "reserving Stop adds no height to the open terminal header");
    await page.getByRole("button", { name: "Collapse agent header" }).click();
    assert.equal(await header(), 28, "the collapsed terminal header stays short while idle");
    await page.getByRole("button", { name: "Expand agent header" }).click();
    await page.evaluate(() => window.terminalPage.ask(null));
    await stop.waitFor();
    const working = await header();
    context.diagnostic(`390 px header height with Stop hidden: ${String(idle)} px, visible: ${String(working)} px`);
    assert.equal(working, idle, "Stop takes a place that was already there");
    const target = (await stop.boundingBox())!;
    assert.deepEqual([target.width, target.height], [44, 44]);
    for (const view of ["Terminal", "Chat"]) {
      await page.getByRole("tab", { name: view }).click();
      assert.equal(await stop.count(), 1, view + ", header open");
      await page.getByRole("button", { name: "Collapse agent header" }).click();
      assert.equal(await page.evaluate(() => localStorage.getItem("cairn.agent.headerCollapsed")), "true");
      assert.equal(await header(), 28, view + ", collapsed header height");
      assert.equal(await stop.count(), 1, view + ", header collapsed");
      if (view === "Terminal") assert.equal((await stop.boundingBox())!.width, 44);
      await page.getByRole("button", { name: "Expand agent header" }).click();
    }
    await page.getByRole("tab", { name: "Terminal" }).click();
    await page.evaluate(() => window.terminalPage.agentRows({ "session-invoice-retry": { paneSize: "unavailable" } }));
    await page.locator("[data-agent-notices]").getByText("Not available on the host", { exact: true }).waitFor();
    assert.equal(await page.getByRole("checkbox", { name: "Fixed size" }).isVisible(), true);
    assert.equal(await page.locator("[data-agent-controls]").getByText("Not available on the host", { exact: true }).count(), 0);
    await page.evaluate(() => window.terminalPage.agentFleet({ actionCapabilities: [] }));
    await page.addStyleTag({ content: '[data-agent-top-bar] [data-view-tab] { font-family: Courier, monospace; font-size: 18px !important; }' });
    const unavailableChat = page.getByRole("tab", { name: "Chat · unavailable" });
    await unavailableChat.waitFor();
    const fixedSize = page.locator("label").filter({ has: page.getByRole("checkbox", { name: "Fixed size" }) });
    const lastTab = (await page.getByRole("tab", { name: "Terminal" }).boundingBox())!;
    const fixed = (await fixedSize.boundingBox())!;
    const stopBounds = (await page.locator('[data-agent-controls] [data-walk="agent-stop"]').boundingBox())!;
    assert.ok(lastTab.x + lastTab.width <= fixed.x + 1, "the wide Terminal label stays within the tabs");
    assert.ok(fixed.x + fixed.width <= stopBounds.x + 1, "Fixed size does not run underneath Stop");
  } finally {
    await page.close();
  }
});

void test("returning to the terminal with a saved input line keeps the pane geometry", async () => {
  const page = await mountTerminalPage(undefined, { path: qualifiedAgent, agentKind: "claude", touch: true });
  try {
    const terminalTab = page.getByRole("tab", { name: "Terminal" });
    const chatTab = page.getByRole("tab", { name: /^Chat/u });
    await terminalTab.click();
    const first = await nthSent(page, "pane.attach", 1);
    const snapshot = async (attach: typeof first, geometry: unknown): Promise<void> => {
      await emit(page, { type: "pane.snapshot", requestId: attach.requestId, paneId: attach.paneId, epoch: 1,
        sequence: 0, truncated: false, full: true, epochReason: "resubscribe", geometry, data: Buffer.from("ready").toString("base64") });
      await page.locator('[data-terminal-state="attached"]').waitFor();
    };
    await snapshot(first, first.geometry);
    const fitted = await nthSent(page, "pane.resize", 1);
    await chatTab.click();
    await page.getByRole("combobox", { name: "Message to the agent" }).fill("Look.");
    await page.getByRole("button", { name: "Send", exact: true }).click();
    const prompt = await nthSent(page, "agent.prompt", 1);
    await page.evaluate((requestId) => window.terminalPage.holdPromptOverInputLine(requestId), prompt.requestId);
    await page.locator("[data-input-line]").waitFor();
    await terminalTab.click();
    await page.evaluate(() => window.terminalPage.agentRows({}, "/"));
    await page.locator("[data-terminal-region]").waitFor({ state: "detached" });
    await page.evaluate((path) => window.terminalPage.agentRows({}, path), qualifiedAgent);
    await page.locator("[data-terminal-region] [data-input-line]").waitFor();
    const reopened = await nthSent(page, "pane.attach", 2);
    const before = (await sentOf(page, "pane.resize")).length;
    await page.clock.install();
    await snapshot(reopened, fitted.geometry);
    await page.locator(".xterm").evaluate((element) => new Promise<void>((resolve) => {
      new ResizeObserver((_entries, observer) => { observer.disconnect(); resolve(); }).observe(element);
    }));
    await page.clock.runFor(1_000);
    const requests = (await sentOf(page, "pane.resize")).slice(before);
    assert.ok(requests.length <= 1, "only the usual initial resize may be sent on a fresh attach");
    for (const request of requests) assert.deepEqual(request.geometry, fitted.geometry);
  } finally {
    await page.close();
  }
});

void test("a paused agent keeps its last status when the roster goes away", async () => {
  const page = await mountTerminalPage(undefined, { path: qualifiedAgent });
  try {
    const status = page.locator("[data-agent-status]");
    await page.evaluate(() => window.terminalPage.agentRows({
      "session-invoice-retry": { role: "orchestrator", parentId: null, parentRef: undefined, assignment: "working", background: true },
    }));
    await page.locator('[data-agent-status="working"]').waitFor();
    await page.evaluate(() => window.terminalPage.agentFleet({ feed: "unreachable" }, false));
    await page.getByText("orbit is not connected", { exact: true }).first().waitFor();
    assert.equal(await status.getAttribute("data-agent-status"), "working");
  } finally {
    await page.close();
  }
});

void test("a sessionless page header says stale when its agent's feed stops", async () => {
  const page = await mountTerminalPage(undefined, { path: qualifiedAgent });
  try {
    await page.evaluate(() => window.terminalPage.agentRows({
      "session-invoice-retry": { sessionId: null, liveness: "starting", assignment: "waiting", feed: "dropped" },
    }, "/agents/on/orbit/invoice-retry?occurrence=occurrence-invoice-retry"));
    const header = page.locator("header").filter({ hasText: /starting agent|stale/u }).first();
    await header.waitFor();
    assert.equal(await header.locator('[data-agent-status="stale"]').count(), 1);
  } finally {
    await page.close();
  }
});

void test("the agent status popover separates the word and age from its reason", async () => {
  const page = await mountTerminalPage(undefined, { path: qualifiedAgent });
  try {
    const cases = [
      { fields: { assignment: "unknown", inputUnknownReason: "screen-unreadable" }, word: "input unknown",
        lines: ["input unknown, 4m", "The screen could not be read."] },
      { fields: { assignment: "working", background: true }, word: "background",
        lines: ["background, 4m", "turn ended, a background task is still running"] },
      { fields: { assignment: "waiting", activeRun: { label: "web tests", elapsedSeconds: 720 } }, word: "waiting on run",
        lines: ["waiting on run, 12m", "web tests"] },
      { fields: { assignment: "waiting", activeRun: undefined }, word: "idle", lines: ["idle, 4m"] },
    ];
    for (const { fields, word, lines } of cases) {
      await page.evaluate((reading) => window.terminalPage.agentRows({
        "session-invoice-retry": { liveness: "idle", quietSeconds: 240, ...reading },
      }), fields);
      const status = page.locator(`[data-agent-status="${word}"]`);
      await page.locator("[data-agent-readings] button").filter({ has: status }).click();
      const popover = page.getByRole("dialog", { name: "Agent status" });
      await popover.waitFor();
      assert.deepEqual(await popover.locator("p").allTextContents(), lines);
      await page.keyboard.press("Escape");
      await popover.waitFor({ state: "hidden" });
    }
  } finally {
    await page.close();
  }
});

void test("terminal actions explain a lost connection without hiding update errors", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const page = await browser.newPage();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`);
  await page.evaluate(async ({ origin, row, updateClose, protocolMin, protocolMax }) => {
    const load = async <Module,>(path: string) => await import(`${origin}${path}`) as Module;
    const { act, createElement, createRoot } = await load<{
      act: (callback: () => void) => Promise<void>;
      createElement: (type: unknown, props?: unknown, ...children: unknown[]) => ReactNode;
      createRoot: (container: HTMLElement) => { render: (children: ReactNode) => void };
    }>("/sign-out-shell-browser-harness.js");
    const { LiveFleetSource } = await load<typeof import("../src/shared/fleet/liveSource.ts")>("/src/shared/fleet/liveSource.ts");
    const { FleetSourceProvider } = await load<typeof import("../src/shared/fleet/source.ts")>("/src/shared/fleet/source.ts");
    const { TerminalProvider } = await load<typeof import("../src/shared/fleet/terminals.ts")>("/src/shared/fleet/terminals.ts");
    const { TerminalGroup } = await load<typeof import("../src/features/fleet/components/TerminalGroup.tsx")>("/src/features/fleet/components/TerminalGroup.tsx");
    const { createLiveFleetSocketBridge } = await load<typeof import("../src/features/transport/useLiveFleetSource.ts")>("/src/features/transport/useLiveFleetSource.ts");
    await load("/src/styles.css");
    const feeds = [{ machine: "mac", feed: "live" as const, since: null }];
    const source = new LiveFleetSource({ initialSnapshot: {
      agents: [], feeds, departures: [], transport: { state: "live", since: null, reason: null },
    } });
    const sent: ClientMessage[] = [];
    const send = (text: string) => sent.push(JSON.parse(text) as ClientMessage) > 0;
    const bridge = createLiveFleetSocketBridge(source, { sendRef: { current: send }, closeForReconnectRef: { current: () => undefined } });
    const receive = (message: object) => bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
    const connect = () => {
      bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
      const hello = sent.findLast((message) => message.type === "hello");
      if (hello?.type !== "hello") throw new Error("Missing hello");
      receive({ type: "hello.ack", requestId: hello.requestId, protocolVersion: protocolMax,
        protocolVersions: { min: protocolMin, max: protocolMax }, capabilities: [], ownerId: "owner", nodeId: "host-a" });
    };
    let held = false;
    let retain = false;
    const heldView = { terminals: [row] };
    const client = { ...bridge.terminals, view: () => bridge.terminals.view() ?? (retain ? heldView : undefined) };
    const root = createRoot(document.getElementById("root")!);
    const render = () => root.render(createElement(FleetSourceProvider, { source },
      createElement(TerminalProvider, { value: client }, createElement(TerminalGroup, { feeds, held }))));
    const reply = () => {
      const request = sent.findLast((message) => message.type === "terminal.list.subscribe");
      if (request?.type !== "terminal.list.subscribe") throw new Error("Missing terminal list request");
      receive({ type: "terminal.list", requestId: request.requestId, terminals: [row] });
      held = false;
      retain = false;
      render();
    };
    connect();
    await act(() => render());
    await act(() => reply());
    window.terminalFeedback = {
      drop: () => act(() => { held = true; retain = true; bridge.callbacks.onClose({} as CloseEvent); render(); }),
      reconnect: () => act(() => { connect(); reply(); }),
      connectPending: () => act(() => { connect(); render(); }),
      connectPendingWithoutHeld: () => act(() => { held = false; connect(); render(); }),
      fresh: () => act(() => reply()),
      connecting: () => act(() => source.setTransportState("connecting")),
      pulse: () => act(() => receive({ type: "agent.feed.status", nodeId: "mac", status: "feed-available" })),
      bounce: () => act(() => { connect(); bridge.callbacks.onClose({} as CloseEvent); render(); }),
      closes: () => sent.filter((message) => message.type === "terminal.close").length,
      refuseClose: () => act(() => {
        const close = sent.findLast((message) => message.type === "terminal.close");
        if (close?.type !== "terminal.close") throw new Error("Missing terminal close request");
        receive({ type: "error", requestId: close.requestId, code: "validation-failed", message: updateClose });
      }),
    };
  }, { origin: sharedWebTestServerUrl(), row: ROW, updateClose: UPDATE_RUNNING_CLOSE, protocolMin: PROTOCOL_VERSION_MIN, protocolMax: PROTOCOL_VERSION_MAX });
  try {
    const group = page.getByRole("region", { name: "Terminals" });
    const close = group.getByRole("button", { name: "Close build" });
    await close.waitFor();
    const closeElement = await close.elementHandle();
    assert.ok(closeElement !== null);
    const opacity = await close.evaluate((element) => getComputedStyle(element).opacity);
    const link = group.getByRole("link", { name: /build/u });
    const address = await link.getAttribute("href");
    await page.evaluate(() => window.terminalFeedback.drop());
    assert.equal(await closeElement.evaluate((element) => element.isConnected), true);
    assert.equal(await close.evaluate((element) => getComputedStyle(element).opacity), opacity);
    assert.equal(await close.isDisabled(), false);
    assert.equal(await link.getAttribute("href"), address);
    await close.click();
    assert.equal(await page.evaluate(() => window.terminalFeedback.closes()), 0);
    assert.equal(await group.getByText("Not connected").count(), 1);
    await page.evaluate(() => window.terminalFeedback.connecting());
    assert.equal(await group.getByText("Not connected").count(), 1);
    await page.evaluate(() => window.terminalFeedback.bounce());
    assert.equal(await group.getByText("Not connected").count(), 0);
    await page.evaluate(() => window.terminalFeedback.connectPendingWithoutHeld());
    await close.click();
    assert.equal(await group.getByText("Not connected").count(), 1);
    assert.equal(await page.evaluate(() => window.terminalFeedback.closes()), 0);
    await page.evaluate(() => window.terminalFeedback.pulse());
    assert.equal(await group.getByText("Not connected").count(), 1);
    await page.evaluate(() => window.terminalFeedback.fresh());
    assert.equal(await group.getByText("Not connected").count(), 0);
    await close.click();
    const confirm = group.getByRole("group", { name: "Close build" }).getByRole("button", { name: "Close", exact: true });
    const confirmElement = await confirm.elementHandle();
    assert.ok(confirmElement !== null);
    const confirmOpacity = await confirm.evaluate((element) => getComputedStyle(element).opacity);
    await page.evaluate(() => window.terminalFeedback.drop());
    assert.equal(await confirmElement.evaluate((element) => element.isConnected), true);
    assert.equal(await confirm.evaluate((element) => getComputedStyle(element).opacity), confirmOpacity);
    assert.equal(await confirm.isDisabled(), false);
    await confirm.click();
    assert.equal(await page.evaluate(() => window.terminalFeedback.closes()), 0);
    assert.equal(await group.getByText("Not connected").count(), 1);
    await page.evaluate(() => window.terminalFeedback.connectPending());
    assert.equal(await group.getByText("Not connected").count(), 0);
    await confirm.click();
    assert.equal(await group.getByText("Not connected").count(), 1);
    assert.equal(await page.evaluate(() => window.terminalFeedback.closes()), 0);
    await page.evaluate(() => window.terminalFeedback.fresh());
    assert.equal(await group.getByText("Not connected").count(), 0);
    await confirm.click();
    await page.evaluate(() => window.terminalFeedback.refuseClose());
    const stop = group.getByRole("button", { name: "Stop update" });
    await stop.waitFor();
    const stopElement = await stop.elementHandle();
    assert.ok(stopElement !== null);
    const stopOpacity = await stop.evaluate((element) => getComputedStyle(element).opacity);
    await page.evaluate(() => window.terminalFeedback.drop());
    assert.equal(await stopElement.evaluate((element) => element.isConnected), true);
    assert.equal(await stop.evaluate((element) => getComputedStyle(element).opacity), stopOpacity);
    assert.equal(await stop.isDisabled(), false);
    await stop.click();
    assert.equal(await page.evaluate(() => window.terminalFeedback.closes()), 1);
    assert.equal(await group.getByText("Not connected").count(), 1);
    assert.equal(await group.getByText(UPDATE_RUNNING_CLOSE).count(), 1);
    assert.equal(await stop.count(), 1);
    await page.evaluate(() => window.terminalFeedback.bounce());
    assert.equal(await group.getByText("Not connected").count(), 0);
    assert.equal(await stop.count(), 1);
    await page.evaluate(() => window.terminalFeedback.connectPending());
    await stop.click();
    assert.equal(await group.getByText("Not connected").count(), 1);
    assert.equal(await group.getByText(UPDATE_RUNNING_CLOSE).count(), 1);
    assert.equal(await page.evaluate(() => window.terminalFeedback.closes()), 1);
    await page.evaluate(() => window.terminalFeedback.fresh());
    assert.equal(await group.getByText("Not connected").count(), 0);
    assert.equal(await stop.count(), 1);
  } finally { await page.close(); }
});

void test("terminal links and buttons stay in place during a short browser drop", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const page = await browser.newPage();
  await page.clock.install();
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`);
  await page.evaluate(async ({ origin, row, updateClose, protocolMin, protocolMax }) => {
    const load = async <Module,>(path: string) => await import(`${origin}${path}`) as Module;
    const { act, createElement, createRoot } = await load<{
      act: (callback: () => void) => Promise<void>;
      createElement: (type: unknown, props?: unknown, ...children: unknown[]) => ReactNode;
      createRoot: (container: HTMLElement) => { render: (children: ReactNode) => void };
    }>("/sign-out-shell-browser-harness.js");
    const { LiveFleetSource } = await load<typeof import("../src/shared/fleet/liveSource.ts")>("/src/shared/fleet/liveSource.ts");
    const { FleetSourceProvider } = await load<typeof import("../src/shared/fleet/source.ts")>("/src/shared/fleet/source.ts");
    const { TerminalProvider } = await load<typeof import("../src/shared/fleet/terminals.ts")>("/src/shared/fleet/terminals.ts");
    const { TerminalGroup } = await load<typeof import("../src/features/fleet/components/TerminalGroup.tsx")>("/src/features/fleet/components/TerminalGroup.tsx");
    await load("/src/styles.css");
    const { createLiveFleetSocketBridge } = await load<typeof import("../src/features/transport/useLiveFleetSource.ts")>("/src/features/transport/useLiveFleetSource.ts");
    const feeds = [{ machine: "mac", feed: "live" as const, since: null }];
    const source = new LiveFleetSource({ initialSnapshot: { agents: [], feeds, departures: [], transport: { state: "live", since: null, reason: null } }, monotonicNow: () => Date.now() });
    const sent: ClientMessage[] = [];
    const send = (text: string) => sent.push(JSON.parse(text) as ClientMessage) > 0;
    const bridge = createLiveFleetSocketBridge(source, { sendRef: { current: send }, closeForReconnectRef: { current: () => undefined } });
    const receive = (message: object) => bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
    const connect = (nodeId = "host-a") => {
      bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
      const hello = sent.findLast((message) => message.type === "hello");
      if (hello?.type !== "hello") throw new Error("Missing hello");
      receive({ type: "hello.ack", requestId: hello.requestId, protocolVersion: protocolMax,
        protocolVersions: { min: protocolMin, max: protocolMax }, capabilities: [], ownerId: "owner", nodeId });
    };
    connect();
    const root = createRoot(document.getElementById("root")!);
    const show = (visible: boolean) => root.render(createElement(FleetSourceProvider, { source },
      createElement(TerminalProvider, { value: bridge.terminals }, visible ? createElement(TerminalGroup, { feeds }) : null)));
    await act(() => show(true));
    const reply = (rows: unknown[]) => {
      const request = sent.findLast((message) => message.type === "terminal.list.subscribe");
      if (request?.type !== "terminal.list.subscribe") throw new Error(`Missing terminal list request: ${sent.map((message) => message.type).join(", ")}; ${JSON.stringify(source.snapshot().transport)}`);
      receive({ type: "terminal.list", requestId: request.requestId, terminals: rows });
    };
    await act(() => reply([row]));
    window.terminalGrace = {
      drop: () => act(() => bridge.callbacks.onClose({} as CloseEvent)),
      reconnect: (rows) => act(() => { if (source.snapshot().transport.state !== "live") connect(); reply(rows); }),
      closes: () => sent.filter((message) => message.type === "terminal.close").length,
      show: (visible) => act(() => show(visible)),
      update: (rows) => act(() => reply(rows)),
      host: (id) => act(() => connect(id)),
      signOut: () => act(() => bridge.callbacks.onClose({ code: 1008, reason: "signed-out" } as CloseEvent)),
      connect: () => act(() => connect()),
      refuseClose: () => act(() => {
        const request = sent.findLast((message) => message.type === "terminal.close");
        if (request?.type !== "terminal.close") throw new Error("Missing terminal close request");
        receive({ type: "error", requestId: request.requestId, code: "validation-failed", message: updateClose });
      }),
    };
  }, { origin: sharedWebTestServerUrl(), row: ROW, updateClose: UPDATE_RUNNING_CLOSE, protocolMin: PROTOCOL_VERSION_MIN, protocolMax: PROTOCOL_VERSION_MAX });
  try {
    const group = page.getByRole("region", { name: "Terminals" });
    await group.waitFor();
    const close = group.getByRole("button", { name: "Close build" });
    const link = group.getByRole("link", { name: /build/u });
    const buttonElement = await close.elementHandle();
    const linkElement = await link.elementHandle();
    assert.ok(buttonElement !== null && linkElement !== null);
    const opacity = await close.evaluate((element) => getComputedStyle(element).opacity);
    const address = await link.getAttribute("href");
    assert.equal(address, "/terminals/one");
    await link.focus();
    await page.evaluate(() => window.terminalGrace.drop());
    assert.equal(await group.count(), 1);
    assert.equal(await buttonElement.evaluate((element) => element.isConnected), true);
    assert.equal(await linkElement.evaluate((element) => element.isConnected), true);
    assert.equal(await link.getAttribute("href"), address);
    assert.equal(await link.evaluate((element) => document.activeElement === element), true);
    assert.equal(await close.evaluate((element) => getComputedStyle(element).opacity), opacity);
    assert.equal(await close.isDisabled(), false);
    await close.click();
    assert.equal(await group.getByRole("group", { name: "Close build" }).count(), 0);
    assert.equal(await page.evaluate(() => window.terminalGrace.closes()), 0);
    await page.clock.runFor(1_000);
    await page.evaluate(() => window.terminalGrace.connect());
    await close.click();
    assert.equal(await group.getByRole("group", { name: "Close build" }).count(), 0);
    assert.equal(await page.evaluate(() => window.terminalGrace.closes()), 0);
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), ROW);
    await page.evaluate(() => window.terminalGrace.reconnect([]));
    assert.equal(await group.count(), 0);
    await page.evaluate(() => window.terminalGrace.drop());
    assert.equal(await group.count(), 0);
    await page.clock.runFor(5_000);
    assert.equal(await group.count(), 0);
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), ROW);
    await group.waitFor();
    await page.evaluate(() => window.terminalGrace.drop());
    await page.clock.runFor(4_000);
    await page.evaluate(async () => { await window.terminalGrace.connect(); await window.terminalGrace.drop(); });
    assert.equal(await group.count(), 1);
    await page.clock.runFor(1_000);
    assert.equal(await group.count(), 0, "a second drop does not renew an unread list");
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), ROW);
    await page.evaluate(() => window.terminalGrace.drop());
    await page.clock.runFor(4_000);
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), ROW);
    await page.evaluate(() => window.terminalGrace.drop());
    await page.clock.runFor(1_000);
    assert.equal(await group.count(), 1, "a fresh list starts its own deadline");
    await page.clock.runFor(4_000);
    assert.equal(await group.count(), 0);
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), ROW);
    await group.waitFor();
    await close.click();
    const confirm = group.getByRole("group", { name: "Close build" }).getByRole("button", { name: "Close", exact: true });
    const confirmElement = await confirm.elementHandle();
    assert.ok(confirmElement !== null);
    const confirmOpacity = await confirm.evaluate((element) => getComputedStyle(element).opacity);
    await confirm.focus();
    await page.evaluate(() => window.terminalGrace.drop());
    assert.equal(await confirmElement.evaluate((element) => element.isConnected && document.activeElement === element), true);
    assert.equal(await confirm.evaluate((element) => getComputedStyle(element).opacity), confirmOpacity);
    assert.equal(await confirm.isDisabled(), false);
    await confirm.click();
    assert.equal(await confirm.count(), 1);
    assert.equal(await page.evaluate(() => window.terminalGrace.closes()), 0);
    await page.evaluate(() => window.terminalGrace.connect());
    await confirm.click();
    assert.equal(await page.evaluate(() => window.terminalGrace.closes()), 0);
    await page.evaluate(() => window.terminalGrace.reconnect([]));
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), ROW);
    await close.click();
    await group.getByRole("group", { name: "Close build" }).getByRole("button", { name: "Close", exact: true }).click();
    await page.evaluate(() => window.terminalGrace.refuseClose());
    const stop = group.getByRole("button", { name: "Stop update" });
    await stop.waitFor();
    const stopElement = await stop.elementHandle();
    assert.ok(stopElement !== null);
    const stopOpacity = await stop.evaluate((element) => getComputedStyle(element).opacity);
    await stop.focus();
    await page.evaluate(() => window.terminalGrace.drop());
    assert.equal(await stopElement.evaluate((element) => element.isConnected && document.activeElement === element), true);
    assert.equal(await stop.evaluate((element) => getComputedStyle(element).opacity), stopOpacity);
    assert.equal(await stop.isDisabled(), false);
    await stop.click();
    assert.equal(await page.evaluate(() => window.terminalGrace.closes()), 1);
    assert.equal(await group.getByText(UPDATE_RUNNING_CLOSE).count(), 1);
    assert.equal(await stop.count(), 1);
    await page.evaluate(() => window.terminalGrace.connect());
    await stop.click();
    assert.equal(await page.evaluate(() => window.terminalGrace.closes()), 1);
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), ROW);
    assert.equal(await group.getByText(UPDATE_RUNNING_CLOSE).count(), 1);
    await page.evaluate(() => window.terminalGrace.reconnect([]));
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), { ...ROW, state: "pending" });
    assert.equal(await close.isDisabled(), true);
    await page.evaluate(() => window.terminalGrace.drop());
    assert.equal(await close.isDisabled(), true);
    await page.clock.runFor(5_000);
    assert.equal(await group.count(), 0);
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), ROW);
    await group.waitFor();
    await page.evaluate(async () => { await window.terminalGrace.show(false); await window.terminalGrace.update([]); await window.terminalGrace.drop(); await window.terminalGrace.show(true); });
    assert.equal(await group.count(), 0, "a list received offscreen replaces the displayed list");
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), ROW);
    await group.waitFor();
    await page.evaluate(async () => { await window.terminalGrace.show(false); await window.terminalGrace.signOut(); await window.terminalGrace.connect(); await window.terminalGrace.drop(); await window.terminalGrace.show(true); });
    assert.equal(await group.count(), 0, "sign-out clears the last host's list");
    await page.evaluate((row) => window.terminalGrace.reconnect([row]), ROW);
    await group.waitFor();
    await page.evaluate(async () => { await window.terminalGrace.drop(); await window.terminalGrace.host("host-b"); });
    assert.equal(await group.count(), 0, "a new host clears the previous host's list");
  } finally { await page.close(); }
});
