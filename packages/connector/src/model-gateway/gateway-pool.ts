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
/** A dial without an answer by then stops counting toward the target so a replacement starts before the relay's 2 s wait expires. */
export const POOL_DIAL_GRACE_MILLISECONDS = 1_000;

/** Caps idle plus in-flight dials from the pool target so a dead relay is hedged without flooding it. */
export function poolDialLimit(target: number): number {
  return target * 2;
}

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
  private readonly dialing = new Set<WebSocket>();
  private readonly slowDials = new Set<WebSocket>();
  private readonly dialTimers = new Map<WebSocket, unknown>();
  private readonly serving = new Set<WebSocket>();
  private readonly bridges = new Set<BridgeState>();
  private target: number;
  private readonly filters = new Map<ModelBalancerId, Promise<LaneIngress>>();
  private redialTimer: unknown;
  private redialDelay = POOL_REDIAL_INITIAL_MILLISECONDS;
  private heldBackDials = 0;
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
    return { idle: this.idle.size, dialing: this.dialing.size, serving: this.serving.size, relayPaused, heldBytes: bridgeCounts(this.bridges).heldBytes };
  }

  public async stop(): Promise<void> {
    this.stopped = true;
    this.clearRedialTimer();
    for (const timer of this.dialTimers.values()) this.options.clock.clearTimeout(timer);
    this.dialTimers.clear();
    this.slowDials.clear();
    await terminateRelaySockets([...this.idle, ...this.dialing, ...this.serving]);
    for (const [balancer, opening] of this.filters) (await opening.catch((error: unknown) => { this.reportFilter(balancer, error); }))?.close();
  }

  private missingConnections(): number {
    return this.target - this.idle.size - (this.dialing.size - this.slowDials.size);
  }

  private clearRedialTimer(): void {
    if (this.redialTimer !== undefined) {
      this.options.clock.clearTimeout(this.redialTimer);
      this.redialTimer = undefined;
    }
    this.heldBackDials = 0;
  }

  private finishDial(socket: WebSocket): boolean {
    const timer = this.dialTimers.get(socket);
    if (timer !== undefined) {
      this.options.clock.clearTimeout(timer);
      this.dialTimers.delete(socket);
    }
    this.slowDials.delete(socket);
    return this.dialing.delete(socket);
  }

  private replenish(): void {
    if (this.stopped) return;
    const dialRoom = poolDialLimit(this.target) - this.idle.size - this.dialing.size;
    // Failed dials hold back only their own slots, so slow-dial replacements and serving refills go ahead at once.
    const missing = Math.min(this.missingConnections() - this.heldBackDials, dialRoom);
    for (let dialed = 0; dialed < missing; dialed += 1) this.openPoolSocket();
  }

  private scheduleRedial(): void {
    if (this.stopped || this.redialTimer !== undefined) return;
    const delay = this.redialDelay;
    this.redialDelay = Math.min(delay * 2, POOL_REDIAL_MAX_MILLISECONDS);
    this.redialTimer = this.options.clock.setTimeout(() => {
      this.redialTimer = undefined;
      this.heldBackDials = 0;
      this.replenish();
    }, delay);
  }

  private openPoolSocket(): void {
    const review = this.options.reviewAdapterPort !== undefined;
    const url = new URL(review ? MODEL_RELAY_REVIEW_POOL_PATH : MODEL_RELAY_POOL_PATH, this.options.relayUrl);
    // The review route takes no query, so only model pools ask the relay to tag their frames.
    if (!review) url.searchParams.set(MODEL_RELAY_CONNECTION_IDS_PARAMETER, "1");
    const socket = relayWebSocket(url, this.options.secret, this.options.clock, this.options.lookup);
    this.dialing.add(socket);
    const slowTimer = this.options.clock.setTimeout(() => {
      this.dialTimers.delete(socket);
      if (this.stopped || !this.dialing.has(socket)) return;
      this.slowDials.add(socket);
      this.replenish();
    }, POOL_DIAL_GRACE_MILLISECONDS);
    this.dialTimers.set(socket, slowTimer);
    this.dialLog.watch(socket, "pool");
    socket.once("unexpected-response", (_request, response: IncomingMessage) => {
      this.options.onRefusal?.(refusalOf(response));
      response.resume();
      socket.terminate();
    });
    socket.once("open", () => {
      this.finishDial(socket);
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
      if (failedDial) {
        if (this.missingConnections() > 0) {
          this.heldBackDials = Math.min(this.heldBackDials + 1, this.target);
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
