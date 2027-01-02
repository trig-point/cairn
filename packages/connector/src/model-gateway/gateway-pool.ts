import { connect, type LookupFunction, type Socket } from "node:net";
import type { IncomingMessage } from "node:http";
import { WebSocket, type RawData } from "ws";
import type { ModelBalancerId } from "@cairn/contract/config";
import { DEFAULT_RELAY_TIMINGS, MODEL_RELAY_CONNECTION_IDS_PARAMETER, MODEL_RELAY_POOL_PATH, MODEL_RELAY_REVIEW_POOL_PATH, parseControlFrame, parseReviewControlFrame, refusalOf, sendControl, toBuffer, type ControlFrame, type ModelOpenFrame, type PoolConnectionIds, type RelayClock, type ReviewControlFrame } from "@cairn/model-relay";
import { bridgeRelayLeg, RelayDialLog, relayWebSocket, terminateRelaySockets, watchHeartbeats, type BridgeState, type RelayRefusal } from "./bridge.ts";
import { openLaneIngress, type LaneIngress } from "./lane-ingress.ts";
import { probeBalancerPort } from "./probe.ts";
import { bridgeCounts } from "./client-ports.ts";

/** First redial delay after a refused or failed pool dial; it doubles up to the ceiling. */
export const POOL_REDIAL_INITIAL_MILLISECONDS = 1_000;
const POOL_REDIAL_MAX_MILLISECONDS = 30_000;
/** A dial without an answer by then stops counting toward the target so a replacement starts before the relay's wait expires. */
const POOL_DIAL_GRACE_MILLISECONDS = DEFAULT_RELAY_TIMINGS.poolWaitMilliseconds / 2;

/** Caps idle plus in-flight dials from the pool target so a dead relay is hedged without flooding it. */
function poolDialLimit(target: number): number {
  return target * 2;
}

type DialAttempt = Readonly<{ socket: WebSocket; startedAt: number }>;
type PoolSlot = { readonly attempts: DialAttempt[]; nextDialAt: number };
type PoolSlotsSnapshot = Readonly<{ idle: number; dialing: number; target: number; hasTimer: boolean; now: number; unassigned: readonly number[]; slots: readonly Readonly<{ attempts: readonly number[]; nextDialAt: number }>[] }>;

/**
 * The balancer probe behind an open settles at three quarters of the relay's open deadline, so a
 * refusal has the last quarter to cross the relay before it drops this leg as stale and retries.
 */
export const POOL_BALANCER_PROBE_MILLISECONDS = DEFAULT_RELAY_TIMINGS.openDeadlineMilliseconds * 3 / 4;

export type BalancerDial = (port: number) => Socket;

export type GatewayStreamPoolOptions = Readonly<{
  relayUrl: string;
  secret: string;
  /** The fixed loopback port per balancer from trusted config; an open naming any other id is refused. */
  ports: Readonly<Partial<Record<ModelBalancerId, number>>>;
  reviewAdapterPort?: number;
  clock: RelayClock;
  /** Idle sockets to hold until the relay's welcome names its own target. */
  initialTarget?: number;
  onRefusal?: (refusal: RelayRefusal) => void;
  /** Takes the relay's opens and refuses each one, so a move can check the relay before this machine serves. */
  refuseStreams?: boolean;
  /** Receives a line for the first failed dial in a series and for the open that ends it. */
  onDiagnostic?: (message: string) => void;
  dial?: BalancerDial;
  /** Resolves the relay hostname in place of the system resolver, so a test runs without DNS. */
  lookup?: LookupFunction;
}>;

function isModelOpen(frame: ControlFrame | ReviewControlFrame): frame is ModelOpenFrame {
  return frame.type === "open" && "balancer" in frame;
}

const dialLoopback: BalancerDial = (port) => connect({ host: "127.0.0.1", port, allowHalfOpen: true });

/**
 * The gateway machine's side: keeps the relay's target of idle sockets open, replenishing in
 * parallel as each is consumed, and serves each open by connecting to the balancer's loopback port
 * before it answers `ready`, so no byte flows toward a balancer that is not there. A Gemini or
 * Claude stream ends at a filter in front of that port: one balancer serves its management there, the other tunnels to it.
 */
export class GatewayStreamPool {
  private readonly options: GatewayStreamPoolOptions;
  private readonly dial: BalancerDial;
  private readonly dialLog: RelayDialLog;
  private readonly idle = new Set<WebSocket>();
  private readonly dialing = new Map<WebSocket, number>();
  private readonly slotBySocket = new Map<WebSocket, PoolSlot>();
  private readonly slots: PoolSlot[] = [];
  private readonly serving = new Set<WebSocket>();
  private readonly bridges = new Set<BridgeState>();
  private target: number;
  private readonly filters = new Map<ModelBalancerId, Promise<LaneIngress>>();
  private settleTimer: unknown;
  private redialDelay = POOL_REDIAL_INITIAL_MILLISECONDS;
  private stopped = false;

  public constructor(options: GatewayStreamPoolOptions) {
    this.options = options;
    this.dial = options.dial ?? dialLoopback;
    this.dialLog = new RelayDialLog(options.relayUrl, options.onDiagnostic, options.reviewAdapterPort !== undefined);
    this.target = options.initialTarget ?? 1;
  }

  public start(): void {
    this.settle();
  }

  public counts(): Readonly<{ idle: number; dialing: number; serving: number; relayPaused: number; heldBytes: number }> {
    let relayPaused = 0;
    for (const bridge of this.bridges) if (bridge.relayPaused()) relayPaused += 1;
    return { idle: this.idle.size, dialing: this.dialing.size, serving: this.serving.size, relayPaused, heldBytes: bridgeCounts(this.bridges).heldBytes };
  }

  /** Read-only view of open slots for invariant checks. */
  public slotsSnapshot(): PoolSlotsSnapshot {
    const unassigned = [...this.dialing].filter(([socket]) => !this.slotBySocket.has(socket)).map(([, startedAt]) => startedAt);
    const slots = this.slots.map((slot) => ({ attempts: slot.attempts.map((attempt) => attempt.startedAt), nextDialAt: slot.nextDialAt }));
    return { idle: this.idle.size, dialing: this.dialing.size, target: this.target, hasTimer: this.settleTimer !== undefined, now: this.options.clock.now(), unassigned, slots };
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.clearSettleTimer();
    for (const slot of this.slots) this.detachSlot(slot);
    this.slots.length = 0;
    await terminateRelaySockets([...this.idle, ...this.dialing.keys(), ...this.serving]);
    for (const [balancer, opening] of this.filters) (await opening.catch((error: unknown) => { this.reportFilter(balancer, error); }))?.close();
  }

  private clearSettleTimer(): void {
    if (this.settleTimer !== undefined) {
      this.options.clock.clearTimeout(this.settleTimer);
      this.settleTimer = undefined;
    }
  }

  private detachSlot(slot: PoolSlot): void {
    for (const attempt of slot.attempts) this.slotBySocket.delete(attempt.socket);
    slot.attempts.length = 0;
  }

  private removeAttempt(slot: PoolSlot, socket: WebSocket): void {
    const index = slot.attempts.findIndex((attempt) => attempt.socket === socket);
    if (index !== -1) slot.attempts.splice(index, 1);
  }

  private nextSettleTime(now: number): number {
    let nextWakeAt = Number.POSITIVE_INFINITY;
    for (const slot of this.slots) {
      const first = slot.attempts[0];
      const eligibleAt = slot.attempts.length === 0 ? slot.nextDialAt
        : slot.attempts.length === 1 && first !== undefined ? Math.max(slot.nextDialAt, first.startedAt + POOL_DIAL_GRACE_MILLISECONDS)
        : Number.POSITIVE_INFINITY;
      if (eligibleAt > now) nextWakeAt = Math.min(nextWakeAt, eligibleAt);
    }
    return nextWakeAt;
  }

  private takeYoungestUnassigned(maxAge?: number, now = 0): DialAttempt | undefined {
    let youngest: DialAttempt | undefined;
    for (const [socket, startedAt] of this.dialing) {
      if (this.slotBySocket.has(socket)) continue;
      if (maxAge !== undefined && now - startedAt >= maxAge) continue;
      if (youngest === undefined || startedAt >= youngest.startedAt) youngest = { socket, startedAt };
    }
    return youngest;
  }

  private fillSlot(slot: PoolSlot, now: number, dialRoom: number, maxAge?: number): boolean {
    const adopted = this.takeYoungestUnassigned(maxAge, now);
    if (adopted !== undefined) {
      this.slotBySocket.set(adopted.socket, slot);
      slot.attempts.push(adopted);
      return false;
    }
    if (dialRoom <= 0) return false;
    this.openPoolSocket(slot, now);
    return true;
  }

  private slotCanDial(slot: PoolSlot, now: number, wantCount: number): boolean {
    if (slot.attempts.length !== wantCount || now < slot.nextDialAt) return false;
    const first = slot.attempts[0];
    return wantCount === 0 || (first !== undefined && now >= first.startedAt + POOL_DIAL_GRACE_MILLISECONDS);
  }

  // Every event converges here: this is the only place that opens a dial or arms the timer.
  private settle(): void {
    if (this.stopped) return;
    this.clearSettleTimer();
    const needed = Math.max(0, this.target - this.idle.size);
    while (this.slots.length > needed) {
      const extra = this.slots.pop();
      if (extra !== undefined) this.detachSlot(extra);
    }
    while (this.slots.length < needed) this.slots.push({ attempts: [], nextDialAt: 0 });
    const now = this.options.clock.now();
    let dialRoom = poolDialLimit(this.target) - this.idle.size - this.dialing.size;
    // Empty slots adopt any unassigned dial; second dials adopt only one younger than grace.
    for (const wantCount of [0, 1]) {
      const maxAge = wantCount === 0 ? undefined : POOL_DIAL_GRACE_MILLISECONDS;
      for (const slot of this.slots) {
        if (this.slotCanDial(slot, now, wantCount) && this.fillSlot(slot, now, dialRoom, maxAge)) dialRoom -= 1;
      }
    }
    const nextWakeAt = this.nextSettleTime(now);
    if (Number.isFinite(nextWakeAt)) {
      this.settleTimer = this.options.clock.setTimeout(() => {
        this.settleTimer = undefined;
        this.settle();
      }, nextWakeAt - now);
    }
  }

  private openPoolSocket(slot: PoolSlot, startedAt: number): void {
    const review = this.options.reviewAdapterPort !== undefined;
    const url = new URL(review ? MODEL_RELAY_REVIEW_POOL_PATH : MODEL_RELAY_POOL_PATH, this.options.relayUrl);
    // The review route takes no query, so only model pools ask the relay to tag their frames.
    if (!review) url.searchParams.set(MODEL_RELAY_CONNECTION_IDS_PARAMETER, "1");
    const socket = relayWebSocket(url, this.options.secret, this.options.clock, this.options.lookup);
    this.dialing.set(socket, startedAt);
    this.slotBySocket.set(socket, slot);
    slot.attempts.push({ socket, startedAt });
    this.dialLog.watch(socket, "pool");
    socket.once("unexpected-response", (_request, response: IncomingMessage) => {
      this.options.onRefusal?.(refusalOf(response));
      response.resume();
      socket.terminate();
    });
    socket.once("open", () => {
      this.dialing.delete(socket);
      const owningSlot = this.slotBySocket.get(socket);
      this.slotBySocket.delete(socket);
      if (owningSlot !== undefined) {
        this.removeAttempt(owningSlot, socket);
        const slotIndex = this.slots.indexOf(owningSlot);
        if (slotIndex !== -1) this.slots.splice(slotIndex, 1);
        this.detachSlot(owningSlot);
      }
      this.idle.add(socket);
      this.redialDelay = POOL_REDIAL_INITIAL_MILLISECONDS;
      for (const remaining of this.slots) remaining.nextDialAt = 0;
      watchHeartbeats(socket, this.options.clock);
      this.settle();
    });
    socket.on("close", () => {
      const wasDialing = this.dialing.delete(socket);
      const owningSlot = this.slotBySocket.get(socket);
      this.slotBySocket.delete(socket);
      this.idle.delete(socket);
      this.serving.delete(socket);
      if (wasDialing && owningSlot !== undefined) {
        this.removeAttempt(owningSlot, socket);
        const now = this.options.clock.now();
        if (this.slots.includes(owningSlot) && owningSlot.nextDialAt <= now) {
          owningSlot.nextDialAt = now + this.redialDelay;
          this.redialDelay = Math.min(this.redialDelay * 2, POOL_REDIAL_MAX_MILLISECONDS);
        }
      }
      this.settle();
    });
    const parse: (text: string) => ControlFrame | ReviewControlFrame | undefined = review ? parseReviewControlFrame : parseControlFrame;
    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (!this.idle.has(socket)) return;
      // An idle socket carries no bytes, so anything but a known frame is a broken relay.
      const frame = isBinary ? undefined : parse(toBuffer(data).toString("utf8"));
      if (frame === undefined) return socket.terminate();
      if (frame.type === "welcome" && frame.poolTarget !== this.target) {
        this.target = frame.poolTarget;
        this.settle();
      } else if (frame.type === "open") {
        this.idle.delete(socket);
        this.serving.add(socket);
        this.settle();
        if (!isModelOpen(frame)) return this.serve(socket, this.options.reviewAdapterPort);
        const { balancer, streamId, balancerConnectionId } = frame;
        this.admit(socket, balancer, streamId === undefined ? undefined : { streamId, balancerConnectionId });
      }
    });
  }

  /** Sends "ready" only once the balancer itself answers, so a forward that accepts TCP for a dead balancer is refused. */
  private admit(socket: WebSocket, balancer: ModelBalancerId, tagged?: PoolConnectionIds): void {
    const port = this.options.ports[balancer];
    if (this.options.refuseStreams === true) {
      sendControl(socket, { type: "refused", reason: "balancer-unreachable" });
      socket.close(1000, "refused");
      return;
    }
    if (port === undefined) return this.serve(socket, port);
    void probeBalancerPort(balancer, port, this.options.clock, POOL_BALANCER_PROBE_MILLISECONDS).then(async (reach) => {
      const target = reach.reachable ? await this.filteredPort(balancer, port) : undefined;
      if (socket.readyState !== WebSocket.OPEN) return;
      if (reach.reachable && target !== undefined) return this.serve(socket, target, tagged);
      sendControl(socket, { type: "refused", reason: "balancer-unreachable" });
      socket.close(1000, "refused");
    });
  }

  /** One filter for all streams of a balancer; undefined when it cannot listen, so the stream is refused rather than sent on unfiltered. */
  private async filteredPort(balancer: ModelBalancerId, port: number): Promise<number | undefined> {
    if (balancer === "codex") return port;
    if (this.stopped) return undefined;
    const opening = this.filters.get(balancer) ?? openLaneIngress({ protocol: `${balancer}-relay`, upstreamPort: port, readKey: () => undefined });
    this.filters.set(balancer, opening);
    try { return (await opening).port; }
    catch (error) {
      this.filters.delete(balancer);
      this.reportFilter(balancer, error);
      return undefined;
    }
  }

  private reportFilter(balancer: ModelBalancerId, error: unknown): void {
    this.options.onDiagnostic?.(`model gateway: the ${balancer} filter could not listen (${error instanceof Error ? error.message : String(error)})`);
  }

  private serve(socket: WebSocket, port: number | undefined, tagged?: PoolConnectionIds): void {
    if (port === undefined) {
      sendControl(socket, { type: "refused", reason: "unknown-balancer" });
      socket.close(1000, "refused");
      return;
    }
    const connection = this.dial(port);
    let connected = false;
    const dropUnpaired = (): void => {
      if (!connected) connection.destroy();
    };
    socket.once("close", dropUnpaired);
    connection.on("error", () => {
      if (connected) return;
      sendControl(socket, { type: "refused", reason: "balancer-unreachable" });
      socket.close(1000, "refused");
    });
    connection.once("connect", () => {
      connected = true;
      socket.off("close", dropUnpaired);
      if (socket.readyState !== WebSocket.OPEN) {
        connection.destroy();
        return;
      }
      sendControl(socket, tagged === undefined ? { type: "ready" } : { type: "ready", ...tagged });
      const bridge = bridgeRelayLeg(socket, connection);
      this.bridges.add(bridge);
      socket.once("close", () => this.bridges.delete(bridge));
    });
  }
}
