import assert from "node:assert/strict";
import test from "node:test";
import fc from "fast-check";
import {
  decodeBoundPayload, decodeBudgetPayload, encodeBoundPayload, encodeBudgetPayload, encodeFrame, FRAME_KINDS, FrameDecoder, FrameError, MAX_DIAGNOSTIC_BYTES, MAX_FRAME_BYTES,
  type Frame, type FrameKind,
} from "../src/windows-atomic-frame.ts";
import { terminalAck, terminalDigest } from "../src/windows-atomic-terminal.ts";

const RUN_ID = "067910a4-0437-43d9-bcce-d3e0ecca4302";
const OTHER_RUN_ID = "167910a4-0437-43d9-bcce-d3e0ecca4302";
const RUN_HEX = "067910a4043743d9bcced3e0ecca4302";
// Assembled by hand from the format: length, version, kind, run, sequence, payload length, payload. The digest comes from openssl.
const TERMINAL_BODY_HEX = `0108${RUN_HEX}0300000000000000` + "04000000" + "646f6e65";
const TERMINAL_FRAME_HEX = `22000000${TERMINAL_BODY_HEX}`;
const TERMINAL_DIGEST_HEX = "3646dcd194fba4b903d0b510341b2d5e42a3e4496f804b9a4b65891458c570ca";

// Written out by hand from the layout, not read from the table under test: one kind byte per frame kind.
const KIND_CODES: readonly (readonly [kind: FrameKind, code: number])[] = [
  ["server-hello", 1], ["client-proof", 2], ["server-proof", 3], ["budget", 4], ["budget-bound", 5],
  ["staged", 6], ["staged-ack", 7], ["terminal", 8], ["terminal-ack", 9], ["fault", 10],
  ["launch", 11], ["ready", 12], ["request", 13], ["armed", 14], ["complete", 15], ["next", 16], ["end-input", 17], ["cancel", 18], ["permit", 19], ["resumed", 20],
];
const KIND_CODE = new Map(KIND_CODES);

const frame = (kind: FrameKind, sequence: bigint, payload: Buffer | string = "", runId = RUN_ID): Frame => ({ kind, runId, sequence, payload: Buffer.from(payload) });
const decodeAll = (bytes: Buffer, first = 1n): Frame[] => {
  const decoder = new FrameDecoder(RUN_ID, first);
  const frames = decoder.push(bytes);
  decoder.finish();
  return frames;
};
const refuses = (bytes: Buffer, first = 1n): void => {
  assert.throws(() => decodeAll(bytes, first), FrameError, bytes.subarray(0, 40).toString("hex"));
};

/** A second reader of the layout, sharing nothing with the decoder under test. */
function readByHand(bytes: Buffer): Readonly<{ kindCode: number; run: string; sequence: bigint; payload: Buffer }> {
  const length = bytes[0]! + bytes[1]! * 256 + bytes[2]! * 65_536 + bytes[3]! * 16_777_216;
  assert.equal(bytes.byteLength, 4 + length);
  assert.equal(bytes[4], 1);
  let sequence = 0n;
  for (let index = 7; index >= 0; index -= 1) sequence = sequence * 256n + BigInt(bytes[4 + 18 + index]!);
  const payloadLength = bytes[4 + 26]! + bytes[4 + 27]! * 256 + bytes[4 + 28]! * 65_536 + bytes[4 + 29]! * 16_777_216;
  assert.equal(payloadLength, length - 30);
  return { kindCode: bytes[5]!, run: bytes.subarray(6, 22).toString("hex"), sequence, payload: bytes.subarray(34) };
}

void test("a terminal frame is exactly the hand-assembled bytes, and decodes back from them", () => {
  const terminal = frame("terminal", 3n, "done");
  assert.equal(encodeFrame(terminal).toString("hex"), TERMINAL_FRAME_HEX);
  assert.deepEqual(decodeAll(Buffer.from(TERMINAL_FRAME_HEX, "hex"), 3n), [terminal]);
  assert.equal(terminalDigest(terminal).toString("hex"), TERMINAL_DIGEST_HEX);
});

void test("frames round trip for arbitrary payloads, whole or split anywhere, against a reader that shares no code", () => {
  const kinds = Object.keys(FRAME_KINDS) as FrameKind[];
  const arbitrary = fc.record({
    kind: fc.constantFrom(...kinds.filter((kind) => kind !== "fault")), payload: fc.uint8Array({ maxLength: 3_000 }),
    cuts: fc.array(fc.nat({ max: 3_100 }), { maxLength: 6 }),
  });
  fc.assert(fc.property(arbitrary, fc.constantFrom(1n, 2n, 1n << 40n), ({ kind, payload, cuts }, first) => {
    const original = frame(kind, first, Buffer.from(payload));
    const bytes = encodeFrame(original);
    const hand = readByHand(bytes);
    assert.deepEqual([hand.kindCode, hand.run, hand.sequence, hand.payload.toString("hex")], [KIND_CODE.get(kind), RUN_ID.replaceAll("-", ""), first, Buffer.from(payload).toString("hex")]);
    const decoder = new FrameDecoder(RUN_ID, first);
    const points = [0, ...[...new Set(cuts.map((cut) => Math.min(cut, bytes.byteLength)))].sort((left, right) => left - right), bytes.byteLength];
    const found = points.slice(1).flatMap((end, index) => decoder.push(bytes.subarray(points[index], end)));
    decoder.finish();
    assert.deepEqual(found, [original]);
  }));
  const two = decodeAll(Buffer.concat([encodeFrame(frame("budget", 1n, "a")), encodeFrame(frame("staged", 2n, "b"))]));
  assert.deepEqual(two.map((read) => [read.kind, read.sequence]), [["budget", 1n], ["staged", 2n]]);
});

void test("the largest frame passes and one byte more is refused", () => {
  const largest = frame("staged", 1n, Buffer.alloc(MAX_FRAME_BYTES - 30, 7));
  assert.equal(encodeFrame(largest).byteLength, 4 + MAX_FRAME_BYTES);
  assert.deepEqual(decodeAll(encodeFrame(largest)), [largest]);
  assert.throws(() => encodeFrame(frame("staged", 1n, Buffer.alloc(MAX_FRAME_BYTES - 29))), FrameError);
});

void test("a frame that is empty, oversized, truncated, foreign, repeated, stale, skipped or inconsistent never decodes", () => {
  const good = encodeFrame(frame("budget", 1n, "x"));
  const patched = (offset: number, value: number): Buffer => {
    const copy = Buffer.from(good);
    copy[offset] = value;
    return copy;
  };
  const withLength = (length: number): Buffer => {
    const copy = Buffer.from(good);
    copy.writeUInt32LE(length, 0);
    return copy;
  };
  refuses(Buffer.from([0, 0, 0, 0]));
  refuses(withLength(0));
  assert.throws(() => new FrameDecoder(RUN_ID).push(withLength(MAX_FRAME_BYTES + 1).subarray(0, 4)), /out of range/u, "refused on the length alone, before any body is buffered");
  refuses(withLength(29).subarray(0, 4 + 29));
  refuses(patched(4, 2));
  for (const kind of [0, 21, 255]) refuses(patched(5, kind));
  refuses(patched(6, good[6]! ^ 0xff));
  refuses(encodeFrame(frame("budget", 1n, "x", OTHER_RUN_ID)));
  refuses(Buffer.concat([good, good]));
  refuses(encodeFrame(frame("budget", 1n, "x")), 2n);
  refuses(encodeFrame(frame("budget", 3n, "x")), 2n);
  refuses(patched(4 + 26, 2));
  refuses(patched(4 + 26, 0));
  const fault = (payload: Buffer): Buffer => {
    const body = encodeFrame(frame("budget", 1n, payload));
    body[5] = FRAME_KINDS.fault;
    return body;
  };
  refuses(fault(Buffer.from([0xff, 0xfe])));
  refuses(fault(Buffer.alloc(MAX_DIAGNOSTIC_BYTES + 1, 97)));
  assert.equal(decodeAll(fault(Buffer.alloc(MAX_DIAGNOSTIC_BYTES, 97)))[0]?.payload.byteLength, MAX_DIAGNOSTIC_BYTES);
  for (const cut of [1, 3, 4, 20, good.byteLength - 1]) {
    const decoder = new FrameDecoder(RUN_ID);
    assert.deepEqual(decoder.push(good.subarray(0, cut)), []);
    assert.throws(() => decoder.finish(), /inside a frame/u, String(cut));
  }
  const poisoned = new FrameDecoder(RUN_ID);
  assert.throws(() => poisoned.push(patched(4, 2)), FrameError);
  assert.throws(() => poisoned.push(good), /already failed/u);
  assert.throws(() => poisoned.finish(), FrameError);
});


void test("a stream that ends inside a frame poisons the decoder, so the rest of the frame is never accepted", () => {
  const good = encodeFrame(frame("budget", 1n, "x"));
  for (const cut of [1, 3, 4, 5, 20, good.byteLength - 1]) {
    const decoder = new FrameDecoder(RUN_ID);
    assert.deepEqual(decoder.push(good.subarray(0, cut)), []);
    assert.throws(() => decoder.finish(), /inside a frame/u, String(cut));
    assert.throws(() => decoder.push(good.subarray(cut)), /already failed/u, `rest after ${String(cut)}`);
    assert.throws(() => decoder.finish(), FrameError, `second finish after ${String(cut)}`);
  }
  const whole = new FrameDecoder(RUN_ID);
  assert.equal(whole.push(good).length, 1);
  assert.doesNotThrow(() => whole.finish());
  assert.doesNotThrow(() => new FrameDecoder(RUN_ID).finish());
});

void test("no refusal repeats the bytes it refused", () => {
  const secret = "SECRET-PAYLOAD-0d6f3a";
  const damaged = encodeFrame(frame("fault", 1n, secret));
  damaged[4] = 9;
  try {
    decodeAll(damaged);
    assert.fail("decoded");
  } catch (error) {
    assert.ok(error instanceof FrameError);
    assert.equal(error.message.includes(secret), false);
  }
});

void test("budget and bound payloads round trip, and any other size or an unsafe integer is refused", () => {
  const transfer = { runRemaining: 179_600, callerRemaining: 29_600, bootstrapRemaining: 29_000, graceMs: 10_000 };
  assert.deepEqual(decodeBudgetPayload(encodeBudgetPayload(transfer)), transfer);
  const bound = { nativeOrigin: 50_000, callerUntil: 79_600, runUntil: 79_000, bootstrapUntil: 78_000, maxCleanupUntil: 89_000 };
  assert.deepEqual(decodeBoundPayload(encodeBoundPayload(bound)), bound);
  for (const size of [0, 27, 29]) assert.throws(() => decodeBudgetPayload(Buffer.alloc(size)), FrameError);
  for (const size of [0, 39, 41]) assert.throws(() => decodeBoundPayload(Buffer.alloc(size)), FrameError);
  const huge = encodeBudgetPayload(transfer);
  huge.writeBigUInt64LE(1n << 60n, 0);
  assert.throws(() => decodeBudgetPayload(huge), /range/u);
  const hugeBound = encodeBoundPayload(bound);
  hugeBound.writeBigUInt64LE(1n << 63n, 32);
  assert.throws(() => decodeBoundPayload(hugeBound), /range/u);
});

type Override<Shape> = readonly (readonly [name: string, override: Partial<Shape>])[];

void test("a wire budget is held to the limits budgetTransfer guarantees, at each edge and one past it", () => {
  const base = { runRemaining: 100_000, callerRemaining: 50_000, bootstrapRemaining: 30_000, graceMs: 100 };
  const wire = (override: Partial<typeof base>): Buffer => {
    const values = { ...base, ...override };
    const payload = Buffer.alloc(28);
    payload.writeBigUInt64LE(BigInt(values.runRemaining), 0);
    payload.writeBigUInt64LE(BigInt(values.callerRemaining), 8);
    payload.writeBigUInt64LE(BigInt(values.bootstrapRemaining), 16);
    payload.writeUInt32LE(values.graceMs, 24);
    return payload;
  };
  const accepted: Override<typeof base> = [
    ["the base budget", {}], ["run at its limit", { runRemaining: 7_200_000, callerRemaining: 7_200_000 }], ["run of 1", { runRemaining: 1, callerRemaining: 1, bootstrapRemaining: 1 }],
    ["grace of 4", { graceMs: 4 }], ["grace of 10000", { graceMs: 10_000 }], ["bootstrap equal to the run left", { runRemaining: 100, bootstrapRemaining: 100 }],
    ["bootstrap equal to the caller left", { callerRemaining: 50, bootstrapRemaining: 50 }], ["a caller budget far past the run", { callerRemaining: Number.MAX_SAFE_INTEGER }],
  ];
  const refused: Override<typeof base> = [
    ["run of 0", { runRemaining: 0 }], ["run one past its limit", { runRemaining: 7_200_001 }], ["a 31-year run", { runRemaining: 1e12, callerRemaining: 1e12, graceMs: 4_000_000_000 }],
    ["caller of 0", { callerRemaining: 0 }], ["bootstrap of 0", { bootstrapRemaining: 0 }], ["bootstrap one past 30000", { runRemaining: 180_000, callerRemaining: 180_000, bootstrapRemaining: 30_001 }],
    ["bootstrap one past the run left", { runRemaining: 100, bootstrapRemaining: 101 }], ["bootstrap one past the caller left", { callerRemaining: 50, bootstrapRemaining: 51 }],
    ["grace of 0", { graceMs: 0 }], ["grace of 3", { graceMs: 3 }], ["grace one past 10000", { graceMs: 10_001 }], ["the largest grace", { graceMs: 2 ** 32 - 1 }],
  ];
  for (const [name, override] of accepted) assert.deepEqual(decodeBudgetPayload(wire(override)), { ...base, ...override }, name);
  for (const [name, override] of refused) assert.throws(() => decodeBudgetPayload(wire(override)), FrameError, name);
});

void test("a wire bound is held to the ordering and limits nativeBounds guarantees, at each edge and one past it", () => {
  const base = { nativeOrigin: 50_000, callerUntil: 79_600, runUntil: 79_000, bootstrapUntil: 78_000, maxCleanupUntil: 89_000 };
  const wire = (override: Partial<typeof base>): Buffer => {
    const values = { ...base, ...override };
    const payload = Buffer.alloc(40);
    [values.nativeOrigin, values.callerUntil, values.runUntil, values.bootstrapUntil, values.maxCleanupUntil].forEach((value, index) => payload.writeBigUInt64LE(BigInt(value), index * 8));
    return payload;
  };
  const accepted: Override<typeof base> = [
    ["the base bound", {}], ["run equal to the caller's", { runUntil: 79_600, maxCleanupUntil: 89_600 }], ["bootstrap equal to the run", { bootstrapUntil: 79_000 }],
    ["bootstrap one after the origin", { bootstrapUntil: 50_001 }], ["a run of 7200000 from the origin", { runUntil: 7_250_000, callerUntil: 7_300_000, maxCleanupUntil: 7_260_000 }],
    ["a bootstrap of 30000 from the origin", { bootstrapUntil: 80_000, runUntil: 90_000, callerUntil: 95_000, maxCleanupUntil: 100_000 }],
    ["a cleanup window of 4", { maxCleanupUntil: 79_004 }], ["a cleanup window of 10000", { maxCleanupUntil: 89_000 }],
  ];
  const refused: Override<typeof base> = [
    ["run one past the caller's", { runUntil: 79_601, maxCleanupUntil: 89_601 }], ["bootstrap one past the run", { bootstrapUntil: 79_001 }],
    ["bootstrap at the origin", { bootstrapUntil: 50_000 }], ["bootstrap before the origin", { bootstrapUntil: 49_999 }], ["an origin past the bounds", { nativeOrigin: 90_000 }],
    ["a run of 7200001 from the origin", { runUntil: 7_250_001, callerUntil: 7_300_000, maxCleanupUntil: 7_260_001 }],
    ["a bootstrap of 30001 from the origin", { bootstrapUntil: 80_001, runUntil: 90_000, callerUntil: 95_000, maxCleanupUntil: 100_000 }],
    ["a cleanup window of 3", { maxCleanupUntil: 79_003 }], ["a cleanup window of 0", { maxCleanupUntil: 79_000 }], ["a cleanup window that ends before the run", { maxCleanupUntil: 78_999 }],
    ["a cleanup window of 10001", { maxCleanupUntil: 89_001 }],
  ];
  for (const [name, override] of accepted) assert.deepEqual(decodeBoundPayload(wire(override)), { ...base, ...override }, name);
  for (const [name, override] of refused) assert.throws(() => decodeBoundPayload(wire(override)), FrameError, name);
});

void test("the acknowledgement names the terminal sequence and its digest, and changes with any byte of the terminal frame", () => {
  const terminal = frame("terminal", 3n, "done");
  const ack = terminalAck(terminal, 2n);
  assert.deepEqual([ack.kind, ack.runId, ack.sequence], ["terminal-ack", RUN_ID, 2n]);
  assert.equal(ack.payload.subarray(0, 8).toString("hex"), "0300000000000000");
  assert.equal(ack.payload.subarray(8).toString("hex"), TERMINAL_DIGEST_HEX);
  assert.deepEqual(decodeAll(encodeFrame(ack), 2n), [ack]);
  const changed = [frame("terminal", 4n, "done"), frame("terminal", 3n, "dond"), frame("terminal", 3n, "done "), frame("terminal", 3n, "done", OTHER_RUN_ID)];
  for (const other of changed) assert.notEqual(terminalDigest(other).toString("hex"), TERMINAL_DIGEST_HEX);
  assert.throws(() => terminalDigest(frame("staged", 3n, "done")), /terminal/u);
  fc.assert(fc.property(fc.uint8Array({ minLength: 1, maxLength: 64 }), fc.nat({ max: 63 }), (payload, index) => {
    const flipped = Buffer.from(payload);
    flipped[index % flipped.byteLength] = flipped[index % flipped.byteLength]! ^ 1;
    assert.notEqual(terminalDigest(frame("terminal", 1n, Buffer.from(payload))).toString("hex"), terminalDigest(frame("terminal", 1n, flipped)).toString("hex"));
  }));
});
