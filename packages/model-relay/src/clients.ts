import { connect, type Socket } from "node:net";
import type { IncomingMessage } from "node:http";
import { WebSocket, type RawData } from "ws";
import type { ModelBalancerId } from "@cairn/contract/config";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { systemClock, type RelayClock } from "./clock.ts";
import {
  MAX_DATA_MESSAGE_BYTES,
  MODEL_RELAY_BALANCER_PARAMETER,
  MODEL_RELAY_CONNECTION_IDS_PARAMETER,
  MODEL_RELAY_POOL_PATH,
  MODEL_RELAY_STREAM_PATH,
  parseControlFrame,
  type ModelOpenFrame,
} from "./protocol.ts";
import { refusalOf, sendControl, toBuffer, type RefusalReading } from "./wire.ts";

/** A refused upgrade: the reason word from the relay, or `unreadable` when none came back. */
export type RelayRefusal = Readonly<{ kind: "refused" }> & RefusalReading;

type RelayStreamEvents = Readonly<{
  onData?: (bytes: Buffer) => void;
  /** The far side closed its sending side; replies already sent have all arrived. */
  onEnd?: () => void;
  onClose?: (code: number, reason: string) => void;
}>;

/** One forwarded TCP connection as the fleet connector sees it. */
export type RelayStream = Readonly<{
  send(bytes: Buffer): void;
  /** Half-close: no more bytes from this side, while the reply keeps coming. */
  end(): void;
  abort(): void;
  pause(): void;
  resume(): void;
  socket: WebSocket;
}>;

export type OpenRelayStreamOptions = Readonly<{
  /** The relay's base WebSocket URL, such as `wss://relay.example` or `ws://127.0.0.1:4100`. */
  baseUrl: string;
  secret: string;
  balancer: string;
}> & RelayStreamEvents;

/** Resolves once the relay paired the stream and the gateway reached the balancer, or refused it. */
export function openRelayStream(options: OpenRelayStreamOptions): Promise<Readonly<{ kind: "open"; stream: RelayStream }> | RelayRefusal> {
  const url = new URL(MODEL_RELAY_STREAM_PATH, options.baseUrl);
  url.searchParams.set(MODEL_RELAY_BALANCER_PARAMETER, options.balancer);
  const socket = relaySocket(url, options.secret);
  return new Promise((resolve, reject) => {
    socket.once("unexpected-response", (_request, response: IncomingMessage) => {
      resolve({ kind: "refused", ...refusalOf(response) });
      response.resume();
      socket.terminate();
    });
    socket.once("error", reject);
    socket.once("open", () => {
      socket.off("error", reject);
      socket.on("error", () => undefined);
      resolve({ kind: "open", stream: attachStream(socket, options) });
    });
  });
}

function attachStream(socket: WebSocket, events: RelayStreamEvents): RelayStream {
  socket.on("message", (data: RawData, isBinary: boolean) => {
    const bytes = toBuffer(data);
    if (isBinary) return events.onData?.(bytes);
    const frame = parseControlFrame(bytes.toString("utf8"));
    if (frame?.type === "heartbeat") sendControl(socket, { type: "heartbeat-ack", nonce: frame.nonce });
    else if (frame?.type === "end") events.onEnd?.();
  });
  socket.on("close", (code: number, reason: Buffer) => events.onClose?.(code, reason.toString("utf8")));
  return {
    send: (bytes) => sendChunked(socket, bytes),
    end: () => sendControl(socket, { type: "end" }),
    abort: () => socket.terminate(),
    pause: () => socket.pause(),
    resume: () => socket.resume(),
    socket,
  };
}

export type GatewayPoolOptions = Readonly<{
  baseUrl: string;
  secret: string;
  /** The fixed loopback endpoint per balancer; an open naming anything else is refused here too. */
  balancers: Readonly<Partial<Record<ModelBalancerId, Readonly<{ host: string; port: number }>>>>;
  /** Overrides the target the relay sends in its welcome. */
  target?: number;
  clock?: RelayClock;
  /** Delay before redialing after a refused or failed pool dial. */
  redialDelayMilliseconds?: number;
  onRefusal?: (refusal: RelayRefusal) => void;
  /** Opens the balancer connection; a test replaces it to hold a dial pending. */
  dial?: (endpoint: Readonly<{ host: string; port: number }>) => Socket;
}>;

/**
 * The gateway machine's side: keeps `target` idle sockets dialled to the relay, replenishing in
 * parallel as each is consumed, and serves every open by connecting to the balancer's loopback port.
 */
export class GatewayPool {
  private readonly options: GatewayPoolOptions;
  private readonly clock: RelayClock;
  private readonly idle = new Set<WebSocket>();
  private readonly dialing = new Set<WebSocket>();
  private readonly serving = new Set<WebSocket>();
  private target: number;
  private redialTimer: unknown;
  private stopped = false;

  public constructor(options: GatewayPoolOptions) {
    this.options = options;
    this.clock = options.clock ?? systemClock;
    this.target = options.target ?? 1;
  }

  public start(): void {
    this.replenish();
  }

  public counts(): Readonly<{ idle: number; dialing: number; serving: number }> {
    return { idle: this.idle.size, dialing: this.dialing.size, serving: this.serving.size };
  }

  public stop(): void {
    this.stopped = true;
    if (this.redialTimer !== undefined) this.clock.clearTimeout(this.redialTimer);
    for (const socket of [...this.idle, ...this.dialing, ...this.serving]) socket.terminate();
  }

  private replenish(): void {
    if (this.stopped) return;
    const missing = this.target - this.idle.size - this.dialing.size;
    for (let dial = 0; dial < missing; dial += 1) this.dial();
  }

  private scheduleRedial(): void {
    if (this.stopped || this.redialTimer !== undefined) return;
    this.redialTimer = this.clock.setTimeout(() => {
      this.redialTimer = undefined;
      this.replenish();
    }, this.options.redialDelayMilliseconds ?? 1_000);
  }

  private dial(): void {
    const url = new URL(MODEL_RELAY_POOL_PATH, this.options.baseUrl);
    url.searchParams.set(MODEL_RELAY_CONNECTION_IDS_PARAMETER, "1");
    const socket = relaySocket(url, this.options.secret);
    this.dialing.add(socket);
    socket.once("unexpected-response", (_request, response: IncomingMessage) => {
      this.options.onRefusal?.({ kind: "refused", ...refusalOf(response) });
      response.resume();
      socket.terminate();
    });
    socket.on("error", () => undefined);
    socket.once("open", () => {
      this.dialing.delete(socket);
      this.idle.add(socket);
    });
    socket.on("close", () => {
      const wasDialing = this.dialing.delete(socket);
      this.idle.delete(socket);
      this.serving.delete(socket);
      if (wasDialing) this.scheduleRedial();
      else this.replenish();
    });
    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (isBinary) return;
      const frame = parseControlFrame(toBuffer(data).toString("utf8"));
      if (frame?.type === "heartbeat") return sendControl(socket, { type: "heartbeat-ack", nonce: frame.nonce });
      if (frame?.type === "welcome" && this.options.target === undefined && frame.poolTarget !== this.target) {
        this.target = frame.poolTarget;
        return this.replenish();
      }
      if (frame?.type === "open" && this.idle.delete(socket)) {
        this.serving.add(socket);
        this.replenish();
        this.serve(socket, frame);
      }
    });
  }

  private serve(socket: WebSocket, { balancer, streamId, balancerConnectionId }: ModelOpenFrame): void {
    const endpoint = this.options.balancers[balancer];
    if (endpoint === undefined) {
      sendControl(socket, { type: "refused", reason: "unknown-balancer" });
      socket.close(1000, "refused");
      return;
    }
    // Half-open, so a balancer's FIN ends only its own direction and the client can still send.
    const upstream = (this.options.dial ?? ((target) => connect({ host: target.host, port: target.port, allowHalfOpen: true })))(endpoint);
    let connected = false;
    socket.once("close", () => upstream.destroy());
    upstream.once("connect", () => {
      connected = true;
      if (socket.readyState !== WebSocket.OPEN) {
        upstream.destroy();
        return;
      }
      sendControl(socket, streamId === undefined ? { type: "ready" } : { type: "ready", streamId, balancerConnectionId });
      bridge(socket, upstream);
    });
    upstream.once("error", () => {
      if (!connected) {
        sendControl(socket, { type: "refused", reason: "balancer-unreachable" });
        socket.close(1000, "refused");
      }
    });
  }
}

/** Bytes both ways with backpressure on each side, `end` as half-close, and any close as abort. */
function bridge(socket: WebSocket, upstream: Socket): void {
  let socketEnded = false;
  let upstreamEnded = false;
  const finishIfDone = (): void => {
    if (socketEnded && upstreamEnded) socket.close(1000, "done");
  };
  upstream.on("data", (bytes: Buffer) => {
    const backedUp = socket.bufferedAmount > MAX_DATA_MESSAGE_BYTES * 4;
    if (backedUp) upstream.pause();
    sendChunked(socket, bytes, backedUp ? () => upstream.resume() : undefined);
  });
  upstream.on("end", () => {
    upstreamEnded = true;
    sendControl(socket, { type: "end" });
    finishIfDone();
  });
  upstream.on("error", () => socket.terminate());
  upstream.on("close", () => {
    if (!upstreamEnded) socket.terminate();
  });
  socket.on("message", (data: RawData, isBinary: boolean) => {
    const bytes = toBuffer(data);
    if (isBinary) {
      if (!upstream.write(bytes)) {
        socket.pause();
        upstream.once("drain", () => socket.resume());
      }
      return;
    }
    if (parseControlFrame(bytes.toString("utf8"))?.type === "end") {
      socketEnded = true;
      upstream.end();
      finishIfDone();
    }
  });
}

function relaySocket(url: URL, secret: string): WebSocket {
  return new WebSocket(url, [...machineSubprotocols(secret)], {
    perMessageDeflate: false,
    maxPayload: MAX_DATA_MESSAGE_BYTES,
  });
}

/** `flushed` runs once the last chunk reaches the kernel, which is what lets a reader resume. */
function sendChunked(socket: WebSocket, bytes: Buffer, flushed?: () => void): void {
  for (let offset = 0; offset < bytes.byteLength; offset += MAX_DATA_MESSAGE_BYTES) {
    const last = offset + MAX_DATA_MESSAGE_BYTES >= bytes.byteLength;
    socket.send(bytes.subarray(offset, offset + MAX_DATA_MESSAGE_BYTES), { binary: true }, last ? () => flushed?.() : undefined);
  }
}
