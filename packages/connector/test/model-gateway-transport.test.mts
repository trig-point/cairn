import assert from "node:assert/strict";
import { once } from "node:events";
import type { IncomingMessage } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import fc from "fast-check";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { MAX_DATA_MESSAGE_BYTES, MODEL_RELAY_REFUSAL_HEADER, parseControlFrame, refusalResponse, type ControlFrame, type ModelRelayRefusal } from "@cairn/model-relay";
import { HELD_BYTES_CEILING, MAX_HELD_BYTES, RELAY_HANDSHAKE_MILLISECONDS, RELAY_SILENCE_MILLISECONDS } from "../src/model-gateway/bridge.ts";
import { GatewayClientPorts } from "../src/model-gateway/client-ports.ts";
import { GatewayStreamPool, POOL_REDIAL_INITIAL_MILLISECONDS } from "../src/model-gateway/gateway-pool.ts";
import { answering } from "./support/answering-balancer.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import {
  echo, exchangeThrough, FLEET_SECRET, freePort, GATEWAY_SECRET, portOf, startBalancer, startRelay, StepClock, until,
  type Balancer, type RelayHarness,
} from "./support/relay-harness.mts";

const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };

type Fleet = Readonly<{
  harness: RelayHarness;
  pool: GatewayStreamPool;
  client: GatewayClientPorts;
  claudePort: number;
  codexPort: number;
  refusals: ModelRelayRefusal[];
  close(): Promise<void>;
}>;

async function startFleet(
  balancer: Balancer, signal: AbortSignal, gatewayPorts: Readonly<{ claude?: number; codex?: number }> = { claude: balancer.port, codex: balancer.port },
  poolRelayUrl: (relayUrl: string) => Promise<string> = async (relayUrl) => await Promise.resolve(relayUrl),
): Promise<Fleet> {
  const harness = await startRelay(2);
  const pool = new GatewayStreamPool({ relayUrl: await poolRelayUrl(harness.relayUrl), secret: GATEWAY_SECRET, ports: gatewayPorts, clock: harness.clock });
  const refusals: ModelRelayRefusal[] = [];
  const client = new GatewayClientPorts({
    relayUrl: harness.relayUrl,
    secret: FLEET_SECRET,
    ports: { claude: 0, codex: 0 },
    clock: harness.clock,
    onRefusal: (_balancer, refusal) => {
      if (refusal.reason !== "unreadable") refusals.push(refusal.reason);
    },
  });
  const close = async () => {
    await client.stop();
    await pool.stop();
    await harness.close();
  };
  try {
    pool.start();
    await until(() => harness.relay.counts().idlePool === 2, signal);
    const { claude: claudePort, codex: codexPort } = await client.start();
    assert.ok(claudePort && codexPort);
    return { harness, pool, client, claudePort, codexPort, refusals, close };
  } catch (error) {
    await Promise.all([close(), balancer.close()]);
    throw error;
  }
}

void test("bytes out equal bytes in through a client port, the relay and the gateway pool", options, async (context) => {
  const balancer = await startBalancer(answering(echo));
  const fleet = await startFleet(balancer, context.signal);
  try {
    await fc.assert(
      fc.asyncProperty(
        fc.oneof(
          fc.uint8Array({ minLength: 0, maxLength: 4 }),
          fc.uint8Array({ minLength: 1, maxLength: 3 * MAX_DATA_MESSAGE_BYTES + 17 }),
          fc.constant(Uint8Array.from([0xff, 0xfe, 0xc3, 0x28, 0x00, 0xed, 0xa0, 0x80])),
        ),
        fc.constantFrom("claude", "codex"),
        async (payload, balancerId) => {
          const sent = Buffer.from(payload);
          const port = balancerId === "claude" ? fleet.claudePort : fleet.codexPort;
          const reply = await exchangeThrough(port, sent);
          assert.equal(reply.ending, "end");
          assert.equal(Buffer.compare(reply.received, sent), 0);
          await until(() => fleet.harness.relay.counts().idlePool === 2, context.signal);
        },
      ),
      { numRuns: 25 },
    );
    assert.deepEqual(fleet.refusals, []);
  } finally {
    await fleet.close();
    await balancer.close();
  }
});

/** One pool connection as seen on the wire: control frames each way and the bytes the relay sent for the balancer. */
type TappedPoolConnection = { fromRelay: ControlFrame[]; toRelay: ControlFrame[]; carried: string };

/** Sits between the gateway pool and the relay, forwarding every message and recording each pool connection. */
async function startPoolTap(relayUrl: string): Promise<Readonly<{ url: string; connections: TappedPoolConnection[]; close(): Promise<void> }>> {
  const connections: TappedPoolConnection[] = [];
  const sockets: WebSocket[] = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: false, handleProtocols: (protocols) => [...protocols][0] ?? false });
  server.on("connection", (downstream, request) => {
    const tapped: TappedPoolConnection = { fromRelay: [], toRelay: [], carried: "" };
    connections.push(tapped);
    const offered = String(request.headers["sec-websocket-protocol"]).split(",").map((value) => value.trim());
    const upstream = new WebSocket(new URL(request.url ?? "", relayUrl), offered, { perMessageDeflate: false });
    sockets.push(downstream, upstream);
    const opened = once(upstream, "open");
    const record = (frames: ControlFrame[], data: RawData, isBinary: boolean): void => {
      const frame = isBinary ? undefined : parseControlFrame(Buffer.from(data as Buffer).toString("utf8"));
      if (frame !== undefined) frames.push(frame);
    };
    downstream.on("message", (data: RawData, isBinary: boolean) => {
      record(tapped.toRelay, data, isBinary);
      void opened.then(() => upstream.send(data, { binary: isBinary }), () => undefined);
    });
    upstream.on("message", (data: RawData, isBinary: boolean) => {
      record(tapped.fromRelay, data, isBinary);
      if (isBinary) tapped.carried += Buffer.from(data as Buffer).toString("utf8");
      downstream.send(data, { binary: isBinary });
    });
    upstream.on("error", () => undefined);
    downstream.on("error", () => undefined);
    upstream.once("close", () => downstream.terminate());
    downstream.once("close", () => upstream.terminate());
  });
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("pool tap has no port");
  return {
    url: `ws://127.0.0.1:${String(address.port)}`,
    connections,
    close: async () => {
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

function idsOf(frame: ControlFrame | undefined): Readonly<{ streamId: string | undefined; balancerConnectionId: string | undefined }> {
  return frame !== undefined && "streamId" in frame ? { streamId: frame.streamId, balancerConnectionId: frame.balancerConnectionId } : { streamId: undefined, balancerConnectionId: undefined };
}

void test("each marked request crosses the pool connection whose open and ready carry the IDs of that request's stream-paired record", options, async (context) => {
  const balancer = await startBalancer(answering(echo));
  let tap: Awaited<ReturnType<typeof startPoolTap>> | undefined;
  const fleet = await startFleet(balancer, context.signal, undefined, async (relayUrl) => {
    tap = await startPoolTap(relayUrl);
    return tap.url;
  });
  const agents: Socket[] = [];
  try {
    const paired = () => fleet.harness.logs.filter((entry) => entry.event === "stream-paired");
    const marks = ["request-0", "request-1"];
    // Each agent connects only after the last one paired, so record N belongs to request N while both stay open.
    for (const [index] of marks.entries()) {
      const agent = connect({ host: "127.0.0.1", port: fleet.claudePort });
      agent.on("error", () => undefined);
      agents.push(agent);
      await until(() => paired().length === index + 1, context.signal);
    }
    const replies = agents.map((agent) => {
      let received = "";
      agent.on("data", (bytes: Buffer) => { received += bytes.toString(); });
      return () => received;
    });
    for (const [index, agent] of agents.entries()) agent.write(marks[index] ?? assert.fail("no mark for agent"));
    await until(() => replies.every((reply, index) => reply() === marks[index]), context.signal);
    const records = paired().map(({ streamId, balancerConnectionId }) => ({ streamId, balancerConnectionId }));
    assert.equal(new Set(records.map(({ streamId }) => streamId)).size, 2);
    assert.equal(new Set(records.map(({ balancerConnectionId }) => balancerConnectionId)).size, 2);
    const carriers = marks.map((mark) => {
      const carrying = (tap?.connections ?? []).filter(({ carried }) => carried.includes(mark));
      assert.equal(carrying.length, 1, `exactly one pool connection carried ${mark}`);
      const [connection] = carrying;
      return {
        open: idsOf(connection?.fromRelay.find((frame) => frame.type === "open")),
        ready: idsOf(connection?.toRelay.find((frame) => frame.type === "ready")),
      };
    });
    assert.deepEqual(carriers.map(({ open }) => open), records);
    assert.deepEqual(carriers.map(({ ready }) => ready), records);
  } finally {
    for (const agent of agents) agent.destroy();
    await fleet.close();
    await tap?.close();
    await balancer.close();
  }
});

void test("a half-close from the agent reaches the balancer as a FIN while its reply keeps flowing", options, async (context) => {
  let balancerSawEnd = false;
  const balancer = await startBalancer(answering((socket) => {
    const request: Buffer[] = [];
    socket.on("data", (bytes: Buffer) => request.push(bytes));
    socket.on("end", () => {
      balancerSawEnd = true;
      // The reply goes out only after the request side is closed, which a cut stream could not carry.
      socket.end(Buffer.concat([Buffer.from("reply:"), ...request]));
    });
  }));
  const fleet = await startFleet(balancer, context.signal);
  try {
    const reply = await exchangeThrough(fleet.claudePort, Buffer.from("request"));
    assert.equal(balancerSawEnd, true);
    assert.equal(reply.ending, "end");
    assert.equal(reply.received.toString("utf8"), "reply:request");
  } finally {
    await fleet.close();
    await balancer.close();
  }
});

void test("a balancer reset reaches the agent as a reset, not a clean end", options, async (context) => {
  const held: Socket[] = [];
  const balancer = await startBalancer(answering((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => {
      held.push(socket);
      socket.write("partial");
    });
  }));
  const fleet = await startFleet(balancer, context.signal);
  try {
    const connection = connect({ host: "127.0.0.1", port: fleet.claudePort, allowHalfOpen: true });
    const received: Buffer[] = [];
    // The reset waits for the partial reply: Linux reads data and a reset that arrive together as a clean end.
    connection.on("data", (bytes: Buffer) => {
      received.push(bytes);
      if (Buffer.concat(received).toString() === "partial") held[0]?.resetAndDestroy();
    });
    const ending = new Promise<string>((resolve) => {
      connection.once("end", () => resolve("end"));
      connection.once("error", (error: NodeJS.ErrnoException) => resolve(error.code ?? "error"));
    });
    connection.write("request");
    assert.equal(await ending, "ECONNRESET");
    assert.equal(Buffer.concat(received).toString(), "partial");
  } finally {
    await fleet.close();
    await balancer.close();
  }
});

void test("a refused stream resets the local connection and names the relay's reason", options, async () => {
  const harness = await startRelay(2);
  const refusals: string[] = [];
  const client = new GatewayClientPorts({
    relayUrl: harness.relayUrl, secret: FLEET_SECRET, ports: { claude: 0 }, clock: harness.clock,
    onRefusal: (balancerId, refusal) => refusals.push(`${balancerId}:${refusal.reason}`),
  });
  try {
    const { claude: port } = await client.start();
    const reply = await exchangeThrough(port ?? assert.fail("Gateway client port missing"), Buffer.from("request"));
    assert.equal(reply.ending, "reset");
    assert.equal(reply.received.byteLength, 0);
    assert.deepEqual(refusals, ["claude:gateway-offline"]);
  } finally {
    await client.stop();
    await harness.close();
  }
});

void test("a refused review stream names the reason in the log and HTTP response", options, async (context) => {
  for (const reason of ["state-stale", "machine-cap"] as const) {
    await context.test(reason, async () => {
      let reply = refusalResponse(reason);
      const relay = await startBalancer((socket) => socket.once("data", () => socket.end(reply)));
      const diagnostics: string[] = [];
      const client = new GatewayClientPorts({
        relayUrl: `ws://127.0.0.1:${relay.port}`, secret: FLEET_SECRET, ports: {}, reviewListenPort: 0,
        clock: new StepClock(), onDiagnostic: (message) => diagnostics.push(message),
      });
      try {
        const { review: port } = await client.start(context.signal);
        assert.ok(port, "Review gateway port missing");
        const chunk = Buffer.alloc(64 * 1024);
        let chunksSent = 0;
        const body = new ReadableStream<Uint8Array>({
          async pull(controller) {
            await nextTurn();
            controller.enqueue(chunk);
            chunksSent++;
            if (chunksSent === 500) controller.close();
          },
        });
        const request = { method: "POST", body, duplex: "half" as const, signal: context.signal };
        const response = await fetch(`http://127.0.0.1:${port}/v1/chat/completions`, request).catch((error: unknown) => error);
        assert.deepEqual(diagnostics, [`review gateway: stream refused: ${reason} (503)`]);
        assert.ok(response instanceof Response, String(response));
        assert.equal(response.status, 503);
        assert.equal(response.headers.get(MODEL_RELAY_REFUSAL_HEADER), reason);
        assert.equal(await response.text(), "");
        assert.ok(chunksSent < 500, "The relay refused before the upload finished");

        const mismatched = reason === "state-stale";
        reply = mismatched ? reply.replace("503", "502") : reply.replace(`${MODEL_RELAY_REFUSAL_HEADER}: ${reason}\r\n`, "");
        await assert.rejects(fetch(`http://127.0.0.1:${port}/v1/models`, { signal: context.signal }), /fetch failed/);
        assert.equal(diagnostics.at(-1), `review gateway: stream refused: ${mismatched ? "state-stale (502)" : "unreadable (503)"}`);
      } finally {
        await client.stop();
        await relay.close();
      }
    });
  }
});

void test("the gateway pool refuses a balancer outside its own map and one whose port is down", options, async (context) => {
  const balancer = await startBalancer(answering(echo));
  const downPort = await freePort();
  const fleet = await startFleet(balancer, context.signal, { claude: downPort });
  try {
    const unmapped = await exchangeThrough(fleet.codexPort, Buffer.from("request"));
    const unreachable = await exchangeThrough(fleet.claudePort, Buffer.from("request"));
    assert.equal(unmapped.ending, "reset");
    assert.equal(unreachable.ending, "reset");
    assert.deepEqual(fleet.refusals, ["balancer-unreachable", "balancer-unreachable"]);
    const poolRefusals = fleet.harness.logs.filter((entry) => entry.event === "stream-refused").map((entry) => entry.reason);
    assert.deepEqual(poolRefusals, ["balancer-unreachable", "balancer-unreachable"]);
  } finally {
    await fleet.close();
    await balancer.close();
  }
});

void test("the pool answers relay heartbeats, so idle sockets outlive many heartbeat rounds", options, async (context) => {
  const balancer = await startBalancer(answering(echo));
  const fleet = await startFleet(balancer, context.signal);
  try {
    await stepAnswering(fleet.harness, 6 * 20_000, context.signal);
    assert.equal(fleet.harness.relay.counts().idlePool, 2);
    assert.equal(fleet.harness.logs.some((entry) => entry.event === "leg-closed"), false);
    const reply = await exchangeThrough(fleet.claudePort, Buffer.from("still served"));
    assert.equal(reply.received.toString("utf8"), "still served");
  } finally {
    await fleet.close();
    await balancer.close();
  }
});

async function stepAnswering(harness: RelayHarness, milliseconds: number, signal: AbortSignal): Promise<void> {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 1_000) {
    harness.clock.advance(1_000);
    await until(() => harness.relay.counts().awaitingHeartbeat === 0, signal);
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** A relay that accepts every upgrade and then says nothing, as one behind a proxy that answers pings would. */
async function startSilentRelay(): Promise<Readonly<{ url: string; upgrades: IncomingMessage[]; sockets: WebSocket[]; close(): Promise<void> }>> {
  const upgrades: IncomingMessage[] = [];
  const sockets: WebSocket[] = [];
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0, perMessageDeflate: true, handleProtocols: (protocols) => [...protocols][0] ?? false });
  server.on("connection", (socket, request) => {
    upgrades.push(request);
    sockets.push(socket);
  });
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("silent relay has no port");
  return {
    url: `ws://127.0.0.1:${address.port}`,
    upgrades,
    sockets,
    close: async () => {
      for (const socket of sockets) socket.terminate();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

void test("a pool socket that hears no heartbeat for 60 s is dropped and redialed", options, async (context) => {
  const relay = await startSilentRelay();
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: relay.url, secret: GATEWAY_SECRET, ports: { claude: 1 }, clock });
  pool.start();
  try {
    await until(() => pool.counts().idle === 1, context.signal);
    clock.advance(RELAY_SILENCE_MILLISECONDS - 1);
    assert.equal(pool.counts().idle, 1);
    clock.advance(1);
    await until(() => relay.upgrades.length === 2 && pool.counts().idle === 1, context.signal);
    assert.equal(relay.sockets[0]?.readyState, 3);
  } finally {
    await pool.stop();
    await relay.close();
  }
});

void test("every relay socket authenticates by subprotocol and offers no compression", options, async (context) => {
  const relay = await startSilentRelay();
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: relay.url, secret: GATEWAY_SECRET, ports: { claude: 1 }, clock });
  const reviewPool = new GatewayStreamPool({ relayUrl: relay.url, secret: GATEWAY_SECRET, ports: {}, reviewAdapterPort: 1, clock });
  const client = new GatewayClientPorts({ relayUrl: relay.url, secret: FLEET_SECRET, ports: { codex: 0 }, clock });
  let connection: Socket | undefined;
  try {
    const { codex: port } = await client.start();
    pool.start();
    reviewPool.start();
    connection = connect({ host: "127.0.0.1", port: port ?? assert.fail("Gateway client port missing") });
    connection.on("error", () => undefined);
    await until(() => relay.upgrades.length === 3, context.signal);
    for (const request of relay.upgrades) {
      assert.equal(request.headers["sec-websocket-extensions"], undefined);
      assert.equal(request.headers.authorization, undefined);
      const offered = String(request.headers["sec-websocket-protocol"]).split(",").map((value) => value.trim());
      assert.equal(offered[0], "cairn-auth-v1");
      assert.match(offered[1] ?? "", /^cairn-machine\./u);
    }
    const paths = relay.upgrades.map((request) => request.url).sort();
    // The relay refuses any query on the review route, so only the model pool opts in to connection IDs.
    assert.deepEqual(paths, ["/model-relay/v1/pool?connectionIds=1", "/model-relay/v1/review/pool", "/model-relay/v1/stream?balancer=codex"]);
  } finally {
    connection?.destroy();
    await reviewPool.stop();
    await pool.stop();
    await client.stop();
    await relay.close();
  }
});

const FLOOD_BYTES = 32 * 1024 * 1024;

void test("an agent that stops reading pauses the flow from the balancer, and every byte arrives once it reads", options, async (context) => {
  const balancer = await startBalancer(answering((socket) => {
    socket.once("data", () => socket.end(Buffer.alloc(FLOOD_BYTES, 0xa5)));
  }));
  const fleet = await startFleet(balancer, context.signal);
  try {
    const connection = connect({ host: "127.0.0.1", port: fleet.codexPort });
    let received = 0;
    connection.on("data", (bytes: Buffer) => { received += bytes.byteLength; });
    connection.pause();
    connection.write("request");
    await until(() => fleet.harness.relay.counts().pausedLegs > 0, context.signal);
    const ended = once(connection, "end");
    connection.resume();
    await ended;
    assert.equal(received, FLOOD_BYTES);
  } finally {
    await fleet.close();
    await balancer.close();
  }
});

const STALLED_REPLY_BYTES = 4 * 1024 * 1024;

void test("an agent that stops reading for longer than the relay's heartbeat window keeps its stream, and every byte arrives", options, async (context) => {
  let balancerFlushed = false;
  const balancer = await startBalancer(answering((socket) => {
    socket.once("data", () => socket.end(Buffer.alloc(STALLED_REPLY_BYTES, 0x3c), () => { balancerFlushed = true; }));
  }));
  const fleet = await startFleet(balancer, context.signal);
  const connection = connect({ host: "127.0.0.1", port: fleet.claudePort, allowHalfOpen: true });
  const closed = new Promise<void>((resolve) => connection.once("close", () => resolve()));
  try {
    let received = 0;
    let ending: "end" | "reset" | undefined;
    connection.on("data", (bytes: Buffer) => { received += bytes.byteLength; });
    connection.once("end", () => { ending ??= "end"; });
    connection.once("error", () => { ending ??= "reset"; });
    connection.pause();
    connection.write("request");
    await until(() => balancerFlushed || fleet.harness.relay.counts().pausedLegs > 0, context.signal);
    await stepAnswering(fleet.harness, 60_000, context.signal);
    connection.resume();
    await until(() => ending !== undefined, context.signal);
    assert.deepEqual(fleet.harness.logs.filter((entry) => entry.event === "leg-closed").map((entry) => entry.reason), []);
    assert.equal(ending, "end");
    assert.equal(received, STALLED_REPLY_BYTES);
    assert.equal(fleet.harness.logs.some((entry) => entry.event === "leg-closed" && entry.reason === "heartbeat-missed"), false);
  } finally {
    // A FIN leaves the agent's half-open socket writable after the reply ends.
    connection.destroy();
    await closed;
    await fleet.close();
    await balancer.close();
  }
});

void test("a stalled balancer makes both connectors stop reading: the gateway past the held-bytes bound, the client at its agent", options, async (context) => {
  let balancerSocket: Socket | undefined;
  let balancerReceived = 0;
  const balancer = await startBalancer(answering((socket) => {
    balancerSocket = socket;
    socket.pause();
    socket.on("data", (bytes: Buffer) => { balancerReceived += bytes.byteLength; });
  }));
  const fleet = await startFleet(balancer, context.signal);
  const connection = connect({ host: "127.0.0.1", port: fleet.claudePort });
  connection.on("error", () => undefined);
  try {
    const chunk = Buffer.alloc(MAX_DATA_MESSAGE_BYTES, 0x5a);
    let sent = 0;
    // A fixed payload can drain before both connectors pause when TCP buffers absorb more bytes.
    await until(() => {
      if (fleet.client.counts().connectionsPaused === 1 && fleet.pool.counts().relayPaused === 1) return true;
      assert.equal(connection.destroyed, false, "agent connection closed before backpressure reached both connectors");
      if (!connection.writableNeedDrain) {
        connection.write(chunk);
        sent += chunk.byteLength;
      }
      return false;
    }, context.signal);
    assert.ok(fleet.pool.counts().heldBytes <= HELD_BYTES_CEILING, `gateway holds ${String(fleet.pool.counts().heldBytes)} bytes`);
    assert.ok(fleet.client.counts().heldBytes <= MAX_HELD_BYTES, `client holds ${String(fleet.client.counts().heldBytes)} bytes`);
    balancerSocket?.resume();
    await until(() => balancerReceived === sent, context.signal);
  } finally {
    connection.destroy();
    await fleet.close();
    await balancer.close();
  }
});

/** Accepts TCP and never answers the upgrade, as a wedged relay or proxy would. */
async function startHungRelay(): Promise<Readonly<{ url: string; accepted: () => number; close(): Promise<void> }>> {
  const held: Socket[] = [];
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    held.push(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    url: `ws://127.0.0.1:${portOf(server)}`,
    accepted: () => held.length,
    close: async () => {
      for (const socket of held) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

void test("an upgrade the relay never answers resets the agent's connection at the handshake deadline", options, async (context) => {
  const relay = await startHungRelay();
  const clock = new StepClock();
  const client = new GatewayClientPorts({ relayUrl: relay.url, secret: FLEET_SECRET, ports: { claude: 0 }, clock });
  try {
    const { claude: port } = await client.start();
    const connection = connect({ host: "127.0.0.1", port: port ?? assert.fail("Gateway client port missing") });
    let ending: string | undefined;
    connection.once("error", (error: NodeJS.ErrnoException) => { ending ??= error.code ?? "error"; });
    connection.once("close", () => { ending ??= "close"; });
    await until(() => relay.accepted() === 1, context.signal);
    clock.advance(RELAY_HANDSHAKE_MILLISECONDS - 1);
    assert.equal(ending, undefined);
    clock.advance(1);
    await until(() => ending !== undefined, context.signal);
    assert.equal(ending, "ECONNRESET");
  } finally {
    await client.stop();
    await relay.close();
  }
});

void test("a pool dial the relay never answers is abandoned at the handshake deadline and redialed", options, async (context) => {
  const relay = await startHungRelay();
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: relay.url, secret: GATEWAY_SECRET, ports: { claude: 1 }, clock });
  pool.start();
  try {
    await until(() => relay.accepted() === 1, context.signal);
    clock.advance(RELAY_HANDSHAKE_MILLISECONDS - 1);
    assert.equal(pool.counts().dialing, 1);
    clock.advance(1);
    await until(() => pool.counts().dialing === 0, context.signal);
    clock.advance(POOL_REDIAL_INITIAL_MILLISECONDS);
    await until(() => relay.accepted() === 2 && pool.counts().dialing === 1, context.signal);
  } finally {
    await pool.stop();
    await relay.close();
  }
});
