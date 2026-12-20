import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import type { Socket } from "node:net";
import test from "node:test";
import { openReviewFrame, sealReviewFrame } from "../src/local-review-frame.ts";

import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";

const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
const secret = Buffer.alloc(32, 9);
const nonces = { client: "1".repeat(64), server: "2".repeat(64) };
const body = Buffer.from("response");

void test("a complete authenticated reply resolves without transport EOF", options, async () => {
  const stream = new PassThrough();
  const result = openReviewFrame(stream as unknown as Socket, secret, nonces, "reply", body.length, new AbortController().signal);
  const frame = sealReviewFrame(body, secret, nonces, "reply");
  for (const byte of frame) stream.write(Buffer.from([byte]));
  assert.deepEqual(await result, body);
  assert.equal(stream.readableEnded, false);
  stream.destroy();
});

void test("review framing refuses tampered, oversize, and trailing bytes", options, async () => {
  const frame = sealReviewFrame(body, secret, nonces, "reply");
  const changedTag = Buffer.from(frame);
  changedTag[changedTag.length - 1]! ^= 1;
  for (const [bytes, cap] of [[changedTag, body.length], [frame, body.length - 1],
    [Buffer.concat([frame, Buffer.from([0])]), body.length]] as const) {
    const stream = new PassThrough();
    const result = openReviewFrame(stream as unknown as Socket, secret, nonces, "reply", cap, new AbortController().signal);
    stream.write(bytes);
    await assert.rejects(result);
    stream.destroy();
  }
});
