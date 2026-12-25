/**
 * One process holding both halves of the fence: a real `FleetConnector` dialling a real
 * `ConnectorUplinkServer` over the in-memory transport, with a real `HerdrDaemonClient` writing to a
 * fake daemon socket that records every frame and can be restarted into a new incarnation.
 *
 * Daemon writes pass through the client's pre-write admission hook, where
 * the 7.4 executor validates them. The optional action-executor mode runs the real
 * executor for uplink action controls; the default mode isolates the authority seam.
 *
 * The dispatcher is the exception and is named as such. Task 7.5 owns the correlation half, and its
 * module is not on this branch; `HarnessDispatcher` implements exactly the three seam methods the
 * authority registry calls, with 7.5's stated unresolved-set rule and nothing else.
 */
import { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import {
  Deadline,
  HerdrDaemonClient,
  type DaemonSocket,
  type MonotonicClock,
} from "@cairn/herdr-client";
import {
  FleetConnector,
  type FenceOutstandingSet,
  type FenceRefusalKind,
} from "@cairn/connector";
import type {
  ConnectorActionRequestFrame,
  DaemonFeedSource,
  FeedSourceLifecycle,
  MachineCredential,
  UplinkActionName,
} from "@cairn/contract/fleet";
import { ConnectorUplinkServer } from "../src/connector-uplink/server.ts";
import { StaticMachineRegistry } from "../src/connector-uplink/registry.ts";
import {
  MachineAuthorityRegistry,
  type AuthorityCaller,
  type AuthorityDispatcherPort,
  type AuthorityOutcome,
  type DispatchedSettlement,
  type LeaseEventSource,
  type LeaseTransition,
} from "../src/connector-uplink/machine-authority.ts";
import { memoryUplink, type MemoryUplink } from "./connector-uplink-memory-transport.mts";

export const HARNESS_NODE_ID = "node-alpha";
export const HARNESS_PANE_TEXT = [
  "────────────────────────────────────────────────────────",
  "? What should the probe be called?",
  "> _",
  "Enter to submit",
].join("\n");
const HARNESS_SECRET = "node-alpha-secret-value-here";
const HARNESS_CREDENTIAL: MachineCredential = {
  nodeId: HARNESS_NODE_ID,
  secret: HARNESS_SECRET,
};

type WrittenDaemonRequest = Readonly<{ id: string; method: string }>;

/** Every daemon frame this incarnation took, which is what "no write happened" is read off. */
class FakeDaemonSocket implements DaemonSocket {
  private readonly emitter = new EventEmitter();
  private readonly onWrite: (request: WrittenDaemonRequest, socket: FakeDaemonSocket) => void;
  public readonly writtenFrames: string[] = [];
  public destroyed = false;

  public constructor(onWrite: (request: WrittenDaemonRequest, socket: FakeDaemonSocket) => void) {
    this.onWrite = onWrite;
  }

  public connect(): void {
    this.emitter.emit("connect");
  }

  public emitData(chunk: string): void {
    this.emitter.emit("data", chunk);
  }

  public setEncoding(): this {
    return this;
  }

  public once(event: "connect", listener: () => void): this;
  public once(event: "error", listener: (error: Error) => void): this;
  public once(event: "close", listener: () => void): this;
  public once(
    event: "connect" | "error" | "close",
    listener: (() => void) | ((error: Error) => void),
  ): this {
    this.emitter.once(event, listener);
    return this;
  }

  public on(event: "data", listener: (chunk: string) => void): this {
    this.emitter.on(event, listener);
    return this;
  }

  public write(data: string): boolean {
    this.writtenFrames.push(data);
    this.onWrite(JSON.parse(data) as WrittenDaemonRequest, this);
    return true;
  }

  public destroy(): this {
    this.destroyed = true;
    this.emitter.emit("close");
    return this;
  }
}

export type FakeDaemon = Readonly<{
  /** Frames the daemon took, excluding the protocol ping every connection opens with. */
  methodWrites(): readonly string[];
  writeCount(): number;
  /** A new incarnation: the connection closes and the next generation is announced. */
  restart(): void;
  /** Holds every reply, so a request can be left in flight while the fence moves under it. */
  pause(): void;
  resume(): void;
  generation(): number;
}>;

export type HarnessClock = Readonly<{ now(): number; advance(milliseconds: number): void }>;

function harnessClock(): HarnessClock {
  let currentMs = 1_000;
  return {
    now: () => currentMs,
    advance: (milliseconds) => {
      currentMs += milliseconds;
    },
  };
}

/** The executor's outstanding entries, which is the set a raise has to see drained before its ack. */
export class HarnessOutstandingSet implements FenceOutstandingSet {
  private readonly entries = new Map<string, { fence: number; issued: boolean }>();
  public readonly refusals: string[] = [];

  public add(requestId: string, fence: number): void {
    this.entries.set(requestId, { fence, issued: false });
  }

  public markIssued(requestId: string): void {
    const entry = this.entries.get(requestId);
    if (entry !== undefined) {
      entry.issued = true;
    }
  }

  public settle(requestId: string): void {
    this.entries.delete(requestId);
  }

  public size(): number {
    return this.entries.size;
  }

  public hasEntryBelow(fence: number): boolean {
    return [...this.entries.values()].some((entry) => entry.fence < fence);
  }

  public hasEntryFromPreviousIncarnation(): boolean {
    return false;
  }

  public isEmpty(): boolean {
    return this.entries.size === 0;
  }

  public refuseUnissued(fence: number, kind: FenceRefusalKind): number {
    let refused = 0;
    for (const [requestId, entry] of [...this.entries]) {
      if (entry.issued || entry.fence >= fence) {
        continue;
      }
      this.entries.delete(requestId);
      this.refusals.push(`${requestId}:${kind}`);
      refused += 1;
    }
    return refused;
  }
}

type UnresolvedEntry = Pick<import("../src/connector-uplink/action-dispatcher.ts").UnresolvedUplinkMutation,
  "requestId" | "action" | "fence" | "leaseAuthority">;

export class HarnessDispatcher implements AuthorityDispatcherPort {
  private readonly send: (frame: ConnectorActionRequestFrame) => boolean;
  private readonly unresolvedByNode = new Map<string, Map<string, UnresolvedEntry>>();
  private readonly settlers = new Map<
    string,
    (settlement: DispatchedSettlement<UplinkActionName>) => void
  >();
  public readonly sentFrames: ConnectorActionRequestFrame[] = [];
  /** Told at the instant the registry resolves, which is inside the connector's own send. */
  public onResolve:
    | ((nodeId: string, acknowledgedFence: number, acknowledgedGeneration: number) => void)
    | undefined;

  public constructor(send: (frame: ConnectorActionRequestFrame) => boolean) {
    this.send = send;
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
      leaseAuthority?: UnresolvedEntry["leaseAuthority"];
    }>,
  ): Promise<DispatchedSettlement<TAction>> {
    const requestId = randomUUID();
    const frame = {
      type: "connector.action.request",
      requestId,
      nodeId,
      budgetMs: Math.max(0, Math.floor(options.deadline.remainingMs())),
      fence: options.fence,
      daemonGeneration: options.daemonGeneration,
      action,
      payload,
    } as ConnectorActionRequestFrame;
    const { promise, resolve } = Promise.withResolvers<DispatchedSettlement<UplinkActionName>>();
    this.settlers.set(requestId, resolve);
    if (options.mutation) this.unresolvedFor(nodeId).set(requestId, {
      requestId, action, fence: options.fence,
      ...(options.leaseAuthority === undefined ? {} : { leaseAuthority: options.leaseAuthority }),
    });
    const sent = this.send(frame);
    if (!sent) {
      this.settlers.delete(requestId);
      this.unresolvedByNode.get(nodeId)?.delete(requestId);
      return Promise.resolve({
        requestId,
        action,
        outcome: "refused",
        cause: "socket-not-open",
        reason: "socket-not-open",
      });
    }
    this.sentFrames.push(frame);
    return promise as Promise<DispatchedSettlement<TAction>>;
  }

  /** The reply path task 7.5 owns; the harness drives it from the connector's own answer. */
  public settle(nodeId: string, settlement: DispatchedSettlement<UplinkActionName>): void {
    const settler = this.settlers.get(settlement.requestId);
    this.settlers.delete(settlement.requestId);
    if (settlement.outcome === "ok" || settlement.outcome === "refused") {
      this.unresolvedByNode.get(nodeId)?.delete(settlement.requestId);
    }
    settler?.(settlement);
  }

  public resolveMutations(
    nodeId: string,
    acknowledgedFence: number,
    acknowledgedGeneration: number,
  ): void {
    this.onResolve?.(nodeId, acknowledgedFence, acknowledgedGeneration);
    const unresolved = this.unresolvedByNode.get(nodeId);
    if (unresolved === undefined) {
      return;
    }
    for (const [requestId, entry] of [...unresolved]) {
      if (entry.fence < acknowledgedFence) {
        unresolved.delete(requestId);
      }
    }
  }

  public unresolvedMutations(nodeId: string): readonly UnresolvedEntry[] {
    return [...(this.unresolvedByNode.get(nodeId)?.values() ?? [])];
  }

  private unresolvedFor(nodeId: string): Map<string, UnresolvedEntry> {
    const existing = this.unresolvedByNode.get(nodeId);
    if (existing !== undefined) {
      return existing;
    }
    const created = new Map<string, UnresolvedEntry>();
    this.unresolvedByNode.set(nodeId, created);
    return created;
  }
}

export type FenceHarness = Readonly<{
  server: ConnectorUplinkServer;
  connector: FleetConnector;
  authority: MachineAuthorityRegistry;
  dispatcher: HarnessDispatcher;
  outstanding: HarnessOutstandingSet;
  daemon: FakeDaemon;
  uplink: MemoryUplink;
  clock: HarnessClock;
  diagnostics: readonly string[];
  /** What the connector had already acknowledged at the moment the sidecar accepted each one. */
  resolveObservations: ReadonlyArray<Readonly<{ fence: number; connectorHighest: number | undefined }>>;
  /** Drives a lease transition the way the sidecar's lease registry would. */
  emitLease(event: LeaseTransition): void;
  /** One daemon write through the real client, admitted by the real fence. */
  writeThroughFence(
    request: Readonly<{ fence: number; daemonGeneration: number }>,
    method?: string,
  ): Promise<Readonly<{ written: boolean; refusal: string | undefined }>>;
  /** The authorization decision, taken synchronously exactly as a port would take it. */
  dispatchAs(
    caller: AuthorityCaller,
    action: UplinkActionName,
    payload: unknown,
    mutation?: boolean,
  ): AuthorityOutcome<UplinkActionName>;
  /** Announces a daemon feed open to the sidecar, which moves its own per-machine counter. */
  announceFeed(open: boolean): void;
  /** Replaces the sidecar process while keeping the connector and daemon processes alive. */
  restartSidecar(): Promise<void>;
  settle(): Promise<void>;
  stop(): Promise<void>;
}>;

export type FenceHarnessOptions = Readonly<{
  withActionExecutor?: boolean;
  /** What the fake daemon answers a method with, over its defaults. */
  daemonResults?: Readonly<Record<string, unknown>>;
  /** Settles each harness dispatch with the connector's own reply. */
  relayReplies?: boolean;
  modelGatewayFor?: NonNullable<Parameters<typeof ConnectorUplinkServer.start>[0]["modelGatewayFor"]>;
}>;

export async function fenceHarness(options: FenceHarnessOptions = {}): Promise<FenceHarness> {
  const diagnostics: string[] = [];
  const clock = harnessClock();
  const monotonic: MonotonicClock = () => clock.now();
  const uplink = memoryUplink((secret) => (secret === HARNESS_SECRET ? HARNESS_NODE_ID : undefined));

  const leaseListeners = new Set<(event: LeaseTransition) => void>();
  const leases: LeaseEventSource = {
    onLeaseEvent: (listener) => {
      leaseListeners.add(listener);
      return () => leaseListeners.delete(listener);
    },
  };

  const startSidecar = async (incarnation: string): Promise<Readonly<{
    server: ConnectorUplinkServer;
    authority: MachineAuthorityRegistry;
    dispatcher: HarnessDispatcher;
    stopLeaseObservation: () => void;
  }>> => {
    const serverOptions: Parameters<typeof ConnectorUplinkServer.start>[0] = {
      bindHost: "127.0.0.1",
      port: 0,
      verifier: new StaticMachineRegistry([{ nodeId: HARNESS_NODE_ID, secret: HARNESS_SECRET }]),
      helloTimeoutMs: 5_000,
      onDiagnostic: (message: string) => diagnostics.push(message),
      transportFactory: uplink.transportFactory,
      incarnation,
      ...(options.modelGatewayFor === undefined ? {} : { modelGatewayFor: options.modelGatewayFor }),
    };
    const server = await ConnectorUplinkServer.start(serverOptions);
    const dispatcher = new HarnessDispatcher((frame) => server.sendOnControlLeg(frame.nodeId, frame));
    const authority = new MachineAuthorityRegistry({
      dispatcher,
      sendOnControlLeg: (nodeId, frame) => server.sendOnControlLeg(nodeId, frame),
      onDiagnostic: (message) => diagnostics.push(message),
    });
    server.useAuthority(authority);
    if (options.relayReplies === true) {
      const actions = (server as unknown as { actionDispatcher: {
        replyReceived(leg: unknown, frame: { requestId: string; action: UplinkActionName; outcome: "ok"; result: unknown }): void;
      } }).actionDispatcher;
      const received = actions.replyReceived.bind(actions);
      actions.replyReceived = (leg, frame) => {
        received(leg, frame);
        const { requestId, action, outcome, result } = frame;
        dispatcher.settle(HARNESS_NODE_ID, { requestId, action, outcome, cause: "reply", result } as Parameters<HarnessDispatcher["settle"]>[1]);
      };
    }
    const stopLeaseObservation = authority.observeLeases(leases);
    return { server, authority, dispatcher, stopLeaseObservation };
  };

  let sidecar = await startSidecar("sidecar-initial");
  let server = sidecar.server;
  let authority = sidecar.authority;
  let dispatcher = sidecar.dispatcher;
  let stopLeaseObservation = sidecar.stopLeaseObservation;

  const outstanding = new HarnessOutstandingSet();
  let feedLifecycle: FeedSourceLifecycle | undefined;
  const feedSource: DaemonFeedSource = {
    nodeId: HARNESS_NODE_ID,
    subscribe: (_listener, lifecycle) => {
      feedLifecycle = lifecycle;
      // A real source announces its open cycle on subscribe, and that announcement is what makes
      // the connector's leg the machine's control connection.
      lifecycle.open(1);
      return () => {
        feedLifecycle = undefined;
      };
    },
  };

  const daemonSockets: FakeDaemonSocket[] = [];
  let daemonGeneration = 0;
  let paused = false;
  const heldReplies: Array<() => void> = [];
  const daemonClient = new HerdrDaemonClient({
    nodeId: HARNESS_NODE_ID,
    stateFeedUrl: "unix:///daemon-socket",
    callDeadlineMs: 5_000,
    maxReplyFrameBytes: 65_536,
    clock: monotonic,
    socketFactory: () => {
      const socket = new FakeDaemonSocket((request, activeSocket) => {
        const reply = options.daemonResults?.[request.method] ?? (
          request.method === "ping"
            ? { type: "pong", version: "test", protocol: 20, capabilities: {} }
            : request.method === "pane.read"
              ? { type: "pane_read", read: { text: HARNESS_PANE_TEXT, truncated: false } }
            : request.method === "agent.prompt"
              ? { type: "agent_prompted" }
              : { type: "ok" });
        const deliver = (): void => {
          activeSocket.emitData(`${JSON.stringify({ id: request.id, result: reply })}\n`);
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
    uplinkUrl: "memory://uplink/connector",
    credential: HARNESS_CREDENTIAL,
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
    feedSource,
    outstanding,
    ...(options.withActionExecutor === true ? { daemonClient } : {}),
    reconnectInitialDelayMs: 5,
    reconnectMaxDelayMs: 5,
    onDiagnostic: (message) => diagnostics.push(message),
    socketFactory: uplink.connectorSocketFactory,
  });

  const openDaemon = (): void => {
    daemonGeneration += 1;
    daemonClient.setFeedGeneration(daemonGeneration);
    connector.daemonGenerationChanged(daemonGeneration);
  };
  openDaemon();

  const methodWrites = (): readonly string[] =>
    daemonSockets
      .flatMap((socket) => socket.writtenFrames)
      .filter((frame) => !frame.includes('"method":"ping"'));

  const daemon: FakeDaemon = {
    methodWrites,
    writeCount: () => methodWrites().length,
    restart: () => {
      for (const socket of daemonSockets) {
        socket.destroy();
      }
      connector.daemonGenerationChanged(undefined);
      daemonClient.setFeedGeneration(undefined);
      openDaemon();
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
    generation: () => daemonGeneration,
  };

  const resolveObservations: Array<{ fence: number; connectorHighest: number | undefined }> = [];
  dispatcher.onResolve = (_nodeId, acknowledgedFence) => {
    resolveObservations.push({
      fence: acknowledgedFence,
      connectorHighest: connector.executionFence.highestAcknowledgedFence,
    });
  };

  connector.start();
  await settleTurns();

  return {
    resolveObservations,
    get server(): ConnectorUplinkServer {
      return server;
    },
    connector,
    get authority(): MachineAuthorityRegistry {
      return authority;
    },
    get dispatcher(): HarnessDispatcher {
      return dispatcher;
    },
    outstanding,
    daemon,
    uplink,
    clock,
    diagnostics,
    emitLease: (event) => {
      for (const listener of [...leaseListeners]) {
        listener(event);
      }
    },
    writeThroughFence: async (request, method = "pane.send_text") => {
      const requestId = randomUUID();
      outstanding.add(requestId, request.fence);
      const capturedLink = connector.currentControlLink();
      try {
        await daemonClient.request(
          HARNESS_NODE_ID,
          method,
          { pane_id: "pane-1", text: "hello" },
          "ok",
          {
            deadline: Deadline.after(5_000, monotonic),
            admission: {
              admit: () => {
                const verdict = connector.executionFence.admit(request, capturedLink ?? {});
                if (verdict.kind === "ok") {
                  outstanding.markIssued(requestId);
                }
                return verdict;
              },
            },
          },
        );
        outstanding.settle(requestId);
        connector.executionFence.outstandingChanged();
        return { written: true, refusal: undefined };
      } catch (error: unknown) {
        outstanding.settle(requestId);
        connector.executionFence.outstandingChanged();
        return { written: false, refusal: refusalKindOf(error) };
      }
    },
    dispatchAs: (caller, action, payload, mutation = true) =>
      authority.dispatch(HARNESS_NODE_ID, caller, action, payload as never, {
        deadline: Deadline.after(5_000, monotonic),
        mutation,
      }),
    announceFeed: (open) => {
      if (open) {
        feedLifecycle?.open(1);
        return;
      }
      feedLifecycle?.closed("harness closed the daemon feed");
    },
    restartSidecar: async () => {
      await server.close();
      stopLeaseObservation();
      sidecar = await startSidecar("sidecar-restarted");
      server = sidecar.server;
      authority = sidecar.authority;
      dispatcher = sidecar.dispatcher;
      stopLeaseObservation = sidecar.stopLeaseObservation;
      dispatcher.onResolve = (_nodeId, acknowledgedFence) => {
        resolveObservations.push({
          fence: acknowledgedFence,
          connectorHighest: connector.executionFence.highestAcknowledgedFence,
        });
      };
    },
    settle: settleTurns,
    stop: async () => {
      await connector.stop();
      await server.close();
      stopLeaseObservation();
      await settleTurns();
    },
  };
}

/** Lets every queued microtask and timer-free continuation run before a control reads state. */
export async function settleTurns(turns = 6): Promise<void> {
  for (let turn = 0; turn < turns; turn += 1) {
    await new Promise<void>((resolve) => {
      setImmediate(resolve);
    });
  }
}

/**
 * Polls a real-time condition, because a reconnect runs on a timer rather than on a microtask.
 * A timeout throws with the caller's own words, so a hang reads as the condition that never held.
 */
export async function waitFor(
  condition: () => boolean,
  description: string,
  timeoutMs = 2_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await settleTurns(2);
    if (condition()) {
      return;
    }
    await new Promise<void>((resolve) => {
      setTimeout(resolve, 5);
    });
  }
  throw new Error(`timed out waiting for ${description}`);
}

function refusalKindOf(error: unknown): string | undefined {
  const verdict = (error as Readonly<{ admissionVerdict?: Readonly<{ kind?: unknown }> }>)
    .admissionVerdict;
  if (typeof verdict?.kind === "string") {
    return verdict.kind;
  }
  return error instanceof Error ? error.message : String(error);
}
