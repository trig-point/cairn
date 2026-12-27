import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer, type RequestListener } from "node:http";
import { readdir } from "node:fs/promises";
import { join, posix } from "node:path";
import { fileURLToPath } from "node:url";
import { WEB_CONTENT_SECURITY_POLICY } from "@cairn/contract/web-content-policy";
import test, { before } from "node:test";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { chromium, type Page } from "playwright";

import type {
  CorpusStateStore as CorpusStateStoreType,
  CorpusTransportContextValue,
} from "../src/features/corpus/state.ts";
import type {
  CorpusInboxEntry,
  CorpusInboxStore as CorpusInboxStoreType,
  CorpusInboxTransport,
} from "../src/features/corpus/inbox-state.ts";
import type * as LinkedDocumentModule from "../src/features/corpus/linked-document.ts";
import { listeningPort, WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { attachWebSocketProbe, corpusScriptedFeedStatus } from "./corpus-scripted-server.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
import { closeStaticServer, serveStaticRequest } from "./support/static-server.mts";
import { sharedWebTestServerUrl } from "./support/shared-web-test-server.mts";

interface CorpusListingFixture {
  readonly relativePath: string;
  readonly title: string;
  readonly kind: string;
  readonly modifiedAt: string;
}

interface AidbViewModule {
  AidbView: ComponentType<Record<string, never>>;
}

interface NavContextModule {
  NavStoreProvider: ComponentType<{ readonly store: unknown; readonly children: ReactNode }>;
  createNavStore: () => unknown;
}

interface ShellContextModule {
  ShellProvider: ComponentType<{ readonly children: ReactNode }>;
}

interface CorpusStateModule {
  CorpusProvider: ComponentType<{
    readonly value: CorpusTransportContextValue;
    readonly children: ReactNode;
  }>;
  CorpusStateStore: new () => CorpusStateStoreType;
}

interface CorpusAdapterStoreModule {
  CorpusStoreProvider: ComponentType<{ readonly children: ReactNode }>;
}

let AidbView!: AidbViewModule["AidbView"];
let NavStoreProvider!: NavContextModule["NavStoreProvider"];
let createNavStore!: NavContextModule["createNavStore"];
let ShellProvider!: ShellContextModule["ShellProvider"];
let CorpusProvider!: CorpusStateModule["CorpusProvider"];
let CorpusStateStore!: CorpusStateModule["CorpusStateStore"];
let CorpusStoreProvider!: CorpusAdapterStoreModule["CorpusStoreProvider"];
let inboxModule!: typeof import("../src/features/corpus/inbox-state.ts");
let resolveLinkedDocument!: typeof LinkedDocumentModule.resolveLinkedDocument;

before(async function setupCorpusReaderModules() {
  const [aidbViewModule, navContextModule, shellContextModule, corpusStateModule, corpusAdapterStoreModule, loadedInboxModule, linkedDocumentModule] = await loadWebSsrModules([
    "/src/features/corpus/aidb-view.tsx",
    "/src/features/corpus/adapters/nav-context.tsx",
    "/src/features/corpus/adapters/shell-context.tsx",
    "/src/features/corpus/state.ts",
    "/src/features/corpus/adapters/store.ts",
    "/src/features/corpus/inbox-state.ts",
    "/src/features/corpus/linked-document.ts",
  ]) as [AidbViewModule, NavContextModule, ShellContextModule, CorpusStateModule, CorpusAdapterStoreModule,
    typeof inboxModule, typeof LinkedDocumentModule];
  inboxModule = loadedInboxModule;
  resolveLinkedDocument = linkedDocumentModule.resolveLinkedDocument;
  AidbView = aidbViewModule.AidbView;
  NavStoreProvider = navContextModule.NavStoreProvider;
  createNavStore = navContextModule.createNavStore;
  ShellProvider = shellContextModule.ShellProvider;
  CorpusProvider = corpusStateModule.CorpusProvider;
  CorpusStateStore = corpusStateModule.CorpusStateStore;
  CorpusStoreProvider = corpusAdapterStoreModule.CorpusStoreProvider;
}, { timeout: WEB_TEST_HANG_CEILING_MS });

const nodeId = "node-a";
const readAt = "2026-09-16T18:00:00.000Z";
const listing: readonly CorpusListingFixture[] = [
  {
    relativePath: "docs/architecture.md",
    title: "Architecture guide",
    kind: "guide",
    modifiedAt: "2026-09-16T18:00:00.000Z",
  },
  {
    relativePath: "notes/launch-plan.md",
    title: "Launch plan",
    kind: "plan",
    modifiedAt: "2026-09-15T14:30:00.000Z",
  },
];

function listedInbox(entries: readonly CorpusInboxEntry[]): CorpusInboxStoreType {
  const store = new inboxModule.CorpusInboxStore();
  store.beginListing("inbox-test", nodeId);
  store.receive({ type: "corpus.inbox.listing", requestId: "inbox-test", entries: [...entries] });
  return store;
}

function waitingEntry(promotesTo: string, overrides: Partial<CorpusInboxEntry> = {}): CorpusInboxEntry {
  return {
    stagedRelativePath: `_inbox/${promotesTo}`,
    promotesTo,
    title: "Choice to approve",
    op: "create",
    source: null,
    stagedAt: null,
    updatesPath: null,
    baseSha256: null,
    proposedTopics: [],
    proposedStatus: null,
    clearProposedStatus: false,
    modifiedAt: readAt,
    bytes: 40,
    contentSha256: "sha",
    diff: null,
    stagedBody: "Text that waits.",
    stagedBodyTruncated: false,
    ...overrides,
  };
}

function prepareRead(path: string, content: string | null): (store: CorpusStateStoreType) => void {
  return (store) => {
    store.beginDocument("read-linked", nodeId, path);
    if (content === null) {
      store.receive({ type: "error", requestId: "read-linked", code: "not-found", message: "Not found" });
      return;
    }
    store.receive({
      type: "corpus.document", requestId: "read-linked", relativePath: path, content,
      source: "host-folder", readAt,
    });
  };
}

function renderBrowser(
  entries: readonly CorpusListingFixture[],
  linked?: {
    readonly path: string;
    readonly prepare?: (store: CorpusStateStoreType) => void;
    readonly waiting?: readonly CorpusInboxEntry[];
  },
): string {
  const store = new CorpusStateStore();
  const listingRequestId = "listing-test";
  store.beginListing(listingRequestId, nodeId);
  store.receiveListing({
    type: "corpus.listing",
    requestId: listingRequestId,
    documents: [...entries],
    truncated: false,
    source: "host-folder",
    readAt,
  });
  linked?.prepare?.(store);
  const inboxTransport: CorpusInboxTransport = {
    ...inboxModule.createOfflineInboxTransport(),
    store: listedInbox(linked?.waiting ?? []),
  };
  const transport: CorpusTransportContextValue = {
    store,
    hostNodeId: nodeId,
    ready: true,
    requestStatus: () => null,
    requestListing: () => null,
    readDocument: () => null,
  };
  return renderToStaticMarkup(createElement(CorpusProvider, {
    value: transport,
    children: createElement(inboxModule.CorpusInboxProvider, { value: inboxTransport, children: createElement(CorpusStoreProvider, {
      children: createElement(NavStoreProvider, {
        store: createNavStore(),
        children: createElement(ShellProvider, {
          ...(linked === undefined ? {} : { initialPath: linked.path }),
          children: createElement(AidbView, {}),
        }),
      }),
    }) }),
  }));
}

void test("the ported browser renders the listing as desktop document rows", () => {
  const markup = renderBrowser(listing);
  assert.match(markup, /Architecture guide/u);
  assert.match(markup, /Launch plan/u);
  // The desktop row shows the basename in its label and the parent directory beside
  // the title; it never prints the full relative path the rewritten subset showed.
  assert.match(markup, /aria-label="Read architecture\.md"/u);
});

interface ReaderHarness {
  readonly mountCorpusReader: (container: Element, path: string, content: string) => void;
}

async function withOpenDocument(width: number, run: (page: Page) => Promise<void>): Promise<void> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage({ viewport: { width, height: 800 } });
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`);
    await page.evaluate(async (origin) => {
      const harness = await import(`${origin}/corpus-reader-browser-harness.js`) as unknown as ReaderHarness;
      harness.mountCorpusReader(document.body.appendChild(document.createElement("div")), "docs/open.md", "Open text.");
    }, sharedWebTestServerUrl());
    await page.getByText("Open text.").waitFor();
    await run(page);
  } finally {
    await browser.close();
  }
}

void test("at phone width an open document has no list beside it", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  await withOpenDocument(390, async (page) => {
    const list = page.getByLabel("Docs minimap");
    const handle = page.getByRole("separator", { name: "Resize document minimap" });
    assert.equal(await list.count() + await handle.count(), 0);
    await page.setViewportSize({ width: 640, height: 800 });
    await list.waitFor();
    await handle.waitFor();
  });
});

void test("a visit at phone width keeps the chosen list width", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  await withOpenDocument(1440, async (page) => {
    const handle = page.getByRole("separator", { name: "Resize document minimap" });
    const initial = await handle.getAttribute("aria-valuenow");
    await handle.press("ArrowRight");
    const chosen = await handle.getAttribute("aria-valuenow");
    assert.notEqual(chosen, initial);
    await page.setViewportSize({ width: 390, height: 800 });
    await handle.waitFor({ state: "detached" });
    await page.setViewportSize({ width: 1440, height: 800 });
    await handle.waitFor();
    assert.equal(await handle.getAttribute("aria-valuenow"), chosen);
  });
});

const waitingPath = "notes/new-choice.md";
const machine = { nodeId, known: true };
const notFound = { kind: "error", code: "not-found", message: "Not found" } as const;

void test("a linked live document that is not in the listing shows its text", () => {
  const markup = renderBrowser(listing, {
    path: "notes/written-later.md",
    prepare: prepareRead("notes/written-later.md", "Text written after the listing."),
  });
  assert.match(markup, /Text written after the listing\./u);
  assert.doesNotMatch(markup, /Waiting for approval/u);
});

void test("a linked waiting document shows its text, marked, and stays out of the list counts", () => {
  const markup = renderBrowser(listing, {
    path: waitingPath,
    prepare: prepareRead(waitingPath, null),
    waiting: [waitingEntry(waitingPath, { stagedBodyTruncated: true })],
  });
  assert.match(markup, /Text that waits\./u);
  assert.match(markup, /Waiting for approval/u);
  assert.match(markup, /Showing only the start of this document\./u);
  assert.match(markup, />2 of 2</u);
});

void test("a live document wins over a waiting one with the same address", () => {
  const waiting = [waitingEntry("docs/architecture.md", { op: "update" })];
  const listed = renderBrowser(listing, {
    path: "docs/architecture.md",
    prepare: prepareRead("docs/architecture.md", null),
    waiting,
  });
  assert.doesNotMatch(listed, /Text that waits|Waiting for approval/u);
  const unlisted = resolveLinkedDocument(
    waitingPath,
    {
      kind: "document",
      document: {
        type: "corpus.document", requestId: "read", relativePath: waitingPath, content: "Live text.",
        source: "host-folder", readAt,
      },
    },
    listedInbox([waitingEntry(waitingPath)]).getSnapshot(),
    machine,
  );
  assert.equal(unlisted.kind === "shown" && unlisted.body, "Live text.");
});

void test("a link says Not found only after the live folder and the waiting documents both answered", () => {
  const asking = new inboxModule.CorpusInboxStore();
  asking.beginListing("inbox-asking", nodeId);
  const answered = listedInbox([waitingEntry("_topics/new-topic.md", { op: "create-topic" })]).getSnapshot();
  const text = (path: string, live: Parameters<typeof resolveLinkedDocument>[1], inbox = answered): string | null => {
    const view = resolveLinkedDocument(path, live, inbox, machine);
    return view.kind === "message" ? view.text : null;
  };
  assert.equal(text(waitingPath, undefined), "Opening new-choice");
  assert.equal(text(waitingPath, { kind: "pending", requestId: "read" }), "Opening new-choice");
  assert.equal(text(waitingPath, notFound, asking.getSnapshot()), "Opening new-choice");
  assert.equal(text(waitingPath, notFound), "Not found: new-choice");
  const topic = resolveLinkedDocument("_topics/new-topic.md", notFound, answered, machine);
  assert.equal(topic.kind === "shown" && topic.waiting, true);
});

void test("a link that could not be read or looked for is not called missing", () => {
  const listed = listedInbox([waitingEntry(waitingPath, { stagedBody: null })]).getSnapshot();
  const refused = new inboxModule.CorpusInboxStore();
  refused.beginListing("inbox-refused", nodeId);
  refused.receive({ type: "error", requestId: "inbox-refused", code: "operator-session-required", message: "no" });
  const empty = listedInbox([]).getSnapshot();
  const unreadable = { kind: "error", code: "internal", message: "broken" } as const;
  const cases = [
    [unreadable, empty, machine],
    [{ kind: "unknown", message: "lost" }, empty, machine],
    [notFound, listed, machine],
    [notFound, refused.getSnapshot(), machine],
    [notFound, empty, { nodeId: undefined, known: true }],
  ] as const;
  for (const [live, inbox, inboxMachine] of cases) {
    const view = resolveLinkedDocument(waitingPath, live, inbox, inboxMachine);
    assert.equal(view.kind === "message" && view.text, "Couldn't open new-choice");
  }
});

interface HarnessRoute {
  addChildren(children: readonly HarnessRoute[]): HarnessRoute;
}

interface PageHarness extends LinkedHarness {
  readonly QueryClient: new () => unknown;
  readonly QueryClientProvider: unknown;
  readonly FleetSourceProvider: unknown;
  readonly LiveFleetSource: new () => { receive(message: unknown): void };
  readonly CorpusPage: unknown;
  readonly CorpusSessionProvider: unknown;
  readonly Outlet: unknown;
  readonly RouterProvider: unknown;
  readonly createMemoryHistory: (options: { initialEntries: string[] }) => unknown;
  readonly createRootRoute: () => HarnessRoute;
  readonly createRoute: (options: Record<string, unknown>) => HarnessRoute;
  readonly createRouter: (options: { routeTree: HarnessRoute; history: unknown }) => { load(): Promise<void> };
}

interface LinkedHarness {
  readonly act: (callback: () => void) => void;
  readonly createElement: (type: unknown, props: unknown, ...children: unknown[]) => unknown;
  readonly createRoot: (container: Element) => { render(element: unknown): void };
  readonly CorpusProvider: unknown;
  readonly CorpusInboxProvider: unknown;
  readonly CorpusStateStore: new () => CorpusStateStoreType;
  readonly CorpusInboxStore: new () => CorpusInboxStoreType;
  readonly useLinkedDocument: typeof LinkedDocumentModule.useLinkedDocument;
}

void test("an unreachable host connector is named above the open document, which stays mounted", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`);
    const seen = await page.evaluate(async ({ origin, feed }) => {
      const harness = await import(`${origin}/linked-document-browser-harness.js`) as unknown as PageHarness;
      const path = "notes/written-later.md";
      const store = new harness.CorpusStateStore();
      store.beginListing("listing", "node-a");
      store.receiveListing({ type: "corpus.listing", requestId: "listing", documents: [], truncated: false, source: "host-folder", readAt: new Date().toISOString() });
      const transport = {
        store, hostNodeId: "node-a", ready: true, requestStatus: () => null, requestListing: () => null,
        readDocument: (node: string, relativePath: string) => {
          store.beginDocument("read", node, relativePath);
          return "read";
        },
      };
      const source = new harness.LiveFleetSource();
      const root = harness.createRootRoute();
      const session = harness.createRoute({
        getParentRoute: () => root, id: "_authenticated",
        component: () => harness.createElement(harness.CorpusSessionProvider, null, harness.createElement(harness.Outlet, null)),
      });
      const corpus = harness.createRoute({ getParentRoute: () => session, path: "/corpus", component: harness.CorpusPage, validateSearch: (search: unknown) => search });
      const router = harness.createRouter({
        routeTree: root.addChildren([session.addChildren([corpus])]),
        history: harness.createMemoryHistory({ initialEntries: [`/corpus?relativePath=${encodeURIComponent(path)}`] }),
      });
      await router.load();
      const container = document.createElement("div");
      harness.act(() => harness.createRoot(container).render(harness.createElement(harness.QueryClientProvider, { client: new harness.QueryClient() },
        harness.createElement(harness.FleetSourceProvider, { source },
          harness.createElement(harness.CorpusProvider, { value: transport }, harness.createElement(harness.RouterProvider, { router }))))));
      harness.act(() => {
        store.receive({ type: "corpus.document", requestId: "read", relativePath: path, content: "Live text.", source: "host-folder", readAt: new Date().toISOString() });
      });
      const reader = (): Element | null => container.querySelector('[data-walk="corpus-reader-content"]');
      const before = reader();
      const connector = (state: string | null): void => harness.act(() => {
        source.receive({ ...feed, corpusHost: state === null ? null : { nodeId: "node-a", state } });
      });
      const look = () => {
        const line = [...container.querySelectorAll('[role="status"]')].find((node) => node.textContent === "host-unreachable · node-a");
        const now = reader();
        return {
          sameReader: before !== null && now === before,
          line: line === undefined ? "none" : now !== null && line.compareDocumentPosition(now) === Node.DOCUMENT_POSITION_FOLLOWING ? "above" : "instead",
        };
      };
      connector("host-unreachable");
      const gone = look();
      connector(null);
      return [gone, look()];
    }, { origin: sharedWebTestServerUrl(), feed: corpusScriptedFeedStatus("member", false) });
    assert.deepEqual(seen, [{ sameReader: true, line: "above" }, { sameReader: true, line: "none" }]);
  } finally {
    await browser.close();
  }
});

/** One step of a link's life, as the stores see it; each yields "<requests sent>: <reader text>". */
type LinkedStep =
  | "open" | "close" | "not-found" | "live-document" | "live-failed" | "live-forbidden" | "listed" | "listed-changed" | "listed-empty"
  | "list-refused" | "list-forbidden" | "list-lost" | "drop" | "sign-out" | "machine-gone" | "machine-back";

async function runLinked(scripts: readonly (readonly LinkedStep[])[]): Promise<string[][]> {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`);
    return await page.evaluate(async ({ origin, entry, all }) => {
      const harness = await import(`${origin}/linked-document-browser-harness.js`) as unknown as LinkedHarness;
      return all.map((script) => {
        const store = new harness.CorpusStateStore();
        const inboxStore = new harness.CorpusInboxStore();
        const sent: string[] = [];
        let readId = "";
        let inboxId = "";
        let count = 0;
        const transport = {
          store, hostNodeId: "node-a", ready: true, requestStatus: () => null,
          readDocument: (node: string, path: string) => {
            sent.push("read");
            readId = `read-${String(count += 1)}`;
            store.beginDocument(readId, node, path);
            return readId;
          },
        };
        const inbox = {
          store: inboxStore, ready: true,
          requestInbox: (node: string) => {
            sent.push("inbox");
            inboxId = `inbox-${String(count += 1)}`;
            inboxStore.beginListing(inboxId, node);
            return inboxId;
          },
        };
        const container = document.createElement("div");
        const root = harness.createRoot(container);
        let path: string | null = null;
        let machine: { nodeId: string | undefined; known: boolean } = { nodeId: "node-a", known: true };
        const Probe = (props: { path: string | null; machine: typeof machine }): unknown => {
          const view = harness.useLinkedDocument(props.path, true, props.machine);
          return view?.kind === "shown" ? view.body : view?.text;
        };
        const render = (): void => root.render(harness.createElement(harness.CorpusProvider, { value: transport },
          harness.createElement(harness.CorpusInboxProvider, { value: inbox }, harness.createElement(Probe, { path, machine }))));
        const readError = (code: string): void => {
          store.receive({ type: "error", requestId: readId, code: code as "not-found", message: "no" });
        };
        const listed = (entries: (typeof entry)[]): void => {
          inboxStore.receive({ type: "corpus.inbox.listing", requestId: inboxId, entries });
        };
        const refused = (code: string): void => {
          inboxStore.receive({ type: "error", requestId: inboxId, code: code as "not-found", message: "no" });
        };
        const changes: Record<LinkedStep, () => void> = {
          open: () => { path = entry.promotesTo; render(); },
          close: () => { path = null; render(); },
          "not-found": () => readError("not-found"),
          "live-document": () => {
            store.receive({
              type: "corpus.document", requestId: readId, relativePath: entry.promotesTo, content: "Live text.",
              source: "host-folder", readAt: entry.modifiedAt ?? "",
            });
          },
          "live-failed": () => readError("internal"),
          "live-forbidden": () => readError("operator-session-required"),
          listed: () => listed([entry]),
          "listed-changed": () => listed([{ ...entry, stagedBody: "Changed text." }]),
          "listed-empty": () => listed([]),
          "list-refused": () => refused("machine-not-connected"),
          "list-forbidden": () => refused("operator-session-required"),
          "list-lost": () => inboxStore.markRequestUnknown(inboxId, "lost"),
          drop: () => store.invalidate(),
          "sign-out": () => store.clear(),
          "machine-gone": () => { machine = { nodeId: undefined, known: true }; render(); },
          "machine-back": () => { machine = { nodeId: "node-a", known: true }; render(); },
        };
        return script.map((step) => {
          harness.act(changes[step]);
          return `${sent.splice(0).join("+")}: ${container.textContent ?? ""}`;
        });
      });
    }, { origin: sharedWebTestServerUrl(), entry: waitingEntry(waitingPath), all: scripts });
  } finally {
    await browser.close();
  }
}

/** Runs each named script and compares every script's steps at once, so a failure names the script. */
async function assertLinked(table: Readonly<Record<string, readonly (readonly [LinkedStep, string])[]>>): Promise<void> {
  const rows = Object.values(table);
  const seen = await runLinked(rows.map((row) => row.map(([step]) => step)));
  const named = (values: string[][]) => Object.fromEntries(Object.keys(table).map((name, index) => [name, values[index]]));
  assert.deepEqual(named(seen), named(rows.map((row) => row.map(([, expected]) => expected))));
}

const text = ": Text that waits.";
const opened = [["open", "read: Opening new-choice"], ["not-found", "inbox: Opening new-choice"], ["listed", text]] as const;
const reread = [["drop", "read: Text that waits."], ["not-found", "inbox: Text that waits."]] as const;

void test("an open link asks for each answer it lacks, once, and keeps its text while asking", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  await assertLinked({
    "a reconnect, then a second visit": [
      ...opened, ...reread, ["listed", text],
      ["close", ": "], ["open", "read: Text that waits."], ["not-found", "inbox: Text that waits."],
    ],
  });
});

void test("an open link's text is replaced only by an answer about the document", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  await assertLinked({
    "the machine goes and comes back": [
      ...opened, ["machine-gone", text], ["drop", "read: Text that waits."], ["not-found", text],
      ["machine-back", "read: Text that waits."], ["not-found", "inbox: Text that waits."], ["listed", text],
    ],
    "approved while the machine was gone": [
      ...opened, ["machine-gone", text], ["machine-back", "read: Text that waits."], ["live-document", ": Live text."],
    ],
    "removed while the machine was gone": [
      ...opened, ["machine-gone", text], ["machine-back", "read: Text that waits."],
      ["not-found", "inbox: Text that waits."], ["listed-empty", ": Not found: new-choice"],
    ],
    "the list is refused": [...opened, ...reread, ["list-refused", text]],
    "the list is lost": [...opened, ...reread, ["list-lost", text]],
    "the live read fails": [...opened, ["drop", "read: Text that waits."], ["live-failed", text]],
    "the document was removed, and stays removed": [
      ...opened, ...reread, ["listed-empty", ": Not found: new-choice"], ["drop", "read: Opening new-choice"],
    ],
    "the text changed": [...opened, ...reread, ["listed-changed", ": Changed text."]],
    "the list may no longer be read": [...opened, ...reread, ["list-forbidden", ": Couldn't open new-choice"]],
    "the live read may no longer be made": [
      ...opened, ["drop", "read: Text that waits."], ["live-forbidden", ": Couldn't open new-choice"],
    ],
    "a sign-out": [...opened, ["sign-out", "read: Opening new-choice"]],
  });
});

void test("a link that could not be looked for asks again when the machine comes back", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  await assertLinked({
    "no machine at the first opening": [
      ["machine-gone", ": "], ["open", "read: Opening new-choice"], ["not-found", ": Couldn't open new-choice"],
      ["machine-back", "read: Opening new-choice"], ["not-found", "inbox: Opening new-choice"], ["listed", text],
    ],
    "the machine refused on its way out": [
      ["open", "read: Opening new-choice"], ["not-found", "inbox: Opening new-choice"],
      ["list-refused", ": Couldn't open new-choice"], ["machine-gone", ": Couldn't open new-choice"],
      ["machine-back", "read: Opening new-choice"], ["not-found", "inbox: Opening new-choice"], ["listed", text],
    ],
  });
});

async function startPolicyTestServer(handler: RequestListener) {
  const server = createServer(handler).listen(0, "127.0.0.1");
  await once(server, "listening");
  return { server, origin: `http://127.0.0.1:${listeningPort(server)}`, close: () => closeStaticServer(server) };
}

declare global {
  interface Window {
    policyViolations?: string[];
  }
}

async function recordPolicyViolations(page: Page): Promise<void> {
  await page.addInitScript(() => {
    const violations: string[] = [];
    window.policyViolations = violations;
    document.addEventListener("securitypolicyviolation", (event) => {
      violations.push(`${event.effectiveDirective} ${event.blockedURI}`);
    });
  });
}

async function readPolicyViolations(page: Page): Promise<string[]> {
  return page.evaluate(() => new Promise<string[]>((resolve, reject) => {
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (window.policyViolations === undefined) {
        reject(new Error("CSP violation listener was not installed"));
      } else {
        resolve(window.policyViolations);
      }
    }));
  }));
}

void test("the policy blocks an external image and script", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const requests: string[] = [];
  const external = await startPolicyTestServer((request, response) => {
    requests.push(request.url ?? "");
    if (request.url === "/marker.js") {
      response.writeHead(200, { "content-type": "text/javascript" });
      response.end('document.documentElement.dataset.scriptMarker = "ran";');
    } else {
      response.writeHead(200, { "content-type": "image/png" });
      response.end(Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==", "base64"));
    }
  });
  context.after(external.close);
  const document = await startPolicyTestServer((request, response) => {
    response.setHeader("content-type", "text/html; charset=utf-8");
    if (request.url === "/enforce") response.setHeader("content-security-policy", WEB_CONTENT_SECURITY_POLICY);
    response.end(`<!doctype html><img src="${external.origin}/pixel.png"><script src="${external.origin}/marker.js"></script>`);
  });
  context.after(document.close);
  const page = await browser.newPage();
  await recordPolicyViolations(page);
  await page.goto(document.origin + "/control");
  assert.deepEqual([...requests].sort(), ["/marker.js", "/pixel.png"]);
  assert.equal(await page.locator("html").getAttribute("data-script-marker"), "ran");
  assert.equal(await page.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth), 1);

  requests.length = 0;
  await page.goto(document.origin + "/enforce");
  assert.deepEqual(requests, []);
  assert.equal(await page.locator("html").getAttribute("data-script-marker"), null);
  assert.equal(await page.locator("img").evaluate((element: HTMLImageElement) => element.naturalWidth), 0);
  assert.deepEqual((await readPolicyViolations(page)).sort(), [
    `img-src ${external.origin}/pixel.png`,
    `script-src-elem ${external.origin}/marker.js`,
  ]);
});

void test("the app theme, chart, terminal and code work under the policy", { timeout: WEB_TEST_HANG_CEILING_MS }, async (context) => {
  const dist = fileURLToPath(new URL("../dist/", import.meta.url));
  const built = await startPolicyTestServer((request, response) => {
    if (request.url === "/") response.setHeader("content-security-policy", WEB_CONTENT_SECURITY_POLICY);
    void serveStaticRequest(request, response, dist).catch((error: unknown) => response.destroy(
      error instanceof Error ? error : new Error(String(error)),
    ));
  });
  const socketPath = "/policy-socket";
  attachWebSocketProbe(built.server, socketPath);
  context.after(built.close);
  const browser = await chromium.launch();
  context.after(() => browser.close());
  const page = await browser.newPage({ colorScheme: "light" });
  await recordPolicyViolations(page);
  await page.addInitScript(() => localStorage.setItem("cairn.ui.theme", "dark"));

  const moduleRequest = "**/assets/index-*.js";
  await page.route(moduleRequest, (route) => route.abort());
  await page.goto(built.origin);
  const initializer = page.locator('head script[src="/theme-prepaint.js"]');
  assert.equal(await initializer.count(), 1);
  assert.equal(await initializer.getAttribute("type"), null);
  assert.equal(await initializer.getAttribute("async"), null);
  assert.equal(await initializer.getAttribute("defer"), null);
  assert.equal(await page.locator("script:not([src])").count(), 0);
  assert.equal(await page.locator("html").getAttribute("data-theme"), "dark");
  assert.equal(await page.locator('meta[name="theme-color"]').getAttribute("content"), "#131315");

  const systemPage = await browser.newPage({ colorScheme: "dark" });
  await recordPolicyViolations(systemPage);
  await systemPage.route(moduleRequest, (route) => route.abort());
  await systemPage.goto(built.origin);
  assert.equal(await systemPage.locator("html").getAttribute("data-theme"), null);
  assert.equal(await systemPage.locator('meta[name="theme-color"]').getAttribute("content"), "#131315");
  await systemPage.unroute(moduleRequest);
  await systemPage.reload();
  await systemPage.locator("#root > *").filter({ visible: true }).first().waitFor();
  const mermaidAsset = (await readdir(join(dist, "assets"))).find((name) => name.startsWith("mermaid.core-") && name.endsWith(".js"));
  assert.ok(mermaidAsset, "built Mermaid module");
  const elkResponse = systemPage.waitForResponse((response) =>
    new URL(response.url()).pathname.startsWith("/assets/elk-") && response.ok(),
  );
  const chartRendered = systemPage.evaluate(async (modulePath) => {
    const { default: mermaid } = await import(modulePath) as typeof import("mermaid");
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
    const { svg } = await mermaid.render("sample-chart", [
      "---", "config:", "  layout: elk", "---", "flowchart TD", "  First --> Second",
    ].join("\n"));
    const chart = document.body.appendChild(document.createElement("div"));
    chart.innerHTML = svg;
    return chart.querySelectorAll("svg .node").length;
  }, "/assets/" + mermaidAsset);
  const [, nodes] = await Promise.all([elkResponse, chartRendered]);
  assert.equal(nodes, 2);
  const socketOpened = await systemPage.evaluate((path) => new Promise<boolean>((resolve) => {
    const url = new URL(path, location.href);
    url.protocol = "ws:";
    const socket = new WebSocket(url);
    socket.addEventListener("open", () => resolve(true), { once: true });
    socket.addEventListener("error", () => resolve(false), { once: true });
  }), socketPath);
  const violations = await readPolicyViolations(systemPage);
  assert.ok(socketOpened, `Same-origin WebSocket did not open. CSP events: ${violations.join(", ")}`);
  assert.deepEqual(violations, []);

  const origin = sharedWebTestServerUrl();
  await page.route(origin + "/csp-compatibility", (route) => route.fulfill({
    contentType: "text/html",
    headers: { "content-security-policy": WEB_CONTENT_SECURITY_POLICY },
    body: "<!doctype html><title>Compatibility fixture</title>",
  }));
  await page.route(origin + "/@vite/client", async (route) => {
    const response = await route.fetch();
    const source = await response.text();
    // Keep Vite's stylesheet support without its dev-only hot reload socket.
    const connect = "transport.connect(createHMRHandler(handleMessage));";
    const body = source.replace(connect, "");
    assert.notEqual(body, source);
    await route.fulfill({ response, body });
  });
  await page.goto(origin + "/csp-compatibility");
  const browserValidation = fileURLToPath(import.meta.resolve("@cairn/contract/browser-validation"));
  await page.evaluate(async (path) => { await import(path); }, posix.join("/@fs/", browserValidation.replaceAll("\\", "/")));
  await page.evaluate(async (base) => {
    const reader = await import(base + "/corpus-reader-browser-harness.js") as ReaderHarness;
    reader.mountCorpusReader(document.body.appendChild(document.createElement("div")), "docs/sample.md",
      ["```ts", "const answer = 42;", "```"].join("\n"));

  }, origin);
  assert.equal((await page.locator("pre code.language-ts").innerText()).trimEnd(), "const answer = 42;");
  await page.evaluate(async (base) => {
    const react = await import(base + "/kill-confirmation-hook-harness.js") as {
      createElement: typeof createElement;
      createRoot: typeof import("react-dom/client").createRoot;
    };
    const terminal = await import(base + "/src/features/terminal/TerminalPane.stories.tsx") as {
      MeasuredTerminal: { render: ComponentType };
    };
    react.createRoot(document.body.appendChild(document.createElement("div"))).render(
      react.createElement(terminal.MeasuredTerminal.render),
    );
    const { default: DiagramCanvas } = await import(base + "/src/shared/diagram/DiagramCanvas.tsx") as
      typeof import("../src/shared/diagram/DiagramCanvas.tsx");
    const { layeredPreset } = await import(base + "/src/shared/diagram/model.ts") as
      typeof import("../src/shared/diagram/model.ts");
    const canvasHost = document.body.appendChild(document.createElement("div"));
    canvasHost.style.height = "400px";
    react.createRoot(canvasHost).render(react.createElement(DiagramCanvas, {
      label: "Sample layout",
      nodes: [
        { id: "start", label: "Start node", ariaLabel: "Start node" },
        { id: "end", label: "End node", ariaLabel: "End node" },
      ],
      edges: [{ id: "edge", source: "start", target: "end" }],
      preset: layeredPreset,
      onOpen: () => undefined,
    }));
  }, origin);
  const canvas = page.getByRole("group", { name: "Sample layout" });
  const start = canvas.getByText("Start node");
  const end = canvas.getByText("End node");
  await end.waitFor();
  const startBox = await start.boundingBox();
  const endBox = await end.boundingBox();
  assert.ok(startBox && endBox && endBox.x > startBox.x);
  const pane = page.locator("[data-terminal-shell][data-measured-columns]");
  await pane.locator(".xterm-rows").getByText("Sample terminal output").waitFor();
  await pane.waitFor();
  const columns = await pane.getAttribute("data-measured-columns");
  await pane.evaluate((element: HTMLElement) => { element.style.width = "900px"; });
  await pane.locator(`xpath=self::*[@data-measured-columns != '${columns}']`).waitFor();
  assert.deepEqual(await readPolicyViolations(page), []);
});
