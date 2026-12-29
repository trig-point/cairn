import { spawn, spawnSync } from "node:child_process";
import { win32 } from "node:path";
import { waitForProcessGroupToEnd } from "./backup/processes.ts";
import { SYSTEM_TOOL_CLOCK } from "./herdr-signing/mac-tools.ts";
import type { SetupToolContext } from "./setup-tool-spec.ts";
import { captureWindowsCooperativeToolProcess } from "./setup-tool-windows-process.ts";
import { captureCooperativeToolProcess } from "./setup-tool-cooperative-process.ts";
import type { ToolProcessOptions, ToolProcessResult } from "./setup-tool-process-types.ts";
import { runOutsideCommand } from "./outside-command.ts";

export function captureToolProcess(context: SetupToolContext, program: string, argumentsList: readonly string[], environment: NodeJS.ProcessEnv, options: ToolProcessOptions = {}): Promise<ToolProcessResult> {
  context.signal.throwIfAborted();
  const root = environment.SystemRoot ?? environment.SYSTEMROOT;
  if (context.platform === "win32" && (root === undefined || !win32.isAbsolute(root))) throw new Error("SystemRoot missing");
  const clock = options.clock ?? SYSTEM_TOOL_CLOCK;
  if (options.cancelViaStdin === true) {
    if (context.platform !== "win32") return captureCooperativeToolProcess(context, program, argumentsList, environment, options, clock);
    return captureWindowsCooperativeToolProcess(context, program, argumentsList, environment, options, clock,
      (signal, onResult) => capturePlainToolProcess({ ...context, signal }, program, argumentsList, environment, { ...options, onResult }, true));
  }
  return capturePlainToolProcess(context, program, argumentsList, environment, options);
}

function capturePlainToolProcess(context: SetupToolContext, program: string, argumentsList: readonly string[], environment: NodeJS.ProcessEnv, options: ToolProcessOptions, holdStdin = false): Promise<ToolProcessResult> {
  const clock = options.clock ?? SYSTEM_TOOL_CLOCK;
  const root = environment.SystemRoot ?? environment.SYSTEMROOT;
  const detached = options.detached ?? context.platform !== "win32";
  return new Promise((resolve, reject) => {
    let child: ReturnType<typeof spawn> | undefined;
    let stdout = "";
    let stderr = "";
    let size = 0;
    let failure: Error | undefined;
    let closed = false;
    let exitCode = 0;
    let escalation: unknown;
    let settled = false;
    let waitingForGroup = false;
    const finish = (): void => {
      if (settled || !closed || escalation !== undefined || waitingForGroup) return;
      settled = true;
      if (timer !== undefined) clock.clear(timer);
      context.signal.removeEventListener("abort", abort);
      try { options.onResult?.({ exitCode, stdout, stderr }); }
      catch (error) { failure ??= error instanceof Error ? error : new Error("Tool result callback failed", { cause: error }); }
      if (failure !== undefined) reject(failure);
      else resolve({ exitCode, stdout, stderr });
    };
    const kill = (signal: NodeJS.Signals): void => {
      if (child?.pid === undefined) return;
      if (context.platform === "win32") {
        const killed = spawnSync(win32.join(root!, "System32", "taskkill.exe"), ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, stdio: "ignore", timeout: 30_000 });
        if (killed.status !== 0) { failure = new Error("Cannot terminate tool process tree"); child.kill("SIGKILL"); }
      } else if (detached) {
        try { process.kill(-child.pid, signal); }
        catch (error) { if (!(error instanceof Error && "code" in error && error.code === "ESRCH")) failure = new Error("Cannot terminate tool process group", { cause: error }); }
      } else child.kill(signal);
    };
    const forceStop = (): void => {
      kill("SIGKILL");
      if (context.platform === "win32" || !detached || child?.pid === undefined) return;
      const unconfirmedExit = (error: Error): void => {
        failure = error;
        child?.stdout?.destroy(); child?.stderr?.destroy();
        closed = true; exitCode = child?.exitCode ?? 1;
      };
      // Root close and signal delivery can occur before a descendant's last thread exits.
      waitingForGroup = true;
      void waitForProcessGroupToEnd(child.pid, (milliseconds, callback) => {
        const handle = clock.set(callback, milliseconds);
        return () => clock.clear(handle);
      }).then(result => {
        if (result !== "ended") unconfirmedExit(new Error(`${failure?.message ?? "Tool command failed"}; process group exit unconfirmed`));
      }, error => {
        unconfirmedExit(new Error("Cannot confirm tool process group exit", { cause: error }));
      }).finally(() => { waitingForGroup = false; finish(); });
    };
    const stop = (error: Error): void => {
      if (child === undefined || failure !== undefined) return;
      failure = error;
      const grace = options.killGraceMs ?? 1000;
      if (context.platform !== "win32" && grace > 0) {
        kill("SIGTERM");
        // A parent's close does not prove its descendants have stopped.
        escalation = clock.set(() => { forceStop(); escalation = undefined; finish(); }, grace);
      } else forceStop();
    };
    const abortError = (): Error => (holdStdin || options.outsideLimit === true) && context.signal.reason instanceof Error ? context.signal.reason : new Error("Tool command cancelled");
    const abort = (): void => { stop(abortError()); };
    context.signal.addEventListener("abort", abort, { once: true });
    if (context.signal.aborted) { context.signal.removeEventListener("abort", abort); reject(abortError()); return; }
    const pipeStdin = holdStdin || options.closeStdin === true || options.input !== undefined;
    try { child = spawn(program, [...argumentsList], { env: environment, detached, windowsHide: true, stdio: [pipeStdin ? "pipe" : "ignore", "pipe", "pipe"] }); }
    catch (error) { context.signal.removeEventListener("abort", abort); reject(error instanceof Error ? error : new Error("Cannot start tool command", { cause: error })); return; }
    const timer = options.outsideLimit === true ? undefined : clock.set(() => stop(new Error("Tool command timed out")), options.timeoutMs ?? 30_000);
    if (options.input !== undefined) {
      child.stdin!.on("error", error => stop(error));
      child.stdin!.end(options.input);
    } else if (options.closeStdin === true) {
      // Windows service commands need a closed pipe, even with no bytes to deliver.
      child.stdin!.on("error", () => undefined);
      child.stdin!.end();
    }
    if (context.signal.aborted) abort();
    const collect = (chunk: Buffer, standard: boolean): void => {
      size += chunk.byteLength;
      if (size > (options.maxOutputBytes ?? 1024 * 1024)) stop(new Error("Tool output limit exceeded"));
      else if (standard) { const text = chunk.toString("utf8"); stdout += text; options.onStdout?.(text); }
      else stderr += chunk.toString("utf8");
    };
    child.stdout!.on("data", (chunk: Buffer) => collect(chunk, true));
    child.stderr!.on("data", (chunk: Buffer) => collect(chunk, false));
    child.once("error", (error) => { failure = error; });
    child.once("close", (code, signal) => {
      closed = true;
      exitCode = code ?? 1;
      if (signal !== null && failure === undefined) failure = new Error(`Tool command failed (${signal})`);
      finish();
    });
  });
}

class RetryableToolResult extends Error {}

async function loggedCapture(context: SetupToolContext, program: string, argumentsList: readonly string[], environment: NodeJS.ProcessEnv, options: ToolProcessOptions, rejectNonzero: boolean): Promise<ToolProcessResult> {
  const tool = (context.platform === "win32" ? win32.basename(program) : program.split("/").at(-1))!;
  const result = await runOutsideCommand(context, { tool, arguments: argumentsList, identity: options.identity, kind: options.kind ?? "local", clock: options.clock, stderr: options.stderr, limitMs: options.limitMs, log: options.log,
    retry: cause => cause instanceof RetryableToolResult, ...(context.downloadDelay === undefined ? {} : { wait: context.downloadDelay }) }, async (signal, record, clock) => {
    const captured = await captureToolProcess({ ...context, signal }, program, argumentsList, environment,
      { maxOutputBytes: 8 * 1024 * 1024, killGraceMs: 0, ...options, clock, outsideLimit: true,
        onResult: captured => { record(options.reading?.(captured) ?? captured); options.onResult?.(captured); } });
    if (options.kind === "network" && captured.exitCode !== 0 && options.retry?.(captured) === true) throw new RetryableToolResult("Transient tool failure");
    if (rejectNonzero && captured.exitCode !== 0) throw new Error(`Tool exited unsuccessfully (${captured.exitCode})`);
    return captured;
  });
  return result.value;
}

export function captureLoggedToolProcess(context: SetupToolContext, program: string, argumentsList: readonly string[], environment: NodeJS.ProcessEnv, options: ToolProcessOptions = {}): Promise<ToolProcessResult> {
  return loggedCapture(context, program, argumentsList, environment, options, false);
}

export async function runToolProcess(context: SetupToolContext, program: string, argumentsList: readonly string[], environment: NodeJS.ProcessEnv, options: ToolProcessOptions = {}): Promise<string> {
  return (await loggedCapture(context, program, argumentsList, environment, options, true)).stdout;
}
