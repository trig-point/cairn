import { spawn, spawnSync } from "node:child_process";
import { win32 } from "node:path";
import type { prepareWindowsToolJob } from "./setup-tool-windows-job.ts";
import type { ToolClock } from "./herdr-signing/mac-tools.ts";
import type { SetupToolContext } from "./setup-tool-spec.ts";
import type { ToolProcessOptions, ToolProcessResult } from "./setup-tool-process-types.ts";

type ContainedToolRun = {
  job: Pick<Awaited<ReturnType<typeof prepareWindowsToolJob>>, "start">;
  stop: { cancelled: boolean; timedOut: boolean; forced: boolean };
  taskkill: typeof spawnSync;
};
export function captureCooperativeToolProcess(context: SetupToolContext, program: string, argumentsList: readonly string[], environment: NodeJS.ProcessEnv, options: ToolProcessOptions, clock: ToolClock, contained?: ContainedToolRun): Promise<ToolProcessResult> {
  return new Promise((resolve, reject) => {
    const child = contained?.job.start() ?? spawn(program, [...argumentsList], { env: environment, detached: true, windowsHide: true, stdio: ["pipe", "pipe", "pipe"] });
    let stdout = ""; let stderr = ""; let size = 0; let exitCode = 0;
    let failure: Error | undefined;
    let stopping = false; let settled = false; let closed = false; let forced = false;
    let stdinCancelSent = false; let outputLimitExceeded = false; let outputIncomplete = false;
    let graceTimer: unknown; let drainTimer: unknown;
    const diagnostics: string[] = [];
    const recordFailure = (error: Error): void => {
      if (failure === undefined) failure = error;
      else diagnostics.push(error.message);
    };
    const finish = (): void => {
      if (settled || !closed || graceTimer !== undefined) return;
      settled = true;
      clock.clear(timer); clock.clear(drainTimer);
      context.signal.removeEventListener("abort", abort);
      child.stdin.off("error", stdinError); child.off("error", childError);
      child.stdout.off("data", collectStdout); child.stderr.off("data", collectStderr);
      child.off("close", childClose);
      const result: ToolProcessResult = { exitCode, stdout, stderr };
      if (failure !== undefined) Object.assign(result, {
        stdinCancelSent, outputLimitExceeded, outputIncomplete,
        ...(diagnostics.length > 0 ? { terminationDiagnostics: [...diagnostics] } : {}),
      });
      try { options.onResult?.(result); }
      catch (error) { recordFailure(error instanceof Error ? error : new Error("Tool result callback failed", { cause: error })); }
      if (failure === undefined) resolve(result);
      else reject(diagnostics.length === 0 ? failure : new Error([failure.message, ...diagnostics].join("; "), { cause: failure }));
    };
    const terminate = (): void => {
      if (child.pid === undefined) return;
      if (contained !== undefined) {
        if (child.exitCode !== null || child.signalCode !== null) return;
        let killed = false;
        try { killed = child.kill(); } catch (error) { diagnostics.push(String(error)); }
        if (!killed && child.exitCode === null && child.signalCode === null) {
          const root = environment.SystemRoot ?? environment.SYSTEMROOT;
          const result = contained.taskkill(win32.join(root!, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/F"], { windowsHide: true, stdio: "ignore", timeout: 1000 });
          if (result.status !== 0) diagnostics.push("Cannot terminate tool wrapper");
        }
        return;
      }
      try { process.kill(-child.pid, "SIGKILL"); }
      catch (error) {
        if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) diagnostics.push(`Cannot terminate tool process group: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    const force = (): void => {
      if (forced || settled) return;
      forced = true;
      if (contained !== undefined) { contained.stop.forced = true; diagnostics.push("Tool process job closed by terminating the wrapper (unconfirmed)"); }
      clock.clear(graceTimer); graceTimer = undefined;
      terminate();
      drainTimer = clock.set(() => {
        outputIncomplete = true;
        diagnostics.push(`Tool output incomplete; process ${child.pid} may survive`);
        child.stdin.destroy(); child.stdout.destroy(); child.stderr.destroy();
        closed = true; exitCode = child.exitCode ?? 1;
        finish();
      }, 1000);
      finish();
    };
    const stop = (error: Error, immediately = false): void => {
      if (settled) return;
      recordFailure(error);
      if (immediately) { stopping = true; force(); return; }
      if (stopping) return;
      stopping = true;
      const grace = options.killGraceMs ?? 1000;
      if (grace <= 0) { force(); return; }
      // Keep the deadline even if EOF or a pipe error closes the root first.
      graceTimer = clock.set(force, grace);
      try { child.stdin.end(); stdinCancelSent = true; }
      catch (error) { recordFailure(error instanceof Error ? error : new Error("Cannot close tool stdin", { cause: error })); }
    };
    const abort = (): void => stop((contained !== undefined || options.outsideLimit === true) && context.signal.reason instanceof Error ? context.signal.reason : new Error("Tool command cancelled"));
    const stdinError = (error: Error): void => stop(error);
    const childError = (error: Error): void => { if (child.pid === undefined) recordFailure(error); else stop(error); };
    const collect = (chunk: Buffer, standard: boolean): void => {
      if (outputLimitExceeded || settled) return;
      size += chunk.byteLength;
      if (size > (options.maxOutputBytes ?? 1024 * 1024)) {
        outputLimitExceeded = true; stop(new Error("Tool output limit exceeded"), true);
      } else if (standard) { const text = chunk.toString("utf8"); stdout += text; options.onStdout?.(text); }
      else stderr += chunk.toString("utf8").slice(0, 16 * 1024 - stderr.length);
    };
    const collectStdout = (chunk: Buffer): void => collect(chunk, true);
    const collectStderr = (chunk: Buffer): void => collect(chunk, false);
    const childClose = (code: number | null, signal: NodeJS.Signals | null): void => {
      closed = true; exitCode = code ?? 1;
      if (contained !== undefined) { clock.clear(graceTimer); graceTimer = undefined; }
      if (signal !== null && failure === undefined) recordFailure(new Error(`Tool command failed (${signal})`));
      finish();
    };
    child.stdin.on("error", stdinError); child.on("error", childError);
    child.stdout.on("data", collectStdout); child.stderr.on("data", collectStderr);
    child.on("close", childClose);
    const timer = contained === undefined && options.outsideLimit !== true ? clock.set(() => stop(new Error("Tool command timed out")), options.timeoutMs ?? 30_000) : undefined;
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) abort();
  });
}
