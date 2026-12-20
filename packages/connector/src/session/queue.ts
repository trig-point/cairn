import type { UplinkEpochReason } from "@cairn/contract/fleet";

export type SessionFrame = Readonly<{
  observationEpoch: number;
  sequence: number;
  full: boolean;
  geometry: Readonly<{ width: number; height: number }>;
  bytes: Buffer;
  /** Present on the full frame that opens an epoch; the sidecar ring cannot infer it. */
  epochReason?: UplinkEpochReason;
}>;

/**
 * The uplink leg as the queue sees it. `bufferedBytes` is the transport's own backlog, which is
 * what bounds this session: one connection per session means a congested socket is that session's
 * problem alone, so the depth read here needs no application-level credit protocol.
 */
export interface SessionFrameSink {
  /** The exact payload `send` will write, so the byte ceiling charges what crosses the wire. */
  serialize(frame: SessionFrame): string;
  send(payload: string): void;
  bufferedBytes(): number;
}

export type FrameOffer =
  | Readonly<{ kind: "delivered"; pendingFrames: number; pendingBytes: number }>
  | Readonly<{ kind: "overflow"; pendingFrames: number; pendingBytes: number; bound: "frames" | "bytes" }>;

export type BoundedFrameQueueOptions = Readonly<{
  maxPendingFrames: number;
  maxPendingBytes: number;
  sink: SessionFrameSink;
}>;

export class BoundedFrameQueue {
  private readonly maxPendingFrames: number;
  private readonly maxPendingBytes: number;
  private readonly sink: SessionFrameSink;
  private pendingFrameCount = 0;
  private highWaterFrameCount = 0;
  private highWaterByteCount = 0;

  public constructor(options: BoundedFrameQueueOptions) {
    assertPositiveInteger(options.maxPendingFrames, "maxPendingFrames");
    assertPositiveInteger(options.maxPendingBytes, "maxPendingBytes");
    this.maxPendingFrames = options.maxPendingFrames;
    this.maxPendingBytes = options.maxPendingBytes;
    this.sink = options.sink;
  }

  /**
   * Offers one frame. The bounds are checked BEFORE the write, so an overflow verdict names a
   * session that is already behind rather than one this frame would have put behind.
   */
  public offer(frame: SessionFrame): FrameOffer {
    const bufferedBytes = this.sink.bufferedBytes();
    this.reconcilePendingCount(bufferedBytes);
    if (this.pendingFrameCount >= this.maxPendingFrames) {
      return {
        kind: "overflow",
        pendingFrames: this.pendingFrameCount,
        pendingBytes: bufferedBytes,
        bound: "frames",
      };
    }
    // The transport payload, never the raw frame: base64 and the JSON envelope are roughly half as
    // much again, so charging raw bytes admitted a frame that put the socket over the ceiling.
    const payload = this.sink.serialize(frame);
    if (bufferedBytes + Buffer.byteLength(payload, "utf8") > this.maxPendingBytes) {
      return {
        kind: "overflow",
        pendingFrames: this.pendingFrameCount,
        pendingBytes: bufferedBytes,
        bound: "bytes",
      };
    }
    this.sink.send(payload);
    this.pendingFrameCount += 1;
    const bufferedAfterSend = this.sink.bufferedBytes();
    // The deepest this leg ever got, which is the only way an operator learns a session ran close
    // to its ceiling without ever crossing it.
    this.highWaterFrameCount = Math.max(this.highWaterFrameCount, this.pendingFrameCount);
    this.highWaterByteCount = Math.max(this.highWaterByteCount, bufferedAfterSend);
    this.reconcilePendingCount(bufferedAfterSend);
    return {
      kind: "delivered",
      pendingFrames: this.pendingFrameCount,
      pendingBytes: bufferedAfterSend,
    };
  }

  /**
   * Called when the observation is abandoned. The socket outlives the epoch, so the depth follows
   * the transport's real backlog: assuming zero here understated a leg whose abandoned frames the
   * socket had not written yet, and the next epoch inherited a ceiling it had already spent.
   */
  public reset(): void {
    this.reconcilePendingCount(this.sink.bufferedBytes());
  }

  public get pendingFrames(): number {
    return this.pendingFrameCount;
  }

  /**
   * The low-water mark an overflow waits for: an empty transport. The re-baseline queues behind
   * whatever is already buffered, so sending it any earlier only yields a staler snapshot.
   */
  public get backlogDrained(): boolean {
    return this.sink.bufferedBytes() === 0;
  }

  public get highWater(): Readonly<{ frames: number; bytes: number }> {
    return { frames: this.highWaterFrameCount, bytes: this.highWaterByteCount };
  }

  /**
   * A drained transport has delivered everything, so the frame count follows the byte backlog
   * rather than a per-frame acknowledgement the socket never gives us.
   */
  private reconcilePendingCount(bufferedBytes: number): void {
    if (bufferedBytes === 0) {
      this.pendingFrameCount = 0;
    }
  }
}

function assertPositiveInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value < 1) {
    throw new RangeError(`${name} must be a positive integer, got ${value}`);
  }
}
