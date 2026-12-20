import assert from "node:assert/strict";
import test, { before } from "node:test";
import { createElement, type ComponentType, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import type {
  CorpusStateStore as CorpusStateStoreType,
  CorpusTransportContextValue,
} from "../src/features/corpus/state.ts";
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

before(async function setupCorpusReaderModules() {
  const [aidbViewModule, navContextModule, shellContextModule, corpusStateModule, corpusAdapterStoreModule] = await loadWebSsrModules([
    "/src/features/corpus/aidb-view.tsx",
    "/src/features/corpus/adapters/nav-context.tsx",
    "/src/features/corpus/adapters/shell-context.tsx",
    "/src/features/corpus/state.ts",
    "/src/features/corpus/adapters/store.ts",
  ]) as [AidbViewModule, NavContextModule, ShellContextModule, CorpusStateModule, CorpusAdapterStoreModule];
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

function renderBrowser(entries: readonly CorpusListingFixture[]): string {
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
    children: createElement(CorpusStoreProvider, {
      children: createElement(NavStoreProvider, {
        store: createNavStore(),
        children: createElement(ShellProvider, {
          children: createElement(AidbView, {}),
        }),
      }),
    }),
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
