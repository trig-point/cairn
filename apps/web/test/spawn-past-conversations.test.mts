import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { AgentSessionsListedMessage } from "@cairn/contract";
import {
  PastConversationsStore,
  isSessionListKind,
  machineListsSessions,
  pastConversationsView,
  type PastConversationsState,
} from "../src/features/spawn/pastConversations.ts";
import { SpawnStateStore } from "../src/features/spawn/state.ts";
import type { MachineFeed } from "../src/shared/fleet/model.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

type ListProps = Readonly<{
  state: PastConversationsState | undefined;
  now: Date;
  value: string;
  openSessions: ReadonlyMap<string, string>;
  onChange: (sessionId: string | null) => void;
}>;
let selectModule!: { PastConversationsList: ComponentType<ListProps> };

before(async function loadSelect() {
  [selectModule] = await loadWebSsrModules([
    "/src/features/spawn/components/PastConversationsSelect.tsx",
  ]) as [{ PastConversationsList: ComponentType<ListProps> }];
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const NOW = new Date("2026-10-07T12:00:00.000Z");

function listed(overrides: Partial<AgentSessionsListedMessage> = {}): AgentSessionsListedMessage {
  return {
    type: "agent.sessions.listed",
    requestId: "sessions-1",
    nodeId: "mac",
    kind: "claude",
    workingDirectory: "/srv/work/project",
    entries: [
      { sessionId: "session-a", title: "Fix the gate", lastActiveAt: "2026-10-07T11:55:00.000Z" },
      { sessionId: "session-b", title: "Earlier work", lastActiveAt: "2026-10-05T12:00:00.000Z" },
    ],
    olderCount: 0,
    complete: true,
    unreadable: 0,
    ...overrides,
  };
}

void test("the store settles a list by request id, and a newer request for the same folder replaces the older", () => {
  const store = new PastConversationsStore();
  store.begin("sessions-1", "mac", "claude", "/p");
  assert.deepEqual(store.get("mac", "claude", "/p"), { kind: "pending" });
  assert.equal(store.get("mac", "codex", "/p"), undefined);

  store.begin("sessions-2", "mac", "claude", "/p");
  assert.equal(store.receive(listed({ requestId: "sessions-1" })), false);
  assert.equal(store.receive(listed({ requestId: "sessions-2" })), true);
  assert.equal(store.get("mac", "claude", "/p")?.kind, "listed");

  store.begin("sessions-3", "mac", "codex", "/p");
  store.receive({ type: "error", requestId: "sessions-3", code: "internal", message: "Codex conversations could not be read on this machine" });
  assert.deepEqual(store.get("mac", "codex", "/p"), { kind: "error", message: "Codex conversations could not be read on this machine" });
});

void test("a list in flight when the connection drops, or never sent, says so instead of loading forever", () => {
  const store = new PastConversationsStore();
  store.begin("sessions-1", "mac", "claude", "/p");
  store.begin("sessions-2", "mac", "claude", "/q");
  store.markNotSent("sessions-2", "Not connected");
  store.markConnectionLost();
  assert.deepEqual(store.get("mac", "claude", "/p"), { kind: "unknown", message: "Connection lost while listing" });
  assert.deepEqual(store.get("mac", "claude", "/q"), { kind: "unknown", message: "Not connected" });
});

void test("Gemini and Muse get the dropdown as Claude and Codex do", () => {
  assert.deepEqual(["claude", "codex", "gemini", "muse"].map(isSessionListKind), [true, true, true, true]);
});

void test("a resumed Gemini conversation goes to the chosen machine as a plain spawn, which names no route", () => {
  const draft = { machine: "mac", kind: "gemini", name: "again", workingDirectory: "/p", parentAgentId: null, parentNodeId: null, model: "", effort: "", resumeSessionId: "session-a" };
  const sent = new SpawnStateStore().prepareRequest(draft, "request-1") as Readonly<{ type: string; resumeSessionId?: string; placement?: unknown; expectedRoute?: unknown }>;
  assert.deepEqual([sent.type, sent.resumeSessionId, sent.placement, sent.expectedRoute], ["agent.spawn", "session-a", undefined, undefined]);
});

void test("only a live machine that advertises the list gets the dropdown", () => {
  const live: MachineFeed = { machine: "mac", feed: "live", since: null, actionCapabilities: ["agent.start", "agent.sessions.list"] };
  assert.equal(machineListsSessions(live), true);
  assert.equal(machineListsSessions({ ...live, actionCapabilities: ["agent.start"] }), false);
  assert.equal(machineListsSessions({ ...live, feed: "dropped" }), false);
  assert.equal(machineListsSessions(undefined), false);
});

void test("the dropdown starts on New conversation and offers each past entry", () => {
  const markup = renderToStaticMarkup(createElement(selectModule.PastConversationsList, {
    state: { kind: "listed", listing: listed() },
    now: NOW,
    value: "",
    openSessions: new Map(),
    onChange: () => undefined,
  }));
  assert.match(markup, /<option value="" selected="">New conversation<\/option>/u);
  assert.match(markup, /<option value="session-a">Fix the gate · 5 min ago<\/option>/u);
  assert.match(markup, /<option value="session-b">Earlier work · 2 d ago<\/option>/u);
});

void test("a listed conversation says its paid key, or that the paid record cannot be read", () => {
  const entry = (sessionId: string, extra: object) => ({ sessionId, title: sessionId, lastActiveAt: "2026-10-07T11:55:00.000Z", ...extra });
  const view = pastConversationsView({ kind: "listed", listing: listed({ entries: [
    entry("paid", { paidKey: "work" }), entry("grok", { paidKey: "grok" }), entry("broken", { paidRecord: "unreadable" }), entry("plain", {}),
  ] }) }, NOW, new Map([["paid", "lane"]]));
  assert.deepEqual(view.options.map((option) => option.label), [
    "paid · Paid key: work · Open in lane", "grok · Grok account · 5 min ago", "broken · Paid record unreadable · 5 min ago", "plain · 5 min ago",
  ]);
});

void test("a folder whose conversations could not all be read is not said to have none", () => {
  const view = pastConversationsView({ kind: "listed", listing: listed({ entries: [], unreadable: 2 }) }, NOW);
  assert.deepEqual(view.notes, ["2 could not be read"]);
});
