import { execFile } from "node:child_process";
import { once } from "node:events";
import { chmod, mkdir, stat } from "node:fs/promises";
import { promisify } from "node:util";
import { createServer, type Server, type Socket } from "node:net";
import { WebSocket } from "ws";
import { machineSecretHash, type RegistrySnapshot, type RegistrySnapshotRead } from "@cairn/contract/fleet-revocation";
import { machineSubprotocols } from "@cairn/contract/fleet";
import { secureWindowsDirectories } from "@cairn/host-service";
import type { RelayClock } from "../src/clock.ts";
import { RegistryFollower } from "../src/follower.ts";
import { GatewayPool, openRelayStream } from "../src/clients.ts";
import { encodeControlFrame, MODEL_RELAY_POOL_PATH, parseControlFrame, type ControlFrame, type ReviewControlFrame } from "../src/protocol.ts";
import { DEFAULT_RELAY_TIMINGS, startModelRelay, type ModelRelay, type ModelRelaySettings, type RelayLogEntry } from "../src/relay.ts";

/** Time moves only when a test steps it; every relay and follower deadline runs on this. */
export class StepClock implements RelayClock {
  private current = 0;
  private nextId = 0;
  private readonly timers = new Map<number, Readonly<{ at: number; callback: () => void }>>();

  public now(): number {
    return this.current;
  }

  public setTimeout(callback: () => void, delayMilliseconds: number): number {
    this.nextId += 1;
    this.timers.set(this.nextId, { at: this.current + delayMilliseconds, callback });
    return this.nextId;
  }

  public clearTimeout(timer: unknown): void {
    this.timers.delete(Number(timer));
  }

  /** Fires every timer due within the step in deadline order, each at its own instant. */
  public advance(milliseconds: number): void {
    const end = this.current + milliseconds;
    while (true) {
      let earliest: [number, Readonly<{ at: number; callback: () => void }>] | undefined;
      for (const entry of this.timers) {
        if (entry[1].at <= end && (earliest === undefined || entry[1].at < earliest[1].at)) earliest = entry;
      }
      if (earliest === undefined) break;
      this.timers.delete(earliest[0]);
      this.current = earliest[1].at;
      earliest[1].callback();
    }
    this.current = end;
  }
}

export const GATEWAY_NODE = "gateway-node";
export const FLEET_NODE = "fleet-node";
export const OTHER_NODE = "other-node";
export const SECRETS: ReadonlyMap<string, string> = new Map([
  [GATEWAY_NODE, "gateway-secret-0123456789abcdef"],
  [FLEET_NODE, "fleet-secret-SENTINEL-0123456789"],
  [OTHER_NODE, "other-secret-0123456789abcdef"],
]);

export function secretOf(node: string): string {
  const secret = SECRETS.get(node);
  if (secret === undefined) throw new Error(`no test secret for ${node}`);
  return secret;
}

export function snapshotOf(generation: number, nodes: readonly string[], revoked: readonly string[] = []): RegistrySnapshot {
  return {
    generation,
    admitted: nodes.map((nodeId) => ({ nodeId, secretHash: machineSecretHash(secretOf(nodeId)), credentialGeneration: generation })),
    revokedHashes: revoked.map((secret) => machineSecretHash(secret)),
  };
}

/** The published document as the follower sees it; a test commits, breaks or stalls it. */
export class StateDocument {
  public current: RegistrySnapshotRead;
  public stalled = false;
  public reads = 0;

  public constructor(snapshot: RegistrySnapshot) {
    this.current = { kind: "present", snapshot };
  }

  public commit(snapshot: RegistrySnapshot): void {
    this.current = { kind: "present", snapshot };
  }

  public read = (): Promise<RegistrySnapshotRead> => {
    this.reads += 1;
    if (this.stalled) return new Promise(() => undefined);
    return Promise.resolve(this.current);
  };
}

export const TEST_SETTINGS: ModelRelaySettings = {
  bindHost: "127.0.0.1",
  port: 0,
  gatewayNodeId: GATEWAY_NODE,
  balancers: ["claude", "codex"],
  poolTarget: 2,
  maxPoolSockets: 8,
  maxStreamsPerMachine: 8,
  maxStreams: 16,
};

export type Harness = Readonly<{
  clock: StepClock;
  document: StateDocument;
  follower: RegistryFollower;
  relay: ModelRelay;
  baseUrl: string;
  logs: RelayLogEntry[];
  close(): Promise<void>;
}>;

export async function startHarness(overrides: Partial<ModelRelaySettings> = {}, snapshot = snapshotOf(1, [GATEWAY_NODE, FLEET_NODE, OTHER_NODE])): Promise<Harness> {
  const clock = new StepClock();
  const document = new StateDocument(snapshot);
  const follower = new RegistryFollower({ statePath: "/unused", clock, read: document.read });
  await follower.start();
  const logs: RelayLogEntry[] = [];
  const relay = await startModelRelay({
    settings: { ...TEST_SETTINGS, ...overrides },
    authority: follower,
    clock,
    timings: DEFAULT_RELAY_TIMINGS,
    log: (entry) => logs.push(entry),
  });
  return {
    clock, document, follower, relay, logs,
    baseUrl: `ws://127.0.0.1:${relay.port}`,
    close: async () => {
      follower.stop();
      await relay.close();
    },
  };
}

/** A loopback balancer stand-in; `onConnection` decides what it does with each forwarded connection. */
export async function startBalancer(onConnection: (socket: Socket) => void): Promise<Readonly<{ port: number; server: Server; close(): Promise<void> }>> {
  const sockets = new Set<Socket>();
  const server = createServer((socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    onConnection(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("balancer did not listen");
  return {
    port: address.port,
    server,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Echoes every byte and half-closes after its client does, the shape of a request and reply. */
export function echo(socket: Socket): void {
  socket.allowHalfOpen = true;
  socket.pipe(socket);
}

export function startPool(harness: Harness, balancerPort: number, target = 2): GatewayPool {
  const pool = new GatewayPool({
    baseUrl: harness.baseUrl,
    secret: secretOf(GATEWAY_NODE),
    balancers: { claude: { host: "127.0.0.1", port: balancerPort }, codex: { host: "127.0.0.1", port: balancerPort } },
    target,
    clock: harness.clock,
  });
  pool.start();
  return pool;
}

/** Resolves once the relay holds `count` idle pool sockets, polling its own counter on each event turn. */
export async function untilIdlePool(relay: ModelRelay, count: number): Promise<void> {
  while (relay.counts().idlePool !== count) await new Promise((resolve) => setImmediate(resolve));
}

export async function until(condition: () => boolean): Promise<void> {
  while (!condition()) await new Promise((resolve) => setImmediate(resolve));
}

/** A client socket to any relay path, not yet open; a test with no secret sends no credential. */
export function rawSocket(harness: Harness, path: string, secret: string | undefined, autoPong = true): WebSocket {
  const socket = new WebSocket(new URL(path, harness.baseUrl), secret === undefined ? [] : [...machineSubprotocols(secret)], { perMessageDeflate: false, autoPong });
  socket.on("error", () => undefined);
  return socket;
}

/** A raw pool socket (the gateway connector's idle leg) that ignores every frame except the ones a test answers by hand. */
export async function rawPoolSocket(harness: Harness, node = GATEWAY_NODE, autoPong = true, path = MODEL_RELAY_POOL_PATH): Promise<WebSocket> {
  const socket = rawSocket(harness, path, secretOf(node), autoPong);
  await once(socket, "open");
  return socket;
}

/** A pool socket that answers every open with `ready` and nothing else, standing in for a gateway that reached its target. */
export async function readyPoolSocket(harness: Harness, node = GATEWAY_NODE, path = MODEL_RELAY_POOL_PATH, parse: (text: string) => ControlFrame | ReviewControlFrame | undefined = parseControlFrame): Promise<WebSocket> {
  const socket = rawSocket(harness, path, secretOf(node));
  // A relay with a stream waiting sends its open with the 101, and ws delivers it before `open` resolves.
  socket.on("message", (data: Buffer, isBinary: boolean) => {
    if (!isBinary && parse(data.toString("utf8"))?.type === "open") socket.send(encodeControlFrame({ type: "ready" }));
  });
  await once(socket, "open");
  return socket;
}

export async function closed(socket: WebSocket): Promise<Readonly<{ code: number; reason: string }>> {
  if (socket.readyState === WebSocket.CLOSED) throw new Error("socket already closed before the wait began");
  const [code, reason] = (await once(socket, "close")) as [number, Buffer];
  return { code, reason: reason.toString("utf8") };
}

/** The one duration a test here may carry: a ceiling for a hang, never a wait. */
export const HANG_CEILING_MILLISECONDS = 30_000;

/** Sends `payload`, half-closes, and resolves with every byte that came back before the far end. */
export async function exchange(harness: Harness, payload: Buffer, node = FLEET_NODE, balancer = "claude"): Promise<Buffer> {
  const received: Buffer[] = [];
  let finish!: () => void;
  const ended = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const opened = await openRelayStream({
    baseUrl: harness.baseUrl, secret: secretOf(node), balancer,
    onData: (bytes) => received.push(Buffer.from(bytes)),
    onEnd: () => finish(),
  });
  if (opened.kind !== "open") throw new Error(`stream refused: ${opened.reason}`);
  opened.stream.send(payload);
  opened.stream.end();
  await ended;
  return Buffer.concat(received);
}

/** Every control frame a raw socket received, in order. */
export function recordFrames(socket: WebSocket, parse: (text: string) => ControlFrame | ReviewControlFrame | undefined = parseControlFrame): (ControlFrame | ReviewControlFrame)[] {
  const frames: (ControlFrame | ReviewControlFrame)[] = [];
  socket.on("message", (data: Buffer, isBinary: boolean) => {
    const frame = isBinary ? undefined : parse(data.toString("utf8"));
    if (frame !== undefined) frames.push(frame);
  });
  return frames;
}

export function answerHeartbeats(socket: WebSocket): void {
  socket.on("message", (data: Buffer, isBinary: boolean) => {
    const frame = isBinary ? undefined : parseControlFrame(data.toString("utf8"));
    if (frame?.type === "heartbeat") socket.send(encodeControlFrame({ type: "heartbeat-ack", nonce: frame.nonce }));
  });
}

/** Steps the clock in 1 s increments, letting every heartbeat answer land before the next step. */
export async function stepWithAnswers(harness: Harness, milliseconds: number): Promise<void> {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 1_000) {
    harness.clock.advance(1_000);
    await until(() => harness.relay.counts().awaitingHeartbeat === 0);
  }
}

/**
 * Steps in 1 s increments and yields after each, so the follower's reads settle as they would in
 * a second of real time; one large synchronous step would starve them and read as stale state.
 */
export async function step(harness: Harness, milliseconds: number): Promise<void> {
  for (let elapsed = 0; elapsed < milliseconds; elapsed += 1_000) {
    harness.clock.advance(Math.min(1_000, milliseconds - elapsed));
    await new Promise((resolve) => setImmediate(resolve));
  }
}

/** A directory only its owner can use: the protected ACL the Windows reader inspects, mode 0700 elsewhere. */
export async function privateDirectory(path: string): Promise<void> {
  if (process.platform === "win32") {
    await secureWindowsDirectories([path]);
    return;
  }
  await mkdir(path, { mode: 0o700 });
  await chmod(path, 0o700);
}

/**
 * A metadata change that moves ctime without touching the bytes: chmod on POSIX, and on Windows,
 * where chmod does not touch the change time, a foreign read grant on the access list.
 */
export async function bumpChangeTime(path: string): Promise<void> {
  if (process.platform === "win32") {
    await promisify(execFile)("icacls", [path, "/grant", "*S-1-5-32-545:(R)"], { windowsHide: true });
    return;
  }
  await chmod(path, (await stat(path)).mode & 0o777);
}
