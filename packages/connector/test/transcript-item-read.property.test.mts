import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import { parseConnectorFrame, type ConnectorActionReplyFrame } from "@cairn/contract/fleet";
import { ActionExecutor } from "../src/actions/executor.ts";
import { outputSliceOf } from "../src/transcript/indexed-paging.ts";
import type { MaskedText } from "../src/transcript/mask.ts";
import {
  TranscriptReaderRegistry,
  type TranscriptItemOutput,
  type TranscriptItemReadRequest,
  type TranscriptReaderPage,
} from "../src/transcript/registry.ts";

const NODE_ID = "node-a";

// Quotes, backslashes and control characters grow under JSON escaping, and multi-byte characters
// make a byte cut land inside a character, so both are drawn on purpose, at full size.
const bodyArbitrary = fc.oneof(
  fc.string({ maxLength: 50 }),
  fc.string({ unit: "grapheme", maxLength: 3_000, size: "max" }),
  fc.array(fc.constantFrom("\"", "\\", "\n", "\u0001", "é", "中", "😀", "a"), { maxLength: 6_000, size: "max" })
    .map((parts) => parts.join("")),
);

type ChunkedRead = Readonly<{ texts: string[]; offsets: number[]; frameBytes: number[] }>;

/** Reads the body through a real executor whose reply frame is replyFrameBytes, chunk after chunk. */
async function readInChunks(body: string, replyFrameBytes: number): Promise<ChunkedRead> {
  const full = Buffer.from(body, "utf8");
  const reader = {
    read: (): Promise<TranscriptReaderPage> => Promise.resolve({ entries: [], cursor: "end", reachedEnd: true }),
    readItem: (request: TranscriptItemReadRequest): Promise<TranscriptItemOutput> =>
      Promise.resolve(outputSliceOf(body as MaskedText, request.offset, request.maxBytes)),
  };
  const executor = new ActionExecutor({
    nodeId: NODE_ID,
    client: { request: () => Promise.reject(new Error("an item read never asks the daemon")) },
    maxBudgetMilliseconds: 5_000,
    maxOutstandingActions: 4,
    isCurrentLink: () => true,
    transcripts: { registry: new TranscriptReaderRegistry({ codex: reader }), inlineClipBytes: 256, replyFrameBytes },
    controlBufferedBytes: () => 0,
  });
  const read = { texts: [] as string[], offsets: [] as number[], frameBytes: [] as number[] };
  let offset = 0;
  for (let chunk = 0; chunk <= full.length + 1; chunk += 1) {
    const sent = await new Promise<string>((resolve) => {
      executor.receive({
        type: "connector.action.request",
        requestId: `chunk-${String(chunk)}`,
        nodeId: NODE_ID,
        budgetMs: 5_000,
        fence: 1,
        daemonGeneration: 1,
        action: "transcript.item.read",
        payload: { sessionId: "session-a", vendor: "codex", itemId: "item-a", offset },
      }, { send: resolve });
    });
    const reply = parseConnectorFrame(sent) as ConnectorActionReplyFrame;
    assert.ok(reply.outcome === "ok" && reply.action === "transcript.item.read", sent.slice(0, 300));
    read.offsets.push(offset);
    read.texts.push(reply.result.text);
    read.frameBytes.push(Buffer.byteLength(sent, "utf8"));
    if (reply.result.last) {
      assert.equal(reply.result.nextOffset, full.length);
      return read;
    }
    assert.ok(reply.result.nextOffset > offset, "a chunk that is not the last moves forward");
    offset = reply.result.nextOffset;
  }
  throw new Error("the read never reached its last chunk");
}

void test("round trip: the chunks in offset order concatenate to the body, and no chunk frame exceeds the limit", async () => {
  await fc.assert(
    fc.asyncProperty(bodyArbitrary, fc.integer({ min: 300, max: 4_096 }), async (body, replyFrameBytes) => {
      const read = await readInChunks(body, replyFrameBytes);
      assert.deepEqual([...read.offsets].sort((left, right) => left - right), read.offsets);
      assert.equal(read.texts.join(""), body);
      assert.deepEqual(read.frameBytes.filter((bytes) => bytes > replyFrameBytes), []);
    }),
    // Shrinking a failing body re-reads it chunk by chunk thousands of times; the first counterexample is enough.
    { numRuns: 200, endOnFailure: true },
  );
});
