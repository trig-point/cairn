import { spawn, type ChildProcess } from "node:child_process";
import { Writable } from "node:stream";
import type { SeatOutcome } from "@cairn/contract/review-panel";
import { rememberReviewPreparation, reviewProcessBaseline } from "./seat-process-ownership.ts";
import { inspectReviewProcess, retryIncompleteCensus, reviewProcessCensus, signalCalibrationProcess, type ReviewProcessRows } from "./review-admission/calibration-processes.ts";
import { runWindowsReviewJob } from "./review-job-windows.ts";

const ROW_LIMIT = 1024 * 1024;
const STREAM_LIMIT = 128 * ROW_LIMIT;
const DIAGNOSTIC_LIMIT = 16 * 1024;
export const DRAIN_MS = 3000;
export const DRAIN_PROBE_MS = 25;

/** The clock an unwindowed seat drains on; a test steps it instead of waiting for drain deadlines in real time (CAI-6325). */
export type SeatDrainClock = Readonly<{ now(): number; schedule(delayMs: number, callback: () => void): () => void }>;

const realDrainClock: SeatDrainClock = {
  now: () => performance.now(),
  schedule(delayMs, callback) {
    const timer = setTimeout(callback, delayMs);
    return () => clearTimeout(timer);
  },
};

export type SeatProcessWindow = Readonly<{ now(): number; executeUntil: number; drainUntil: number; drainDeadline?: () => number; schedule?: (deadline: number, callback: () => void) => () => void }>;

export interface CliSeatCommand {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  input?: string;
  windowsDeadline?: number;
  readProcessRows?: ReviewProcessRows | undefined;
  drainClock?: SeatDrainClock | undefined;
  onProgress?(): void;
}

interface CliSeatExit {
  code: number | null;
  diagnostic: string;
  droppedRow: boolean;
}

export interface CliSeatCapture {
  record(line: string): void;
  finish(exit: CliSeatExit): SeatOutcome;
  readonly buffers?: { readonly limit: number; stdout: (chunk: Buffer) => void; stderr: (chunk: Buffer) => void };
}

export type SeatLaunchRecord = ((pid: number | undefined, birth?: string | null) => void) & { readonly paid?: true };

export type SeatProcessGate = (<TResult>(
  start: (record: SeatLaunchRecord) => TResult,
  role?: "preparation" | "seat",
) => Promise<Awaited<TResult>>) & {
  readonly windowsPreparation?: { readonly deadline: number; unverifiedDrain(): void };
};

export function reviewPreparation(gate: SeatProcessGate | undefined, signal: AbortSignal, unverifiedDrain?: () => void) {
  return gate && { signal, gate, ...(unverifiedDrain && { unverifiedDrain }) };
}

export interface ReviewPreparation {
  readonly command: string;
  readonly args: string[];
  readonly cwd: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly input?: string;
  readonly limit: number;
  readonly stderrFallback?: true;
  readonly rejectStderr?: true;
  readonly seatExit?: (code: number | null, diagnostic: string) => void;
  readonly unverifiedDrain?: (() => void) | undefined;
  readonly windowsDeadline?: number;
  readonly checkLaunch?: (() => void) | undefined;
}

export function reviewProcessCommand(command: string, args: readonly string[], permitFd: 3 | 4 | undefined) {
  // The target can exit before its native identity is recorded.
  return permitFd === undefined ? { command, args } : { command: "/bin/sh", args: ["-c",
    `IFS= read -r permit <&${permitFd} && [ "$permit" = go ] || exit 125; exec ${permitFd}<&-; exec "$@"`, "cairn", command, ...args] };
}

export function releaseReviewProcess(child: ChildProcess, fd: 3 | 4, failed: (error: Error) => void): void {
  const permit = child.stdio[fd];
  if (!(permit instanceof Writable)) throw new Error("Review process could not start");
  permit.on("error", failed);
  permit.end("go\n");
}

export function preparationGroupGone(pid: number): boolean {
  try { process.kill(-pid, 0); return false; }
  catch (error: unknown) { return (error as NodeJS.ErrnoException).code === "ESRCH"; }
}

function signalReviewGroup(pid: number, kind: NodeJS.Signals): void {
  try { process.kill(-pid, kind); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

export function stopReviewGroup(pid: number): () => void {
  signalReviewGroup(pid, "SIGTERM");
  const escalation = setTimeout(() => { try { signalReviewGroup(pid, "SIGKILL"); } catch { /* Drain still needs proof. */ } }, DRAIN_MS / 3);
  return () => clearTimeout(escalation);
}

export async function runGatewayReview(launch: CliSeatCommand, signal: AbortSignal, gate: SeatProcessGate,
  capture: CliSeatCapture): Promise<SignedInReviewResult & { canRemoveScratch: boolean }> {
  let canRemoveScratch = true;
  let code: number | null = null;
  let diagnostic = "";
  try {
    const output = await runReviewPreparation({ ...launch, limit: STREAM_LIMIT,
      seatExit: (status, stderr) => { code = status; diagnostic = stderr; },
      unverifiedDrain: () => { canRemoveScratch = false; } }, signal, gate, "seat");
    const reader = lineReader(capture);
    reader.push(output);
    return { outcome: capture.finish({ code, diagnostic, droppedRow: reader.finish() }), timedOut: false, canRemoveScratch };
  } catch (error) {
    const timedOut = signal.reason instanceof DOMException && signal.reason.name === "TimeoutError";
    const outcome: SeatOutcome = (error as NodeJS.ErrnoException).code === "ENOBUFS"
      ? { status: "truncated", reason: "CLI output exceeded the stream limit", usage: null }
      : signal.aborted ? { status: "no_output", reason: "CLI seat stopped", usage: null }
        : { status: "harness_error", reason: "CLI seat reported a failure" };
    return { outcome, timedOut, canRemoveScratch };
  }
}

function runWindowsPreparation(options: ReviewPreparation, signal: AbortSignal, gate: SeatProcessGate,
  role: NonNullable<Parameters<SeatProcessGate>[1]>): Promise<Buffer> {
  const preparation = gate.windowsPreparation;
  return gate(async record => {
    if (!preparation) {
      record(undefined);
      throw new Error("Windows review preparation requires admission and a deadline");
    }
    const stdout: Buffer[] = [], stderr: Buffer[] = [];
    let size = 0;
    const job = await runWindowsReviewJob({
      ...options, record, deadline: Math.min(preparation.deadline, options.windowsDeadline ?? preparation.deadline),
      capture(streams, fail) {
        const receive = (chunks: Buffer[]) => (chunk: Buffer) => {
          size += chunk.length;
          if (size <= options.limit) chunks.push(chunk);
          else fail(Object.assign(new Error("Review preparation output exceeded its limit"), { code: "ENOBUFS" }));
        };
        streams.stdout.on("data", receive(stdout));
        if (options.stderrFallback || options.rejectStderr || options.seatExit) streams.stderr.on("data", receive(stderr));
        else streams.stderr.resume();
      },
    }, signal);
    if (!job.drained) {
      options.unverifiedDrain?.();
      preparation.unverifiedDrain();
      throw new Error("Review preparation exit unverified", { cause: job.failure });
    }
    if (job.failure !== undefined) {
      throw job.failure instanceof Error ? job.failure : new Error("Review preparation failed", { cause: job.failure });
    }
    if (!job.started || signal.aborted || (job.code !== 0 && !options.seatExit)) {
      throw Object.assign(new Error("Review preparation failed", { cause: signal.reason }), { code: job.code });
    }
    if (options.rejectStderr && stderr.length) throw new Error("Review preparation emitted a warning");
    options.seatExit?.(job.code, Buffer.concat(stderr).subarray(-DIAGNOSTIC_LIMIT).toString("utf8"));
    return Buffer.concat(options.stderrFallback && !stdout.length ? stderr : stdout);
  }, role);
}

export function runReviewPreparation(options: ReviewPreparation, signal: AbortSignal, gate: SeatProcessGate,
  role: NonNullable<Parameters<SeatProcessGate>[1]> = "preparation"): Promise<Buffer> {
  if (process.platform === "win32") return runWindowsPreparation(options, signal, gate, role);
  return gate(record => new Promise<Buffer>((resolve, reject) => {
    if (signal.aborted) { recordNoLaunch(record); signal.throwIfAborted(); }
    let bind: ReturnType<typeof paidLaunchBinding>;
    try { bind = paidLaunchBinding(record, signal); }
    catch (error) { record(0, null); throw error; }
    let owned: { finish(): void } | undefined;
    const release = () => { owned?.finish(); owned = undefined; };
    const launch = reviewProcessCommand(options.command, options.args, 3);
    const child = spawn(launch.command, launch.args, {
      cwd: options.cwd, env: options.env, detached: true, stdio: ["pipe", "pipe", "pipe", "pipe"], windowsHide: true,
    });
    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let size = 0;
    let diagnostic = "";
    let failure: Error | undefined;
    let drainTimer: NodeJS.Timeout | undefined;
    let drainPoll: NodeJS.Timeout | undefined;
    let cancelEscalation: (() => void) | undefined;
    const stop = () => {
      if (!options.unverifiedDrain) {
        if (child.pid !== undefined) {
          try { signalReviewGroup(child.pid, "SIGKILL"); }
          catch { child.kill("SIGKILL"); }
        }
        return;
      }
      if (drainTimer === undefined) {
        try { if (child.pid !== undefined) cancelEscalation = stopReviewGroup(child.pid); }
        catch { /* Drain still needs proof. */ }
        drainTimer = setTimeout(() => {
          release();
          signal.removeEventListener("abort", stop);
          clearTimeout(drainPoll);
          cancelEscalation?.();
          options.unverifiedDrain?.();
          for (const stream of [child.stdin, child.stdout, child.stderr]) stream.destroy();
          child.unref();
          reject(new Error("Review preparation exit unverified"));
        }, DRAIN_MS);
      }
    };
    const failed = (error: unknown) => {
      failure ??= error instanceof Error ? error : new Error("Review preparation failed", { cause: error });
      stop();
    };
    const receive = (chunks: Buffer[]) => (chunk: Buffer) => {
      size += chunk.length;
      if (size <= options.limit) chunks.push(chunk);
      else failed(Object.assign(new Error("Review preparation output exceeded its limit"), { code: "ENOBUFS" }));
    };
    child.stdout.on("data", receive(stdout));
    if (options.seatExit) child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
      diagnostic = (diagnostic + chunk).slice(-DIAGNOSTIC_LIMIT);
    });
    else if (options.stderrFallback || options.rejectStderr) child.stderr.on("data", receive(stderr));
    else child.stderr.resume();
    child.stdin.on("error", error => { if ((error as NodeJS.ErrnoException).code !== "EPIPE") failed(error); });
    child.once("error", failed);
    function finish(code: number | null) {
      if (options.unverifiedDrain && child.pid !== undefined && !preparationGroupGone(child.pid)) {
        stop();
        drainPoll = setTimeout(finish, DRAIN_PROBE_MS, code);
        return;
      }
      release();
      signal.removeEventListener("abort", stop);
      clearTimeout(drainTimer);
      cancelEscalation?.();
      if (failure || signal.aborted || (code !== 0 && !options.seatExit)) reject(failure ?? Object.assign(new Error("Review preparation failed", { cause: signal.reason }), { code }));
      else if (options.rejectStderr && stderr.length) reject(new Error("Review preparation emitted a warning"));
      else {
        options.seatExit?.(code, diagnostic);
        resolve(Buffer.concat(options.stderrFallback && !stdout.length ? stderr : stdout));
      }
    }
    child.once("close", finish);
    if (options.unverifiedDrain) child.once("exit", () => {
      if (child.pid !== undefined && !preparationGroupGone(child.pid)) stop();
    });
    signal.addEventListener("abort", stop, { once: true });
    try {
      owned = bindPaidLaunch(record, bind, child.pid);
      signal.throwIfAborted();
      if (!owned) {
        try { rememberReviewPreparation(child.pid); }
        catch { /* A failed peer check must leave ownership uncertain. */ }
      }
      releaseReviewProcess(child, 3, failed);
    }
    catch (error) { failed(error); }
    if (signal.aborted) stop();
    child.stdin.end(options.input);
  }), role);
}

export interface SignedInReviewResult {
  outcome: SeatOutcome;
  timedOut: boolean;
  unverifiedDrain?: true;
  gateway?: { model: string; effort: string; cliVersion: string | undefined; pool: import("@cairn/contract/review-panel").ReviewPool;
    metered: boolean; patchDigest?: string; chunkCount?: number; everyChunkDelivered?: true };
}

function lineReader(capture: CliSeatCapture) {
  let chunks: Buffer[] = [];
  let bytes = 0;
  let drop = false;
  let droppedRow = false;
  function finishRow(): void {
    if (drop) droppedRow = true;
    else if (bytes) capture.record(Buffer.concat(chunks, bytes).toString("utf8"));
    chunks = [];
    bytes = 0;
    drop = false;
  }
  return {
    push(chunk: Buffer): void {
      let start = 0;
      while (start < chunk.length) {
        const newline = chunk.indexOf(10, start);
        const end = newline === -1 ? chunk.length : newline;
        bytes += end - start;
        if (bytes > ROW_LIMIT) {
          drop = true;
          chunks = [];
        }
        if (!drop) chunks.push(chunk.subarray(start, end));
        if (newline !== -1) finishRow();
        start = end + 1;
      }
    },
    finish(): boolean { finishRow(); return droppedRow; },
  };
}

function recordNoSeatChild(record: SeatLaunchRecord, outcome: SeatOutcome, notifyOrdinary = true): SeatOutcome {
  try {
    if (record.paid) record(0, null);
    else if (notifyOrdinary) record(undefined);
    return outcome;
  } catch (error) {
    if (!record.paid) throw error;
    return { status: "harness_error", reason: "Could not record CLI seat launch" };
  }
}

/** A paid permit needs each launch's native birth, bound before release through the census a CLI seat uses. */
export function paidLaunchBinding(record: SeatLaunchRecord, signal: AbortSignal) {
  if (!record.paid) return undefined;
  const bind = seatProcessBinder({}, signal);
  if (bind === undefined) throw new Error("Review process census unavailable");
  return bind;
}

/** Records that no process started: a paid permit settles with no child, an ordinary gate with no PID. */
export function recordNoLaunch(record: SeatLaunchRecord): void {
  if (record.paid) record(0, null);
  else record(undefined);
}

/** Records a launched PID, with its bound birth when the permit is paid; the caller finishes the returned binding at exit. */
export function bindPaidLaunch(record: SeatLaunchRecord, bind: ReturnType<typeof paidLaunchBinding>, pid: number | undefined) {
  if (pid === undefined) {
    recordNoLaunch(record);
    return undefined;
  }
  if (bind === undefined) {
    record(pid);
    return undefined;
  }
  const ownership = bind(pid);
  try { record(pid, ownership.birth); }
  catch (error) { ownership.finish(); throw error; }
  return ownership;
}

function seatProcessBinder(options: Pick<CliSeatCommand, "readProcessRows">, signal: AbortSignal, remaining?: (phase: "launch" | "drain") => number) {
  for (let attempt = 0; attempt < 3 && !signal.aborted; attempt++) {
    try {
      return reviewProcessBaseline(phase => reviewProcessCensus(phase, options.readProcessRows, remaining && (() => remaining(phase))),
        remaining && (pid => inspectReviewProcess(pid, remaining("launch"))));
    }
    catch { /* The next inventory may be stable. */ }
  }
  return undefined;
}

function captureCliStreams(stdout: NodeJS.ReadableStream, stderr: NodeJS.ReadableStream, capture: CliSeatCapture,
  reader: ReturnType<typeof lineReader>, overflow: () => void, setDiagnostic: (value: string) => void): void {
  let bytes = 0;
  function limited(limit: number, receive: (chunk: Buffer) => void) {
    return (chunk: Buffer) => {
      bytes += chunk.length;
      if (bytes <= limit) receive(chunk);
      else overflow();
    };
  }
  const buffers = capture.buffers;
  if (buffers) {
    stdout.on("data", limited(buffers.limit, buffers.stdout));
    stderr.on("data", limited(buffers.limit, buffers.stderr));
    return;
  }
  stdout.on("data", limited(STREAM_LIMIT, chunk => reader.push(chunk)));
  let diagnostic = "";
  stderr.setEncoding("utf8").on("data", (chunk: string) => {
    diagnostic = (diagnostic + chunk).slice(-DIAGNOSTIC_LIMIT);
    setDiagnostic(diagnostic);
  });
}

async function runWindowsSeat(options: CliSeatCommand, signal: AbortSignal, capture: CliSeatCapture, gate: SeatProcessGate,
  deadline: number, checkLaunch?: () => void): Promise<SignedInReviewResult & { canRemoveScratch: boolean }> {
  return gate(async record => {
    const reader = lineReader(capture);
    let diagnostic = "";
    let overflow = false;
    const job = await runWindowsReviewJob({
      ...options, deadline, record, checkLaunch, onStarted: () => options.onProgress?.(),
      capture({ stdout, stderr }, fail) {
        for (const stream of [stdout, stderr]) stream.on("data", (chunk: Buffer | string) => {
          if (chunk.length && !signal.aborted) options.onProgress?.();
        });
        captureCliStreams(stdout, stderr, capture, reader, () => {
          overflow = true;
          fail(new Error("CLI output exceeded the stream limit"));
        }, value => { diagnostic = value; });
      },
    }, signal);
    const timedOut = (signal.reason instanceof DOMException && signal.reason.name === "TimeoutError") || Date.now() >= deadline;
    const outcome = windowsSeatOutcome(job, signal.aborted || timedOut, overflow,
      () => capture.finish({ code: job.code, diagnostic, droppedRow: reader.finish() }));
    return { outcome, canRemoveScratch: job.drained, timedOut };
  });
}

function windowsSeatOutcome(job: Awaited<ReturnType<typeof runWindowsReviewJob>>, stopped: boolean, overflow: boolean,
  finish: () => SeatOutcome): SeatOutcome {
  if (!job.drained) return { status: "harness_error", reason: "CLI process termination could not be verified" };
  if (stopped) return { status: "no_output", reason: "CLI seat stopped", usage: null };
  if (!job.started) return { status: "unavailable", reason: "Windows CLI could not start" };
  if (overflow) return { status: "truncated", reason: "CLI output exceeded the stream limit", usage: null };
  if (job.failure !== undefined) return { status: "harness_error", reason: "Windows CLI could not complete" };
  try { return finish(); }
  catch { return { status: "harness_error", reason: "CLI seat output could not be read" }; }
}

export function runSeatCli(options: CliSeatCommand, signal: AbortSignal, capture: CliSeatCapture, gate?: SeatProcessGate,
  checkLaunch?: () => void, window?: SeatProcessWindow, strictInput = false, recordLaunch: SeatLaunchRecord = () => {}): Promise<SignedInReviewResult & { canRemoveScratch: boolean }> {
  if (process.platform === "win32") {
    if (gate && options.windowsDeadline !== undefined) return runWindowsSeat(options, signal, capture, gate, options.windowsDeadline, checkLaunch);
    const refuse = (record: (pid: number | undefined) => void): SignedInReviewResult & { canRemoveScratch: boolean } => {
      record(undefined);
      return { outcome: { status: "unavailable", reason: "Windows CLI requires review admission and a deadline" }, canRemoveScratch: true, timedOut: false };
    };
    return gate ? gate(refuse) : Promise.resolve(refuse(recordLaunch));
  }
  const start = (record: SeatLaunchRecord) => new Promise<SignedInReviewResult & { canRemoveScratch: boolean }>((resolve) => {
    try { checkLaunch?.(); }
    catch {
      resolve({ outcome: recordNoSeatChild(record, { status: "unavailable", reason: "Review launcher changed" }), canRemoveScratch: true, timedOut: false });
      return;
    }
    const remaining = window && ((phase: "launch" | "drain") =>
      (phase === "launch" ? window.executeUntil : (window.drainDeadline?.() ?? window.drainUntil)) - window.now());
    const bindProcess = seatProcessBinder(options, signal, remaining);
    if (!bindProcess || signal.aborted || (remaining?.("launch") ?? 1) <= 0) {
      resolve({ outcome: recordNoSeatChild(record, { status: "unavailable", reason: "CLI process census unavailable" }), canRemoveScratch: true,
        timedOut: signal.reason instanceof DOMException && signal.reason.name === "TimeoutError" });
      return;
    }
    const bound = bindProcess;
    const launch = reviewProcessCommand(options.command, options.args, 3);
    let child: ChildProcess;
    try {
      child = spawn(launch.command, launch.args, {
        cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "pipe", "pipe"],
        detached: true, windowsHide: true,
      });
    } catch (error) {
      if (window === undefined) throw error;
      resolve({ outcome: recordNoSeatChild(record, { status: "harness_error", reason: "CLI could not start" }, false),
        canRemoveScratch: record.paid === true, timedOut: false });
      return;
    }
    const reader = lineReader(capture);
    let diagnostic = "";
    let closed = false;
    let settled = false;
    let released = false;
    let ownership: ReturnType<typeof bindProcess> | undefined;
    let exitCode: number | null = null;
    let stoppedAt: number | undefined;
    let fault: SeatOutcome | undefined;
    let cancelDrain: (() => void) | undefined;
    const clock = options.drainClock ?? realDrainClock;

    function settle(outcome: SeatOutcome, canRemoveScratch = true): void {
      if (settled) return;
      settled = true;
      cancelDrain?.();
      ownership?.finish();
      signal.removeEventListener("abort", stop);
      resolve({ outcome, canRemoveScratch, timedOut: signal.reason instanceof DOMException && signal.reason.name === "TimeoutError" });
    }

    function signalOwnedProcesses(census: ReturnType<NonNullable<typeof ownership>["inspect"]>, remaining: () => number): void {
      const descendants = census.live.filter(member => member.pid !== child.pid);
      for (const member of descendants) {
        if (remaining() < 1) break;
        signalCalibrationProcess(member, remaining);
      }
      // The leader can still reap members of its group during an incomplete census.
      if (census.complete && descendants.length === 0 && !census.otherGroupMembers) killChild();
    }

    function verifyStop(): boolean {
      if (window !== undefined) return verifyBoundedDrain(window);
      if (!released) return true;
      if (!ownership) return false;
      try {
        const inspect = ownership.inspect;
        const census = stoppedAt === undefined ? inspect() : retryIncompleteCensus(inspect, stoppedAt + DRAIN_MS, clock.now);
        if (signal.aborted && stoppedAt !== undefined) {
          const deadline = stoppedAt + DRAIN_MS;
          signalOwnedProcesses(census, () => deadline - clock.now());
        }
        return census.complete && census.live.length === 0;
      } catch { return false; }
    }

    function killChild(): void {
      // The child handle targets the leader when descendant identities change.
      if (child.exitCode === null && child.signalCode === null) {
        try { child.kill("SIGKILL"); }
        catch { /* The census still has to confirm exit. */ }
      }
    }

    function verifyBoundedDrain(window: SeatProcessWindow): boolean {
      const remaining = () => (window.drainDeadline?.() ?? window.drainUntil) - window.now();
      if (remaining() <= 0) return false;
      if (!released) return child.pid === undefined || (closed && preparationGroupGone(child.pid));
      if (!ownership || child.pid === undefined) { killChild(); return false; }
      try {
        const census = ownership.inspect();
        if (stoppedAt !== undefined) signalOwnedProcesses(census, remaining);
        return census.complete && census.live.length === 0 && preparationGroupGone(child.pid) &&
          remaining() > 0;
      } catch { return false; }
    }

    function checkDrain(): void {
      if (settled) return;
      cancelDrain?.();
      const verified = verifyStop();
      if (closed && verified) {
        try {
          settle(fault ?? (signal.aborted ? { status: "no_output", reason: "CLI seat stopped", usage: null }
            : capture.finish({ code: exitCode, diagnostic, droppedRow: reader.finish() })));
        } catch {
          settle({ status: "harness_error", reason: "CLI seat output could not be read" });
        }
        return;
      }
      if (stoppedAt === undefined) return;
      const remaining = window === undefined ? stoppedAt + DRAIN_MS - clock.now() : (window.drainDeadline?.() ?? window.drainUntil) - window.now();
      if (remaining <= 0) {
        if (window !== undefined || signal.aborted) killChild();
        child.stdin?.destroy();
        child.stdout?.destroy();
        child.stderr?.destroy();
        child.unref();
        settle({ status: "harness_error", reason: "CLI process termination could not be verified; scratch retained" }, false);
        return;
      }
      const delay = Math.min(DRAIN_PROBE_MS, remaining);
      if (window?.schedule) cancelDrain = window.schedule(window.now() + delay, checkDrain);
      else cancelDrain = clock.schedule(delay, checkDrain);
    }

    function stop(): void {
      if (stoppedAt !== undefined) return;
      stoppedAt = window?.now() ?? clock.now();
      if (!released) {
        child.stdio[3]?.destroy();
        if (window !== undefined && child.pid !== undefined) killChild();
      } else if (window === undefined && !signal.aborted) killChild();
      checkDrain();
    }

    child.once("error", () => {
      fault ??= { status: "unavailable", reason: "CLI could not start" };
      stop();
    });
    child.once("exit", stop);
    child.once("close", (code) => {
      exitCode = code;
      closed = true;
      checkDrain();
    });
    const { stdin, stdout, stderr } = child;
    if (!stdin || !stdout || !stderr || !(child.stdio[3] instanceof Writable)) {
      fault = { status: "unavailable", reason: "CLI could not start" };
      if (child.pid === undefined) fault = recordNoSeatChild(record, fault);
      stop();
      return;
    }
    function overflow(): void {
      fault = { status: "truncated", reason: "CLI output exceeded the stream limit", usage: null };
      stop();
    }
    if (options.onProgress) {
      for (const stream of [stdout, stderr]) stream.on("data", (chunk: Buffer | string) => {
        if (chunk.length && stoppedAt === undefined) options.onProgress?.();
      });
    }
    captureCliStreams(stdout, stderr, capture, reader, overflow, value => { diagnostic = value; });
    for (const stream of [stdout, stderr]) stream.on("error", () => {
      fault = { status: "harness_error", reason: "Could not drain CLI output" };
      stop();
    });
    stdin.on("error", (error: NodeJS.ErrnoException) => {
      if (strictInput || error.code !== "EPIPE") {
        fault = { status: "harness_error", reason: "Could not send the CLI prompt" };
        stop();
      }
    });
    signal.addEventListener("abort", stop, { once: true });
    function bindAndRelease(pid: number): void {
      if (!record.paid) record(pid);
      signal.throwIfAborted();
      if (child.exitCode !== null || child.signalCode !== null) throw new Error("CLI did not start");
      ownership = bound(pid);
      if (record.paid) record(pid, ownership.birth);
      try { checkLaunch?.(); }
      catch {
        fault = { status: "unavailable", reason: "Review launcher changed" };
        stop();
        return;
      }
      signal.throwIfAborted();
      if ((remaining?.("launch") ?? 1) <= 0) throw new Error("CLI launch deadline expired");
      released = true;
      options.onProgress?.();
      releaseReviewProcess(child, 3, stop);
    }

    if (child.pid === undefined) {
      fault = recordNoSeatChild(record, { status: "unavailable", reason: "CLI could not start" });
      stop();
      return;
    }
    try { bindAndRelease(child.pid); }
    catch {
      fault = { status: "harness_error", reason: "Could not record CLI seat launch" };
      stop();
    }
    if (signal.aborted) stop();
    stdin.end(strictInput && (!released || signal.aborted) ? undefined : options.input);
  });
  return gate ? gate(start) : start(recordLaunch);
}
