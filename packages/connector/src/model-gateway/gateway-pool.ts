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

type DialState = {
  timer: unknown;
  slow: boolean;
  replaced: boolean;
  noHedge: boolean;
  readonly slot: number;
  readonly openedAtStart: number;
};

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
  private readonly dials = new Map<WebSocket, DialState>();
  private readonly heldSlots = new Set<number>();
  private nextSlotId = 0;
  private openedCount = 0;
  private readonly serving = new Set<WebSocket>();
  private readonly bridges = new Set<BridgeState>();
  private target: number;
  private readonly filters = new Map<ModelBalancerId, Promise<LaneIngress>>();
  private redialTimer: unknown;
  private redialDelay = POOL_REDIAL_INITIAL_MILLISECONDS;
  private stopped = false;

  public constructor(options: GatewayStreamPoolOptions) {
    this.options = options;
    this.dial = options.dial ?? dialLoopback;
    this.dialLog = new RelayDialLog(options.relayUrl, options.onDiagnostic, options.reviewAdapterPort !== undefined);
    this.target = options.initialTarget ?? 1;
  }

  public start(): void {
    this.replenish();
  }

  public counts(): Readonly<{ idle: number; dialing: number; serving: number; relayPaused: number; heldBytes: number }> {
    let relayPaused = 0;
    for (const bridge of this.bridges) if (bridge.relayPaused()) relayPaused += 1;
    return { idle: this.idle.size, dialing: this.dials.size, serving: this.serving.size, relayPaused, heldBytes: bridgeCounts(this.bridges).heldBytes };
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.clearRedialTimer();
    for (const state of this.dials.values()) {
      if (state.timer !== undefined) {
        this.options.clock.clearTimeout(state.timer);
        state.timer = undefined;
      }
    }
    await terminateRelaySockets([...this.idle, ...this.dials.keys(), ...this.serving]);
    this.dials.clear();
    for (const [balancer, opening] of this.filters) (await opening.catch((error: unknown) => { this.reportFilter(balancer, error); }))?.close();
  }

  private clearRedialTimer(): void {
    if (this.redialTimer !== undefined) {
      this.options.clock.clearTimeout(this.redialTimer);
      this.redialTimer = undefined;
    }
    this.heldSlots.clear();
  }

  private finishDial(socket: WebSocket): DialState | undefined {
    const state = this.dials.get(socket);
    if (state === undefined) return undefined;
    if (state.timer !== undefined) {
      this.options.clock.clearTimeout(state.timer);
      state.timer = undefined;
    }
    this.dials.delete(socket);
    return state;
  }

  private replenish(): void {
    if (this.stopped) return;
    const dialRoom = poolDialLimit(this.target) - this.idle.size - this.dials.size;
    if (dialRoom <= 0 || this.idle.size >= this.target) return;
    const inFlightSlots = new Set<number>();
    const hedgeable: DialState[] = [];
    for (const state of this.dials.values()) {
      const leftover = state.slow && state.replaced && this.openedCount > state.openedAtStart;
      if (!leftover) inFlightSlots.add(state.slot);
      if (state.slow && !state.replaced && !state.noHedge) hedgeable.push(state);
    }
    // Count each slot once: either in flight or held back, never both.
    const unfilled = this.target - this.idle.size;
    const heldBack = Math.min(this.heldSlots.size, Math.max(0, unfilled - inFlightSlots.size));
    let budget = dialRoom;
    for (let dialed = Math.max(0, unfilled - inFlightSlots.size - heldBack); dialed > 0 && budget > 0; dialed -= 1) {
      this.openPoolSocket(this.nextSlotId += 1);
      budget -= 1;
    }
    for (const slowState of hedgeable) {
      if (budget <= 0) break;
      slowState.replaced = true;
      this.openPoolSocket(slowState.slot);
      budget -= 1;
    }
  }

  private scheduleRedial(): void {
    if (this.stopped || this.redialTimer !== undefined) return;
    const delay = this.redialDelay;
    this.redialDelay = Math.min(delay * 2, POOL_REDIAL_MAX_MILLISECONDS);
    this.redialTimer = this.options.clock.setTimeout(() => {
      this.redialTimer = undefined;
      this.heldSlots.clear();
      this.replenish();
    }, delay);
  }

  private openPoolSocket(slot: number): void {
    const review = this.options.reviewAdapterPort !== undefined;
    const url = new URL(review ? MODEL_RELAY_REVIEW_POOL_PATH : MODEL_RELAY_POOL_PATH, this.options.relayUrl);
    // The review route takes no query, so only model pools ask the relay to tag their frames.
    if (!review) url.searchParams.set(MODEL_RELAY_CONNECTION_IDS_PARAMETER, "1");
    const socket = relayWebSocket(url, this.options.secret, this.options.clock, this.options.lookup);
    const state: DialState = { timer: undefined, slow: false, replaced: false, noHedge: false, slot, openedAtStart: this.openedCount };
    this.dials.set(socket, state);
    state.timer = this.options.clock.setTimeout(() => {
      state.timer = undefined;
      if (this.stopped || !this.dials.has(socket)) return;
      state.slow = true;
      this.replenish();
    }, POOL_DIAL_GRACE_MILLISECONDS);
    this.dialLog.watch(socket, "pool");
    socket.once("unexpected-response", (_request, response: IncomingMessage) => {
      this.options.onRefusal?.(refusalOf(response));
      response.resume();
      socket.terminate();
    });
    socket.once("open", () => {
      this.finishDial(socket);
      this.openedCount += 1;
      this.idle.add(socket);
      this.redialDelay = POOL_REDIAL_INITIAL_MILLISECONDS;
      this.clearRedialTimer();
      watchHeartbeats(socket, this.options.clock);
      this.replenish();
    });
    socket.on("close", () => {
      const failedDial = this.finishDial(socket);
      this.idle.delete(socket);
      this.serving.delete(socket);
      if (failedDial !== undefined) {
        const peers = [...this.dials.values()].filter((other) => other.slot === failedDial.slot);
        if (peers.length > 0) {
          for (const peer of peers) peer.noHedge = true;
          return;
        }
        const unfilled = this.target - this.idle.size;
        const openedSinceStart = this.openedCount > failedDial.openedAtStart;
        if (unfilled > 0 && !(failedDial.replaced && openedSinceStart)) {
          this.heldSlots.add(failedDial.slot);
          this.scheduleRedial();
        }
      } else {
        this.replenish();
      }
    });
    const parse: (text: string) => ControlFrame | ReviewControlFrame | undefined = review ? parseReviewControlFrame : parseControlFrame;
    socket.on("message", (data: RawData, isBinary: boolean) => {
      if (!this.idle.has(socket)) return;
      // An idle socket carries no bytes, so anything but a known frame is a broken relay.
      const frame = isBinary ? undefined : parse(toBuffer(data).toString("utf8"));
      if (frame === undefined) return socket.terminate();
      if (frame.type === "welcome" && frame.poolTarget !== this.target) {
        this.target = frame.poolTarget;
        this.replenish();
      } else if (frame.type === "open") {
        this.idle.delete(socket);
        this.serving.add(socket);
        this.replenish();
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
