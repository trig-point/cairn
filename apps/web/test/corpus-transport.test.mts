import assert from "node:assert/strict";
import test from "node:test";

import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN } from "@cairn/contract/protocol";

import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { CorpusStateStore } from "../src/features/corpus/state.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

const readAt = "2026-09-20T13:00:00.000Z";

void test("corpus requests use the existing bridge send function and correlate replies", () => {
  const sentPayloads: string[] = [];
  const corpusStore = new CorpusStateStore();
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: { current: (payload: string): boolean => {
        sentPayloads.push(payload);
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
    corpusStore,
  );
  const statusRequestId = bridge.requestCorpusStatus("node-a");
  const listingRequestId = bridge.requestCorpusListing("node-a");
  const readRequestId = bridge.readCorpus("node-a", "docs/readme.md");
  assert.notEqual(statusRequestId, null);
  assert.notEqual(listingRequestId, null);
  assert.notEqual(readRequestId, null);
  if (listingRequestId === null) throw new Error("listing request did not receive an id");
  assert.deepEqual(JSON.parse(sentPayloads[0] ?? "null"), {
    type: "corpus.status",
    requestId: statusRequestId,
    nodeId: "node-a",
  });
  assert.deepEqual(JSON.parse(sentPayloads[1] ?? "null"), {
    type: "corpus.list",
    requestId: listingRequestId,
    nodeId: "node-a",
    limit: 500,
  });
  assert.deepEqual(JSON.parse(sentPayloads[2] ?? "null"), {
    type: "corpus.read",
    requestId: readRequestId,
    nodeId: "node-a",
    relativePath: "docs/readme.md",
  });
  if (readRequestId === null) throw new Error("document read did not receive an id");
  bridge.cancelCorpus("node-a", readRequestId);
  assert.deepEqual(JSON.parse(sentPayloads[3] ?? "null"), {
    type: "corpus.cancel",
    requestId: readRequestId,
    nodeId: "node-a",
  });
  assert.equal(corpusStore.getDocument("node-a", "docs/readme.md")?.kind, "unknown");
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "corpus.state",
      requestId: statusRequestId,
      source: "host-folder",
      readAt: "2026-11-12T16:00:00.000Z",
    }),
  } as MessageEvent);
  assert.equal(corpusStore.getStatus("node-a")?.kind, "state");
  assert.equal(corpusStore.receive({
    type: "corpus.listing",
    requestId: listingRequestId,
    prefix: "",
    nextCursor: null,
    documents: [{
      relativePath: "docs/readme.md",
      title: "Readme",
      kind: "guide",
      modifiedAt: "2026-09-16T18:00:00.000Z",
    }],
    truncated: false,
    source: "host-folder",
    readAt: "2026-09-16T18:00:00.000Z",
  }), true);
  assert.equal(corpusStore.getListing("node-a")?.kind, "listing");
});

void test("automatic prefix discovery crosses the live bridge after a truncated root", () => {
  const sentPayloads: Array<{ type: string; requestId: string; prefix?: string }> = [];
  const corpusStore = new CorpusStateStore();
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: { current: (payload: string): boolean => {
        sentPayloads.push(JSON.parse(payload) as { type: string; requestId: string; prefix?: string });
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
    corpusStore,
  );
  const rootRequestId = bridge.requestCorpusListing("node-a");
  assert.ok(rootRequestId !== null);
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "corpus.listing",
      requestId: rootRequestId,
      prefix: "",
      nextCursor: "c1_next-documents",
      documents: [],
      truncated: true,
      source: "host-folder",
      readAt,
    }),
  } as MessageEvent);
  assert.equal(sentPayloads[1]?.type, "corpus.prefixes");
  assert.equal(sentPayloads[1]?.prefix, undefined);
});

void test("false and throwing listing sends become explicit incomplete outcomes", () => {
  for (const mode of ["false", "throw"] as const) {
    const corpusStore = new CorpusStateStore();
    const bridge = createLiveFleetSocketBridge(
      new LiveFleetSource(),
      {
        sendRef: { current: (): boolean => {
          if (mode === "throw") throw new Error("send failed");
          return false;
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
      corpusStore,
    );
    assert.ok(bridge.requestCorpusListing("node-a") !== null);
    const listing = corpusStore.getListing("node-a");
    assert.equal(listing?.kind, "listing");
    if (listing?.kind !== "listing") continue;
    assert.equal(listing.phase, "terminal");
    assert.equal(listing.documentCoverage, "unavailable");
    assert.equal(listing.directoryCounts, "unavailable");
    assert.match(listing.note ?? "", /socket/u);
    assert.doesNotMatch(listing.note ?? "", /listing loading/u);
  }
});

void test("closure ends one listing epoch and reconnect starts another", () => {
  const sentListings: Array<{ requestId: string }> = [];
  let helloRequestId: string | undefined;
  const corpusStore = new CorpusStateStore();
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: { current: (payload: string): boolean => {
        const message = JSON.parse(payload) as { type: string; requestId: string };
        if (message.type === "corpus.list") sentListings.push(message);
        if (message.type === "hello") helloRequestId = message.requestId;
        return true;
      } },
      closeForReconnectRef: { current: () => undefined },
    },
    undefined,
    undefined,
    () => false,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    corpusStore,
  );
  const staleRequestId = bridge.requestCorpusListing("node-a");
  assert.ok(staleRequestId !== null);
  bridge.callbacks.onClose({} as CloseEvent);
  assert.equal(bridge.requestCorpusListing("node-a"), null);
  bridge.callbacks.onOpen({} as Event, () => true, () => undefined);
  assert.ok(helloRequestId !== undefined);
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "hello.ack",
      requestId: helloRequestId,
      protocolVersion: PROTOCOL_VERSION_MAX,
      protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX },
      capabilities: [],
      ownerId: "owner-test",
      nodeId: "node-a",
      resumeToken: "resume-test",
    }),
  } as MessageEvent);
  const currentRequestId = bridge.requestCorpusListing("node-a");
  assert.ok(currentRequestId !== null);
  assert.equal(sentListings.length, 2);
  const stateBeforeStaleReply = corpusStore.getListing("node-a");
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "corpus.listing",
      requestId: staleRequestId,
      prefix: "",
      nextCursor: null,
      documents: [],
      truncated: false,
      source: "host-folder",
      readAt: "2026-09-16T18:00:00.000Z",
    }),
  } as MessageEvent);
  assert.deepEqual(corpusStore.getListing("node-a"), stateBeforeStaleReply);
  assert.equal(corpusStore.getListingGeneration("node-a"), currentRequestId);
});

void test("socket disposal retains progressive rows as an incomplete terminal result", () => {
  const sentRequests: Array<{ type: string; requestId: string }> = [];
  const corpusStore = new CorpusStateStore();
  const bridge = createLiveFleetSocketBridge(
    new LiveFleetSource(),
    {
      sendRef: { current: (payload: string): boolean => {
        sentRequests.push(JSON.parse(payload) as { type: string; requestId: string });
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
    corpusStore,
  );
  const rootRequestId = bridge.requestCorpusListing("node-a");
  assert.ok(rootRequestId !== null);
  bridge.callbacks.onMessage({
    data: JSON.stringify({
      type: "corpus.listing",
      requestId: rootRequestId,
      prefix: "",
      nextCursor: "c1_disposal-documents",
      documents: [{
        relativePath: "retained.md",
        title: "Retained",
        kind: "guide",
        modifiedAt: "2026-09-20T13:00:00.000Z",
      }],
      truncated: true,
      source: "host-folder",
      readAt,
    }),
  } as MessageEvent);
  assert.ok(sentRequests.some((request) => request.type === "corpus.prefixes"));

  bridge.callbacks.onDispose();

  const listing = corpusStore.getListing("node-a");
  assert.equal(listing?.kind, "listing");
  if (listing?.kind !== "listing") return;
  assert.deepEqual(listing.entries.map((entry) => entry.relativePath), ["retained.md"]);
  assert.match(listing.note ?? "", /connection disposed/u);
  assert.doesNotMatch(listing.note ?? "", /listing loading/u);
});
