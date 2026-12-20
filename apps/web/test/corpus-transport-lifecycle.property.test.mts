import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";

import { CorpusStateStore } from "../src/features/corpus/state.ts";
import { createLiveFleetSocketBridge, type LiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

type CorpusRequest = Readonly<{
  type: "corpus.list" | "corpus.prefixes";
  requestId: string;
  nodeId: string;
  prefix?: string;
  cursor?: string;
}>;

type AcceptedRequest = Readonly<{
  request: CorpusRequest;
  generationId: string | undefined;
}>;

type LifecycleCommand = Readonly<{
  action:
    | "root"
    | "refresh"
    | "reply"
    | "wrong-kind"
    | "wrong-prefix"
    | "duplicate"
    | "error"
    | "cancel-registration"
    | "send-false"
    | "send-throw"
    | "close"
    | "suppressed-close"
    | "dispose-restart"
    | "host-change";
  selector: number;
  truncated: boolean;
}>;

const lifecycleCommandArbitrary: fc.Arbitrary<LifecycleCommand> = fc.record({
  action: fc.constantFrom(
    "root" as const,
    "refresh" as const,
    "reply" as const,
    "wrong-kind" as const,
    "wrong-prefix" as const,
    "duplicate" as const,
    "error" as const,
    "cancel-registration" as const,
    "send-false" as const,
    "send-throw" as const,
    "close" as const,
    "suppressed-close" as const,
    "dispose-restart" as const,
    "host-change" as const,
  ),
  selector: fc.nat(),
  truncated: fc.boolean(),
});

const readAt = "2026-09-20T13:00:00.000Z";

function correlatedReply(request: CorpusRequest, truncated = false): Record<string, unknown> {
  if (request.type === "corpus.prefixes") {
    const childPrefix = request.prefix === undefined ? "generated-child" : `${request.prefix}/generated-child`;
    return {
      type: "corpus.prefixListing",
      requestId: request.requestId,
      prefix: request.prefix ?? "",
      ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
      nextCursor: truncated ? "c1_generated-counts" : null,
      directDocumentCount: 0,
      prefixes: truncated
        ? [{ relativePath: childPrefix, documentCount: 0, countComplete: false }]
        : [],
      truncated,
      countsComplete: !truncated,
      source: "host-folder",
      readAt,
    };
  }
  return {
    type: "corpus.listing",
    requestId: request.requestId,
    prefix: request.prefix ?? "",
    ...(request.cursor === undefined ? {} : { cursor: request.cursor }),
    nextCursor: truncated ? "c1_generated-documents" : null,
    documents: [{
      relativePath: `${request.requestId}.md`,
      title: request.requestId,
      kind: "guide",
      modifiedAt: "2026-09-20T13:00:00.000Z",
    }],
    truncated,
    source: "host-folder",
    readAt,
  };
}

function assertTerminalListing(store: CorpusStateStore, nodeId: string): void {
  const listing = store.getListing(nodeId);
  if (listing === undefined) return;
  assert.notEqual(listing.kind, "pending");
  if (listing.kind !== "listing") return;
  assert.doesNotMatch(listing.note ?? "", /listing loading/u);
}

class LifecycleModel {
  readonly store = new CorpusStateStore();
  readonly accepted = new Map<string, AcceptedRequest>();
  private bridge: LiveFleetSocketBridge;
  private currentNodeId = "node-a";
  private hostSequence = 0;
  private maximumOutstanding = 0;
  private sendMode: "accept" | "false" | "throw" = "accept";
  private cancellationObserved = false;
  private sendsAfterCancellation = 0;
  private suppressConnectionLoss = false;

  constructor() {
    this.bridge = this.createBridge();
  }

  apply(command: LifecycleCommand): void {
    switch (command.action) {
      case "root":
      case "refresh":
        this.bridge.requestCorpusListing(this.currentNodeId);
        break;
      case "reply":
      case "duplicate":
        this.handleReply(command);
        break;
      case "wrong-kind":
        this.handleWrongKind(command);
        break;
      case "wrong-prefix":
        this.handleWrongPrefix(command);
        break;
      case "error":
        this.handleError(command);
        break;
      case "cancel-registration":
        this.handleRegistrationCancellation();
        break;
      case "send-false":
      case "send-throw":
        this.handleSendFailure(command.action);
        break;
      case "close":
      case "suppressed-close":
        this.handleClose(command.action === "suppressed-close");
        break;
      case "dispose-restart":
        this.handleDispose();
        break;
      case "host-change":
        this.handleHostChange();
        break;
    }
    this.assertInvariants();
  }

  finish(): void {
    this.bridge.callbacks.onDispose();
    this.accepted.clear();
    assert.equal(this.accepted.size, 0);
  }

  private createBridge(): LiveFleetSocketBridge {
    return createLiveFleetSocketBridge(
      new LiveFleetSource(),
      {
        sendRef: { current: (payload: string): boolean => this.send(payload) },
        closeForReconnectRef: { current: () => undefined },
      },
      undefined,
      undefined,
      () => !this.suppressConnectionLoss,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      this.store,
    );
  }

  private send(payload: string): boolean {
    const request = JSON.parse(payload) as { type: string } & Partial<CorpusRequest>;
    if (request.type !== "corpus.list" && request.type !== "corpus.prefixes") return true;
    if (this.cancellationObserved) this.sendsAfterCancellation += 1;
    if (this.sendMode === "false") return false;
    if (this.sendMode === "throw") throw new Error("property send failure");
    const corpusRequest = request as CorpusRequest;
    this.accepted.set(corpusRequest.requestId, {
      request: corpusRequest,
      generationId: this.store.getListingGeneration(corpusRequest.nodeId),
    });
    this.maximumOutstanding = Math.max(this.maximumOutstanding, this.accepted.size);
    return true;
  }

  private receive(message: Record<string, unknown>): void {
    this.bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
  }

  private selected(selector: number): AcceptedRequest | undefined {
    const requests = [...this.accepted.values()];
    return requests[selector % Math.max(1, requests.length)];
  }

  private handleReply(command: LifecycleCommand): void {
    const acceptedRequest = this.selected(command.selector);
    if (acceptedRequest === undefined) return;
    const stateBefore = this.store.getListing(this.currentNodeId);
    const currentGeneration = this.store.getListingGeneration(acceptedRequest.request.nodeId);
    this.accepted.delete(acceptedRequest.request.requestId);
    const reply = correlatedReply(acceptedRequest.request, command.truncated);
    this.receive(reply);
    if (command.action === "duplicate") this.receive(reply);
    if (acceptedRequest.generationId !== currentGeneration) {
      assert.deepEqual(this.store.getListing(this.currentNodeId), stateBefore);
    }
  }

  private handleWrongKind(command: LifecycleCommand): void {
    const acceptedRequest = this.selected(command.selector);
    if (acceptedRequest === undefined) return;
    const wrongRequest: CorpusRequest = acceptedRequest.request.type === "corpus.list"
      ? { ...acceptedRequest.request, type: "corpus.prefixes", prefix: "wrong" }
      : { ...acceptedRequest.request, type: "corpus.list" };
    this.receive(correlatedReply(wrongRequest, command.truncated));
  }

  private handleWrongPrefix(command: LifecycleCommand): void {
    const acceptedRequest = this.selected(command.selector);
    if (acceptedRequest?.request.type !== "corpus.prefixes") return;
    this.receive({
      ...correlatedReply(acceptedRequest.request, command.truncated),
      prefix: `${acceptedRequest.request.prefix ?? ""}-wrong`,
    });
  }

  private handleError(command: LifecycleCommand): void {
    const acceptedRequest = this.selected(command.selector);
    if (acceptedRequest === undefined) return;
    this.accepted.delete(acceptedRequest.request.requestId);
    this.receive({
      type: "error",
      requestId: acceptedRequest.request.requestId,
      code: "corpus-unavailable",
      message: "property error",
    });
  }

  private handleRegistrationCancellation(): void {
    let armed = true;
    const unsubscribe = this.store.subscribe(() => {
      if (!armed) return;
      armed = false;
      this.cancellationObserved = true;
      this.store.cancelListingWork("registration cancelled");
    });
    const acceptedBefore = this.accepted.size;
    this.bridge.requestCorpusListing(this.currentNodeId);
    this.cancellationObserved = false;
    unsubscribe();
    assert.equal(this.accepted.size, acceptedBefore);
  }

  private handleSendFailure(action: "send-false" | "send-throw"): void {
    this.bridge.callbacks.onDispose();
    this.accepted.clear();
    this.bridge = this.createBridge();
    this.sendMode = action === "send-false" ? "false" : "throw";
    this.bridge.requestCorpusListing(this.currentNodeId);
    this.sendMode = "accept";
    assertTerminalListing(this.store, this.currentNodeId);
  }

  private handleClose(suppressed: boolean): void {
    this.suppressConnectionLoss = suppressed;
    this.bridge.callbacks.onClose({} as CloseEvent);
    this.accepted.clear();
    assertTerminalListing(this.store, this.currentNodeId);
    this.suppressConnectionLoss = false;
    this.bridge = this.createBridge();
  }

  private handleDispose(): void {
    this.bridge.callbacks.onDispose();
    this.accepted.clear();
    assertTerminalListing(this.store, this.currentNodeId);
    this.bridge = this.createBridge();
  }

  private handleHostChange(): void {
    this.hostSequence += 1;
    this.currentNodeId = `node-${String(this.hostSequence)}`;
    this.store.replaceListingHost(this.currentNodeId);
    this.bridge.requestCorpusListing(this.currentNodeId);
  }

  private assertInvariants(): void {
    assert.ok(this.accepted.size <= 4, `accepted unsettled operations exceeded four: ${this.accepted.size}`);
    assert.ok(this.maximumOutstanding <= 4, `maximum accepted unsettled operations exceeded four: ${this.maximumOutstanding}`);
    assert.equal(this.sendsAfterCancellation, 0);
  }
}

void test("property: actual bridge accounting and result ownership settle together", () => {
  fc.assert(fc.property(
    fc.array(lifecycleCommandArbitrary, { minLength: 1, maxLength: 80 }),
    (commands) => {
      const model = new LifecycleModel();
      for (const command of commands) model.apply(command);
      model.finish();
    },
  ), { numRuns: 150 });
});

void test("property: actual bridge walks independent document and count cursor chains", () => {
  fc.assert(fc.property(
    fc.boolean(),
    (emptyDocumentContinuation) => {
      const store = new CorpusStateStore();
      const accepted = new Map<string, CorpusRequest>();
      let maximumOutstanding = 0;
      const bridge = createLiveFleetSocketBridge(
        new LiveFleetSource(),
        {
          sendRef: { current: (payload: string): boolean => {
            const request = JSON.parse(payload) as CorpusRequest;
            if (request.type !== "corpus.list" && request.type !== "corpus.prefixes") return true;
            accepted.set(request.requestId, request);
            maximumOutstanding = Math.max(maximumOutstanding, accepted.size);
            return true;
          } },
          closeForReconnectRef: { current: () => undefined },
        },
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        undefined,
        store,
      );
      const receive = (message: Record<string, unknown>): void => {
        bridge.callbacks.onMessage({ data: JSON.stringify(message) } as MessageEvent);
      };

      const rootRequestId = bridge.requestCorpusListing("node-a");
      assert.ok(rootRequestId !== null);
      const rootRequest = accepted.get(rootRequestId);
      assert.ok(rootRequest !== undefined);
      accepted.delete(rootRequestId);
      receive(correlatedReply(rootRequest, true));

      const prefixRequest = [...accepted.values()].find((request) => request.type === "corpus.prefixes");
      const documentRequest = [...accepted.values()].find((request) => (
        request.type === "corpus.list" && request.cursor === "c1_generated-documents"
      ));
      assert.ok(prefixRequest !== undefined, "a truncated root must start count traversal");
      assert.ok(documentRequest !== undefined, "a truncated root must continue document traversal");
      assert.deepEqual([...accepted.values()].map((request) => request.type), [
        "corpus.prefixes",
        "corpus.list",
      ]);
      const acceptedBeforeWrongPrefix = accepted.size;
      receive({
        ...correlatedReply(prefixRequest),
        prefix: "wrong-prefix",
      });
      assert.equal(accepted.size, acceptedBeforeWrongPrefix, "wrong-prefix frame cannot settle admission");

      accepted.delete(prefixRequest.requestId);
      receive(correlatedReply(prefixRequest, true));
      const countContinuation = [...accepted.values()].find((request) => (
        request.type === "corpus.prefixes" && request.cursor === "c1_generated-counts"
      ));
      assert.ok(countContinuation !== undefined);

      accepted.delete(documentRequest.requestId);
      const documentContinuationReply = correlatedReply(documentRequest);
      receive(emptyDocumentContinuation
        ? { ...documentContinuationReply, documents: [] }
        : documentContinuationReply);
      accepted.delete(countContinuation.requestId);
      receive(correlatedReply(countContinuation));
      assert.ok(maximumOutstanding <= 4);
      assert.ok(accepted.size <= 4);
      const listing = store.getListing("node-a");
      assert.equal(listing?.kind, "listing");
      if (listing?.kind === "listing") {
        assert.equal(listing.phase, "terminal");
        assert.equal(listing.documentCoverage, "complete");
        assert.equal(listing.directoryCounts, "complete");
        assert.equal(listing.truncated, false);
      }
      assert.equal(
        [...accepted.values()].some((request) => request.type === "corpus.list" && request.prefix !== undefined),
        false,
      );

      bridge.callbacks.onClose({} as CloseEvent);
      accepted.clear();
      assertTerminalListing(store, "node-a");
      assert.equal(accepted.size, 0);
    },
  ), { numRuns: 100 });
});
