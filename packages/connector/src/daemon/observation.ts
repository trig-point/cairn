import { createConnection } from "node:net";
import {
  decodeServerMessage,
  encodeHello,
  encodeObserveTerminal,
  splitFrames,
  type DaemonTerminalFrame,
  type ObserverGeometry,
} from "./client-protocol.ts";

export type ObservationSocket = Readonly<{
  write(chunk: Buffer): void;
  destroy(): void;
  onConnect(listener: () => void): void;
  onData(listener: (chunk: Buffer) => void): void;
  onError(listener: (error: Error) => void): void;
  onClose(listener: () => void): void;
}>;

export type ObservationSocketFactory = (socketPath: string) => ObservationSocket;

export type ObservationOptions = Readonly<{
  socketPath: string;
  target: string;
  geometry: ObserverGeometry;
  /** The daemon protocol version this connector was built against; a mismatch refuses the leg. */
  pinnedProtocolVersion: number;
  helloTimeoutMs: number;
  maxFrameBytes: number;
  socketFactory?: ObservationSocketFactory;
}>;

export type ObservationFrameListener = (frame: DaemonTerminalFrame) => void;
export type ObservationClosedListener = (reason: string) => void;

export class DaemonVersionMismatchError extends Error {
  public readonly pinnedProtocolVersion: number;
  public readonly daemonProtocolVersion: number;

  public constructor(pinnedProtocolVersion: number, daemonProtocolVersion: number) {
    super(
      `Daemon speaks client protocol version ${daemonProtocolVersion}, connector is pinned to ${pinnedProtocolVersion}`,
    );
    this.name = "DaemonVersionMismatchError";
    this.pinnedProtocolVersion = pinnedProtocolVersion;
    this.daemonProtocolVersion = daemonProtocolVersion;
  }
}

export class DaemonHandshakeError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "DaemonHandshakeError";
  }
}

type ObservationPhase = "connecting" | "handshaking" | "observing" | "closed";

/**
 * One `ObserveTerminal` connection: the unit the daemon renders per observer, so its geometry is
 * this observation's alone. A re-observe is a new instance, never a mutation of a live one.
 */
export class DaemonObservation {
  private readonly options: ObservationOptions;
  private readonly frameListener: ObservationFrameListener;
  private readonly closedListener: ObservationClosedListener;
  private readonly socket: ObservationSocket;
  private readonly ready: Promise<void>;
  private buffered: Buffer = Buffer.alloc(0);
  private phase: ObservationPhase = "connecting";
  private helloTimer: ReturnType<typeof setTimeout> | undefined;
  private readyResolve: (() => void) | undefined;
  private readyReject: ((error: Error) => void) | undefined;

  public constructor(
    options: ObservationOptions,
    frameListener: ObservationFrameListener,
    closedListener: ObservationClosedListener,
  ) {
    this.options = options;
    this.frameListener = frameListener;
    this.closedListener = closedListener;
    this.ready = new Promise<void>((resolve, reject) => {
      this.readyResolve = resolve;
      this.readyReject = reject;
    });
    // A caller that never awaits the handshake must not turn a refusal into a process-level
    // unhandled rejection; the rejection is still delivered to whoever awaits it later.
    void this.ready.catch(() => undefined);
    const factory = options.socketFactory ?? defaultSocketFactory;
    this.socket = factory(options.socketPath);
    this.socket.onData((chunk) => this.receive(chunk));
    this.socket.onError((error) => this.fail(error));
    this.socket.onClose(() => this.closeWith("daemon observation socket closed"));
    this.socket.onConnect(() => this.sendHello());
    this.helloTimer = setTimeout(() => {
      this.fail(
        new DaemonHandshakeError(
          `Daemon did not answer the hello within ${options.helloTimeoutMs} ms`,
        ),
      );
    }, options.helloTimeoutMs);
  }

  /** Settles once the daemon has accepted the hello and the observe has been sent. */
  public whenObserving(): Promise<void> {
    return this.ready;
  }

  /** Throws when the socket refused to go, which is the one outcome its owner has to record. */
  public close(): void {
    this.closeWith("closed by the connector");
  }

  private sendHello(): void {
    if (this.phase !== "connecting") {
      return;
    }
    this.phase = "handshaking";
    this.socket.write(encodeHello(this.options.pinnedProtocolVersion, this.options.geometry));
  }

  private receive(chunk: Buffer): void {
    if (this.isClosed()) {
      return;
    }
    this.buffered = Buffer.concat([this.buffered, chunk]);
    let payloads: readonly Buffer[];
    try {
      const split = splitFrames(this.buffered, this.options.maxFrameBytes);
      this.buffered = split.remainder;
      payloads = split.payloads;
    } catch (error: unknown) {
      this.fail(asError(error));
      return;
    }
    for (const payload of payloads) {
      if (this.isClosed()) {
        return;
      }
      this.dispatch(payload);
    }
  }

  private dispatch(payload: Buffer): void {
    let message;
    try {
      message = decodeServerMessage(payload, this.options.pinnedProtocolVersion);
    } catch (error: unknown) {
      this.fail(asError(error));
      return;
    }
    if (message.kind === "welcome") {
      this.acceptWelcome(message.protocolVersion, message.error);
      return;
    }
    if (message.kind === "terminal-frame") {
      this.frameListener(message);
      return;
    }
    if (message.kind === "shutdown") {
      this.closeWith(message.reason ?? "daemon shut down");
    }
  }

  private acceptWelcome(daemonProtocolVersion: number, welcomeError: string | undefined): void {
    this.clearHelloTimer();
    if (daemonProtocolVersion !== this.options.pinnedProtocolVersion) {
      this.fail(
        new DaemonVersionMismatchError(this.options.pinnedProtocolVersion, daemonProtocolVersion),
      );
      return;
    }
    if (welcomeError !== undefined) {
      this.fail(new DaemonHandshakeError(`Daemon refused the hello: ${welcomeError}`));
      return;
    }
    this.phase = "observing";
    this.socket.write(
      encodeObserveTerminal(this.options.target, this.options.pinnedProtocolVersion),
    );
    const resolveReady = this.readyResolve;
    this.settleReady();
    resolveReady?.();
  }

  private fail(error: Error): void {
    if (this.phase === "closed") {
      return;
    }
    this.clearHelloTimer();
    this.phase = "closed";
    const rejectReady = this.readyReject;
    this.settleReady();
    rejectReady?.(error);
    try {
      this.endWith(error.message);
    } catch {
      // Nobody called this: it runs from a socket event or a timer, so a refused destroy has no
      // caller to record it and the reason the owner just heard already names it.
    }
  }

  private closeWith(reason: string): void {
    if (this.phase === "closed") {
      return;
    }
    this.clearHelloTimer();
    this.phase = "closed";
    const rejectReady = this.readyReject;
    this.settleReady();
    rejectReady?.(new DaemonHandshakeError(reason));
    this.endWith(reason);
  }

  /**
   * The owner is told this observation ended whatever the socket or the owner itself does: a
   * destroy that refuses becomes part of the reason rather than a release nobody hears about.
   */
  private endWith(reason: string): void {
    let destroyFailure: Error | undefined;
    let endReason = reason;
    try {
      this.socket.destroy();
    } catch (error: unknown) {
      destroyFailure = asError(error);
      endReason = `${reason}; the daemon socket also refused to be destroyed: ${destroyFailure.message}`;
    }
    try {
      this.closedListener(endReason);
    } catch {
      // The sink of last resort: this frame holds nothing further to release, and the owner's own
      // failure to hear the news has no other channel to be reported on.
    }
    // Last, and propagating: the owner has been told either way, and a socket still holding the
    // daemon is a failed release its owner must account for rather than record as a clean one.
    if (destroyFailure !== undefined) {
      throw destroyFailure;
    }
  }

  /** Read through a method so a phase change inside the dispatch loop is not narrowed away. */
  private isClosed(): boolean {
    return this.phase === "closed";
  }

  private settleReady(): void {
    this.readyResolve = undefined;
    this.readyReject = undefined;
  }

  private clearHelloTimer(): void {
    if (this.helloTimer !== undefined) {
      clearTimeout(this.helloTimer);
      this.helloTimer = undefined;
    }
  }
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

function defaultSocketFactory(socketPath: string): ObservationSocket {
  const socket = createConnection({ path: socketPath });
  return {
    write: (chunk) => {
      socket.write(chunk);
    },
    destroy: () => {
      socket.destroy();
    },
    onConnect: (listener) => {
      socket.once("connect", listener);
    },
    onData: (listener) => {
      socket.on("data", listener);
    },
    onError: (listener) => {
      socket.on("error", listener);
    },
    onClose: (listener) => {
      socket.on("close", listener);
    },
  };
}
