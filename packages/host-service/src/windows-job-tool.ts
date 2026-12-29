import { randomUUID } from "node:crypto";
import { PassThrough, Writable, type Readable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { processSignal } from "./process-signal.ts";
import type { AtomicLaunchIdentity, AtomicSession } from "./windows-atomic-client.ts";
import { AtomicSessionError, type AtomicReceiptFacts } from "./windows-atomic-result.ts";
import { openAtomicSession, type AtomicOpenOptions } from "./windows-atomic-transport.ts";
import { openWorkerChannel, workerChannelPath, type WorkerChannel } from "./windows-worker-channel.ts";

export { AtomicOpenError } from "./windows-atomic-client.ts";
export { AtomicSessionError, processSignal };

/** The most stdin one acknowledgement covers, so the writer never runs further ahead of the reader. */
const PIECE_BYTES = 65_536;
const PROBE_MS = 25;

/** How the tool looks for its own processes once a receipt is missing; a test brings its own. */
export type WindowsJobChecks = Readonly<{ signal: typeof processSignal; now(): number; pause(ms: number): Promise<unknown> }>;
const CHECKS: WindowsJobChecks = { signal: processSignal, now: () => performance.now(), pause: (ms) => delay(ms) };

type Launched = Readonly<{ pids: readonly number[]; guardian: Readonly<{ pid: number; exited: Promise<void> }>; raw: readonly Readable[] }>;

/** True once the guardian, the supervisor and the program are all shown to be gone; asks once more after the time is up. */
async function shownGone({ pids, guardian }: Launched, until: number, checks: WindowsJobChecks): Promise<boolean> {
  let exited = false;
  void guardian.exited.then(() => { exited = true; });
  for (;;) {
    const left = until - checks.now();
    const gone = pids.every((pid) => checks.signal(pid) === "dead") && (exited || checks.signal(guardian.pid) === "dead");
    if (gone || left <= 0) return gone;
    await checks.pause(Math.min(PROBE_MS, left));
  }
}

export type WindowsJobToolOptions = Readonly<{
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  /** The caller's remaining time, at most the session ceiling; the job ends with it. */
  runMs: number;
  graceMs?: number;
  /** How long one piece of stdin may wait for the tool to read it before the run ends. */
  writeBudgetMs?: number;
  signal: AbortSignal;
  /** Runs while the tool is suspended in its job; the tool resumes only after this settles. */
  beforeResume?: (identity: AtomicLaunchIdentity, signal: AbortSignal) => void | Promise<void>;
  /** Runs when the session ends, before any look for processes it left unproven. */
  ended?: () => void;
  /** Opens this run's worker channel and names it in the tool's environment. */
  channel?: boolean;
}>;

export type WindowsJobToolExit = Readonly<{
  /** The tool's exit code, when the guardian reported one. */
  workerExit: number | undefined;
  /** True only on a verified receipt with an empty job. */
  cleanup: boolean;
  /** Set without a verified receipt, once a launch identity was published: whether its processes are shown gone. */
  gone?: boolean;
  receipt: AtomicReceiptFacts | undefined;
  failure: unknown;
}>;

export type WindowsJobTool = Readonly<{
  stdin: Writable;
  stdout: PassThrough;
  stderr: PassThrough;
  started: Promise<AtomicLaunchIdentity>;
  channel: Promise<WorkerChannel> | undefined;
  exited: Promise<WindowsJobToolExit>;
  stop(): void;
}>;

function exitFrom(receipt: AtomicReceiptFacts | undefined, failure: unknown): WindowsJobToolExit {
  return {
    workerExit: receipt === undefined || receipt.workerExit === 0xffffffff ? undefined : receipt.workerExit,
    cleanup: receipt?.cleanup === true && receipt.active === 0, receipt, failure,
  };
}

/**
 * Starts `executable` suspended in its own kill-on-close job and returns its streams immediately. Stdout and stderr stay
 * the session's two raw streams; a stdin write calls back only after the tool's pipe has taken it, and `end` closes the
 * tool's stdin. Both output streams must be read for the job to drain.
 */
export function startWindowsJobTool(options: WindowsJobToolOptions, open: (options: AtomicOpenOptions) => Promise<AtomicSession> = openAtomicSession,
  checks: WindowsJobChecks = CHECKS): WindowsJobTool {
  const graceMs = options.graceMs ?? 5_000;
  const runId = randomUUID(), openOrigin = Math.floor(performance.now());
  const stdout = new PassThrough(), stderr = new PassThrough();
  const channel = options.channel === true ? openWorkerChannel(workerChannelPath(runId)) : undefined;
  let stopped = false;
  let identity: AtomicLaunchIdentity | undefined;
  let launched: Launched | undefined;
  const opening = (channel?.listening ?? Promise.resolve()).then(() => open({
    runId, openOrigin, env: { ...options.env, ...channel?.environment },
    budget: { runMs: options.runMs, callerRemainingMs: options.runMs, graceMs },
    target: { executable: options.executable, args: options.args, cwd: options.cwd },
    beforeResume: async (launch, process) => {
      launched = { pids: [launch.worker.pid, launch.holder.pid], guardian: process.guardian, raw: [process.stdout, process.stderr] };
      if (stopped) throw new Error("The tool was stopped before it started");
      await options.beforeResume?.(launch, process.signal);
      if (stopped) throw new Error("The tool was stopped before it started");
      identity = launch;
      // Attached before the permit, so output from a tool that exits at once still has a reader.
      process.stdout.pipe(stdout);
      process.stderr.pipe(stderr);
      // A raw pipe that closes before its end would leave the forwarded stream open for ever.
      process.stdout.once("close", () => stdout.end());
      process.stderr.once("close", () => stderr.end());
    },
  }));
  const stop = (): void => {
    stopped = true;
    void opening.then((session) => { session.cancel(); }, () => undefined);
  };
  options.signal.addEventListener("abort", stop, { once: true });
  if (options.signal.aborted) stop();

  const sessionOver = (): number => {
    options.ended?.();
    return checks.now() + graceMs;
  };
  const prove = async (exit: WindowsJobToolExit, until: number): Promise<WindowsJobToolExit> => {
    if (exit.cleanup || launched === undefined) return exit;
    const gone = await shownGone(launched, until, checks);
    if (!gone) {
      // A process that stays holds the raw pipes open, and the caller waits for both streams to end.
      for (const raw of launched.raw) { raw.unpipe(); raw.destroy(); }
      stdout.end();
      stderr.end();
    }
    return { ...exit, gone };
  };
  const failed = (error: unknown) => exitFrom(error instanceof AtomicSessionError ? error.evidence : undefined, error);
  const exited = opening.then(
    async (session) => {
      await session.ended;
      const until = sessionOver();
      return prove(await session.close().then((receipt) => exitFrom(receipt, undefined), failed), until);
    },
    (error: unknown) => {
      const until = sessionOver();
      stdout.end();
      stderr.end();
      return prove(failed(error), until);
    },
  ).finally(() => {
    options.signal.removeEventListener("abort", stop);
    channel?.close();
  });

  const write = async (chunk: Buffer): Promise<void> => {
    const session = await opening;
    for (let offset = 0; offset < chunk.byteLength; offset += PIECE_BYTES) {
      await session.request(chunk.subarray(offset, offset + PIECE_BYTES), options.writeBudgetMs ?? 30_000);
      session.complete();
    }
  };
  const stdin = new Writable({
    highWaterMark: PIECE_BYTES,
    write: (chunk: Buffer, _encoding, callback) => { write(chunk).then(() => callback(), callback); },
    final: (callback) => { opening.then((session) => { session.endInput(); callback(); }).catch(callback); },
  });
  const started = opening.then(() => {
    if (identity === undefined) throw new Error("The tool started without a recorded identity");
    return identity;
  });
  started.catch(() => undefined);
  return { stdin, stdout, stderr, started, channel: channel?.accepted, exited, stop };
}
