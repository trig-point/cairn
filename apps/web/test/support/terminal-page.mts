import type { Page } from "playwright";
import { JOIN_REQUESTS_CAPABILITY, PROTOCOL_VERSION_MIN, type TerminalListMessage } from "@cairn/contract";

import type { FleetSnapshot, MachineFeed } from "../../src/shared/fleet/model.ts";
import { browser } from "./launched-browser.mts";
import { sharedWebTestServerUrl } from "./shared-web-test-server.mts";

export const ROW = { id: "one", nodeId: "mac", folder: "/work/build", label: "build", openedAt: 1, state: "open",
  paneId: "p1", terminalId: "t1" } as const;

export type TerminalRows = TerminalListMessage["terminals"];
export type Wire = Readonly<{ type: string; requestId: string; [field: string]: unknown }>;
declare global {
  interface Window {
    terminalAskedRows?: number;
    /** Sends the agent's pane more output, once a host answers it. */
    terminalOutput?: (text: string) => void;
    terminalScreenOnlyReads?: number;
    terminalPage: Readonly<{
      sent: Wire[];
      closed: () => number;
      asked: () => boolean;
      drop: () => void;
      join: () => void;
      holdHello: () => void;
      helloAcknowledged: () => boolean;
      reconnect: () => void;
      machine: (fields: Partial<MachineFeed>) => void;
      agentFleet: (fields: Partial<MachineFeed>, listed?: boolean, returned?: boolean) => void;
      /** Changes agents' rows by session, then opens one of them. */
      agentRows: (rows: Record<string, Record<string, unknown>>, open?: string) => void;
      agentRoute: () => string;
      holdPromptOverInputLine: (requestId: string) => void;
      /** A lease frame for the invoice-retry agent, as the host sends it. */
      lease: (message: Record<string, unknown>) => void;
      emit: (message: Record<string, unknown>) => void;
      list: (...terminals: unknown[]) => void;
      deny: () => void;
      /** Opens a question of the invoice-retry agent, or closes it with null. */
      ask: (questionId: string | null) => void;
    }>;
  }
}

/** The terminal's page over the real list transport, with the pane socket replaced by a recording one. */
export async function mountTerminalPage(machine: Partial<MachineFeed> = { terminals: true, actionCapabilities: ["pane.input"] },
  { path = "/terminals/one", touch = false, failDisplay = false, viewport = { width: 390, height: 844 }, fontSize, agentKind, agentFeed = {}, away = false, leaseOwner = "operator" }:
    Readonly<{ path?: string; touch?: boolean; failDisplay?: boolean; viewport?: { width: number; height: number }; fontSize?: number; agentKind?: "claude" | "codex"; agentFeed?: Partial<MachineFeed>; away?: boolean; leaseOwner?: string }> = {}): Promise<Page> {
  const page = await browser.newPage({ hasTouch: touch, isMobile: touch, ...(touch ? { viewport } : {}) });
  if (failDisplay) {
    await page.addInitScript(() => {
      const append = Object.getOwnPropertyDescriptor(Node.prototype, "appendChild")?.value as typeof Node.prototype.appendChild;
      Node.prototype.appendChild = function <Child extends Node>(child: Child): Child {
        if (child instanceof Element && child.classList.contains("xterm")) throw new Error("Terminal display unavailable");
        return append.call(this, child) as Child;
      };
    });
  }
  await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
  if (fontSize !== undefined) await page.addInitScript((size) => localStorage.setItem("cairn.terminal.font-size", String(size)), fontSize);
  await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
  await page.evaluate(async ({ origin, feedFields, path, touch, agentKind, agentFeed, away, joinVersion, joinCapability, leaseOwner }) => {
    const load = (path: string) => import(/* @vite-ignore */ `${origin}${path}`);
    const { createElement, createRoot, createPageStory, LeaseStateStore } = await load("/kill-confirmation-hook-harness.js") as Readonly<{
      LeaseStateStore: typeof import("../../src/features/lease/index.ts").LeaseStateStore;
      createElement: typeof import("react").createElement;
      createRoot: typeof import("react-dom/client").createRoot;
      createPageStory: typeof import("../../src/app/pages/storySupport.tsx").createPageStory;
    }>;
    const { storySendTransport, answeringRecentTransport } = await load("/src/app/pages/storySupport.tsx") as typeof import("../../src/app/pages/storySupport.tsx");
    const { LiveFleetSource } = await load("/src/shared/fleet/liveSource.ts") as typeof import("../../src/shared/fleet/liveSource.ts");
    const joins = new LiveFleetSource();
    joins.setNegotiatedVersion(joinVersion, [joinCapability]);
    const { JoinDialog } = await load("/src/app/components/JoinDialog.tsx") as typeof import("../../src/app/components/JoinDialog.tsx");
    const { KillStateStore } = await load("/src/features/kill/state.ts") as typeof import("../../src/features/kill/state.ts");
    const { createTerminalTransport } = await load("/src/features/transport/terminals.ts") as typeof import("../../src/features/transport/terminals.ts");
    const { FixtureFleetSource, createFixtureSnapshot } = await load("/src/shared/fleet/fixtureSource.ts") as typeof import("../../src/shared/fleet/fixtureSource.ts");
    const { TerminalProvider } = await load("/src/shared/fleet/terminals.ts") as typeof import("../../src/shared/fleet/terminals.ts");
    const { PaneSizeContext } = await load("/src/shared/paneSize.ts") as typeof import("../../src/shared/paneSize.ts");
    const { installFakePaneSocket } = await load("/test/support/fake-pane-socket.mts") as typeof import("./fake-pane-socket.mts");
    const socket = installFakePaneSocket();
    const sent: Wire[] = socket.sent;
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
    const agentSnapshot = createFixtureSnapshot("allLive");
    const source = path.startsWith("/terminals/") ? new FixtureFleetSource("allLive", fleetWith(feedFields)) : new FixtureFleetSource("allLive", {
      ...agentSnapshot,
      feeds: agentSnapshot.feeds.map((feed) => feed.machine === "orbit"
        ? { ...feed, ...agentFeed, ...(feedFields.guardedStop === true ? { guardedStop: true as const } : {}) } : feed),
      // Kill names the launch it ends, so the agent needs one.
      agents: createFixtureSnapshot("allLive").agents.map((row) => ({ ...row, occurrenceId: `occurrence-${row.id}`, ...(agentKind === null ? {} : { agentKind }) })),
    });
    let initialAgents = source.snapshot();
    const sendTransport = storySendTransport();
    const { createMemoryHistory } = await load("/session-replacement-browser-harness.js") as typeof import("@tanstack/react-router");
    const history = createMemoryHistory({ initialEntries: [path] });
    window.terminalPage = {
      agentFleet: (fields, listed = true, returned = false) => { source.push({
        ...initialAgents,
        agents: initialAgents.agents.filter((row) => listed || row.machine !== "orbit").map((row) =>
          returned && row.sessionId === "session-invoice-retry" ? { ...row, occurrenceId: "occurrence-returned" } : row),
        feeds: initialAgents.feeds.map((feed) => feed.machine === "orbit" ? { ...feed, ...fields } : feed),
        });
        // The live transport makes this call when it takes in a listing.
        sendTransport.keyboardStore.forgetDepartedStops(source.snapshot(), "orbit");
      },
      agentRows: (rows, open) => {
        source.push({ ...initialAgents, agents: initialAgents.agents.map((row) => ({ ...row, ...rows[row.sessionId ?? ""] })) });
        initialAgents = source.snapshot();
        if (open !== undefined) history.push(open);
      },
      ask: (questionId) => {
        const snapshot = createFixtureSnapshot("allLive");
        source.push({ ...snapshot, feeds: initialAgents.feeds, agents: snapshot.agents.map((row) => ({ ...row, occurrenceId: `occurrence-${row.id}`, ...(agentKind === null ? {} : { agentKind }),
          ...(row.sessionId === "session-invoice-retry" ? { assignment: questionId === null ? "working" as const : "question" as const, questionId } : {}) })) });
        initialAgents = source.snapshot();
      },
      join: () => {
        const seen = "2026-11-01T12:00:00.000Z";
        joins.receive({ type: "fleet.join.requests", requests: [{
          requestId: "a".repeat(32), nodeId: "new-node", machineName: "New Machine", os: "darwin",
          comparisonValue: "0123-4567-89ab-cdef", firstSeen: seen, lastSeen: seen,
        }] });
      },
      reconnect: () => { transport.disconnect(); transport.connect(); },
      machine: (fields) => source.push(fleetWith({ ...feedFields, ...fields })),
      sent,
      agentRoute: () => history.location.href,
      holdPromptOverInputLine: (requestId) => sendTransport.store.receive({
        type: "error", requestId, code: "operator-session-required",
        message: "Prompt not typed: Input line has text", inputLine: { rows: ["half a draft"] },
      }),
      closed: socket.closed,
      asked: () => listRequestId !== "",
      drop: () => {
        sendTransport.keyboardStore.markStopsUnconfirmed();
        socket.drop();
      },
      holdHello: socket.holdHello,
      helloAcknowledged: socket.helloAcknowledged,
      emit: socket.emit,
      lease: (message) => { leases.receive(message as Parameters<typeof leases.receive>[0]); },
      list: (...terminals) => {
        transport.receive({ type: "terminal.list", requestId: listRequestId, terminals: terminals as TerminalRows });
      },
      deny: () => { transport.receive({ type: "error", requestId: listRequestId, code: "unauthorized", message: "Operator sign-in required" }); },
    };
    if (away) window.terminalPage.agentFleet({ feed: "unreachable" }, false);
    const host = document.createElement("div");
    // A fixed desktop box; a touch screen is as wide as it is, so nothing overflows it.
    host.style.cssText = touch ? "height:100vh" : "height:600px;width:1000px";
    document.body.append(host);
    // The agent page offers Kill only to the holder of the agent's lease.
    const leases = new LeaseStateStore();
    leases.setConnectionIdentity("operator");
    const key = { nodeId: "orbit", sessionId: "session-invoice-retry" };
    leases.beginClaim(key, "claim-1");
    leases.receive({ type: "lease.granted", ...key, requestId: "claim-1", ownerId: leaseOwner, epoch: 1, expiresAt: "2099-01-01T00:00:00.000Z" });
    const kills = new KillStateStore();
    const story = createPageStory(path, "allLive", {
      killTransport: { store: kills, sendKill: (target, epoch, request) => {
        const requestId = "kill";
        if (!kills.beginKill({ ...target, ...request, requestId })) return false;
        sent.push({ type: "agent.kill", requestId, ...target, epoch, ...request });
        return true;
      } },
      fleetSource: source, history, leaseTransport: { store: leases, claimLease: () => false, releaseLease: () => false },
      paneRecentTransport: answeringRecentTransport(() => {
        sent.push({ type: "agent.recent", requestId: "" });
        if ((window.terminalScreenOnlyReads ?? 0) > 0) {
          window.terminalScreenOnlyReads! -= 1;
          return { kind: "rows", text: "", truncated: true, coverage: "screen-only" };
        }
        return { kind: "rows", text: Array.from({ length: 80 }, (_, row) => `older-${String(row)}`).join("\n"), truncated: false };
      }),
      // An agent's keys leave through the send path, not the pane's socket.
      sendTransport: { ...sendTransport, sendKeys: (...keys) => {
        if (keys[4] === "stop") sendTransport.keyboardStore.begin("stop", keys[0], undefined, true);
        sent.push({ type: "agent.keys", requestId: "", keys });
        return true;
      }, sendPrompt: (key, _epoch, text) => {
        const requestId = `fixture-prompt-${String(sent.length)}`;
        if (!sendTransport.store.begin({ ...key, requestId, kind: "prompt", text })) return false;
        sent.push({ type: "agent.prompt", requestId });
        return true;
      }, sendInput: (...input: unknown[]) => {
        sent.push({ type: "agent.paste", requestId: "", input });
        return true;
      } },
    });
    createRoot(host).render(createElement(TerminalProvider, { value: transport.client },
      createElement(PaneSizeContext.Provider, { value: () => Promise.resolve(true) }, story),
      createElement(JoinDialog, { source: joins, answerJoin: (requestId, decision) => {
        sent.push({ type: "fleet.join.answer", requestId, decision });
        joins.receive({ type: "fleet.join.requests", requests: [] });
        return true;
      } })));
  }, { origin: sharedWebTestServerUrl(), feedFields: machine, path, touch, agentKind: agentKind ?? null, agentFeed, away,
    joinVersion: PROTOCOL_VERSION_MIN, joinCapability: JOIN_REQUESTS_CAPABILITY, leaseOwner });
  // The page asks for the list once it has rendered; an answer before that is ignored.
  await page.waitForFunction(() => window.terminalPage.asked());
  return page;
}

export const sentOf = (page: Page, type: string) => page.evaluate((wanted) => window.terminalPage.sent.filter((message) => message.type === wanted), type);
export const nthSent = async (page: Page, type: string, count: number): Promise<Wire> => {
  await page.waitForFunction(({ wanted, needed }) => window.terminalPage.sent.filter((message) => message.type === wanted).length >= needed,
    { wanted: type, needed: count });
  return (await sentOf(page, type))[count - 1] as Wire;
};
export const emit = (page: Page, message: Record<string, unknown>) => page.evaluate((reply) => window.terminalPage.emit(reply), message);

/** Answers the page's nth attach the way the sidecar does, with a screen that reads `text`. */
export async function answerAttach(page: Page, nth: number, text = "ready", width = 80, height = 24): Promise<Wire> {
  const attach = await nthSent(page, "pane.attach", nth);
  await emit(page, { type: "pane.attached", requestId: attach.requestId, operatorTerminalId: "one", sequence: 1 });
  await emit(page, { type: "pane.snapshot", requestId: attach.requestId, operatorTerminalId: "one", epoch: nth, sequence: 1,
    truncated: false, full: true, epochReason: "resubscribe", geometry: { width, height }, data: Buffer.from(text).toString("base64") });
  await page.getByText(text.split("\r\n").at(-1) as string).first().waitFor();
  return attach;
}

export async function attachedPage(): Promise<Page> {
  const page = await mountTerminalPage();
  await page.evaluate((row) => window.terminalPage.list(row), ROW);
  await answerAttach(page, 1);
  return page;
}

export const answerResize = (page: Page, resize: Wire) => emit(page,
  { type: "pane.resized", requestId: resize.requestId, operatorTerminalId: "one", outcome: "applied", geometry: resize.geometry });
export const typedOf = async (page: Page): Promise<unknown[]> => (await sentOf(page, "terminal.keys")).map((message) => message.data);
/** An attached page with the terminal's own text box focused, as a click leaves it. */
export async function typingPage(): Promise<Page> {
  const page = await attachedPage();
  await answerResize(page, await nthSent(page, "pane.resize", 1));
  await page.locator(".xterm-helper-textarea").focus();
  return page;
}

/** The agent page's terminal at desktop size, with the pointer on its text. */
export async function wheeledAgentTerminal(screenOnlyReads: number): Promise<Page> {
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
