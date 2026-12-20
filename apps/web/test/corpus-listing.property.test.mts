import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";

import type { CorpusListingMessage, ServerMessage } from "@cairn/contract";
import {
  CorpusListingTransportCoordinator,
  type CorpusListingTransportIntent,
} from "../src/features/corpus/listing-transport.ts";
import { CorpusStateStore } from "../src/features/corpus/state.ts";

const readAt = "2026-09-16T18:00:00.000Z";
const rootDocument = {
  relativePath: "shared.md",
  title: "Shared",
  kind: "guide",
  modifiedAt: "2026-09-16T18:00:00.000Z",
};



type WireRequest = Readonly<{
  type: "corpus.list" | "corpus.prefixes";
  requestId: string;
  nodeId: string;
  prefix?: string;
  cursor?: string;
  limit: number;
}>;

type TraceOutcome =
  | "complete"
  | "document-failure"
  | "count-failure"
  | "snapshot-change"
  | "disconnect"
  | "cancellation"
  | "host-change";

type CursorChainPlan = Readonly<{
  pageSizes: readonly number[];
  countPageCount: number;
  refreshCount: number;
}>;

const traceOutcomes: readonly TraceOutcome[] = [
  "complete",
  "document-failure",
  "count-failure",
  "snapshot-change",
  "disconnect",
  "cancellation",
  "host-change",
];

const cursorChainPlanArbitrary: fc.Arbitrary<CursorChainPlan> = fc.record({
  positivePageSizes: fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 2, maxLength: 5 }),
  emptyPageSelector: fc.nat(),
  countPageCount: fc.integer({ min: 1, max: 3 }),
  refreshCount: fc.integer({ min: 4, max: 6 }),
}).map(({ positivePageSizes, emptyPageSelector, countPageCount, refreshCount }) => {
  const pageSizes = [...positivePageSizes];
  const emptyPageIndex = emptyPageSelector % (pageSizes.length - 1);
  pageSizes[emptyPageIndex] = 0;
  return { pageSizes, countPageCount, refreshCount };
});

type ReceiveResult = Readonly<{
  transportSettled: boolean;
  storeAccepted: boolean;
}>;

class ComposedListingHarness {
  public readonly store = new CorpusStateStore();
  public readonly accepted = new Map<string, WireRequest>();
  public readonly sent: WireRequest[] = [];
  public readonly coordinator: CorpusListingTransportCoordinator;
  public maximumOutstanding = 0;
  private requestSequence = 0;

  public constructor() {
    this.coordinator = new CorpusListingTransportCoordinator((payload) => {
      const request = JSON.parse(payload) as WireRequest;
      this.accepted.set(request.requestId, request);
      this.sent.push(request);
      this.maximumOutstanding = Math.max(this.maximumOutstanding, this.accepted.size);
      this.assertAccounting();
      return true;
    });
    this.store.configureListingLifecycle({
      cancelUnsent: () => this.coordinator.cancelUnsent(),
    });
    this.store.configureListingRequests(this.requestDocuments, this.requestPrefixes);
  }

  public requestRoot(nodeId: string): string {
    const requestId = this.requestDocuments(nodeId);
    assert.ok(requestId !== null);
    return requestId;
  }

  public receive(message: ServerMessage | CorpusListingMessage): ReceiveResult {
    const transportSettled = this.coordinator.receive(message, true);
    if (transportSettled && "requestId" in message && message.requestId !== undefined) {
      this.accepted.delete(message.requestId);
    }
    let storeAccepted = false;
    try {
      storeAccepted = this.store.receive(message);
    } finally {
      if (transportSettled) this.coordinator.flush();
    }
    this.assertAccounting();
    return { transportSettled, storeAccepted };
  }

  public close(reason: string): void {
    this.coordinator.closeEpoch();
    this.accepted.clear();
    this.store.markConnectionLost(reason);
    this.assertAccounting();
  }

  public assertAccounting(): void {
    assert.equal(this.coordinator.outstandingCount, this.accepted.size);
    assert.ok(this.accepted.size <= 4);
    assert.ok(this.maximumOutstanding <= 4);
  }

  public findAccepted(
    type: WireRequest["type"],
    cursor: string | undefined,
    nodeId = "property-node",
  ): WireRequest {
    const request = [...this.accepted.values()].find((candidate) => (
      candidate.type === type
      && candidate.cursor === cursor
      && candidate.nodeId === nodeId
    ));
    assert.ok(request !== undefined, `missing ${type} request for ${cursor ?? "root"}`);
    return request;
  }

  private readonly requestDocuments = (
    nodeId: string,
    prefix = "",
    depth = 0,
    cursor?: string,
  ): string | null => {
    const requestId = this.nextRequestId("documents");
    const message = {
      type: "corpus.list" as const,
      requestId,
      nodeId,
      ...(prefix.length === 0 ? {} : { prefix }),
      ...(cursor === undefined ? {} : { cursor }),
      limit: 500,
    };
    if (depth === 0 && cursor === undefined) {
      return this.coordinator.replaceRoot(this.createIntent(
        "documents",
        requestId,
        requestId,
        nodeId,
        prefix,
        depth,
        undefined,
        JSON.stringify(message),
        () => this.store.prepareListing(requestId, nodeId),
      ));
    }
    const generationId = this.store.getListingGeneration(nodeId);
    if (generationId === undefined) return null;
    return this.coordinator.enqueue(this.createIntent(
      "documents",
      requestId,
      generationId,
      nodeId,
      prefix,
      depth,
      cursor,
      JSON.stringify(message),
    ));
  };

  private readonly requestPrefixes = (
    nodeId: string,
    prefix = "",
    depth = 0,
    cursor?: string,
    priority: "initial-prefix" | "normal" = "normal",
  ): string | null => {
    const requestId = this.nextRequestId("prefixes");
    const generationId = this.store.getListingGeneration(nodeId);
    if (generationId === undefined) return null;
    const message = {
      type: "corpus.prefixes" as const,
      requestId,
      nodeId,
      ...(prefix.length === 0 ? {} : { prefix }),
      ...(cursor === undefined ? {} : { cursor }),
      limit: 500,
    };
    const intent = this.createIntent(
      "prefixes",
      requestId,
      generationId,
      nodeId,
      prefix,
      depth,
      cursor,
      JSON.stringify(message),
    );
    return priority === "initial-prefix"
      ? this.coordinator.enqueueNext(intent)
      : this.coordinator.enqueue(intent);
  };

  private nextRequestId(kind: string): string {
    this.requestSequence += 1;
    return `${kind}-${String(this.requestSequence)}`;
  }

  private createIntent(
    kind: "documents" | "prefixes",
    requestId: string,
    generationId: string,
    nodeId: string,
    prefix: string,
    depth: number,
    cursor: string | undefined,
    payload: string,
    prepare?: () => void,
  ): CorpusListingTransportIntent {
    let registered = false;
    return {
      requestId,
      generationId,
      kind,
      prefix,
      ...(cursor === undefined ? {} : { cursor }),
      payload,
      ...(prepare === undefined ? {} : { prepare }),
      register: () => {
        registered = kind === "documents"
          ? this.store.beginListing(requestId, nodeId, prefix, depth, generationId, cursor)
          : this.store.beginPrefixListing(requestId, nodeId, prefix, depth, generationId, cursor);
        return registered;
      },
      isCurrent: () => this.store.isListingGenerationCurrent(nodeId, generationId)
        && (!registered || this.store.isListingRequestCurrent(requestId)),
      markSendFailed: (reason) => {
        this.store.markRequestUnknown(requestId, reason);
      },
    };
  }
}

function documentsForPage(outcome: TraceOutcome, pageIndex: number, pageSize: number) {
  return Array.from({ length: pageSize }, (_unused, documentIndex) => ({
    ...rootDocument,
    relativePath: `${outcome}/page-${String(pageIndex)}/document-${String(documentIndex)}.md`,
  }));
}

function documentReply(
  request: WireRequest,
  documents: CorpusListingMessage["documents"],
  nextCursor: string | null,
): CorpusListingMessage {
  return {
    type: "corpus.listing",
    requestId: request.requestId,
    prefix: request.prefix ?? "",
    ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
    nextCursor,
    documents,
    truncated: nextCursor !== null,
    source: "host-folder",
    readAt,
  };
}

function prefixReply(
  request: WireRequest,
  nextCursor: string | null,
  documentCount: number,
): ServerMessage {
  const complete = nextCursor === null;
  return {
    type: "corpus.prefixListing",
    requestId: request.requestId,
    prefix: request.prefix ?? "",
    ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
    nextCursor,
    directDocumentCount: documentCount,
    prefixes: [{
      relativePath: "generated-section",
      documentCount: complete ? documentCount : 0,
      countComplete: complete,
    }],
    truncated: !complete,
    countsComplete: complete,
    source: "host-folder",
    readAt,
  };
}

function errorReply(request: WireRequest, message: string): ServerMessage {
  return {
    type: "error",
    requestId: request.requestId,
    code: "corpus-unavailable",
    message,
  };
}

function injectStaleFrame(
  harness: ComposedListingHarness,
  request: WireRequest,
  reply: ServerMessage | CorpusListingMessage,
): void {
  const stateBefore = harness.store.getListing(request.nodeId);
  const acceptedBefore = [...harness.accepted.keys()];
  const staleFrame = reply.type === "error"
    ? { ...reply, requestId: `${request.requestId}-stale` }
    : {
        ...reply,
        cursor: request.cursor === undefined ? "c1_stale-root" : `${request.cursor}-stale`,
      } as ServerMessage | CorpusListingMessage;
  const result = harness.receive(staleFrame);
  assert.equal(result.transportSettled, false);
  assert.equal(result.storeAccepted, false);
  assert.deepEqual(harness.store.getListing(request.nodeId), stateBefore);
  assert.deepEqual([...harness.accepted.keys()], acceptedBefore);
}

function deliverCorrelated(
  harness: ComposedListingHarness,
  request: WireRequest,
  reply: ServerMessage | CorpusListingMessage,
  expectStoreAcceptance = true,
): void {
  injectStaleFrame(harness, request, reply);
  const result = harness.receive(reply);
  assert.equal(result.transportSettled, true);
  assert.equal(result.storeAccepted, expectStoreAcceptance);
  const stateAfter = harness.store.getListing(request.nodeId);
  const acceptedAfter = [...harness.accepted.keys()];
  const duplicateResult = harness.receive(reply);
  assert.equal(duplicateResult.transportSettled, false);
  assert.equal(duplicateResult.storeAccepted, false);
  assert.deepEqual(harness.store.getListing(request.nodeId), stateAfter);
  assert.deepEqual([...harness.accepted.keys()], acceptedAfter);
}

function completeCountChain(
  harness: ComposedListingHarness,
  plan: CursorChainPlan,
  documentCount: number,
  nodeId = "property-node",
): void {
  for (let pageIndex = 0; pageIndex < plan.countPageCount; pageIndex += 1) {
    const cursor = pageIndex === 0 ? undefined : `c1_counts_${String(pageIndex)}`;
    const nextCursor = pageIndex + 1 === plan.countPageCount
      ? null
      : `c1_counts_${String(pageIndex + 1)}`;
    const request = harness.findAccepted("corpus.prefixes", cursor, nodeId);
    deliverCorrelated(harness, request, prefixReply(request, nextCursor, documentCount));
  }
}

function completeDocumentChain(
  harness: ComposedListingHarness,
  plan: CursorChainPlan,
  outcome: TraceOutcome,
): string[] {
  const expectedPaths = documentsForPage(outcome, 0, plan.pageSizes[0] ?? 0)
    .map((document) => document.relativePath);
  let priorVisibleCount = expectedPaths.length;
  for (let pageIndex = 1; pageIndex < plan.pageSizes.length; pageIndex += 1) {
    const cursor = `c1_documents_${String(pageIndex)}`;
    const nextCursor = pageIndex + 1 === plan.pageSizes.length
      ? null
      : `c1_documents_${String(pageIndex + 1)}`;
    const pageDocuments = documentsForPage(outcome, pageIndex, plan.pageSizes[pageIndex] ?? 0);
    const request = harness.findAccepted("corpus.list", cursor);
    deliverCorrelated(harness, request, documentReply(request, pageDocuments, nextCursor));
    expectedPaths.push(...pageDocuments.map((document) => document.relativePath));
    const listing = harness.store.getListing("property-node");
    assert.equal(listing?.kind, "listing");
    if (listing?.kind !== "listing") continue;
    assert.equal(listing.entries.length, expectedPaths.length);
    assert.ok(listing.entries.length >= priorVisibleCount);
    priorVisibleCount = listing.entries.length;
  }
  return expectedPaths;
}

function settleSupersededRoots(
  harness: ComposedListingHarness,
  currentRootRequestId: string,
): WireRequest {
  while (!harness.accepted.has(currentRootRequestId)) {
    const staleRoot = [...harness.accepted.values()].find((request) => request.type === "corpus.list");
    assert.ok(staleRoot !== undefined);
    const result = harness.receive(documentReply(staleRoot, [], null));
    assert.equal(result.transportSettled, true);
    assert.equal(result.storeAccepted, false);
  }
  for (const staleRoot of [...harness.accepted.values()]) {
    if (staleRoot.requestId === currentRootRequestId) continue;
    const result = harness.receive(documentReply(staleRoot, [], null));
    assert.equal(result.transportSettled, true);
    assert.equal(result.storeAccepted, false);
  }
  const currentRoot = harness.accepted.get(currentRootRequestId);
  assert.ok(currentRoot !== undefined);
  return currentRoot;
}

function assertTerminalOutcome(
  harness: ComposedListingHarness,
  nodeId: string,
  expectedPaths: readonly string[],
  documentCoverage: "complete" | "unavailable",
  directoryCounts: "complete" | "unavailable",
): void {
  const listing = harness.store.getListing(nodeId);
  assert.equal(listing?.kind, "listing");
  if (listing?.kind !== "listing") return;
  assert.equal(listing.phase, "terminal");
  assert.equal(listing.documentCoverage, documentCoverage);
  assert.equal(listing.directoryCounts, directoryCounts);
  assert.doesNotMatch(listing.note ?? "", /listing loading/u);
  const actualPaths = listing.entries.map((entry) => entry.relativePath);
  assert.equal(new Set(actualPaths).size, actualPaths.length);
  assert.deepEqual([...actualPaths].sort(), [...expectedPaths].sort());
}

function cancelCursorChainTrace(
  harness: ComposedListingHarness,
  rootPaths: readonly string[],
  totalDocumentCount: number,
): number {
  harness.store.cancelListingWork("generated cancellation");
  const terminalState = harness.store.getListing("property-node");
  for (const request of [...harness.accepted.values()]) {
    const reply = request.type === "corpus.list"
      ? documentReply(request, [], null)
      : prefixReply(request, null, totalDocumentCount);
    const result = harness.receive(reply);
    assert.equal(result.transportSettled, true);
    assert.equal(result.storeAccepted, false);
    assert.deepEqual(harness.store.getListing("property-node"), terminalState);
  }
  assertTerminalOutcome(harness, "property-node", rootPaths, "unavailable", "unavailable");
  return harness.maximumOutstanding;
}

function runCursorChainTrace(plan: CursorChainPlan, outcome: TraceOutcome): number {
  const harness = new ComposedListingHarness();
  const baselineRootId = harness.requestRoot("property-node");
  const baselineRoot = harness.findAccepted("corpus.list", undefined);
  assert.equal(baselineRoot.requestId, baselineRootId);
  deliverCorrelated(harness, baselineRoot, documentReply(baselineRoot, [rootDocument], null));
  completeCountChain(harness, { ...plan, countPageCount: 1 }, 1);
  assertTerminalOutcome(harness, "property-node", [rootDocument.relativePath], "complete", "complete");

  let currentRootRequestId = "";
  for (let refreshIndex = 0; refreshIndex < plan.refreshCount; refreshIndex += 1) {
    currentRootRequestId = harness.requestRoot("property-node");
  }
  assert.equal(harness.maximumOutstanding, 4);
  const currentRoot = settleSupersededRoots(harness, currentRootRequestId);
  const rootDocuments = documentsForPage(outcome, 0, plan.pageSizes[0] ?? 0);
  const rootNextCursor = `c1_documents_1`;
  const sentBeforeRoot = harness.sent.length;
  deliverCorrelated(harness, currentRoot, documentReply(currentRoot, rootDocuments, rootNextCursor));
  const newlySent = harness.sent.slice(sentBeforeRoot);
  assert.equal(newlySent[0]?.type, "corpus.prefixes");
  assert.equal(newlySent[1]?.type, "corpus.list");
  const rootPaths = rootDocuments.map((document) => document.relativePath);
  const totalDocumentCount = plan.pageSizes.reduce((total, pageSize) => total + pageSize, 0);

  if (outcome === "disconnect") {
    harness.close("generated disconnect");
    assertTerminalOutcome(harness, "property-node", rootPaths, "unavailable", "unavailable");
    return harness.maximumOutstanding;
  }

  if (outcome === "cancellation") {
    return cancelCursorChainTrace(harness, rootPaths, totalDocumentCount);
  }

  if (outcome === "host-change") {
    harness.store.replaceListingHost("replacement-node");
    assert.equal(harness.store.getListing("property-node"), undefined);
    const replacementRootId = harness.requestRoot("replacement-node");
    for (const request of [...harness.accepted.values()]) {
      if (request.requestId === replacementRootId) continue;
      const reply = request.type === "corpus.list"
        ? documentReply(request, [], null)
        : prefixReply(request, null, 0);
      const result = harness.receive(reply);
      assert.equal(result.transportSettled, true);
      assert.equal(result.storeAccepted, false);
    }
    const replacementRoot = harness.accepted.get(replacementRootId)
      ?? harness.findAccepted("corpus.list", undefined, "replacement-node");
    const replacementDocument = { ...rootDocument, relativePath: "replacement.md" };
    deliverCorrelated(
      harness,
      replacementRoot,
      documentReply(replacementRoot, [replacementDocument], null),
    );
    completeCountChain(harness, { ...plan, countPageCount: 1 }, 1, "replacement-node");
    assertTerminalOutcome(harness, "replacement-node", [replacementDocument.relativePath], "complete", "complete");
    assert.equal(harness.store.getListing("property-node"), undefined);
    assert.equal(harness.accepted.size, 0);
    return harness.maximumOutstanding;
  }

  const firstDocumentContinuation = harness.findAccepted("corpus.list", "c1_documents_1");
  if (outcome === "document-failure" || outcome === "snapshot-change") {
    const failureMessage = outcome === "snapshot-change"
      ? "snapshot changed during generated traversal"
      : "generated document failure";
    deliverCorrelated(harness, firstDocumentContinuation, errorReply(firstDocumentContinuation, failureMessage));
    completeCountChain(harness, plan, totalDocumentCount);
    assertTerminalOutcome(harness, "property-node", rootPaths, "unavailable", "complete");
    assert.equal(harness.accepted.size, 0);
    return harness.maximumOutstanding;
  }

  if (outcome === "count-failure") {
    const firstCountRequest = harness.findAccepted("corpus.prefixes", undefined);
    deliverCorrelated(harness, firstCountRequest, errorReply(firstCountRequest, "generated count failure"));
    const expectedPaths = completeDocumentChain(harness, plan, outcome);
    assertTerminalOutcome(harness, "property-node", expectedPaths, "complete", "unavailable");
    assert.equal(harness.accepted.size, 0);
    return harness.maximumOutstanding;
  }

  completeCountChain(harness, plan, totalDocumentCount);
  const expectedPaths = completeDocumentChain(harness, plan, outcome);
  assertTerminalOutcome(harness, "property-node", expectedPaths, "complete", "complete");
  assert.equal(harness.accepted.size, 0);
  return harness.maximumOutstanding;
}

void test("property: generated cursor-chain traces preserve result and transport lifecycle laws", () => {
  const coveredOutcomes = new Set<TraceOutcome>();
  let observedMaximumOutstanding = 0;
  fc.assert(fc.property(cursorChainPlanArbitrary, (plan) => {
    for (const outcome of traceOutcomes) {
      observedMaximumOutstanding = Math.max(
        observedMaximumOutstanding,
        runCursorChainTrace(plan, outcome),
      );
      coveredOutcomes.add(outcome);
    }
  }), { numRuns: 40, verbose: 2 });
  assert.deepEqual([...coveredOutcomes], traceOutcomes);
  assert.equal(observedMaximumOutstanding, 4);
});
