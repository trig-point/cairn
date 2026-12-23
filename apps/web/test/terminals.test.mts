import assert from "node:assert/strict";
import test, { after, before, type TestContext } from "node:test";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Browser, type Page } from "playwright";

import { clientMessageSchema, parseServerMessage, type ClientMessage, type TerminalListMessage } from "@cairn/contract";

import { createTerminalTransport } from "../src/features/transport/terminals.ts";
import type { TerminalClient } from "../src/shared/fleet/terminals.ts";
import type { TerminalFormProps } from "../src/features/spawn/components/TerminalForm.tsx";
import type { FleetSnapshot, MachineFeed } from "../src/shared/fleet/model.ts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import { LAYOUT_VIEWPORTS } from "./support/layout-viewports.mts";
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

type TerminalRows = TerminalListMessage["terminals"];
type Wire = Readonly<{ type: string; requestId: string; [field: string]: unknown }>;
declare global {
  interface Window {
    terminalAskedRows?: number;
    terminalPage: Readonly<{
      sent: Wire[];
      closed: () => number;
      asked: () => boolean;
      drop: () => void;
      reconnect: () => void;
      machine: (fields: Partial<MachineFeed>) => void;
      emit: (message: Record<string, unknown>) => void;
      list: (...terminals: unknown[]) => void;
      deny: () => void;
    }>;
  }
}

/** The terminal's page over the real list transport, with the pane socket replaced by a recording one. */
async function mountTerminalPage(machine: Partial<MachineFeed> = { terminals: true, actionCapabilities: ["pane.input"] },
  { path = "/terminals/one", touch = false, viewport = { width: 390, height: 844 } }:
    Readonly<{ path?: string; touch?: boolean; viewport?: { width: number; height: number } }> = {}): Promise<Page> {
  const page = await browser.newPage({ hasTouch: touch, isMobile: touch, ...(touch ? { viewport } : {}) });
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async ({ origin, feedFields, path, touch }) => {
    const load = (path: string) => import(/* @vite-ignore */ `${origin}${path}`);
    const { createElement, createRoot, createPageStory, LeaseStateStore } = await load("/kill-confirmation-hook-harness.js") as Readonly<{
      LeaseStateStore: typeof import("../src/features/lease/index.ts").LeaseStateStore;
      createElement: typeof import("react").createElement;
      createRoot: typeof import("react-dom/client").createRoot;
      createPageStory: typeof import("../src/app/pages/storySupport.tsx").createPageStory;
    }>;
    const { storySendTransport, answeringRecentTransport } = await load("/src/app/pages/storySupport.tsx") as typeof import("../src/app/pages/storySupport.tsx");
    const { createTerminalTransport } = await load("/src/features/transport/terminals.ts") as typeof import("../src/features/transport/terminals.ts");
    const { FixtureFleetSource, createFixtureSnapshot } = await load("/src/shared/fleet/fixtureSource.ts") as typeof import("../src/shared/fleet/fixtureSource.ts");
    const { TerminalProvider } = await load("/src/shared/fleet/terminals.ts") as typeof import("../src/shared/fleet/terminals.ts");
    const sent: Wire[] = [];
    let closed = 0;
    const sockets: FakeSocket[] = [];
    class FakeSocket {
      static readonly OPEN = 1;
      readyState = 0;
      onopen: ((event: Event) => void) | null = null;
      onmessage: ((event: MessageEvent) => void) | null = null;
      onclose: ((event: CloseEvent) => void) | null = null;
      constructor() {
        sockets.push(this);
        queueMicrotask(() => { this.readyState = 1; this.onopen?.(new Event("open")); });
      }
      send(payload: string): void {
        const message = JSON.parse(payload) as Wire;
        if (message.type !== "hello") { sent.push(message); return; }
        const versions = message.protocolVersions as { max: number };
        queueMicrotask(() => this.deliver({ type: "hello.ack", requestId: message.requestId, protocolVersion: versions.max,
          protocolVersions: versions, capabilities: [], ownerId: "fixture-owner" }));
      }
      deliver(message: Record<string, unknown>): void { this.onmessage?.({ data: JSON.stringify(message) } as MessageEvent); }
      close(): void { closed += 1; this.readyState = 3; }
      addEventListener(): void {}
      removeEventListener(): void {}
    }
    window.WebSocket = FakeSocket as unknown as typeof WebSocket;
    let listRequestId = "";
    const transport = createTerminalTransport((text: string) => {
      const message = JSON.parse(text) as Wire;
      if (message.type === "terminal.list.subscribe") listRequestId = message.requestId;
      if (message.type === "terminal.recent.read") {
        sent.push(message);
        const text = Array.from({ length: 80 }, (_, row) => `older-${String(row)}`).join("\n");
        queueMicrotask(() => transport.receive({ type: "terminal.recent", requestId: message.requestId, id: "one", text, truncated: false }));
      }
      return true;
    });
    transport.connect();
    const fleetWith = (fields: Partial<MachineFeed>): FleetSnapshot => ({ agents: [], departures: [],
      transport: { state: "live", since: null, reason: null },
      feeds: [{ machine: "mac", machineName: "m1", feed: "live", since: null, ...fields }] });
    const source = path.startsWith("/terminals/") ? new FixtureFleetSource("allLive", fleetWith(feedFields)) : new FixtureFleetSource("allLive", {
      ...createFixtureSnapshot("allLive"),
      // Kill names the launch it ends, so the agent needs one.
      agents: createFixtureSnapshot("allLive").agents.map((row) => ({ ...row, occurrenceId: `occurrence-${row.id}` })),
    });
    window.terminalPage = {
      reconnect: () => { transport.disconnect(); transport.connect(); },
      machine: (fields) => source.push(fleetWith({ ...feedFields, ...fields })),
      sent,
      closed: () => closed,
      asked: () => listRequestId !== "",
      drop: () => {
        const socket = sockets.at(-1);
        if (socket === undefined) return;
        socket.readyState = 3;
        socket.onclose?.(new CloseEvent("close", { code: 1006 }));
      },
      emit: (message) => sockets.at(-1)?.deliver(message),
      list: (...terminals) => {
        transport.receive({ type: "terminal.list", requestId: listRequestId, terminals: terminals as TerminalRows });
      },
      deny: () => { transport.receive({ type: "error", requestId: listRequestId, code: "unauthorized", message: "Operator sign-in required" }); },
    };
    const host = document.createElement("div");
    // A fixed desktop box; a touch screen is as wide as it is, so nothing overflows it.
    host.style.cssText = touch ? "height:100vh" : "height:600px;width:1000px";
    document.body.append(host);
    // The agent page offers Kill only to the holder of the agent's lease.
    const leases = new LeaseStateStore();
    leases.setConnectionIdentity("operator");
    const key = { nodeId: "orbit", sessionId: "session-invoice-retry" };
    leases.beginClaim(key, "claim-1");
    leases.receive({ type: "lease.granted", ...key, requestId: "claim-1", ownerId: "operator", epoch: 1, expiresAt: "2099-01-01T00:00:00.000Z" });
    createRoot(host).render(createElement(TerminalProvider, { value: transport.client }, createPageStory(path, "allLive", {
      fleetSource: source, leaseTransport: { store: leases, claimLease: () => false, releaseLease: () => false },
      paneRecentTransport: answeringRecentTransport(() => {
        sent.push({ type: "agent.recent", requestId: "" });
        return { kind: "rows", text: Array.from({ length: 80 }, (_, row) => `older-${String(row)}`).join("\n"), truncated: false };
      }),
      // An agent's keys leave through the send path, not the pane's socket.
      sendTransport: { ...storySendTransport(), sendKeys: (...keys: unknown[]) => {
        sent.push({ type: "agent.keys", requestId: "", keys });
        return true;
      }, sendInput: (...input: unknown[]) => {
        sent.push({ type: "agent.paste", requestId: "", input });
        return true;
      } },
    })));
  }, { origin: sharedWebTestServerUrl(), feedFields: machine, path, touch });
  // The page asks for the list once it has rendered; an answer before that is ignored.
  await page.waitForFunction(() => window.terminalPage.asked());
  return page;
}

const sentOf = (page: Page, type: string) => page.evaluate((wanted) => window.terminalPage.sent.filter((message) => message.type === wanted), type);
const nthSent = async (page: Page, type: string, count: number): Promise<Wire> => {
  await page.waitForFunction(({ wanted, needed }) => window.terminalPage.sent.filter((message) => message.type === wanted).length >= needed,
    { wanted: type, needed: count });
  return (await sentOf(page, type))[count - 1] as Wire;
};
const emit = (page: Page, message: Record<string, unknown>) => page.evaluate((reply) => window.terminalPage.emit(reply), message);

/** Answers the page's nth attach the way the sidecar does, with a screen that reads `text`. */
async function answerAttach(page: Page, nth: number, text = "ready", width = 80, height = 24): Promise<Wire> {
  const attach = await nthSent(page, "pane.attach", nth);
  await emit(page, { type: "pane.attached", requestId: attach.requestId, operatorTerminalId: "one", sequence: 1 });
  await emit(page, { type: "pane.snapshot", requestId: attach.requestId, operatorTerminalId: "one", epoch: nth, sequence: 1,
    truncated: false, full: true, epochReason: "resubscribe", geometry: { width, height }, data: Buffer.from(text).toString("base64") });
  await page.getByText(text.split("\r\n").at(-1) as string).first().waitFor();
  return attach;
}

async function attachedPage(): Promise<Page> {
  const page = await mountTerminalPage();
  await page.evaluate((row) => window.terminalPage.list(row), ROW);
  await answerAttach(page, 1);
  return page;
}

const answerResize = (page: Page, resize: Wire) => emit(page,
  { type: "pane.resized", requestId: resize.requestId, operatorTerminalId: "one", outcome: "applied", geometry: resize.geometry });

void test("a terminal page attaches by its ID with no size, then sends its size once", async () => {
  const page = await mountTerminalPage();
  await page.evaluate((row) => window.terminalPage.list(row), ROW);
  const attach = await answerAttach(page, 1);
  assert.deepEqual(attach, { type: "pane.attach", requestId: attach.requestId, operatorTerminalId: "one" });
  const first = await nthSent(page, "pane.resize", 1);
  assert.deepEqual(Object.keys(first).sort(), ["geometry", "operatorTerminalId", "requestId", "type"]);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  assert.equal(await page.locator('a[href^="/agents/on/"], a[href*="view=terminal"]').count(), 0);
  assert.equal(await page.getByText(/control|lease/iu).count(), 0);
  await page.close();
});

/** A page whose size was applied and drawn, as the frame it saw last. */
async function sizedPage(): Promise<Readonly<{ page: Page; size: { width: number; height: number } }>> {
  const page = await attachedPage();
  const first = await nthSent(page, "pane.resize", 1);
  const size = first.geometry as { width: number; height: number };
  await answerResize(page, first);
  await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence: 2, full: true,
    epochReason: "resize", geometry: size, data: Buffer.from("sized").toString("base64") });
  await page.getByText("sized").first().waitFor();
  return { page, size };
}

void test("a re-attach at the size the page saw last sends nothing", async () => {
  const { page, size } = await sizedPage();
  await emit(page, { type: "pane.resync-required", operatorTerminalId: "one", epoch: 1, sequence: 2,
    epochReason: "overflow", reason: "slow-consumer" });
  await answerAttach(page, 2, "quiet", size.width, size.height);
  await page.evaluate(() => window.terminalPage.drop());
  await answerAttach(page, 3, "reconnected", size.width, size.height);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await page.close();
});

void test("a focused page after a sidecar restart sends its size once", async () => {
  const { page, size } = await sizedPage();
  await page.evaluate(() => window.terminalPage.drop());
  await answerAttach(page, 2, "restarted", 40, 10);
  assert.deepEqual((await nthSent(page, "pane.resize", 2)).geometry, size);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await page.close();
});

const unfocus = (page: Page) => page.evaluate(() => { document.hasFocus = () => false; window.dispatchEvent(new Event("blur")); });
const focus = (page: Page) => page.evaluate(() => { document.hasFocus = () => true; window.dispatchEvent(new Event("focus")); });

void test("a background page whose shell changed its size sends nothing", async () => {
  const { page } = await sizedPage();
  await unfocus(page);
  await page.evaluate(() => window.terminalPage.drop());
  await answerAttach(page, 2, "elsewhere", 40, 10);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await page.close();
});

void test("a focus that has ended by the time the page attaches puts no size on the wire", async () => {
  const { page, size } = await sizedPage();
  await unfocus(page);
  await page.evaluate(() => window.terminalPage.drop());
  await nthSent(page, "pane.attach", 2);
  await focus(page);
  await unfocus(page);
  await answerAttach(page, 2, "missed", size.width, size.height);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await focus(page);
  assert.deepEqual((await nthSent(page, "pane.resize", 2)).geometry, size);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await page.close();
});

void test("a page that gets the focus during its re-attach sends once, after the first frame", async () => {
  const { page, size } = await sizedPage();
  await unfocus(page);
  await page.evaluate(() => window.terminalPage.drop());
  await nthSent(page, "pane.attach", 2);
  await focus(page);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await answerAttach(page, 2, "unlocked", 200, 50);
  assert.deepEqual((await nthSent(page, "pane.resize", 2)).geometry, size);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await page.close();
});

void test("a reverted answer shows the pane's size and is not answered with another resize", async () => {
  const page = await attachedPage();
  const resize = await nthSent(page, "pane.resize", 1);
  await emit(page, { type: "pane.resized", requestId: resize.requestId, operatorTerminalId: "one", outcome: "reverted",
    geometry: { width: 50, height: 12 }, requested: resize.geometry });
  await answerAttach(page, 2, "held", 50, 12);
  await page.waitForFunction(() => document.querySelector(".xterm-rows")?.childElementCount === 12);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await page.close();
});

void test("a refused or unconfirmed size is not sent again by itself", async () => {
  for (const code of ["internal", "delivery-unconfirmed"]) {
    const page = await attachedPage();
    const first = await nthSent(page, "pane.resize", 1);
    await emit(page, { type: "error", requestId: first.requestId, code, message: "Terminal resize failed" });
    // Output after the refusal proves the page has taken it, with nothing to say about it.
    await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence: 2, full: false,
      epochReason: "resubscribe", geometry: { width: 80, height: 24 }, data: Buffer.from("still").toString("base64") });
    await page.getByText("still").first().waitFor();
    assert.equal(await page.getByRole("alert").count(), 0);
    await page.evaluate(() => window.terminalPage.drop());
    await answerAttach(page, 2, "again");
    assert.equal((await sentOf(page, "pane.resize")).length, 1);
    assert.equal(await page.getByRole("alert").count(), 0);
    await page.close();
  }
});

/** Ends the newest attach the way the sidecar does when its stream stops. */
const endStream = async (page: Page, code: string, message: string): Promise<void> => {
  const attach = (await sentOf(page, "pane.attach")).at(-1) as Wire;
  await emit(page, { type: "error", requestId: attach.requestId, code, message });
};

void test("a stream that ends after the attach stops the page and keeps the reason", async () => {
  const page = await attachedPage();
  await endStream(page, "feed-unavailable", "The terminal's pane is gone");
  await page.getByRole("alert").filter({ hasText: "The terminal's pane is gone" }).waitFor();
  await page.waitForFunction(() => window.terminalPage.closed() > 0);
  await page.getByRole("button", { name: "Retry" }).waitFor();
  await page.evaluate(() => window.terminalPage.list());
  await page.getByRole("button", { name: "Retry" }).waitFor({ state: "detached" });
  await page.getByRole("alert").filter({ hasText: "The terminal's pane is gone" }).waitFor();
  assert.equal((await sentOf(page, "pane.attach")).length, 1);
  await page.close();
  const signedOut = await attachedPage();
  await endStream(signedOut, "unauthorized", "Operator sign-in required");
  await signedOut.getByRole("alert").filter({ hasText: "Sign in again" }).waitFor();
  assert.equal(await signedOut.getByRole("button", { name: "Retry" }).count(), 0);
  await signedOut.close();
});

void test("a terminal that left the list says it is gone, never an older fault, with no Retry", async () => {
  const page = await attachedPage();
  await endStream(page, "feed-unavailable", "Machine mac has no connector connection");
  await page.evaluate(() => window.terminalPage.machine({ feed: "dropped", since: "2026-12-22T00:00:00.000Z" }));
  await page.getByRole("alert").filter({ hasText: "m1 is offline" }).waitFor();
  await page.evaluate(() => window.terminalPage.list());
  await page.getByRole("alert").filter({ hasText: "Terminal is gone" }).waitFor();
  await page.evaluate(() => window.terminalPage.reconnect());
  await page.getByRole("alert").filter({ hasText: "Terminal is gone" }).waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0);
  await page.close();
});

void test("a machine that goes away keeps the output, and the page attaches again when it is back", async () => {
  const page = await attachedPage();
  await endStream(page, "feed-unavailable", "Machine mac has no connector connection");
  await page.evaluate(() => window.terminalPage.machine({ feed: "dropped", since: "2026-12-22T00:00:00.000Z" }));
  await page.getByRole("alert").filter({ hasText: "m1 is offline" }).waitFor();
  await page.getByText("ready").first().waitFor();
  assert.equal(await page.getByRole("button", { name: "Retry" }).count(), 0);
  await page.evaluate(() => window.terminalPage.machine({}));
  await answerAttach(page, 2, "back");
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.close();
});

void test("a page that gets the focus sends its size once, and one without it sends none", async () => {
  const { page, size } = await sizedPage();
  await unfocus(page);
  await emit(page, { type: "pane.resync-required", operatorTerminalId: "one", epoch: 1, sequence: 2,
    epochReason: "overflow", reason: "slow-consumer" });
  await answerAttach(page, 2, "quiet", size.width, size.height);
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await focus(page);
  await nthSent(page, "pane.resize", 2);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await page.close();
});

void test("a terminal that cannot be attached says why, and loading says none of it", async () => {
  const reasons = /Terminal is gone|still opening|is offline|Update Cairn|Sign in again/u;
  const gone = await mountTerminalPage();
  await gone.getByRole("status").filter({ hasText: "Loading" }).waitFor();
  assert.equal(await gone.getByText(reasons).count(), 0);
  await gone.evaluate(() => window.terminalPage.list());
  await gone.getByText("Terminal is gone").waitFor();
  await gone.evaluate(() => window.terminalPage.deny());
  await gone.getByText("Sign in again").waitFor();
  assert.equal((await sentOf(gone, "pane.attach")).length, 0);
  await gone.close();
  for (const [machine, row, shown] of [
    [{ terminals: true, actionCapabilities: ["pane.input"] }, { id: "one", nodeId: "mac", folder: "/w", label: "w", openedAt: 1, state: "pending" }, "Terminal is still opening"],
    [{ feed: "dropped", since: "2026-12-22T00:00:00.000Z" }, ROW, "m1 is offline"],
    [{ actionCapabilities: ["pane.input"] }, ROW, "Update Cairn on m1"],
    [{ feed: "unreachable", unavailable: "version-mismatch", versionMismatch: { connector: { protocolVersion: 3, build: "a" }, plane: { protocolVersion: 4, build: "b" } } }, ROW, "Update Cairn on m1"],
    [{ feed: "unreachable", unavailable: "version-mismatch", versionMismatch: { connector: { protocolVersion: 5, build: "a" }, plane: { protocolVersion: 4, build: "b" } } }, ROW, "Update Cairn on the host"],
  ] as const) {
    const page = await mountTerminalPage(machine);
    await page.evaluate((listed) => window.terminalPage.list(listed), row);
    await page.getByText(shown).waitFor();
    assert.equal((await sentOf(page, "pane.attach")).length, 0);
    await page.close();
  }
});

const typedOf = async (page: Page): Promise<unknown[]> => (await sentOf(page, "terminal.keys")).map((message) => message.data);
/** An attached page with the terminal's own text box focused, as a click leaves it. */
async function typingPage(): Promise<Page> {
  const page = await attachedPage();
  await answerResize(page, await nthSent(page, "pane.resize", 1));
  await page.locator(".xterm-helper-textarea").focus();
  return page;
}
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

void test("a click or a key takes the size when the shell has another one, and only then", async () => {
  for (const act of [(page: Page) => page.getByLabel("Terminal output").click(), (page: Page) => page.keyboard.press("q")]) {
    const page = await typingPage();
    const size = (await nthSent(page, "pane.resize", 1)).geometry as { width: number; height: number };
    const frame = async (sequence: number, geometry: { width: number; height: number }, text: string) => {
      await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence, full: true,
        epochReason: "resize", geometry, data: Buffer.from(text).toString("base64") });
      await page.getByText(text).first().waitFor();
    };
    await frame(2, { width: 40, height: 10 }, "phone");
    await act(page);
    const again = await nthSent(page, "pane.resize", 2);
    assert.deepEqual(again.geometry, size);
    await answerResize(page, again);
    await frame(3, size, "mine");
    await act(page);
    // A later frame and key prove the second act has been handled.
    await frame(4, size, "still");
    await page.locator(".xterm-helper-textarea").focus();
    await page.keyboard.press("e");
    await page.waitForFunction(() => window.terminalPage.sent.some((message) => message.type === "terminal.keys" && message.data === "e"));
    assert.equal((await sentOf(page, "pane.resize")).length, 2);
    await page.close();
  }
});

/** Draws a full frame of another size, as another page's or a desktop window's size arrives. */
async function drawAt(page: Page, sequence: number, width: number, height: number, text: string): Promise<void> {
  await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence, full: true,
    epochReason: "resize", geometry: { width, height }, data: Buffer.from(text).toString("base64") });
  await page.getByText(text).first().waitFor();
}

void test("several keys before the answer send one size, and every key goes out in order", async () => {
  const page = await typingPage();
  await drawAt(page, 2, 40, 10, "phone");
  await page.keyboard.type("abc");
  await nthSent(page, "terminal.keys", 3);
  assert.deepEqual(await typedOf(page), ["a", "b", "c"]);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await page.close();
});

void test("after a reverted answer clicks and keys send no size, and the next focus sends one", async () => {
  const page = await typingPage();
  await drawAt(page, 2, 40, 10, "phone");
  await page.keyboard.press("a");
  const asked = await nthSent(page, "pane.resize", 2);
  await emit(page, { type: "pane.resized", requestId: asked.requestId, operatorTerminalId: "one", outcome: "reverted",
    geometry: { width: 40, height: 10 }, requested: asked.geometry });
  await answerAttach(page, 2, "held", 40, 10);
  await page.getByLabel("Terminal output").click();
  await page.locator(".xterm-helper-textarea").focus();
  await page.keyboard.press("b");
  await nthSent(page, "terminal.keys", 2);
  assert.equal((await sentOf(page, "pane.resize")).length, 2);
  await unfocus(page);
  await focus(page);
  await nthSent(page, "pane.resize", 3);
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
  sent.push = (...messages) => {
    for (const message of messages) {
      const { type, requestId } = message;
      const answer = { requestId, operatorTerminalId: "one" };
      if (type === "pane.attach") queueMicrotask(() => {
        epoch += 1;
        sequence = 1;
        emit({ ...answer, type: "pane.attached", sequence });
        emit({ ...answer, type: "pane.snapshot", epoch, sequence, truncated: false, full: true, epochReason: "resubscribe", geometry, data });
      });
      if (type === "pane.resize") queueMicrotask(() => {
        geometry = message.geometry as typeof geometry;
        window.terminalAskedRows = geometry.height;
        emit({ ...answer, type: "pane.resized", outcome: "applied", geometry });
        sequence += 1;
        emit({ type: "pane.output", operatorTerminalId: "one", epoch, sequence, full: true, epochReason: "resize", geometry, data });
      });
    }
    return record(...messages);
  };
}, Buffer.from(text).toString("base64"));

/** Opens the keyboard over one page both ways, taps Enter under it, and closes it again. */
async function assertKeyBarAboveKeyboard(path: string, screenName: string, covered = 420): Promise<void> {
  const screen = LAYOUT_VIEWPORTS.find((candidate) => candidate.name === screenName);
  assert.ok(screen !== undefined, screenName);
  const { width, height } = screen;
  const page = await mountTerminalPage(undefined, { path, touch: true, viewport: { width, height } });
  const agent = path !== "/terminals/one";
  if (agent) {
    await page.getByRole("tab", { name: "Terminal" }).click();
    const { requestId, paneId, geometry } = await nthSent(page, "pane.attach", 1);
    await emit(page, { type: "pane.snapshot", requestId, paneId, epoch: 1, sequence: 0, truncated: false, full: true,
      epochReason: "resubscribe", geometry, data: Buffer.from(KEY_BAR_LINES).toString("base64") });
    await page.getByText("last-line").first().waitFor();
  } else {
    await hostAnswering(page, KEY_BAR_LINES);
    await page.evaluate((row) => window.terminalPage.list(row), ROW);
    // The page takes its own size, maybe twice, and each can attach again; a key is taken once that is over.
    await page.waitForFunction(() => window.terminalAskedRows === document.querySelectorAll(".xterm-rows > div").length
      && document.querySelector('[data-terminal-state="attached"]') !== null);
  }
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
    const shrink = async (to: number) => {
      if (kind === "window") await page.setViewportSize({ width, height: to });
      else await page.evaluate((shown) => {
        Object.defineProperty(window.visualViewport, "height", { configurable: true, get: () => shown });
        window.visualViewport?.dispatchEvent(new Event("resize"));
      }, to);
    };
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
  const bar = document.querySelector("[data-terminal-key-row]")?.getBoundingClientRect();
  const from = Math.max(0, own.top, held?.top ?? 0);
  const to = Math.min(window.innerHeight, own.bottom, held?.bottom ?? window.innerHeight, bar?.top ?? window.innerHeight);
  return { x: own.x + own.width / 2, y: from + (to - from) / 4, height: to - from };
});

/** What a swipe on this page meets, to read a run on a machine whose layout differs. */
const swipeValues = async (page: Page) => JSON.stringify(await page.getByLabel("Terminal output").evaluate((screen, reach) => {
  const round = (value: number) => Math.round(value * 10) / 10;
  const name = (element: Element | null | undefined) => element === null || element === undefined ? null
    : [element.tagName.toLowerCase(), ...element.classList].slice(0, 3).join(".")
      + [...element.attributes].filter((attribute) => attribute.name.startsWith("data-") || attribute.name === "aria-label")
        .map((attribute) => `[${attribute.name}=${attribute.value}]`).join("").slice(0, 80);
  const rect = (element: Element | null) => {
    const found = element?.getBoundingClientRect();
    return found === undefined ? null : { top: round(found.top), bottom: round(found.bottom), left: round(found.left), width: round(found.width) };
  };
  const scroll = (element: Element | null) => element === null ? null
    : { top: round(element.scrollTop), room: element.scrollHeight - element.clientHeight };
  const at = (x: number, y: number) => {
    const element = document.elementFromPoint(x, y);
    return { x: round(x), y: round(y), element: name(element), inTerminal: element !== null && screen.contains(element) };
  };
  const box = screen.closest("[data-soft-keyboard] > *");
  let outer = (box ?? screen).parentElement;
  while (outer !== null && !(outer.scrollHeight > outer.clientHeight && /auto|scroll/u.test(getComputedStyle(outer).overflowY))) {
    outer = outer.parentElement;
  }
  const own = screen.getBoundingClientRect();
  const bar = document.querySelector("[data-terminal-key-row]");
  const rows = screen.querySelectorAll(".xterm-rows > div").length;
  return {
    old: at(own.x + own.width / 2, own.y + own.height / 4),
    new: { ...at(reach.x, reach.y), reachable: round(reach.height) },
    window: [window.innerWidth, window.innerHeight],
    box: scroll(box), screen: scroll(screen), page: { element: name(outer), ...scroll(outer) }, document: scroll(document.scrollingElement),
    terminalRect: rect(screen), boxRect: rect(box), keyBarRect: rect(bar),
    connected: screen.isConnected, attaches: window.terminalPage.sent.filter((message) => message.type.endsWith(".attach")).length,
    backToLive: document.querySelector("[data-terminal-back-to-live]") !== null,
    rowHeight: round((screen.querySelector(".xterm-screen")?.getBoundingClientRect().height ?? 0) / rows), rows,
  };
}, await fingerStart(page)));

/** One finger down the terminal, or a tap where `by` is zero. */
async function swipe(page: Page, by: number): Promise<void> {
  const { x: middle, y: top, height } = await fingerStart(page);
  assert.ok(height > 0, `no part of the terminal is in reach: ${await swipeValues(page)}`);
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

async function assertSwipeReadsOlderRows(context: TestContext, path: string): Promise<void> {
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
  const beforeSwipe = await swipeValues(page);
  context.diagnostic(`${path} before the swipe towards live: ${beforeSwipe}`);
  await page.evaluate(() => {
    const seen: string[] = [];
    Object.assign(window, { swipeSeen: seen });
    for (const type of ["touchstart", "touchmove", "touchend", "touchcancel"]) {
      window.addEventListener(type, (event) => {
        const target = event.target as Element;
        seen.push(`${type} ${target.tagName}.${target.classList[0] ?? ""} prevented=${String(event.defaultPrevented)}`);
      }, { passive: true });
    }
  });
  await swipe(page, -100);
  try {
    await page.waitForFunction(() => (document.querySelector("[data-soft-keyboard] > *")?.scrollTop ?? 0) > 0);
  } catch (error) {
    const seen = await page.evaluate(() => (window as unknown as { swipeSeen: string[] }).swipeSeen);
    throw new Error(`${path}: the box did not move. Before: ${beforeSwipe}. After: ${await swipeValues(page)}. Touches: ${seen.join(", ")}`, { cause: error });
  }
  assert.equal(await reads(), atLive, `${path}: a swipe towards live reads nothing`);
  await page.close();
}

void test("a finger swipe down a terminal reads older output once on both pages, and a tap reads none", async (context) => {
  await assertSwipeReadsOlderRows(context, "/terminals/one");
  await assertSwipeReadsOlderRows(context, "/agents/session-invoice-retry");
});

void test("the kill dialog names no terminal while the only other terminal is still opening", async () => {
  const page = await mountTerminalPage(undefined, { path: "/agents/session-invoice-retry" });
  const { paneId, terminalId, ...opening } = { ...ROW, nodeId: "orbit", state: "pending" };
  assert.ok(paneId !== undefined && terminalId !== undefined);
  await page.evaluate((row) => window.terminalPage.list(row), opening);
  await page.locator('[data-walk="agent-kill"]').click();
  const dialog = page.getByLabel("Kill confirmation");
  await dialog.waitFor();
  await page.getByRole("complementary", { name: "Fleet" }).getByText("build").first().waitFor();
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
    await page.locator('[data-walk="agent-kill"]').click();
    const dialog = page.getByLabel("Kill confirmation");
    await dialog.waitFor();
    await page.getByRole("complementary", { name: "Fleet" }).getByText("build").first().waitFor();
    assert.equal(await dialog.getByText("This closes terminal build").count(), inside ? 1 : 0);
    await page.close();
  }
});

void test("a frame wider and taller than the page is drawn whole, and sends no size of its own", async () => {
  const page = await attachedPage();
  await nthSent(page, "pane.resize", 1);
  await emit(page, { type: "pane.output", operatorTerminalId: "one", epoch: 1, sequence: 2, full: true,
    epochReason: "resize", geometry: { width: 150, height: 50 }, data: Buffer.from("winner").toString("base64") });
  await page.getByText("winner").first().waitFor();
  const overflow = await page.getByLabel("Terminal output").evaluate((host) => {
    const screen = host.querySelector(".xterm-screen")!.getBoundingClientRect();
    return { width: screen.width - host.clientWidth, height: screen.height - host.clientHeight };
  });
  assert.ok(overflow.width <= 0 && overflow.height <= 0, JSON.stringify(overflow));
  assert.equal((await sentOf(page, "pane.resize")).length, 1);
  await page.close();
});

void test("a machine not yet back ends nothing, and saying so takes no rows from the shell", async () => {
  const { page } = await sizedPage();
  const height = () => page.getByLabel("Terminal output").evaluate((host) => host.getBoundingClientRect().height);
  const before = await height();
  await page.evaluate(() => window.terminalPage.drop());
  const attach = await nthSent(page, "pane.attach", 2);
  await emit(page, { type: "error", requestId: attach.requestId, code: "machine-not-connected", message: "Machine unavailable" });
  const retry = page.getByRole("button", { name: "Retry" });
  await retry.waitFor();
  assert.equal(await height(), before);
  await retry.click();
  await nthSent(page, "pane.attach", 3);
  await page.close();
});
