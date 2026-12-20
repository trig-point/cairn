import assert from "node:assert/strict";
import test from "node:test";

import { NO_CORPUS_CONFIGURED_MESSAGE } from "@cairn/contract";
import { CorpusStateStore } from "../src/features/corpus/state.ts";

const SNAPSHOT_TIMESTAMP = "2026-09-16T18:00:00.000Z";
const ROOT_DOCUMENT = {
  relativePath: "guides/root.md",
  title: "Root",
  kind: "guide",
  modifiedAt: SNAPSHOT_TIMESTAMP,
};

type RequestedOperation = Readonly<{
  requestId: string;
  kind: "documents" | "prefixes";
  prefix: string;
  depth: number;
  cursor?: string;
  priority?: "initial-prefix" | "normal";
}>;

type ListingHarness = Readonly<{
  store: CorpusStateStore;
  requests: RequestedOperation[];
}>;

function createListingHarness(): ListingHarness {
  const store = new CorpusStateStore();
  const requests: RequestedOperation[] = [];
  let requestSequence = 0;
  store.configureListingRequests(
    (nodeId, prefix = "", depth = 0, cursor, priority) => {
      requestSequence += 1;
      const requestId = `documents-${String(requestSequence)}`;
      if (!store.beginListing(requestId, nodeId, prefix, depth, undefined, cursor)) return null;
      requests.push({
        requestId,
        kind: "documents",
        prefix,
        depth,
        ...(cursor === undefined ? {} : { cursor }),
        ...(priority === undefined ? {} : { priority }),
      });
      return requestId;
    },
    (nodeId, prefix = "", depth = 0, cursor, priority) => {
      requestSequence += 1;
      const requestId = `prefixes-${String(requestSequence)}`;
      if (!store.beginPrefixListing(requestId, nodeId, prefix, depth, undefined, cursor)) return null;
      requests.push({
        requestId,
        kind: "prefixes",
        prefix,
        depth,
        ...(cursor === undefined ? {} : { cursor }),
        ...(priority === undefined ? {} : { priority }),
      });
      return requestId;
    },
  );
  return { store, requests };
}

function receiveDocumentPage(
  store: CorpusStateStore,
  requestId: string,
  documents: readonly typeof ROOT_DOCUMENT[],
  nextCursor: string | null,
  options: Readonly<{
    prefix?: string;
    cursor?: string | undefined;
  }> = {},
): boolean {
  return store.receive({
    type: "corpus.listing",
    requestId,
    prefix: options.prefix ?? "",
    ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
    nextCursor,
    documents: [...documents],
    truncated: nextCursor !== null,
    source: "host-folder",
    readAt: SNAPSHOT_TIMESTAMP,
  });
}

function receivePrefixPage(
  store: CorpusStateStore,
  operation: RequestedOperation,
  options: Readonly<{
    nextCursor: string | null;
    directDocumentCount: number;
    prefixes: ReadonlyArray<Readonly<{
      relativePath: string;
      documentCount: number;
      countComplete: boolean;
    }>>;
    countsComplete: boolean;
  }>,
): boolean {
  return store.receive({
    type: "corpus.prefixListing",
    requestId: operation.requestId,
    prefix: operation.prefix,
    ...(operation.cursor === undefined ? {} : { cursor: operation.cursor }),
    nextCursor: options.nextCursor,
    directDocumentCount: options.directDocumentCount,
    prefixes: [...options.prefixes],
    truncated: !options.countsComplete,
    countsComplete: options.countsComplete,
    source: "host-folder",
    readAt: SNAPSHOT_TIMESTAMP,
  });
}

function takeRequest(
  requests: RequestedOperation[],
  kind: RequestedOperation["kind"],
  cursor?: string,
): RequestedOperation {
  const requestIndex = requests.findIndex((request) => request.kind === kind && request.cursor === cursor);
  assert.notEqual(requestIndex, -1, `missing ${kind} request for ${cursor ?? "root"}`);
  const [request] = requests.splice(requestIndex, 1);
  assert.ok(request !== undefined);
  return request;
}

void test("connection loss terminalizes all positions and ignores late replies", () => {
  const { store, requests } = createListingHarness();
  store.beginListing("root-disconnect", "node-a");
  assert.equal(receiveDocumentPage(store, "root-disconnect", [ROOT_DOCUMENT], "c1_late"), true);
  const prefixRequest = takeRequest(requests, "prefixes");
  const documentRequest = takeRequest(requests, "documents", "c1_late");
  store.markConnectionLost("socket closed during pagination");

  const listing = store.getListing("node-a");
  assert.equal(listing?.kind, "listing");
  if (listing?.kind !== "listing") return;
  assert.deepEqual(listing.entries.map((entry) => entry.relativePath), [ROOT_DOCUMENT.relativePath]);
  assert.equal(listing.phase, "terminal");
  assert.equal(listing.documentCoverage, "unavailable");
  assert.equal(listing.directoryCounts, "unavailable");
  assert.match(listing.note ?? "", /socket closed during pagination/u);
  assert.doesNotMatch(listing.note ?? "", /listing loading/u);
  assert.equal(receiveDocumentPage(
    store,
    documentRequest.requestId,
    [{ ...ROOT_DOCUMENT, relativePath: "late.md" }],
    null,
    { cursor: documentRequest.cursor },
  ), false);
  assert.equal(receivePrefixPage(store, prefixRequest, {
    nextCursor: null,
    directDocumentCount: 1,
    prefixes: [],
    countsComplete: true,
  }), false);
});

void test("root failure is an explicit terminal result and cleanup is idempotent", () => {
  const store = new CorpusStateStore();
  store.beginListing("root-failure", "node-a");
  assert.equal(store.receive({
    type: "error",
    requestId: "root-failure",
    code: "corpus-unavailable",
    message: "root listing failed",
  }), true);
  store.cancelListingWork("suppressed close");
  store.cancelListingWork("disposed");
  const listing = store.getListing("node-a");
  assert.equal(listing?.kind, "listing");
  if (listing?.kind !== "listing") return;
  assert.equal(listing.phase, "terminal");
  assert.equal(listing.documentCoverage, "unavailable");
  assert.equal(listing.directoryCounts, "unavailable");
  assert.deepEqual(listing.reasons, ["root listing failed"]);
  assert.match(listing.note ?? "", /root listing failed/u);
  assert.doesNotMatch(listing.note ?? "", /listing loading/u);
});

void test("corpus store correlates status and document responses independently", () => {
  const store = new CorpusStateStore();
  store.beginStatus("status-1", "node-a");
  store.beginDocument("read-1", "node-a", "docs/readme.md");
  assert.equal(store.receive({
    type: "corpus.state",
    requestId: "status-1",
    source: "host-folder",
    readAt: "2026-11-12T16:00:00.000Z",
  }), true);
  assert.equal(store.receive({
    type: "corpus.document",
    requestId: "read-1",
    relativePath: "docs/readme.md",
    content: "read from the moved corpus",
    source: "host-folder",
    readAt: "2026-11-12T16:00:00.000Z",
  }), true);
  assert.equal(store.getStatus("node-a")?.kind, "state");
  assert.equal(store.getDocument("node-a", "docs/readme.md")?.kind, "document");
});

void test("corpus errors remain explicit and do not become empty documents", () => {
  const store = new CorpusStateStore();
  store.beginDocument("read-2", "node-a", "docs/missing.md");
  assert.equal(store.receive({
    type: "error",
    requestId: "read-2",
    code: "corpus-unavailable",
    message: "current snapshot is unavailable",
  }), true);
  assert.deepEqual(store.getDocument("node-a", "docs/missing.md"), {
    kind: "error",
    code: "corpus-unavailable",
    message: "current snapshot is unavailable",
  });
});

void test("connection loss makes pending status and document outcomes unknown", () => {
  const store = new CorpusStateStore();
  store.beginStatus("status-3", "node-a");
  store.beginDocument("read-3", "node-a", "docs/readme.md");
  store.markConnectionLost("socket closed before the corpus reply");
  assert.deepEqual(store.getStatus("node-a"), {
    kind: "unknown",
    message: "socket closed before the corpus reply",
  });
  assert.deepEqual(store.getDocument("node-a", "docs/readme.md"), {
    kind: "unknown",
    message: "socket closed before the corpus reply",
  });
});

void test("a no-corpus answer to the root listing becomes the no-corpus state, not a failed listing", () => {
  const { store } = createListingHarness();
  store.beginListing("root-no-corpus", "node-a");
  assert.equal(store.receive({
    type: "error",
    requestId: "root-no-corpus",
    code: "no-corpus",
    message: NO_CORPUS_CONFIGURED_MESSAGE,
  }), true);
  assert.deepEqual(store.getListing("node-a"), { kind: "no-corpus", message: NO_CORPUS_CONFIGURED_MESSAGE });
});

void test("a discard drops every request whatever its state, and a reply for a discarded id is ignored", () => {
  const { store } = createListingHarness();
  store.beginStatus("status-pending", "node-a");
  store.beginDocument("read-pending", "node-a", "docs/readme.md");
  store.beginListing("root-pending", "node-a");
  store.beginStatus("status-lost", "node-b");
  store.markConnectionLost("socket closed before the corpus reply");
  store.beginStatus("status-pending", "node-a");
  store.clear();
  for (const requestId of ["status-pending", "read-pending", "root-pending", "status-lost"]) {
    assert.equal(
      store.receive({ type: "error", requestId, code: "no-corpus", message: NO_CORPUS_CONFIGURED_MESSAGE }),
      false,
      requestId,
    );
  }
  assert.equal(store.getStatus("node-a"), undefined);
  assert.equal(store.getStatus("node-b"), undefined);
  assert.equal(store.getDocument("node-a", "docs/readme.md"), undefined);
  assert.equal(store.getListing("node-a"), undefined);
});

void test("an advertiser's first appearance keeps what this connection asked of it, and discards anything else", () => {
  const { store } = createListingHarness();
  store.beginStatus("status-host", "node-a");
  store.prepareListing("root-host", "node-a");
  store.beginListing("root-host", "node-a", "", 0, "root-host");
  store.observeInboxAdvertiser("node-a", true);
  assert.equal(store.invalidations, 0, "requests in flight to the advertiser are not asked again");
  assert.equal(store.isListingGenerationCurrent("node-a", "root-host"), true);
  assert.deepEqual(store.getStatus("node-a"), { kind: "pending", requestId: "status-host" });

  store.markConnectionLost();
  store.acknowledgeHost("node-a");
  assert.equal(store.invalidations, 1);
  store.prepareListing("root-again", "node-a");
  store.beginListing("root-again", "node-a", "", 0, "root-again");
  assert.equal(receiveDocumentPage(store, "root-again", [ROOT_DOCUMENT], null), true);
  store.observeInboxAdvertiser("node-a", true);
  assert.equal(store.invalidations, 1, "a listing this connection received from the advertiser stays");
  assert.equal(store.getListing("node-a")?.kind, "listing");

  store.beginStatus("status-other", "node-b");
  store.observeInboxAdvertiser("node-c", true);
  assert.equal(store.invalidations, 2, "another machine's appearance discards");
  assert.equal(store.getStatus("node-b"), undefined);

  store.beginStatus("status-lost", "node-a");
  store.markConnectionLost();
  store.observeInboxAdvertiser("node-a", true);
  assert.equal(store.invalidations, 3, "answers from a dropped connection are discarded");

  store.acknowledgeHost("node-a");
  store.beginStatus("status-none", "node-a");
  assert.equal(store.receive({ type: "error", requestId: "status-none", code: "no-corpus", message: NO_CORPUS_CONFIGURED_MESSAGE }), true);
  store.observeInboxAdvertiser("node-a", false);
  const beforeNoCorpus: number = store.invalidations;
  store.observeInboxAdvertiser("node-a", true);
  assert.equal(store.invalidations, beforeNoCorpus + 1, "a no-corpus answer is discarded");
  assert.equal(store.getStatus("node-a"), undefined);
});

void test("a revalidation keeps a listing with rows on screen, marked loading, until the new answer replaces it", () => {
  const { store } = createListingHarness();
  store.beginListing("root-first", "node-a");
  assert.equal(receiveDocumentPage(store, "root-first", [ROOT_DOCUMENT], null), true);
  store.invalidate("node-a");
  const kept = store.getListing("node-a");
  assert.equal(kept?.kind, "listing");
  assert.deepEqual(kept?.kind === "listing" ? kept.entries.map((entry) => entry.relativePath) : [], [ROOT_DOCUMENT.relativePath]);
  assert.match(kept?.kind === "listing" ? kept.note ?? "" : "", /listing loading/u);
  assert.equal(store.hasListingRequest("node-a"), false, "nothing has asked again yet, so the page must");
  store.prepareListing("root-second", "node-a");
  store.beginListing("root-second", "node-a", "", 0, "root-second");
  assert.equal(store.getListing("node-a")?.kind, "listing", "the kept rows stay while the re-ask is pending");
  assert.equal(store.receive({ type: "error", requestId: "root-second", code: "no-corpus", message: NO_CORPUS_CONFIGURED_MESSAGE }), true);
  assert.deepEqual(store.getListing("node-a"), { kind: "no-corpus", message: NO_CORPUS_CONFIGURED_MESSAGE });
  store.invalidate("node-a");
  assert.equal(store.getListing("node-a"), undefined, "a no-corpus answer leaves nothing to keep");
});

void test("a hello from the same host invalidates, and a hello naming no node or another host clears", () => {
  const { store } = createListingHarness();
  store.acknowledgeHost("node-a");
  store.beginListing("root-first", "node-a");
  receiveDocumentPage(store, "root-first", [ROOT_DOCUMENT], null);
  store.acknowledgeHost("node-a");
  assert.deepEqual([store.invalidations, store.clears], [2, 0]);
  assert.equal(store.getListing("node-a")?.kind, "listing", "the same host keeps its rows");
  store.acknowledgeHost(undefined);
  assert.deepEqual([store.invalidations, store.clears], [2, 1]);
  assert.equal(store.getListing("node-a"), undefined, "a hello with no node keeps nothing");
  store.acknowledgeHost("node-a");
  store.beginListing("root-second", "node-a");
  receiveDocumentPage(store, "root-second", [ROOT_DOCUMENT], null);
  store.acknowledgeHost("node-b");
  assert.equal(store.clears, 2);
  assert.equal(store.getListing("node-a"), undefined, "another host keeps none of the previous host's rows");
});

void test("a document read answered no-corpus drops the node's kept rows and shows no-corpus", () => {
  const { store } = createListingHarness();
  store.beginListing("root-first", "node-a");
  receiveDocumentPage(store, "root-first", [ROOT_DOCUMENT], null);
  store.invalidate("node-a");
  store.beginDocument("read-1", "node-a", ROOT_DOCUMENT.relativePath);
  assert.equal(store.receive({ type: "error", requestId: "read-1", code: "no-corpus", message: NO_CORPUS_CONFIGURED_MESSAGE }), true);
  assert.deepEqual(store.getListing("node-a"), { kind: "no-corpus", message: NO_CORPUS_CONFIGURED_MESSAGE });
});

void test("a failed root re-ask keeps the rows, marked as a failed re-read and never complete", () => {
  const { store } = createListingHarness();
  store.beginListing("root-first", "node-a");
  receiveDocumentPage(store, "root-first", [ROOT_DOCUMENT], null);
  store.invalidate("node-a");
  store.prepareListing("root-second", "node-a");
  store.beginListing("root-second", "node-a", "", 0, "root-second");
  assert.equal(store.receive({
    type: "error",
    requestId: "root-second",
    code: "corpus-unavailable",
    message: "the snapshot pointer is missing",
  }), true);
  const listing = store.getListing("node-a");
  assert.equal(listing?.kind, "listing");
  if (listing?.kind !== "listing") return;
  assert.deepEqual(listing.entries.map((entry) => entry.relativePath), [ROOT_DOCUMENT.relativePath]);
  assert.match(listing.refreshFailed ?? "", /snapshot pointer is missing/u);
  assert.equal(listing.truncated, true);
  assert.match(listing.note ?? "", /re-read failed/u);
});
