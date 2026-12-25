import { basename, extname } from "node:path";
import { finished } from "node:stream/promises";
import { AtomicSessionError, startWindowsJobTool, type WindowsJobTool } from "@cairn/host-service/windows-job-tool";
import { jobHolderRecord, type SeatLaunchRecord } from "./review-admission/job-holder.ts";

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

type ReviewJobResult = { code: number | null; started: boolean; failure: unknown } &
  ({ drained: true } | { drained: false; unverified: string });

// Our own words and yes or no only: these reach seat reasons, so no error text may pass through.
function unverified(words: string): { drained: false; unverified: string } {
  process.stderr.write(`Review job exit unverified: ${words}\n`);
  return { drained: false, unverified: words };
}

function receiptWords(failure: unknown, ownTimeOver: boolean): string {
  const said = (value: boolean | undefined) => value === undefined ? "not checked" : value ? "yes" : "no";
  const unproven = failure instanceof AtomicSessionError ? failure.unproven : undefined;
  if (unproven === undefined) return `outcome no receipt; ownTimeOver ${said(ownTimeOver)}`;
  const { ended, guardian, folderRemoved, seen } = unproven;
  return [`outcome ${ended}; guardian ${guardian}`, `folderRemoved ${said(folderRemoved)}`,
    `guardianExitedClean ${said(seen.guardianExitedClean)}`, `streamsDrained ${said(seen.streamsDrained)}`,
    `pathAbsentBeforeAck ${said(seen.pathAbsentBeforeAck)}`, `pathAbsentAfterExit ${said(seen.pathAbsentAfterExit)}`,
    `terminalAcknowledged ${said(seen.terminalAcknowledged)}`, `ownTimeOver ${said(ownTimeOver)}`].join(", ");
}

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
      return { code: null, started: false, failure: cause, ...unverified("outcome record failed") };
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
  const words = () => receiptWords(exit.failure, (options.now ?? Date.now)() >= options.deadline);
  if (!recorded) {
    // Nothing was recorded, so nothing is held, but an unproven job is still worth its line.
    if (!exit.cleanup) unverified(words());
    return refused(exit.failure);
  }
  if (exit.cleanup === true) options.record.ended?.();
  const workerFailed = exit.cleanup && exit.receipt !== undefined && exit.failure instanceof Error
    && "evidence" in exit.failure && exit.failure.evidence === exit.receipt
    && "outcome" in exit.failure && exit.failure.outcome === "worker-failed";
  return { code: resumed ? exit.workerExit ?? null : null, started: resumed, ...(exit.cleanup === true ? { drained: true } : unverified(words())),
    failure: failure ?? (workerFailed ? undefined : (exit.workerExit === 0 ? undefined : inputFailure) ?? exit.failure) };
}
