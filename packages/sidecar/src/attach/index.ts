import {
  paneOutputSchema,
  paneResyncRequiredSchema,
  paneSnapshotSchema,
  type PaneOutputMessage,
  type PaneResyncRequiredMessage,
  type PaneSnapshotMessage,
} from "@cairn/contract";

type PaneEpochReason = PaneOutputMessage["epochReason"];

/** The reasons an epoch can begin with a frame; frame-too-large delivers none. */
export type PaneBaselineReason = Exclude<PaneEpochReason, "frame-too-large">;

type PaneResyncReason = PaneResyncRequiredMessage["reason"];

type PaneFrameGeometry = Readonly<{
  width: number;
  height: number;
}>;

export type PaneFrame = Readonly<{
  /** The daemon-side observation that produced the frame; a re-observe mints a greater one. */
  observationEpoch: number;
  sequence: number;
  full: boolean;
  geometry: PaneFrameGeometry;
  bytes: Uint8Array;
  /**
   * Why the source opened this epoch, on the full frame that opens it. A remote source knows
   * things the ring cannot see, such as its own queue overflowing.
   */
  epochReason?: PaneBaselineReason;
}>;

export type PaneFrameListener = (frame: PaneFrame) => void;

/**
 * Whether the observation can be observed again. Only `leg-lost` can: the transport under a live
 * observation went while its machine stayed admitted. The other two are the machine going and the
 * observation itself dying at its source, and neither survives a re-observe (CAI-1893).
 */
export type PaneSourceFailureKind = "leg-lost" | "machine-lost" | "observation-failed";

export type PaneSourceFailure = Readonly<{
  kind: PaneSourceFailureKind;
  reason: string;
}>;

/**
 * How a source reports that a LIVE observation died. Without it the only failure channel is a
 * rejected readSnapshot, which a streaming attachment does not have.
 */
export type PaneSourceFailureListener = (failure: PaneSourceFailure) => void;

export interface PaneFrameSource {
  subscribe(listener: PaneFrameListener, onFailure?: PaneSourceFailureListener): () => void;

  /**
   * Obtains a fresh full frame in a strictly greater observation epoch, optionally at the supplied
   * observer geometry. The connector implements this as a re-observe.
   */
  readSnapshot(geometry?: PaneFrameGeometry): Promise<PaneFrame>;
}

export type PaneFrameChain = Readonly<{
  observationEpoch: number;
  reason: PaneBaselineReason;
  frames: readonly PaneFrame[];
  byteLength: number;
  geometry: PaneFrameGeometry;
  lastSequence: number;
}>;

export type PaneFrameAdmission =
  | Readonly<{ kind: "admitted" }>
  | Readonly<{ kind: "stale" }>
  | Readonly<{ kind: "headless" }>
  | Readonly<{ kind: "out-of-order" }>
  | Readonly<{ kind: "overflow" }>
  | Readonly<{ kind: "frame-too-large" }>;

export class PaneFrameTooLargeError extends Error {
  public constructor(frameByteLength: number, capacityBytes: number) {
    super(
      `Pane full frame of ${frameByteLength} bytes exceeds the ${capacityBytes} byte ring bound`,
    );
    this.name = "PaneFrameTooLargeError";
  }
}

export class PaneSourceFailedError extends Error {
  /** As the source said it. */
  public readonly reason: string;

  public constructor(reason: string) {
    super(`Pane observation failed at its source: ${reason}`);
    this.name = "PaneSourceFailedError";
    this.reason = reason;
  }
}

export class PaneBaselineTimeoutError extends Error {
  public constructor(timeoutMs: number) {
    super(`Pane baseline was not obtained within ${timeoutMs} ms`);
    this.name = "PaneBaselineTimeoutError";
  }
}

function validateFrame(frame: PaneFrame): void {
  if (!(frame.bytes instanceof Uint8Array)) {
    throw new TypeError("Pane frame source must provide Uint8Array frame bytes");
  }
  if (!Number.isSafeInteger(frame.observationEpoch) || frame.observationEpoch < 1) {
    throw new RangeError("Pane frame observation epoch must be a positive integer");
  }
  if (!Number.isSafeInteger(frame.sequence) || frame.sequence < 0) {
    throw new RangeError("Pane frame sequence must be a non-negative integer");
  }
  if (
    !Number.isSafeInteger(frame.geometry.width) ||
    frame.geometry.width < 1 ||
    !Number.isSafeInteger(frame.geometry.height) ||
    frame.geometry.height < 1
  ) {
    throw new RangeError("Pane frame geometry must be positive integers");
  }
}

export function paneChainBytes(chain: PaneFrameChain): Uint8Array {
  const chainBytes = new Uint8Array(chain.byteLength);
  let writeOffset = 0;
  for (const frame of chain.frames) {
    chainBytes.set(frame.bytes, writeOffset);
    writeOffset += frame.bytes.byteLength;
  }
  return chainBytes;
}

function copyFrame(frame: PaneFrame): PaneFrame {
  validateFrame(frame);
  return {
    observationEpoch: frame.observationEpoch,
    sequence: frame.sequence,
    full: frame.full,
    geometry: { width: frame.geometry.width, height: frame.geometry.height },
    bytes: frame.bytes.slice(),
    ...(frame.epochReason === undefined ? {} : { epochReason: frame.epochReason }),
  };
}

function sameGeometry(
  firstGeometry: PaneFrameGeometry | undefined,
  secondGeometry: PaneFrameGeometry | undefined,
): boolean {
  return (
    firstGeometry?.width === secondGeometry?.width
    && firstGeometry?.height === secondGeometry?.height
  );
}

/**
 * A failure of the stream rather than of the sidecar. The client recovers by reattaching, so a
 * caller answers it with a typed resync rather than a code that says the sidecar broke (CAI-1893).
 */
export function isRecoverableStreamFailure(error: unknown): boolean {
  return error instanceof PaneSourceFailedError
    || error instanceof PaneBaselineTimeoutError
    || error instanceof PaneFrameTooLargeError;
}

export class PaneFrameRing {
  private readonly maxBytes: number;
  private currentChain: PaneFrameChain | undefined;
  private highestObservationEpoch = 0;
  private paneEpoch = 0;

  public constructor(maxBytes: number) {
    if (!Number.isInteger(maxBytes) || maxBytes < 1) {
      throw new RangeError("Pane frame ring byte bound must be a positive integer");
    }
    this.maxBytes = maxBytes;
  }

  public get capacityBytes(): number {
    return this.maxBytes;
  }

  public get chain(): PaneFrameChain | undefined {
    return this.currentChain;
  }

  public nextEpoch(): number {
    this.paneEpoch += 1;
    return this.paneEpoch;
  }

  /** Installs the fresh full frame that opens an epoch, which only a re-observe can produce. */
  public rebaseline(frame: PaneFrame, reason: PaneBaselineReason): PaneFrameAdmission {
    const copiedFrame = copyFrame(frame);
    if (!copiedFrame.full) {
      return { kind: "headless" };
    }
    if (copiedFrame.observationEpoch <= this.highestObservationEpoch) {
      return { kind: "stale" };
    }
    return this.installBaseline(copiedFrame, reason);
  }

  public admit(frame: PaneFrame): PaneFrameAdmission {
    const copiedFrame = copyFrame(frame);
    const chain = this.currentChain;
    if (chain === undefined) {
      return { kind: "headless" };
    }
    if (copiedFrame.observationEpoch < chain.observationEpoch) {
      return { kind: "stale" };
    }
    if (copiedFrame.observationEpoch > chain.observationEpoch) {
      // A source that named the reason is believed; resize is the default only because a local
      // observation bumps its epoch for no other reason.
      return copiedFrame.full
        ? this.installBaseline(copiedFrame, copiedFrame.epochReason ?? "resize")
        : { kind: "headless" };
    }
    if (copiedFrame.sequence <= chain.lastSequence) {
      return { kind: "stale" };
    }
    if (copiedFrame.sequence !== chain.lastSequence + 1) {
      return { kind: "out-of-order" };
    }
    if (copiedFrame.full) {
      return this.installBaseline(copiedFrame, chain.reason);
    }
    if (chain.byteLength + copiedFrame.bytes.byteLength > this.maxBytes) {
      return { kind: "overflow" };
    }
    this.currentChain = {
      observationEpoch: chain.observationEpoch,
      reason: chain.reason,
      frames: [...chain.frames, copiedFrame],
      byteLength: chain.byteLength + copiedFrame.bytes.byteLength,
      geometry: chain.geometry,
      lastSequence: copiedFrame.sequence,
    };
    return { kind: "admitted" };
  }

  public invalidate(): void {
    this.currentChain = undefined;
  }

  /**
   * Forgets the epochs reached by a dropped source. Its replacement numbers its observations
   * from one, so a ring holding the old floor would refuse every baseline it ever sends.
   */
  public forgetObservationEpochs(): void {
    this.currentChain = undefined;
    this.highestObservationEpoch = 0;
  }

  /** An invalidated ring needs a strictly greater observation to be fresh; a live chain does not. */
  public isAbandonedObservation(frame: PaneFrame): boolean {
    const chain = this.currentChain;
    return chain === undefined
      ? frame.observationEpoch <= this.highestObservationEpoch
      : frame.observationEpoch < chain.observationEpoch;
  }

  /** A full frame this large can never head a chain, whichever phase received it. */
  public exceedsFrameBound(frame: PaneFrame): boolean {
    return frame.full && frame.bytes.byteLength > this.maxBytes;
  }

  private installBaseline(frame: PaneFrame, reason: PaneBaselineReason): PaneFrameAdmission {
    this.highestObservationEpoch = Math.max(this.highestObservationEpoch, frame.observationEpoch);
    if (frame.bytes.byteLength > this.maxBytes) {
      this.currentChain = undefined;
      return { kind: "frame-too-large" };
    }
    this.currentChain = {
      observationEpoch: frame.observationEpoch,
      reason,
      frames: [frame],
      byteLength: frame.bytes.byteLength,
      geometry: frame.geometry,
      lastSequence: frame.sequence,
    };
    return { kind: "admitted" };
  }
}

/** Stream frames as built here, by pane; a terminal view renames the address on the way out. */
export type PaneStreamMessage = Extract<
  PaneSnapshotMessage | PaneOutputMessage | PaneResyncRequiredMessage,
  { paneId: string }
>;

export interface PaneAttachClient {
  /** `cause` comes with the resync of a failed feed: what ended this stream. It is never on the wire. */
  send(message: PaneStreamMessage, cause?: unknown): void | Promise<void>;
  close(reason: string): void;
}

export type PaneAttachOptions = Readonly<{
  paneId: string;
  requestId: string;
  geometry?: PaneFrameGeometry;
  maxQueueBytes: number;
  stalledSendTimeoutMs: number;
  rebaselineTimeoutMs: number;
  /** Cancellation stays attachment-local so other listeners on the shared feed remain active. */
  signal?: AbortSignal;
  onFailure?: (error: unknown) => void;
}>;

export class PaneAttachCancelledError extends Error {
  public constructor() {
    super("Pane attachment was cancelled");
    this.name = "PaneAttachCancelledError";
  }
}

export interface PaneAttachHandle {
  detach(): void;
  close(): void;
  readonly pendingEventCount: number;
}

type MessageFactory = () => PaneStreamMessage;

type PendingFrame = Readonly<{
  message: PaneStreamMessage;
  byteCost: number;
  cause?: unknown;
}>;

function validateOutboundMessage(message: PaneStreamMessage): void {
  if (message.type === "pane.snapshot") {
    paneSnapshotSchema.parse(message);
  } else if (message.type === "pane.output") {
    paneOutputSchema.parse(message);
  } else {
    paneResyncRequiredSchema.parse(message);
  }
}

type PaneFeedFrameEvent = Readonly<{
  kind: "frame";
  frame: PaneFrame;
  epochReason: PaneBaselineReason;
  /**
   * This baseline follows a lost session leg, so its observation epoch may have restarted at one.
   * A subscriber comparing epochs would skip it and sit on a stale screen (CAI-1893).
   */
  followsLostLeg?: boolean;
  /** The chain this baseline replaces only because the ring filled, not because a screen was lost. */
  renews?: PaneFrameChain;
}>;

type PaneFeedFailureEvent = Readonly<{
  kind: "failure";
  reason: PaneResyncReason;
  error: unknown;
}>;

type PaneFeedEvent = PaneFeedFrameEvent | PaneFeedFailureEvent;

type PaneFeedListener = (event: PaneFeedEvent) => void;

type FeedRegistration = Readonly<{
  chain: PaneFrameChain | undefined;
  ready: Promise<PaneFrameChain | undefined>;
  remove: () => void;
}>;

class BoundedClientQueue {
  private readonly frames: PendingFrame[] = [];
  private readonly client: PaneAttachClient;
  private readonly maxQueueBytes: number;
  private readonly onFailure: (error: unknown) => void;
  private pendingByteCount = 0;
  private inFlightByteCount = 0;
  private inFlightFrame: PendingFrame | undefined;
  private sending = false;
  private closed = false;
  private resyncQueued = false;
  private sendGeneration = 0;
  private stalledSendTimer: ReturnType<typeof setTimeout> | undefined;
  private stalledSendTimeoutMs: number | undefined;
  private stalledCloseReason: string | undefined;

  public constructor(
    client: PaneAttachClient,
    maxQueueBytes: number,
    onFailure: (error: unknown) => void,
  ) {
    this.client = client;
    this.maxQueueBytes = maxQueueBytes;
    this.onFailure = onFailure;
  }

  /** Frames not yet handed to the client; the one in flight already has been. */
  public get waitingCount(): number {
    return this.frames.length;
  }

  public enqueue(
    byteCost: number,
    createMessage: MessageFactory,
  ): boolean {
    if (this.closed) {
      return false;
    }
    if (this.pendingByteCount + byteCost > this.maxQueueBytes) {
      return false;
    }
    this.pendingByteCount += byteCost;
    this.frames.push({ message: createMessage(), byteCost });
    this.pump();
    return true;
  }

  public failWithResync(
    message: Extract<PaneStreamMessage, { type: "pane.resync-required" }>,
    stalledSendTimeoutMs: number,
    closeReason: string,
    cause: unknown,
  ): void {
    if (this.resyncQueued) {
      return;
    }
    this.closed = true;
    this.resyncQueued = true;
    this.stalledSendTimeoutMs = stalledSendTimeoutMs;
    this.stalledCloseReason = closeReason;
    this.frames.length = 0;
    this.pendingByteCount = this.inFlightByteCount;
    this.frames.push({ message, byteCost: 0, cause });
    this.pump();
    this.armStalledSendTimer();
  }

  public close(): void {
    this.closed = true;
    this.resyncQueued = false;
    this.clearStalledSendTimer();
    this.frames.length = 0;
    this.pendingByteCount = 0;
    this.inFlightByteCount = 0;
    this.inFlightFrame = undefined;
    this.sending = false;
    this.sendGeneration += 1;
  }

  private pump(): void {
    while (!this.sending) {
      const nextFrame = this.frames.shift();
      if (nextFrame === undefined) {
        return;
      }
      this.sending = true;
      this.inFlightFrame = nextFrame;
      this.inFlightByteCount = nextFrame.byteCost;
      let sendResult: void | Promise<void>;
      try {
        validateOutboundMessage(nextFrame.message);
        sendResult = this.client.send(nextFrame.message, nextFrame.cause);
      } catch (error: unknown) {
        this.handleFailure(error);
        return;
      }
      if (sendResult === undefined) {
        this.completeFrame();
        continue;
      }
      const sendGeneration = this.sendGeneration;
      this.armStalledSendTimer();
      void sendResult.then(
        () => {
          if (sendGeneration !== this.sendGeneration) {
            return;
          }
          this.completeFrame();
          this.pump();
        },
        (error: unknown) => {
          if (sendGeneration !== this.sendGeneration) {
            return;
          }
          this.handleFailure(error);
        },
      );
      return;
    }
  }

  private completeFrame(): void {
    const completedFrame = this.inFlightFrame;
    if (completedFrame === undefined) {
      return;
    }
    this.clearStalledSendTimer();
    this.pendingByteCount -= completedFrame.byteCost;
    this.inFlightByteCount = 0;
    this.inFlightFrame = undefined;
    this.sending = false;
    if (completedFrame.message.type === "pane.resync-required") {
      this.resyncQueued = false;
      this.stalledSendTimeoutMs = undefined;
      this.stalledCloseReason = undefined;
    }
  }

  private handleFailure(error: unknown): void {
    this.clearStalledSendTimer();
    this.sendGeneration += 1;
    this.pendingByteCount = 0;
    this.inFlightByteCount = 0;
    this.inFlightFrame = undefined;
    this.sending = false;
    this.closed = true;
    this.resyncQueued = false;
    this.frames.length = 0;
    this.onFailure(error);
  }

  private armStalledSendTimer(): void {
    this.clearStalledSendTimer();
    if (
      !this.resyncQueued ||
      !this.sending ||
      this.stalledSendTimeoutMs === undefined ||
      this.stalledCloseReason === undefined
    ) {
      return;
    }
    this.stalledSendTimer = setTimeout(() => {
      this.stalledSendTimer = undefined;
      if (!this.resyncQueued || !this.sending || this.stalledCloseReason === undefined) {
        return;
      }
      const closeReason = this.stalledCloseReason;
      this.closed = true;
      this.resyncQueued = false;
      this.frames.length = 0;
      this.pendingByteCount = 0;
      this.inFlightByteCount = 0;
      this.inFlightFrame = undefined;
      this.sending = false;
      this.sendGeneration += 1;
      try {
        this.client.close(closeReason);
      } catch (error: unknown) {
        this.onFailure(error);
      }
    }, this.stalledSendTimeoutMs);
  }

  private clearStalledSendTimer(): void {
    if (this.stalledSendTimer === undefined) {
      return;
    }
    clearTimeout(this.stalledSendTimer);
    this.stalledSendTimer = undefined;
  }
}

function recoveryFailureReason(error: unknown): PaneResyncReason {
  if (error instanceof PaneFrameTooLargeError) {
    return "frame-too-large";
  }
  return error instanceof PaneBaselineTimeoutError ? "history-overflow" : "stream-closed";
}

/**
 * How many times one feed re-observes after losing a session leg before it gives up and fails.
 * Two, because a connector redials in about a second and each attempt is bounded by the caller's
 * rebaseline timeout, so the operator waits at most two of those for a stream that is truly gone.
 */
const MAX_LEG_LOST_REOBSERVES = 2;

type PaneFeedPhase = "idle" | "recovering" | "streaming" | "failed";

type PaneFeedQueueEvent =
  | Readonly<{ kind: "frame"; frame: PaneFrame }>
  | Readonly<{
      kind: "baseline";
      generation: number;
      frame: PaneFrame;
      reason: PaneBaselineReason;
    }>
  | Readonly<{ kind: "baseline-failed"; generation: number; error: unknown }>
  | Readonly<{ kind: "source-failed"; failure: PaneSourceFailure }>;

type PaneFeedListenerRecord = {
  readonly listener: PaneFeedListener;
  readonly geometry: PaneFrameGeometry | undefined;
  waiting: boolean;
  resolve: ((chain: PaneFrameChain | undefined) => void) | undefined;
  reject: ((error: unknown) => void) | undefined;
};

/** A detached or settled attachment must never be left awaiting a baseline that will not come. */
function settleRecord(
  record: PaneFeedListenerRecord,
  chain: PaneFrameChain | undefined,
): void {
  if (!record.waiting) {
    return;
  }
  const resolve = record.resolve;
  record.waiting = false;
  record.resolve = undefined;
  record.reject = undefined;
  resolve?.(chain);
}

/**
 * Delivery is serialized. Everything the feed does enters one queue drained by one loop, so a
 * listener that emits while receiving delivery enqueues and returns rather than re-entering
 * the machine. Three defects came from hand-rolling that guard per case instead (CAI-1586).
 */
class SharedPaneFrameFeed {
  private readonly source: PaneFrameSource;
  private readonly ring: PaneFrameRing;
  private readonly rebaselineTimeoutMs: number;
  private readonly onEmpty: () => void;
  private readonly listenerRecords: PaneFeedListenerRecord[] = [];
  private readonly queue: PaneFeedQueueEvent[] = [];
  private readonly bufferedFrames: PaneFrame[] = [];
  private bufferedByteCount = 0;
  private sourceUnsubscribe: (() => void) | undefined;
  private sourceUnsubscribed = false;
  private baselineTimer: ReturnType<typeof setTimeout> | undefined;
  private phase: PaneFeedPhase = "idle";
  private pendingRecovery: PaneBaselineReason | undefined;
  private recoveryGeneration = 0;
  private legLostReobserves = 0;
  private nextBaselineFollowsLostLeg = false;
  private outgrownChain: PaneFrameChain | undefined;
  private draining = false;

  public constructor(
    source: PaneFrameSource,
    ring: PaneFrameRing,
    rebaselineTimeoutMs: number,
    onEmpty: () => void,
  ) {
    this.source = source;
    this.ring = ring;
    this.rebaselineTimeoutMs = rebaselineTimeoutMs;
    this.onEmpty = onEmpty;
    const unsubscribe = source.subscribe(
      (frame) => this.onFrame(frame),
      (failure) => this.onSourceFailure(failure),
    );
    if (this.sourceUnsubscribed) {
      unsubscribe();
    } else {
      this.sourceUnsubscribe = unsubscribe;
    }
  }

  public addListener(
    listener: PaneFeedListener,
    geometry: PaneFrameGeometry | undefined,
    recoveryReason: PaneBaselineReason,
    maxSnapshotBytes: number,
  ): FeedRegistration {
    const previousGeometry = this.effectiveGeometry();
    const record: PaneFeedListenerRecord = {
      listener,
      geometry,
      waiting: false,
      resolve: undefined,
      reject: undefined,
    };
    this.listenerRecords.push(record);
    const geometryChanged = !sameGeometry(previousGeometry, this.effectiveGeometry());
    let removed = false;
    const remove = (): void => {
      if (removed) {
        return;
      }
      removed = true;
      const geometryBeforeRemoval = this.effectiveGeometry();
      const recordIndex = this.listenerRecords.indexOf(record);
      if (recordIndex >= 0) {
        this.listenerRecords.splice(recordIndex, 1);
      }
      settleRecord(record, undefined);
      if (this.listenerRecords.length === 0) {
        this.close();
        return;
      }
      if (!sameGeometry(geometryBeforeRemoval, this.effectiveGeometry())) {
        this.requestRecovery("resize");
        this.drain();
      }
    };
    const liveChain = this.phase === "streaming" && !geometryChanged ? this.ring.chain : undefined;
    // The ring may hold more diffs than this attach's queue takes as a snapshot, and a reattach
    // would meet the same chain, so such an attach waits for a fresh full frame instead, unless
    // the full frame alone is already too large and a fresh one would not fit either.
    const baselineBytes = liveChain?.frames[0]?.bytes.byteLength ?? 0;
    const chain = liveChain !== undefined
      && (baselineBytes > maxSnapshotBytes || liveChain.byteLength <= maxSnapshotBytes)
      ? liveChain
      : undefined;
    if (chain !== undefined) {
      return { chain, ready: Promise.resolve(chain), remove };
    }
    record.waiting = true;
    const ready = new Promise<PaneFrameChain | undefined>((resolve, reject) => {
      record.resolve = resolve;
      record.reject = reject;
    });
    void ready.catch(() => undefined);
    this.requestRecovery(
      this.listenerRecords.length > 1 && geometryChanged ? "resize" : recoveryReason,
    );
    this.drain();
    return { chain: undefined, ready, remove };
  }

  // One pane target has one observation, so use the smallest width and height requested by live
  // geometry-bearing attachments; attachments without geometry impose no constraint.
  private effectiveGeometry(): PaneFrameGeometry | undefined {
    let smallestWidth: number | undefined;
    let smallestHeight: number | undefined;
    for (const record of this.listenerRecords) {
      if (record.geometry === undefined) {
        continue;
      }
      smallestWidth = smallestWidth === undefined
        ? record.geometry.width
        : Math.min(smallestWidth, record.geometry.width);
      smallestHeight = smallestHeight === undefined
        ? record.geometry.height
        : Math.min(smallestHeight, record.geometry.height);
    }
    if (smallestWidth === undefined || smallestHeight === undefined) {
      return undefined;
    }
    return { width: smallestWidth, height: smallestHeight };
  }

  /**
   * A lost session leg is recoverable while its machine is still admitted: the bridge outlives the
   * leg, so a bounded re-observe reattaches instead of showing the operator an error (CAI-1893).
   */
  private handleSourceFailure(failure: PaneSourceFailure): void {
    const recoverable = failure.kind === "leg-lost"
      && this.legLostReobserves < MAX_LEG_LOST_REOBSERVES
      && this.listenerRecords.length > 0;
    if (!recoverable) {
      // Tell every subscriber, then release the observation: the client reattaches and the next
      // attach opens a fresh one rather than inheriting a dead epoch.
      this.failObservation("stream-closed", new PaneSourceFailedError(failure.reason));
      this.close();
      return;
    }
    this.legLostReobserves += 1;
    this.nextBaselineFollowsLostLeg = true;
    // Back to idle first, because a recovery in flight when the leg went owns the phase and
    // startPendingRecovery refuses to start a second recovery while that one holds it.
    this.phase = "idle";
    this.outgrownChain = undefined;
    this.clearBaselineTimer();
    this.clearBuffer();
    this.ring.invalidate();
    this.requestRecovery("resubscribe");
  }

  private onFrame(frame: PaneFrame): void {
    if (this.sourceUnsubscribed) {
      return;
    }
    this.queue.push({ kind: "frame", frame: copyFrame(frame) });
    this.drain();
  }

  private onSourceFailure(failure: PaneSourceFailure): void {
    if (this.sourceUnsubscribed) {
      return;
    }
    this.queue.push({ kind: "source-failed", failure });
    this.drain();
  }

  /** Several transitions can owe a recovery; exactly one place in the drain loop starts it. */
  private requestRecovery(reason: PaneBaselineReason): void {
    this.pendingRecovery ??= reason;
  }

  private drain(): void {
    if (this.draining) {
      return;
    }
    this.draining = true;
    try {
      for (;;) {
        const event = this.queue.shift();
        if (event !== undefined) {
          this.handleEvent(event);
          continue;
        }
        if (!this.startPendingRecovery()) {
          return;
        }
      }
    } finally {
      this.draining = false;
    }
  }

  private handleEvent(event: PaneFeedQueueEvent): void {
    if (event.kind === "frame") {
      this.handleSourceFrame(event.frame);
      return;
    }
    if (event.kind === "source-failed") {
      this.handleSourceFailure(event.failure);
      return;
    }
    if (event.generation !== this.recoveryGeneration || this.phase !== "recovering") {
      return;
    }
    this.clearBaselineTimer();
    if (event.kind === "baseline-failed") {
      this.failObservation(recoveryFailureReason(event.error), event.error);
      return;
    }
    this.installBaseline(event.frame, event.reason);
  }

  /** One admission owner for every frame, recovering or live (CAI-1586). */
  private handleSourceFrame(frame: PaneFrame): void {
    if (this.phase !== "recovering" && this.phase !== "streaming") {
      return;
    }
    if (this.ring.isAbandonedObservation(frame)) {
      return;
    }
    if (this.ring.exceedsFrameBound(frame)) {
      this.failFrameTooLarge(frame);
      return;
    }
    if (this.phase === "recovering") {
      this.bufferFrame(frame);
      return;
    }
    const admission = this.ring.admit(frame);
    switch (admission.kind) {
      case "admitted": {
        this.deliverAdmittedFrame();
        return;
      }
      case "frame-too-large": {
        this.failFrameTooLarge(frame);
        return;
      }
      case "stale": {
        return;
      }
      default: {
        if (admission.kind === "overflow") {
          this.outgrownChain = this.ring.chain;
        }
        this.ring.invalidate();
        this.phase = "idle";
        this.requestRecovery("overflow");
        return;
      }
    }
  }

  private failFrameTooLarge(frame: PaneFrame): void {
    this.failObservation(
      "frame-too-large",
      new PaneFrameTooLargeError(frame.bytes.byteLength, this.ring.capacityBytes),
    );
  }

  /** Callers settle freshness and the frame bound first; only the aggregate remains. */
  private bufferFrame(frame: PaneFrame): void {
    const bufferedByteCount = this.bufferedByteCount + frame.bytes.byteLength;
    if (bufferedByteCount > this.ring.capacityBytes) {
      this.clearBuffer();
      this.requestRecovery("overflow");
      return;
    }
    this.bufferedFrames.push(frame);
    this.bufferedByteCount = bufferedByteCount;
  }

  private startPendingRecovery(): boolean {
    const reason = this.pendingRecovery;
    if (
      reason === undefined ||
      this.phase === "recovering" ||
      this.phase === "failed" ||
      this.sourceUnsubscribed ||
      this.listenerRecords.length === 0
    ) {
      return false;
    }
    this.pendingRecovery = undefined;
    this.phase = "recovering";
    this.ring.invalidate();
    this.clearBuffer();
    this.recoveryGeneration += 1;
    const generation = this.recoveryGeneration;
    this.baselineTimer = setTimeout(() => {
      this.baselineTimer = undefined;
      this.queue.push({
        kind: "baseline-failed",
        generation,
        error: new PaneBaselineTimeoutError(this.rebaselineTimeoutMs),
      });
      this.drain();
    }, this.rebaselineTimeoutMs);
    let sourceFramePromise: Promise<PaneFrame>;
    try {
      const geometry = this.effectiveGeometry();
      sourceFramePromise =
        (reason === "resubscribe" || reason === "resize") && geometry !== undefined
          ? this.source.readSnapshot(geometry)
          : this.source.readSnapshot();
    } catch (error: unknown) {
      this.queue.push({ kind: "baseline-failed", generation, error });
      return true;
    }
    void sourceFramePromise.then(
      (frame) => {
        this.queue.push({ kind: "baseline", generation, frame: copyFrame(frame), reason });
        this.drain();
      },
      (error: unknown) => {
        this.queue.push({ kind: "baseline-failed", generation, error });
        this.drain();
      },
    );
    return true;
  }

  private installBaseline(frame: PaneFrame, reason: PaneBaselineReason): void {
    if (this.sourceUnsubscribed || this.listenerRecords.length === 0) {
      this.phase = "idle";
      this.settleWaiters(undefined);
      return;
    }
    const admission = this.ring.rebaseline(frame, reason);
    if (admission.kind === "frame-too-large") {
      this.failObservation(
        "frame-too-large",
        new PaneFrameTooLargeError(frame.bytes.byteLength, this.ring.capacityBytes),
      );
      return;
    }
    if (admission.kind !== "admitted") {
      this.failObservation(
        "stream-closed",
        new Error(`Pane baseline frame was ${admission.kind}, not a fresh full frame`),
      );
      return;
    }
    const baselineChain = this.ring.chain;
    if (baselineChain === undefined) {
      this.failObservation(
        "stream-closed",
        new Error("Pane baseline was admitted without a chain"),
      );
      return;
    }
    this.phase = "streaming";
    // A baseline landed, so the next lost leg starts its own budget rather than inheriting this one.
    this.legLostReobserves = 0;
    const followsLostLeg = this.nextBaselineFollowsLostLeg;
    this.nextBaselineFollowsLostLeg = false;
    const renews = this.outgrownChain;
    this.outgrownChain = undefined;
    const bufferedFrames = [...this.bufferedFrames];
    this.clearBuffer();
    this.deliver({
      kind: "frame",
      frame: baselineChain.frames[0]!,
      epochReason: reason,
      ...(followsLostLeg ? { followsLostLeg: true } : {}),
      ...(renews === undefined ? {} : { renews }),
    });
    for (const bufferedFrame of bufferedFrames) {
      if (this.phase !== "streaming") {
        break;
      }
      this.handleSourceFrame(bufferedFrame);
    }
    if (this.pendingRecovery !== undefined || this.phase !== "streaming") {
      return;
    }
    this.settleWaiters(this.ring.chain);
  }

  private deliverAdmittedFrame(): void {
    const chain = this.ring.chain;
    if (chain === undefined) {
      return;
    }
    this.deliver({
      kind: "frame",
      frame: chain.frames[chain.frames.length - 1]!,
      epochReason: chain.reason,
    });
  }

  private failObservation(reason: PaneResyncReason, error: unknown): void {
    this.phase = "idle";
    this.pendingRecovery = undefined;
    this.outgrownChain = undefined;
    this.clearBaselineTimer();
    this.ring.invalidate();
    this.clearBuffer();
    const failure: PaneFeedFailureEvent = { kind: "failure", reason, error };
    for (const record of [...this.listenerRecords]) {
      if (!this.listenerRecords.includes(record)) {
        continue;
      }
      if (record.waiting) {
        const reject = record.reject;
        record.waiting = false;
        record.resolve = undefined;
        record.reject = undefined;
        reject?.(error);
        continue;
      }
      record.listener(failure);

    }
  }

  /** A waiting attachment takes its baseline from here; a streaming one receives delivery. */
  private settleWaiters(chain: PaneFrameChain | undefined): void {
    for (const record of [...this.listenerRecords]) {
      settleRecord(record, chain);
    }
  }

  private deliver(event: PaneFeedEvent): void {
    for (const record of [...this.listenerRecords]) {
      if (!this.listenerRecords.includes(record)) {
        continue;
      }
      record.listener(event);
    }
  }

  private clearBuffer(): void {
    this.bufferedFrames.length = 0;
    this.bufferedByteCount = 0;
  }

  private clearBaselineTimer(): void {
    if (this.baselineTimer === undefined) {
      return;
    }
    clearTimeout(this.baselineTimer);
    this.baselineTimer = undefined;
  }

  private close(): void {
    if (this.sourceUnsubscribed) {
      return;
    }
    this.sourceUnsubscribed = true;
    this.clearBaselineTimer();
    this.clearBuffer();
    this.queue.length = 0;
    for (const record of [...this.listenerRecords]) {
      settleRecord(record, undefined);
    }
    const unsubscribe = this.sourceUnsubscribe;
    this.sourceUnsubscribe = undefined;
    unsubscribe?.();
    this.onEmpty();
  }
}

const sharedFeedsByRing = new WeakMap<PaneFrameRing, WeakMap<PaneFrameSource, SharedPaneFrameFeed>>();

function sharedFeedFor(
  source: PaneFrameSource,
  ring: PaneFrameRing,
  rebaselineTimeoutMs: number,
): SharedPaneFrameFeed {
  let feedsBySource = sharedFeedsByRing.get(ring);
  if (feedsBySource === undefined) {
    feedsBySource = new WeakMap<PaneFrameSource, SharedPaneFrameFeed>();
    sharedFeedsByRing.set(ring, feedsBySource);
  }
  const existingFeed = feedsBySource.get(source);
  if (existingFeed !== undefined) {
    return existingFeed;
  }
  const feed = new SharedPaneFrameFeed(source, ring, rebaselineTimeoutMs, () => {
    feedsBySource?.delete(source);
  });
  feedsBySource.set(source, feed);
  return feed;
}

function encodeBytes(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64");
}

/** The bumped epoch exists so the client can resubscribe, except for a failure that names itself. */
function resyncEpochReason(reason: PaneResyncReason): PaneEpochReason {
  return reason === "frame-too-large" ? "frame-too-large" : "resubscribe";
}

function validateAttachOptions(options: PaneAttachOptions): void {
  if (options.paneId.length === 0 || options.requestId.length === 0) {
    throw new RangeError("Pane attach identifiers must not be empty");
  }
  if (options.geometry !== undefined) {
    const { width, height } = options.geometry;
    if (
      !Number.isSafeInteger(width) ||
      width < 1 ||
      !Number.isSafeInteger(height) ||
      height < 1
    ) {
      throw new RangeError("Pane attach geometry must be positive integers");
    }
  }
  if (!Number.isInteger(options.maxQueueBytes) || options.maxQueueBytes < 0) {
    throw new RangeError("Pane send queue byte bound must be a non-negative integer");
  }
  if (
    !Number.isSafeInteger(options.stalledSendTimeoutMs) ||
    options.stalledSendTimeoutMs < 0
  ) {
    throw new RangeError("Pane stalled send timeout must be a non-negative integer");
  }
  if (
    !Number.isSafeInteger(options.rebaselineTimeoutMs) ||
    options.rebaselineTimeoutMs < 1
  ) {
    throw new RangeError("Pane rebaseline timeout must be a positive integer");
  }
}

function registerAbortListener(
  signal: AbortSignal | undefined,
  handleAbort: () => void,
): (() => void) | undefined {
  if (signal === undefined) {
    return undefined;
  }
  const abortListener = (): void => handleAbort();
  signal.addEventListener("abort", abortListener);
  const removeAbortListener = (): void => signal.removeEventListener("abort", abortListener);
  return removeAbortListener;
}

/** Aborting before the baseline rejects with PaneAttachCancelledError; aborting later detaches only this listener. */
export async function attachPane(
  source: PaneFrameSource,
  ring: PaneFrameRing,
  client: PaneAttachClient,
  options: PaneAttachOptions,
): Promise<PaneAttachHandle> {
  validateAttachOptions(options);
  const signal = options.signal;
  if (signal?.aborted) {
    throw new PaneAttachCancelledError();
  }

  let detached = false;
  let attachReady = false;
  let cancellationSettled = false;
  let snapshotPending = true;
  let acceptedObservationEpoch = 0;
  let acceptedSequence = 0;
  let acceptedGeometry: PaneFrameGeometry | undefined;
  let pendingByteCount = 0;
  let pendingEvents: PaneFeedFrameEvent[] = [];
  let sequence = 0;
  let epoch = ring.nextEpoch();

  let removeFeedListener: (() => void) | undefined;
  let removeAbortListener: (() => void) | undefined;
  let rejectCancellation: ((error: PaneAttachCancelledError) => void) | undefined;
  const cancellationPromise = signal === undefined
    ? undefined
    : new Promise<never>((resolveCancellation, reject) => {
      void resolveCancellation;
      rejectCancellation = (error: PaneAttachCancelledError): void => reject(error);
    });
  void cancellationPromise?.catch(() => undefined);
  let failureReported = false;
  const removeListener = (): void => {
    const remove = removeFeedListener;
    removeFeedListener = undefined;
    remove?.();
  };

  const queue = new BoundedClientQueue(
    client,
    options.maxQueueBytes,
    reportFailure,
  );

  const detachFeed = (): void => {
    detached = true;
    removeListener();
    pendingEvents = [];
    pendingByteCount = 0;
  };

  const detach = (): void => {
    detachFeed();
    queue.close();
    const removeAbort = removeAbortListener;
    removeAbortListener = undefined;
    removeAbort?.();
  };

  const cancelBeforeReady = (): void => {
    if (cancellationSettled || attachReady) {
      return;
    }
    cancellationSettled = true;
    rejectCancellation?.(new PaneAttachCancelledError());
    detach();
  };

  const handleAbort = (): void => {
    if (attachReady) {
      detach();
      return;
    }
    cancelBeforeReady();
  };

  function reportFailure(error: unknown): void {
    if (failureReported) {
      return;
    }
    failureReported = true;
    detach();
    try {
      options.onFailure?.(error);
    } catch (callbackError: unknown) {
      const closeReason = callbackError instanceof Error
        ? callbackError.message
        : String(callbackError);
      try {
        client.close(closeReason);
      } catch {
        return;
      }
    }
  }

  const handle: PaneAttachHandle = {
    detach,
    close: detach,
    get pendingEventCount(): number {
      return pendingEvents.length;
    },
  };

  removeAbortListener = registerAbortListener(signal, handleAbort);
  if (signal?.aborted) {
    handleAbort();
    throw new PaneAttachCancelledError();
  }

  const feed = sharedFeedFor(source, ring, options.rebaselineTimeoutMs);
  const previousGeometry = ring.chain?.geometry;
  const recoveryReason: PaneBaselineReason =
    previousGeometry !== undefined &&
    options.geometry !== undefined &&
    (previousGeometry.width !== options.geometry.width || previousGeometry.height !== options.geometry.height)
      ? "resize"
      : "resubscribe";

  const stopWithResync = (reason: PaneResyncReason, cause?: unknown): void => {
    if (detached) {
      return;
    }
    detachFeed();
    epoch = ring.nextEpoch();
    sequence += 1;
    queue.failWithResync({
      type: "pane.resync-required",
      paneId: options.paneId,
      epoch,
      sequence,
      epochReason: resyncEpochReason(reason),
      reason,
    }, options.stalledSendTimeoutMs, reason, cause);
  };

  /** Only a full frame from a greater observation opens an epoch. */
  const acceptFrame = (
    frame: PaneFrame,
    followsLostLeg: boolean,
  ): "baseline" | "continuation" | "skip" => {
    // A replacement connector numbers its observations from one, so this full frame can carry an
    // epoch this attachment has already seen and still be the newer screen (CAI-1893).
    if (followsLostLeg && frame.full) {
      acceptedObservationEpoch = frame.observationEpoch;
      acceptedSequence = frame.sequence;
      acceptedGeometry = frame.geometry;
      return "baseline";
    }
    if (frame.observationEpoch > acceptedObservationEpoch) {
      if (!frame.full) {
        return "skip";
      }
      acceptedObservationEpoch = frame.observationEpoch;
      acceptedSequence = frame.sequence;
      acceptedGeometry = frame.geometry;
      return "baseline";
    }
    if (
      frame.observationEpoch < acceptedObservationEpoch
      || frame.sequence <= acceptedSequence
    ) {
      return "skip";
    }
    acceptedSequence = frame.sequence;
    acceptedGeometry = frame.geometry;
    return "continuation";
  };

  /**
   * A full frame that follows the last one this page was sent, at the same size, is drawn over its
   * screen: Herdr repaints in the middle of a stream, and a filled history is read again.
   */
  const isInStep = ({ renews, frame, followsLostLeg }: PaneFeedFrameEvent): boolean => frame.full
    && followsLostLeg !== true
    && acceptedObservationEpoch === (renews?.observationEpoch ?? frame.observationEpoch)
    && acceptedSequence === (renews?.lastSequence ?? frame.sequence - 1)
    && sameGeometry(acceptedGeometry, frame.geometry)
    && queue.waitingCount === 0;

  const emitFrame = (
    event: PaneFeedFrameEvent,
    acceptance: "baseline" | "continuation",
    redraw = false,
  ): void => {
    if (detached) {
      return;
    }
    if (acceptance === "baseline") {
      epoch = ring.nextEpoch();
    }
    const accepted = queue.enqueue(
      event.frame.bytes.byteLength,
      () => {
        const outputSequence = sequence + 1;
        sequence = outputSequence;
        return {
          type: "pane.output",
          paneId: options.paneId,
          epoch,
          sequence: outputSequence,
          // An in-step page draws this over its screen: full would reset its terminal.
          full: redraw ? false : event.frame.full,
          ...(redraw ? { redraw: true as const } : {}),
          geometry: {
            width: event.frame.geometry.width,
            height: event.frame.geometry.height,
          },
          epochReason: event.epochReason,
          data: encodeBytes(event.frame.bytes),
        };
      },
    );
    if (!accepted) {
      stopWithResync("slow-consumer");
    }
  };

  const onFeedEvent = (event: PaneFeedEvent): void => {
    try {
      if (detached) {
        return;
      }
      if (event.kind === "failure") {
        stopWithResync(event.reason, event.error);
        return;
      }
      if (snapshotPending) {
        if (pendingByteCount + event.frame.bytes.byteLength > options.maxQueueBytes) {
          pendingEvents = [];
          pendingByteCount = 0;
          stopWithResync("slow-consumer");
          return;
        }
        pendingEvents.push(event);
        pendingByteCount += event.frame.bytes.byteLength;
        return;
      }
      const inStep = isInStep(event);
      const acceptance = acceptFrame(event.frame, event.followsLostLeg === true);
      if (acceptance === "skip") {
        return;
      }
      emitFrame(event, inStep ? "continuation" : acceptance, inStep);
    } catch (error: unknown) {
      reportFailure(error);
    }
  };

  const listenerRegistration = feed.addListener(
    onFeedEvent,
    options.geometry,
    recoveryReason,
    options.maxQueueBytes,
  );
  removeFeedListener = listenerRegistration.remove;
  if (detached) {
    removeListener();
  }

  try {
    let chain = listenerRegistration.chain;
    if (chain === undefined) {
      const ready = listenerRegistration.ready;
      void ready.catch(() => undefined);
      chain = cancellationPromise === undefined
        ? await ready
        : await Promise.race([ready, cancellationPromise]);
    }
    if (detached || chain === undefined) {
      attachReady = true;
      return handle;
    }
    acceptedObservationEpoch = chain.observationEpoch;
    acceptedSequence = chain.lastSequence;
    let snapshotBytes = paneChainBytes(chain);
    let snapshotGeometry = chain.geometry;
    let snapshotEpochReason: PaneBaselineReason = chain.reason;
    // Uncommitted until enqueued: a newer full frame arriving now becomes the snapshot.
    for (const pendingEvent of pendingEvents) {
      const pendingFrame = pendingEvent.frame;
      if (!pendingFrame.full || pendingFrame.observationEpoch <= acceptedObservationEpoch) {
        continue;
      }
      acceptedObservationEpoch = pendingFrame.observationEpoch;
      acceptedSequence = pendingFrame.sequence;
      snapshotBytes = pendingFrame.bytes;
      snapshotGeometry = pendingFrame.geometry;
      snapshotEpochReason = pendingEvent.epochReason;
    }
    acceptedGeometry = snapshotGeometry;
    const snapshotMessage: Extract<PaneStreamMessage, { type: "pane.snapshot" }> = {
      type: "pane.snapshot",
      requestId: options.requestId,
      paneId: options.paneId,
      epoch,
      sequence: 0,
      truncated: false,
      full: true,
      geometry: { width: snapshotGeometry.width, height: snapshotGeometry.height },
      epochReason: snapshotEpochReason,
      data: encodeBytes(snapshotBytes),
    };
    const snapshotAccepted = queue.enqueue(
      snapshotBytes.byteLength,
      () => snapshotMessage,
    );
    if (!snapshotAccepted) {
      stopWithResync("slow-consumer");
      attachReady = true;
      return handle;
    }

    snapshotPending = false;
    const eventsToDrain = pendingEvents;
    pendingEvents = [];
    pendingByteCount = 0;
    for (const event of eventsToDrain) {
      const acceptance = acceptFrame(event.frame, event.followsLostLeg === true);
      if (acceptance === "skip") {
        continue;
      }
      emitFrame(event, acceptance);
      if (detached) {
        break;
      }
    }
    attachReady = true;
    return handle;
  } catch (error: unknown) {
    detach();
    throw error;
  }
}
