import assert from "node:assert/strict";
import test from "node:test";
import { clientMessageSchema, serverMessageSchema, wireMessageTable } from "../src/index.ts";
import { PROTOCOL_VERSION_MAX } from "../src/protocol.ts";
import { parseConnectorFrame, serializeFrame } from "../src/fleet.ts";

const itemRead = {
  type: "transcript.item.read",
  requestId: "item-1",
  nodeId: "node-agents",
  sessionId: "5b1c2d3e-0000-4000-8000-00000000abcd",
  vendor: "claude",
  itemId: "tool-0123456789abcdef0123456789abcdef",
  offset: 131_000,
} as const;

const chunk = {
  type: "transcript.item.chunk",
  requestId: "item-1",
  nodeId: "node-agents",
  sessionId: itemRead.sessionId,
  itemId: itemRead.itemId,
  text: "é\n",
  nextOffset: 131_003,
  totalBytes: 1_033_893,
  last: false,
} as const;

void test("browser protocol 25 carries the item read, the uplink item read's fields bounded as the uplink bounds them", () => {
  // Test contract corrected because: version 25 introduced the read and every later version keeps it (CAI-2040 is 26).
  assert.ok(PROTOCOL_VERSION_MAX >= 25);
  assert.deepEqual(clientMessageSchema.parse(itemRead), itemRead);
  assert.deepEqual(Object.keys(wireMessageTable["transcript.item.read"].fields).sort(), [
    "itemId", "nodeId", "offset", "requestId", "sessionId", "type", "vendor",
  ]);
  for (const invalid of [
    { ...itemRead, offset: -1 },
    { ...itemRead, offset: 1.5 },
    { ...itemRead, itemId: "" },
    { ...itemRead, sessionId: "" },
    { ...itemRead, vendor: "no-such-agent" },
  ]) {
    assert.equal(clientMessageSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
  assert.equal(clientMessageSchema.parse({ ...itemRead, vendor: "gemini" }).type, "transcript.item.read");
  assert.equal(clientMessageSchema.parse({ ...itemRead, vendor: "muse" }).type, "transcript.item.read");
  assert.equal(clientMessageSchema.parse({ ...itemRead, offset: 0 }).type, "transcript.item.read");
});

void test("a chunk the uplink parser accepts reaches the browser unchanged, and a chunk past its own total is refused", () => {
  const frame = parseConnectorFrame(serializeFrame({
    type: "connector.action.reply",
    requestId: "uplink-1",
    action: "transcript.item.read",
    outcome: "ok",
    result: { text: chunk.text, nextOffset: chunk.nextOffset, totalBytes: chunk.totalBytes, last: chunk.last },
  }));
  assert.ok(frame.type === "connector.action.reply" && frame.action === "transcript.item.read" && frame.outcome === "ok");
  const relayed = { ...chunk, ...frame.result };
  assert.deepEqual(serverMessageSchema.parse(relayed), chunk);
  const emptyOutput = { ...chunk, text: "", nextOffset: 0, totalBytes: 0, last: true };
  assert.deepEqual(serverMessageSchema.parse(emptyOutput), emptyOutput);
  assert.equal(serverMessageSchema.safeParse({ ...chunk, nextOffset: chunk.totalBytes + 1 }).success, false);
  assert.equal(serverMessageSchema.safeParse({ ...chunk, totalBytes: -1 }).success, false);
});
