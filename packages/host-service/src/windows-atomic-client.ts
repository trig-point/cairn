import type { Readable } from "node:stream";
import { acceptCutoff, budgetTransfer, nodeBounds, validateSessionBudget, type SessionBudget } from "./windows-atomic-budget.ts";
import { decodeBoundPayload, encodeBudgetPayload, type BoundFrame, type Frame, type FrameKind } from "./windows-atomic-frame.ts";
import { ownerTranscript, parseServerHello } from "./windows-atomic-hello.ts";
import { ownerProof, verifyOwnerProof } from "./windows-atomic-proof.ts";
import { launchPayload, requestPayload, targetLaunchPayload, type AtomicTarget } from "./windows-atomic-request.ts";
import { atomicResult, createCloser, refuseStart, type AtomicObservations, type AtomicReceiptFacts, type AtomicResult, type AtomicTerminal } from "./windows-atomic-result.ts";
import { decodeStaged, type StagedDirectory } from "./windows-atomic-staged.ts";
import { ATOMIC_TERMINAL_STATUS, readAtomicTerminal, terminalAck } from "./windows-atomic-terminal.ts";

/** Everything the client needs from the outside: the guardian's pipe and output, its exit, the clock and Node's own look at the disk. */
export type AtomicClientTransport = Readonly<{
  /** Feeds the 32-byte secret to the guardian's stdin and closes it. */
  bootstrap(secret: Buffer): void;
  send(frame: Frame): void;
  /** The next frame from the guardian, in order; rejects once the pipe is closed. */
  receive(): Promise<Frame>;
  stdout: Readable;
  stderr: Readable;
  /** Settles when the direct guardian child has exited. */
  guardianExit: Promise<number | null>;
  /** Settles only on the guardian's real exit event. */
  guardianExited: Promise<void>;
  killGuardian(): void;
  now(): number;
  /** Calls `expire` once the clock reaches `until`, unless the returned cancel runs first. */
  after(until: number, expire: () => void): () => void;
  random(size: number): Buffer;
  verifyStaged(staged: StagedDirectory): Promise<void>;
  directoryAbsent(path: string): Promise<boolean>;
}>;

export type AtomicSessionOptions = Readonly<{
  runId: string;
  budget: SessionBudget;
  /** The clock sample the caller already charged its budget to; defaults to the transport's clock at the call. */
  origin?: number;
}> & (
  | Readonly<{ source: string; wholeScriptBudgetMs?: number; target?: never; beforeResume?: never }>
  | Readonly<{ target: AtomicTarget; beforeResume(identity: AtomicLaunchIdentity, process: AtomicLaunchProcess): void | Promise<void>; source?: never; wholeScriptBudgetMs?: never }>
);

/** The suspended worker the guardian verified, and the native cutoff in force when it published this. */
type AtomicWorker = Readonly<{ pid: number; birth: bigint; cutoff: number }>;
export type AtomicLaunchIdentity = Readonly<{
  runId: string;
  worker: AtomicWorker;
  holder: Readonly<{ pid: number; birth: bigint }>;
}>;

type AtomicOutput = Readonly<{ stdout: Readable; stderr: Readable }>;
type AtomicLaunchProcess = AtomicOutput & Readonly<{ signal: AbortSignal; guardian: Readonly<{ pid: number; exited: Promise<void> }> }>;

export type AtomicSession = AtomicOutput & Readonly<{
  worker: AtomicWorker;
  request(input: Buffer, budgetMs: number): Promise<void>;
  next(input: Buffer, budgetMs: number): Promise<void>;
  complete(): void;
  endInput(): void;
  cancel(): void;
  /** Fixed text saying why the session stopped working; undefined while it works. */
  fault(): string | undefined;
  /** Settles once the guardian has ended the session, without closing the worker's input the way `close` does. */
  ended: Promise<void>;
  close(operationError?: unknown): Promise<AtomicReceiptFacts>;
}>;

export type AtomicOpenFailure = "greeting" | "proof" | "bounds" | "staging" | "launch" | "closed";

const OPEN_MESSAGES: Readonly<Record<AtomicOpenFailure, string>> = {
  greeting: "The Windows session greeting was invalid",
  proof: "The Windows session did not prove its identity",
  bounds: "The Windows session bounds were invalid",
  staging: "The Windows session staging was refused",
  launch: "The Windows session did not start the worker",
  closed: "The Windows session closed while opening",
};

type AtomicOpenStage = Extract<FrameKind, "server-hello" | "server-proof" | "budget-bound" | "staged" | "ready">;

/** Carries only fixed words: no frame, source or secret byte reaches it. */
export class AtomicOpenError extends Error {
  public readonly reason: AtomicOpenFailure;

  public readonly waitingFor: AtomicOpenStage | undefined;

  public constructor(reason: AtomicOpenFailure, waitingFor?: AtomicOpenStage) {
    super(OPEN_MESSAGES[reason]);
    this.name = "AtomicOpenError";
    this.reason = reason;
    this.waitingFor = waitingFor;
  }
}

type CutoffWindow = Readonly<{ startedAt: number; maxCleanupUntil: number }>;

/** A cutoff on the guardian's clock, or undefined when it lies outside the window on either side. */
function cutoffWithin(cutoff: bigint | number, window: CutoffWindow): number | undefined {
  try { return acceptCutoff(Number(cutoff), window); } catch { return undefined; }
}

/** The ready frame is exactly 20 bytes: worker id, worker creation time, effective cutoff on the guardian's clock. */
function readReady(payload: Buffer, window: CutoffWindow): AtomicWorker {
  if (payload.byteLength !== 20) throw new AtomicOpenError("launch");
  const pid = payload.readUInt32LE(0), birth = payload.readBigUInt64LE(4), cutoff = cutoffWithin(payload.readBigUInt64LE(12), window);
  if (pid < 1 || birth < 1n || cutoff === undefined) throw new AtomicOpenError("launch");
  return { pid, birth, cutoff };
}

function readLaunchIdentity(runId: string, payload: Buffer, guardianPid: number, window: CutoffWindow): AtomicLaunchIdentity {
  if (payload.byteLength !== 32) throw new AtomicOpenError("launch");
  const worker = readReady(payload.subarray(0, 20), window);
  const pid = payload.readUInt32LE(20), birth = payload.readBigUInt64LE(24);
  if (pid === 0 || pid === worker.pid || pid === guardianPid || birth === 0n) throw new AtomicOpenError("launch");
  return { runId, worker, holder: { pid, birth } };
}

async function waitForLaunchStep(step: () => void | Promise<void>, interrupted: Promise<false>): Promise<void> {
  const done = await Promise.race([Promise.resolve(step()).then(() => true as const), interrupted]);
  if (!done) throw new AtomicOpenError("launch");
}

/** True at end of file; false for a stream that was destroyed or closed without reaching it. */
function reachesEnd(stream: Readable): Promise<boolean> {
  return new Promise((resolve) => {
    if (stream.readableEnded) { resolve(true); return; }
    if (stream.destroyed) { resolve(false); return; }
    stream.once("end", () => resolve(true));
    stream.once("close", () => resolve(stream.readableEnded));
    stream.once("error", () => resolve(false));
  });
}

const u64 = (value: number): Buffer => {
  const bytes = Buffer.alloc(8);
  bytes.writeBigUInt64LE(BigInt(value));
  return bytes;
};

type SendFrame = (kind: FrameKind, payload: Buffer) => void;
type ExpectFrame = (kind: AtomicOpenStage, failure: AtomicOpenFailure) => Promise<Frame>;

async function startWorker(
  options: AtomicSessionOptions, transport: AtomicClientTransport, send: SendFrame, expect: ExpectFrame,
  origin: number, budget: SessionBudget, launch: Buffer, verifyStaged: (staged: StagedDirectory) => Promise<boolean>,
): Promise<Readonly<{ guardianPid: number; window: BoundFrame; staged: StagedDirectory; ready: Frame }>> {
  const secret = transport.random(32), clientChallenge = transport.random(32);
  transport.bootstrap(secret);
  const greeting = await expect("server-hello", "greeting");
  const hello = (() => {
    try {
      const parsed = parseServerHello(greeting);
      const transcript = ownerTranscript(options.runId, parsed, clientChallenge);
      return { parsed, transcript, proof: ownerProof("client", secret, transcript) };
    } catch { throw new AtomicOpenError("greeting"); }
  })();
  send("client-proof", Buffer.concat([clientChallenge, hello.proof]));
  if (!verifyOwnerProof("server", secret, hello.transcript, (await expect("server-proof", "proof")).payload)) throw new AtomicOpenError("proof");
  send("budget", encodeBudgetPayload(budgetTransfer(origin, transport.now(), budget)));
  const bound = await expect("budget-bound", "bounds");
  let window: BoundFrame;
  try { window = decodeBoundPayload(bound.payload); } catch { throw new AtomicOpenError("bounds"); }
  if (window.nativeOrigin !== hello.parsed.nativeOrigin) throw new AtomicOpenError("bounds");
  const stagedFrame = await expect("staged", "staging");
  let staged: StagedDirectory;
  try {
    staged = decodeStaged(stagedFrame.payload);
    if (!await verifyStaged(staged)) throw new Error("the staging check did not finish");
  } catch { throw new AtomicOpenError("staging"); }
  send("staged-ack", u64(Number(stagedFrame.sequence)));
  send("launch", launch);
  const ready = await expect("ready", "launch");
  return { guardianPid: hello.parsed.guardianPid, window, staged, ready };
}

/** Runs the owner side of one session: proof, budget, staging, launch, then requests until the guardian's terminal frame. */
export async function openAtomicSession(options: AtomicSessionOptions, transport: AtomicClientTransport): Promise<AtomicSession> {
  const origin = options.origin ?? transport.now();
  let sequence = 1n;
  const send = (kind: FrameKind, payload: Buffer): void => transport.send({ kind, runId: options.runId, sequence: sequence++, payload });
  const expect = async (kind: AtomicOpenStage, failure: AtomicOpenFailure): Promise<Frame> => {
    const frame = await transport.receive().catch(() => { throw new AtomicOpenError("closed", kind); });
    if (frame.kind !== kind) throw new AtomicOpenError(failure, kind);
    return frame;
  };
  let killed = false;
  const kill = (): void => {
    if (killed) return;
    killed = true;
    transport.killGuardian();
  };
  const refuse = (reason: AtomicOpenFailure): AtomicOpenError => {
    kill();
    return new AtomicOpenError(reason);
  };

  let budget: SessionBudget;
  let launch: Buffer;
  try { budget = validateSessionBudget(options.budget); } catch { throw refuse("bounds"); }
  const beforeResume = options.beforeResume;
  if (options.target === undefined ? beforeResume !== undefined : typeof beforeResume !== "function") throw refuse("launch");
  try {
    launch = options.target === undefined ? launchPayload(options.source, options.wholeScriptBudgetMs) : targetLaunchPayload(options.target);
  } catch { throw refuse("launch"); }
  const bounds = nodeBounds(origin, budget);

  let faultText: string | undefined;
  let outstanding: number | undefined;
  let lastId = 0;
  let inputEnded = false, cancelSent = false, sessionEnded = false, hardBoundHit = false, terminalVerified = false;
  let pending: Readonly<{ id: number; resolve(): void; reject(error: Error): void }> | undefined;
  const abandon = (text: string): void => {
    const waiting = pending;
    pending = undefined;
    waiting?.reject(new Error(text));
  };

  // Watched from the start: an end of file that comes before the terminal frame must still count.
  const stdoutEnded = reachesEnd(transport.stdout), stderrEnded = reachesEnd(transport.stderr);

  let cancelHardBound = (): void => undefined;
  const hardBound = new Promise<void>((resolve) => {
    cancelHardBound = transport.after(bounds.localHardUntil, () => {
      hardBoundHit = true;
      abandon("The Windows session ran past its deadline");
      kill();
      resolve();
    });
  });
  /** A wait that loses to the hard bound, or finishes after it, yields nothing: a late observation cannot confirm a session. */
  const within = async <Value>(wait: Promise<Value>): Promise<Value | undefined> => {
    const value = await Promise.race([wait, hardBound.then(() => undefined)]);
    return hardBoundHit ? undefined : value;
  };
  const bootstrapExpired = Promise.withResolvers<void>();
  let offer: Frame | undefined;
  const cancelBootstrap = transport.after(bounds.armedUntil, () => {
    bootstrapExpired.resolve();
    if (offer === undefined && !hardBoundHit) kill();
  });

  let opened: Awaited<ReturnType<typeof startWorker>>;
  let worker: AtomicWorker;
  let identity: AtomicLaunchIdentity | undefined;
  try {
    opened = await startWorker(options, transport, send, expect, origin, budget, launch,
      async (staged) => (await within(transport.verifyStaged(staged).then(() => true))) === true);
    const { ready, window, guardianPid } = opened;
    const readyWindow = { startedAt: window.nativeOrigin, maxCleanupUntil: window.maxCleanupUntil };
    if (options.target === undefined) {
      worker = readReady(ready.payload, readyWindow);
      cancelBootstrap();
    } else {
      identity = readLaunchIdentity(options.runId, ready.payload, guardianPid, readyWindow);
      worker = identity.worker;
      offer = ready;
    }
  } catch (error) {
    cancelBootstrap();
    cancelHardBound();
    kill();
    throw error instanceof AtomicOpenError ? error : new AtomicOpenError("closed");
  }
  const { window, staged } = opened;
  const runUntil = String(window.runUntil);

  const fail = (text: string): void => {
    faultText ??= text;
    abandon(text);
    kill();
  };
  const absent = (): Promise<boolean> => Promise.resolve().then(() => transport.directoryAbsent(staged.path)).catch(() => false);

  const settle = async (terminalFrame: Frame | undefined): Promise<AtomicResult> => {
    sessionEnded = true;
    abandon("The Windows session ended with a request outstanding");
    let terminal: AtomicTerminal | undefined;
    let drained: boolean | undefined, before: boolean | undefined, acknowledged = false;
    if (terminalFrame !== undefined) {
      try {
        const parsed = readAtomicTerminal(terminalFrame);
        if (cutoffWithin(parsed.cleanupUntil, { startedAt: window.nativeOrigin, maxCleanupUntil: window.maxCleanupUntil }) === undefined) throw new Error("cleanup cutoff is outside the run window");
        terminal = { status: parsed.status, workerExit: parsed.workerExit, filesRemoved: parsed.status !== ATOMIC_TERMINAL_STATUS.unconfirmed, folderRemoved: parsed.folderRemoved };
        terminalVerified = true;
        transport.stdout.resume();
        transport.stderr.resume();
        drained = (await within(Promise.all([stdoutEnded, stderrEnded])))?.every(Boolean) === true;
        before = drained ? await within(absent()) : undefined;
        if (before === true && !hardBoundHit) {
          // A failed send leaves the frame as read; only the acknowledgement is missing.
          let unsent: unknown;
          try { transport.send(terminalAck(terminalFrame, sequence++)); } catch (error) { unsent = error; }
          acknowledged = unsent === undefined;
        }
      } catch {
        terminal = undefined;
      }
    }
    // A fault the guardian reported must not end in a clean receipt, so fault() and close() agree.
    if (faultText !== undefined && terminal?.status === ATOMIC_TERMINAL_STATUS.normal) terminal = { ...terminal, status: ATOMIC_TERMINAL_STATUS.fault };
    const exit = hardBoundHit ? undefined : await within(transport.guardianExit);
    const after = exit === 0 ? await within(absent()) : undefined;
    const seen: AtomicObservations = {
      guardianExitedClean: exit === 0 && !hardBoundHit, supervisorSignaled: terminal !== undefined && terminal.status !== ATOMIC_TERMINAL_STATUS.unconfirmed,
      pathAbsentBeforeAck: before, pathAbsentAfterExit: after, streamsDrained: drained, terminalAcknowledged: acknowledged,
    };
    return atomicResult(terminal, seen, runUntil);
  };

  // An armed cutoff is the smaller of the run cutoff and the request's own, so it never passes the run cutoff.
  const armedWindow: CutoffWindow = { startedAt: window.nativeOrigin, maxCleanupUntil: window.runUntil };
  const resumed = Promise.withResolvers<void>();
  let permitSent = false;
  let permitAcknowledged = false;
  const finished = (async (): Promise<AtomicResult> => {
    try {
      for (;;) {
        let frame: Frame;
        try { frame = await transport.receive(); } catch { return await settle(undefined); }
        if (frame.kind === "terminal") return await settle(frame);
        if (frame.kind === "resumed" && offer !== undefined && permitSent && !permitAcknowledged && frame.payload.equals(offer.payload)) {
          if (faultText !== undefined || transport.now() >= bounds.armedUntil) { bootstrapExpired.resolve(); continue; }
          permitAcknowledged = true;
          cancelBootstrap();
          resumed.resolve();
          continue;
        }
        const armed = frame.kind === "armed" && frame.payload.byteLength === 16 && pending !== undefined && frame.payload.readBigUInt64LE(0) === BigInt(pending.id)
          && cutoffWithin(frame.payload.readBigUInt64LE(8), armedWindow) !== undefined;
        if (armed && pending !== undefined) { const waiting = pending; pending = undefined; waiting.resolve(); continue; }
        if (frame.kind !== "fault") fail("The Windows session broke its protocol");
        else { faultText ??= "The Windows session reported a fault"; abandon(faultText); }
      }
    } finally {
      cancelHardBound();
    }
  })();

  const live = (): boolean => faultText === undefined && !cancelSent && !sessionEnded && !hardBoundHit;
  const accepting = (): boolean => live() && !inputEnded;
  const inFlight = (): boolean => pending !== undefined || outstanding !== undefined;

  const arm = (kind: "request" | "next", input: Buffer, budgetMs: number): Promise<void> => {
    if (!accepting()) return Promise.reject(new Error("The Windows session is not accepting requests"));
    if (pending !== undefined || (kind === "request") !== (outstanding === undefined)) return Promise.reject(new Error("The Windows session request is out of order"));
    const id = ++lastId;
    if (!Number.isSafeInteger(id)) return Promise.reject(new Error("The Windows session ran out of request ids"));
    let payload: Buffer;
    try { payload = requestPayload(BigInt(id), budgetMs, input, kind === "next" && outstanding !== undefined ? BigInt(outstanding) : undefined); } catch { return Promise.reject(new Error("The Windows session request is invalid")); }
    const armed = new Promise<void>((resolve, reject) => { pending = { id, resolve, reject }; }).then(() => { outstanding = id; });
    try { send(kind, payload); } catch { fail("The Windows session could not send a frame"); }
    return armed;
  };

  const closer = createCloser(() => finished);
  async function permitWorker(
    ready: Frame, launchIdentity: AtomicLaunchIdentity, record: NonNullable<AtomicSessionOptions["beforeResume"]>,
  ): Promise<void> {
    const controller = new AbortController();
    const interrupted = Promise.race([bootstrapExpired.promise, finished]).then(() => false as const);
    try {
      await waitForLaunchStep(() => record(launchIdentity, {
        signal: controller.signal, stdout: transport.stdout, stderr: transport.stderr,
        guardian: { pid: opened.guardianPid, exited: transport.guardianExited },
      }), interrupted);
      if (transport.now() >= bounds.armedUntil || !live()) throw new AtomicOpenError("launch");
      permitSent = true;
      send("permit", ready.payload);
      await Promise.race([resumed.promise, interrupted]);
      // A resumed program may have ended before this runs; with a verified terminal that is an ordinary end.
      const ended = terminalVerified && !hardBoundHit;
      if (!permitAcknowledged || !ended && (transport.now() >= bounds.armedUntil || !live())) throw new AtomicOpenError("launch");
    } catch (error) {
      controller.abort();
      if (!cancelSent && !sessionEnded && !hardBoundHit) {
        cancelSent = true;
        try { send("cancel", Buffer.alloc(0)); } catch { kill(); }
      }
      const stopWaiting = transport.after(Math.min(bounds.localHardUntil, transport.now() + budget.graceMs), kill);
      try {
        await refuseStart(finished, error instanceof Error ? error : new AtomicOpenError("launch"));
      } finally { stopWaiting(); }
    } finally {
      cancelBootstrap();
    }
  }
  if (offer !== undefined && identity !== undefined && beforeResume !== undefined) await permitWorker(offer, identity, beforeResume);
  return {
    worker, stdout: transport.stdout, stderr: transport.stderr,
    request: (input, budgetMs) => arm("request", input, budgetMs),
    next: (input, budgetMs) => arm("next", input, budgetMs),
    complete: () => {
      if (!accepting()) throw new Error("The Windows session is not accepting input");
      if (pending !== undefined || outstanding === undefined) throw new Error("The Windows session has no request to complete");
      send("complete", u64(outstanding));
      outstanding = undefined;
    },
    endInput: () => {
      if (!accepting()) throw new Error("The Windows session is not accepting input");
      if (inFlight()) throw new Error("The Windows session input cannot end with a request outstanding");
      inputEnded = true;
      send("end-input", Buffer.alloc(0));
    },
    cancel: () => {
      if (!live()) return;
      cancelSent = true;
      send("cancel", Buffer.alloc(0));
    },
    fault: () => faultText,
    ended: finished.then(() => undefined, () => undefined),
    close: (operationError) => {
      if (live() && !inputEnded) {
        // The guardian refuses end of input while a request is in flight, armed or not, so that case is a cancel.
        if (inFlight()) { cancelSent = true; send("cancel", Buffer.alloc(0)); } else { inputEnded = true; send("end-input", Buffer.alloc(0)); }
      }
      return closer.close(operationError);
    },
  };
}
