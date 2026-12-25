import { basename, extname } from "node:path";
import { finished } from "node:stream/promises";
import { startWindowsJobTool, type WindowsJobTool } from "@cairn/host-service/windows-job-tool";
import { jobHolderRecord } from "./review-admission/job-holder.ts";
import type { SeatLaunchRecord } from "./seat-cli-process.ts";

type ReviewJob = {
  command: string;
  args: readonly string[];
  cwd: string;
  env?: NodeJS.ProcessEnv | undefined;
  input?: string | undefined;
  deadline: number;
  now?: () => number;
  record: SeatLaunchRecord;
  checkLaunch?: (() => void) | undefined;
  onStarted?: (() => void) | undefined;
  capture(streams: Pick<WindowsJobTool, "stdout" | "stderr">, fail: (error: unknown) => void): void;
};

type ReviewJobResult = { code: number | null; started: boolean; drained: boolean; failure: unknown };

function reviewTarget(command: string, args: readonly string[]) {
  if (extname(command).toLowerCase() === ".exe") return { executable: command, args };
  if (basename(command).toLowerCase() === "codex.js") return { executable: process.execPath, args: [command, ...args] };
  throw new Error("Windows review requires a direct executable");
}

export async function runWindowsReviewJob(options: ReviewJob, signal: AbortSignal,
  start: typeof startWindowsJobTool = startWindowsJobTool): Promise<ReviewJobResult> {
  let recorded = false;
  function refused(failure: unknown): ReviewJobResult {
    try {
      options.record(undefined);
      return { code: null, started: false, drained: true, failure };
    } catch (cause) {
      return { code: null, started: false, drained: false, failure: cause };
    }
  }
  let tool: WindowsJobTool;
  try {
    signal.throwIfAborted();
    options.checkLaunch?.();
    const target = reviewTarget(options.command, options.args);
    const runMs = Math.floor(options.deadline - (options.now ?? Date.now)());
    if (!(runMs >= 1)) throw new DOMException("Windows review job budget expired", "TimeoutError");
    tool = start({ ...target, cwd: options.cwd, env: options.env ?? process.env, runMs, signal,
      beforeResume(identity, stopping) {
        signal.throwIfAborted();
        stopping.throwIfAborted();
        options.record(identity.worker.pid, jobHolderRecord(identity.holder.pid));
        recorded = true;
        options.checkLaunch?.();
      },
    });
  } catch (error) { return refused(error); }

  let failure: unknown;
  const fail = (error: unknown) => { failure ??= error; tool.stop(); };
  const output = Promise.all([tool.stdout, tool.stderr].map(stream => finished(stream, { cleanup: true }).catch(fail)));
  try { options.capture(tool, fail); }
  catch (error) {
    fail(error);
    tool.stdout.resume();
    tool.stderr.resume();
  }
  let inputFailure: Error | undefined;
  tool.stdin.on("error", error => { if (options.input !== undefined && !signal.aborted) inputFailure ??= error; });
  const started = tool.started.then(() => {
    if (!signal.aborted) {
      try {
        options.onStarted?.();
        tool.stdin.end(options.input);
      } catch (error) { fail(error); }
    }
    return true;
  }, () => false);
  const [exit, resumed] = await Promise.all([tool.exited, started, output]);
  if (!recorded) return refused(exit.failure);
  if (exit.cleanup === true) options.record.ended?.();
  const workerFailed = exit.cleanup && exit.receipt !== undefined && exit.failure instanceof Error
    && "evidence" in exit.failure && exit.failure.evidence === exit.receipt
    && "outcome" in exit.failure && exit.failure.outcome === "worker-failed";
  return { code: resumed ? exit.workerExit ?? null : null, started: resumed, drained: exit.cleanup === true,
    failure: failure ?? (workerFailed ? undefined : (exit.workerExit === 0 ? undefined : inputFailure) ?? exit.failure) };
}
