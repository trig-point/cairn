import assert from "node:assert/strict";
import test from "node:test";
import {
  BincodeWriter,
  encodeHello,
  encodeObserveTerminal,
  FleetConnector,
  type ObservationSocket,
} from "../src/index.ts";
import {
  CONNECTOR_PROTOCOL_VERSION,
  RELEASE_BUILD_UNKNOWN,
  serializeFrame,
  type MachineCredential,
} from "@cairn/contract/fleet";
import { fakeSockets } from "./support/fake-socket.mts";
import { settle, waitUntil } from "./support/settle.mts";

const CAPTURED_PROTOCOL_22_HELLO = {
  type: "connector.hello",
  protocolVersion: CONNECTOR_PROTOCOL_VERSION,
  forkCommit: "cca4af8d",
  daemonProtocolVersion: 22,
} as const;
const CREDENTIAL: MachineCredential = {
  nodeId: "host-a",
  secret: "host-a-secret-value-here",
};
const GEOMETRY = { width: 120, height: 40 } as const;

type Protocol22Daemon = Readonly<{
  socket: ObservationSocket;
  written: Buffer[];
  protocol20ObserveRejected(): boolean;
}>;

function framed(payload: Buffer): Buffer {
  const length = Buffer.alloc(4);
  length.writeUInt32LE(payload.byteLength, 0);
  return Buffer.concat([length, payload]);
}

function protocol22Daemon(): Protocol22Daemon {
  const written: Buffer[] = [];
  let protocol20ObserveRejected = false;
  let connectListener = (): void => undefined;
  let dataListener: (chunk: Buffer) => void = () => undefined;
  let closeListener = (): void => undefined;
  const protocol20Hello = encodeHello(20, GEOMETRY);
  const protocol22Hello = encodeHello(22, GEOMETRY);
  const protocol20Observe = encodeObserveTerminal("w4:p1", 20);
  const protocol22Observe = encodeObserveTerminal("w4:p1", 22);
  const terminalPayload = Buffer.concat([
    new BincodeWriter()
      .variant(1)
      .varUint(1)
      .varUint(GEOMETRY.width)
      .varUint(GEOMETRY.height)
      .bool(true)
      .varUint(2)
      .payload(),
    Buffer.from("OK"),
  ]);
  const socket: ObservationSocket = {
    write: (chunk) => {
      written.push(Buffer.from(chunk));
      if (chunk.equals(protocol20Hello)) {
        const welcome = new BincodeWriter()
          .variant(0)
          .varUint(20)
          .variant(1)
          .bool(false)
          .payload();
        queueMicrotask(() => dataListener(framed(welcome)));
        return;
      }
      if (chunk.equals(protocol22Hello)) {
        const welcome = new BincodeWriter()
          .variant(0)
          .varUint(22)
          .variant(1)
          .bool(false)
          .payload();
        queueMicrotask(() => dataListener(framed(welcome)));
        return;
      }
      if (chunk.equals(protocol20Observe)) {
        protocol20ObserveRejected = true;
        queueMicrotask(closeListener);
        return;
      }
      if (chunk.equals(protocol22Observe)) {
        queueMicrotask(() => dataListener(framed(terminalPayload)));
        return;
      }
      queueMicrotask(closeListener);
    },
    destroy: () => undefined,
    onConnect: (listener) => {
      connectListener = listener;
      queueMicrotask(connectListener);
    },
    onData: (listener) => {
      dataListener = listener;
    },
    onError: () => undefined,
    onClose: (listener) => {
      closeListener = listener;
    },
  };
  return { socket, written, protocol20ObserveRejected: () => protocol20ObserveRejected };
}

void test("the connector observes the configured protocol 22 in its hello and observe leg", async () => {
  const uplinkSockets = fakeSockets();
  const daemon = protocol22Daemon();
  const connector = new FleetConnector({
    uplinkUrl: "memory://connector",
    credential: CREDENTIAL,
    daemon: {
      clientSocketPath: "//./pipe/cairn-fixture-daemon.sock",
      protocolVersion: CAPTURED_PROTOCOL_22_HELLO.daemonProtocolVersion,
      forkCommit: CAPTURED_PROTOCOL_22_HELLO.forkCommit,
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: GEOMETRY,
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: { nodeId: CREDENTIAL.nodeId, subscribe: () => () => undefined }, agentCliPresence: () => ({ claude: "present", gemini: "present" }),
    reconnectInitialDelayMs: 60_000,
    reconnectMaxDelayMs: 60_000,
    socketFactory: uplinkSockets.factory,
    daemonSocketFactory: () => daemon.socket,
  });

  try {
    connector.start();
    const controlSocket = uplinkSockets.control();
    controlSocket.open();
    controlSocket.receive(serializeFrame({
      type: "connector.hello.ack",
      protocolVersion: CONNECTOR_PROTOCOL_VERSION,
      nodeId: CREDENTIAL.nodeId,
      fence: 0,
    }));
    controlSocket.receive(serializeFrame({
      type: "connector.observe.open",
      observationId: "observation-pin-fixture",
      sessionId: "20ec428e-7a7c-4ad2-b006-bbbede8c8464",
      paneId: "w4:p1",
      geometry: GEOMETRY,
    }));
    await settle();
    const sessionSocket = uplinkSockets.latest();
    sessionSocket.open();

    assert.equal(
      await waitUntil(
        () => sessionSocket.sent.some((payload) => payload.includes("connector.frame")),
        250,
      ),
      true,
      `expected a full connector frame, received ${String(sessionSocket.sent.filter((payload) => payload.includes("connector.frame")).length)}`,
    );
    assert.deepEqual(daemon.written[0], encodeHello(22, GEOMETRY));
    assert.deepEqual(daemon.written[1], encodeObserveTerminal("w4:p1", 22));
    assert.equal(daemon.protocol20ObserveRejected(), false);
    assert.deepEqual(
      JSON.parse(controlSocket.sent[0] ?? "null"),
      { ...CAPTURED_PROTOCOL_22_HELLO, build: RELEASE_BUILD_UNKNOWN, managedPlacement: 1, knowledgeRecord: true, knowledgeRead: true, knowledgeTopicList: true, knowledgeQuiz: true, knowledgeNameTopic: true, directWriteReceipts: true, boundPrompt: true, geminiKind: true, geminiGateway: true, directorRole: true, agentCliPresence: { claude: "present" } },
    );
    const sessionHello = JSON.parse(sessionSocket.sent[0] ?? "null") as Record<string, unknown>;
    assert.equal(sessionHello.type, "connector.hello");
    assert.equal(Object.hasOwn(sessionHello, "geminiGateway"), false);
  } finally {
    await connector.stop();
  }
});
