import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { WebSocketServer, type RawData, type WebSocket } from "ws";
import type { ModelBalancerId } from "@cairn/contract/config";
import { supportsRevocationStateVersion } from "@cairn/contract/fleet-revocation";
import { SIDECAR_AUTH_SUBPROTOCOL } from "@cairn/contract/protocol";
import { systemClock, type RelayClock } from "./clock.ts";
import type { CredentialAuthority } from "./follower.ts";
import { heartbeatMissed, MODEL_HEARTBEAT_POLICY } from "./liveness.ts";
import {
  encodeControlFrame,
  HIGH_WATER_BYTES,
  isBalancerId,
  LOW_WATER_BYTES,
  MAX_DATA_MESSAGE_BYTES,
  MODEL_RELAY_BALANCER_PARAMETER,
  MODEL_RELAY_REGISTRY_V2_HEADER,
  MODEL_RELAY_CLOSE_CODES,
  MODEL_RELAY_CONNECTION_IDS_PARAMETER,
  MODEL_RELAY_POOL_PATH,
  MODEL_RELAY_REVIEW_POOL_PATH,
  MODEL_RELAY_REVIEW_STREAM_PATH,
  MODEL_RELAY_STREAM_PATH,
  parseControlFrame,
  parseReviewControlFrame,
  type ControlFrame,
  type OpenFrame,
  type ModelRelayCloseReason,
  type ModelRelayRefusal,
  type PoolConnectionIds,
} from "./protocol.ts";
import { authenticateUpgrade, isWebSocketUpgrade, soleParameter, upgradeTarget, writeRefusal } from "./upgrade.ts";
import { toBuffer } from "./wire.ts";

/** The review route's own capacity: one provider, named clients, and limits that never touch model traffic. */
export type ReviewRelaySettings = Readonly<{
  providerNodeId: string;
  clientNodeIds: readonly string[];
  idleTarget: number;
  maxPoolSockets: number;
  maxPairedStreams: number;
  maxStreamsPerClient: number;
  maxPendingHandshakes: number;
}>;

export type ModelRelaySettings = Readonly<{
  bindHost: string;
  port: number;
  gatewayNodeId: string;
  balancers: readonly ModelBalancerId[];
  poolTarget: number;
  maxPoolSockets: number;
  maxStreamsPerMachine: number;
  maxStreams: number;
  /** Absent means the relay serves no review route. */
  review?: ReviewRelaySettings;
}>;

export type ModelRelayTimings = Readonly<{
  /** A protocol ping and an application heartbeat go out on every leg this often. */
  heartbeatIntervalMilliseconds: number;
  /** Both the pong and the heartbeat acknowledgement must arrive within this, or the leg is down. */
  heartbeatTimeoutMilliseconds: number;
  /** How long one pooled socket has to answer an open before it counts as stale. */
  openDeadlineMilliseconds: number;
  /** From a stream's upgrade request to its paired 101, retry included. */
  handshakeDeadlineMilliseconds: number;
  /** How long a model stream waits for an idle pooled socket while the gateway has sockets open but none idle. */
  poolWaitMilliseconds: number;
  /** After a close frame is queued, the socket is destroyed this much later whatever the peer does. */
  closeGraceMilliseconds: number;
}>;

/** Pings at 20 s keep every leg well inside Cloudflare's roughly 100 to 125 s idle cut. */
export const DEFAULT_RELAY_TIMINGS: ModelRelayTimings = {
  heartbeatIntervalMilliseconds: 20_000,
  heartbeatTimeoutMilliseconds: 10_000,
  openDeadlineMilliseconds: 4_000,
  handshakeDeadlineMilliseconds: 10_000,
  poolWaitMilliseconds: 2_000,
  closeGraceMilliseconds: 500,
};

// Review closes a leg that has proved nothing for this long, held back for its peer or not; the model
// route uses a per-heartbeat answer bound instead.
const REVIEW_SILENCE_BOUND_MILLISECONDS = 60_000;

/** Every field is safe to log: node ids, reason words and balancer ids, never a header or secret. */
export type RelayLogEntry = Readonly<{
  event: "listening" | "pool-open" | "stream-paired" | "stream-refused" | "leg-closed" | "pool-refused" | "closing";
  role?: "stream" | "pool";
  /** Set only on review traffic, so a model log line is unchanged. */
  route?: "review";
  nodeId?: string;
  balancer?: ModelBalancerId;
  streamId?: string;
  balancerConnectionId?: string;
  reason?: string;
  poolDepth?: number;
  refillLatencyMs?: number | null;
  waiterAgeMs?: number;
}>;

export type ModelRelayOptions = Readonly<{
  settings: ModelRelaySettings;
  authority: CredentialAuthority;
  supportsRegistryVersion?: (version: number) => boolean;
  clock?: RelayClock;
  timings?: ModelRelayTimings;
  log?: (entry: RelayLogEntry) => void;
}>;

type ModelRelayCounts = Readonly<{
  idlePool: number;
  poolLegs: number;
  pendingStreams: number;
  pairedStreams: number;
  /** Legs whose reading is paused because their peer is not draining. */
  pausedLegs: number;
  /** Legs with a ping or heartbeat still unanswered. */
  awaitingHeartbeat: number;
}>;

export type ModelRelay = Readonly<{
  port: number;
  counts(): ModelRelayCounts;
  /** Undefined when review is not configured. */
  reviewCounts(): ModelRelayCounts | undefined;
  close(): Promise<void>;
}>;

type LegState = "idle" | "opening" | "paired" | "closed";

/** One independent pool: its own legs, caps, timings and liveness policy, so routes cannot consume each other. */
type Route = {
  readonly review: boolean;
  readonly providerNodeId: string;
  readonly clientNodeIds: ReadonlySet<string> | undefined;
  readonly poolTarget: number;
  readonly maxPoolSockets: number;
  readonly maxStreamsPerClient: number;
  readonly maxStreams: number;
  readonly maxPending: number;
  readonly timings: ModelRelayTimings;
  /** Set on the review route only: a leg silent for this long is down. */
  readonly silenceBoundMilliseconds: number | undefined;
  /** Undefined on the review route, which refuses at once when no pooled socket is idle. */
  readonly poolWaitMilliseconds: number | undefined;
  readonly idlePool: Leg[];
  readonly poolLegs: Set<Leg>;
  readonly streamLegs: Set<Leg>;
  readonly pending: Set<PendingStream>;
  /** Streams waiting for an idle pooled socket, oldest first; each is also in `pending`, so the caps count it. */
  readonly waiters: PendingStream[];
  poolEmptySince?: number;
  refillLatencyMs?: number;
  readonly streamsByNode: Map<string, number>;
};

type Leg = {
  readonly connectionId: string;
  readonly reportsConnectionIds: boolean;
  readonly route: Route;
  readonly socket: WebSocket;
  readonly role: "stream" | "pool";
  readonly nodeId: string;
  readonly credentialGeneration: number;
  state: LegState;
  peer: Leg | undefined;
  opening: PendingStream | undefined;
  /** This leg sent `end`: its sending side is done, and the reply may still flow to it. */
  ended: boolean;
  /** Bytes queued to this leg's socket that have not reached the kernel yet. */
  unflushed: number;
  /** Reading this leg is paused because its peer has too many unflushed bytes. */
  pausedForPeer: boolean;
  awaitingPong: boolean;
  awaitingNonce: string | undefined;
  nextNonce: number;
  /** Review only: the newest heartbeat nonce the peer has acknowledged, so a late ack still counts. */
  ackedNonce: number;
  heartbeatTimer: unknown;
  deadlineTimer: unknown;
  silenceTimer: unknown;
  graceTimer: unknown;
  openTimer: unknown;
};

type PendingStream = {
  readonly streamId: string;
  readonly nodeId: string;
  readonly credentialGeneration: number;
  readonly route: Route;
  /** Undefined on the review route, whose open names nothing. */
  readonly balancer: ModelBalancerId | undefined;
  readonly request: IncomingMessage;
  readonly socket: Duplex;
  readonly head: Buffer;
  poolLeg: Leg | undefined;
  attempts: number;
  settled: boolean;
  deadlineTimer: unknown;
  waitTimer: unknown;
  waitStartedAt?: number;
  queuedMs?: number;
  readonly onSocketClose: () => void;
};

function connectionIds(stream: PendingStream, poolLeg: Leg): PoolConnectionIds {
  return { streamId: stream.streamId, balancerConnectionId: poolLeg.connectionId };
}

export async function startModelRelay(options: ModelRelayOptions): Promise<ModelRelay> {
  const relay = new Relay(options);
  await relay.listen();
  return {
    port: relay.port,
    counts: () => relay.counts(),
    reviewCounts: () => relay.reviewCounts(),
    close: () => relay.close(),
  };
}

class Relay {
  public port = 0;
  private readonly settings: ModelRelaySettings;
  private readonly authority: CredentialAuthority;
  private readonly readsRegistryV2: boolean;
  private readonly clock: RelayClock;
  private readonly model: Route;
  private readonly review: Route | undefined;
  private readonly log: (entry: RelayLogEntry) => void;
  private readonly httpServer = createServer((_request, response) => {
    response.writeHead(404).end();
  });
  private readonly webSocketServer = new WebSocketServer({
    noServer: true,
    maxPayload: MAX_DATA_MESSAGE_BYTES,
    perMessageDeflate: false,
    handleProtocols: (protocols: Set<string>) => (protocols.has(SIDECAR_AUTH_SUBPROTOCOL) ? SIDECAR_AUTH_SUBPROTOCOL : false),
  });
  private closing = false;

  public constructor(options: ModelRelayOptions) {
    this.settings = options.settings;
    this.authority = options.authority;
    this.readsRegistryV2 = (options.supportsRegistryVersion ?? supportsRevocationStateVersion)(2);
    this.clock = options.clock ?? systemClock;
    const { settings } = options;
    const poolEmptySince = this.clock.now();
    this.model = newRoute({
      poolEmptySince,
      review: false, providerNodeId: settings.gatewayNodeId, clientNodeIds: undefined, poolTarget: settings.poolTarget,
      maxPoolSockets: settings.maxPoolSockets, maxStreamsPerClient: settings.maxStreamsPerMachine, maxStreams: settings.maxStreams,
      maxPending: Number.POSITIVE_INFINITY, timings: options.timings ?? DEFAULT_RELAY_TIMINGS, silenceBoundMilliseconds: undefined,
      poolWaitMilliseconds: (options.timings ?? DEFAULT_RELAY_TIMINGS).poolWaitMilliseconds,
    });
    const reviewSettings = settings.review;
    this.review = reviewSettings === undefined ? undefined : newRoute({
      poolEmptySince,
      review: true, providerNodeId: reviewSettings.providerNodeId, clientNodeIds: new Set(reviewSettings.clientNodeIds),
      poolTarget: reviewSettings.idleTarget, maxPoolSockets: reviewSettings.maxPoolSockets,
      maxStreamsPerClient: reviewSettings.maxStreamsPerClient, maxStreams: reviewSettings.maxPairedStreams,
      maxPending: reviewSettings.maxPendingHandshakes, timings: DEFAULT_RELAY_TIMINGS, silenceBoundMilliseconds: REVIEW_SILENCE_BOUND_MILLISECONDS,
      poolWaitMilliseconds: undefined,
    });
    this.log = options.log ?? (() => undefined);
    this.httpServer.headersTimeout = this.model.timings.handshakeDeadlineMilliseconds;
    this.httpServer.requestTimeout = this.model.timings.handshakeDeadlineMilliseconds;
    this.httpServer.on("upgrade", (request: IncomingMessage, socket: Duplex, head: Buffer) => {
      socket.on("error", () => undefined);
      try {
        this.onUpgrade(request, socket, head);
      } catch {
        this.writeRefusal(socket, "bad-request");
      }
    });
    this.webSocketServer.on("headers", (headers) => {
      if (this.readsRegistryV2) headers.push(`${MODEL_RELAY_REGISTRY_V2_HEADER}: 1`);
    });
    this.authority.onChange(() => this.sweep());
  }

  private writeRefusal(socket: Duplex, reason: ModelRelayRefusal): void {
    writeRefusal(socket, reason, this.readsRegistryV2);
  }

  public async listen(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      this.httpServer.once("error", reject);
      this.httpServer.listen(this.settings.port, this.settings.bindHost, () => {
        this.httpServer.off("error", reject);
        resolve();
      });
    });
    const address = this.httpServer.address();
    if (address === null || typeof address === "string") throw new Error("model relay is not listening on a network address");
    this.port = address.port;
    this.log({ event: "listening" });
  }

  public counts(): ModelRelayCounts {
    return routeCounts(this.model);
  }

  public reviewCounts(): ModelRelayCounts | undefined {
    return this.review === undefined ? undefined : routeCounts(this.review);
  }

  private routes(): Route[] {
    return this.review === undefined ? [this.model] : [this.model, this.review];
  }

  private emit(route: Route, entry: RelayLogEntry): void {
    const details = entry.event === "stream-refused" || entry.event === "pool-refused"
      ? { poolDepth: route.idlePool.length, refillLatencyMs: route.refillLatencyMs ?? null, waiterAgeMs: entry.waiterAgeMs ?? 0 }
      : {};
    this.log({ ...entry, ...details, ...(route.review ? { route: "review" } : {}) });
  }

  public async close(): Promise<void> {
    if (this.closing) return;
    this.closing = true;
    this.log({ event: "closing" });
    for (const route of this.routes()) {
      for (const pendingStream of [...route.pending]) this.refuse(pendingStream, "closing");
      for (const leg of [...route.poolLegs, ...route.streamLegs]) this.closeLeg(leg, "relay-closing");
    }
    await new Promise<void>((resolve) => {
      this.webSocketServer.close(() => resolve());
    });
    await new Promise<void>((resolve) => {
      this.httpServer.close(() => resolve());
      this.httpServer.closeAllConnections();
    });
    for (const route of this.routes()) for (const leg of [...route.poolLegs, ...route.streamLegs]) leg.socket.terminate();
  }

  private routeFor(pathname: string): Readonly<{ route: Route; role: "stream" | "pool" }> | undefined {
    if (pathname === MODEL_RELAY_STREAM_PATH) return { route: this.model, role: "stream" };
    if (pathname === MODEL_RELAY_POOL_PATH) return { route: this.model, role: "pool" };
    if (this.review === undefined) return undefined;
    if (pathname === MODEL_RELAY_REVIEW_STREAM_PATH) return { route: this.review, role: "stream" };
    return pathname === MODEL_RELAY_REVIEW_POOL_PATH ? { route: this.review, role: "pool" } : undefined;
  }

  private onUpgrade(request: IncomingMessage, socket: Duplex, head: Buffer): void {
    if (this.closing) return this.writeRefusal(socket, "closing");
    const { pathname, searchParams } = upgradeTarget(request);
    const target = this.routeFor(pathname);
    // A review route takes no query at all, so nothing in the URL can pick a destination.
    if (target === undefined || !isWebSocketUpgrade(request) || (target.route.review && request.url?.includes("?") === true)) {
      return this.writeRefusal(socket, "bad-request");
    }
    const { route, role } = target;
    const admission = authenticateUpgrade(request, this.authority);
    if (admission.kind !== "admitted") {
      const reason = admission.kind === "stale" ? "state-stale" : admission.kind === "revoked" ? "revoked" : "denied";
      this.emit(route, { event: role === "pool" ? "pool-refused" : "stream-refused", role, reason });
      return this.writeRefusal(socket, reason);
    }
    if (role === "pool") {
      // Older pools require exact frame keys, so sending IDs is opt-in at upgrade.
      const reportsConnectionIds = !route.review && soleParameter(searchParams, MODEL_RELAY_CONNECTION_IDS_PARAMETER) === "1";
      const idsIgnored = !route.review && !reportsConnectionIds && searchParams.has(MODEL_RELAY_CONNECTION_IDS_PARAMETER);
      return this.acceptPool(route, request, socket, head, admission, reportsConnectionIds, idsIgnored);
    }
    if (route.review) {
      if (route.clientNodeIds?.has(admission.nodeId) !== true) {
        this.emit(route, { event: "stream-refused", role, nodeId: admission.nodeId, reason: "denied" });
        return this.writeRefusal(socket, "denied");
      }
      return this.acceptStream(route, request, socket, head, admission, undefined);
    }
    const requested = soleParameter(searchParams, MODEL_RELAY_BALANCER_PARAMETER);
    if (requested === undefined) return this.writeRefusal(socket, "bad-request");
    if (!isBalancerId(requested) || !this.settings.balancers.includes(requested)) {
      this.emit(route, { event: "stream-refused", role, nodeId: admission.nodeId, reason: "unknown-balancer" });
      return this.writeRefusal(socket, "unknown-balancer");
    }
    this.acceptStream(route, request, socket, head, admission, requested);
  }

  private acceptPool(
    route: Route,
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    admission: Readonly<{ nodeId: string; credentialGeneration: number }>,
    reportsConnectionIds: boolean,
    idsIgnored: boolean,
  ): void {
    // The model route caps idle legs only; review caps idle plus serving, so a replacement leg is never starved by a busy one.
    const held = route.review ? route.poolLegs.size : route.idlePool.length;
    const refusal: ModelRelayRefusal | undefined = admission.nodeId !== route.providerNodeId ? "not-gateway"
      : held >= route.maxPoolSockets ? "pool-cap" : undefined;
    if (refusal !== undefined) {
      this.emit(route, { event: "pool-refused", role: "pool", nodeId: admission.nodeId, reason: refusal });
      return this.writeRefusal(socket, refusal);
    }
    this.webSocketServer.handleUpgrade(request, socket, head, (webSocket: WebSocket) => {
      const leg = this.createLeg(route, webSocket, "pool", admission.nodeId, admission.credentialGeneration, reportsConnectionIds);
      leg.state = "idle";
      route.poolLegs.add(leg);
      route.idlePool.push(leg);
      if (route.poolEmptySince !== undefined) {
        route.refillLatencyMs = this.clock.now() - route.poolEmptySince;
        delete route.poolEmptySince;
      }
      this.sendControl(leg, { type: "welcome", poolTarget: route.poolTarget });
      this.emit(route, { event: "pool-open", role: "pool", nodeId: leg.nodeId, ...(idsIgnored ? { reason: "connection-ids-ignored" } : {}) });
      const waiter = route.waiters.shift();
      if (waiter !== undefined) {
        this.clock.clearTimeout(waiter.waitTimer);
        waiter.waitTimer = undefined;
        waiter.queuedMs = this.waiterAge(waiter);
        delete waiter.waitStartedAt;
        this.tryPair(waiter);
      }
    });
  }

  private acceptStream(
    route: Route,
    request: IncomingMessage,
    socket: Duplex,
    head: Buffer,
    admission: Readonly<{ nodeId: string; credentialGeneration: number }>,
    balancer: ModelBalancerId | undefined,
  ): void {
    const machineStreams = route.streamsByNode.get(admission.nodeId) ?? 0;
    const refusal: ModelRelayRefusal | undefined = machineStreams >= route.maxStreamsPerClient ? "machine-cap"
      : route.pending.size + route.streamLegs.size >= route.maxStreams || route.pending.size >= route.maxPending ? "global-cap" : undefined;
    if (refusal !== undefined) {
      this.emit(route, { event: "stream-refused", role: "stream", nodeId: admission.nodeId, ...(balancer === undefined ? {} : { balancer }), reason: refusal });
      return this.writeRefusal(socket, refusal);
    }
    route.streamsByNode.set(admission.nodeId, machineStreams + 1);
    const pendingStream: PendingStream = {
      streamId: randomUUID(),
      route,
      nodeId: admission.nodeId,
      credentialGeneration: admission.credentialGeneration,
      balancer,
      request,
      socket,
      head,
      poolLeg: undefined,
      attempts: 0,
      settled: false,
      deadlineTimer: undefined,
      waitTimer: undefined,
      onSocketClose: () => this.abandonPending(pendingStream),
    };
    route.pending.add(pendingStream);
    // The HTTP server keeps sockets half-open, so a client that leaves mid-handshake can show only as `end`.
    socket.once("close", pendingStream.onSocketClose);
    socket.once("end", pendingStream.onSocketClose);
    pendingStream.deadlineTimer = this.clock.setTimeout(
      () => this.refuse(pendingStream, "gateway-timeout"),
      route.timings.handshakeDeadlineMilliseconds,
    );
    this.tryPair(pendingStream);
  }

  /**
   * One-use and atomic: the pooled socket leaves the idle list before anything is sent on it. With
   * sockets open but none idle, a model stream waits for the gateway's replacement (it dials one per open).
   */
  private tryPair(pendingStream: PendingStream): void {
    const { route } = pendingStream;
    const poolLeg = route.idlePool.shift();
    if (poolLeg === undefined) {
      if (route.poolLegs.size === 0) return this.refuse(pendingStream, "gateway-offline");
      if (route.poolWaitMilliseconds === undefined) return this.refuse(pendingStream, "pool-empty");
      route.waiters.push(pendingStream);
      pendingStream.waitStartedAt = this.clock.now();
      pendingStream.waitTimer = this.clock.setTimeout(() => this.refuse(pendingStream, "pool-empty"), route.poolWaitMilliseconds);
      return;
    }
    pendingStream.attempts += 1;
    if (route.idlePool.length === 0) route.poolEmptySince = this.clock.now();
    poolLeg.state = "opening";
    poolLeg.opening = pendingStream;
    pendingStream.poolLeg = poolLeg;
    poolLeg.openTimer = this.clock.setTimeout(() => this.openFailed(poolLeg), pendingStream.route.timings.openDeadlineMilliseconds);
    const open: OpenFrame | ControlFrame = pendingStream.balancer === undefined ? { type: "open" }
      : poolLeg.reportsConnectionIds ? { type: "open", balancer: pendingStream.balancer, ...connectionIds(pendingStream, poolLeg) }
      : { type: "open", balancer: pendingStream.balancer };
    if (!this.sendControl(poolLeg, open)) this.openFailed(poolLeg);
  }

  /** A pooled socket that did not answer its open was stale; the stream gets exactly one more. */
  private openFailed(poolLeg: Leg): void {
    const pendingStream = poolLeg.opening;
    poolLeg.opening = undefined;
    this.closeLeg(poolLeg, "peer-closed");
    if (pendingStream === undefined || pendingStream.settled) return;
    pendingStream.poolLeg = undefined;
    if (pendingStream.attempts < 2) this.tryPair(pendingStream);
    else this.refuse(pendingStream, "gateway-timeout");
  }

  private onOpenAnswer(poolLeg: Leg, frame: Extract<ControlFrame, { type: "ready" | "refused" }>): void {
    const pendingStream = poolLeg.opening;
    if (pendingStream === undefined || pendingStream.settled) return this.closeLeg(poolLeg, "peer-closed");
    if (frame.type === "ready") {
      const expected = poolLeg.reportsConnectionIds ? connectionIds(pendingStream, poolLeg) : undefined;
      if (frame.streamId !== expected?.streamId || frame.balancerConnectionId !== expected?.balancerConnectionId) {
        return this.closeLeg(poolLeg, "protocol");
      }
    }
    this.clock.clearTimeout(poolLeg.openTimer);
    poolLeg.opening = undefined;
    if (frame.type === "refused") {
      this.closeLeg(poolLeg, "peer-closed");
      pendingStream.poolLeg = undefined;
      const reason = pendingStream.balancer === "gemini" ? frame.reason : "balancer-unreachable";
      return this.refuse(pendingStream, reason);
    }
    this.completePairing(pendingStream, poolLeg);
  }

  /**
   * The gateway reached the balancer, so the stream's 101 goes out now. The pool leg is paused until
   * the client leg exists, so a balancer that speaks first cannot outrun the pairing.
   */
  private completePairing(pendingStream: PendingStream, poolLeg: Leg): void {
    pendingStream.settled = true;
    pendingStream.route.pending.delete(pendingStream);
    this.clock.clearTimeout(pendingStream.deadlineTimer);
    unwatchClient(pendingStream);
    poolLeg.state = "paired";
    poolLeg.socket.pause();
    if (!pendingStream.socket.destroyed) {
      this.webSocketServer.handleUpgrade(pendingStream.request, pendingStream.socket, pendingStream.head, (webSocket: WebSocket) => {
        const streamLeg = this.createLeg(pendingStream.route, webSocket, "stream", pendingStream.nodeId, pendingStream.credentialGeneration);
        streamLeg.state = "paired";
        pendingStream.route.streamLegs.add(streamLeg);
        streamLeg.peer = poolLeg;
        poolLeg.peer = streamLeg;
        poolLeg.socket.resume();
        this.emit(pendingStream.route, {
          event: "stream-paired", role: "stream", nodeId: streamLeg.nodeId,
          ...(pendingStream.balancer === undefined ? {} : { balancer: pendingStream.balancer }),
          // Only an opted-in pool echoed these IDs, so a legacy pairing carries none rather than unverified ones.
          ...(poolLeg.reportsConnectionIds ? connectionIds(pendingStream, poolLeg) : {}),
        });
      });
    }
    // ws completes an upgrade synchronously or destroys the socket, so no peer here means no stream.
    if (poolLeg.peer === undefined) {
      this.releaseStreamSlot(pendingStream.route, pendingStream.nodeId);
      this.closeLeg(poolLeg, "peer-closed");
    }
  }

  private refuse(pendingStream: PendingStream, reason: ModelRelayRefusal): void {
    if (pendingStream.settled) return;
    pendingStream.settled = true;
    pendingStream.route.pending.delete(pendingStream);
    this.stopWaiting(pendingStream);
    this.clock.clearTimeout(pendingStream.deadlineTimer);
    unwatchClient(pendingStream);
    this.releaseStreamSlot(pendingStream.route, pendingStream.nodeId);
    const poolLeg = pendingStream.poolLeg;
    pendingStream.poolLeg = undefined;
    if (poolLeg !== undefined) {
      poolLeg.opening = undefined;
      this.closeLeg(poolLeg, "peer-closed");
    }
    this.emit(pendingStream.route, {
      waiterAgeMs: this.waiterAge(pendingStream),
      event: "stream-refused", role: "stream", nodeId: pendingStream.nodeId, ...(pendingStream.balancer === undefined ? {} : { balancer: pendingStream.balancer }), reason,
    });
    this.writeRefusal(pendingStream.socket, reason);
  }

  private abandonPending(pendingStream: PendingStream): void {
    if (pendingStream.settled) return;
    pendingStream.settled = true;
    unwatchClient(pendingStream);
    pendingStream.socket.destroy();
    pendingStream.route.pending.delete(pendingStream);
    this.stopWaiting(pendingStream);
    this.clock.clearTimeout(pendingStream.deadlineTimer);
    this.releaseStreamSlot(pendingStream.route, pendingStream.nodeId);
    const poolLeg = pendingStream.poolLeg;
    if (poolLeg !== undefined) {
      poolLeg.opening = undefined;
      this.closeLeg(poolLeg, "peer-closed");
    }
  }

  private waiterAge(stream: PendingStream): number {
    return (stream.queuedMs ?? 0) + (stream.waitStartedAt === undefined ? 0 : this.clock.now() - stream.waitStartedAt);
  }

  private stopWaiting(pendingStream: PendingStream): void {
    const index = pendingStream.route.waiters.indexOf(pendingStream);
    if (index !== -1) pendingStream.route.waiters.splice(index, 1);
    if (pendingStream.waitTimer !== undefined) this.clock.clearTimeout(pendingStream.waitTimer);
    pendingStream.waitTimer = undefined;
  }

  private releaseStreamSlot(route: Route, nodeId: string): void {
    const remaining = (route.streamsByNode.get(nodeId) ?? 1) - 1;
    if (remaining <= 0) route.streamsByNode.delete(nodeId);
    else route.streamsByNode.set(nodeId, remaining);
  }

  private createLeg(
    route: Route, socket: WebSocket, role: "stream" | "pool", nodeId: string, credentialGeneration: number, reportsConnectionIds = false,
  ): Leg {
    const leg: Leg = {
      connectionId: randomUUID(), reportsConnectionIds,
      route, socket, role, nodeId, credentialGeneration,
      state: "idle", peer: undefined, opening: undefined, ended: false, unflushed: 0, pausedForPeer: false,
      awaitingPong: false, awaitingNonce: undefined, nextNonce: 0, ackedNonce: 0,
      heartbeatTimer: undefined, deadlineTimer: undefined, silenceTimer: undefined, graceTimer: undefined, openTimer: undefined,
    };
    socket.on("message", (data: RawData, isBinary: boolean) => this.onMessage(leg, toBuffer(data), isBinary));
    socket.on("pong", () => {
      leg.awaitingPong = false;
    });
    socket.on("close", () => this.onSocketClosed(leg));
    // ws reports an oversized or malformed frame here and has already sent its own close code.
    socket.on("error", () => this.closeStream(leg, "protocol"));
    this.scheduleHeartbeat(leg);
    this.armSilence(leg);
    return leg;
  }

  private onMessage(leg: Leg, data: Buffer, isBinary: boolean): void {
    if (leg.state === "closed") return;
    if (isBinary) {
      if (leg.state !== "paired" || leg.ended || leg.peer === undefined) return this.closeStream(leg, "protocol");
      return this.forward(leg, leg.peer, data);
    }
    const frame = (leg.route.review ? parseReviewControlFrame : parseControlFrame)(data.toString("utf8"));
    if (frame === undefined) return this.closeStream(leg, "protocol");
    if (frame.type === "heartbeat-ack") {
      if (leg.route.silenceBoundMilliseconds !== undefined) return this.proveLive(leg, frame.nonce);
      if (frame.nonce === leg.awaitingNonce) leg.awaitingNonce = undefined;
      return;
    }
    if (leg.role === "pool" && leg.state === "opening" && (frame.type === "ready" || frame.type === "refused")) {
      return this.onOpenAnswer(leg, frame);
    }
    if (frame.type === "end" && leg.state === "paired" && !leg.ended && leg.peer !== undefined) {
      leg.ended = true;
      this.sendControl(leg.peer, { type: "end" });
      if (leg.peer.ended) this.finishStream(leg);
      return;
    }
    this.closeStream(leg, "protocol");
  }

  /** Bytes go out exactly as they came in; only the reading side is throttled. */
  private forward(source: Leg, sink: Leg, data: Buffer): void {
    sink.unflushed += data.byteLength;
    sink.socket.send(data, { binary: true }, (error?: Error | null) => {
      sink.unflushed -= data.byteLength;
      if (error !== undefined && error !== null) return this.closeStream(sink, "peer-closed");
      if (source.pausedForPeer && sink.unflushed <= LOW_WATER_BYTES && source.state === "paired") {
        source.pausedForPeer = false;
        source.socket.resume();
      }
    });
    if (sink.unflushed > HIGH_WATER_BYTES && !source.pausedForPeer) {
      source.pausedForPeer = true;
      source.socket.pause();
    }
  }

  private finishStream(leg: Leg): void {
    const peer = leg.peer;
    this.closeLeg(leg, "done");
    if (peer !== undefined) this.closeLeg(peer, "done");
  }

  private closeStream(leg: Leg, reason: ModelRelayCloseReason): void {
    const peer = leg.peer;
    this.closeLeg(leg, reason);
    if (peer !== undefined) this.closeLeg(peer, reason === "protocol" || reason === "heartbeat-missed" ? "peer-closed" : reason);
  }

  private closeLeg(leg: Leg, reason: ModelRelayCloseReason | "done"): void {
    if (leg.state === "closed") return;
    const wasOpening = leg.state === "opening" ? leg.opening : undefined;
    leg.state = "closed";
    this.clearLegTimers(leg);
    this.detach(leg);
    this.emit(leg.route, { event: "leg-closed", role: leg.role, nodeId: leg.nodeId, reason });
    try {
      if (reason === "done") leg.socket.close(1000, "done");
      else leg.socket.close(MODEL_RELAY_CLOSE_CODES[reason], reason);
    } catch {
      leg.socket.terminate();
    }
    leg.graceTimer = this.clock.setTimeout(() => leg.socket.terminate(), leg.route.timings.closeGraceMilliseconds);
    // A pooled socket lost mid-open is a stale one: the waiting stream gets its one retry.
    if (wasOpening !== undefined && !wasOpening.settled) {
      leg.opening = undefined;
      wasOpening.poolLeg = undefined;
      if (reason === "state-stale") this.refuse(wasOpening, "state-stale");
      else if (wasOpening.attempts < 2) this.tryPair(wasOpening);
      else this.refuse(wasOpening, "gateway-timeout");
    }
  }

  private onSocketClosed(leg: Leg): void {
    this.clock.clearTimeout(leg.graceTimer);
    if (leg.state === "closed") return;
    if (leg.state === "opening") return this.openFailed(leg);
    const peer = leg.peer;
    const bothEnded = leg.ended && peer?.ended === true;
    this.closeLeg(leg, bothEnded ? "done" : "peer-closed");
    if (peer !== undefined) this.closeLeg(peer, bothEnded ? "done" : "peer-closed");
  }

  private detach(leg: Leg): void {
    const { route } = leg;
    if (leg.role === "pool") {
      route.poolLegs.delete(leg);
      const index = route.idlePool.indexOf(leg);
      if (index !== -1) {
        route.idlePool.splice(index, 1);
        if (route.idlePool.length === 0) route.poolEmptySince = this.clock.now();
      }
      // With no socket left, no replacement is on its way for anyone waiting.
      if (route.poolLegs.size === 0) for (const waiter of [...route.waiters]) this.refuse(waiter, "gateway-offline");
    } else if (route.streamLegs.delete(leg)) {
      this.releaseStreamSlot(route, leg.nodeId);
    }
  }

  private clearLegTimers(leg: Leg): void {
    for (const timer of [leg.heartbeatTimer, leg.deadlineTimer, leg.silenceTimer, leg.openTimer]) {
      if (timer !== undefined) this.clock.clearTimeout(timer);
    }
    leg.heartbeatTimer = undefined;
    leg.deadlineTimer = undefined;
    leg.silenceTimer = undefined;
    leg.openTimer = undefined;
  }

  private scheduleHeartbeat(leg: Leg): void {
    leg.heartbeatTimer = this.clock.setTimeout(() => this.sendHeartbeat(leg), leg.route.timings.heartbeatIntervalMilliseconds);
  }

  /**
   * The pong proves the hop to whatever answers it, which behind Cloudflare can be the edge; only the
   * peer itself can echo the heartbeat nonce, so both are required.
   */
  private sendHeartbeat(leg: Leg): void {
    if (leg.state === "closed") return;
    leg.nextNonce += 1;
    const nonce = String(leg.nextNonce);
    try {
      leg.socket.ping();
    } catch {
      return this.closeStream(leg, "heartbeat-missed");
    }
    leg.awaitingPong = true;
    leg.awaitingNonce = nonce;
    if (!this.sendControl(leg, { type: "heartbeat", nonce })) return this.closeStream(leg, "heartbeat-missed");
    if (leg.route.silenceBoundMilliseconds === undefined) {
      leg.deadlineTimer = this.clock.setTimeout(() => this.checkHeartbeat(leg), leg.route.timings.heartbeatTimeoutMilliseconds);
    }
    this.scheduleHeartbeat(leg);
  }

  /** Only the peer can echo a nonce, so an acknowledgement newer than the last one restarts the silence deadline. */
  private proveLive(leg: Leg, nonce: string): void {
    const acked = Number(nonce);
    // The echoed text must be the decimal nonce that was sent: 0x1, 01 and 1e0 are not acknowledgements of 1.
    if (String(acked) !== nonce || acked <= leg.ackedNonce || acked > leg.nextNonce) return;
    leg.ackedNonce = acked;
    if (acked === leg.nextNonce) leg.awaitingNonce = undefined;
    this.armSilence(leg);
  }

  private armSilence(leg: Leg): void {
    const bound = leg.route.silenceBoundMilliseconds;
    if (bound === undefined) return;
    if (leg.silenceTimer !== undefined) this.clock.clearTimeout(leg.silenceTimer);
    leg.silenceTimer = this.clock.setTimeout(() => this.closeStream(leg, "heartbeat-missed"), bound);
  }

  private checkHeartbeat(leg: Leg): void {
    leg.deadlineTimer = undefined;
    if (leg.state === "closed" || !heartbeatMissed(leg, MODEL_HEARTBEAT_POLICY)) return;
    this.closeStream(leg, "heartbeat-missed");
  }

  private sendControl(leg: Leg, frame: ControlFrame | OpenFrame): boolean {
    try {
      leg.socket.send(encodeControlFrame(frame));
      return true;
    } catch {
      return false;
    }
  }

  /** Every live leg and every waiting stream is checked against the latest credential state. */
  private sweep(): void {
    for (const route of this.routes()) this.sweepRoute(route);
  }

  private sweepRoute(route: Route): void {
    for (const pendingStream of [...route.pending]) {
      const standing = this.authority.standing(pendingStream.nodeId, pendingStream.credentialGeneration);
      if (standing !== "admitted") this.refuse(pendingStream, standing === "stale" ? "state-stale" : "revoked");
    }
    for (const leg of [...route.poolLegs, ...route.streamLegs]) {
      if (leg.state === "closed") continue;
      const standing = this.authority.standing(leg.nodeId, leg.credentialGeneration);
      if (standing !== "admitted") this.closeStream(leg, standing === "stale" ? "state-stale" : "revoked");
    }
  }
}

function unwatchClient(pendingStream: PendingStream): void {
  pendingStream.socket.off("close", pendingStream.onSocketClose);
  pendingStream.socket.off("end", pendingStream.onSocketClose);
}

function newRoute(fields: Omit<Route, "idlePool" | "poolLegs" | "streamLegs" | "pending" | "waiters" | "streamsByNode">): Route {
  return { ...fields, idlePool: [], poolLegs: new Set(), streamLegs: new Set(), pending: new Set(), waiters: [], streamsByNode: new Map() };
}

function routeCounts(route: Route): ModelRelayCounts {
  const legs = [...route.poolLegs, ...route.streamLegs];
  return {
    idlePool: route.idlePool.length,
    poolLegs: route.poolLegs.size,
    pendingStreams: route.pending.size,
    pairedStreams: route.streamLegs.size,
    pausedLegs: legs.filter((leg) => leg.pausedForPeer).length,
    awaitingHeartbeat: legs.filter((leg) => leg.awaitingPong || leg.awaitingNonce !== undefined).length,
  };
}

