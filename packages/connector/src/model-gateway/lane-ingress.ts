import { once } from "node:events";
import { existsSync } from "node:fs";
import { connect, createServer, type Socket } from "node:net";
import { Transform } from "node:stream";
import { systemClock, type RelayClock } from "@cairn/model-relay";
import { PAID_HOOK_WAIT_MILLISECONDS } from "../paid-conversations.ts";
import { teamClaudeConnectHead } from "./acceptance.ts";
import { createGeminiIngressServer, GEMINI_BODY_LIMIT } from "./gemini-ingress.ts";
import { createGeminiRelayServer } from "./gemini-relay.ts";
import { createPaidCodexServer } from "./paid-codex-port.ts";

/** A head that has not ended by this size is refused rather than buffered further. */
const MAX_HEAD_BYTES = 16 * 1024;
/** A refused upload that has not arrived by this long after the refusal is cut. */
const REFUSED_UPLOAD_MILLISECONDS = 10_000;
const HOOK_LOOK_MILLISECONDS = 100;
const MODEL_DOMAIN = "anthropic.com";
const MODEL_PORT = 443;
/** codex-lb serves the Codex responses API, WebSocket included, under this path. */
export const CODEX_BASE_PATH = "/backend-api/codex";
const TARGET = /^(\[[0-9a-f:.]+\]|[a-z0-9.-]+):(\d{1,5})$/iu;
type RefusalStatus = 400 | 403 | 405 | 431 | 502 | 503;
const STATUS_TEXT: Readonly<Record<RefusalStatus, string>> = {
  400: "Bad Request", 403: "Forbidden", 405: "Method Not Allowed", 431: "Request Header Fields Too Large", 502: "Bad Gateway", 503: "Service Unavailable",
};

export type LaneIngressOptions = Readonly<{
  /** The gateway's loopback entry: this machine's member listener, or TeamClaude on the gateway machine. */
  upstreamPort: number;
  /** The connector's key for the current model request. */
  readKey: () => string | undefined;
  row?: string;
  marker?: string;
  /** A recovered lane's existing port; omitted picks a free one. */
  port?: number;
  /** The model API or CONNECT proxy served on this listener. A "-relay" one is the gateway's end of a relay stream: it adds no key. */
  protocol?: "connect" | "codex" | "gemini" | "paid-codex" | "claude-relay" | "gemini-relay";
  /** Told when a model tunnel could not reach the upstream port at all. */
  onUnreachable?: () => void;
  /** Times a refused upload; a test steps its own. */
  clock?: RelayClock;
}>;

export type LaneIngress = Readonly<{ port: number; close: () => void }>;

/**
 * The connector's hop for a lane's model traffic. The lane's own credential headers are dropped and
 * the connector's key is added, so the lane never holds it. In "connect" mode (Claude) a model tunnel
 * goes to the gateway with the key, any other host is tunnelled directly with no key, and anything
 * but a CONNECT is refused. In "codex" mode only requests under the Codex path are forwarded. After
 * the head, bytes pass through untouched. Gemini serves native API requests over HTTP.
 */
export async function openLaneIngress(options: LaneIngressOptions): Promise<LaneIngress> {
  const sockets = new Set<Socket>();
  const track = (socket: Socket): void => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
  };
  const http = options.protocol === "gemini" ? createGeminiIngressServer(options.upstreamPort, options.readKey)
    : options.protocol === "gemini-relay" ? createGeminiRelayServer(options.upstreamPort)
    : options.protocol === "paid-codex" ? createPaidCodexServer(options.upstreamPort, options.readKey) : undefined;
  const server = http ?? createServer({ allowHalfOpen: true }, (lane) => {
        track(lane);
        readHead(lane, options, track);
      });
  http?.on("connection", track);
  server.listen(options.port ?? 0, "127.0.0.1");
  await once(server, "listening");
  server.unref();
  const address = server.address();
  if (address === null || typeof address === "string") {
    server.close();
    throw new Error("Lane ingress has no TCP address");
  }
  return {
    port: address.port,
    close: () => {
      server.close();
      for (const socket of sockets) socket.destroy();
    },
  };
}

function readHead(lane: Socket, options: LaneIngressOptions, track: (socket: Socket) => void): void {
  let buffered = Buffer.alloc(0);
  lane.on("error", () => undefined);
  const onData = (chunk: Buffer): void => {
    buffered = Buffer.concat([buffered, chunk]);
    const end = buffered.indexOf("\r\n\r\n");
    if (end < 0) {
      if (buffered.length > MAX_HEAD_BYTES) finish(lane, onData, 431);
      return;
    }
    lane.off("data", onData).off("end", onEnd);
    lane.pause();
    tunnel(lane, buffered.subarray(0, end).toString("latin1"), buffered.subarray(end + 4), options, track);
  };
  const onEnd = (): void => { finish(lane, onData, 400); };
  lane.on("data", onData);
  lane.once("end", onEnd);
}

function tunnel(lane: Socket, head: string, rest: Buffer, options: LaneIngressOptions, track: (socket: Socket) => void): void {
  const refused = (status: RefusalStatus): void => refuse(lane, status, unreadBody(head, rest.length), options.clock);
  if (options.protocol === "codex") return forwardCodex(lane, head, rest, options, track, refused);
  const requestLine = /^([A-Z]+) (\S+) HTTP\/1\.[01]$/u.exec(head.split("\r\n", 1)[0] ?? "");
  if (requestLine === null) return refused(400);
  if (requestLine[1] !== "CONNECT") return refused(405);
  const target = TARGET.exec(requestLine[2] ?? "");
  const port = Number(target?.[2]);
  if (target === null || port < 1 || port > 65_535) return refused(400);
  const host = (target[1] ?? "").toLowerCase().replace(/^\[(.*)\]$/u, "$1");
  const toModel = host === MODEL_DOMAIN || host.endsWith(`.${MODEL_DOMAIN}`);
  const relayed = options.protocol === "claude-relay";
  // TeamClaude tunnels to any private address, the other balancers' management included.
  if (toModel ? port !== MODEL_PORT : relayed) return refused(403);
  if (relayed) {
    return splice(lane, connect({ host: "127.0.0.1", port: options.upstreamPort, allowHalfOpen: true }),
      Buffer.concat([Buffer.from(`${head}\r\n\r\n`, "latin1"), rest]), undefined, track, refused, undefined, true);
  }
  if (toModel) {
    const key = options.readKey();
    if (key === undefined) return refused(503);
    const head = Buffer.from(teamClaudeConnectHead(`${host}:${String(port)}`, key, options.row), "latin1");
    const open = (): void => splice(lane, connect({ host: "127.0.0.1", port: options.upstreamPort, allowHalfOpen: true }), Buffer.concat([head, rest]), undefined, track, (status) => {
      options.onUnreachable?.();
      refused(status);
    }, options.marker);
    return whenHookRan(lane, options, open, () => refused(403));
  }
  splice(lane, connect({ host, port, allowHalfOpen: true }), rest, "HTTP/1.1 200 Connection Established\r\n\r\n", track, refused);
}

function whenHookRan(lane: Socket, { marker, clock = systemClock }: LaneIngressOptions, open: () => void, refused: () => void): void {
  const until = clock.now() + PAID_HOOK_WAIT_MILLISECONDS;
  const look = (): void => {
    if (lane.destroyed) return;
    if (marker === undefined || existsSync(marker)) return open();
    if (clock.now() >= until) return refused();
    clock.setTimeout(look, HOOK_LOOK_MILLISECONDS);
  };
  look();
}

/**
 * Each non-WebSocket request is sent with `Connection: close`, so one connection carries one head and
 * no later request on it can reach the gateway without the key.
 */
function forwardCodex(lane: Socket, head: string, rest: Buffer, options: LaneIngressOptions, track: (socket: Socket) => void,
  refused: (status: RefusalStatus) => void): void {
  const [requestLine = "", ...headerLines] = head.split("\r\n");
  const request = /^([A-Z]+) (\S+) HTTP\/1\.1$/u.exec(requestLine);
  if (request === null || headerLines.some((line) => /^[ \t]/u.test(line))) return refused(400);
  if (request[1] === "CONNECT") return refused(405);
  if (!underCodexPath(request[2] ?? "")) return refused(403);
  const key = options.readKey();
  if (key === undefined) return refused(503);
  const webSocket = headerLines.some((line) => /^upgrade:\s*websocket\s*$/iu.test(line));
  const kept = headerLines.filter((line) => !/^(?:authorization|proxy-authorization|connection):/iu.test(line));
  const newHead = [requestLine, ...kept, `Connection: ${webSocket ? "Upgrade" : "close"}`, `Authorization: Bearer ${key}`].join("\r\n");
  splice(lane, connect({ host: "127.0.0.1", port: options.upstreamPort, allowHalfOpen: true }),
    Buffer.concat([Buffer.from(`${newHead}\r\n\r\n`, "latin1"), rest]), undefined, track, refused);
}

function underCodexPath(target: string): boolean {
  const path = target.split("?", 1)[0] ?? "";
  return (path === CODEX_BASE_PATH || path.startsWith(`${CODEX_BASE_PATH}/`)) && !path.split("/").some((segment) => /^(?:\.|%2e){1,2}$/iu.test(segment));
}

function splice(lane: Socket, upstream: Socket, toUpstream: Buffer, toLane: string | undefined, track: (socket: Socket) => void,
  refused: (status: RefusalStatus) => void, marker?: string, passesReset = false): void {
  track(upstream);
  let connected = false;
  const abort = (): void => { if (passesReset) lane.resetAndDestroy(); else lane.destroy(); };
  upstream.on("error", () => {
    if (!connected) refused(502);
    else abort();
  });
  upstream.once("connect", () => {
    connected = true;
    if (toLane !== undefined) lane.write(toLane);
    if (toUpstream.length > 0) upstream.write(toUpstream);
    (marker === undefined ? lane : lane.pipe(new Transform({ transform(chunk: Buffer, _encoding, done) {
      if (existsSync(marker)) return done(null, chunk);
      lane.destroy();
      upstream.destroy();
      done();
    } }))).pipe(upstream);
    upstream.pipe(lane);
    lane.resume();
  });
  // A clean close lets the peer flush buffered data first; a failed close aborts it immediately.
  lane.once("close", (hadError: boolean) => { if (hadError) upstream.destroy(); else upstream.destroySoon(); });
  upstream.once("close", (hadError: boolean) => {
    if (!connected) return;
    if (hadError) abort();
    else lane.destroySoon();
  });
}

function finish(lane: Socket, onData: (chunk: Buffer) => void, status: RefusalStatus): void {
  lane.off("data", onData);
  refuse(lane, status);
}

/** Body bytes still to come after the head; a chunked body does not say. */
function unreadBody(head: string, received: number): number | "chunked" {
  if (/\r\ntransfer-encoding:/iu.test(head)) return "chunked";
  return Number(/\r\ncontent-length:[ \t]*(\d+)/iu.exec(head)?.[1] ?? 0) - received;
}

/**
 * Closing with upload bytes unread resets the lane before it reads the refusal, so the upload is read
 * first. GEMINI_BODY_LIMIT is how much of a refused upload Cairn reads.
 */
function refuse(lane: Socket, status: RefusalStatus, unread: number | "chunked" = 0, clock: RelayClock = systemClock): void {
  if (lane.destroyed) return;
  const close = (): void => { lane.destroy(); };
  lane.end(`HTTP/1.1 ${String(status)} ${STATUS_TEXT[status]}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n`, () => {
    if (lane.destroyed || (unread !== "chunked" && (unread <= 0 || unread > GEMINI_BODY_LIMIT))) return close();
    // A chunked body is counted with its framing and read until the lane ends it or a limit is reached.
    let left = unread === "chunked" ? GEMINI_BODY_LIMIT + 1 : unread;
    const stalled = clock.setTimeout(close, REFUSED_UPLOAD_MILLISECONDS);
    lane.once("close", () => clock.clearTimeout(stalled));
    lane.once("end", close);
    lane.on("data", (data: Buffer) => {
      left -= data.length;
      if (left <= 0) close();
    });
    lane.resume();
  });
}
