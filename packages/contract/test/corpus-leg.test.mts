import { parseCorpusApprovalResult } from "../src/fleet.ts";
import assert from "node:assert/strict";
import test from "node:test";
import {
  parseConnectorFrame,
  type ConnectorToSidecarFrame,
  type SidecarToConnectorFrame,
  UplinkWireError,
} from "../src/fleet/uplink-wire.ts";
import { wireMessageTable } from "../src/index.ts";

type CorpusWireType =
  | "corpus.read"
  | "corpus.cancel"
  | "corpus.list"
  | "corpus.prefixes"
  | "corpus.status"
  | "corpus.inbox"
  | "corpus.approval"
  | "corpus.approval.result"
  | "corpus.promote"
  | "corpus.discard"
  | "corpus.inbox.listing"
  | "corpus.promoted"
  | "corpus.discarded"
  | "corpus.document"
  | "corpus.listing"
  | "corpus.prefixListing"
  | "corpus.state"
  | "corpus.publication"
  | "corpus.publication.state";
type ConnectorCorpusFrame = Extract<ConnectorToSidecarFrame, { type: CorpusWireType }>;
type SidecarCorpusFrame = Extract<SidecarToConnectorFrame, { type: CorpusWireType }>;
type AssertNever<TValue extends never> = TValue;
type ConnectorCorpusFrameMustBeAbsent = AssertNever<ConnectorCorpusFrame>;
type SidecarCorpusFrameMustBeAbsent = AssertNever<SidecarCorpusFrame>;

void (undefined as unknown as ConnectorCorpusFrameMustBeAbsent);
void (undefined as unknown as SidecarCorpusFrameMustBeAbsent);

void test("corpus requests belong to the browser message leg", () => {
  const corpusMessages = [
    ["corpus.read", { type: "corpus.read", requestId: "request-1", nodeId: "node-a", relativePath: "docs/readme.md" }],
    ["corpus.cancel", { type: "corpus.cancel", requestId: "request-9", nodeId: "node-a" }],
    ["corpus.list", { type: "corpus.list", requestId: "request-2", nodeId: "node-a", prefix: "docs" }],
    ["corpus.prefixes", { type: "corpus.prefixes", requestId: "request-7", nodeId: "node-a", prefix: "docs" }],
    ["corpus.status", { type: "corpus.status", requestId: "request-3", nodeId: "node-a" }],
    ["corpus.publication", { type: "corpus.publication", requestId: "request-14", canonicalNodeId: "node-canonical" }],
    ["corpus.approval", { type: "corpus.approval", requestId: "request-15", nodeId: "node-a", controlEpoch: "active", request: { op: "read" } }],
    ["corpus.inbox", { type: "corpus.inbox", requestId: "request-11", nodeId: "node-a" }],
    ["corpus.promote", {
      type: "corpus.promote",
      requestId: "request-12",
      nodeId: "node-a",
      stagedRelativePath: "_inbox/docs/readme.md",
    }],
    ["corpus.discard", {
      type: "corpus.discard",
      requestId: "request-13",
      nodeId: "node-a",
      stagedRelativePath: "_inbox/docs/readme.md",
    }],
  ] as const;

  assert.deepEqual(
    Object.entries(wireMessageTable)
      .filter(([messageType, definition]) =>
        messageType.startsWith("corpus.") && definition.direction === "client-to-server")
      .map(([messageType]) => messageType)
      .sort(),
    corpusMessages.map(([messageType]) => messageType).sort(),
  );

  for (const [messageType, frame] of corpusMessages) {
    assert.equal(wireMessageTable[messageType].direction, "client-to-server");
    assert.throws(
      () => parseConnectorFrame(JSON.stringify(frame)),
      (error: unknown) => {
        assert.ok(error instanceof UplinkWireError);
        assert.match(error.message, /not a connector frame/u);
        return true;
      },
    );
  }
});

void test("corpus replies belong to the browser message leg", () => {
  const corpusReplies = [
    ["corpus.document", {
      type: "corpus.document",
      requestId: "request-4",
      relativePath: "docs/readme.md",
      content: "# Readme",
      source: "host-folder",
      readAt: "2026-11-12T16:00:00.000Z",
    }],
    ["corpus.listing", {
      type: "corpus.listing",
      requestId: "request-5",
      documents: [],
      truncated: false,
      snapshot: null,
      freshness: {
        snapshotFreshness: { state: "unknown", reason: "test" },
        publication: { state: "unknown", reason: "test" },
      },
    }],
    ["corpus.prefixListing", {
      type: "corpus.prefixListing",
      requestId: "request-8",
      prefix: "docs",
      directDocumentCount: 1,
      prefixes: [{ relativePath: "docs/guides", documentCount: 3 }],
      truncated: false,
      snapshot: null,
      freshness: {
        snapshotFreshness: { state: "unknown", reason: "test" },
        publication: { state: "unknown", reason: "test" },
      },
    }],
    ["corpus.state", {
      type: "corpus.state",
      requestId: "request-6",
      source: "host-folder",
      readAt: "2026-11-12T16:00:00.000Z",
    }],
    ["corpus.approval.result", { type: "corpus.approval.result", requestId: "request-15", nodeId: "node-a", controlEpoch: "active", result: { outcome: "state", rootId: "a".repeat(64), approvalRequired: true } }],
    ["corpus.inbox.listing", { type: "corpus.inbox.listing", requestId: "request-11", entries: [] }],
    ["corpus.promoted", {
      type: "corpus.promoted",
      requestId: "request-12",
      stagedRelativePath: "_inbox/docs/readme.md",
      promotesTo: "docs/readme.md",
      stagedCleanupFailed: false,
      lockReleaseFailed: false,
    }],
    ["corpus.discarded", {
      type: "corpus.discarded",
      requestId: "request-13",
      stagedRelativePath: "_inbox/docs/readme.md",
    }],
    ["corpus.publication.state", {
      type: "corpus.publication.state",
      requestId: "request-14",
      canonicalNodeId: "node-canonical",
      evidence: { kind: "no-sample", reason: "canonical-not-connected" },
    }],
  ] as const;

  assert.deepEqual(
    Object.entries(wireMessageTable)
      .filter(([messageType, definition]) =>
        messageType.startsWith("corpus.") && definition.direction === "server-to-client")
      .map(([messageType]) => messageType)
      .sort(),
    corpusReplies.map(([messageType]) => messageType).sort(),
  );

  for (const [messageType, frame] of corpusReplies) {
    assert.equal(wireMessageTable[messageType].direction, "server-to-client");
    assert.throws(
      () => parseConnectorFrame(JSON.stringify(frame)),
      (error: unknown) => {
        assert.ok(error instanceof UplinkWireError);
        assert.match(error.message, /not a connector frame/u);
        return true;
      },
    );
  }
});

void test("an approval result keeps why a setting could not be proved and why it was refused", () => {
  const unproved = { outcome: "state", approvalRequired: false, rootId: "a".repeat(64), unproved: "rights unproven" };
  const refused = { outcome: "refused", reason: "The policy directory is unsafe" };
  for (const result of [unproved, refused]) assert.deepEqual(parseCorpusApprovalResult(result), result);
});
