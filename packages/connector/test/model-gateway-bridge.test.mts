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

/** One byte there and back on a second connection, so loopback traffic already sent has had its turn. */
async function roundTrip(near: Socket, far: Socket): Promise<void> {
  const there = once(far, "data");
  near.write("x");
  await there;
  const back = once(near, "data");
  far.write("x");
  await back;
}

function judgePeer(state: string, outcome: string | undefined, received: number, written: number): void {
  // Linux can report a reset sent behind queued bytes as data then a clean end, so its peer is not judged here.
  if (process.platform === "linux" && state === "bytes unsent") assert.ok(outcome);
  else if (outcome === "clean end") assert.equal(received, written, `peer side, ${state}: a cut-off reply ended cleanly`);
  // EPIPE is the same reset, met by the peer's own write.
  else assert.match(String(outcome), /^(?:ECONNRESET|EPIPE)$/u, `peer side, ${state}`);
}

void test("resetting a connection closes it in every state of its end, and never shows a cut-off reply as complete", options, async () => {
  for (const state of ["bytes unsent", "end waiting on the system", "end finished"] as const) {
    const server = createServer({ allowHalfOpen: true });
    server.listen(0, "127.0.0.1");
    await once(server, "listening");
    const open = async (): Promise<[Socket, Socket]> => {
      const accepted = once(server, "connection");
      const near = connect({ host: "127.0.0.1", port: portOf(server), allowHalfOpen: true });
      const [far] = (await accepted) as [Socket];
      return [near, far];
    };
    const [peer, connection] = await open();
    const [probe, echo] = await open();
    let received = 0;
    let outcome: string | undefined;
    const connectionErrors: string[] = [];
    connection.on("error", (error: NodeJS.ErrnoException) => connectionErrors.push(String(error.code)));
    const seen = new Promise<void>((resolve) => {
      const settle = (result: string): void => { outcome ??= result; resolve(); };
      peer.on("error", (error: NodeJS.ErrnoException) => settle(String(error.code)));
      peer.once("end", () => settle("clean end"));
    });
    peer.on("data", (bytes: Buffer) => { received += bytes.byteLength; });
    try {
      // Windows takes all of it at once, so this state has nothing left unsent there.
      const written = state === "bytes unsent" ? 64 * 1024 * 1024 : 0;
      if (written > 0) connection.write(Buffer.alloc(written));
      connection.end();
      if (state === "end finished") await once(connection, "finish");
      if (process.platform !== "win32") assert.equal(connection.writableLength > 0, state === "bytes unsent", state);
      const closed = once(connection, "close");
      resetConnection(connection);
      await closed.catch((error: Error) => assert.fail(`connection side, ${state}: ${error.message}`));
      // macOS can lose a reset until the peer sends. Sending earlier would draw one from a plain close too.
      for (let before = -1; outcome === undefined && before !== received;) {
        before = received;
        await roundTrip(probe, echo);
      }
      if (outcome === undefined) peer.write("x");
      await seen;
      judgePeer(state, outcome, received, written);
      assert.deepEqual(connectionErrors, [], `connection side, ${state}`);
    } finally {
      for (const socket of [peer, connection, probe, echo]) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  }
});
