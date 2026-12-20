import { spawnSync } from "node:child_process";
import type { ToolClock } from "./herdr-signing/mac-tools.ts";
import type { SetupToolContext } from "./setup-tool-spec.ts";
import type { ToolProcessOptions, ToolProcessResult } from "./setup-tool-process-types.ts";
import { captureCooperativeToolProcess } from "./setup-tool-cooperative-process.ts";
import { decodeWindowsToolError, prepareWindowsToolJob } from "./setup-tool-windows-job.ts";

type Job = Pick<Awaited<ReturnType<typeof prepareWindowsToolJob>>, "start" | "dispose"> & {
  settle: (stop: { cancelled: boolean; timedOut: boolean; forced: boolean }) => Promise<{ fallbackAllowed: boolean; cleanupConfirmed: boolean; contained: { kind: string } }>;
};
type Launcher = (...argumentsList: Parameters<typeof prepareWindowsToolJob>) => Promise<Job>;
type Fallback = (signal: AbortSignal, capture: (result: ToolProcessResult) => void) => Promise<ToolProcessResult>;

export async function captureWindowsCooperativeToolProcess(context: SetupToolContext, program: string, argumentsList: readonly string[], environment: NodeJS.ProcessEnv,
  options: ToolProcessOptions, clock: ToolClock, fallback: Fallback, prepare: Launcher = prepareWindowsToolJob, taskkill = spawnSync): Promise<ToolProcessResult> {
  const controller = new AbortController();
  const stop = { cancelled: false, timedOut: false, forced: false };
  const abort = (): void => { stop.cancelled = true; controller.abort(options.outsideLimit === true ? context.signal.reason : new Error("Tool command cancelled")); };
  context.signal.addEventListener("abort", abort, { once: true });
  if (context.signal.aborted) abort();
  // This deadline remains armed through preparation and fallback; neither can restart the run budget.
  const timer = options.outsideLimit === true ? undefined : clock.set(() => { stop.timedOut = true; controller.abort(new Error("Tool command timed out")); }, options.timeoutMs ?? 30_000);
  let output: ToolProcessResult = { exitCode: 1, stdout: "", stderr: "" };
  let failure: unknown;
  let job: Awaited<ReturnType<Launcher>> | undefined; let retainReceipts = false;
  const diagnose = (message: string): void => { output.terminationDiagnostics = [...output.terminationDiagnostics ?? [], message]; };
  const uncontained = async (reason: string): Promise<void> => {
    output = { exitCode: 1, stdout: "", stderr: "" }; let started = false;
    try { controller.signal.throwIfAborted(); started = true; output = await fallback(controller.signal, captured => { output = captured; }); }
    catch (error) { failure = error; }
    if (started) output.containment = "taskkill";
    diagnose(`Tool process containment unavailable: ${reason}`);
  };
  const runContained = async (currentJob: Job): Promise<void> => {
    if ((options.killGraceMs ?? 1000) <= 5000) throw new Error("Windows job grace must exceed 5000 ms");
    let closed = false;
    const start = () => { const child = currentJob.start(); retainReceipts = true; child.once("close", () => { closed = true; }); return child; };
    try {
      output = await captureCooperativeToolProcess({ ...context, signal: controller.signal }, program, argumentsList, environment,
        { ...options, onResult: captured => { output = captured; } }, clock, { job: { start }, stop, taskkill });
    } catch (error) { failure = error; }
    if (!closed) {
      diagnose("Tool wrapper close unconfirmed; cleanup receipts retained"); failure = new Error("Tool process cleanup unconfirmed", { cause: failure }); return;
    }
    let settlement;
    try { settlement = await currentJob.settle(stop); retainReceipts = false; }
    catch (error) { diagnose("Tool process cleanup unconfirmed"); throw error; }
    if (settlement.fallbackAllowed) {
      const reason = decodeWindowsToolError(output.stderr) || (failure instanceof Error ? failure.message : `Wrapper exited ${output.exitCode} before containment`);
      failure = undefined;
      await uncontained(reason);
    } else {
      if (settlement.contained.kind === "present") output.containment = "job";
      if (!settlement.cleanupConfirmed) {
        diagnose("Tool process cleanup unconfirmed");
        failure ??= new Error("Tool process cleanup unconfirmed");
      }
    }
  };
  try {
    let preparationFailure: unknown;
    try { job = await prepare(program, argumentsList, environment); }
    catch (error) { preparationFailure = error; }
    controller.signal.throwIfAborted();
    if (job === undefined) await uncontained(String(preparationFailure));
    else {
      await runContained(job);
    }
  } catch (error) { failure ??= error; }
  finally {
    if (job !== undefined && !retainReceipts) try { await job.dispose(); } catch (error) { diagnose(`Cannot remove tool receipts: ${String(error)}`); failure ??= error; }
    clock.clear(timer);
    context.signal.removeEventListener("abort", abort);
  }
  if (controller.signal.aborted) failure ??= controller.signal.reason;
  try { options.onResult?.(output); } catch (error) { failure ??= error instanceof Error ? error : new Error("Tool result callback failed", { cause: error }); }
  if (failure !== undefined) {
    const error = failure instanceof Error ? failure : new Error("Tool command failed", { cause: failure });
    throw Object.assign(error, output);
  }
  return output;
}
