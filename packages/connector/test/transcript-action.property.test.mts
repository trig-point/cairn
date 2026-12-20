import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  type ConnectorActionReplyFrame,
  type ConnectorActionRequestFrame,
  type TranscriptItem,
} from "@cairn/contract/fleet";
import { ActionExecutor } from "../src/actions/executor.ts";
import { TranscriptReaderRegistry } from "../src/transcript/registry.ts";
import { ListReader } from "./support/transcript-fixtures.mts";

const NODE_ID = "node-a";

// Quotes, backslashes and control characters grow under JSON escaping, and multi-byte characters
// make a byte clip land inside a character, so both are drawn on purpose.
// fast-check draws short values by default, so the long texts that must be clipped are drawn at full size.
const textArbitrary = fc.oneof(
  fc.string({ maxLength: 40 }),
  fc.string({ maxLength: 900, size: "max" }),
  fc.string({ unit: "grapheme", maxLength: 400, size: "max" }),
  fc.array(fc.constantFrom("\"", "\\", "\n", "\u0001", "é", "😀", "a"), { maxLength: 700, size: "max" })
    .map((parts) => parts.join("")),
);

function itemArbitrary(index: number): fc.Arbitrary<TranscriptItem> {
  const base = { itemId: `item-${index}`, revision: 0, recordedAt: null };
  return fc.oneof(
    fc.record({ kind: fc.constantFrom("you" as const, "agent" as const), text: textArbitrary, abandoned: fc.boolean() })
      .map((fields) => ({ ...base, ...fields, clip: { clipped: false as const } })),
    fc.record({
      text: fc.option(textArbitrary, { nil: null }),
      // Fixed display fields can outgrow the frame on their own; the page must still move past them.
      inputSummary: fc.oneof(fc.string({ maxLength: 40 }), textArbitrary, fc.string({ minLength: 2_000, maxLength: 6_000 })),
      toolName: fc.oneof(fc.constant("Bash"), fc.string({ minLength: 1, maxLength: 5_000, size: "max" })),
      abandoned: fc.boolean(),
    }).map((fields) => ({ ...base, kind: "tool" as const, ...fields, clip: { clipped: false as const } })),
    fc.constantFrom("compaction" as const, "rewind" as const).map((reason) => ({ ...base, kind: "divider" as const, reason })),
  );
}

const sourceArbitrary = fc.integer({ min: 0, max: 40 })
  .chain((length) => fc.tuple(...Array.from({ length }, (_unused, index) => itemArbitrary(index))));

async function readPage(
  executor: ActionExecutor,
  requestId: string,
  payload: Readonly<Record<string, unknown>>,
): Promise<Readonly<{ reply: ConnectorActionReplyFrame; serialized: string }>> {
  const frames: string[] = [];
  executor.receive({
    type: "connector.action.request",
    requestId,
    nodeId: NODE_ID,
    budgetMs: 5_000,
    fence: 1,
    daemonGeneration: 1,
    action: "transcript.read",
    payload: { sessionId: "session-a", vendor: "claude", ...payload },
  } as ConnectorActionRequestFrame, { send: (text) => frames.push(text) });
  for (let round = 0; round < 20 && frames.length === 0; round += 1) {
    await Promise.resolve();
  }
  assert.equal(frames.length, 1, "the executor answered the page request");
  const serialized = frames[0] ?? "";
  return { reply: JSON.parse(serialized) as ConnectorActionReplyFrame, serialized };
}

void test("frame budget: every reply fits the frame, every inline text fits the clip, and a walk yields every item once", async () => {
  await fc.assert(
    fc.asyncProperty(
      sourceArbitrary,
      fc.integer({ min: 64, max: 512 }),
      fc.integer({ min: 700, max: 4_096 }),
      fc.integer({ min: 1, max: 200 }),
      fc.constantFrom("before" as const, "after" as const),
      async (source, inlineClipBytes, frameExtraBytes, limit, direction) => {
        const replyFrameBytes = inlineClipBytes + frameExtraBytes;
        const executor = new ActionExecutor({
          nodeId: NODE_ID,
          client: { request: () => Promise.reject(new Error("a transcript read never asks the daemon")) },
          maxBudgetMilliseconds: 5_000,
          maxOutstandingActions: 4,
          isCurrentLink: () => true,
          transcripts: {
            registry: new TranscriptReaderRegistry({ claude: new ListReader(source) }),
            inlineClipBytes,
            replyFrameBytes,
          },
          controlBufferedBytes: () => 0,
        });
        const walked: string[] = [];
        let cursor: string | undefined;
        for (let pageNumber = 0; pageNumber <= source.length + 1; pageNumber += 1) {
          const { reply, serialized } = await readPage(executor, `page-${pageNumber}`, {
            direction,
            limit,
            ...(cursor === undefined ? {} : { cursor }),
          });
          assert.equal(reply.outcome, "ok");
          if (reply.outcome !== "ok" || reply.action !== "transcript.read") {
            return;
          }
          assert.ok(Buffer.byteLength(serialized, "utf8") <= replyFrameBytes, "the reply fits the frame");
          for (const item of reply.result.items) {
            if (item.kind !== "divider" && item.text !== null) {
              assert.ok(Buffer.byteLength(item.text, "utf8") <= inlineClipBytes, "the inline text fits the clip");
              if (item.clip.clipped) {
                assert.equal(Buffer.byteLength(item.text, "utf8"), item.clip.shownBytes);
                assert.ok(item.clip.shownBytes < item.clip.totalBytes);
              }
            }
            walked.push(item.itemId);
          }
          cursor = reply.result.cursor;
          if (reply.result.reachedEnd) {
            break;
          }
          assert.ok(reply.result.items.length > 0, "a page short of the end moves the cursor");
        }
        const expected = source.map((item) => item.itemId);
        assert.deepEqual(walked, direction === "after" ? expected : [...expected].reverse());
        executor.stop();
      },
    ),
    { numRuns: 150 },
  );
});
