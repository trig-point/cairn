import assert from "node:assert/strict";
import { EventEmitter, once } from "node:events";
import type { AddressInfo } from "node:net";
import test, { type TestContext } from "node:test";
import { PROTOCOL_VERSION_MAX, PROTOCOL_VERSION_MIN, SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract";
import { SecretValue } from "@cairn/contract/config";
import WebSocket, { WebSocketServer } from "ws";
import { credentialSubprotocol } from "../src/auth.ts";
import {
  BROWSER_SOCKET_PING_INTERVAL_MILLISECONDS,
  keepBrowserSocketAlive,
  type KeepaliveSocket,
  type KeepaliveTimers,
} from "../src/browser-socket-keepalive.ts";
import { serveBrowserSocket, type SidecarHandle } from "../src/sidecar.ts";
import {
  ALLOWED_ORIGIN,
  closeTestSidecar,
  closeWebSocket,
  sidecarConfig,
  startHandshakeTestSidecar,
  VALID_TOKEN,
  withTestDeadline,
} from "./helpers.mts";

/** Interval timers a test steps by hand; `live` holds every interval not yet cleared. */
class SteppedTimers implements KeepaliveTimers {
  public readonly live = new Map<number, () => void>();
  private nextHandle = 0;
  public readonly setInterval = (callback: () => void, milliseconds: number): unknown => {
    assert.equal(milliseconds, BROWSER_SOCKET_PING_INTERVAL_MILLISECONDS);
    this.nextHandle += 1;
    this.live.set(this.nextHandle, callback);
    return this.nextHandle;
  };
  public readonly clearInterval = (handle: unknown): void => { this.live.delete(handle as number); };
  public step(): void {
    for (const callback of [...this.live.values()]) callback();
  }
}

/** A socket double that records pings and terminations and answers pings only while `answering`. */
class RecordingSocket extends EventEmitter {
  public answering = true;
  public pingThrows = false;
  public pings = 0;
  public terminated = false;
  public ping(): void {
    if (this.pingThrows) throw new Error("WebSocket is not open");
    this.pings += 1;
    if (this.answering) this.emit("pong");
  }
  public terminate(): void {
    this.terminated = true;
    this.emit("close");
  }
}

function keepAlive(socket: RecordingSocket, timers: SteppedTimers): void {
  keepBrowserSocketAlive(socket as unknown as KeepaliveSocket, timers);
}

void test("an answering socket is pinged every interval and stays open", () => {
  const timers = new SteppedTimers();
  const socket = new RecordingSocket();
  keepAlive(socket, timers);
  for (let interval = 0; interval < 4; interval += 1) timers.step();
  assert.equal(socket.pings, 4);
  assert.equal(socket.terminated, false);
});

void test("a socket that stops answering is terminated at the next interval", () => {
  const timers = new SteppedTimers();
  const socket = new RecordingSocket();
  keepAlive(socket, timers);
  timers.step();
  socket.answering = false;
  timers.step();
  assert.equal(socket.terminated, false, "the unanswered ping still has one interval to be answered");
  timers.step();
  assert.equal(socket.terminated, true);
  assert.equal(socket.pings, 2, "no ping is sent once the miss is seen");
});

void test("a socket whose ping throws is terminated at that tick", () => {
  const timers = new SteppedTimers();
  const socket = new RecordingSocket();
  keepAlive(socket, timers);
  socket.pingThrows = true;
  assert.doesNotThrow(() => { timers.step(); });
  assert.equal(socket.terminated, true);
  assert.equal(timers.live.size, 0);
});

void test("closing a socket leaves no live ping timer", () => {
  const timers = new SteppedTimers();
  const socket = new RecordingSocket();
  keepAlive(socket, timers);
  assert.equal(timers.live.size, 1);
  socket.emit("close");
  assert.equal(timers.live.size, 0);
});

type BrowserPair = Readonly<{ client: WebSocket; served: WebSocket }>;

/** Opens a real browser client and completes its hello, returning both ends of the connection. */
async function openBrowserClient(handle: SidecarHandle, served: Promise<WebSocket>, options: Readonly<{ autoPong: boolean; headers?: Record<string, string> }>): Promise<BrowserPair> {
  const socketUrl = new URL("/ws", "ws://127.0.0.1");
  socketUrl.hostname = handle.address.host;
  socketUrl.port = String(handle.address.port);
  const protocols = [SIDECAR_AUTH_SUBPROTOCOL, credentialSubprotocol(new SecretValue(VALID_TOKEN))];
  const client = new WebSocket(socketUrl, protocols, { origin: ALLOWED_ORIGIN, autoPong: options.autoPong, ...(options.headers === undefined ? {} : { headers: options.headers }) });
  await withTestDeadline(once(client, "open"), "browser upgrade");
  client.send(JSON.stringify({ type: "hello", requestId: "hello", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [] }));
  return { client, served: await withTestDeadline(served, "browser hello") };
}

void test("the sidecar's browser /ws server pings each connection and drops one that stops answering", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const servedSockets: Array<(socket: WebSocket) => void> = [];
  const nextServed = (): Promise<WebSocket> => new Promise((resolve) => { servedSockets.push(resolve); });
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), {
    onConnection: (connection) => { servedSockets.shift()?.(connection.socket); },
  });
  const answering = await openBrowserClient(handle, nextServed(), { autoPong: true });
  const silent = await openBrowserClient(handle, nextServed(), { autoPong: false });
  try {
    const silentClosed = withTestDeadline(once(silent.client, "close"), "silent socket close");
    for (let interval = 1; interval <= 4; interval += 1) {
      const answered = withTestDeadline(once(answering.served, "pong"), `pong ${interval}`);
      context.mock.timers.tick(BROWSER_SOCKET_PING_INTERVAL_MILLISECONDS);
      await answered;
    }
    const [closeCode] = await silentClosed as [number];
    assert.equal(closeCode, 1006, "the unanswering socket is terminated, not closed with a handshake");
    assert.equal(answering.client.readyState, WebSocket.OPEN);
  } finally {
    await closeWebSocket(answering.client);
    await closeWebSocket(silent.client);
    await closeTestSidecar(handle);
  }
});

void test("a lane socket served through serveBrowserSocket is not pinged", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const server = new WebSocketServer({ host: "127.0.0.1", port: 0 });
  await withTestDeadline(once(server, "listening"), "lane server listen");
  server.on("connection", (socket) => {
    serveBrowserSocket(socket, { helloTimeoutMilliseconds: 60_000, nodeId: undefined, inputOrigin: "automation", laneNodeId: "lane-node" });
  });
  const client = new WebSocket(`ws://127.0.0.1:${(server.address() as AddressInfo).port}`);
  let pings = 0;
  client.on("ping", () => { pings += 1; });
  try {
    await withTestDeadline(once(client, "open"), "lane upgrade");
    for (let interval = 0; interval < 3; interval += 1) context.mock.timers.tick(BROWSER_SOCKET_PING_INTERVAL_MILLISECONDS);
    // The server's reply, or its close, comes after any ping the ticks queued, so the count is final.
    client.send(JSON.stringify({ type: "hello", requestId: "barrier", protocolVersions: { min: PROTOCOL_VERSION_MIN, max: PROTOCOL_VERSION_MAX }, capabilities: [] }));
    await withTestDeadline(Promise.race([once(client, "message"), once(client, "close")]), "lane hello reply");
    assert.equal(pings, 0);
    assert.equal(client.readyState, WebSocket.OPEN);
  } finally {
    await closeWebSocket(client);
    await withTestDeadline(new Promise<void>((resolve) => { server.close(() => resolve()); }), "lane server close");
  }
});

const CHROME_ON_ANDROID = "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Mobile Safari/537.36";

async function servedPage(context: TestContext, autoPong: boolean, userAgent: string | null = CHROME_ON_ANDROID) {
  const lines: string[] = [];
  const write = process.stderr.write.bind(process.stderr);
  context.mock.method(process.stderr, "write", (chunk: string | Uint8Array) => {
    if (String(chunk).includes("page connection ended")) lines.push(String(chunk));
    return write(chunk);
  });
  const served = Promise.withResolvers<WebSocket>();
  const handle = await startHandshakeTestSidecar(sidecarConfig({ authToken: VALID_TOKEN }), {
    onConnection: (connection) => { served.resolve(connection.socket); },
  });
  const page = await openBrowserClient(handle, served.promise, {
    autoPong,
    ...(userAgent === null ? {} : { headers: { "user-agent": userAgent } }),
  });
  const ended = withTestDeadline(once(page.served, "close"), "page connection close");
  return { handle, ...page, ended, lines };
}

function assertOneLine(lines: readonly string[], closing: string): void {
  assert.equal(lines.length, 1);
  assert.match(lines[0]!, new RegExp(
    `^cairn-sidecar: \\S+Z page connection ended: ${closing}, open \\d+\\.\\ds, Chrome on Android, signed in, token\\n$`, "u",
  ));
}

void test("a page that closes leaves one line naming the other side", async (context) => {
  const page = await servedPage(context, true);
  try {
    page.client.close(1000, "a reason that is not on the list");
    await page.ended;
    assertOneLine(page.lines, `code 1000, reason "other", closed by other side`);
  } finally {
    await closeTestSidecar(page.handle);
  }
});

void test("a page whose network goes away leaves one line naming the host and no close code", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const page = await servedPage(context, false);
  try {
    context.mock.timers.tick(BROWSER_SOCKET_PING_INTERVAL_MILLISECONDS);
    context.mock.timers.tick(BROWSER_SOCKET_PING_INTERVAL_MILLISECONDS);
    await page.ended;
    assertOneLine(page.lines, `code 1006, reason "", closed by host`);
  } finally {
    await closeWebSocket(page.client);
    await closeTestSidecar(page.handle);
  }
});

void test("a host restart leaves one line for an open page naming the restart", async (context) => {
  const page = await servedPage(context, true);
  await closeTestSidecar(page.handle);
  await page.ended;
  assertOneLine(page.lines, `code 1012, reason "service-restart", closed by host`);
});

void test("a host close the page never answers leaves one line with the host's code and reason", async (context) => {
  context.mock.timers.enable({ apis: ["setInterval"] });
  const page = await servedPage(context, false);
  try {
    page.client.pause();
    page.served.close(1012, "service-restart");
    context.mock.timers.tick(BROWSER_SOCKET_PING_INTERVAL_MILLISECONDS);
    context.mock.timers.tick(BROWSER_SOCKET_PING_INTERVAL_MILLISECONDS);
    await page.ended;
    assertOneLine(page.lines, `code 1012, reason "service-restart", closed by host`);
  } finally {
    page.client.terminate();
    await closeTestSidecar(page.handle);
  }
});

void test("a client without a browser's user agent leaves no line", async (context) => {
  const page = await servedPage(context, true, null);
  try {
    page.client.close(1000);
    await page.ended;
    assert.deepEqual(page.lines, []);
  } finally {
    await closeTestSidecar(page.handle);
  }
});
