import assert from "node:assert/strict";
import test from "node:test";
import { clientMessageSchema, errorSchema, serverMessageSchema, wireMessageTable } from "../src/index.ts";
import type { FieldDefinition } from "../src/index.ts";
import { parseConnectorFrame, serializeFrame } from "../src/fleet.ts";

function enumValues(definition: FieldDefinition | undefined): readonly string[] {
  assert.ok(definition !== undefined && definition.kind === "enum");
  return definition.values;
}

const read = {
  type: "transcript.read",
  requestId: "read-1",
  nodeId: "node-agents",
  sessionId: "5b1c2d3e-0000-4000-8000-00000000abcd",
  vendor: "codex",
  direction: "after",
  limit: 50,
} as const;

// Written out by hand, one of each kind, as the connector's uplink parser accepts them.
const uplinkItems = [
  { kind: "you", itemId: "a", revision: 0, recordedAt: "2026-09-29T12:00:00Z", text: "", clip: { clipped: false }, abandoned: true },
  { kind: "agent", itemId: "b", revision: 3, recordedAt: null, text: "done", clip: { clipped: true, shownBytes: 4, totalBytes: 9 }, abandoned: false },
  { kind: "tool", itemId: "c", revision: 1, recordedAt: null, toolName: "Bash", inputSummary: "", text: null, clip: { clipped: false }, abandoned: false },
  { kind: "divider", itemId: "d", revision: 0, recordedAt: null, reason: "rewind" },
] as const;

void test("the browser transcript read carries the uplink read's fields, bounded as the uplink bounds them", () => {
  assert.deepEqual(clientMessageSchema.parse(read), read);
  assert.deepEqual(clientMessageSchema.parse({ ...read, cursor: "opaque" }), { ...read, cursor: "opaque" });
  assert.deepEqual(Object.keys(wireMessageTable["transcript.read"].fields).sort(), [
    "cursor", "direction", "limit", "nodeId", "requestId", "sessionId", "type", "vendor",
  ]);
  assert.deepEqual(enumValues(wireMessageTable["transcript.read"].fields.vendor), ["claude", "codex", "gemini", "muse"]);
  assert.deepEqual(enumValues(wireMessageTable["transcript.read"].fields.direction), ["before", "after"]);
  for (const invalid of [
    { ...read, limit: 0 },
    { ...read, limit: 201 },
    { ...read, cursor: "" },
    { ...read, sessionId: "" },
    { ...read, vendor: "no-such-agent" },
    { ...read, direction: "sideways" },
  ]) {
    assert.equal(clientMessageSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
  assert.equal(clientMessageSchema.parse({ ...read, vendor: "gemini" }).type, "transcript.read");
  assert.equal(clientMessageSchema.parse({ ...read, vendor: "muse" }).type, "transcript.read");
  assert.equal(clientMessageSchema.parse({ ...read, limit: 200 }).type, "transcript.read");
});

void test("every item kind the uplink parser accepts reaches the browser page unchanged", () => {
  const frame = parseConnectorFrame(serializeFrame({
    type: "connector.action.reply",
    requestId: "uplink-1",
    action: "transcript.read",
    outcome: "ok",
    result: { items: uplinkItems, cursor: "next", reachedEnd: false },
  }));
  assert.ok(frame.type === "connector.action.reply" && frame.action === "transcript.read" && frame.outcome === "ok");
  const page = {
    type: "transcript.page",
    requestId: "read-1",
    nodeId: "node-agents",
    sessionId: read.sessionId,
    items: frame.result.items,
    cursor: frame.result.cursor,
    reachedEnd: frame.result.reachedEnd,
  };
  assert.deepEqual(serverMessageSchema.parse(page), page);
});

void test("a history page names a prompt's sent images, and only with a known state and type", () => {
  const image = { id: "0123456789abcdef-1", type: "png", sizeBytes: 9, state: "gone" };
  const parse = (images: unknown) => serverMessageSchema.safeParse({
    type: "transcript.page",
    requestId: "read-1",
    nodeId: "node-agents",
    sessionId: read.sessionId,
    items: [{ ...uplinkItems[0], images }], cursor: "next", reachedEnd: false,
  });
  const page = parse([image, { ...image, type: "jpeg", state: "not-kept" }]).data;
  assert.deepEqual(page?.type === "transcript.page" && page.items[0]?.kind === "you" && page.items[0].images?.map(({ state }) => state), ["gone", "not-kept"]);
  for (const wrong of [{ ...image, state: "lost" }, { ...image, type: "gif" }, { ...image, sizeBytes: 0 }]) assert.equal(parse([wrong]).success, false, JSON.stringify(wrong));
});

void test("a history page names a prompt's sends", () => {
  const parse = (sends: unknown) => serverMessageSchema.safeParse({
    type: "transcript.page", requestId: "read-1", nodeId: "node-agents", sessionId: read.sessionId,
    items: [{ ...uplinkItems[0], sends }], cursor: "next", reachedEnd: false,
  });
  const page = parse(["0123456789abcdef"]).data;
  assert.deepEqual(page?.type === "transcript.page" && page.items[0]?.kind === "you" && page.items[0].sends, ["0123456789abcdef"]);
  assert.equal(parse([""]).success, false);
});

void test("transcriptRefusal names the reader's refusal on transcript-refused and on no other code", () => {
  assert.deepEqual(enumValues(wireMessageTable.error.fields.transcriptRefusal), [
    "vendor-unsupported",
    "cursor-stale",
    "reader-unavailable",
    "reader-version-unsupported",
    "output-unavailable",
  ]);
  const refusal = { type: "error", requestId: "read-1", code: "transcript-refused", message: "refused" } as const;
  assert.equal(errorSchema.safeParse(refusal).success, false);
  assert.equal(errorSchema.safeParse({ ...refusal, transcriptRefusal: "cursor-stale" }).success, true);
  assert.equal(errorSchema.safeParse({ ...refusal, code: "too-soon", transcriptRefusal: "cursor-stale" }).success, false);
  assert.equal(errorSchema.safeParse({ ...refusal, code: "too-soon" }).success, true);
  assert.equal(errorSchema.safeParse({ ...refusal, code: "reply-over-cap" }).success, true);
});
