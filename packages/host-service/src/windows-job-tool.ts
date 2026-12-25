import { randomUUID } from "node:crypto";
import { PassThrough, Writable } from "node:stream";
import type { AtomicLaunchIdentity, AtomicSession } from "./windows-atomic-client.ts";
import { AtomicSessionError, type AtomicReceiptFacts } from "./windows-atomic-result.ts";
import { openAtomicSession, type AtomicOpenOptions } from "./windows-atomic-transport.ts";
import { openWorkerChannel, workerChannelPath, type WorkerChannel } from "./windows-worker-channel.ts";

export { AtomicSessionError };

/** The most stdin one acknowledgement covers, so the writer never runs further ahead of the reader. */
const PIECE_BYTES = 65_536;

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
  /** Opens this run's worker channel and names it in the tool's environment. */
  channel?: boolean;
}>;

export type WindowsJobToolExit = Readonly<{
  /** The tool's exit code, when the guardian reported one. */
  workerExit: number | undefined;
  /** True only on a verified receipt with an empty job. */
  cleanup: boolean;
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
export function startWindowsJobTool(options: WindowsJobToolOptions, open: (options: AtomicOpenOptions) => Promise<AtomicSession> = openAtomicSession): WindowsJobTool {
  const runId = randomUUID(), openOrigin = Math.floor(performance.now());
  const stdout = new PassThrough(), stderr = new PassThrough();
  const channel = options.channel === true ? openWorkerChannel(workerChannelPath(runId)) : undefined;
  let stopped = false;
  let identity: AtomicLaunchIdentity | undefined;
  const opening = (channel?.listening ?? Promise.resolve()).then(() => open({
    runId, openOrigin, env: { ...options.env, ...channel?.environment },
    budget: { runMs: options.runMs, callerRemainingMs: options.runMs, graceMs: options.graceMs ?? 5_000 },
    target: { executable: options.executable, args: options.args, cwd: options.cwd },
    beforeResume: async (launched, process) => {
      if (stopped) throw new Error("The tool was stopped before it started");
      await options.beforeResume?.(launched, process.signal);
      if (stopped) throw new Error("The tool was stopped before it started");
      identity = launched;
      // Attached before the permit, so output from a tool that exits at once still has a reader.
      process.stdout.pipe(stdout);
      process.stderr.pipe(stderr);
    },
  }));
  const stop = (): void => {
    stopped = true;
    void opening.then((session) => { session.cancel(); }, () => undefined);
  };
  options.signal.addEventListener("abort", stop, { once: true });
  if (options.signal.aborted) stop();

  const exited = opening.then(
    (session) => session.ended.then(() => session.close()).then((receipt) => exitFrom(receipt, undefined),
      (error: unknown) => exitFrom(error instanceof AtomicSessionError ? error.evidence : undefined, error)),
    (error: unknown) => {
      stdout.end();
      stderr.end();
      return exitFrom(error instanceof AtomicSessionError ? error.evidence : undefined, error);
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
