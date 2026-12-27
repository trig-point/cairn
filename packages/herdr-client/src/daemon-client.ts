import { lstatSync, writeSync, type BigIntStats } from "node:fs";
import { createConnection } from "node:net";
import { performance } from "node:perf_hooks";
import {
  DaemonProtocolError,
  getDaemonProtocolLayout,
  type DaemonProtocolLayout,
  type ErrorMessage,
} from "@cairn/contract";
import { decodeUnixSocketPath } from "./endpoint.ts";

export { HERDR_DAEMON_PROTOCOL_VERSION } from "@cairn/contract/protocol";

export type DaemonSocket = {
  setEncoding(encoding: BufferEncoding): DaemonSocket;
  once(event: "connect", listener: () => void): DaemonSocket;
  once(event: "error", listener: (error: Error) => void): DaemonSocket;
  once(event: "close", listener: () => void): DaemonSocket;
  on(event: "data", listener: (chunk: string) => void): DaemonSocket;
  write(data: string | Uint8Array): boolean;
  destroy(): DaemonSocket;
};

export type DaemonSocketFactory = (socketPath: string) => DaemonSocket;

export type DaemonAdmissionVerdict = Readonly<{
  readonly kind: string;
}>;

export type DaemonAdmission = Readonly<{
  admit(): DaemonAdmissionVerdict;
}>;

export type HerdrDaemonClientOptions = Readonly<{
  nodeId: string;
  stateFeedUrl: string;
  callDeadlineMs: number;
  maxReplyFrameBytes: number;
  socketFactory?: DaemonSocketFactory;
  protocolLayoutResolver?: ((protocolVersion: number) => DaemonProtocolLayout) | undefined;
  /** Injectable so tests can drive expiry; production takes the monotonic default. */
  clock?: MonotonicClock;
  /** A `writeWithConnect` call found no descriptor on its socket. Told once per process. */
  onDescriptorMissing?: () => void;
}>;

export type HerdrDaemonClientErrorKind =
  | "daemon-error"
  | "deadline-exceeded"
  | "feed-unavailable"
  | "foreign-node"
  | "malformed-response"
  | "reply-too-large"
  | "admission-refused"
  | "transport"
  | "version-mismatch";

export class HerdrDaemonClientError extends Error {
  public readonly kind: HerdrDaemonClientErrorKind;
  public readonly routerCode: ErrorMessage["code"] | undefined;
  public readonly admissionVerdict: DaemonAdmissionVerdict | undefined;

  public constructor(
    kind: HerdrDaemonClientErrorKind,
    message: string,
    routerCode?: ErrorMessage["code"],
    admissionVerdict?: DaemonAdmissionVerdict,
  ) {
    super(message);
    this.name = "HerdrDaemonClientError";
    this.kind = kind;
    this.routerCode = routerCode;
    this.admissionVerdict = admissionVerdict;
  }
}

export class HerdrDaemonResponseError extends HerdrDaemonClientError {
  public readonly daemonError: Readonly<{ code: string; message: string }>;

  public constructor(code: string, message: string) {
    super("daemon-error", `Herdr request failed: ${code}: ${message}`);
    this.name = "HerdrDaemonResponseError";
    this.daemonError = { code, message };
  }
}

/** A post-create call refused before any socket write because the feed generation moved on. */
export class HerdrDaemonGenerationError extends HerdrDaemonClientError {
  public readonly expectedGeneration: number;
  public readonly currentGeneration: number | undefined;

  public constructor(
    method: string,
    nodeId: string,
    expectedGeneration: number,
    currentGeneration: number | undefined,
  ) {
    super(
      "feed-unavailable",
      `Herdr ${method} was refused before any socket write on node ${nodeId}: expected feed generation ${String(expectedGeneration)}, current generation ${currentGeneration === undefined ? "none" : String(currentGeneration)}`,
    );
    this.name = "HerdrDaemonGenerationError";
    this.expectedGeneration = expectedGeneration;
    this.currentGeneration = currentGeneration;
  }
}

export type MonotonicClock = () => number;

const WINDOWS_PIPE_PATH = /^[\\/]{2}[.?][\\/]pipe[\\/]/iu;

/**
 * Durations are measured against a clock no operator or NTP step can move, because a wall-clock
 * jump between a write and its reply would otherwise reject a request that completed on time.
 */
export const monotonicNowMs: MonotonicClock = () => performance.now();

/**
 * One absolute deadline, carried instead of recomputed at each boundary. Per-site deadline
 * arithmetic caused the write-after-deadline and the overshooting proof, so every wait, write,
 * and admission check on a bounded path consults the same value.
 */
export class Deadline {
  readonly #atMs: number;
  readonly #clock: MonotonicClock;

  private constructor(atMs: number, clock: MonotonicClock) {
    this.#atMs = atMs;
    this.#clock = clock;
  }

  public static after(durationMs: number, clock: MonotonicClock): Deadline {
    return new Deadline(clock() + durationMs, clock);
  }

  public static at(atMs: number, clock: MonotonicClock): Deadline {
    return new Deadline(atMs, clock);
  }

  public get atMs(): number {
    return this.#atMs;
  }

  public remainingMs(): number {
    return this.#atMs - this.#clock();
  }

  public expired(): boolean {
    return this.#clock() >= this.#atMs;
  }

  public capWait(delayMs: number): number {
    return Math.max(0, Math.min(delayMs, this.remainingMs()));
  }

  public earliest(other: Deadline): Deadline {
    return this.#atMs <= other.atMs ? this : other;
  }
}

export type DaemonRequestOptions = Readonly<{
  admission?: DaemonAdmission;
  /** Runs before the socket opens, so a slow check never leaves a connection silent. Admission follows it. */
  beforeWrite?: () => Promise<void>;
  /**
   * Refuses the call before any socket work when the feed has moved past this generation. Herdr
   * reuses pane and workspace ids across a daemon restart, so an id proven under one generation
   * names nothing in the next.
   */
  expectedGeneration?: number;
  /**
   * One absolute deadline for the whole call: the protocol check, the admission wait, and the
   * frame write all spend from it. If absent, the client-wide deadline bounds each frame.
   */
  deadline?: Deadline;
  /**
   * Runs once, when the request counts as sent: before the write, or after it when `writeWithConnect`
   * has already handed bytes to the socket. Before the write, it must not move the feed generation.
   */
  onAdmitted?: (generation: number) => void;
  /**
   * Writes on the descriptor as the socket opens, or on Windows pipe connect. Herdr can sleep about
   * 100 ms when a new connection opens without its first line.
   */
  writeWithConnect?: boolean;
}>;

type DaemonResult = Readonly<Record<string, unknown> & { type: string }>;

type PendingProtocolCheck = Readonly<{
  generation: number;
  promise: Promise<void>;
}>;

export type HerdrDaemonProtocolSelection = Readonly<{
  protocolVersion: number;
  layout: DaemonProtocolLayout;
}>;

type RequestAdmission = Readonly<{
  generation: number;
  admit?: () => DaemonAdmissionVerdict;
  beforeWrite?: () => Promise<void>;
  onAdmitted?: (generation: number) => void;
  writeWithConnect?: boolean;
}>;

type PendingUnsentRequest = Readonly<{
  generation: number;
  cancel(): void;
}>;

export class HerdrDaemonClient {
  private readonly nodeId: string;
  private readonly socketPath: string;
  private readonly callDeadlineMs: number;
  private readonly maxReplyFrameBytes: number;
  private readonly socketFactory: DaemonSocketFactory;
  private readonly protocolLayoutResolver: (protocolVersion: number) => DaemonProtocolLayout;
  private readonly clock: MonotonicClock;
  private readonly onDescriptorMissing: (() => void) | undefined;
  private requestSequence = 0;
  private feedGeneration: number | undefined;
  private compatibleGeneration: number | undefined;
  private protocolSelection: HerdrDaemonProtocolSelection | undefined;
  private pendingProtocolCheck: PendingProtocolCheck | undefined;
  private readonly pendingUnsentRequests = new Set<PendingUnsentRequest>();

  public constructor(options: HerdrDaemonClientOptions) {
    if (options.nodeId.trim().length === 0) {
      throw new Error("Herdr daemon client requires a non-empty nodeId");
    }
    if (!Number.isInteger(options.callDeadlineMs) || options.callDeadlineMs <= 0) {
      throw new RangeError("callDeadlineMs must be a positive integer");
    }
    if (!Number.isInteger(options.maxReplyFrameBytes) || options.maxReplyFrameBytes <= 0) {
      throw new RangeError("maxReplyFrameBytes must be a positive integer");
    }
    this.nodeId = options.nodeId;
    this.socketPath = decodeUnixSocketPath(options.stateFeedUrl);
    this.callDeadlineMs = options.callDeadlineMs;
    this.maxReplyFrameBytes = options.maxReplyFrameBytes;
    this.socketFactory = options.socketFactory ?? ((socketPath) =>
      createConnection({ path: socketPath }));
    this.protocolLayoutResolver = options.protocolLayoutResolver ?? getDaemonProtocolLayout;
    this.clock = options.clock ?? monotonicNowMs;
    this.onDescriptorMissing = options.onDescriptorMissing;
  }

  public readSocketIdentity(): string | undefined {
    // Stat opens a Windows named pipe as a client, using up a listening instance (EBUSY next time). CAI-6259.
    if (WINDOWS_PIPE_PATH.test(this.socketPath)) return undefined;
    let socket: BigIntStats | undefined;
    try { socket = lstatSync(this.socketPath, { bigint: true, throwIfNoEntry: false }); }
    catch { return undefined; }
    if (!socket?.isSocket()) return undefined;
    // The change time also distinguishes a new socket when the filesystem reuses the inode.
    return `${socket.dev}:${socket.ino}:${socket.ctimeNs}`;
  }

  public setFeedGeneration(generation: number | undefined): void {
    if (generation !== undefined && (!Number.isInteger(generation) || generation <= 0)) {
      throw new RangeError("feed generation must be a positive integer");
    }
    if (this.feedGeneration === generation) {
      return;
    }
    this.feedGeneration = generation;
    this.compatibleGeneration = undefined;
    this.protocolSelection = undefined;
    this.pendingProtocolCheck = undefined;
    for (const pendingRequest of [...this.pendingUnsentRequests]) {
      pendingRequest.cancel();
    }
  }

  public get selectedProtocol(): HerdrDaemonProtocolSelection | undefined {
    return this.protocolSelection;
  }

  public async request(
    nodeId: string,
    method: string,
    params: Readonly<Record<string, unknown>>,
    expectedResultType: string,
    options: DaemonRequestOptions = {},
  ): Promise<DaemonResult> {
    this.assertLocalNode(nodeId);
    this.assertExpectedGeneration(method, options.expectedGeneration);
    // A caller-supplied bound covers the whole call, so no spawn RPC can inherit the
    // client-wide input deadline through the ping.
    const deadline = options.deadline;
    const generation = await this.ensureCompatibleProtocol(deadline);
    this.assertExpectedGeneration(method, options.expectedGeneration);
    if (this.feedGeneration !== generation || this.compatibleGeneration !== generation) {
      throw new HerdrDaemonClientError(
        "feed-unavailable",
        `Herdr feed generation changed before ${method} on node ${this.nodeId}`,
      );
    }
    if (deadline?.expired() === true) {
      throw new HerdrDaemonClientError(
        "deadline-exceeded",
        `Herdr ${method} exhausted its deadline before the write on node ${this.nodeId}`,
      );
    }
    // A timed-out mutation may have succeeded, so this client never retries.
    return await this.requestFrame(method, params, expectedResultType, {
      generation,
      ...(options.admission === undefined ? {} : { admit: options.admission.admit }),
      ...(options.beforeWrite === undefined ? {} : { beforeWrite: options.beforeWrite }),
      ...(options.onAdmitted === undefined ? {} : { onAdmitted: options.onAdmitted }),
      ...(options.writeWithConnect === undefined ? {} : { writeWithConnect: options.writeWithConnect }),
    }, deadline);
  }

  private assertExpectedGeneration(
    method: string,
    expectedGeneration: number | undefined,
  ): void {
    if (expectedGeneration !== undefined && this.feedGeneration !== expectedGeneration) {
      throw new HerdrDaemonGenerationError(
        method,
        this.nodeId,
        expectedGeneration,
        this.feedGeneration,
      );
    }
  }

  private assertLocalNode(nodeId: string): void {
    if (nodeId !== this.nodeId) {
      throw new HerdrDaemonClientError(
        "foreign-node",
        `Node ${nodeId} is not the configured local daemon node ${this.nodeId}`,
      );
    }
  }

  private async ensureCompatibleProtocol(deadline: Deadline | undefined): Promise<number> {
    const generation = this.feedGeneration;
    if (generation === undefined) {
      throw new HerdrDaemonClientError(
        "feed-unavailable",
        `Herdr feed is unavailable for node ${this.nodeId}`,
      );
    }
    if (this.compatibleGeneration === generation) {
      return generation;
    }
    if (deadline !== undefined) {
      // A bounded call runs its own check inside its own deadline instead of joining a shared
      // one, preventing either call from settling against the other's budget.
      await this.checkProtocol(generation, deadline);
      return this.assertGenerationStillCompatible(generation);
    }
    let pendingCheck = this.pendingProtocolCheck;
    if (pendingCheck === undefined || pendingCheck.generation !== generation) {
      const promise = this.checkProtocol(generation, undefined);
      pendingCheck = { generation, promise };
      this.pendingProtocolCheck = pendingCheck;
    }
    await pendingCheck.promise;
    if (this.feedGeneration !== generation || this.compatibleGeneration !== generation) {
      throw new HerdrDaemonClientError(
        "feed-unavailable",
        `Herdr feed generation changed while checking node ${this.nodeId}`,
      );
    }
    return generation;
  }

  private async checkProtocol(
    generation: number,
    deadline: Deadline | undefined,
  ): Promise<void> {
    try {
      const result = await this.requestFrame("ping", {}, "pong", {
        generation,
      }, deadline);
      const protocolVersion = result.protocol;
      if (typeof protocolVersion !== "number" || !Number.isInteger(protocolVersion)) {
        throw new HerdrDaemonClientError(
          "malformed-response",
          "Herdr ping returned no integer protocol",
        );
      }
      let layout: DaemonProtocolLayout;
      try {
        layout = this.protocolLayoutResolver(protocolVersion);
      } catch (error: unknown) {
        if (!(error instanceof DaemonProtocolError)) {
          throw error;
        }
        throw new HerdrDaemonClientError(
          "version-mismatch",
          `Herdr daemon protocol ${String(protocolVersion)} is unsupported; supported protocols are 20 and 22`,
          "version-mismatch",
        );
      }
      if (this.feedGeneration === generation) {
        this.compatibleGeneration = generation;
        this.protocolSelection = { protocolVersion, layout };
      }
    } finally {
      if (this.pendingProtocolCheck?.generation === generation) {
        this.pendingProtocolCheck = undefined;
      }
    }
  }

  private assertGenerationStillCompatible(generation: number): number {
    if (this.feedGeneration !== generation || this.compatibleGeneration !== generation) {
      throw new HerdrDaemonClientError(
        "feed-unavailable",
        `Herdr feed generation changed while checking node ${this.nodeId}`,
      );
    }
    return generation;
  }

  private requestFrame(
    method: string,
    params: Readonly<Record<string, unknown>>,
    expectedResultType: string,
    admission?: RequestAdmission,
    sharedDeadline?: Deadline,
  ): Promise<DaemonResult> {
    const requestId = this.nextRequestId(method);
    const deadline = sharedDeadline ?? Deadline.after(this.callDeadlineMs, this.clock);
    return new Promise<DaemonResult>((resolve, reject) => {
      const withConnect = admission?.writeWithConnect === true;
      let socket: DaemonSocket | undefined;
      let settled = false;
      let responseBuffer = "";
      let pendingUnsentRequest: PendingUnsentRequest | undefined;
      // Rounded up because a monotonic clock is fractional: a 4999.4ms remainder armed at 4999
      // would fire while deadline.expired() is still false and reject a reply inside the bound.
      const boundMs = Math.max(0, Math.ceil(deadline.remainingMs()));
      const deadlineTimer = setTimeout(() => {
        settle(new HerdrDaemonClientError(
          "deadline-exceeded",
          `Herdr ${method} exceeded its ${String(boundMs)}ms deadline`,
        ));
      }, boundMs);
      const settle = (failure: Error | undefined, result?: DaemonResult): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(deadlineTimer);
        if (failure === undefined && deadline.expired()) {
          failure = new HerdrDaemonClientError(
            "deadline-exceeded",
            `Herdr ${method} replied after its ${String(boundMs)}ms deadline`,
          );
          result = undefined;
        }
        if (pendingUnsentRequest !== undefined) {
          this.pendingUnsentRequests.delete(pendingUnsentRequest);
          pendingUnsentRequest = undefined;
        }
        socket?.destroy();
        if (failure === undefined && result !== undefined) {
          resolve(result);
        } else {
          reject(failure ?? new HerdrDaemonClientError(
            "malformed-response",
            `Herdr ${method} returned no result`,
          ));
        }
      };
      if (admission !== undefined) {
        pendingUnsentRequest = {
          generation: admission.generation,
          cancel: () => settle(new HerdrDaemonClientError(
            "feed-unavailable",
            `Herdr feed generation changed before writing ${method} on node ${this.nodeId}`,
          )),
        };
        this.pendingUnsentRequests.add(pendingUnsentRequest);
      }
      const openSocket = (): DaemonSocket | undefined => {
        try {
          return socket = this.socketFactory(this.socketPath);
        } catch (error: unknown) {
          settle(transportError(method, error));
          return undefined;
        }
      };
      const frame = (): string => `${JSON.stringify({ id: requestId, method, params })}\n`;
      /** The last checks before the first byte. False leaves the call settled and unsent. */
      const admitted = (): boolean => {
        if (settled) {
          return false;
        }
        // A scheduled timer cannot replace the pre-write check: connect can win the race against
        // its own timeout callback and write after the deadline passes.
        if (deadline.expired()) {
          settle(new HerdrDaemonClientError(
            "deadline-exceeded",
            `Herdr ${method} reached its ${String(boundMs)}ms deadline before the socket write`,
          ));
          return false;
        }
        if (admission?.admit !== undefined) {
          let admissionVerdict: DaemonAdmissionVerdict;
          try {
            admissionVerdict = admission.admit();
          } catch (failure: unknown) {
            settle(new HerdrDaemonClientError(
              "admission-refused",
              `Herdr ${method} admission validation failed before write on node ${this.nodeId}: ${failure instanceof Error ? failure.message : String(failure)}`,
            ));
            return false;
          }
          if (admissionVerdict.kind !== "ok") {
            settle(new HerdrDaemonClientError(
              "admission-refused",
              `Herdr ${method} admission was refused before write on node ${this.nodeId}: ${admissionVerdict.kind}`,
              undefined,
              admissionVerdict,
            ));
            return false;
          }
        }
        return true;
      };
      const markSent = (): void => {
        if (pendingUnsentRequest !== undefined) {
          this.pendingUnsentRequests.delete(pendingUnsentRequest);
          pendingUnsentRequest = undefined;
        }
        admission?.onAdmitted?.(admission.generation);
      };
      const write = (open: DaemonSocket): void => {
        if (!admitted()) return;
        try {
          markSent();
          open.write(frame());
        } catch (error: unknown) {
          settle(transportError(method, error));
        }
      };
      const afterCheck = (next: () => void): void => {
        if (admission?.beforeWrite === undefined || settled || deadline.expired()) { next(); return; }
        void Promise.resolve().then(admission.beforeWrite).then(next, (failure: unknown) => {
          settle(failure instanceof Error ? failure : new Error(String(failure)));
        });
      };
      const listen = (open: DaemonSocket): void => {
        open.setEncoding("utf8");
        open.on("data", (chunk: string) => {
          if (settled) {
            return;
          }
          responseBuffer += chunk;
          const newlineIndex = responseBuffer.indexOf("\n");
          const frameText = newlineIndex < 0
            ? responseBuffer
            : responseBuffer.slice(0, newlineIndex);
          if (Buffer.byteLength(frameText, "utf8") > this.maxReplyFrameBytes) {
            settle(new HerdrDaemonClientError(
              "reply-too-large",
              `Herdr ${method} reply exceeded ${String(this.maxReplyFrameBytes)} bytes`,
            ));
            return;
          }
          if (newlineIndex < 0) {
            return;
          }
          try {
            settle(undefined, parseDaemonResponse(frameText, requestId, expectedResultType));
          } catch (error: unknown) {
            settle(error instanceof Error ? error : new Error(String(error)));
          }
        });
        open.once("error", (error: Error) => {
          settle(transportError(method, error));
        });
        open.once("close", () => {
          settle(new HerdrDaemonClientError(
            "transport",
            `Herdr ${method} socket closed before a reply`,
          ));
        });
      };
      const writeOnConnect = (): void => {
        const open = openSocket();
        if (open === undefined) return;
        open.once("connect", () => write(open));
        listen(open);
      };
      if (!withConnect) {
        // A refused check, a passed deadline or a changed feed generation opens nothing.
        // `admit` runs only before the write, because it can use a start up.
        afterCheck(() => {
          if (settled) return;
          if (deadline.expired()) admitted();
          else writeOnConnect();
        });
        return;
      }
      const data = Buffer.from(frame());
      const writeFirstLine = (): void => {
        if (!admitted()) return;
        if (WINDOWS_PIPE_PATH.test(this.socketPath)) { writeOnConnect(); return; }
        const open = openSocket();
        if (open === undefined) return;
        // Nothing slow from here to the write: Herdr looks for the line about 20 microseconds after connect.
        const descriptor = descriptorOf(open);
        const expired = deadline.expired();
        const taken = expired || descriptor === undefined ? 0 : bytesTaken(descriptor, data);
        const sent = typeof taken === "number" && taken > 0;
        let failure: unknown;
        if (sent) {
          try { markSent(); } catch (error: unknown) { failure = error; }
        }
        listen(open);
        if (failure !== undefined) {
          settle(transportError(method, failure));
        } else if (expired) {
          admitted(); // settles the expired deadline, unsent
        } else if (!sent) {
          if (descriptor === undefined) this.reportDescriptorMissing();
          open.once("connect", () => write(open));
        } else if (taken < data.length) {
          open.once("connect", () => {
            if (settled) return;
            if (deadline.expired()) {
              settle(new HerdrDaemonClientError(
                "deadline-exceeded",
                `Herdr ${method} reached its ${String(boundMs)}ms deadline with the request partly written`,
              ));
              return;
            }
            try { open.write(data.subarray(taken)); }
            catch (error: unknown) { settle(transportError(method, error)); }
          });
        }
      };
      afterCheck(writeFirstLine);
    });
  }

  private reportDescriptorMissing(): void {
    if (descriptorMissingReported) return;
    descriptorMissingReported = true;
    this.onDescriptorMissing?.();
  }

  private nextRequestId(method: string): string {
    this.requestSequence += 1;
    return `cairn-${method}-${String(this.requestSequence)}`;
  }
}

let descriptorMissingReported = false;

/** Node keeps the descriptor on an undocumented handle; a connect to a socket file has set it on return. */
function descriptorOf(socket: DaemonSocket): number | undefined {
  const descriptor = (socket as { _handle?: { fd?: unknown } | null })._handle?.fd;
  return typeof descriptor === "number" && Number.isInteger(descriptor) && descriptor >= 0 ? descriptor : undefined;
}

/** A returned error means the socket took nothing. */
function bytesTaken(descriptor: number, data: Buffer): number | Readonly<{ refused: unknown }> {
  try {
    return writeSync(descriptor, data);
  } catch (error: unknown) {
    return { refused: error };
  }
}

function parseDaemonResponse(
  frameText: string,
  requestId: string,
  expectedResultType: string,
): DaemonResult {
  let parsedValue: unknown;
  try {
    parsedValue = JSON.parse(frameText) as unknown;
  } catch {
    throw new HerdrDaemonClientError(
      "malformed-response",
      "Herdr reply was not valid JSON",
    );
  }
  if (!isRecord(parsedValue) || parsedValue.id !== requestId) {
    throw new HerdrDaemonClientError(
      "malformed-response",
      `Herdr reply id did not match request ${requestId}`,
    );
  }
  const hasError = Object.hasOwn(parsedValue, "error");
  const hasResult = Object.hasOwn(parsedValue, "result");
  if (hasError === hasResult) {
    throw new HerdrDaemonClientError(
      "malformed-response",
      "Herdr reply must carry exactly one of result or error",
    );
  }
  if (hasError) {
    const errorBody = parsedValue.error;
    if (!isRecord(errorBody)
      || typeof errorBody.code !== "string"
      || typeof errorBody.message !== "string") {
      throw new HerdrDaemonClientError(
        "malformed-response",
        "Herdr reply carried a malformed error body",
      );
    }
    throw new HerdrDaemonResponseError(errorBody.code, errorBody.message);
  }
  const result = parsedValue.result;
  if (!isRecord(result) || result.type !== expectedResultType) {
    throw new HerdrDaemonClientError(
      "malformed-response",
      `Herdr reply result type did not match ${expectedResultType}`,
    );
  }
  return result as DaemonResult;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}


function transportError(method: string, failure: unknown): HerdrDaemonClientError {
  const failureMessage = failure instanceof Error ? failure.message : String(failure);
  return new HerdrDaemonClientError(
    "transport",
    `Herdr ${method} transport failed: ${failureMessage}`,
  );
}
