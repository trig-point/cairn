import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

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
  const listed = renderBrowser(listing, { path: "docs/architecture.md", waiting });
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
  const answered = listedInbox([waitingEntry("notes/new-topic.md", { op: "create-topic" })]).getSnapshot();
  const text = (path: string, live: Parameters<typeof resolveLinkedDocument>[1], inbox = answered): string | null => {
    const view = resolveLinkedDocument(path, live, inbox, machine);
    return view.kind === "message" ? view.text : null;
  };
  assert.equal(text(waitingPath, undefined), "Opening new-choice");
  assert.equal(text(waitingPath, { kind: "pending", requestId: "read" }), "Opening new-choice");
  assert.equal(text(waitingPath, notFound, asking.getSnapshot()), "Opening new-choice");
  assert.equal(text(waitingPath, notFound), "Not found: new-choice");
  assert.equal(text("notes/new-topic.md", notFound), "Not found: new-topic");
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
