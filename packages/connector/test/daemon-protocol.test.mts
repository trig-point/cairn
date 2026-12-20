import assert from "node:assert/strict";
import test from "node:test";
import {
  BincodeReader,
  BincodeWriter,
  DAEMON_PROTOCOL_LAYOUTS,
  DaemonProtocolError,
  decodeServerMessage,
  encodeHello,
  encodeObserveTerminal,
  getDaemonProtocolLayout,
  splitFrames,
} from "../src/index.ts";

const requiredDaemonLayouts = [
  {
    protocolVersion: 20,
    layout: {
      helloShape: "fork",
      observeTerminalVariant: 8,
      serverTerminalVariant: 2,
      serverShutdownVariant: 4,
    },
  },
  {
    protocolVersion: 22,
    layout: {
      helloShape: "upstream-v0.9.0",
      observeTerminalVariant: 7,
      controlTerminalVariant: 8,
      serverTerminalVariant: 1,
      serverShutdownVariant: 3,
    },
  },
] as const;

void test("the daemon layout table covers exactly the two supported wire layouts", () => {
  const actualProtocolVersions = Object.keys(DAEMON_PROTOCOL_LAYOUTS)
    .map(Number)
    .sort((leftVersion, rightVersion) => leftVersion - rightVersion);
  const expectedProtocolVersions = requiredDaemonLayouts.map(
    (requiredLayout) => requiredLayout.protocolVersion,
  );
  assert.deepEqual(actualProtocolVersions, expectedProtocolVersions);
  for (const requiredLayout of requiredDaemonLayouts) {
    assert.deepEqual(
      getDaemonProtocolLayout(requiredLayout.protocolVersion),
      requiredLayout.layout,
    );
  }
});

void test("unsupported daemon protocol versions are refused directly", () => {
  assert.throws(
    () => getDaemonProtocolLayout(21),
    (error: unknown) =>
      error instanceof DaemonProtocolError &&
      error.message.includes("Unsupported daemon protocol version 21"),
  );
  assert.throws(
    () => getDaemonProtocolLayout(23),
    (error: unknown) =>
      error instanceof DaemonProtocolError &&
      error.message.includes("Unsupported daemon protocol version 23"),
  );
});

void test("a variable-length integer round trips across every width marker", () => {
  for (const value of [0, 1, 250, 251, 65_535, 65_536, 4_294_967_295, 4_294_967_296]) {
    const payload = new BincodeWriter().varUint(value).payload();
    assert.equal(new BincodeReader(payload).varNumber(), value, `value ${value}`);
  }
});

void test("a variable-length integer uses one byte below the 251 boundary and a marker at it", () => {
  assert.deepEqual([...new BincodeWriter().varUint(250).payload()], [250]);
  assert.deepEqual([...new BincodeWriter().varUint(251).payload()], [251, 251, 0]);
});

void test("the hello frame is the byte sequence the live daemon accepted at 80 by 24", () => {
  const frame = encodeHello(20, { width: 80, height: 24 });
  // 9 payload bytes: variant, version, cols, rows, two cell sizes, encoding, keybindings, mode.
  assert.deepEqual([...frame], [9, 0, 0, 0, 0, 20, 80, 24, 0, 0, 1, 0, 2]);
});

void test("the observe frame carries the target as a length-prefixed string", () => {
  assert.deepEqual([...encodeObserveTerminal("w0P:p1")], [
    8, 0, 0, 0, 8, 6, 119, 48, 80, 58, 112, 49,
  ]);
  assert.throws(() => encodeObserveTerminal(""), DaemonProtocolError);
});

void test("a welcome decodes its version, encoding and refusal text", () => {
  const accepted = new BincodeWriter().variant(0).varUint(20).variant(1).bool(false).payload();
  assert.deepEqual(decodeServerMessage(accepted), {
    kind: "welcome",
    protocolVersion: 20,
    encoding: 1,
    error: undefined,
  });
  const refused = new BincodeWriter()
    .variant(0)
    .varUint(20)
    .variant(0)
    .bool(true)
    .string("client version 19 is older than server version 20")
    .payload();
  assert.deepEqual(decodeServerMessage(refused), {
    kind: "welcome",
    protocolVersion: 20,
    encoding: 0,
    error: "client version 19 is older than server version 20",
  });
});

void test("a terminal frame decodes its sequence, geometry, fullness and bytes", () => {
  const payload = new BincodeWriter()
    .variant(2)
    .varUint(7)
    .varUint(132)
    .varUint(50)
    .bool(true)
    .varUint(3)
    .payload();
  const withBytes = Buffer.concat([payload, Buffer.from([27, 91, 72])]);
  const decoded = decodeServerMessage(withBytes);
  assert.equal(decoded.kind, "terminal-frame");
  assert.deepEqual(decoded, {
    kind: "terminal-frame",
    sequence: 7,
    geometry: { width: 132, height: 50 },
    full: true,
    bytes: Buffer.from([27, 91, 72]),
  });
});

void test("frames split on the length prefix and keep the partial tail", () => {
  const first = encodeObserveTerminal("a");
  const second = encodeObserveTerminal("bb");
  const stream = Buffer.concat([first, second]);
  const whole = splitFrames(stream, 1024);
  assert.equal(whole.payloads.length, 2);
  assert.equal(whole.remainder.byteLength, 0);

  const partial = splitFrames(stream.subarray(0, first.byteLength + 3), 1024);
  assert.equal(partial.payloads.length, 1);
  assert.equal(partial.remainder.byteLength, 3);
});

void test("a frame declaring more than the bound is refused rather than allocated", () => {
  const oversized = Buffer.alloc(8);
  oversized.writeUInt32LE(5_000_000, 0);
  assert.throws(() => splitFrames(oversized, 1024), DaemonProtocolError);
});

void test("protocol 22 decodes ServerShutdown as server variant 3", () => {
  // ServerShutdown fields: variant 3, reason None.
  const payload = Buffer.from([3, 0]);
  assert.deepEqual(decodeServerMessage(payload, 22), {
    kind: "shutdown",
    reason: undefined,
  });
});

void test("protocol 20 decodes ServerShutdown as server variant 4 with a reason", () => {
  // ServerShutdown fields: variant 4, reason Some("daemon stopped").
  const payload = Buffer.from([
    4, 1, 14, 100, 97, 101, 109, 111, 110, 32, 115, 116, 111, 112, 112, 101, 100,
  ]);
  assert.deepEqual(decodeServerMessage(payload, 20), {
    kind: "shutdown",
    reason: "daemon stopped",
  });
});
