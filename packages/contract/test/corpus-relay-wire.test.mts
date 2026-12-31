import assert from "node:assert/strict";
import test from "node:test";
import {
  CORPUS_MCP_TOOL_NAMES,
  CORPUS_READ_TOOL_NAMES,
  CORPUS_WIRE_READ_TOOL_NAMES,
  SUGGEST_TOPICS_INTERNAL_READ,
} from "../src/corpus-mcp-tools.ts";
import {
  UplinkWireError,
  parseConnectorFrame,
  parseSidecarFrame,
  serializeFrame,
  type ConnectorCorpusReadFrame,
  type ConnectorCorpusReadReplyFrame,
  type ConnectorCorpusServeFrame,
  type ConnectorCorpusWriteReplyFrame,
} from "../src/fleet.ts";

const OPERATION_ID = "caller:relay-operation-1";

function request(payload: Readonly<Record<string, unknown>>, extra: Readonly<Record<string, unknown>> = {}): string {
  return JSON.stringify({
    type: "connector.corpus.write",
    requestId: "relay-1",
    operationId: OPERATION_ID,
    canonicalNodeId: "jetliner",
    payload,
    ...extra,
  });
}

// One payload per kind, written out by hand rather than derived from the contract's kind list.
const PAYLOADS = {
  write: {
    kind: "write",
    relativePath: "_global/personal/cairn/2026-10-12-relay-notes.md",
    content: "# Relay\n",
    topics: ["cairn"],
    create: true,
    status: "Reference",
  },
  update: {
    kind: "update",
    relativePath: "_global/personal/cairn/2026-10-12-relay-notes.md",
    mode: "append-section",
    content: "more\n",
    section: "Notes",
    topics: ["cairn"],
    create: false,
    status: "Reference",
    clearStatus: false,
    expectedSha256: "a".repeat(64),
    allowWipe: true,
  },
  handoffCreate: {
    kind: "handoff-create",
    relativePath: "_global/personal/cairn/handoffs/2026-10-12-relay.md",
    content: "# Handoff\n",
    scope: "cairn",
    summary: "relay handoff",
    status: "active",
  },
  topicProposal: {
    kind: "topic-proposal",
    slug: "corpus-relay",
    title: "Corpus relay",
    description: "member writes",
    seedDocs: ["_global/personal/cairn/2026-10-12-relay-notes.md"],
  },
} as const;

for (const [name, payload] of Object.entries(PAYLOADS)) {
  void test(`connector.corpus.write carries a ${name} payload through the parse unchanged`, () => {
    const frame = parseConnectorFrame(request(payload));
    assert.deepEqual(frame, {
      type: "connector.corpus.write",
      requestId: "relay-1",
      operationId: OPERATION_ID,
      canonicalNodeId: "jetliner",
      payload,
    });
    assert.deepEqual(parseConnectorFrame(serializeFrame(frame)), frame);
  });
}

const REFUSED_PAYLOADS: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]> = [
  ["a source, which only the host stamps", { ...PAYLOADS.write, source: "someone-else" }],
  ["allowSecrets, which would switch off the scan", { ...PAYLOADS.write, allowSecrets: true }],
  ["an operationId inside the payload", { ...PAYLOADS.write, operationId: OPERATION_ID }],
  ["a field the kind does not have", { ...PAYLOADS.write, mode: "replace" }],
  ["an unknown field", { ...PAYLOADS.topicProposal, extra: "x" }],
  ["a fifth kind", { kind: "promote", relativePath: "a.md" }],
  ["a missing required field", { kind: "write", content: "# x\n" }],
];

for (const [name, payload] of REFUSED_PAYLOADS) {
  void test(`connector.corpus.write refuses ${name}`, () => {
    assert.doesNotThrow(() => parseConnectorFrame(request(PAYLOADS.write)));
    assert.throws(() => parseConnectorFrame(request(payload)), UplinkWireError);
  });
}

const REFUSED_FRAMES: ReadonlyArray<readonly [string, Readonly<Record<string, unknown>>]> = [
  ["no operationId", { operationId: undefined }],
  ["an operationId outside the caller ID form", { operationId: "bad id" }],
  ["no canonicalNodeId", { canonicalNodeId: undefined }],
  ["no requestId", { requestId: undefined }],
  ["an unknown top-level field", { nodeId: "mac" }],
];

for (const [name, extra] of REFUSED_FRAMES) {
  void test(`connector.corpus.write refuses a frame with ${name}`, () => {
    assert.doesNotThrow(() => parseConnectorFrame(request(PAYLOADS.write)));
    assert.throws(() => parseConnectorFrame(request(PAYLOADS.write, extra)), UplinkWireError);
  });
}

const WRITTEN = {
  kind: "write",
  stagedRelativePath: "_inbox/_global/personal/cairn/2026-10-12-relay-notes.md",
  promotesTo: "_global/personal/cairn/2026-10-12-relay-notes.md",
  bytesWritten: 120,
  contentSha256: "b".repeat(64),
  writeResult: {},
  updateResult: null,
  handoffResult: null,
} as const;

void test("connector.corpus.write.reply carries a written settlement and an error unchanged", () => {
  const written: ConnectorCorpusWriteReplyFrame = {
    type: "connector.corpus.write.reply",
    requestId: "relay-1",
    operationId: OPERATION_ID,
    result: { outcome: "written", written: WRITTEN },
  };
  assert.deepEqual(parseSidecarFrame(serializeFrame(written)), written);
  const refused: ConnectorCorpusWriteReplyFrame = {
    type: "connector.corpus.write.reply",
    requestId: "relay-1",
    operationId: OPERATION_ID,
    result: {
      outcome: "error",
      code: "corpus-write-refused",
      message: "The canonical machine's publisher refused the write: root-is-snapshot",
      corpusWriteRefusal: "root-is-snapshot",
    },
  };
  assert.deepEqual(parseSidecarFrame(serializeFrame(refused)), refused);
});

void test("a topic published live carries its warnings across in the written facts", () => {
  const written = { ...WRITTEN, kind: "topic-proposal", stagedRelativePath: "_topics/macro.md", promotesTo: "_topics/macro.md",
    writeResult: { topicWarning: "Left out, not found: a.md." } } as const;
  const frame: ConnectorCorpusWriteReplyFrame = { type: "connector.corpus.write.reply", requestId: "relay-1", operationId: OPERATION_ID,
    result: { outcome: "written", written } };
  assert.deepEqual(parseSidecarFrame(serializeFrame(frame)), frame);
});

const READ: ConnectorCorpusReadFrame = {
  type: "connector.corpus.read",
  requestId: "read-1",
  canonicalNodeId: "jetliner",
  tool: "aidb_search",
  arguments: { query: "relay", limit: 100 },
};

void test("section wire reads keep required scope separate and reject unsupported search arguments", () => {
  const scope = { canonicalNodeId: "jetliner", allowedPrefixes: ["notes"], excludedPrefixes: ["notes/private"] };
  const base = { requestId: "section-1", scope };
  const query = "\u{10400}".repeat(512);
  const search = { ...base, type: "corpus.section.search", arguments: { query, pathPrefix: "notes/sub", limit: 2 } };
  for (const frame of [search, { ...base, type: "corpus.section.get", arguments: { path: "notes/doc.md" } },
    { ...base, type: "corpus.section.list", arguments: {} }]) {
    assert.deepEqual(parseSidecarFrame(JSON.stringify(frame)), frame);
  }
  for (const invalid of [undefined, { ...scope, allowedPrefixes: [] }, { ...scope, allowedPrefixes: "notes" },
    { ...scope, protectedPrefixes: [] }]) {
    assert.deepEqual(parseSidecarFrame(JSON.stringify({ ...search, scope: invalid })), { ...search, scope: null });
  }
  for (const arguments_ of [{ query, regex: false }, { query, scope }, { query, other: true }, { query: "" }, { query: query + "x" }]) {
    assert.throws(() => parseSidecarFrame(JSON.stringify({ ...search, arguments: arguments_ })), UplinkWireError);
  }
});

/** An answered read reply whose serialized frame is exactly `bytes` UTF-8 bytes long. */
function answeredReplyOf(bytes: number, isError = false, requestId = "read-1"): ConnectorCorpusReadReplyFrame {
  const empty: ConnectorCorpusReadReplyFrame = { type: "connector.corpus.read.reply", requestId, result: { outcome: "answered", isError, text: "" } };
  const text = "x".repeat(bytes - JSON.stringify(empty).length);
  return { ...empty, result: { outcome: "answered", isError, text } };
}

void test("connector.corpus.read and a reply up to the 1 MiB cap round-trip unchanged", () => {
  assert.deepEqual(parseConnectorFrame(serializeFrame(READ)), READ);
  for (const [bytes, isError] of [[265_168, true], [1_048_576, false]] as const) {
    const reply = answeredReplyOf(bytes, isError);
    assert.equal(Buffer.byteLength(serializeFrame(reply)), bytes);
    assert.deepEqual(parseSidecarFrame(serializeFrame(reply)), reply);
  }
  for (const refusal of ["reply-too-large", "not-canonical-host", "host-corpus-restarting", "read-limit-reached", "path-under-inbox"] as const) {
    const refused: ConnectorCorpusReadReplyFrame = { ...answeredReplyOf(200), result: { outcome: "refused", refusal, message: "refused" } };
    assert.deepEqual(parseSidecarFrame(serializeFrame(refused)), refused);
  }
  const unavailable = { type: "connector.corpus.read.reply", requestId: "read-1", result: { outcome: "refused", refusal: "host-unreachable", canonicalNodeId: "corpus-host", message: "Corpus host corpus-host is unreachable" } } as const;
  assert.deepEqual(parseSidecarFrame(serializeFrame(unavailable)), unavailable);
  for (const canonicalNodeId of [undefined, "", 2]) assert.throws(() => parseSidecarFrame(JSON.stringify({ ...unavailable, result: { ...unavailable.result, canonicalNodeId } })), UplinkWireError);
});

void test("a read reply one byte over the cap becomes reply-too-large for the same request on both sides", () => {
  const oversize = answeredReplyOf(1_048_577, false, "oversize-reply-7");
  const refusal = {
    type: "connector.corpus.read.reply",
    requestId: "oversize-reply-7",
    result: { outcome: "refused", refusal: "reply-too-large", message: "The corpus reply was 1048577 bytes, over the 1048576 byte cap" },
  };
  assert.deepEqual(JSON.parse(serializeFrame(oversize)), refusal);
  assert.deepEqual(parseSidecarFrame(JSON.stringify(oversize)), refusal);
  // Under the cap in characters, over it in bytes: the cap counts what the socket counts.
  const wide = { ...oversize, result: { outcome: "answered", isError: false, text: "é".repeat(600_000) } } as const;
  const wideRefusal = { ...refusal, result: { ...refusal.result, message: `The corpus reply was ${Buffer.byteLength(JSON.stringify(wide))} bytes, over the 1048576 byte cap` } };
  assert.deepEqual(JSON.parse(serializeFrame(wide)), wideRefusal);
  assert.deepEqual(parseSidecarFrame(JSON.stringify(wide)), wideRefusal);
});

void test("the host's serve reply is held to the same cap on its own envelope, and its request round-trips", () => {
  const serve: ConnectorCorpusServeFrame = { type: "connector.corpus.serve", requestId: "host-1", tool: "aidb_get", arguments: { relative_path: "a.md" } };
  assert.deepEqual(parseSidecarFrame(serializeFrame(serve)), serve);
  const empty = { type: "connector.corpus.serve.reply", requestId: "read-1", result: { outcome: "answered", isError: false, text: "" } } as const;
  const serveReplyOf = (bytes: number) => ({ ...empty, result: { ...empty.result, text: "x".repeat(bytes - JSON.stringify(empty).length) } });
  const over = serveReplyOf(1_048_578);
  const refusal = { type: "connector.corpus.serve.reply", requestId: "read-1",
    result: { outcome: "refused", refusal: "reply-too-large", message: "The corpus reply was 1048578 bytes, over the 1048576 byte cap" } };
  assert.deepEqual(JSON.parse(serializeFrame(over)), refusal);
  assert.deepEqual(parseConnectorFrame(JSON.stringify(over)), refusal);
});

void test("both fleet hops preserve valid structured documents and refuse invalid ones", () => {
  const document = { path: "note.md", content: "", redactions: 0, provenance: {
    review: { state: "unknown", basis: "no stamp" }, agentWritten: { value: "unknown", basis: "no stamp" },
    author: { value: null, reason: "no author field" }, source: { value: null, reason: "no provenance stamp" },
  } };
  for (const [type, parse] of [["connector.corpus.serve.reply", parseConnectorFrame], ["connector.corpus.read.reply", parseSidecarFrame]] as const) {
    const frame = { type, requestId: "typed-1", result: { outcome: "answered", isError: false, text: "", structuredContent: document } };
    assert.deepEqual(parse(JSON.stringify(frame)), frame);
    for (const structuredContent of [{ ...document, redactions: -1 }, { ...document, content: "é".repeat(400_000) }]) {
      const reply = parse(JSON.stringify({ ...frame, result: { ...frame.result, structuredContent } }));
      assert.ok(reply.type === type && reply.result.outcome === "refused" && reply.result.refusal === "typed-read-unavailable");
    }
  }
});

const CROSSED_FRAMES: ReadonlyArray<readonly [string, string, (text: string) => unknown]> = [
  ["a write frame offered as a read", request(PAYLOADS.write, { type: "connector.corpus.read" }), parseConnectorFrame],
  ["a read frame offered as a write", JSON.stringify({ ...READ, type: "connector.corpus.write" }), parseConnectorFrame],
  ...["aidb_write", "aidb_update", "create_handoff", "aidb_propose_topic", "cockpit_handoff"].map((tool) =>
    [`a read naming ${tool}, which is not a read tool`, JSON.stringify({ ...READ, tool }), parseConnectorFrame] as const),
  ["a refusal reason outside the five", JSON.stringify({ ...answeredReplyOf(200), result: { outcome: "refused", refusal: "disk-full", message: "x" } }), parseSidecarFrame],
  ["a write reply offered as a read reply", JSON.stringify({ type: "connector.corpus.read.reply", requestId: "read-1", operationId: OPERATION_ID, result: { outcome: "written", written: WRITTEN } }), parseSidecarFrame],
  ["a read reply offered as a write reply", JSON.stringify({ ...answeredReplyOf(200), type: "connector.corpus.write.reply" }), parseSidecarFrame],
  ["an unknown internal read tool", JSON.stringify({ ...READ, tool: "aidb_unknown_internal_read" }), parseConnectorFrame],
  ["an unknown internal serve tool", JSON.stringify({ type: "connector.corpus.serve", requestId: "host-1", tool: "aidb_unknown_internal_read", arguments: {} }), parseSidecarFrame],
];

for (const [name, text, parse] of CROSSED_FRAMES) {
  void test(`the corpus relay refuses ${name}`, () => {
    assert.doesNotThrow(() => parseConnectorFrame(serializeFrame(READ)));
    assert.throws(() => parse(text), UplinkWireError);
  });
}

void test("the internal topic-suggestion read round-trips on read and serve frames without joining agent tool lists", () => {
  assert.equal((CORPUS_MCP_TOOL_NAMES as readonly string[]).includes(SUGGEST_TOPICS_INTERNAL_READ), false);
  assert.equal((CORPUS_READ_TOOL_NAMES as readonly string[]).includes(SUGGEST_TOPICS_INTERNAL_READ), false);
  assert.deepEqual(CORPUS_WIRE_READ_TOOL_NAMES, [
    "aidb_backlinks",
    "aidb_conventions",
    "aidb_disposition_lookup",
    "aidb_find_duplicates",
    "aidb_get",
    "aidb_graph",
    "aidb_recurrence",
    "aidb_search",
    "aidb_suggest_bridges",
    "aidb_suggest_labels",
    "aidb_topics",
    "index_status",
    "knowledge_read",
    "aidb_suggest_topics_for_content",
  ]);
  const internalRead: ConnectorCorpusReadFrame = {
    type: "connector.corpus.read",
    requestId: "suggest-1",
    canonicalNodeId: "jetliner",
    tool: SUGGEST_TOPICS_INTERNAL_READ,
    arguments: { embed_text: "# Notes\n" },
  };
  assert.deepEqual(parseConnectorFrame(serializeFrame(internalRead)), internalRead);
  const internalServe: ConnectorCorpusServeFrame = {
    type: "connector.corpus.serve",
    requestId: "serve-suggest-1",
    tool: SUGGEST_TOPICS_INTERNAL_READ,
    arguments: { embed_text: "# Notes\n" },
  };
  assert.deepEqual(parseSidecarFrame(serializeFrame(internalServe)), internalServe);
});
