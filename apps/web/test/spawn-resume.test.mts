import assert from "node:assert/strict";
import { createElement, type ComponentType } from "react";
import test, { before } from "node:test";
import { renderToStaticMarkup } from "react-dom/server";

import type { AgentSessionsListedMessage, AgentSpawnManagedMessage } from "@cairn/contract";
import { chromium } from "playwright";
import { offeredLaunchRoute } from "../src/features/spawn/launchRoute.ts";
import { effortOptionsForKind, grokModelChoices, withModelEffort } from "../src/features/spawn/launchOptions.ts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";
import type { AuthContext } from "../src/app/auth.ts";
import type { SpawnFormProps } from "../src/features/spawn/components/SpawnForm.tsx";
import { pastConversationsView, savedChoiceReading, SESSION_LIST_ACTION_CAPABILITY, type PastConversationsState, type PastConversationsStore } from "../src/features/spawn/pastConversations.ts";
import {
  agentSpawnMessage,
  emptySpawnDraft,
  SpawnStateStore,
  templateFromDraft,
  withSavedPaidKey,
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

/** What the browser harness exports to the form's page. */
type FormHarness = Readonly<{
  act: (callback: () => void) => void;
  createElement: (component: unknown, props: unknown) => unknown;
  createRoot: (container: Element) => { render(element: unknown): void };
  SpawnForm: unknown;
  DirectoryProvider: unknown;
  DirectoryListingStore: new () => unknown;
  PastConversationsStore: new () => PastConversationsStore;
  Filled: { args: Omit<SpawnFormProps, "initialDraft"> & { initialDraft: SpawnDraft } };
}>;

type FieldProps = Readonly<{
  paidKeys: readonly string[];
  switchedOn?: readonly string[];
  grokReady?: boolean;
  unread: string | null;
  value: string | undefined;
  locked: boolean;
  recordUnreadable: boolean;
  disabled: boolean;
  onChange: (name: string | null) => void;
}>;
let fieldModule!: { PaidKeyField: ComponentType<FieldProps> };
let markModule!: { paidKeyText: (row: { paidKey?: string; paidRecord?: "unreadable" | "unmatched" }) => string | undefined };
type KeyChoices = (read: unknown, failed: boolean, kind?: string) => Readonly<{ paidKeys: readonly string[] | undefined; switchedOn: readonly string[] | undefined; paidKeysUnread: string | null }>;
let pageModule!: { paidKeyChoices: KeyChoices };

before(async function loadSelect() {
  [selectModule, fieldModule, markModule, pageModule] = await loadWebSsrModules([
    "/src/features/spawn/components/PastConversationsSelect.tsx",
    "/src/features/spawn/components/PaidKeyField.tsx",
    "/src/shared/ui/PaidKeyMark.tsx",
    "/src/app/pages/SpawnPage.tsx",
  ]) as [
    { PastConversationsList: ComponentType<ListProps> },
    { PaidKeyField: ComponentType<FieldProps> },
    { paidKeyText: (row: { paidKey?: string; paidRecord?: "unreadable" | "unmatched" }) => string | undefined },
    { paidKeyChoices: KeyChoices },
  ];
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

void test("a new start names the chosen paid key, keeps it through edits and never stores it", () => {
  const paid = updateSpawnDraft(draft, "paidKey", "work");
  const edited = updateSpawnDraft(updateSpawnDraft(updateSpawnDraft(paid, "name", "lane-b"), "machine", "pc"), "workingDirectory", "/srv/other");
  const sent = (value: SpawnDraft) => (agentSpawnMessage(value, "request-1") as { paidKey?: string }).paidKey;
  assert.deepEqual([sent(paid), sent(edited), sent(draft), sent(updateSpawnDraft(paid, "kind", "codex")), sent(updateSpawnDraft(paid, "paidKey", null))],
    ["work", "work", undefined, undefined, undefined]);
  const codex = updateSpawnDraft(updateSpawnDraft(draft, "kind", "codex"), "paidKey", "work");
  assert.deepEqual([sent(codex), sent(updateSpawnDraft(codex, "kind", "claude"))], ["work", undefined], "a key of one provider is never sent for the other");
  const stored: string[] = [];
  writeSpawnDraft(paid, { getItem: () => null, setItem: (_key, value) => stored.push(value), removeItem: () => undefined });
  assert.equal("paidKey" in (JSON.parse(stored[0]!) as object), false);
  assert.equal(templateFromDraft("kept", paid) !== undefined && "paidKey" in templateFromDraft("kept", paid)!, false);
});

void test("a resume drops the chosen key and sends the conversation's saved one", () => {
  const resumed = updateSpawnDraft(updateSpawnDraft(draft, "paidKey", "work"), "resume", SESSION_A);
  assert.equal(resumed.paidKey, undefined, "a choice made for a new conversation");
  const [first] = listed().entries;
  const sent = (saved: typeof first) => withSavedPaidKey(resumed, saved).paidKey;
  assert.deepEqual([sent({ ...first!, paidKey: "other" }), sent(first), sent(undefined)], ["other", undefined, undefined]);
  assert.equal(withSavedPaidKey(updateSpawnDraft(draft, "paidKey", "work"), undefined).paidKey, "work", "a new start keeps its choice");
});

void test("a paid choice survives the route confirmation, and an offer without it is refused", () => {
  const errors: Error[] = [];
  const answer = (paidKey: string | undefined, kind = "claude") => {
    const store = new SpawnStateStore({ onProtocolError: (error) => errors.push(error) });
    const message = store.prepareRequest(updateSpawnDraft(updateSpawnDraft(draft, "kind", kind), "paidKey", "work"), "request-1") as AgentSpawnManagedMessage;
    store.receive({ type: "agent.spawn.placement", requestId: "request-1", status: "confirm", offer: {
      nodeId: "mac", startId: message.placement.startId, kind: message.kind, route: { label: "Cairn gateway", revision: "a".repeat(64) },
      ...(paidKey === undefined ? {} : { paidKey }) } });
    return { store, status: store.get("request-1")?.status };
  };
  const offered = answer("work");
  const confirmed = offered.store.prepareRequest(draft, "request-2", "request-1") as AgentSpawnManagedMessage;
  assert.deepEqual([offered.status, confirmed.paidKey, confirmed.placement.confirmation?.paidKey], ["confirm", "work", "work"]);
  assert.equal(answer("work", "codex").status, "confirm");
  assert.equal(answer(undefined, "codex").status, "unknown");
  assert.equal(answer(undefined).status, "unknown");
  assert.equal(errors.length, 2);
});

void test("the account field offers the subscriptions and each paid key, and locks a listed resume on its saved choice", () => {
  const field = (props: Partial<FieldProps>) => renderToStaticMarkup(createElement(fieldModule.PaidKeyField,
    { paidKeys: ["work"], unread: null, value: undefined, locked: false, recordUnreadable: false, disabled: false, onChange: () => undefined, ...props }));
  assert.match(field({}), /<option value="" selected="">Subscriptions<\/option><option value="work">Paid key: work<\/option>/u);
  const locked = field({ value: "gone", locked: true });
  assert.match(locked, /<select[^>]* disabled=""/u);
  assert.match(locked, /<option value="gone" selected="">Paid key: gone<\/option>/u);
  assert.doesNotMatch(field({}), /<select[^>]* disabled=""/u);
  assert.match(field({ switchedOn: ["work", "spare"] }), /<option value="" selected="">Subscriptions or work, spare<\/option>/u);
  assert.match(field({ unread: "read failed" }), />Paid keys unavailable: read failed<\/span>/u);
  assert.match(field({ locked: true, recordUnreadable: true }), />Paid record unreadable<\/option>/u);
  const grokOffered = field({ grokReady: true });
  assert.match(grokOffered, /<option value="grok">Grok account<\/option>/u);
  assert.doesNotMatch(grokOffered, /Paid key: grok/iu);
  assert.doesNotMatch(grokOffered, /Grok sends your conversation to xAI\./u);
  const grokSelected = field({ grokReady: true, value: "grok" });
  assert.match(grokSelected, /Grok sends your conversation to xAI\./u);
  assert.doesNotMatch(grokSelected, /Paid key: grok/iu);
  const grokLocked = field({ grokReady: false, value: "grok", locked: true, paidKeys: [] });
  assert.match(grokLocked, /<option value="grok" selected="">Grok account<\/option>/u);
  assert.doesNotMatch(grokLocked, /paid key/iu);
});

void test("the form resumes on the listed row's key, on the chosen one with no row, and waits while the list is read", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const rows = (["claude", "codex"] as const).flatMap((kind) => (["listed on a key", "not listed", "being read"] as const).map((row) => [kind, row] as const));
    for (const [kind, row] of rows) {
      const page = await browser.newPage();
      page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
      await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
      await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
      await page.evaluate(async ({ origin, kind, row, capability, listing }) => {
        const harness = await import(`${origin}/spawn-name-browser-harness.js`) as unknown as FormHarness;
        const { args } = harness.Filled;
        const resumeSessionId = listing.entries[0]!.sessionId;
        const initialDraft = { ...args.initialDraft, kind, model: "", effort: "", resumeSessionId };
        const store = new harness.PastConversationsStore();
        store.begin("sessions-1", initialDraft.machine, kind, initialDraft.workingDirectory);
        if (row !== "being read") store.receive({ ...listing, kind, nodeId: initialDraft.machine, workingDirectory: initialDraft.workingDirectory,
          entries: row === "listed on a key" ? [{ ...listing.entries[0]!, paidKey: "work" }] : [] });
        const snapshot = { ...args.snapshot, feeds: args.snapshot.feeds.map((feed) =>
          ({ ...feed, actionCapabilities: [...feed.actionCapabilities ?? [], capability] })) };
        const container = document.createElement("div");
        document.body.append(container);
        const form = harness.createElement(harness.SpawnForm, { ...args, snapshot, initialDraft, paidKeys: ["work"], paidKeysKind: kind,
          onPaidKindChosen: (chosen: string) => { container.dataset.paidList = chosen; },
          onSubmit: (draft: { paidKey?: string }) => { document.title = `sent on ${draft.paidKey ?? "subscriptions"}`; } });
        harness.act(() => harness.createRoot(container).render(harness.createElement(harness.DirectoryProvider,
          { value: { store: new harness.DirectoryListingStore(), listDirectory: () => null, pastConversationsStore: store }, children: form })));
      }, { origin: sharedWebTestServerUrl(), kind, row, capability: SESSION_LIST_ACTION_CAPABILITY, listing: listed() });
      const submit = page.getByRole("button", { name: "spawn agent" });
      assert.equal(await page.locator("[data-paid-list]").getAttribute("data-paid-list"), kind, row);
      if (row === "being read") {
        assert.equal(await submit.isDisabled(), true, row);
        assert.equal(await page.locator("#spawn-paid-key").isDisabled(), true, row);
      } else {
        const account = page.locator("#spawn-paid-key");
        assert.equal(await account.isDisabled(), row === "listed on a key", row);
        if (row === "not listed") await account.selectOption("work");
        await submit.click();
        await page.waitForFunction(() => document.title.startsWith("sent on"));
        assert.equal(await page.title(), "sent on work", row);
      }
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

void test("the account field shows what the next press sends while a start is held", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    const buttons = { reusable: "Retry start", confirm: "Confirm and start", bypass: "Start in bypass", "edited after a reopen": "spawn agent",
      "a started favorite": "Start in bypass" } as const;
    for (const state of Object.keys(buttons) as (keyof typeof buttons)[]) {
      const page = await browser.newPage();
      page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
      await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
      await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
      await page.evaluate(async ({ origin, state, capability, listing }) => {
        const harness = await import(`${origin}/spawn-name-browser-harness.js`) as unknown as FormHarness;
        const { args } = harness.Filled;
        const resumeSessionId = listing.entries[0]!.sessionId;
        const initialDraft = { ...args.initialDraft, kind: "claude", model: "", effort: "", resumeSessionId, bypass: state === "bypass" };
        const store = new harness.PastConversationsStore();
        const list = (requestId: string) => store.begin(requestId, initialDraft.machine, "claude", initialDraft.workingDirectory);
        list("sessions-1");
        store.receive({ ...listing, nodeId: initialDraft.machine, workingDirectory: initialDraft.workingDirectory,
          entries: state === "a started favorite" ? [] : [{ ...listing.entries[0]!, paidKey: "work" }] });
        const favorite = { id: "favorite", kind: "claude", machine: initialDraft.machine, folder: initialDraft.workingDirectory, bypass: true };
        const templates = { templates: [favorite], isLoading: false, isError: false };
        const snapshot = { ...args.snapshot, feeds: args.snapshot.feeds.map((feed) =>
          ({ ...feed, bypass: "allowed", actionCapabilities: [...feed.actionCapabilities ?? [], capability] })) };
        const startId = "0d64dda8-17ab-4b62-85d7-726fb7ad7261";
        const record = { ...initialDraft, bypass: false, paidKey: "work", requestId: "request-1", startId, sentAt: "2026-10-07T12:00:00.000Z", stage: "sent",
          ...(state === "confirm" ? { status: "confirm", offer: { nodeId: initialDraft.machine, startId, kind: "claude", paidKey: "work",
            route: { label: "Cairn gateway", revision: "a".repeat(64) } } } : { status: "reusable", errorMessage: "Lane capacity unavailable" }) };
        const container = document.createElement("div");
        document.body.append(container);
        const root = harness.createRoot(container);
        const show = (pendingRecord: unknown) => harness.act(() => root.render(harness.createElement(harness.DirectoryProvider,
          { value: { store: new harness.DirectoryListingStore(), listDirectory: () => null, pastConversationsStore: store },
            children: harness.createElement(harness.SpawnForm, { ...args, snapshot, initialDraft, paidKeys: ["work"], paidKeysKind: "claude", pendingRecord, templates,
              onSubmit: (draft: { paidKey?: string }) => { document.title = `sent on ${draft.paidKey ?? "subscriptions"}`; } }) })));
        show(undefined);
        (window as unknown as { change: () => void }).change = () => {
          if (state === "edited after a reopen") {
            // A reload: the form opens from the record, then the person drops the preview.
            root.render(null);
            harness.act(() => { list("sessions-2"); });
            store.receive({ ...listing, requestId: "sessions-2", nodeId: initialDraft.machine, workingDirectory: initialDraft.workingDirectory, entries: [] });
            show(record);
            show(undefined);
            return;
          }
          harness.act(() => { list("sessions-2"); });
          if (state !== "bypass" && state !== "a started favorite") show(record);
        };
      }, { origin: sharedWebTestServerUrl(), state, capability: SESSION_LIST_ACTION_CAPABILITY, listing: listed() });
      if (state === "bypass") await page.getByRole("button", { name: "spawn agent" }).click();
      // The form behind the favorite holds a paid choice at the click.
      if (state === "a started favorite") await page.locator("#spawn-paid-key").selectOption("work");
      if (state === "a started favorite") await page.locator('[data-walk="spawn-templates"]').getByRole("button", { name: /favorite/u }).first().click();
      else await page.evaluate(() => (window as unknown as { change: () => void }).change());
      // A favorite never names a paid key, whatever the form behind it holds.
      const sent = state === "edited after a reopen" || state === "a started favorite" ? "subscriptions" : "work";
      const shown = await page.locator("#spawn-paid-key option:checked").textContent();
      assert.equal(shown, sent === "work" ? "Paid key: work" : "Subscriptions", state);
      const press = page.getByRole("button", { name: buttons[state] });
      // The bypass question ignores a press that comes too soon after it opens, so press until it is heard.
      const giveUp = AbortSignal.timeout(WEB_TEST_HANG_CEILING_MS);
      while (!giveUp.aborted && !(await page.title()).startsWith("sent on")) await press.click();
      assert.equal(await page.title(), `sent on ${sent}`, state);
      await page.close();
    }
  } finally {
    await browser.close();
  }
});

void test("the start page offers only the paid keys of the list, and says why a read failed", () => {
  const row = { id: "row", state: "ok" };
  const listedRows = { status: "available", accounts: [{ ...row, displayLabel: "key: work", paidKey: { switchedOn: false } }, { ...row, displayLabel: "key: spare", paidKey: { switchedOn: true } },
    { ...row, displayLabel: "personal" }, { ...row, displayLabel: null, paidKey: { switchedOn: true } }] };
  assert.deepEqual(pageModule.paidKeyChoices(listedRows, false), { paidKeys: ["work", "spare"], switchedOn: ["spare"], paidKeysUnread: null });
  assert.deepEqual(pageModule.paidKeyChoices(undefined, true), { paidKeys: undefined, switchedOn: undefined, paidKeysUnread: "request refused" });
  assert.match(pageModule.paidKeyChoices({ status: "unavailable", reason: "unreachable" }, false).paidKeysUnread ?? "", /\S/u);
  // Codex's list holds names alone, and no subscription request can reach one of its keys.
  assert.deepEqual(pageModule.paidKeyChoices({ status: "paid", names: ["work"] }, false), { paidKeys: ["work"], switchedOn: [], paidKeysUnread: null });
  const unread = (reason: string) => pageModule.paidKeyChoices({ status: "unavailable", reason }, false, "codex").paidKeysUnread;
  assert.equal(unread("not-configured"), null, "no Gemini balancer, so no key to miss");
  assert.match(unread("unreachable") ?? "", /\S/u);
  assert.doesNotMatch(unread("unsupported") ?? "", /gemini/iu);
});

void test("a refusal is not carried into the next start", () => {
  const store = new SpawnStateStore();
  const message = store.prepareRequest(updateSpawnDraft(draft, "paidKey", "work"), "request-1") as AgentSpawnManagedMessage;
  store.receive({ type: "agent.spawn.placement", requestId: "request-1", status: "reusable", message: "Paid key work is not in Settings." });
  const again = store.prepareRequest(draft, "request-2", "request-1") as AgentSpawnManagedMessage;
  const next = store.get("request-2");
  assert.deepEqual([again.paidKey, again.placement.startId, next?.status, next?.errorMessage], ["work", message.placement.startId, "pending", undefined]);
});

void test("a route offer on a paid key bills that key by name", () => {
  const offer = { nodeId: "mac", startId: "0d64dda8-17ab-4b62-85d7-726fb7ad7261", kind: "claude",
    route: { label: "Cairn gateway", revision: "a".repeat(64) } } as const;
  assert.equal(offeredLaunchRoute({ ...offer, paidKey: "work" }, undefined).billing.value, "Paid key: work");
  const grokOffer = offeredLaunchRoute({ ...offer, kind: "codex", paidKey: "grok" }, undefined);
  assert.deepEqual([grokOffer.billing.value, grokOffer.billing.detail], ["Grok account", "Grok sends your conversation to xAI."]);
  assert.equal(markModule.paidKeyText({ paidKey: "grok" }), "Grok account");
  assert.equal(markModule.paidKeyText({ paidKey: "work" }), "Paid key: work");
  assert.equal(offeredLaunchRoute(offer, undefined).billing.value, "Unknown");
});

void test("a resume waits for the list that holds its saved key", () => {
  const resume = { kind: "claude", resumeSessionId: SESSION_A, workingDirectory: "/srv/work/project" };
  const read: PastConversationsState = { kind: "listed", listing: listed() };
  assert.deepEqual([savedChoiceReading(undefined, true, resume), savedChoiceReading({ kind: "pending" }, true, resume),
    savedChoiceReading(read, true, resume), savedChoiceReading({ kind: "error", message: "gone" }, true, resume),
    savedChoiceReading(undefined, false, resume), savedChoiceReading(undefined, true, { kind: "claude", workingDirectory: "/srv/work/project" }),
    savedChoiceReading(undefined, true, { ...resume, workingDirectory: "" }),
    savedChoiceReading(undefined, true, { ...resume, kind: "codex" }), savedChoiceReading(undefined, true, { ...resume, kind: "muse" })],
  [true, true, false, false, false, false, false, true, true]);
});

type PageHarness = FormHarness & Readonly<{
  useEffect: (effect: () => void, inputs: readonly unknown[]) => void;
  usePaidKeys: (auth: AuthContext | null) => { paidKeys: readonly string[] | undefined; paidKeysKind: string | undefined; paidKeysUnread: string | null; readPaidKeys: (kind: string) => void };
  QueryClient: new () => unknown;
  QueryClientProvider: unknown;
}>;

void test("paid keys show the sign-in hint or the host's refusal", async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  for (const person of [false, true]) {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    let requests = 0;
    await page.route("**/src/main.tsx", route => route.fulfill({ contentType: "text/javascript", body: "" }));
    await page.route("**/settings/provider-keys", route => {
      requests += 1;
      return route.fulfill({ status: 403, json: { error: "Operator sign-in required" } });
    });
    const origin = sharedWebTestServerUrl();
    await page.goto(origin);
    await page.evaluate(async ({ origin, person }) => {
      const harness = await import(`${origin}/spawn-name-browser-harness.js`) as unknown as PageHarness;
      const container = document.body.appendChild(document.createElement("div"));
      function Keys() {
        const read = harness.usePaidKeys({ signInMode: "local", ...(person ? { localSignIn: "fixture" } : { token: "passphrase" }) });
        harness.useEffect(() => read.readPaidKeys("codex"), [read.readPaidKeys]);
        return harness.createElement("p", { children: read.paidKeysKind === undefined ? "" : read.paidKeysUnread });
      }
      harness.act(() => harness.createRoot(container).render(harness.createElement(harness.QueryClientProvider,
        { client: new harness.QueryClient(), children: harness.createElement(Keys, {}) })));
    }, { origin, person });
    await page.getByText(person ? "request refused" : "Run cairn open to sign in", { exact: true }).waitFor();
    assert.equal(requests, person ? 1 : 0);
    await page.close();
  }
});

void test("the chosen kind's paid keys come from its own list in Settings, and another kind's are never offered", async () => {
  const browser = await chromium.launch({ headless: true });
  try {
    for (const [kind, expected] of [["claude", "from-claude"], ["codex", "from-openai"]] as const) {
      const page = await browser.newPage();
      page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
      await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
      await page.route("**/settings/provider-accounts", (route) => route.fulfill({ json: { status: "available", observedAt: "2026-10-07T12:00:00.000Z",
        accounts: [{ handle: "h".repeat(43), accountState: "active", displayLabel: "key: from-claude",
          paidKey: { switchedOn: false } }] } }));
      await page.route("**/settings/provider-keys", (route) => route.fulfill({ json: { status: "paid", names: ["from-openai"] } }));
      await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
      await page.evaluate(async ({ origin, kind }) => {
        const harness = await import(`${origin}/spawn-name-browser-harness.js`) as unknown as PageHarness;
        const container = document.createElement("div");
        document.body.append(container);
        function Keys() {
          const { paidKeys, paidKeysKind, readPaidKeys } = harness.usePaidKeys({ signInMode: "local", localSignIn: "fixture" });
          harness.useEffect(() => readPaidKeys(kind), [readPaidKeys]);
          if (paidKeys !== undefined) document.title = `${String(paidKeysKind)}: ${paidKeys.join()}`;
          return null;
        }
        harness.act(() => harness.createRoot(container).render(harness.createElement(harness.QueryClientProvider,
          { client: new harness.QueryClient(), children: harness.createElement(Keys, {}) })));
      }, { origin: sharedWebTestServerUrl(), kind });
      await page.waitForFunction(() => document.title.includes(": "));
      assert.equal(await page.title(), `${kind}: ${expected}`);
      await page.close();
    }
    // The first drawing after a change of kind: the page still holds the other provider's list.
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async (origin) => {
      const harness = await import(`${origin}/spawn-name-browser-harness.js`) as unknown as FormHarness;
      const { args } = harness.Filled;
      const container = document.createElement("div");
      document.body.append(container);
      const form = harness.createElement(harness.SpawnForm, { ...args, initialDraft: { ...args.initialDraft, kind: "codex", model: "", effort: "" },
        paidKeys: ["work"], paidKeysKind: "claude", paidKeysSwitchedOn: ["work"], paidKeysUnread: "request refused" });
      harness.act(() => harness.createRoot(container).render(harness.createElement(harness.DirectoryProvider,
        { value: { store: new harness.DirectoryListingStore(), listDirectory: () => null }, children: form })));
    }, sharedWebTestServerUrl());
    assert.deepEqual(await page.locator("#spawn-paid-key option").allTextContents(), ["Subscriptions"]);
    assert.equal(await page.getByText("Paid keys unavailable").count(), 0);
  } finally {
    await browser.close();
  }
});

for (const from of ["picked in the list", "recently closed"] as const) {
  void test(`a Gemini resume ${from} can be started on a machine that lists conversations`, async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
      await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
      await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
      await page.evaluate(async ({ origin, capability, listing, from }) => {
        const harness = await import(`${origin}/spawn-name-browser-harness.js`) as unknown as FormHarness;
        const { args } = harness.Filled;
        const sessionId = listing.entries[0]!.sessionId;
        const base = { ...args.initialDraft, kind: "gemini", model: "", effort: "" };
        const lane = { machine: base.machine, name: base.name, kind: "gemini", workingDirectory: base.workingDirectory, model: null, effort: null, sessionId };
        const { draftFromRecentLane } = await import(`${origin}/src/features/spawn/state.ts`) as { draftFromRecentLane: (row: unknown) => typeof base };
        const initialDraft = from === "recently closed" ? draftFromRecentLane(lane) : { ...base, resumeSessionId: sessionId };
        const store = new harness.PastConversationsStore();
        store.begin("sessions-1", initialDraft.machine, "gemini", initialDraft.workingDirectory);
        store.receive({ ...listing, kind: "gemini", nodeId: initialDraft.machine, workingDirectory: initialDraft.workingDirectory });
        const snapshot = { ...args.snapshot, feeds: args.snapshot.feeds.map((feed) => ({ ...feed, actionCapabilities: [...feed.actionCapabilities ?? [], capability],
          agentCliPresence: { ...feed.agentCliPresence, gemini: "present" } })) };
        const container = document.createElement("div");
        document.body.append(container);
        harness.act(() => harness.createRoot(container).render(harness.createElement(harness.DirectoryProvider,
          { value: { store: new harness.DirectoryListingStore(), listDirectory: () => null, pastConversationsStore: store },
            children: harness.createElement(harness.SpawnForm, { ...args, snapshot, initialDraft }) })));
      }, { origin: sharedWebTestServerUrl(), capability: SESSION_LIST_ACTION_CAPABILITY, listing: listed(), from });
      assert.equal(await page.getByRole("button", { name: "spawn agent" }).isEnabled(), true);
    } finally {
      await browser.close();
    }
  });
}

void test("a saved template clears its reconnecting error after recovery but keeps other errors", async () => {
  const browser = await chromium.launch({ headless: true });
  const page = await browser.newPage();
  page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
  try {
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async (origin) => {
      const harness = await import(`${origin}/spawn-name-browser-harness.js`) as unknown as FormHarness;
      const { args } = harness.Filled;
      const machine = args.initialDraft.machine;
      const templates = { templates: [{ id: "favorite", kind: "claude", machine, folder: "/workspace" }], isLoading: false, isError: false };
      const root = harness.createRoot(document.body.appendChild(document.createElement("div")));
      const show = (held: boolean) => harness.act(() => root.render(harness.createElement(harness.SpawnForm, {
        ...args, templates, onSubmit: () => undefined,
        snapshot: { ...args.snapshot, feeds: args.snapshot.feeds.map((feed) => feed.machine === machine && held
          ? { ...feed, actionCapabilities: [], reason: "Reconnecting to Studio Mac." } : feed) },
      })));
      show(true);
      (window as unknown as { recover: () => void; disconnect: () => void }).recover = () => show(false);
      (window as unknown as { recover: () => void; disconnect: () => void }).disconnect = () => show(true);
    }, sharedWebTestServerUrl());
    await page.locator('[data-walk="spawn-templates"]').getByRole("button", { name: /favorite/u }).first().click();
    await page.getByText("Reconnecting to Studio Mac.").first().waitFor();
    await page.evaluate(() => (window as unknown as { recover: () => void }).recover());
    assert.equal(await page.getByText("Reconnecting to Studio Mac.").count(), 0);
    await page.locator("#spawn-ticket").fill("bad");
    await page.locator('[data-walk="spawn-templates"]').getByRole("button", { name: /favorite/u }).first().click();
    await page.getByText("Not a ticket key, such as ABC-123.").waitFor();
    await page.evaluate(() => (window as unknown as { disconnect: () => void }).disconnect());
    await page.evaluate(() => (window as unknown as { recover: () => void }).recover());
    assert.equal(await page.getByText("Not a ticket key, such as ABC-123.").count(), 1);
  } finally {
    await page.close();
    await browser.close();
  }
});

void test("Grok account drafts keep only Grok models and their own effort levels", () => {
  assert.deepEqual(grokModelChoices(["grok-4.7", "gpt-5.5"]), ["grok-4.7"]);
  assert.deepEqual(grokModelChoices(["grok-5-beta", "grok-4.7"]), ["grok-4.7", "grok-5-beta"]);
  assert.deepEqual(grokModelChoices(undefined), []);
  assert.deepEqual(effortOptionsForKind("codex", "grok-4.7", undefined, false, "grok"), ["low", "medium", "high", "xhigh"]);
  assert.deepEqual(effortOptionsForKind("codex", "grok-5-beta", undefined, false, "grok"), ["low", "medium", "high", "max"]);
  assert.deepEqual(effortOptionsForKind("codex", "gpt-5.5", undefined, false, "grok"), []);
  const codexDraft: SpawnDraft = { ...draft, kind: "codex", model: "gpt-5.5", effort: "high" };
  const onGrok = updateSpawnDraft(codexDraft, "paidKey", "grok");
  assert.deepEqual([onGrok.model, onGrok.effort], ["", ""]);
  const grok47 = updateSpawnDraft(updateSpawnDraft(onGrok, "model", "grok-4.7"), "effort", "xhigh");
  assert.deepEqual(withModelEffort(grok47, undefined).effort, "xhigh");
  const grok5 = updateSpawnDraft(grok47, "model", "grok-5-beta");
  assert.deepEqual([grok5.model, grok5.effort], ["grok-5-beta", ""]);
  const backToSub = updateSpawnDraft(grok5, "paidKey", null);
  assert.deepEqual([backToSub.paidKey, backToSub.model], [undefined, ""]);
});

void test("the start form offers Grok account only while ready and marks untried models", async (context) => {
  const browser = await chromium.launch({ headless: true });
  context.after(() => browser.close());
  const scenarios = [
    {
      label: "grok-4.7 only",
      account: { status: "grok", handle: "h".repeat(43), accountState: "active" },
      models: { status: "available", models: ["grok-4.7"] },
      expectGrok: true,
    },
    {
      label: "grok-4.7 and grok-5-beta",
      account: { status: "grok", handle: "h".repeat(43), accountState: "active" },
      models: { status: "available", models: ["grok-4.7", "grok-5-beta"] },
      expectGrok: true,
    },
    {
      label: "model list unreadable",
      account: { status: "grok", handle: "h".repeat(43), accountState: "active" },
      models: { status: "unavailable", reason: "read-failed" },
      expectGrok: true,
    },
    {
      label: "not ready",
      account: { status: "grok", handle: "h".repeat(43), accountState: "grok-not-claimed" },
      models: { status: "available", models: ["grok-4.7"] },
      expectGrok: false,
    },
  ] as const;
  for (const scenario of scenarios) {
    const page = await browser.newPage();
    page.setDefaultTimeout(WEB_TEST_HANG_CEILING_MS);
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.route("**/settings/provider-keys", (route) => route.fulfill({ json: { status: "paid", names: [] } }));
    await page.route("**/settings/provider-accounts", (route) => route.fulfill({ json: scenario.account }));
    await page.route("**/settings/grok-models", (route) => route.fulfill({ json: scenario.models }));
    await page.goto(`${sharedWebTestServerUrl()}/`, { waitUntil: "load" });
    await page.evaluate(async (origin) => {
      const harness = await import(`${origin}/spawn-name-browser-harness.js`) as unknown as PageHarness;
      const { args } = harness.Filled;
      function Page() {
        const keys = harness.usePaidKeys({ signInMode: "local", localSignIn: "fixture" }) as Record<string, unknown>;
        return harness.createElement(harness.SpawnForm, {
          ...args,
          initialDraft: { ...args.initialDraft, kind: "codex", model: "", effort: "" },
          paidKeys: keys.paidKeys,
          paidKeysKind: keys.paidKeysKind,
          paidKeysUnread: keys.paidKeysUnread,
          grokReady: keys.grokReady,
          grokModels: keys.grokModels,
          grokModelsUnread: keys.grokModelsUnread,
          onPaidKindChosen: keys.readPaidKeys,
        });
      }
      harness.act(() => harness.createRoot(document.body.appendChild(document.createElement("div"))).render(
        harness.createElement(harness.QueryClientProvider, {
          client: new harness.QueryClient(),
          children: harness.createElement(harness.DirectoryProvider, {
            value: { store: new harness.DirectoryListingStore(), listDirectory: () => null },
            children: harness.createElement(Page, {}),
          }),
        }),
      ));
    }, sharedWebTestServerUrl());
    if (!scenario.expectGrok) {
      await page.waitForLoadState("networkidle");
      assert.deepEqual(await page.locator("#spawn-paid-key option").allTextContents(), ["Subscriptions"], scenario.label);
      await page.close();
      continue;
    }
    await page.locator('#spawn-paid-key option[value="grok"]').waitFor({ state: "attached" });
    await page.locator("#spawn-paid-key").selectOption("grok");
    await page.getByText("Grok sends your conversation to xAI.", { exact: true }).waitFor();
    assert.doesNotMatch(await page.locator("form").textContent() ?? "", /paid key/iu, scenario.label);
    if (scenario.models.status === "unavailable") {
      await page.getByRole("status").filter({ hasText: "The Grok account's model list could not be read." }).waitFor();
      await page.close();
      continue;
    }
    const modelOptions = await page.locator("#spawn-model option").allTextContents();
    if (scenario.models.models.length === 1) {
      assert.deepEqual(modelOptions, ["Choose a model", "grok-4.7"], scenario.label);
      await page.locator("#spawn-model").selectOption("grok-4.7");
      assert.deepEqual(await page.locator("#spawn-effort option").allTextContents(), ["Default (high)", "low", "medium", "high", "xhigh"]);
      assert.equal(await page.getByText("Not tried yet", { exact: true }).count(), 0);
    } else {
      assert.deepEqual(modelOptions, ["Choose a model", "grok-4.7", "grok-5-beta (Not tried yet)"], scenario.label);
      await page.locator("#spawn-model").selectOption("grok-5-beta");
      await page.getByText("Not tried yet", { exact: true }).waitFor();
      assert.deepEqual(await page.locator("#spawn-effort option").allTextContents(), ["Default (medium)", "low", "medium", "high", "max"]);
    }
    await page.close();
  }
});
