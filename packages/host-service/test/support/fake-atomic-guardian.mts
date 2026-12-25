import { PassThrough } from "node:stream";
import { nativeBounds } from "../../src/windows-atomic-budget.ts";
import type { AtomicClientTransport } from "../../src/windows-atomic-client.ts";
import { decodeBudgetPayload, encodeBoundPayload, type Frame, type FrameKind } from "../../src/windows-atomic-frame.ts";
import { ATOMIC_PROTOCOL } from "../../src/windows-atomic-hello.ts";
import { ownerProof, verifyOwnerProof } from "../../src/windows-atomic-proof.ts";

const NATIVE_ORIGIN = 5_000;
const field = (text: string): Buffer => {
  const bytes = Buffer.from(text, "utf8");
  const length = Buffer.alloc(4);
  length.writeUInt32LE(bytes.byteLength);
  return Buffer.concat([length, bytes]);
};

export type FakeOptions = Readonly<{ runId: string; staged?: string; wrongServerProof?: boolean; skipStaged?: boolean; ready?: Buffer; withholdReady?: boolean; helloGuardianPid?: number; failSend?: FrameKind }>;

/** The ready frame for a worker the fake started, with the cutoff a test wants it to name. */
export function readyPayload(cutoff: number): Buffer {
  const ready = Buffer.alloc(20);
  ready.writeUInt32LE(4_002, 0); ready.writeBigUInt64LE(333n, 4); ready.writeBigUInt64LE(BigInt(cutoff), 12);
  return ready;
}

/** The guardian's side of the wire, in memory: it answers the way the real one does and lets a test decide everything else. */
export class FakeGuardian implements AtomicClientTransport {
  public readonly sent: Frame[] = [];
  public readonly stdout = new PassThrough();
  public readonly stderr = new PassThrough();
  public readonly present = new Set<string>();
  public readonly killed: string[] = [];
  public readonly guardianExit: Promise<number | null>;
  public readonly guardianExited: Promise<void>;
  public readonly path: string;
  public clock = 1_000;
  /** What the next armed reply says, when a test wants it to be wrong. */
  public armedId: bigint | undefined;
  public armedUntil = NATIVE_ORIGIN + 100;
  /** While set, a request or next frame gets no armed reply, so the client holds it as sent but not armed. */
  public holdArmed = false;
  public bootstrapped = false;
  /** What happened, in order, on the streams, the disk look and the acknowledgement. */
  public readonly events: string[] = [];
  private readonly inbox: Frame[] = [];
  private waiting: Readonly<{ resolve: (frame: Frame) => void; reject: (error: Error) => void }> | undefined;
  private closed = false;
  private sequence = 1n;
  private secret: Buffer = Buffer.alloc(0);
  private clientChallenge: Buffer = Buffer.alloc(0);
  private readonly serverChallenge = Buffer.alloc(32, 9);
  private readonly timers: { until: number; expire: () => void; cancelled: boolean }[] = [];
  private exitResolve: (code: number | null) => void = () => undefined;
  private readonly options: FakeOptions;

  public constructor(options: FakeOptions) {
    this.options = options;
    this.path = options.staged ?? "C:\\sessions\\atomic\\run";
    this.guardianExit = new Promise((resolve) => { this.exitResolve = resolve; });
    this.guardianExited = this.guardianExit.then(() => undefined);
    this.stdout.on("end", () => this.events.push("stdout-end"));
    this.stderr.on("end", () => this.events.push("stderr-end"));
  }

  public bootstrap(secret: Buffer): void {
    this.secret = secret;
    this.bootstrapped = true;
    const hello = Buffer.alloc(64);
    hello.writeUInt32LE(this.options.helloGuardianPid ?? 4_001, 0); hello.writeBigUInt64LE(111n, 4); hello.writeUInt32LE(4_000, 12); hello.writeBigUInt64LE(222n, 16);
    hello.writeBigUInt64LE(BigInt(NATIVE_ORIGIN), 24); this.serverChallenge.copy(hello, 32);
    this.push("server-hello", hello);
  }

  public random(size: number): Buffer { return Buffer.alloc(size, 3); }
  public now(): number { return this.clock; }
  public verifyStaged = (): Promise<void> => Promise.resolve();
  public directoryAbsent = (path: string): Promise<boolean> => { this.events.push("directory-look"); return Promise.resolve(!this.present.has(path)); };
  public killGuardian(): void { this.killed.push("killed"); this.closeWire(); this.exitResolve(null); }

  public after(until: number, expire: () => void): () => void {
    const timer = { until, expire, cancelled: false };
    this.timers.push(timer);
    return () => { timer.cancelled = true; };
  }

  public advance(milliseconds: number): void {
    this.clock += milliseconds;
    for (const timer of this.timers) if (!timer.cancelled && timer.until <= this.clock) { timer.cancelled = true; timer.expire(); }
  }

  public receive(): Promise<Frame> {
    const queued = this.inbox.shift();
    if (queued !== undefined) return Promise.resolve(queued);
    if (this.closed) return Promise.reject(new Error("the pipe is closed"));
    return new Promise((resolve, reject) => { this.waiting = { resolve, reject }; });
  }

  public push(kind: FrameKind, payload: Buffer): void {
    if (this.closed) return;
    const frame = { kind, runId: this.options.runId, sequence: this.sequence++, payload };
    const waiting = this.waiting;
    this.waiting = undefined;
    if (waiting === undefined) this.inbox.push(frame); else waiting.resolve(frame);
  }

  public closeWire(): void {
    this.closed = true;
    const waiting = this.waiting;
    this.waiting = undefined;
    waiting?.reject(new Error("the pipe is closed"));
  }

  public finish(status: number, workerExit = 0, removed = 1, cleanupUntil = 6_000): void {
    const payload = Buffer.alloc(14);
    payload.writeUInt8(status, 0); payload.writeBigUInt64LE(BigInt(cleanupUntil), 1); payload.writeUInt32LE(workerExit, 9); payload.writeUInt8(removed, 13);
    this.push("terminal", payload);
  }

  public endStreams(): void { this.stdout.end(); this.stderr.end(); }
  /** Both streams close without reaching end of file, the way a destroyed pipe does. */
  public destroyStreams(): void { this.stdout.destroy(); this.stderr.destroy(); }
  public fault(text = "diagnostic"): void { this.push("fault", Buffer.from(text, "utf8")); }
  public exit(code: number): void { this.exitResolve(code); }
  public kinds(): FrameKind[] { return this.sent.map((frame) => frame.kind); }

  public send(frame: Frame): void {
    if (frame.kind === this.options.failSend) throw new Error("the pipe is broken");
    this.sent.push(frame);
    if (frame.kind === "terminal-ack") this.events.push("terminal-ack");
    if (frame.kind === "client-proof") {
      this.clientChallenge = Buffer.from(frame.payload.subarray(0, 32));
      const transcript = { protocol: ATOMIC_PROTOCOL, runId: this.options.runId, owner: { pid: 4_000, birth: 222n }, guardian: { pid: 4_001, birth: 111n }, nativeOrigin: NATIVE_ORIGIN, serverChallenge: this.serverChallenge, clientChallenge: this.clientChallenge };
      if (!verifyOwnerProof("client", this.secret, transcript, Buffer.from(frame.payload.subarray(32)))) { this.closeWire(); return; }
      const proof = ownerProof("server", this.secret, transcript);
      this.push("server-proof", this.options.wrongServerProof === true ? Buffer.alloc(32, 1) : proof);
    } else if (frame.kind === "budget") {
      const bounds = nativeBounds(NATIVE_ORIGIN, decodeBudgetPayload(frame.payload));
      this.push("budget-bound", encodeBoundPayload({ nativeOrigin: NATIVE_ORIGIN, ...bounds }));
      this.present.add(this.path);
      if (this.options.skipStaged !== true) this.push("staged", Buffer.concat([field(this.path), field("C:\\sessions\\atomic")]));
    } else if (frame.kind === "launch") {
      if (this.options.withholdReady !== true) this.push("ready", this.options.ready ?? readyPayload(NATIVE_ORIGIN + 5_000));
    } else if ((frame.kind === "request" || frame.kind === "next") && !this.holdArmed) {
      this.arm(frame);
    }
  }

  /** Sends the armed reply for a request or next frame, the one `holdArmed` withholds. */
  public arm(frame: Frame): void {
    const offset = frame.kind === "next" ? 8 : 0;
    const armed = Buffer.alloc(16);
    armed.writeBigUInt64LE(this.armedId ?? frame.payload.readBigUInt64LE(offset), 0); armed.writeBigUInt64LE(BigInt(this.armedUntil), 8);
    this.push("armed", armed);
  }
}
