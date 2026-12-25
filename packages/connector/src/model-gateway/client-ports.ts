import { once } from "node:events";
import { createServer, type LookupFunction, type Server, type Socket } from "node:net";
import type { IncomingMessage } from "node:http";
import type { WebSocket } from "ws";
import type { ModelBalancerId } from "@cairn/contract/config";
import {
  DEFAULT_RELAY_TIMINGS, MODEL_RELAY_BALANCER_PARAMETER, MODEL_RELAY_REFUSALS, MODEL_RELAY_REVIEW_STREAM_PATH,
  MODEL_RELAY_STREAM_PATH, refusalOf, refusalResponse, type RelayClock,
} from "@cairn/model-relay";
import { bridgeRelayLeg, describeRefusal, RelayDialLog, relayWebSocket, resetConnection, terminateRelaySockets, watchHeartbeats, type BridgeState, type RelayRefusal } from "./bridge.ts";

export type ClientPortsOptions = Readonly<{
  relayUrl: string;
  secret: string;
  /** The loopback port each balancer is served on; only these ids are listened for. */
  ports: Readonly<Partial<Record<ModelBalancerId, number>>>;
  reviewListenPort?: number;
  clock: RelayClock;
  onRefusal?: (balancer: ModelBalancerId, refusal: RelayRefusal) => void;
  /** Receives a line for the first failed stream dial in a series and for the open that ends it. */
  onDiagnostic?: (message: string) => void;
  /** Resolves the relay hostname in place of the system resolver, so a test runs without DNS. */
  lookup?: LookupFunction;
}>;

/**
 * A fleet machine's side: one loopback listener per balancer, and one relay stream per accepted
 * connection. The connection stays paused until the relay pairs it or refuses a review request.
 * A validated review refusal is an HTTP response. Other failed dials reset the connection.
 */
export class GatewayClientPorts {
  private readonly options: ClientPortsOptions;
  private readonly servers: Server[] = [];
  private readonly connections = new Set<Socket>();
  private readonly relaySockets = new Set<WebSocket>();
  private readonly bridges = new Set<BridgeState>();
  private readonly dialLog: RelayDialLog;

  public constructor(options: ClientPortsOptions) {
    this.options = options;
    this.dialLog = new RelayDialLog(options.relayUrl, options.onDiagnostic, options.reviewListenPort !== undefined);
  }

  public async start(signal?: AbortSignal): Promise<Partial<Record<ModelBalancerId | "review", number>>> {
    const boundPorts: Partial<Record<ModelBalancerId | "review", number>> = {};
    const reviewPort = this.options.reviewListenPort;
    const ports: [ModelBalancerId | undefined, number][] = reviewPort === undefined
      ? Object.entries(this.options.ports) as [ModelBalancerId, number][] : [[undefined, reviewPort]];
    for (const [balancer, port] of ports) {
      signal?.throwIfAborted();
      const server = createServer({ allowHalfOpen: true, pauseOnConnect: true }, (connection) => this.accept(balancer, connection));
      this.servers.push(server);
      server.listen(port, "127.0.0.1");
      await once(server, "listening");
      signal?.throwIfAborted();
      const address = server.address();
      if (address === null || typeof address === "string") throw new Error("Gateway client listener has no TCP address");
      boundPorts[balancer ?? "review"] = address.port;
    }
    return boundPorts;
  }

  /** Paired streams, how many have stopped reading their agent, and the bytes they hold. */
  public counts(): Readonly<{ paired: number; connectionsPaused: number; heldBytes: number }> {
    return bridgeCounts(this.bridges);
  }

  public async stop(): Promise<void> {
    for (const connection of this.connections) resetConnection(connection);
    await Promise.all([
      terminateRelaySockets(this.relaySockets),
      ...this.servers.map((server) => new Promise<void>((resolve) => server.close(() => resolve()))),
    ]);
  }

  private accept(balancer: ModelBalancerId | undefined, connection: Socket): void {
    this.connections.add(connection);
    connection.once("close", () => this.connections.delete(connection));
    connection.on("error", () => undefined);
    const url = new URL(balancer === undefined ? MODEL_RELAY_REVIEW_STREAM_PATH : MODEL_RELAY_STREAM_PATH, this.options.relayUrl);
    if (balancer !== undefined) url.searchParams.set(MODEL_RELAY_BALANCER_PARAMETER, balancer);
    const socket = relayWebSocket(url, this.options.secret, this.options.clock, this.options.lookup);
    this.relaySockets.add(socket);
    socket.once("close", () => this.relaySockets.delete(socket));
    this.dialLog.watch(socket, balancer === undefined ? "stream" : `${balancer} stream`);
    let paired = false;
    const abandon = (): void => {
      if (!paired) socket.terminate();
    };
    connection.once("close", abandon);
    socket.once("unexpected-response", (_request, response: IncomingMessage) => {
      const refusal = refusalOf(response);
      if (balancer !== undefined) {
        this.options.onRefusal?.(balancer, refusal);
      } else {
        this.options.onDiagnostic?.(`yo adapter: stream refused: ${describeRefusal(refusal)}`);
        if (!connection.destroyed && refusal.reason !== "unreadable" && refusal.status === MODEL_RELAY_REFUSALS[refusal.reason]) {
          const { clock } = this.options;
          const closeTimer = clock.setTimeout(() => connection.destroy(), DEFAULT_RELAY_TIMINGS.closeGraceMilliseconds);
          connection.once("close", () => clock.clearTimeout(closeTimer));
          // Drain the request after sending the refusal so an in-flight body cannot reset the reply.
          connection.resume();
          connection.end(refusalResponse(refusal.reason));
        }
      }
      response.resume();
      socket.terminate();
    });
    socket.once("close", () => {
      if (!paired && !connection.destroyed && !connection.writableEnded) resetConnection(connection);
    });
    socket.once("open", () => {
      if (connection.destroyed) return socket.terminate();
      paired = true;
      connection.off("close", abandon);
      watchHeartbeats(socket, this.options.clock);
      const bridge = bridgeRelayLeg(socket, connection);
      this.bridges.add(bridge);
      socket.once("close", () => this.bridges.delete(bridge));
      connection.resume();
    });
  }
}

export function bridgeCounts(bridges: ReadonlySet<BridgeState>): Readonly<{ paired: number; connectionsPaused: number; heldBytes: number }> {
  let connectionsPaused = 0;
  let heldBytes = 0;
  for (const bridge of bridges) {
    if (bridge.connectionPaused()) connectionsPaused += 1;
    heldBytes += bridge.heldBytes();
  }
  return { paired: bridges.size, connectionsPaused, heldBytes };
}
