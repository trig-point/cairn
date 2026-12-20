import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { AgentSessionsListedMessage } from "@cairn/contract";
import { pastConversationsView, type PastConversationsState } from "../src/features/spawn/pastConversations.ts";
import {
  agentSpawnMessage,
  emptySpawnDraft,
  updateSpawnDraft,
  writeSpawnDraft,
  type SpawnDraft,
} from "../src/features/spawn/state.ts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";

const SESSION_A = "2186538d-088b-422f-986e-e12c20b01aaf";
const SESSION_B = "01a0edd0-1c70-7811-96b6-2015f4e5bb85";
const NOW = new Date("2026-10-07T12:00:00.000Z");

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

function listed(): AgentSessionsListedMessage {
  return {
    type: "agent.sessions.listed",
    requestId: "sessions-1",
    nodeId: "mac",
    kind: "claude",
    workingDirectory: "/srv/work/project",
    entries: [
      { sessionId: SESSION_A, title: "Fix the gate", lastActiveAt: "2026-10-07T11:55:00.000Z" },
      { sessionId: SESSION_B, title: "Earlier work", lastActiveAt: "2026-10-05T12:00:00.000Z" },
    ],
    olderCount: 0,
    complete: true,
    unreadable: 0,
  };
}

const draft: SpawnDraft = {
  ...emptySpawnDraft,
  machine: "mac",
  name: "lane-a",
  kind: "claude",
  workingDirectory: "/srv/work/project",
};

void test("a chosen conversation travels on the spawn request; New conversation sends none", () => {
  const chosen = updateSpawnDraft(draft, "resume", SESSION_A);
  assert.equal(agentSpawnMessage(chosen, "spawn-1").resumeSessionId, SESSION_A);
  assert.equal(Object.hasOwn(agentSpawnMessage(draft, "spawn-1"), "resumeSessionId"), false);
  assert.equal(Object.hasOwn(agentSpawnMessage(updateSpawnDraft(chosen, "resume", null), "spawn-1"), "resumeSessionId"), false);
});

void test("changing the machine, type or folder drops the chosen conversation; other fields keep it", () => {
  const chosen = updateSpawnDraft(draft, "resume", SESSION_A);
  for (const [field, value] of [["machine", "jetliner"], ["kind", "codex"], ["workingDirectory", "/srv/other"]] as const) {
    assert.equal(updateSpawnDraft(chosen, field, value).resumeSessionId, undefined, field);
  }
  for (const [field, value] of [["name", "lane-b"], ["model", "sonnet"], ["effort", "high"]] as const) {
    assert.equal(updateSpawnDraft(chosen, field, value).resumeSessionId, SESSION_A, field);
  }
});

void test("the chosen conversation is never stored with the draft", () => {
  const stored = new Map<string, string>();
  writeSpawnDraft(updateSpawnDraft(draft, "resume", SESSION_A), {
    getItem: (key) => stored.get(key) ?? null,
    setItem: (key, value) => stored.set(key, value),
    removeItem: (key) => stored.delete(key),
  });
  assert.equal([...stored.values()].join("").includes(SESSION_A), false);
});

void test("saved conversations label unpinned and unavailable Claude profiles", () => {
  const listing = listed();
  const profiles = { ...listing, entries: [
    { ...listing.entries[0]!, profileStatus: "unpinned" as const },
    { ...listing.entries[1]!, profileStatus: "unavailable" as const },
  ] };
  const options = pastConversationsView({ kind: "listed", listing: profiles }, NOW).options;
  assert.match(options[0]!.label, / · Unpinned · /u);
  assert.match(options[1]!.label, / · Profile unavailable · /u);
});

void test("past conversations can be chosen, except one already open, which names its agent", () => {
  const view = pastConversationsView({ kind: "listed", listing: listed() }, NOW, new Map([[SESSION_B, "orch-b"]]));
  assert.deepEqual(view, {
    options: [
      { sessionId: SESSION_A, label: "Fix the gate · 5 min ago" },
      { sessionId: SESSION_B, label: "Earlier work · Open in orch-b", openIn: "orch-b" },
    ],
    notes: [],
  });

  const markup = renderToStaticMarkup(createElement(selectModule.PastConversationsList, {
    state: { kind: "listed", listing: listed() },
    now: NOW,
    value: SESSION_A,
    openSessions: new Map([[SESSION_B, "orch-b"]]),
    onChange: () => undefined,
  }));
  assert.match(markup, new RegExp(`<option value="${SESSION_A}" selected="">Fix the gate · 5 min ago</option>`, "u"));
  assert.match(markup, new RegExp(`<option value="${SESSION_B}" disabled="">Earlier work · Open in orch-b</option>`, "u"));
  assert.doesNotMatch(markup, /not available yet/u);
});
