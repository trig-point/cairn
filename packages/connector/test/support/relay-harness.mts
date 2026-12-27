import { once } from "node:events";
import { connect, createServer, type Server, type Socket } from "node:net";
import { setImmediate as nextTurn } from "node:timers/promises";
import { machineSecretHash, parseRevocationDocument, type RegistrySnapshot, type RegistrySnapshotRead } from "@cairn/contract/fleet-revocation";
import type { ModelBalancerId } from "@cairn/contract/fleet";
import { DEFAULT_RELAY_TIMINGS, RegistryFollower, startModelRelay, type ModelRelay, type RelayClock, type RelayLogEntry } from "@cairn/model-relay";

/** Time moves only when a test steps it; the relay and both connector sides run on this. */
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

  public pending(): number {
    return this.timers.size;
  }

  /** Fires every timer due within the step in deadline order, each at its own instant. */
  public advance(milliseconds: number): void {
    const end = this.current + milliseconds;
    for (;;) {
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
export const GATEWAY_SECRET = "gateway-secret-0123456789abcdef";
export const FLEET_SECRET = "fleet-test-machine";

function snapshotOf(generation: number): RegistrySnapshot {
  return {
    generation,
    admitted: [
      { nodeId: GATEWAY_NODE, secretHash: machineSecretHash(GATEWAY_SECRET), credentialGeneration: generation },
      { nodeId: FLEET_NODE, secretHash: machineSecretHash(FLEET_SECRET), credentialGeneration: generation },
    ],
    revokedHashes: [],
  };
}

export type RelayHarness = Readonly<{
  clock: StepClock;
  relay: ModelRelay;
  relayUrl: string;
  logs: RelayLogEntry[];
  /** Takes a machine out of the admitted list; the relay reads it on its next poll of the stepped clock. */
  revoke(nodeId: string): void;
  close(): Promise<void>;
}>;

export async function startRelay(poolTarget = 2, supportsRegistryVersion?: (version: number) => boolean, balancers: readonly ModelBalancerId[] = ["claude", "codex"]): Promise<RelayHarness> {
  const clock = new StepClock();
  const document = (excluded?: string) => JSON.stringify({ version: 1, ...snapshotOf(1), ...(excluded === undefined ? {} : { generation: 2, admitted: snapshotOf(1).admitted.filter(({ nodeId }) => nodeId !== excluded) }) });
  let current: RegistrySnapshotRead = { kind: "present", snapshot: parseRevocationDocument(document(), supportsRegistryVersion) };
  const follower = new RegistryFollower({ statePath: "/unused", clock, read: () => Promise.resolve(current) });
  await follower.start();
  const logs: RelayLogEntry[] = [];
  const relay = await startModelRelay({
    settings: {
      bindHost: "127.0.0.1",
      port: 0,
      gatewayNodeId: GATEWAY_NODE,
      balancers,
      poolTarget,
      maxPoolSockets: 8,
      maxStreamsPerMachine: 8,
      maxStreams: 16,
    },
    authority: follower,
    ...(supportsRegistryVersion === undefined ? {} : { supportsRegistryVersion }),
    clock,
    timings: DEFAULT_RELAY_TIMINGS,
    log: (entry) => logs.push(entry),
  });
  return {
    clock,
    relay,
    logs,
    relayUrl: `ws://127.0.0.1:${relay.port}`,
    revoke: (nodeId) => { current = { kind: "present", snapshot: parseRevocationDocument(document(nodeId), supportsRegistryVersion) }; },
    close: async () => {
      follower.stop();
      const closing = relay.close();
      // A paused peer cannot answer the close frame; the stepped grace timer must terminate it.
      clock.advance(DEFAULT_RELAY_TIMINGS.closeGraceMilliseconds);
      await closing;
    },
  };
}

export type Balancer = Readonly<{ port: number; server: Server; close(): Promise<void> }>;

export async function startBalancer(onConnection: (socket: Socket) => void): Promise<Balancer> {
  const sockets = new Set<Socket>();
  const server = createServer({ allowHalfOpen: true }, (socket) => {
    sockets.add(socket);
    socket.on("close", () => sockets.delete(socket));
    socket.on("error", () => undefined);
    onConnection(socket);
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: portOf(server),
    server,
    close: async () => {
      for (const socket of sockets) socket.destroy();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Echoes every byte and half-closes after its client does, the shape of a request and its reply. */
export function echo(socket: Socket): void {
  socket.pipe(socket);
}

export function portOf(server: Server): number {
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("server is not listening on a port");
  return address.port;
}

export async function freePort(): Promise<number> {
  const server = createServer();
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = portOf(server);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
}

export async function until(condition: () => boolean, signal?: AbortSignal): Promise<void> {
  while (!condition()) await nextTurn(undefined, { signal });
}

export type Exchange = Readonly<{ received: Buffer; ending: "end" | "reset" }>;

/** Writes `payload` to a local port, half-closes, and collects the reply until a clean end or a reset. */
export async function exchangeThrough(port: number, payload: Buffer): Promise<Exchange> {
  const connection = connect({ host: "127.0.0.1", port, allowHalfOpen: true });
  const chunks: Buffer[] = [];
  connection.on("data", (bytes: Buffer) => chunks.push(bytes));
  await once(connection, "connect");
  connection.end(payload);
  const ending = await new Promise<"end" | "reset">((resolve) => {
    connection.once("end", () => resolve("end"));
    connection.once("error", () => resolve("reset"));
    connection.once("close", (hadError: boolean) => resolve(hadError ? "reset" : "end"));
  });
  connection.destroy();
  return { received: Buffer.concat(chunks), ending };
}
