import assert from "node:assert/strict";
import test from "node:test";
import {
  PROTOCOL_VERSION_MIN,
  parseServerMessage,
  type CorpusListMessage,
  type CorpusPrefixesMessage,
  type CorpusPublicationEvidence,
  type CorpusPublicationState,
  type CorpusReadMessage,
  type CorpusStatusMessage,
  type ServerMessage,
} from "@cairn/contract";
import type { CorpusReaderPort } from "../src/corpus/index.ts";
import type { CorpusPublicationSource } from "../src/corpus-publication/store.ts";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { FeedLeaseRouterController, type RouterHandlerContext } from "../src/router/index.ts";

const folderRead = { source: "host-folder", readAt: "2026-11-12T16:00:00.000Z" } as const;

class FixedCorpusReader implements CorpusReaderPort {
  public calls = 0;

  public read(message: CorpusReadMessage): Promise<ServerMessage> {
    this.calls += 1;
    return Promise.resolve({ type: "corpus.document", requestId: message.requestId, relativePath: message.relativePath, content: "x", ...folderRead });
  }

  public list(message: CorpusListMessage): Promise<ServerMessage> {
    this.calls += 1;
    return Promise.resolve({ type: "corpus.listing", requestId: message.requestId, prefix: "", nextCursor: null, documents: [], truncated: false, ...folderRead });
  }

  public prefixes(message: CorpusPrefixesMessage): Promise<ServerMessage> {
    this.calls += 1;
    return Promise.resolve({
      type: "corpus.prefixListing",
      requestId: message.requestId,
      prefix: "",
      nextCursor: null,
      directDocumentCount: 0,
      prefixes: [],
      truncated: false,
      countsComplete: true,
      ...folderRead,
    });
  }

  public status(message: CorpusStatusMessage): Promise<ServerMessage> {
    this.calls += 1;
    return Promise.resolve({ type: "corpus.state", requestId: message.requestId, ...folderRead });
  }
}

const LAG: CorpusPublicationState = {
  state: "lag",
  lagMilliseconds: 604_800_000,
  basis: "file-time",
  clockSkew: false,
  pendingPaths: 150,
  uncommittedPaths: 150,
  committedPaths: 0,
  unpublishedCommits: 0,
  remoteOnlyCommits: 0,
  commitCheck: "equal",
  observedAgeMilliseconds: 2_000,
};

const CANONICAL_NODE = "node-canonical";

function source(
  publication: CorpusPublicationState,
  evidence: CorpusPublicationEvidence = { kind: "no-sample", reason: "canonical-not-connected" },
): CorpusPublicationSource {
  return {
    canonicalNodeId: () => CANONICAL_NODE,
    publication: () => publication,
    evidence: () => evidence,
  };
}

function context(version: number, messages: ServerMessage[]): RouterHandlerContext {
  return {
    ownerId: `owner-${String(version)}`,
    nodeIdDefault: "node-router",
    version,
    peerCapabilities: [],
    send: (message) => messages.push(message),
    sendWithCompletion: () => Promise.resolve(),
    terminate: () => undefined,
  };
}

async function repliesAt(version: number, reader: FixedCorpusReader): Promise<ServerMessage[]> {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, {
    corpusReaderPort: reader,
    corpusPublication: source(LAG),
  });
  const messages: ServerMessage[] = [];
  const connection = context(version, messages);
  controller.openConnection(connection);
  const table = controller.createDispositionTable();
  try {
    const requests = [
      ["corpus.read", { type: "corpus.read", requestId: "r1", nodeId: "node-router", relativePath: "a.md" }],
      ["corpus.list", { type: "corpus.list", requestId: "r2", nodeId: "node-router", limit: 10 }],
      ["corpus.prefixes", { type: "corpus.prefixes", requestId: "r3", nodeId: "node-router", limit: 10 }],
      ["corpus.status", { type: "corpus.status", requestId: "r4", nodeId: "node-router" }],
    ] as const;
    for (const [type, request] of requests) {
      const disposition = table[type];
      if (disposition.kind !== "handler") throw new Error(`${type} must be configured`);
      await (disposition.handle as (message: unknown, handlerContext: RouterHandlerContext) => Promise<void>)(request, connection);
    }
    return messages;
  } finally {
    controller.close();
    consumer.close();
  }
}

void test("corpus read replies carry no publication stamp", async () => {
  const current = await repliesAt(PROTOCOL_VERSION_MIN, new FixedCorpusReader());
  assert.deepEqual(current.map((message) => [message.type, "freshness" in message]), [
    ["corpus.document", false],
    ["corpus.listing", false],
    ["corpus.prefixListing", false],
    ["corpus.state", false],
  ]);
  for (const message of current) parseServerMessage(message);
});
void test("corpus.publication answers with evidence", async () => {
  const consumer = new FeedConsumer([], { heartbeatSilenceMs: 20_000 });
  const leases = new LeaseRegistry({ ttlMs: 20_000, onListenerError: () => undefined });
  const controller = new FeedLeaseRouterController(consumer, leases, () => undefined, { corpusPublication: source(LAG) });
  try {
    const disposition = controller.createDispositionTable()["corpus.publication"];
    if (disposition.kind !== "handler") throw new Error("corpus.publication must be configured");
    const messages: ServerMessage[] = [];
    const connection = context(PROTOCOL_VERSION_MIN, messages);
    controller.openConnection(connection);
    await disposition.handle({ type: "corpus.publication", requestId: "publication", canonicalNodeId: CANONICAL_NODE }, connection);
    assert.deepEqual(messages, [{ type: "corpus.publication.state", requestId: "publication", canonicalNodeId: CANONICAL_NODE,
      evidence: { kind: "no-sample", reason: "canonical-not-connected" } }]);
  } finally {
    controller.close();
    consumer.close();
  }
});
