import assert from "node:assert/strict";
import test from "node:test";
import { CORPUS_READER_MEMORY_META_KEY } from "@cairn/contract";
import { withReaderMemory } from "../src/reader-memory.ts";

void test("a tool result carries the reader's memory, and no other message does", () => {
  const reply = { jsonrpc: "2.0" as const, id: 1, result: { content: [], _meta: { kept: 1 } } };
  assert.deepEqual(withReaderMemory(reply, 7), { ...reply, result: { content: [], _meta: { kept: 1, [CORPUS_READER_MEMORY_META_KEY]: 7 } } });
  const other = { jsonrpc: "2.0" as const, id: 2, result: { tools: [] } };
  assert.equal(withReaderMemory(other, 7), other);
});
