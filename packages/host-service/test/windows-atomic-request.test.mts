import assert from "node:assert/strict";
import test from "node:test";
import { MAX_FRAME_BYTES, encodeFrame } from "../src/windows-atomic-frame.ts";
import { launchPayload, requestPayload } from "../src/windows-atomic-request.ts";
import { ATOMIC_TERMINAL_STATUS, readAtomicTerminal } from "../src/windows-atomic-terminal.ts";

const runId = "067910a4-0437-43d9-bcce-d3e0ecca4302";

void test("terminal status holds exactly the four independently specified meanings and refuses every other byte", () => {
  assert.deepEqual(ATOMIC_TERMINAL_STATUS, { normal: 0, unconfirmed: 1, fault: 2, deadline: 124 });
  for (let status = 0; status < 256; status += 1) {
    const payload = Buffer.alloc(14); payload[0] = status; payload[13] = 1; payload.writeBigUInt64LE(10n, 1); payload.writeUInt32LE(0xc0000005, 9);
    const frame = { kind: "terminal" as const, runId, sequence: 1n, payload };
    if ([0, 1, 2, 124].includes(status)) assert.equal(readAtomicTerminal(frame).workerExit, 0xc0000005);
    else assert.throws(() => readAtomicTerminal(frame), /status is invalid/u);
  }
  for (const size of [0, 13, 15]) assert.throws(() => readAtomicTerminal({ kind: "terminal", runId, sequence: 1n, payload: Buffer.alloc(size) }), /payload/u);
  const payload = Buffer.alloc(14);
  payload.writeBigUInt64LE(10n, 1);
  assert.throws(() => readAtomicTerminal({ kind: "terminal", runId, sequence: 1n, payload }), /observations/u);
  payload[0] = 1;
  assert.deepEqual(readAtomicTerminal({ kind: "terminal", runId, sequence: 1n, payload }), { status: 1, cleanupUntil: 10, workerExit: 0, folderRemoved: false });
  for (const invalid of [2, 255]) {
    payload[13] = invalid;
    assert.throws(() => readAtomicTerminal({ kind: "terminal", runId, sequence: 1n, payload }), /observations/u);
  }
  payload[13] = 0;
  payload.writeBigUInt64LE(0n, 1);
  assert.throws(() => readAtomicTerminal({ kind: "terminal", runId, sequence: 1n, payload }), /observations/u);
});

void test("launch and request headers match hand-written bytes and retain large source and binary input", () => {
  assert.equal(launchPayload("x", 100).toString("hex"), "016400000078");
  assert.equal(launchPayload("").toString("hex"), "0000000000");
  assert.equal(requestPayload(2n, 100, Buffer.from([0, 255])).toString("hex"), "02000000000000006400000000ff");
  assert.equal(requestPayload(3n, 100, Buffer.from([255]), 2n).toString("hex"), "0200000000000000030000000000000064000000ff");
  const source = "#".repeat(40_000) + "\nWrite-Output '非ASCII'";
  assert.equal(launchPayload(source).subarray(5).toString("utf8"), source);
  const largest = launchPayload("#".repeat(1_048_576 - 35));
  assert.equal(encodeFrame({ kind: "launch", runId, sequence: 1n, payload: largest }).byteLength, 1_048_580);
  assert.throws(() => launchPayload("#".repeat(1_048_576 - 34)), /over its limit/u);
  for (const completed of [undefined, 1n]) {
    const headerBytes = completed === undefined ? 12 : 20;
    const input = Buffer.alloc(MAX_FRAME_BYTES - 30 - headerBytes, 255);
    const result = requestPayload(2n, 100, input, completed);
    assert.equal(result.byteLength, MAX_FRAME_BYTES - 30);
    assert.deepEqual(result.subarray(headerBytes), input);
    assert.throws(() => requestPayload(2n, 100, Buffer.concat([input, Buffer.of(0)]), completed), /over its limit/u);
  }
});
