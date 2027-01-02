import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer, type IncomingMessage, type RequestListener, type ServerResponse } from "node:http";
import { connect, createServer, type Socket } from "node:net";
import { test } from "node:test";
import { setImmediate as nextTurn } from "node:timers/promises";
import fc from "fast-check";
import { WebSocket, WebSocketServer, type RawData } from "ws";
import { MAX_DATA_MESSAGE_BYTES, MODEL_RELAY_REFUSAL_HEADER, parseControlFrame, refusalResponse, type ControlFrame, type ModelRelayRefusal } from "@cairn/model-relay";
import { HELD_BYTES_CEILING, MAX_HELD_BYTES, RELAY_HANDSHAKE_MILLISECONDS, RELAY_SILENCE_MILLISECONDS } from "../src/model-gateway/bridge.ts";
import { teamClaudeConnectHead } from "../src/model-gateway/acceptance.ts";
import { GatewayClientPorts } from "../src/model-gateway/client-ports.ts";
import { GatewayStreamPool, POOL_BALANCER_PROBE_MILLISECONDS, POOL_REDIAL_INITIAL_MILLISECONDS } from "../src/model-gateway/gateway-pool.ts";
import { probeGeminiFilter } from "../src/model-gateway/probe.ts";
import { answering } from "./support/answering-balancer.mts";
import { CONNECTOR_TEST_HANG_CEILING_MS } from "./support/hang-ceiling.mts";
import {
  echo, exchangeThrough, FLEET_NODE, FLEET_SECRET, freePort, GATEWAY_SECRET, portOf, startBalancer, startRelay, StepClock, until,
  type Balancer, type RelayHarness,
} from "./support/relay-harness.mts";

const options = { timeout: CONNECTOR_TEST_HANG_CEILING_MS };
/** What Claude Code sends first; the gateway's end lets no other Claude stream through. */
const CLAUDE_HEAD = "CONNECT api.anthropic.com:443 HTTP/1.1\r\nHost: api.anthropic.com:443\r\nProxy-Authorization: Bearer lane-key\r\n\r\n";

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
    await until(() => harness.relay.counts().idlePool === 2 && pool.counts().idle === 2, signal);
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
          const sent = Buffer.concat([Buffer.from(balancerId === "claude" ? CLAUDE_HEAD : ""), payload]);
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
      const agent = connect({ host: "127.0.0.1", port: fleet.codexPort });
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
    const reply = await exchangeThrough(fleet.claudePort, Buffer.from(`${CLAUDE_HEAD}request`));
    assert.equal(balancerSawEnd, true);
    assert.equal(reply.ending, "end");
    assert.equal(reply.received.toString("utf8"), `reply:${CLAUDE_HEAD}request`);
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
    connection.write(CLAUDE_HEAD);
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
        assert.deepEqual(diagnostics, [`yo adapter: stream refused: ${reason} (503)`]);
        assert.ok(response instanceof Response, String(response));
        assert.equal(response.status, 503);
        assert.equal(response.headers.get(MODEL_RELAY_REFUSAL_HEADER), reason);
        assert.equal(await response.text(), "");
        assert.ok(chunksSent < 500, "The relay refused before the upload finished");

        const mismatched = reason === "state-stale";
        reply = mismatched ? reply.replace("503", "502") : reply.replace(`${MODEL_RELAY_REFUSAL_HEADER}: ${reason}\r\n`, "");
        await assert.rejects(fetch(`http://127.0.0.1:${port}/v1/models`, { signal: context.signal }), /fetch failed/);
        assert.equal(diagnostics.at(-1), `yo adapter: stream refused: ${mismatched ? "state-stale (502)" : "unreadable (503)"}`);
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
    const reply = await exchangeThrough(fleet.claudePort, Buffer.from(CLAUDE_HEAD));
    assert.equal(reply.received.toString("utf8"), CLAUDE_HEAD);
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
    connection.write(CLAUDE_HEAD);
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
    connection.write(CLAUDE_HEAD);
    let sent = CLAUDE_HEAD.length;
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

function assertPoolInvariant(pool: GatewayStreamPool, graceMs = 1_000): void {
  const snap = pool.slotsSnapshot();
  assert.equal(snap.slots.length, Math.max(0, snap.target - snap.idle), `open slots mismatch: ${JSON.stringify(snap)}`);
  if (snap.unassigned.length > 0) assert.ok(snap.slots.every((slot) => slot.attempts.length > 0 || slot.nextDialAt > snap.now), `empty slot ignored unassigned dial: ${JSON.stringify(snap)}`);
  for (const slot of snap.slots) {
    assert.ok(slot.attempts.length <= 2, `slot exceeded 2 dials: ${JSON.stringify(snap)}`);
    const hasFresh = slot.attempts.some((startedAt) => snap.now - startedAt < graceMs);
    const hasTwo = slot.attempts.length === 2;
    const waitingTimer = snap.hasTimer && (
      slot.nextDialAt > snap.now
      || (slot.attempts.length === 1 && snap.now - (slot.attempts[0] ?? 0) < graceMs)
    );
    const cappedInFlight = snap.idle + snap.dialing >= snap.target * 2 && snap.dialing > 0;
    assert.ok(hasFresh || hasTwo || waitingTimer || cappedInFlight, `slot invariant violated: ${JSON.stringify(snap)}`);
  }
}

void test("a pool dial the relay never answers is abandoned at the handshake deadline and redialed", options, async (context) => {
  const relay = await startHungRelay();
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: relay.url, secret: GATEWAY_SECRET, ports: { claude: 1 }, clock });
  pool.start();
  try {
    assertPoolInvariant(pool);
    await until(() => relay.accepted() === 1, context.signal);
    clock.advance(RELAY_HANDSHAKE_MILLISECONDS - 1);
    assertPoolInvariant(pool);
    await until(() => relay.accepted() === 2, context.signal);
    assert.equal(pool.counts().dialing, 2);
    clock.advance(1);
    await until(() => pool.counts().dialing === 1, context.signal);
    assertPoolInvariant(pool);
    clock.advance(POOL_REDIAL_INITIAL_MILLISECONDS);
    await until(() => relay.accepted() === 3 && pool.counts().dialing === 1, context.signal);
    assertPoolInvariant(pool);
  } finally {
    await pool.stop();
    assert.equal(clock.pending(), 0);
    await relay.close();
  }
});

/** Forwards TCP to `upstreamPort` except for one numbered connection, which it accepts and never answers. */
async function startSwallowProxy(upstreamPort: number, swallowedConnection: number): Promise<Readonly<{ url: string; accepted: () => number; close(): Promise<void> }>> {
  let accepted = 0;
  const sockets = new Set<Socket>();
  const server = createServer((downstream) => {
    accepted += 1;
    sockets.add(downstream);
    downstream.on("error", () => undefined).once("close", () => sockets.delete(downstream));
    if (accepted === swallowedConnection) return void downstream.pause();
    const upstream = connect({ host: "127.0.0.1", port: upstreamPort });
    sockets.add(upstream);
    upstream.on("error", () => downstream.destroy()).once("close", () => sockets.delete(upstream));
    downstream.on("error", () => upstream.destroy()).pipe(upstream).pipe(downstream);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return { url: `ws://127.0.0.1:${portOf(server)}`, accepted: () => accepted, close: async () => { for (const socket of sockets) socket.destroy(); await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

void test("a stream waiting on pool-empty is served within 2 seconds when the first replacement dial hangs", options, async (context) => {
  const harness = await startRelay(1);
  const balancer = await startBalancer(answering(echo));
  const proxy = await startSwallowProxy(harness.relay.port, 2);
  const refusals: ModelRelayRefusal[] = [];
  const pool = new GatewayStreamPool({ relayUrl: proxy.url, secret: GATEWAY_SECRET, ports: { codex: balancer.port }, clock: harness.clock });
  const client = new GatewayClientPorts({ relayUrl: harness.relayUrl, secret: FLEET_SECRET, ports: { codex: 0 }, clock: harness.clock, onRefusal: (_balancerId, refusal) => { if (refusal.reason !== "unreadable") refusals.push(refusal.reason); } });
  let holder: Socket | undefined;
  try {
    pool.start(); assertPoolInvariant(pool);
    await until(() => harness.relay.counts().idlePool === 1, context.signal);
    const { codex: clientPort } = await client.start(context.signal);
    assert.ok(clientPort);
    holder = connect({ host: "127.0.0.1", port: clientPort, allowHalfOpen: true }).on("error", () => undefined);
    await once(holder, "connect");
    holder.write("hold");
    await until(() => harness.relay.counts().pairedStreams === 1 && harness.relay.counts().idlePool === 0 && proxy.accepted() === 2, context.signal);
    const waiting = exchangeThrough(clientPort, Buffer.from("waiting"));
    await until(() => harness.relay.counts().pendingStreams === 1, context.signal);
    harness.clock.advance(1_000); assertPoolInvariant(pool);
    if (pool.counts().dialing !== 2) {
      // Advance through the relay's 2 s wait so the red failure records the real pool-empty refusal.
      harness.clock.advance(1_000);
      await waiting;
      assert.deepEqual(refusals, [], "waiting stream was refused before a replacement dial opened");
      assert.fail("a replacement dial did not open at 1 s while the hung dial stayed counted in dialing");
    }
    await until(() => proxy.accepted() === 3, context.signal);
    const reply = await waiting;
    assert.equal(reply.ending, "end");
    assert.equal(reply.received.toString("utf8"), "waiting");
    assert.deepEqual(refusals, []);
  } finally { holder?.destroy(); await client.stop(); await pool.stop(); await proxy.close(); await balancer.close(); await harness.close(); }
});

void test("all hanging pool dials stay capped at twice the target and stop clears dials and timers", options, async (context) => {
  const relay = await startHungRelay();
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: relay.url, secret: GATEWAY_SECRET, ports: { claude: 1 }, clock, initialTarget: 2 });
  pool.start(); assertPoolInvariant(pool);
  try {
    await until(() => relay.accepted() === 2, context.signal);
    assert.equal(pool.counts().dialing, 2);
    clock.advance(1_000); assertPoolInvariant(pool);
    await until(() => relay.accepted() === 4, context.signal);
    for (const ms of [0, 1_000, 5_000]) { clock.advance(ms); await nextTurn(); assertPoolInvariant(pool); assert.equal(relay.accepted(), 4); assert.equal(pool.counts().dialing, 4); }
    assert.equal(pool.counts().idle, 0);
    assert.equal(pool.counts().serving, 0);
  } finally {
    await pool.stop();
    assert.equal(clock.pending(), 0);
    assert.deepEqual(pool.counts(), { idle: 0, dialing: 0, serving: 0, relayPaused: 0, heldBytes: 0 });
    await relay.close();
  }
});

type PoolServer = Readonly<{ url: string; requests: () => number; sockets: WebSocket[]; accept(request: IncomingMessage, socket: Socket, head: Buffer, send?: (webSocket: WebSocket) => void): void; close(): Promise<void> }>;

const refusePoolCap = (socket: Socket): void => { socket.end("HTTP/1.1 503 Service Unavailable\r\nx-cairn-relay-refusal: pool-cap\r\nContent-Length: 0\r\n\r\n"); };

async function startPoolServer(onUpgrade: (count: number, request: IncomingMessage, socket: Socket, head: Buffer, server: PoolServer) => void): Promise<PoolServer> {
  let count = 0;
  const sockets: WebSocket[] = [];
  const held = new Set<Socket>();
  const wss = new WebSocketServer({ noServer: true, perMessageDeflate: false, handleProtocols: (protocols) => [...protocols][0] ?? false });
  const http = createHttpServer();
  const poolServer: PoolServer = {
    url: "", requests: () => count, sockets,
    accept(request, socket, head, send) { wss.handleUpgrade(request, socket, head, (webSocket) => { sockets.push(webSocket); send?.(webSocket); }); },
    async close() {
      for (const socket of sockets) socket.terminate();
      for (const tcpSocket of held) tcpSocket.destroy();
      http.closeAllConnections();
      await new Promise<void>((resolve) => wss.close(() => resolve()));
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
  http.on("upgrade", (request, socket, head) => {
    count += 1;
    const tcpSocket = socket as Socket;
    held.add(tcpSocket);
    tcpSocket.once("close", () => held.delete(tcpSocket)).on("error", () => undefined);
    onUpgrade(count, request, tcpSocket, head, poolServer);
  });
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  return { ...poolServer, url: `ws://127.0.0.1:${portOf(http)}` };
}

void test("a refused replacement dial backs off while a connection is serving", options, async (context) => {
  const balancer = await startBalancer(answering(echo));
  let refusedCount = 0;
  const server = await startPoolServer((count, request, socket, head, handle) => {
    if (count > 1) return refusePoolCap(socket);
    handle.accept(request, socket, head, (webSocket) => { webSocket.send(JSON.stringify({ type: "welcome", poolTarget: 1 })); webSocket.send(JSON.stringify({ type: "open", balancer: "codex" })); });
  });
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: server.url, secret: GATEWAY_SECRET, ports: { codex: balancer.port }, clock, initialTarget: 1, onRefusal: () => { refusedCount += 1; } });
  try {
    pool.start(); assertPoolInvariant(pool);
    await until(() => pool.counts().serving === 1 && refusedCount === 1, context.signal);
    assertPoolInvariant(pool);
    // Retries fire at 0 s, 1 s, 3 s and 7 s, so 10 s sees 4 refusals.
    for (let second = 1; second <= 10; second += 1) {
      const before = refusedCount;
      clock.advance(1_000);
      if (second === 1 || second === 3 || second === 7) await until(() => refusedCount === before + 1, context.signal);
      await nextTurn(); assertPoolInvariant(pool);
    }
    assert.equal(refusedCount, 4);
    assert.equal(pool.counts().serving, 1);
  } finally { await pool.stop(); await server.close(); await balancer.close(); }
});

void test("a dial that fails after 1.5 seconds still backs off across a minute", options, async (context) => {
  const clock = new StepClock();
  let refusedCount = 0;
  const server = await startPoolServer((_count, _request, socket) => {
    const timer = clock.setTimeout(() => { if (!socket.destroyed) refusePoolCap(socket); }, 1_500);
    socket.once("close", () => clock.clearTimeout(timer));
  });
  const pool = new GatewayStreamPool({ relayUrl: server.url, secret: GATEWAY_SECRET, ports: { codex: 1 }, clock, initialTarget: 1, onRefusal: () => { refusedCount += 1; } });
  try {
    pool.start(); assertPoolInvariant(pool);
    await until(() => server.requests() === 1, context.signal);
    for (let step = 0; step < 600; step += 1) { clock.advance(100); await nextTurn(); assertPoolInvariant(pool); }
    assert.ok(server.requests() <= 12, `expected at most 12 dials over 60 s with backoff, saw ${String(server.requests())} (refused ${String(refusedCount)})`);
  } finally { await pool.stop(); await server.close(); }
});

void test("a connection consumed during a refusal pause is replaced at once while the failed slot stays paused", options, async (context) => {
  const balancer = await startBalancer(answering(echo));
  let refusedCount = 0;
  let refuseSecond: (() => void) | undefined;
  const server = await startPoolServer((count, request, socket, head, handle) => {
    if (count === 1) handle.accept(request, socket, head, (webSocket) => webSocket.send(JSON.stringify({ type: "welcome", poolTarget: 2 })));
    else if (count === 2) refuseSecond = () => refusePoolCap(socket);
  });
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: server.url, secret: GATEWAY_SECRET, ports: { codex: balancer.port }, clock, initialTarget: 2, onRefusal: () => { refusedCount += 1; } });
  try {
    pool.start(); assertPoolInvariant(pool);
    await until(() => pool.counts().idle === 1 && refuseSecond !== undefined, context.signal);
    refuseSecond?.();
    await until(() => refusedCount === 1 && pool.counts().dialing === 0, context.signal); assertPoolInvariant(pool);
    server.sockets[0]?.send(JSON.stringify({ type: "open", balancer: "codex" }));
    await until(() => pool.counts().serving === 1 && server.requests() === 3, context.signal);
    await nextTurn(); assertPoolInvariant(pool);
    assert.equal(server.requests(), 3, "only the consumed slot is replaced while the failed slot waits");
    assert.equal(pool.counts().dialing, 1);
    clock.advance(999); await nextTurn(); assertPoolInvariant(pool);
    assert.equal(server.requests(), 3, "failed slot stays paused until 1 s");
    clock.advance(1); assertPoolInvariant(pool);
    await until(() => server.requests() === 5 && pool.counts().dialing === 3, context.signal);
    assert.deepEqual(pool.slotsSnapshot().slots.map((slot) => slot.attempts.length).sort(), [1, 2]);
  } finally { await pool.stop(); await server.close(); await balancer.close(); }
});

void test("a dial that opens clears an active refusal pause and refills the missing slot immediately", options, async (context) => {
  let refusedCount = 0;
  let completeSecond: (() => void) | undefined;
  const server = await startPoolServer((count, request, socket, head, handle) => {
    if (count === 1) refusePoolCap(socket);
    else if (count === 2) completeSecond = () => handle.accept(request, socket, head, (webSocket) => webSocket.send(JSON.stringify({ type: "welcome", poolTarget: 2 })));
  });
  const pool = new GatewayStreamPool({ relayUrl: server.url, secret: GATEWAY_SECRET, ports: { codex: 1 }, clock: new StepClock(), initialTarget: 2, onRefusal: () => { refusedCount += 1; } });
  try {
    pool.start(); assertPoolInvariant(pool);
    await until(() => refusedCount === 1 && server.requests() === 2 && completeSecond !== undefined, context.signal); assertPoolInvariant(pool);
    completeSecond?.();
    await until(() => pool.counts().idle === 1 && server.requests() === 3, context.signal); assertPoolInvariant(pool);
    assert.equal(pool.counts().dialing, 1);
  } finally { await pool.stop(); await server.close(); }
});

void test("a slow dial that opens after its replacement stays in reserve and neither socket is closed", options, async (context) => {
  let completeFirst: (() => void) | undefined;
  const server = await startPoolServer((count, request, socket, head, handle) => {
    const finish = () => handle.accept(request, socket, head, (webSocket) => webSocket.send(JSON.stringify({ type: "welcome", poolTarget: 1 })));
    if (count === 1) completeFirst = finish;
    else finish();
  });
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: server.url, secret: GATEWAY_SECRET, ports: { codex: 1 }, clock, initialTarget: 1 });
  try {
    pool.start(); assertPoolInvariant(pool);
    await until(() => server.requests() === 1 && completeFirst !== undefined, context.signal);
    clock.advance(1_000); assertPoolInvariant(pool);
    await until(() => pool.counts().idle === 1 && pool.counts().dialing === 1, context.signal); assertPoolInvariant(pool);
    completeFirst?.();
    await until(() => pool.counts().idle === 2 && pool.counts().dialing === 0, context.signal); assertPoolInvariant(pool);
    assert.equal(server.requests(), 2); assert.equal(pool.counts().serving, 0); assert.equal(server.sockets.length, 2);
    for (const socket of server.sockets) assert.equal(socket.readyState, WebSocket.OPEN);
  } finally { await pool.stop(); await server.close(); }
});

void test("consuming an idle socket always refills regardless of how a slow slot's two dials settle", options, async (context) => {
  const cases: readonly Readonly<{ label: string; steps: readonly Readonly<["first" | "second", "refused" | "opened" | "slow"]>[]; expectNewDial: boolean }>[] = [
    { label: "first refused while second dialing", steps: [["first", "refused"]], expectNewDial: true },
    { label: "second refused while first slow", steps: [["second", "refused"]], expectNewDial: true },
    { label: "first refused then second refused", steps: [["first", "refused"], ["second", "refused"]], expectNewDial: true },
    { label: "second refused then first refused", steps: [["second", "refused"], ["first", "refused"]], expectNewDial: true },
    { label: "first opened then second refused", steps: [["first", "opened"], ["second", "refused"]], expectNewDial: true },
    { label: "second opened then first refused", steps: [["second", "opened"], ["first", "refused"]], expectNewDial: true },
    { label: "first refused then second opened", steps: [["first", "refused"], ["second", "opened"]], expectNewDial: true },
    { label: "second refused then first opened", steps: [["second", "refused"], ["first", "opened"]], expectNewDial: true },
    { label: "second opened while first slow", steps: [["second", "opened"]], expectNewDial: true },
    { label: "first opened while second fresh", steps: [["first", "opened"]], expectNewDial: false },
    { label: "both dials slow", steps: [["second", "slow"]], expectNewDial: true },
  ];
  const balancer = await startBalancer(answering(echo));
  try {
    for (const entry of cases) {
      await context.test(entry.label, async () => {
        const actions = new Map<"first" | "second", { refuse: () => void; open: () => void }>();
        let refusedCount = 0;
        const server = await startPoolServer((count, request, socket, head, handle) => {
          const sendWelcome = (webSocket: WebSocket) => webSocket.send(JSON.stringify({ type: "welcome", poolTarget: 2 }));
          if (count === 1) return handle.accept(request, socket, head, sendWelcome);
          const key = count === 2 ? "first" : count === 3 ? "second" : undefined;
          if (key !== undefined) actions.set(key, { refuse: () => refusePoolCap(socket), open: () => handle.accept(request, socket, head, sendWelcome) });
        });
        const clock = new StepClock();
        // Start at target 1 so slot B starts only after socket A opens (openedSinceStart is false for B).
        const pool = new GatewayStreamPool({ relayUrl: server.url, secret: GATEWAY_SECRET, ports: { codex: balancer.port }, clock, initialTarget: 1, onRefusal: () => { refusedCount += 1; } });
        try {
          pool.start(); assertPoolInvariant(pool);
          await until(() => pool.counts().idle === 1 && actions.has("first"), context.signal);
          clock.advance(1_000); assertPoolInvariant(pool);
          await until(() => actions.has("second"), context.signal);
          let expectedRefused = 0, expectedIdle = 1, expectedDialing = 2;
          for (const [which, outcome] of entry.steps) {
            if (outcome === "slow") { clock.advance(1_000); await nextTurn(); assertPoolInvariant(pool); continue; }
            expectedDialing -= 1;
            if (outcome === "refused") { expectedRefused += 1; actions.get(which)?.refuse(); await until(() => refusedCount === expectedRefused && pool.counts().dialing === expectedDialing, context.signal); }
            else { expectedIdle += 1; actions.get(which)?.open(); await until(() => pool.counts().idle === expectedIdle && pool.counts().dialing === expectedDialing, context.signal); }
            assertPoolInvariant(pool);
          }
          const beforeRequests = server.requests(), beforeDialing = pool.counts().dialing;
          server.sockets[0]?.send(JSON.stringify({ type: "open", balancer: "codex" }));
          await until(() => pool.counts().serving === 1, context.signal);
          if (entry.expectNewDial) { assert.ok(pool.counts().dialing >= beforeDialing + 1, `${entry.label}: expected an immediate refill dial`); await until(() => server.requests() > beforeRequests, context.signal); }
          else { await nextTurn(); assert.equal(pool.counts().dialing, 1, `${entry.label}: expected only the spare dial`); assert.equal(server.requests(), beforeRequests, `${entry.label}: expected no extra dial`); }
          assertPoolInvariant(pool);
        } finally { await pool.stop(); await server.close(); }
      });
    }
  } finally { await balancer.close(); }
});

void test("slot B retries after A opens, B's replacement is refused, and B's first dial fails", options, async (context) => {
  const handles = new Map<number, { open: () => void; refuse: () => void }>();
  let refusedCount = 0;
  const server = await startPoolServer((count, request, socket, head, handle) => {
    handles.set(count, {
      open: () => handle.accept(request, socket, head, (webSocket) => webSocket.send(JSON.stringify({ type: "welcome", poolTarget: 2 }))),
      refuse: () => refusePoolCap(socket),
    });
  });
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: server.url, secret: GATEWAY_SECRET, ports: { codex: 1 }, clock, initialTarget: 2, onRefusal: () => { refusedCount += 1; } });
  try {
    pool.start(); assertPoolInvariant(pool);
    await until(() => handles.size === 2, context.signal);
    clock.advance(1_000); await until(() => handles.size === 4, context.signal); assertPoolInvariant(pool);
    handles.get(3)?.refuse(); await until(() => refusedCount === 1 && pool.counts().dialing === 3, context.signal); assertPoolInvariant(pool);
    handles.get(1)?.open(); await until(() => pool.counts().idle === 1, context.signal); assertPoolInvariant(pool);
    handles.get(4)?.refuse(); await until(() => refusedCount === 2 && pool.counts().dialing === 1, context.signal); assertPoolInvariant(pool);
    handles.get(2)?.refuse(); await until(() => refusedCount === 3 && pool.counts().dialing === 0, context.signal); assertPoolInvariant(pool);
    clock.advance(1_000); await until(() => server.requests() === 5, context.signal); assertPoolInvariant(pool);
    assert.equal(pool.counts().dialing, 1);
  } finally { await pool.stop(); assert.equal(clock.pending(), 0); await server.close(); }
});

void test("a slot whose first dial is refused after 1.5 s hedges its hanging replacement after grace and backoff", options, async (context) => {
  const handles = new Map<number, { refuse: () => void }>();
  let refusedCount = 0;
  const server = await startPoolServer((count, _request, socket) => { handles.set(count, { refuse: () => refusePoolCap(socket) }); });
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: server.url, secret: GATEWAY_SECRET, ports: { codex: 1 }, clock, initialTarget: 1, onRefusal: () => { refusedCount += 1; } });
  try {
    pool.start(); assertPoolInvariant(pool);
    await until(() => handles.size === 1, context.signal);
    clock.advance(1_000); await until(() => handles.size === 2, context.signal); assertPoolInvariant(pool);
    clock.advance(500); handles.get(1)?.refuse(); await until(() => refusedCount === 1 && pool.counts().dialing === 1, context.signal); assertPoolInvariant(pool);
    clock.advance(1_000); await until(() => server.requests() === 3, context.signal); assertPoolInvariant(pool);
    assert.equal(pool.counts().dialing, 2);
  } finally { await pool.stop(); assert.equal(clock.pending(), 0); await server.close(); }
});

void test("taking a slow dial that opened adopts its spare instead of dialing again and hedges the spare after grace", options, async (context) => {
  const balancer = await startBalancer(answering(echo));
  try {
    for (const { target, openFirst } of [{ target: 1, openFirst: true }, { target: 4, openFirst: false }]) {
      const handles = new Map<number, { open: () => void }>();
      const server = await startPoolServer((count, request, socket, head, handle) => {
        handles.set(count, { open: () => handle.accept(request, socket, head, (webSocket) => webSocket.send(JSON.stringify({ type: "welcome", poolTarget: target }))) });
      });
      const clock = new StepClock();
      const pool = new GatewayStreamPool({ relayUrl: server.url, secret: GATEWAY_SECRET, ports: { codex: balancer.port }, clock, initialTarget: target });
      try {
        pool.start(); assertPoolInvariant(pool);
        await until(() => handles.size === target, context.signal);
        clock.advance(1_000); assertPoolInvariant(pool);
        await until(() => handles.size === target * 2, context.signal);
        for (let idx = 0; idx < target; idx += 1) handles.get((openFirst ? 1 : target + 1) + idx)?.open();
        await until(() => pool.counts().idle === target, context.signal); assertPoolInvariant(pool);
        for (let idx = 0; idx < target; idx += 1) {
          server.sockets[idx]?.send(JSON.stringify({ type: "open", balancer: "codex" }));
          await until(() => pool.counts().serving === idx + 1, context.signal);
          await nextTurn(); assertPoolInvariant(pool);
        }
        await nextTurn(); assertPoolInvariant(pool);
        if (openFirst) {
          assert.equal(server.requests(), 2, "spare dial must be adopted instead of starting a third dial");
          assert.equal(pool.counts().dialing, 1);
          clock.advance(1_000); assertPoolInvariant(pool);
          await until(() => server.requests() === 3, context.signal);
          assert.equal(pool.counts().dialing, 2);
        } else {
          assert.equal(server.requests(), target * 3, "each slot must pair one hanging dial with one fresh dial");
          const snap = pool.slotsSnapshot();
          assert.deepEqual([pool.counts().dialing, snap.unassigned.length], [target * 2, 0]);
          for (const slot of snap.slots) assert.deepEqual([slot.attempts.length, slot.attempts.filter((startedAt) => snap.now - startedAt < 1_000).length], [2, 1]);
        }
      } finally { await pool.stop(); await server.close(); clock.advance(POOL_BALANCER_PROBE_MILLISECONDS); assert.equal(clock.pending(), 0); }
    }
  } finally { await balancer.close(); }
});

void test("random walk over pool dial outcomes preserves the slot invariant after every step", options, async () => {
  const balancer = await startBalancer(answering(echo));
  const pending: { open: () => void; refuse: () => void }[] = [];
  const opened: WebSocket[] = [];
  let target = 2;
  const server = await startPoolServer((_count, request, socket, head, handle) => {
    pending.push({
      open: () => handle.accept(request, socket, head, (webSocket) => { opened.push(webSocket); webSocket.send(JSON.stringify({ type: "welcome", poolTarget: target })); }),
      refuse: () => refusePoolCap(socket),
    });
  });
  const clock = new StepClock();
  const pool = new GatewayStreamPool({ relayUrl: server.url, secret: GATEWAY_SECRET, ports: { codex: balancer.port }, clock, initialTarget: target });
  const actions: readonly (readonly [string, number])[] = [["advance", 500], ["advance", 500], ["open", 0], ["refuse", 1], ["advance", 500], ["refuse", 0], ["consume", 0], ["target", 3], ["advance", 1_000], ["open", 0], ["consume", 0], ["target", 1], ["advance", 500], ["target", 2], ["refuse", 0], ["open", 0], ["advance", 1_000], ["target", 1], ["consume", 0], ["advance", 1_000], ["open", 0], ["target", 2], ["advance", 5_000], ["refuse", 0], ["refuse", 0], ["advance", 2_000], ["open", 0], ["open", 0], ["consume", 0]];
  try {
    pool.start(); assertPoolInvariant(pool);
    for (const [kind, value] of actions) {
      await nextTurn();
      const before = pool.slotsSnapshot();
      if (kind === "advance") clock.advance(value);
      else if (kind === "open" && pending.length > 0) pending.splice(value % pending.length, 1)[0]?.open();
      else if (kind === "refuse" && pending.length > 0) pending.splice(value % pending.length, 1)[0]?.refuse();
      else if (kind === "consume" && opened.length > 0) opened.shift()?.send(JSON.stringify({ type: "open", balancer: "codex" }));
      else if (kind === "target") { target = value; opened[0]?.send(JSON.stringify({ type: "welcome", poolTarget: target })); }
      await nextTurn(); await nextTurn();
      const after = pool.slotsSnapshot();
      assertPoolInvariant(pool);
      const beforeStarts = [...before.unassigned, ...before.slots.flatMap((slot) => slot.attempts)].filter((startedAt) => startedAt === after.now).length;
      const afterStarts = [...after.unassigned, ...after.slots.flatMap((slot) => slot.attempts)].filter((startedAt) => startedAt === after.now).length;
      if (afterStarts > beforeStarts) {
        assert.ok(after.unassigned.every((startedAt) => after.now - startedAt >= 1_000), `dialed while fresh unassigned dial existed: ${JSON.stringify({ before, after })}`);
        if (after.target >= before.target) assert.ok(after.idle + after.dialing <= after.target * 2, `exceeded dial cap: ${JSON.stringify(after)}`);
      }
    }
  } finally {
    await pool.stop(); await server.close(); await balancer.close();
    clock.advance(POOL_BALANCER_PROBE_MILLISECONDS); assert.equal(clock.pending(), 0);
  }
});

/** A Gemini balancer behind the whole relay, and a raw way to it from a member that filters nothing itself. */
async function startGeminiFleet(signal: AbortSignal, answer: RequestListener) {
  const harness = await startRelay(2, undefined, ["claude", "codex", "gemini"]);
  const seen: string[] = [];
  const balancer = createHttpServer({ maxHeaderSize: 64 * 1024 }, (incoming, response) => {
    const key = incoming.headers["x-goog-api-key"] ?? incoming.headers.authorization;
    // The pool's own keyless probe before each stream.
    if (key === undefined && incoming.url === "/v1beta/models") return void response.writeHead(401).end();
    seen.push(`${incoming.method} ${incoming.url} ${String(key)}`);
    answer(incoming, response);
  });
  balancer.listen(0, "127.0.0.1");
  await once(balancer, "listening");
  const pool = new GatewayStreamPool({ relayUrl: harness.relayUrl, secret: GATEWAY_SECRET, ports: { gemini: portOf(balancer) }, clock: harness.clock });
  const client = new GatewayClientPorts({ relayUrl: harness.relayUrl, secret: FLEET_SECRET, ports: { gemini: 0 }, clock: harness.clock });
  pool.start();
  await until(() => harness.relay.counts().idlePool === 2, signal);
  const { gemini: port } = await client.start();
  assert.ok(port);
  return {
    seen, pool, port, harness, balancer,
    async raw(wire: string): Promise<string> {
      const member = connect({ host: "127.0.0.1", port });
      member.write(wire);
      let reply = "";
      for await (const chunk of member) reply += String(chunk);
      await until(() => harness.relay.counts().idlePool === 2, signal);
      return reply;
    },
    async close(): Promise<void> {
      await client.stop();
      await pool.stop();
      await harness.close();
      balancer.closeAllConnections();
      balancer.close();
    },
  };
}

const MANAGEMENT_REFUSED = /^HTTP\/1\.1 403 [^]*\r\nx-cairn-relay-refused: 1\r\n/u;

const requestWire = (method: string, path: string, headers = "x-goog-api-key: member-key", body = ""): string =>
  `${method} ${path} HTTP/1.1\r\nHost: member\r\n${headers}\r\n${body === "" ? "" : `Content-Type: application/json\r\nContent-Length: ${body.length}\r\n`}\r\n${body}`;

void test("a member's raw Gemini stream never reaches the balancer's management", options, async (context) => {
  const fleet = await startGeminiFleet(context.signal, (_incoming, response) => { response.end("ok"); });
  try {
    for (const [method, path] of [
      ["GET", "/v0/management/config"], ["GET", "/v8/management/config"], ["PATCH", "/v8/management/config/management"], ["GET", "/management.html"],
      ["GET", "/v8/%6danagement/config"], ["GET", "/v8%2Fmanagement/config"], ["GET", "//v8/management/config"], ["GET", "/v8//management/config"],
      ["GET", "/v1beta/models/../../v8/management/config"], ["GET", "/v1/models/../../management.html"], ["GET", "http://127.0.0.1/management.html"], ["GET", "/v1/responses"], ["POST", "/v1/messages"],
    ] as const) {
      assert.match(await fleet.raw(requestWire(method, path)), MANAGEMENT_REFUSED, `${method} ${path}`);
    }
    assert.deepEqual(fleet.seen, []);
    const pipelined = await fleet.raw(requestWire("GET", "/v1beta/models") + requestWire("GET", "/v8/management/config"));
    assert.match(pipelined, /^HTTP\/1\.1 200 /u);
    assert.deepEqual(fleet.seen, ["GET /v1beta/models member-key"]);
    for (const [wire, status] of [
      ["CONNECT 127.0.0.1:8317 HTTP/1.1\r\nHost: member\r\n\r\n", 405],
      [requestWire("GET", "/v1beta/models", "Connection: upgrade\r\nUpgrade: websocket"), 400],
      [requestWire("GET", "/v1beta/models", "Content-Length: 4", "") + "body", 400],
      [requestWire("POST", "/v1/responses", "Transfer-Encoding: chunked\r\nContent-Length: 4") + "0\r\n\r\n", 400],
      [requestWire("GET", "/v1beta/models", `x-long: ${"a".repeat(70 * 1024)}`), 431],
    ] as const) assert.match(await fleet.raw(wire), new RegExp(`^HTTP/1\\.1 ${String(status)} `, "u"));
    assert.equal(fleet.seen.length, 1);
  } finally { await fleet.close(); }
});

void test("a member's model requests pass the relay unchanged, with that member's own key, query, headers and any size", options, async (context) => {
  const received: Readonly<{ url: string | undefined; headers: string[]; body: number }>[] = [];
  const fleet = await startGeminiFleet(context.signal, (incoming, response) => {
    let body = 0;
    incoming.on("data", (chunk: Buffer) => { body += chunk.length; });
    incoming.on("end", () => {
      received.push({ url: incoming.url, headers: incoming.rawHeaders, body });
      response.writeHead(200, ["x-balancer", "one", "x-balancer", "two", "Content-Encoding", "gzip", "x-long", "a".repeat(20 * 1024)]).end("answer");
    });
  });
  // Over the 16 KiB of headers and the 32 MiB of body that a member's own ports allow.
  const own = ["x-goog-api-key", "member-key", "Authorization", "Bearer member-key", "Accept-Encoding", "gzip", "x-repeat", "one", "x-repeat", "two", "x-long", "a".repeat(20 * 1024)];
  const lines = own.flatMap((name, index) => index % 2 === 0 ? [`${name}: ${own[index + 1] ?? ""}`] : []).join("\r\n");
  try {
    for (const [method, path, size] of [
      ["GET", "/v1beta/models?pageSize=1", 0], ["GET", "/v1beta/models/gemini-4-neon", 0], ["GET", "/v1/models", 0],
      ["POST", "/v1beta/models/gemini-4-neon:generateContent", 6], ["POST", "/v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse&x=%2F", 6],
      ["POST", "/v1beta/models/gemini-4-neon:countTokens", 6], ["POST", "/v1/responses", 40 * 1024 * 1024], ["POST", "/v1/responses/compact", 6],
      ["POST", "/v1/chat/completions", 6],
    ] as const) {
      const reply = await fleet.raw(requestWire(method, path, `${lines}\r\nx-hop: gone\r\nConnection: x-hop`, "b".repeat(size)));
      assert.match(reply, /^HTTP\/1\.1 200 OK\r\nx-balancer: one\r\nx-balancer: two\r\nContent-Encoding: gzip\r\n[^]*answer/u, path);
      const [seen] = received.splice(0);
      assert.deepEqual([seen?.url, seen?.body, seen?.headers.slice(0, 2 + own.length)], [path, size, ["Host", "member", ...own]], path);
      assert.equal(seen?.headers.includes("x-hop"), false);
    }
  } finally { await fleet.close(); }
});

void test("the balancer's own answer to Expect reaches the member, and its early refusal comes before any upload", options, async (context) => {
  const fleet = await startGeminiFleet(context.signal, (incoming, response) => { incoming.resume().on("end", () => { response.end("read"); }); });
  fleet.balancer.on("checkContinue", (incoming: IncomingMessage, response: ServerResponse) => {
    if (incoming.headers.authorization === "Bearer revoked") return void response.writeHead(401).end("no such key");
    response.writeContinue();
    fleet.balancer.emit("request", incoming, response);
  });
  const head = (key: string): string => `POST /v1/responses HTTP/1.1\r\nHost: member\r\nAuthorization: Bearer ${key}\r\nContent-Length: 4\r\nExpect: 100-continue\r\n\r\n`;
  try {
    assert.match(await fleet.raw(head("revoked")), /^HTTP\/1\.1 401 [^]*no such key/u);
    assert.match(await fleet.raw(`${head("member-key")}body`), /^HTTP\/1\.1 100 Continue\r\n\r\nHTTP\/1\.1 200 [^]*read/u);
  } finally { await fleet.close(); }
});

void test("a revoked machine's Gemini request ends at the balancer while another machine's goes on, and a broken reply does not look whole", options, async (context) => {
  const open = new Map<string, ServerResponse>();
  const ended: string[] = [];
  const fleet = await startGeminiFleet(context.signal, (incoming, response) => {
    const key = String(incoming.headers["x-goog-api-key"]);
    incoming.on("error", () => undefined);
    open.set(key, response);
    response.once("close", () => { ended.push(key); });
    // The uploading request is never answered.
    if (key !== "uploading") response.writeHead(200, { "content-type": "text/event-stream" }).write("data: first\n\n");
  });
  const other = new GatewayClientPorts({ relayUrl: fleet.harness.relayUrl, secret: GATEWAY_SECRET, ports: { gemini: 0 }, clock: fleet.harness.clock });
  const { gemini: otherPort } = await other.start();
  const stream = (port: number, key: string, length = 2) => {
    const member = connect({ host: "127.0.0.1", port }).on("error", () => undefined);
    const seen = { reply: "", closed: false };
    member.on("data", (chunk: Buffer) => { seen.reply += chunk.toString(); }).once("close", () => { seen.closed = true; });
    member.write(`POST /v1beta/models/gemini-4-neon:streamGenerateContent?alt=sse HTTP/1.1\r\nHost: member\r\nx-goog-api-key: ${key}\r\nContent-Length: ${String(length)}\r\n\r\n{}`);
    return seen;
  };
  try {
    const revoked = stream(fleet.port, "revoked");
    stream(fleet.port, "uploading", 1024);
    const kept = stream(otherPort ?? assert.fail("no port"), "kept");
    await until(() => open.size === 3 && revoked.reply.includes("first") && kept.reply.includes("first"), context.signal);
    fleet.harness.revoke(FLEET_NODE);
    await until(() => { fleet.harness.clock.advance(1_000); return ended.length === 2; }, context.signal);
    assert.deepEqual(ended.sort(), ["revoked", "uploading"]);
    open.get("kept")?.write("data: second\n\n");
    await until(() => kept.reply.includes("second"), context.signal);
    open.get("kept")?.destroy();
    await until(() => kept.closed, context.signal);
    assert.equal(kept.reply.endsWith("0\r\n\r\n"), false);
  } finally {
    await other.stop();
    await fleet.close();
  }
});

void test("the filter check tells this connector from one that relays every path to a balancer that refuses management itself", options, async (context) => {
  const fleet = await startGeminiFleet(context.signal, (_incoming, response) => { response.writeHead(403).end("remote management disabled"); });
  const check = () => probeGeminiFilter({ relayUrl: fleet.harness.relayUrl, secret: GATEWAY_SECRET, waitMs: 1_000, clock: fleet.harness.clock });
  try {
    assert.equal(await check(), "filtered");
    assert.deepEqual(fleet.seen, []);
    await fleet.pool.stop();
    assert.equal(await check(), "unanswered");
    const raw = new GatewayStreamPool({ relayUrl: fleet.harness.relayUrl, secret: GATEWAY_SECRET, ports: { gemini: portOf(fleet.balancer) }, clock: fleet.harness.clock,
      dial: () => connect({ host: "127.0.0.1", port: portOf(fleet.balancer), allowHalfOpen: true }) });
    raw.start();
    try {
      await until(() => fleet.harness.relay.counts().idlePool === 2, context.signal);
      assert.equal(await check(), "unfiltered");
    } finally { await raw.stop(); }
  } finally { await fleet.close(); }
});

void test("a Claude stream reaches the balancer only as a tunnel to Anthropic", options, async (context) => {
  const opened: string[] = [];
  const balancer = await startBalancer(answering((socket) => {
    socket.once("data", (bytes: Buffer) => { opened.push(bytes.toString()); socket.end("balancer"); });
  }));
  const fleet = await startFleet(balancer, context.signal);
  const send = async (wire: string): Promise<string> => {
    const reply = (await exchangeThrough(fleet.claudePort, Buffer.from(wire))).received.toString();
    await until(() => fleet.harness.relay.counts().idlePool === 2, context.signal);
    return reply;
  };
  const connectHead = (target: string): string => `CONNECT ${target} HTTP/1.1\r\nHost: ${target}\r\nProxy-Authorization: Bearer member-key\r\n\r\n`;
  try {
    for (const target of ["172.17.0.3:8317", "172.17.0.1:8317", "host.docker.internal:8317", "api.anthropic.com:8317", "anthropic.com.example.test:443", "notanthropic.com:443"]) {
      assert.match(await send(connectHead(target)), /^HTTP\/1\.1 403 /u, target);
    }
    // TeamClaude also relays plain HTTP to an address the caller names.
    assert.match(await send(requestWire("GET", "http://172.17.0.3:8317/v8/management/config", "x-api-key: member-key")), /^HTTP\/1\.1 405 /u);
    assert.match(await send("not a request"), /^HTTP\/1\.1 400 /u);
    assert.deepEqual(opened, []);
    const cairnKeyCheck = teamClaudeConnectHead("api.anthropic.com:443", "member-key");
    for (const allowed of [connectHead("api.anthropic.com:443"), connectHead("anthropic.com:443"), cairnKeyCheck]) {
      assert.equal(await send(allowed), "balancer");
      assert.equal(opened.pop(), allowed);
    }
  } finally {
    await fleet.close();
    await balancer.close();
  }
});
