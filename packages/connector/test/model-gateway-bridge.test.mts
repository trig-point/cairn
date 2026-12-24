import assert from "node:assert/strict";
import { once } from "node:events";
import { connect, createServer, type Socket } from "node:net";
import { test } from "node:test";
import { WebSocket, WebSocketServer } from "ws";
import { HIGH_WATER_BYTES, MAX_DATA_MESSAGE_BYTES } from "@cairn/model-relay";
import { bridgeRelayLeg, HELD_BYTES_CEILING, MAX_HELD_BYTES, resetConnection, watchHeartbeats } from "../src/model-gateway/bridge.ts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import { portOf, StepClock, until } from "./support/relay-harness.mts";

const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };

type Rig = Readonly<{
  /** The bridged leg, as the connector holds it. */
  leg: WebSocket;
  /** The relay's end of that leg. */
  relaySide: WebSocket;
  /** The connector's end of the TCP connection. */
  connection: Socket;
  /** The agent's or balancer's end of it. */
  peer: Socket;
  close(): Promise<void>;
}>;

async function startRig(): Promise<Rig> {
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await once(relay, "listening");
  const relayAddress = relay.address();
  if (relayAddress === null || typeof relayAddress === "string") throw new Error("no relay port");
  const relaySideReady = once(relay, "connection");
  const leg = new WebSocket(`ws://127.0.0.1:${relayAddress.port}`, { perMessageDeflate: false });
  await once(leg, "open");
  const [relaySide] = (await relaySideReady) as [WebSocket];
  const tcp = createServer({ allowHalfOpen: true });
  tcp.listen(0, "127.0.0.1");
  await once(tcp, "listening");
  const peerReady = once(tcp, "connection");
  const connection = connect({ host: "127.0.0.1", port: portOf(tcp), allowHalfOpen: true });
  await once(connection, "connect");
  const [peer] = (await peerReady) as [Socket];
  for (const socket of [connection, peer]) socket.on("error", () => undefined);
  bridgeRelayLeg(leg, connection);
  return {
    leg, relaySide, connection, peer,
    close: async () => {
      leg.terminate();
      relaySide.terminate();
      connection.destroy();
      peer.destroy();
      await new Promise<void>((resolve) => tcp.close(() => resolve()));
      await new Promise<void>((resolve) => relay.close(() => resolve()));
    },
  };
}

void test("a TCP peer that stops reading pauses the relay leg only past the held-bytes bound, and reading resumes it", options, async () => {
  const rig = await startRig();
  try {
    rig.peer.pause();
    const chunk = Buffer.alloc(MAX_DATA_MESSAGE_BYTES, 0x11);
    let sent = 0;
    while (!rig.leg.isPaused) {
      rig.relaySide.send(chunk, { binary: true });
      sent += chunk.byteLength;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(rig.connection.writableLength > MAX_HELD_BYTES);
    assert.ok(rig.connection.writableLength + rig.leg.bufferedAmount <= HELD_BYTES_CEILING);
    let received = 0;
    rig.peer.on("data", (bytes: Buffer) => { received += bytes.byteLength; });
    rig.peer.resume();
    await until(() => !rig.leg.isPaused && received === sent);
  } finally {
    await rig.close();
  }
});

void test("a relay leg that stops draining pauses the TCP reader past the high-water mark, and draining resumes it", options, async () => {
  const rig = await startRig();
  try {
    rig.relaySide.pause();
    const chunk = Buffer.alloc(MAX_DATA_MESSAGE_BYTES, 0x22);
    let sent = 0;
    while (!rig.connection.isPaused()) {
      rig.peer.write(chunk);
      sent += chunk.byteLength;
      await new Promise((resolve) => setImmediate(resolve));
    }
    assert.ok(rig.leg.bufferedAmount > HIGH_WATER_BYTES);
    let received = 0;
    rig.relaySide.on("message", (data: Buffer) => { received += data.byteLength; });
    rig.relaySide.resume();
    await until(() => !rig.connection.isPaused() && received === sent);
  } finally {
    await rig.close();
  }
});

void test("heartbeat silence aborts a leg at the model default of 60 s, or at a bound the caller sets, and each heartbeat re-arms it", options, async () => {
  const relay = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false });
  await once(relay, "listening");
  const address = relay.address();
  if (address === null || typeof address === "string") throw new Error("no relay port");
  const open: WebSocket[] = [];
  try {
    for (const [silence, expectedMilliseconds] of [[undefined, 60_000], [5_000, 5_000]] as const) {
      const relaySideReady = once(relay, "connection");
      const leg: WebSocket = new WebSocket(`ws://127.0.0.1:${address.port}`, { perMessageDeflate: false });
      open.push(leg);
      await once(leg, "open");
      const [relaySide] = (await relaySideReady) as [WebSocket];
      open.push(relaySide);
      const clock = new StepClock();
      watchHeartbeats(leg, clock, silence);
      clock.advance(expectedMilliseconds - 1);
      assert.equal(leg.readyState, WebSocket.OPEN);
      const acknowledged = once(relaySide, "message");
      relaySide.send('{"type":"heartbeat","nonce":"1"}');
      assert.equal(String((await acknowledged)[0]), '{"type":"heartbeat-ack","nonce":"1"}');
      clock.advance(expectedMilliseconds - 1);
      assert.equal(leg.readyState, WebSocket.OPEN, "the heartbeat restarted the silence");
      const closed = once(leg, "close");
      clock.advance(1);
      // The bound aborts the leg inside the stepped timer, so a leg still open here ignored it.
      assert.notEqual(leg.readyState, WebSocket.OPEN, "the silence bound closed the leg");
      await closed;
    }
  } finally {
    for (const socket of open) socket.terminate();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
  }
});

void test("resetting a connection closes it in every state of its end, and never shows a cut-off reply as complete", options, async () => {
  for (const state of ["bytes unsent", "end waiting on the system", "end finished"] as const) {
    const server = createServer({ allowHalfOpen: true });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const accepted = once(server, "connection");
    const peer = connect({ host: "127.0.0.1", port: portOf(server), allowHalfOpen: true });
    const [connection] = (await accepted) as [Socket];
    const seen = new Promise<string | undefined>((resolve) => {
      peer.on("error", (error: NodeJS.ErrnoException) => resolve(error.code));
      peer.once("end", () => resolve("clean end"));
    });
    peer.resume();
    try {
      if (state === "bytes unsent") connection.write(Buffer.alloc(64 * 1024 * 1024));
      connection.end();
      if (state === "end finished") await once(connection, "finish");
      assert.equal(connection.writableLength > 0, state === "bytes unsent", state);
      assert.equal(connection.writableFinished, state === "end finished", state);
      // Rejects on a socket error, which is how a reset that cannot work reports itself.
      const closed = once(connection, "close");
      resetConnection(connection);
      await closed;
      if (state === "bytes unsent") {
        // macOS can drop the reset until the peer sends something, so the peer sends.
        peer.write("x");
        assert.equal(await seen, "ECONNRESET");
      }
      if (state === "end waiting on the system") assert.equal(await seen, "clean end");
    } finally {
      peer.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});
