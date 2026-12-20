import assert from "node:assert/strict";
import test from "node:test";

import { CorpusStateStore } from "../src/features/corpus/state.ts";
import { createLiveFleetSocketBridge } from "../src/features/transport/useLiveFleetSource.ts";
import { LiveFleetSource } from "../src/shared/fleet/liveSource.ts";

type SentMessage = Record<string, unknown>;

function createBridge(store: CorpusStateStore, sentMessages: SentMessage[]) {
  return createLiveFleetSocketBridge(new LiveFleetSource(), {
    sendRef: {
      current(payload: string): boolean {
        sentMessages.push(JSON.parse(payload) as SentMessage);
        return true;
      },
    },
    closeForReconnectRef: { current() {} },
  }, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, undefined, store);
}


void test("the bridge walks a listing cursor after the first page settles", () => {
  const store = new CorpusStateStore();
  const sentMessages: SentMessage[] = [];
  const bridge = createBridge(store, sentMessages);
  const rootRequestId = bridge.requestCorpusListing("node-a");
  assert.equal(typeof rootRequestId, "string");
  assert.equal(sentMessages[0]?.limit, 500);
  assert.equal(sentMessages[0]?.cursor, undefined);

  bridge.callbacks.onMessage({ data: JSON.stringify({
    type: "corpus.listing",
    requestId: rootRequestId,
    prefix: "",
    nextCursor: "c1_next-page",
    documents: [{
      relativePath: "first.md",
      title: "First",
      kind: "guide",
      modifiedAt: SNAPSHOT_TIMESTAMP,
    }],
    truncated: true,
    source: "host-folder",
    readAt: SNAPSHOT_TIMESTAMP,
  }) } as MessageEvent);

  assert.equal(sentMessages.length >= 2, true);
  assert.equal(sentMessages[1]?.type, "corpus.prefixes");
  assert.equal(sentMessages[2]?.type, "corpus.list");
  assert.equal(sentMessages[2]?.cursor, "c1_next-page");
  assert.equal(sentMessages[2]?.limit, 500);
});

const SNAPSHOT_TIMESTAMP = "2026-09-20T20:00:00.000Z";

void test("an admitted same-host Refresh failure retains rows and becomes terminal", () => {
  const store = new CorpusStateStore();
  const sentMessages: SentMessage[] = [];
  const bridge = createBridge(store, sentMessages);
  const initialRequestId = bridge.requestCorpusListing("node-a");
  assert.equal(typeof initialRequestId, "string");
  bridge.callbacks.onMessage({ data: JSON.stringify({
    type: "corpus.listing",
    requestId: initialRequestId,
    prefix: "",
    nextCursor: null,
    documents: [{
      relativePath: "retained.md",
      title: "Retained",
      kind: "guide",
      modifiedAt: SNAPSHOT_TIMESTAMP,
    }],
    truncated: false,
    source: "host-folder",
    readAt: SNAPSHOT_TIMESTAMP,
  }) } as MessageEvent);
  assert.equal(store.getListing("node-a")?.kind, "listing");

  const replacementRequestId = bridge.requestCorpusListing("node-a");
  assert.ok(sentMessages.some((message) => message.requestId === replacementRequestId));
  bridge.callbacks.onClose({} as CloseEvent);

  const listing = store.getListing("node-a");
  assert.equal(listing?.kind, "listing");
  if (listing?.kind !== "listing") return;
  assert.deepEqual(listing.entries.map((entry) => entry.relativePath), ["retained.md"]);
  assert.equal(listing.truncated, true);
  assert.match(listing.note ?? "", /connection lost/u);
  assert.doesNotMatch(listing.note ?? "", /listing loading/u);
});
