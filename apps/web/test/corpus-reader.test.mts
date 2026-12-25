import assert from "node:assert/strict";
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
import { WEB_TEST_HANG_CEILING_MS } from "./support/smoke-runtime.mts";
import { loadWebSsrModules } from "./support/load-web-ssr-modules.mts";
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

void test("an open link asks for each answer it lacks, once, and keeps its text while asking", { timeout: WEB_TEST_HANG_CEILING_MS }, async () => {
  const browser = await chromium.launch();
  try {
    const page = await browser.newPage();
    await page.route("**/src/main.tsx", (route) => route.fulfill({ status: 200, contentType: "text/javascript", body: "" }));
    await page.goto(`${sharedWebTestServerUrl()}/`);
    const steps = await page.evaluate(async ({ origin, entry }) => {
      const harness = await import(`${origin}/linked-document-browser-harness.js`) as unknown as LinkedHarness;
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
      const machine = { nodeId: "node-a", known: true };
      const Probe = ({ path }: { path: string | null }): unknown => {
        const view = harness.useLinkedDocument(path, true, machine);
        return view?.kind === "shown" ? view.body : view?.text;
      };
      const seen: string[] = [];
      const step = (change: () => void): void => {
        harness.act(change);
        seen.push(`${sent.splice(0).join("+")}: ${container.textContent ?? ""}`);
      };
      const notFound = (): void => {
        store.receive({ type: "error", requestId: readId, code: "not-found", message: "no" });
      };
      const listed = (): void => {
        inboxStore.receive({ type: "corpus.inbox.listing", requestId: inboxId, entries: [entry] });
      };
      const root = harness.createRoot(container);
      const open = (path: string | null) => (): void => root.render(harness.createElement(harness.CorpusProvider, { value: transport },
        harness.createElement(harness.CorpusInboxProvider, { value: inbox }, harness.createElement(Probe, { path }))));
      step(open(entry.promotesTo));
      step(notFound);
      step(listed);
      step(() => store.invalidate());
      step(notFound);
      step(listed);
      step(open(null));
      step(open(entry.promotesTo));
      step(notFound);
      return seen;
    }, { origin: sharedWebTestServerUrl(), entry: waitingEntry(waitingPath) });
    assert.deepEqual(steps, [
      "read: Opening new-choice",
      "inbox: Opening new-choice",
      ": Text that waits.",
      "read: Text that waits.",
      "inbox: Text that waits.",
      ": Text that waits.",
      ": ",
      "read: Text that waits.",
      "inbox: Text that waits.",
    ]);
  } finally {
    await browser.close();
  }
});
