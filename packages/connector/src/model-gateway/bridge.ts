import type { LookupFunction, Socket } from "node:net";
import { WebSocket, type RawData } from "ws";
import { machineSubprotocols } from "@cairn/contract/fleet";
import {
  HIGH_WATER_BYTES,
  LOW_WATER_BYTES,
  MAX_DATA_MESSAGE_BYTES,
  parseControlFrame,
  sendControl,
  toBuffer,
  type RefusalReading,
  type RelayClock,
} from "@cairn/model-relay";

/** The relay heartbeats every 20 s; a leg that hears none for this long treats the relay as gone. */
export const RELAY_SILENCE_MILLISECONDS = 60_000;
/** An upgrade the relay, or a proxy in front of it, has not answered by then is abandoned. */
export const RELAY_HANDSHAKE_MILLISECONDS = 10_000;
/**
 * Bytes a leg holds for a stalled TCP reader before it stops reading the relay. Below this it keeps
 * reading, because the relay's heartbeats queue behind those bytes and a leg that cannot answer them
 * is closed after 30 s. Above it the leg stops reading to keep memory bounded, and so loses the stream.
 */
export const MAX_HELD_BYTES = 8 * 1024 * 1024;
/** Node reads a TCP socket at most 64 KiB at a time, so ws parses a relay leg in reads of that size. */
const SOCKET_READ_BYTES = 64 * 1024;
/** The largest header on a data frame: 2 bytes, an 8-byte length, and a 4-byte mask. */
const FRAME_HEADER_BYTES = 14;
/**
 * The most one leg holds in memory, both directions together: 8,847,374 bytes. Pausing a stream
 * stops its next socket read; the read in hand is still delivered. From the relay, ws delivers the
 * frame that crossed `MAX_HELD_BYTES` (at most its 64 KiB `maxPayload`) and every frame left in that
 * 64 KiB read. Toward the relay, the bridge sends the TCP read it has, one framed 64 KiB, before
 * stopping past `HIGH_WATER_BYTES`.
 */
export const HELD_BYTES_CEILING = MAX_HELD_BYTES + MAX_DATA_MESSAGE_BYTES + SOCKET_READ_BYTES
  + HIGH_WATER_BYTES + SOCKET_READ_BYTES + FRAME_HEADER_BYTES;

export type RelayRefusal = RefusalReading;

export function describeRefusal(refusal: RelayRefusal): string {
  return `${refusal.reason} (${refusal.status})`;
}

/** Offers no compression: bytes must leave exactly as they came, at a size the relay accepts. */
export function relayWebSocket(url: URL, secret: string, clock: RelayClock, lookup?: LookupFunction): WebSocket {
  const socket = new WebSocket(url, [...machineSubprotocols(secret)], {
    perMessageDeflate: false,
    maxPayload: MAX_DATA_MESSAGE_BYTES,
    ...(lookup === undefined ? {} : { lookup }),
  });
  const deadline = clock.setTimeout(() => {
    if (socket.readyState === WebSocket.CONNECTING) socket.terminate();
  }, RELAY_HANDSHAKE_MILLISECONDS);
  socket.once("close", () => clock.clearTimeout(deadline));
  socket.once("open", () => clock.clearTimeout(deadline));
  return socket;
}

export async function terminateRelaySockets(sockets: Iterable<WebSocket>): Promise<void> {
  await Promise.all(Array.from(sockets, (socket) => new Promise<void>((resolve) => {
    if (socket.readyState === WebSocket.CLOSED) return resolve();
    socket.once("close", resolve);
    socket.terminate();
  })));
}

/**
 * Logs the first failed relay dial in a series and the open that ends it, so a relay hostname that
 * does not resolve appears in the connector log without a line per redial (CAI-3165).
 */
export class RelayDialLog {
  private readonly hostname: string;
  private readonly report: ((message: string) => void) | undefined;
  private readonly review: boolean;
  private readonly failing = new Map<string, string>();

  public constructor(relayUrl: string, report: ((message: string) => void) | undefined, review = false) {
    this.hostname = new URL(relayUrl).hostname;
    this.report = report;
    this.review = review;
  }

  /** Takes the dial's error events; the caller logs a refusal that carries an HTTP response. */
  public watch(socket: WebSocket, label: string): void {
    let detail = "closed before opening";
    let refused = false;
    let opened = false;
    socket.on("error", (error: Error) => { detail = this.review ? "connection error" : error.message; });
    socket.once("unexpected-response", () => { refused = true; });
    socket.once("open", () => {
      opened = true;
      if (this.failing.delete(label)) this.report?.(this.review ? `yo adapter: ${label} connected` : `model gateway: ${label} open to ${this.hostname}`);
    });
    socket.once("close", () => {
      if (opened || refused || this.failing.get(label) === detail) return;
      this.failing.set(label, detail);
      this.report?.(this.review ? `yo adapter: ${label} connection failed` : `model gateway: ${label} dial to ${this.hostname} failed: ${detail}`);
    });
  }
}

/**
 * Answers every heartbeat and aborts the leg after `silenceMilliseconds` without one, so a relay
 * that died behind a proxy still answering pings is noticed. Returns the stop function.
 */
export function watchHeartbeats(socket: WebSocket, clock: RelayClock, silenceMilliseconds = RELAY_SILENCE_MILLISECONDS): () => void {
  let timer: unknown;
  const arm = (): void => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = clock.setTimeout(() => socket.terminate(), silenceMilliseconds);
  };
  const onMessage = (data: RawData, isBinary: boolean): void => {
    if (isBinary) return;
    const frame = parseControlFrame(toBuffer(data).toString("utf8"));
    if (frame?.type !== "heartbeat") return;
    sendControl(socket, { type: "heartbeat-ack", nonce: frame.nonce });
    arm();
  };
  const stop = (): void => {
    if (timer !== undefined) clock.clearTimeout(timer);
    timer = undefined;
    socket.off("message", onMessage);
  };
  socket.on("message", onMessage);
  socket.once("close", stop);
  arm();
  return stop;
}

/** What a live bridge holds and whether either of its readers is paused. */
export type BridgeState = Readonly<{
  heldBytes(): number;
  connectionPaused(): boolean;
  relayPaused(): boolean;
}>;

/** Resets, except while end() waits on the system: there Node fails the reset with EINVAL and never exits. */
export function resetConnection(connection: Socket): void {
  if (connection.writableEnded && connection.writableLength === 0 && !connection.writableFinished) connection.destroy();
  else connection.resetAndDestroy();
}

/**
 * Carries bytes both ways between a TCP connection and a paired relay leg. A FIN maps to `end` and
 * `end` to a FIN; any other close on either side aborts the other. Toward the relay, reading the
 * connection pauses once 256 KiB are unsent and resumes at 64 KiB; toward the connection, reading the
 * relay pauses only past `MAX_HELD_BYTES`, so heartbeats keep being answered through a stall.
 */
export function bridgeRelayLeg(socket: WebSocket, connection: Socket): BridgeState {
  let connectionEnded = false;
  let relayEnded = false;
  // A reset, not a FIN: a clean end would let the agent read a cut-off reply as complete.
  const abortConnection = (): void => {
    if (!connection.destroyed) resetConnection(connection);
  };
  const resumeConnectionWhenFlushed = (): void => {
    if (connection.isPaused() && socket.bufferedAmount <= LOW_WATER_BYTES) connection.resume();
  };

  connection.on("data", (bytes: Buffer) => {
    for (let offset = 0; offset < bytes.byteLength; offset += MAX_DATA_MESSAGE_BYTES) {
      socket.send(bytes.subarray(offset, offset + MAX_DATA_MESSAGE_BYTES), { binary: true }, resumeConnectionWhenFlushed);
    }
    if (socket.bufferedAmount > HIGH_WATER_BYTES) connection.pause();
  });
  connection.on("end", () => {
    connectionEnded = true;
    sendControl(socket, { type: "end" });
  });
  connection.on("error", () => socket.terminate());
  connection.on("close", () => {
    // A close after both sides ended is the normal finish; the relay then closes the leg itself.
    if (!(connectionEnded && relayEnded)) socket.terminate();
  });
  connection.on("drain", () => socket.resume());

  socket.on("message", (data: RawData, isBinary: boolean) => {
    const bytes = toBuffer(data);
    if (isBinary) {
      if (relayEnded) return socket.terminate();
      connection.write(bytes);
      if (connection.writableLength > MAX_HELD_BYTES) socket.pause();
      return;
    }
    const frame = parseControlFrame(bytes.toString("utf8"));
    if (frame === undefined) return socket.terminate();
    if (frame.type === "end" && !relayEnded) {
      relayEnded = true;
      connection.end();
    }
  });
  socket.on("close", () => {
    if (!(connectionEnded && relayEnded)) abortConnection();
  });
  return {
    heldBytes: () => connection.writableLength + socket.bufferedAmount,
    connectionPaused: () => connection.isPaused(),
    relayPaused: () => socket.isPaused,
  };
}
