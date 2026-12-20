import assert from "node:assert/strict";
import test from "node:test";
import {
  BincodeWriter,
  DaemonHandshakeError,
  DaemonObservation,
  DaemonVersionMismatchError,
  type ObservationSocket,
} from "../src/index.ts";
import { awaitWithDeadline } from "./support/await-with-deadline.mts";

const OBSERVATION_TEST_DEADLINE_MS = 1_000;

type FakeSocket = ObservationSocket & {
  readonly written: Buffer[];
  destroyed: boolean;
  connect(): void;
  deliver(payload: Buffer): void;
  reportError(error: Error): void;
  drop(): void;
};

function fakeSocket(): FakeSocket {
  let onConnect = (): void => undefined;
  let onData: (chunk: Buffer) => void = () => undefined;
  let onError: (error: Error) => void = () => undefined;
  let onClose = (): void => undefined;
  const socket: FakeSocket = {
    written: [],
    destroyed: false,
    write: (chunk) => {
      socket.written.push(chunk);
    },
    destroy: () => {
      socket.destroyed = true;
    },
    onConnect: (listener) => {
      onConnect = listener;
    },
    onData: (listener) => {
      onData = listener;
    },
    onError: (listener) => {
      onError = listener;
    },
    onClose: (listener) => {
      onClose = listener;
    },
    connect: () => onConnect(),
    deliver: (payload) => {
      const framed = Buffer.alloc(4 + payload.byteLength);
      framed.writeUInt32LE(payload.byteLength, 0);
      payload.copy(framed, 4);
      onData(framed);
    },
    reportError: (error) => onError(error),
    drop: () => onClose(),
  };
  return socket;
}

function welcomePayload(protocolVersion: number, error?: string): Buffer {
  const writer = new BincodeWriter().variant(0).varUint(protocolVersion).variant(1);
  if (error === undefined) {
    return writer.bool(false).payload();
  }
  return writer.bool(true).string(error).payload();
}

function observe(socket: FakeSocket, pinnedProtocolVersion: number) {
  const frames: unknown[] = [];
  const closes: string[] = [];
  const observation = new DaemonObservation(
    {
      socketPath: "/unused",
      target: "w0P:p1",
      geometry: { width: 120, height: 40 },
      pinnedProtocolVersion,
      helloTimeoutMs: 50,
      maxFrameBytes: 4_194_304,
      socketFactory: () => socket,
    },
    (frame) => frames.push(frame),
    (reason) => closes.push(reason),
  );
  return { observation, frames, closes };
}

void test("a daemon on a different protocol version refuses to start", async () => {
  const socket = fakeSocket();
  const subject = observe(socket, 20);
  socket.connect();
  socket.deliver(welcomePayload(21));
  await awaitWithDeadline(
    assert.rejects(
      () => subject.observation.whenObserving(),
      (error: unknown) => {
        assert.ok(error instanceof DaemonVersionMismatchError);
        assert.equal(error.daemonProtocolVersion, 21);
        assert.equal(error.pinnedProtocolVersion, 20);
        return true;
      },
    ),
    "mismatched daemon observation rejection",
    OBSERVATION_TEST_DEADLINE_MS,
  );
  assert.equal(socket.written.length, 1, "no observe is ever sent to a mismatched daemon");
  assert.equal(socket.destroyed, true);
});

void test("a socket error after the handshake still reports the close", async () => {
  const socket = fakeSocket();
  const subject = observe(socket, 20);
  socket.connect();
  socket.deliver(welcomePayload(20));
  await awaitWithDeadline(
    subject.observation.whenObserving(),
    "post-handshake daemon observation",
    OBSERVATION_TEST_DEADLINE_MS,
  );

  socket.reportError(new Error("late socket failure"));

  assert.deepEqual(subject.closes, ["late socket failure"]);
});

void test("a daemon that refuses the hello is reported with the daemon's own words", async () => {
  const socket = fakeSocket();
  const subject = observe(socket, 20);
  socket.connect();
  socket.deliver(welcomePayload(20, "client version 19 is older than server version 20"));
  await awaitWithDeadline(
    assert.rejects(() => subject.observation.whenObserving(), DaemonHandshakeError),
    "refused daemon observation rejection",
    OBSERVATION_TEST_DEADLINE_MS,
  );
  assert.match(subject.closes[0] ?? "", /client version 19 is older/u);
});

void test("a daemon that never answers the hello fails inside the timeout", async () => {
  const socket = fakeSocket();
  const subject = observe(socket, 20);
  socket.connect();
  await awaitWithDeadline(
    assert.rejects(() => subject.observation.whenObserving(), DaemonHandshakeError),
    "stalled daemon observation rejection",
    OBSERVATION_TEST_DEADLINE_MS,
  );
  assert.match(subject.closes[0] ?? "", /did not answer the hello within 50 ms/u);
});

void test("a socket that closes mid-observation reports the close, never goes quiet", async () => {
  const socket = fakeSocket();
  const subject = observe(socket, 20);
  socket.connect();
  socket.deliver(welcomePayload(20));
  await awaitWithDeadline(
    subject.observation.whenObserving(),
    "closing observation handshake",
    OBSERVATION_TEST_DEADLINE_MS,
  );
  socket.drop();
  assert.deepEqual(subject.closes, ["daemon observation socket closed"]);
});
