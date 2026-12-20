import { requireBudgetTransfer, requireNativeBounds, type BudgetTransfer, type NativeBounds } from "./windows-atomic-budget.ts";

const FRAME_VERSION = 1;
export const MAX_FRAME_BYTES = 1_048_576;
export const MAX_DIAGNOSTIC_BYTES = 8_192;
const HEADER_BYTES = 30;
const LENGTH_BYTES = 4;
const RUN_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;
const MAX_UINT64 = (1n << 64n) - 1n;

export const FRAME_KINDS = {
  "server-hello": 1, "client-proof": 2, "server-proof": 3, budget: 4, "budget-bound": 5,
  staged: 6, "staged-ack": 7, terminal: 8, "terminal-ack": 9, fault: 10,
  launch: 11, ready: 12, request: 13, armed: 14, complete: 15, next: 16, "end-input": 17, cancel: 18, permit: 19, resumed: 20,
} as const;
export type FrameKind = keyof typeof FRAME_KINDS;

export type Frame = Readonly<{ kind: FrameKind; runId: string; sequence: bigint; payload: Buffer }>;

const KIND_NAMES = new Map<number, FrameKind>(Object.entries(FRAME_KINDS).map(([name, code]) => [code, name as FrameKind]));
const utf8 = new TextDecoder("utf-8", { fatal: true });

/** Every refusal carries a fixed message: a frame's own bytes never reach an error. */
export class FrameError extends Error {
  public constructor(message: string) {
    super(message);
    this.name = "FrameError";
  }
}

function runIdBytes(runId: string): Buffer {
  if (!RUN_ID.test(runId)) throw new FrameError("run id is not a lowercase GUID");
  return Buffer.from(runId.replaceAll("-", ""), "hex");
}

function requireDiagnostic(kind: FrameKind, payload: Buffer): void {
  if (kind !== "fault") return;
  if (payload.byteLength > MAX_DIAGNOSTIC_BYTES) throw new FrameError("diagnostic is over its limit");
  try {
    utf8.decode(payload);
  } catch {
    throw new FrameError("diagnostic is not UTF-8");
  }
}

/** The bytes after the length prefix: version, kind, run, sequence and payload length, then the payload. */
export function frameBody(frame: Frame): Buffer {
  if (frame.sequence < 1n || frame.sequence > MAX_UINT64) throw new FrameError("sequence is out of range");
  if (frame.payload.byteLength > MAX_FRAME_BYTES - HEADER_BYTES) throw new FrameError("frame is over its limit");
  requireDiagnostic(frame.kind, frame.payload);
  const header = Buffer.alloc(HEADER_BYTES);
  header.writeUInt8(FRAME_VERSION, 0);
  header.writeUInt8(FRAME_KINDS[frame.kind], 1);
  runIdBytes(frame.runId).copy(header, 2);
  header.writeBigUInt64LE(frame.sequence, 18);
  header.writeUInt32LE(frame.payload.byteLength, 26);
  return Buffer.concat([header, frame.payload]);
}

export function encodeFrame(frame: Frame): Buffer {
  const body = frameBody(frame);
  const prefix = Buffer.alloc(LENGTH_BYTES);
  prefix.writeUInt32LE(body.byteLength, 0);
  return Buffer.concat([prefix, body]);
}

/**
 * Reads one direction of a connection. The first malformed byte poisons it: a frame with the wrong run,
 * a repeated, stale or skipped sequence, or lengths that disagree is never handed on.
 * The length prefix is read and checked before anything else is buffered, and at most that length is held.
 * A decoded payload is a view of that body, not a separate copy.
 */
export class FrameDecoder {
  private readonly runId: string;
  private expected: bigint;
  private readonly prefix = Buffer.alloc(LENGTH_BYTES);
  private prefixFilled = 0;
  private body: Buffer | undefined;
  private bodyFilled = 0;
  private failed = false;

  public constructor(runId: string, firstSequence = 1n) {
    runIdBytes(runId);
    this.runId = runId;
    this.expected = firstSequence;
  }

  public push(chunk: Buffer): Frame[] {
    if (this.failed) throw new FrameError("decoder already failed");
    const frames: Frame[] = [];
    try {
      let offset = 0;
      while (offset < chunk.byteLength) {
        if (this.body === undefined) {
          const taken = chunk.copy(this.prefix, this.prefixFilled, offset, Math.min(chunk.byteLength, offset + LENGTH_BYTES - this.prefixFilled));
          this.prefixFilled += taken;
          offset += taken;
          if (this.prefixFilled < LENGTH_BYTES) break;
          const length = this.prefix.readUInt32LE(0);
          if (length < 1 || length > MAX_FRAME_BYTES) throw new FrameError("frame length is out of range");
          this.body = Buffer.alloc(length);
          this.bodyFilled = 0;
        } else {
          const taken = chunk.copy(this.body, this.bodyFilled, offset, Math.min(chunk.byteLength, offset + this.body.byteLength - this.bodyFilled));
          this.bodyFilled += taken;
          offset += taken;
          if (this.bodyFilled === this.body.byteLength) {
            frames.push(this.decodeBody(this.body));
            this.body = undefined;
            this.prefixFilled = 0;
          }
        }
      }
    } catch (error) {
      this.failed = true;
      throw error;
    }
    return frames;
  }

  /** The stream ended: anything half-read is a truncated frame, not a quiet end. */
  public finish(): void {
    if (this.failed || this.prefixFilled > 0 || this.body !== undefined) {
      this.failed = true;
      throw new FrameError("stream ended inside a frame");
    }
  }

  private decodeBody(body: Buffer): Frame {
    if (body.byteLength < HEADER_BYTES) throw new FrameError("frame is shorter than its header");
    if (body.readUInt8(0) !== FRAME_VERSION) throw new FrameError("frame version is not supported");
    const kind = KIND_NAMES.get(body.readUInt8(1));
    if (kind === undefined) throw new FrameError("frame kind is unknown");
    const runId = body.subarray(2, 18).toString("hex");
    const canonical = `${runId.slice(0, 8)}-${runId.slice(8, 12)}-${runId.slice(12, 16)}-${runId.slice(16, 20)}-${runId.slice(20)}`;
    if (canonical !== this.runId) throw new FrameError("frame belongs to another run");
    const sequence = body.readBigUInt64LE(18);
    if (sequence !== this.expected) throw new FrameError("frame is out of sequence");
    if (body.readUInt32LE(26) !== body.byteLength - HEADER_BYTES) throw new FrameError("frame lengths disagree");
    const payload = body.subarray(HEADER_BYTES);
    requireDiagnostic(kind, payload);
    this.expected += 1n;
    return { kind, runId: canonical, sequence, payload };
  }
}

function safeNumber(value: bigint): number {
  if (value > BigInt(Number.MAX_SAFE_INTEGER)) throw new FrameError("integer is out of range");
  return Number(value);
}

/** Budget module limit violations rejected as a FrameError; messages are fixed text and never carry wire bytes. */
function withinLimits<Value>(check: () => Value): Value {
  try {
    return check();
  } catch (error) {
    throw new FrameError(error instanceof Error ? error.message : "payload is outside its limits");
  }
}

export function encodeBudgetPayload(transfer: BudgetTransfer): Buffer {
  const payload = Buffer.alloc(28);
  payload.writeBigUInt64LE(BigInt(transfer.runRemaining), 0);
  payload.writeBigUInt64LE(BigInt(transfer.callerRemaining), 8);
  payload.writeBigUInt64LE(BigInt(transfer.bootstrapRemaining), 16);
  payload.writeUInt32LE(transfer.graceMs, 24);
  return payload;
}

export function decodeBudgetPayload(payload: Buffer): BudgetTransfer {
  if (payload.byteLength !== 28) throw new FrameError("budget payload has the wrong size");
  const transfer = {
    runRemaining: safeNumber(payload.readBigUInt64LE(0)), callerRemaining: safeNumber(payload.readBigUInt64LE(8)),
    bootstrapRemaining: safeNumber(payload.readBigUInt64LE(16)), graceMs: payload.readUInt32LE(24),
  };
  return withinLimits(() => requireBudgetTransfer(transfer));
}

export type BoundFrame = NativeBounds & Readonly<{ nativeOrigin: number }>;

export function encodeBoundPayload(bound: BoundFrame): Buffer {
  const payload = Buffer.alloc(40);
  [bound.nativeOrigin, bound.callerUntil, bound.runUntil, bound.bootstrapUntil, bound.maxCleanupUntil]
    .forEach((value, index) => payload.writeBigUInt64LE(BigInt(value), index * 8));
  return payload;
}

export function decodeBoundPayload(payload: Buffer): BoundFrame {
  if (payload.byteLength !== 40) throw new FrameError("bound payload has the wrong size");
  const [nativeOrigin = 0, callerUntil = 0, runUntil = 0, bootstrapUntil = 0, maxCleanupUntil = 0] = Array.from({ length: 5 }, (_, index) => safeNumber(payload.readBigUInt64LE(index * 8)));
  return withinLimits(() => requireNativeBounds({ nativeOrigin, callerUntil, runUntil, bootstrapUntil, maxCleanupUntil }));
}
