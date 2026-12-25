import { EventEmitter } from "node:events";
import {
  Deadline,
  HerdrDaemonClient,
  type DaemonSocket,
  type MonotonicClock,
} from "@cairn/herdr-client";
import { FleetConnector } from "@cairn/connector";
import type {
  MachineCredential,
  UplinkActionName,
} from "@cairn/contract/fleet";
import { FeedConsumer } from "../src/feed/index.ts";
import { LeaseRegistry } from "../src/lease/index.ts";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityDispatcherPort,
  type DispatchedSettlement,
} from "../src/connector-uplink/machine-authority.ts";
import type { RemoteKillPort } from "../src/kill/remote-port.ts";
import { memoryUplink, type MemoryUplink } from "./connector-uplink-memory-transport.mts";
import { settleTurns, waitFor } from "./fleet-fence-harness.mts";
import { ScriptedFeedSource } from "./kill-harness.mts";

export const KILL_HARNESS_NODE_ID = "node-kill";
export const KILL_HARNESS_SESSION_ID = "session-kill";
export const KILL_HARNESS_OWNER_ID = "owner-kill";
const KILL_HARNESS_SECRET = "node-kill-secret-value-here";
const KILL_HARNESS_CREDENTIAL: MachineCredential = {
  nodeId: KILL_HARNESS_NODE_ID,
  secret: KILL_HARNESS_SECRET,
};

type WrittenDaemonRequest = Readonly<{
  id: string;
  method: string;
  params: Readonly<Record<string, unknown>>;
}>;

type FakeDaemonCloseResponse = Readonly<{
  code: string;
  message: string;
}>;

class FakeDaemonSocket implements DaemonSocket {
  readonly #emitter = new EventEmitter();
  readonly #onWrite: (request: WrittenDaemonRequest, socket: FakeDaemonSocket) => void;
  public readonly writtenFrames: string[] = [];
  private destroyed = false;

  public constructor(onWrite: (request: WrittenDaemonRequest, socket: FakeDaemonSocket) => void) {
    this.#onWrite = onWrite;
  }

  public connect(): void {
    if (!this.destroyed) {
      this.#emitter.emit("connect");
    }
  }

  public emitData(chunk: string): void {
    if (!this.destroyed) {
      this.#emitter.emit("data", chunk);
    }
  }

  public setEncoding(encoding: BufferEncoding): this {
    void encoding;
    return this;
  }

  public once(event: "connect", listener: () => void): this;
  public once(event: "error", listener: (error: Error) => void): this;
  public once(event: "close", listener: () => void): this;
  public once(
    event: "connect" | "error" | "close",
    listener: (() => void) | ((error: Error) => void),
  ): this {
    this.#emitter.once(event, listener);
    return this;
  }

  public on(event: "data", listener: (chunk: string) => void): this {
    this.#emitter.on(event, listener);
    return this;
  }

  public write(data: string): boolean {
    if (this.destroyed) {
      return false;
    }
    const request = JSON.parse(data) as WrittenDaemonRequest;
    this.writtenFrames.push(data);
    this.#onWrite(request, this);
    return true;
  }

  public destroy(): this {
    if (!this.destroyed) {
      this.destroyed = true;
      this.#emitter.emit("close");
    }
    return this;
  }
}

class ServerAuthorityDispatcher implements AuthorityDispatcherPort {
  readonly #server: ConnectorUplinkServer;

  public constructor(server: ConnectorUplinkServer) {
    this.#server = server;
  }

  public dispatch<TAction extends UplinkActionName>(
    nodeId: string,
    action: TAction,
    payload: never,
    options: Readonly<{
      deadline: Deadline;
      fence: number;
      daemonGeneration: number;
      mutation: boolean;
    }>,
  ): Promise<DispatchedSettlement<TAction>> {
    return this.#server.actionDispatcher.dispatch(nodeId, action, payload, options);
  }

  public resolveMutations(
    nodeId: string,
    acknowledgedFence: number,
  ): void {
    this.#server.actionDispatcher.resolveMutations(
      nodeId,
      acknowledgedFence,
    );
  }

  public unresolvedMutations(nodeId: string): ReturnType<AuthorityDispatcherPort["unresolvedMutations"]> {
    return this.#server.actionDispatcher.unresolvedMutations(nodeId);
  }
}

export type KillHarnessDaemon = Readonly<{
  methodWrites(): readonly string[];
  closeWrites(): readonly WrittenDaemonRequest[];
  setCloseResponse(response: FakeDaemonCloseResponse | undefined): void;
  pause(): void;
  resume(): void;
  restart(): void;
  restartWithoutFeedReset(): void;
  generation(): number;
}>;

export type FleetKillHarness = Readonly<{
  server: ConnectorUplinkServer;
  connector: FleetConnector;
  authority: MachineAuthorityRegistry;
  consumer: FeedConsumer;
  leases: LeaseRegistry;
  source: ScriptedFeedSource;
  daemon: KillHarnessDaemon;
  daemonClient: HerdrDaemonClient;
  uplink: MemoryUplink;
  remotePort: RemoteKillPort;
  setCapabilities(capabilities: readonly UplinkActionName[]): void;
  leaseOwners: Set<string>;
  stop(): Promise<void>;
}>;

export async function fleetKillHarness(processTable?: ConstructorParameters<typeof FleetConnector>[0]["processTable"]): Promise<FleetKillHarness> {
  const diagnostics: string[] = [];
  const currentClock: MonotonicClock = () => performance.now();
  const uplink = memoryUplink((secret) =>
    secret === KILL_HARNESS_SECRET ? KILL_HARNESS_NODE_ID : undefined);
  const server = await ConnectorUplinkServer.start({
    bindHost: "127.0.0.1",
    port: 0,
    verifier: new StaticMachineRegistry([{
      nodeId: KILL_HARNESS_NODE_ID,
      secret: KILL_HARNESS_SECRET,
    }]),
    helloTimeoutMs: 5_000,
    onDiagnostic: (message) => diagnostics.push(message),
    transportFactory: uplink.transportFactory,
  });
  const authority = new MachineAuthorityRegistry({
    dispatcher: new ServerAuthorityDispatcher(server),
    sendOnControlLeg: (nodeId, frame) => server.sendOnControlLeg(nodeId, frame),
    onDiagnostic: (message) => diagnostics.push(message),
  });
  server.useAuthority(authority);
  const leases = new LeaseRegistry({ ttlMs: 60_000 });
  authority.observeLeases(leases);
  const consumer = new FeedConsumer([server.feedSourceFor(KILL_HARNESS_NODE_ID)], {
    heartbeatSilenceMs: 60_000,
    onDiagnostic: (message) => diagnostics.push(message),
  });
  const source = new ScriptedFeedSource(KILL_HARNESS_NODE_ID);
  const daemonSockets: FakeDaemonSocket[] = [];
  const heldReplies: Array<() => void> = [];
  let paused = false;
  let closeResponse: FakeDaemonCloseResponse | undefined;
  let daemonGeneration = 0;
  let feedGeneration = 0;
  const daemonClient = new HerdrDaemonClient({
    nodeId: KILL_HARNESS_NODE_ID,
    stateFeedUrl: "unix:///kill-harness-daemon",
    callDeadlineMs: 5_000,
    maxReplyFrameBytes: 65_536,
    clock: currentClock,
    socketFactory: () => {
      const socket = new FakeDaemonSocket((request, activeSocket) => {
        const result = request.method === "ping"
          ? { type: "pong", version: "test", protocol: 20, capabilities: {} }
          : { type: "ok" };
        const response = request.method === "pane.close" ? closeResponse : undefined;
        const deliver = (): void => {
          if (response !== undefined) {
            activeSocket.emitData(`${JSON.stringify({ id: request.id, error: response })}\n`);
            return;
          }
          activeSocket.emitData(`${JSON.stringify({ id: request.id, result })}\n`);
        };
        if (paused && request.method !== "ping") {
          heldReplies.push(deliver);
          return;
        }
        queueMicrotask(deliver);
      });
      daemonSockets.push(socket);
      queueMicrotask(() => socket.connect());
      return socket;
    },
  });
  const connector = new FleetConnector({
    uplinkUrl: "memory://uplink/kill",
    credential: KILL_HARNESS_CREDENTIAL,
    daemon: {
      clientSocketPath: "/unused",
      protocolVersion: 20,
      forkCommit: "8504e5cf",
      helloTimeoutMs: 1_000,
      maxFrameBytes: 4_194_304,
    },
    session: {
      defaultGeometry: { width: 120, height: 40 },
      maxPendingFrames: 8,
      maxPendingBytes: 65_536,
      reobserveBudget: 4,
      reobserveWindowMs: 60_000,
      baselineTimeoutMs: 1_000,
    },
    feedSource: source,
    reconnectInitialDelayMs: 5,
    reconnectMaxDelayMs: 5,
    daemonClient,
    onDiagnostic: (message) => diagnostics.push(message),
    socketFactory: uplink.connectorSocketFactory,
    ...(processTable === undefined ? {} : { processTable }),
  });
  const setDaemonGeneration = (nextGeneration: number | undefined): void => {
    daemonGeneration = nextGeneration ?? daemonGeneration;
    daemonClient.setFeedGeneration(nextGeneration);
    connector.daemonGenerationChanged(nextGeneration);
  };
  const openDaemon = (): void => {
    setDaemonGeneration(daemonGeneration + 1);
    feedGeneration += 1;
  };
  openDaemon();
  const capabilities: { current: readonly UplinkActionName[] } = {
    current: [
      "workspace.create",
      "agent.start",
      "pane.occupancy",
      "pane.readiness",
      "pane.input",
      "pane.keys",
      "pane.close",
      "cancel",
    ],
  };
  const remotePort = await import("../src/kill/remote-port.ts").then(({ RemoteKillPort: Port }) =>
    new Port({
      authority,
      capabilitiesFor: () => capabilities.current,
      feedGenerationFor: () => feedGeneration,
      callDeadlineMs: 5_000,
      clock: currentClock,
    }));
  const leaseOwners = new Set<string>();
  const daemon: KillHarnessDaemon = {
    methodWrites: () => daemonSockets
      .flatMap((socket) => socket.writtenFrames)
      .map((frame) => JSON.parse(frame) as WrittenDaemonRequest)
      .filter((request) => request.method !== "ping")
      .map((request) => request.method),
    closeWrites: () => daemonSockets
      .flatMap((socket) => socket.writtenFrames)
      .map((frame) => JSON.parse(frame) as WrittenDaemonRequest)
      .filter((request) => request.method === "pane.close"),
    setCloseResponse: (response) => {
      closeResponse = response;
    },
    pause: () => {
      paused = true;
    },
    resume: () => {
      paused = false;
      for (const deliver of heldReplies.splice(0, heldReplies.length)) {
        deliver();
      }
    },
    restart: () => {
      for (const socket of daemonSockets) {
        socket.destroy();
      }
      setDaemonGeneration(undefined);
      openDaemon();
    },
    restartWithoutFeedReset: () => {
      for (const socket of daemonSockets) {
        socket.destroy();
      }
      setDaemonGeneration(undefined);
      setDaemonGeneration(daemonGeneration + 1);
    },
    generation: () => daemonGeneration,
  };
  connector.start();
  await settleTurns();
  source.open(1);
  await waitFor(
    () => consumer.getFeedStatuses().some((status) =>
      status.nodeId === KILL_HARNESS_NODE_ID && status.message.status === "feed-available")
      && authority.inspect(KILL_HARNESS_NODE_ID).remoteGeneration !== undefined,
    "the kill harness control leg and feed to become ready",
  );
  return {
    server,
    connector,
    authority,
    consumer,
    leases,
    source,
    daemon,
    daemonClient,
    uplink,
    remotePort,
    setCapabilities: (nextCapabilities) => {
      capabilities.current = [...nextCapabilities];
    },
    leaseOwners,
    stop: async () => {
      for (const ownerId of leaseOwners) {
        leases.disconnect(ownerId);
      }
      await connector.stop();
      for (const socket of daemonSockets) {
        socket.destroy();
      }
      consumer.close();
      await server.close();
      await settleTurns();
    },
  };
}

export function killCaller(
  sessionId = KILL_HARNESS_SESSION_ID,
  ownerId = KILL_HARNESS_OWNER_ID,
  epoch = 1,
): Readonly<{
  sessionKey: Readonly<{ nodeId: string; sessionId: string }>;
  ownerId: string;
  epoch: number;
}> {
  return {
    sessionKey: { nodeId: KILL_HARNESS_NODE_ID, sessionId },
    ownerId,
    epoch,
  };
}
