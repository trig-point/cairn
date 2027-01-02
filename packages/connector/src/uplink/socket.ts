import { WebSocket } from "ws";
import {
  FLEET_REFUSAL_HEADER,
  SELF_REVOKE_REQUEST_HEADER,
  SELF_REVOKE_RECEIPT_HEADER,
  boundCloseReason,
  decodeSocketText,
  heartbeatAckNonce,
  parseSelfRevokeReceipt,
  serializeHeartbeat,
  type LaunchEnvironment,
  type LaunchRoutes,
  type LaneCalibrationSample,
  type FleetSettings,
  type GatewayKeyReport,
  type RoleReport,
  type GatewayHealth,
  type LaneCredentials,
  type ReviewCredentials,
  type HarnessReport,
  type MemberLaunchVersions,
  type MachineSlashCommands,
  type ReviewCapacityWireSample,
  type ProviderUsageProbe,
  type SelfRevokeReceipt,
} from "@cairn/contract/fleet";
import type { AgentCliPresence, CorpusHelperReading, CorpusPublicationSample } from "@cairn/contract";
import {
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS,
  DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS,
} from "@cairn/contract/config";

import type { MachineLoadSample, SignInPairRequest } from "@cairn/contract/fleet";

type HeartbeatFields = Readonly<{
  agentCliPresence?: AgentCliPresence;
  launchRoutes?: LaunchRoutes;
  launchEnvironment?: LaunchEnvironment;
  fleetSettings?: FleetSettings;
  harness?: HarnessReport;
  memberLaunchVersions?: MemberLaunchVersions;
  slashCommands?: MachineSlashCommands;
  gatewayKey?: GatewayKeyReport;
  roles?: readonly RoleReport[];
  gatewayHealth?: GatewayHealth;
  laneCredentials?: LaneCredentials;
  reviewCredentials?: ReviewCredentials;
  corpusHelper?: CorpusHelperReading;
  laneCalibration?: LaneCalibrationSample;
  machineLoad?: MachineLoadSample;
  reviewCapacityProbe?: true;
  reviewCapacity?: ReviewCapacityWireSample;
  providerUsageProbe?: ProviderUsageProbe;
  museCatalogWithdrawn?: true;
  resetAccountIds?: true;
  signInPairRequest?: SignInPairRequest;
}>;

const CLOSE_NORMAL = 1000;

/** Matches the host's default silent-connection limit (two keepalive intervals plus one timeout). */
export const DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS =
  2 * DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_INTERVAL_MILLISECONDS
  + DEFAULT_CONNECTOR_UPLINK_KEEPALIVE_TIMEOUT_MILLISECONDS;

/**
 * What a close carried. The code travels with the reason because a close reason is free-form text
 * and a revocation has to be recognised rather than pattern-matched out of prose.
 */
export type UplinkClose = Readonly<{ code: number; reason: string }>;

/**
 * An HTTP answer to a dial the sidecar refused before the WebSocket upgrade. `refusal` is the typed
 * refusal header when the sidecar sent one, and undefined when it refused without saying why.
 */
export type UplinkRefusal = Readonly<{ statusCode: number; refusal: string | undefined; revokeReceipt?: SelfRevokeReceipt }>;

export type UplinkSocket = Readonly<{
  /** Whether the transport would take a frame now. A CLOSING ws returns silently from `send`. */
  isOpen(): boolean;
  send(text: string): void;
  sendWithReceipt?(text: string): Promise<boolean>;
  close(code: number, reason: string): void;
  /** Aborts the transport without a close handshake, which is the only release a CLOSING socket has left. */
  terminate(): void;
  bufferedBytes(): number;
  onOpen(listener: () => void): void;
  onMessage(listener: (text: string) => void): void;
  onHeartbeatAck?(listener: (text: string, matched?: boolean) => void): void;
  onClose(listener: (close: UplinkClose) => void): void;
  /** A dial refused before the upgrade, which never opens and never closes. */
  onUnexpectedResponse(listener: (refusal: UplinkRefusal) => void): void;
  onError(listener: (error: Error) => void): void;
}>;

export type UplinkSocketFactory = (
  url: string,
  subprotocols: readonly string[],
  revokeRequestId?: string,
) => UplinkSocket;

/** The scheduling seam a test drives by hand, shared by the keepalive and the close backstop. */
export type UplinkTimer = Readonly<{
  setTimeout(callback: () => void, delayMilliseconds: number): unknown;
  clearTimeout(timer: unknown): void;
}>;

export type UplinkKeepaliveOptions = Readonly<{
  keepaliveIntervalMilliseconds: number;
  keepaliveTimeoutMilliseconds: number;
  /** How long a dial may stay CONNECTING before it is aborted; null disables it. Defaults to DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS. */
  dialTimeoutMilliseconds?: number | null;
  onDiagnostic: (message: string, error?: unknown) => void;
  timer?: UplinkTimer;
  /** The clock the heartbeat is stamped from. Monotonic, so a system clock step cannot skew it. */
  monotonicNowMilliseconds?: () => number;
  /** Advisory fields every heartbeat carries, read at send time. */
  heartbeatFields?: (nonce: string, sentAtMilliseconds: number) => HeartbeatFields;
  /** Read at each heartbeat; the canonical connector's latest publication sample (CAI-2069). */
  corpusPublication?: () => CorpusPublicationSample | undefined;
}>;

export class UplinkKeepaliveConfigurationError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "UplinkKeepaliveConfigurationError";
  }
}

const systemKeepaliveTimer: UplinkTimer = {
  setTimeout: (callback, delayMilliseconds) => setTimeout(callback, delayMilliseconds),
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * The protocol ping proves the hop to whatever terminates the socket, which behind Cloudflare is
 * the edge. The heartbeat is the application frame only the sidecar can answer, so the two together
 * distinguish a dead hop from a dead origin leg (CAI-1873).
 */
class WebSocketKeepalive {
  private readonly socket: WebSocket;
  private readonly options: UplinkKeepaliveOptions;
  private readonly timer: UplinkTimer;
  private readonly monotonicNowMilliseconds: () => number;
  private readonly dialTimeoutMilliseconds: number | undefined;
  private dialTimer: unknown;
  private pingTimer: unknown;
  private pongTimer: unknown;
  private echoTimer: unknown;
  private nextPingId = 0;
  private nextNonce = 0;
  private outstandingPingPayload: Buffer | undefined;
  private outstandingNonce: string | undefined;
  private heartbeatAckListener: ((text: string, matched: boolean) => void) | undefined;
  private heartbeatArmed = false;
  private running = false;

  public constructor(socket: WebSocket, options: UplinkKeepaliveOptions) {
    if (options.keepaliveTimeoutMilliseconds >= options.keepaliveIntervalMilliseconds) {
      throw new UplinkKeepaliveConfigurationError(
        "uplink keepalive timeout must be less than its interval",
      );
    }
    const dialTimeoutMilliseconds = options.dialTimeoutMilliseconds === null
      ? undefined
      : options.dialTimeoutMilliseconds ?? DEFAULT_UPLINK_DIAL_TIMEOUT_MILLISECONDS;
    if (dialTimeoutMilliseconds !== undefined && (!Number.isFinite(dialTimeoutMilliseconds) || dialTimeoutMilliseconds <= 0)) {
      throw new UplinkKeepaliveConfigurationError("uplink dial timeout must be a positive number");
    }
    this.socket = socket;
    this.options = { ...options, onDiagnostic: neverThrows(options.onDiagnostic) };
    this.timer = options.timer ?? systemKeepaliveTimer;
    this.monotonicNowMilliseconds = options.monotonicNowMilliseconds
      ?? (() => performance.now());
    this.dialTimeoutMilliseconds = dialTimeoutMilliseconds;
    socket.on("open", () => {
      this.clearDialDeadline();
      this.start();
    });
    socket.on("pong", (payload: Buffer) => this.notePong(payload));
    socket.on("close", () => this.stop());
    if (socket.readyState === socket.OPEN) {
      this.start();
    } else if (socket.readyState === socket.CONNECTING && this.dialTimeoutMilliseconds !== undefined) {
      this.dialTimer = this.timer.setTimeout(() => this.handleDialTimeout(), this.dialTimeoutMilliseconds);
    }
  }

  public clearDialDeadline(): void {
    if (this.dialTimer !== undefined) {
      this.timer.clearTimeout(this.dialTimer);
      this.dialTimer = undefined;
    }
  }

  private handleDialTimeout(): void {
    this.dialTimer = undefined;
    if (this.socket.readyState !== this.socket.CONNECTING || this.dialTimeoutMilliseconds === undefined) return;
    this.options.onDiagnostic(`uplink dial: did not open within ${this.dialTimeoutMilliseconds} ms`);
    this.terminate();
  }

  private start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.schedulePing();
  }

  private schedulePing(): void {
    this.pingTimer = this.timer.setTimeout(
      () => this.sendPing(),
      this.options.keepaliveIntervalMilliseconds,
    );
  }

  private sendPing(): void {
    this.pingTimer = undefined;
    if (!this.running || this.socket.readyState !== this.socket.OPEN) {
      return;
    }
    this.clearPongDeadline();
    this.nextPingId += 1;
    const pingPayload = Buffer.from(String(this.nextPingId), "utf8");
    try {
      this.socket.ping(pingPayload);
    } catch (error: unknown) {
      this.options.onDiagnostic("uplink keepalive: ping failed", error);
      this.terminate();
      return;
    }
    this.outstandingPingPayload = pingPayload;
    this.pongTimer = this.timer.setTimeout(
      () => this.handlePongTimeout(),
      this.options.keepaliveTimeoutMilliseconds,
    );
    this.sendHeartbeat();
    this.schedulePing();
  }

  // A field that cannot be read must not cost the heartbeat, which keeps the leg alive.
  private advisoryHeartbeatFields(nonce: string, sentAtMilliseconds: number): HeartbeatFields {
    try {
      return this.options.heartbeatFields?.(nonce, sentAtMilliseconds) ?? {};
    } catch (error: unknown) {
      this.options.onDiagnostic("uplink keepalive: heartbeat fields could not be read", error);
      return {};
    }
  }

  private sendHeartbeat(): void {
    if (!this.heartbeatArmed) {
      return;
    }
    this.clearEchoDeadline();
    this.nextNonce += 1;
    const nonce = String(this.nextNonce);
    try {
      const sentAtMilliseconds = this.monotonicNowMilliseconds();
      this.socket.send(serializeHeartbeat({
        nonce,
        sentAtMilliseconds: Math.floor(sentAtMilliseconds),
        ...this.advisoryHeartbeatFields(nonce, sentAtMilliseconds),
        corpusPublication: this.options.corpusPublication?.(),
      }));
    } catch (error: unknown) {
      this.options.onDiagnostic("uplink keepalive: heartbeat failed", error);
      this.terminate();
      return;
    }
    this.outstandingNonce = nonce;
    this.echoTimer = this.timer.setTimeout(
      () => this.handleEchoTimeout(),
      this.options.keepaliveTimeoutMilliseconds,
    );
  }

  /**
   * Armed by the owner's first frame, which on every leg is the hello. Waiting for the sidecar's
   * first answer instead would leave the window before admission covered by the protocol pong
   * alone, which is the edge's to answer, and would strand an unanswered hello (CAI-1873).
   */
  public noteOutbound(): void {
    this.heartbeatArmed = true;
  }

  /** Reports whether this frame was an echo it owns, so the owner's frame router never sees one. */
  public noteInbound(text: string): boolean {
    if (!text.includes("connector.heartbeat.ack")) {
      return false;
    }
    const nonce = heartbeatAckNonce(text);
    if (nonce === undefined) {
      return false;
    }
    if (this.echoTimer === undefined || this.outstandingNonce === undefined) {
      this.heartbeatAckListener?.(text, false);
      return true;
    }
    if (nonce !== this.outstandingNonce) {
      this.options.onDiagnostic("uplink keepalive: ignored a heartbeat echo for an earlier nonce");
      this.heartbeatAckListener?.(text, false);
      return true;
    }
    this.clearEchoDeadline();
    this.heartbeatAckListener?.(text, true);
    return true;
  }

  public onHeartbeatAck(listener: (text: string, matched: boolean) => void): void {
    this.heartbeatAckListener = listener;
  }

  private handleEchoTimeout(): void {
    this.echoTimer = undefined;
    this.outstandingNonce = undefined;
    if (!this.running) {
      return;
    }
    this.options.onDiagnostic(
      `uplink keepalive: no heartbeat echo within ${this.options.keepaliveTimeoutMilliseconds} ms`,
    );
    this.terminate();
  }

  private clearEchoDeadline(): void {
    if (this.echoTimer !== undefined) {
      this.timer.clearTimeout(this.echoTimer);
    }
    this.echoTimer = undefined;
    this.outstandingNonce = undefined;
  }

  private notePong(payload: Buffer): void {
    if (this.pongTimer === undefined || this.outstandingPingPayload === undefined) {
      return;
    }
    if (!payload.equals(this.outstandingPingPayload)) {
      this.options.onDiagnostic("uplink keepalive: ignored pong for an earlier ping");
      return;
    }
    this.clearPongDeadline();
  }

  private handlePongTimeout(): void {
    this.pongTimer = undefined;
    this.outstandingPingPayload = undefined;
    if (!this.running) {
      return;
    }
    this.options.onDiagnostic(
      `uplink keepalive: no pong within ${this.options.keepaliveTimeoutMilliseconds} ms`,
    );
    this.terminate();
  }

  private terminate(): void {
    this.stop();
    try {
      this.socket.terminate();
    } catch (error: unknown) {
      this.options.onDiagnostic("uplink keepalive: terminate failed", error);
    }
  }

  private stop(): void {
    this.running = false;
    this.clearDialDeadline();
    if (this.pingTimer !== undefined) {
      this.timer.clearTimeout(this.pingTimer);
      this.pingTimer = undefined;
    }
    if (this.pongTimer !== undefined) {
      this.timer.clearTimeout(this.pongTimer);
    }
    this.pongTimer = undefined;
    this.outstandingPingPayload = undefined;
    this.clearEchoDeadline();
  }

  private clearPongDeadline(): void {
    if (this.pongTimer !== undefined) {
      this.timer.clearTimeout(this.pongTimer);
    }
    this.pongTimer = undefined;
    this.outstandingPingPayload = undefined;
  }
}

/** What became of one socket its owner asked to go. Only `leaked` needs a reader to do anything. */
export type ReleaseOutcome =
  | Readonly<{ kind: "held" }>
  | Readonly<{ kind: "released" }>
  | Readonly<{ kind: "terminated" }>
  | Readonly<{ kind: "leaked"; reason: string }>;

export type OwnedSocketOptions = Readonly<{
  /** How long a socket that accepted its close has to report it before it is terminated. */
  closeGraceMs: number;
  onDiagnostic: (message: string, error?: unknown) => void;
  onLeaked: (label: string, reason: string) => void;
  timer?: UplinkTimer;
}>;

// Unref'd, unlike the reconnect and shutdown deadlines: those two are the only things holding an
// otherwise idle process, and one that exits before they fire never reconnects or never finishes
// closing. This one releases a socket inside a process that is still running.
const systemGraceTimer: UplinkTimer = {
  setTimeout: (callback, delayMilliseconds) => {
    const timer = setTimeout(callback, delayMilliseconds);
    timer.unref();
    return timer;
  },
  clearTimeout: (timer) => clearTimeout(timer as ReturnType<typeof setTimeout>),
};

/**
 * One socket and the single owner responsible for releasing it. Release is bounded and cannot
 * throw: a close ws refuses, and a peer that never answers one, both end in a terminate.
 */
export class OwnedSocket {
  public readonly socket: UplinkSocket;
  public readonly label: string;
  private readonly options: OwnedSocketOptions;
  private readonly timer: UplinkTimer;
  private released: ReleaseOutcome = { kind: "held" };
  private reported = false;
  private graceTimer: unknown;

  public constructor(socket: UplinkSocket, label: string, options: OwnedSocketOptions) {
    this.socket = socket;
    this.label = label;
    // Guarded here rather than at every call site: a socket whose owner cannot even report the
    // release still has to be released.
    this.options = {
      closeGraceMs: options.closeGraceMs,
      onDiagnostic: neverThrows(options.onDiagnostic),
      onLeaked: neverThrows(options.onLeaked),
    };
    this.timer = options.timer ?? systemGraceTimer;
  }

  public get outcome(): ReleaseOutcome {
    return this.released;
  }

  /** The peer's own close arrived, so nothing is left to release and no backstop is owed. */
  public noteClosed(): void {
    this.reported = true;
    this.disarmGrace();
    if (this.released.kind === "held") {
      this.released = { kind: "released" };
    }
  }

  public send(text: string): void {
    this.sendChecked(text);
  }

  /**
   * Reports whether the transport took the frame. A caller that records delivery needs this rather
   * than `send`, whose swallowed throw is indistinguishable from acceptance.
   */
  public sendChecked(text: string): boolean {
    if (!this.socket.isOpen()) {
      this.options.onDiagnostic(`${this.label} refused a frame because it is not open`);
      return false;
    }
    try {
      this.socket.send(text);
      return true;
    } catch (error: unknown) {
      this.options.onDiagnostic(`${this.label} could not send a frame`, error);
      return false;
    }
  }

  public release(reason: string): void {
    if (this.released.kind !== "held") {
      return;
    }
    const wireReason = boundCloseReason(reason);
    if (wireReason !== reason) {
      this.options.onDiagnostic(`${this.label} closing: ${reason}`);
    }
    try {
      this.socket.close(CLOSE_NORMAL, wireReason);
    } catch (error: unknown) {
      this.options.onDiagnostic(`${this.label} refused its close`, error);
      // ws marks a socket CLOSING before it validates the frame, so calling close again is a no-op
      // and only aborting the transport can still release it.
      this.released = this.terminate(describeError(error));
      return;
    }
    this.released = { kind: "released" };
    if (!this.reported) {
      this.armGrace();
    }
  }

  private armGrace(): void {
    this.graceTimer = this.timer.setTimeout(() => {
      this.graceTimer = undefined;
      if (this.reported) {
        return;
      }
      this.options.onDiagnostic(
        `${this.label} did not answer its close within ${this.options.closeGraceMs} ms`,
      );
      this.released = this.terminate("the peer never answered the close");
    }, this.options.closeGraceMs);
  }

  private disarmGrace(): void {
    if (this.graceTimer !== undefined) {
      this.timer.clearTimeout(this.graceTimer);
      this.graceTimer = undefined;
    }
  }

  private terminate(afterReason: string): ReleaseOutcome {
    this.disarmGrace();
    try {
      this.socket.terminate();
      return { kind: "terminated" };
    } catch (error: unknown) {
      const reason = `${afterReason}; the terminate backstop then failed: ${describeError(error)}`;
      this.options.onLeaked(this.label, reason);
      return { kind: "leaked", reason };
    }
  }
}

/**
 * The sink of last resort for a callback whose own failure must not become the caller's. It is
 * never re-entered, because the only thing left to report a reporting failure to is itself.
 */
export function neverThrows<TArguments extends readonly unknown[]>(
  callback: (...callbackArguments: TArguments) => void,
): (...callbackArguments: TArguments) => void {
  return (...callbackArguments: TArguments) => {
    try {
      callback(...callbackArguments);
    } catch {
      return;
    }
  };
}

export function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function keepaliveSocketFactory(options: UplinkKeepaliveOptions): UplinkSocketFactory {
  return (url, subprotocols, revokeRequestId) =>
    webSocketUplink(new WebSocket(url, [...subprotocols], revokeRequestId === undefined ? {} : {
      headers: { [SELF_REVOKE_REQUEST_HEADER]: encodeURIComponent(JSON.stringify(revokeRequestId)) },
    }), options);
}

/** The one adapter between a ws socket and the contract the connector owns its sockets through. */
export function webSocketUplink(
  socket: WebSocket,
  keepaliveOptions?: UplinkKeepaliveOptions,
): UplinkSocket {
  const keepalive = keepaliveOptions === undefined
    ? undefined
    : new WebSocketKeepalive(socket, keepaliveOptions);
  let messageListener: ((text: string) => void) | undefined;
  // Attached here rather than inside onMessage so the keepalive sees inbound frames even before the
  // owner registers a listener, which is what tells the heartbeat a sidecar is answering this leg.
  socket.on("message", (data) => {
    const text = decodeSocketText(data);
    if (keepalive?.noteInbound(text) === true) {
      return;
    }
    messageListener?.(text);
  });
  return {
    isOpen: () => socket.readyState === socket.OPEN,
    send: (text) => {
      socket.send(text);
      keepalive?.noteOutbound();
    },
    sendWithReceipt: (text) => new Promise((resolve) => {
      socket.send(text, (error) => resolve(error === undefined || error === null));
      keepalive?.noteOutbound();
    }),
    close: (code, reason) => {
      keepalive?.clearDialDeadline();
      socket.close(code, reason);
    },
    terminate: () => {
      keepalive?.clearDialDeadline();
      socket.terminate();
    },
    bufferedBytes: () => socket.bufferedAmount,
    onOpen: (listener) => {
      socket.on("open", listener);
    },
    onMessage: (listener) => {
      messageListener = listener;
    },
    onHeartbeatAck: (listener) => {
      keepalive?.onHeartbeatAck(listener);
    },
    onClose: (listener) => {
      socket.on("close", (code, reason) => {
        listener({ code, reason: reason.toString() || `code ${code}` });
      });
    },
    onUnexpectedResponse: (listener) => {
      // Registering this listener is what stops ws aborting the handshake itself, so this path owns
      // both the response and the retry decision its owner would otherwise have taken from a close.
      socket.on("unexpected-response", (_request, response) => {
        keepalive?.clearDialDeadline();
        const refusalHeader = response.headers[FLEET_REFUSAL_HEADER];
        const revokeReceipt = parseSelfRevokeReceipt(response.headers[SELF_REVOKE_RECEIPT_HEADER]);
        response.resume();
        listener({
          statusCode: response.statusCode ?? 0,
          refusal: typeof refusalHeader === "string" ? refusalHeader : undefined,
          ...(revokeReceipt === undefined ? {} : { revokeReceipt }),
        });
      });
    },
    onError: (listener) => {
      socket.on("error", listener);
    },
  };
}
