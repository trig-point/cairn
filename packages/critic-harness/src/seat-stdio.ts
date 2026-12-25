// The narrow entry keeps the package barrel, and the SQLite it reaches, out of the review executor.
import { startWindowsJobTool } from "@cairn/host-service/windows-job-tool";
import { execFileSync, spawn, type ChildProcess, type ChildProcessByStdio } from "node:child_process";
import { join } from "node:path";
import type { Readable, Writable } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { DRAIN_MS, DRAIN_PROBE_MS, preparationGroupGone, releaseReviewProcess, reviewProcessCommand } from "./seat-cli-process.ts";

export const MESSAGE_LIMIT = 1_048_576;

export function killToolProcess(child: ChildProcess, env: NodeJS.ProcessEnv, inSeatSession = false): void {
  if (child.pid === undefined) return;
  try {
    if (process.platform === "win32") {
      execFileSync(join(env.SystemRoot ?? env.SYSTEMROOT ?? "", "System32", "taskkill.exe"), [
        "/PID", String(child.pid), "/T", "/F",
      ], { env, stdio: "ignore", timeout: 3_000, windowsHide: true });
    } else if (inSeatSession) {
      child.kill("SIGKILL");
    } else {
      process.kill(-child.pid, "SIGKILL");
    }
  } catch {
    child.kill("SIGKILL");
  }
}

type ToolProcessOptions = {
  command: string; args: string[]; cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal;
  /** On Windows, a tool given the seat's deadline runs in its own job that ends then; the others keep the plain spawn. */
  deadlineAt?: number | undefined;
  record?: ((pid: number | undefined) => void) | undefined;
  /** Leaves the tool in the seat's session, so the seat's exit proof finds it, and stops it by its own PID only. */
  inSeatSession?: boolean | undefined;
  receive(chunk: Buffer): void; disconnected(reason?: Error): void;
};

const disconnection = (reason: unknown): Error | undefined => reason === undefined || reason instanceof Error ? reason
  : new Error(typeof reason === "string" ? reason : "Tool disconnected", { cause: reason });

/** Windows runs the tool in its own job, so a descendant that outlives the tool process still ends with the seat. */
function startJobToolProcess(options: ToolProcessOptions, deadlineAt: number) {
  const tool = startWindowsJobTool({
    executable: options.command, args: options.args, cwd: options.cwd, env: options.env,
    runMs: Math.floor(deadlineAt - Date.now()), signal: options.signal,
  });
  let closed = false;
  let failure: Error | undefined;
  const abort = () => close(options.signal.reason);
  const close = (reason?: unknown) => {
    if (closed) return;
    closed = true;
    failure = disconnection(reason);
    options.signal.removeEventListener("abort", abort);
    tool.stop();
    tool.stdout.removeAllListeners("data");
    tool.stdout.resume();
    options.disconnected(failure);
  };
  tool.stderr.resume();
  tool.stdin.on("error", close);
  tool.stdout.on("data", (chunk: Buffer) => {
    if (closed) return;
    try { options.receive(chunk); } catch (error) { close(error); }
  });
  const ended = tool.exited.then((exit) => {
    close(exit.failure);
    return exit.cleanup || exit.gone === true;
  });
  options.signal.addEventListener("abort", abort, { once: true });
  return {
    close,
    exited: ended.then(() => undefined),
    drain(): Promise<boolean> {
      close();
      return ended;
    },
    send(payload: string): void {
      if (closed) throw failure ?? new Error("Tool connection unavailable");
      if (Buffer.byteLength(payload) > MESSAGE_LIMIT) throw new Error("Tool request exceeds frame limit");
      tool.stdin.write(payload);
    },
  };
}

export function startToolProcess(options: ToolProcessOptions) {
  options.signal.throwIfAborted();
  if (process.platform === "win32" && options.record === undefined && options.deadlineAt !== undefined) return startJobToolProcess(options, options.deadlineAt);
  const permit = options.record ? 3 : undefined;
  const launch = reviewProcessCommand(options.command, options.args, permit);
  const child = spawn(launch.command, launch.args, {
    cwd: options.cwd, env: options.env, stdio: ["pipe", "pipe", "ignore", permit ? "pipe" : "ignore"],
    detached: process.platform !== "win32" && !options.inSeatSession, windowsHide: true,
  }) as ChildProcessByStdio<Writable, Readable, null>;
  const { stdin, stdout } = child;
  let closed = false;
  let childClosed = false;
  let drainage: Promise<boolean> | undefined;
  let failure: Error | undefined;
  async function confirmDrain(): Promise<boolean> {
    const deadline = performance.now() + DRAIN_MS;
    while (true) {
      const remaining = deadline - performance.now();
      if (remaining <= 0) { child.unref(); return false; }
      if (childClosed && (child.pid === undefined || preparationGroupGone(child.pid))) return true;
      await delay(Math.min(remaining, DRAIN_PROBE_MS));
    }
  }
  const close = (reason?: unknown) => {
    if (closed) return;
    closed = true;
    failure = disconnection(reason);
    options.signal.removeEventListener("abort", abort);
    try {
      killToolProcess(child, options.env, options.inSeatSession);
    } catch (error) {
      failure ??= new Error("Could not stop tool process", { cause: error });
    } finally {
      stdin.destroy();
      stdout.destroy();
      child.stdio[3]?.destroy();
      if (permit) drainage = confirmDrain();
      options.disconnected(failure);
    }
  };
  const abort = () => close(options.signal.reason);
  child.once("error", close);
  child.once("exit", () => close());
  const exited = new Promise<void>(resolve => child.once("close", () => {
    childClosed = true;
    close();
    resolve();
  }));
  stdin.on("error", close);
  stdout.on("error", close);
  stdout.on("data", (chunk: Buffer) => {
    if (closed) return;
    try { options.receive(chunk); } catch (error) { close(error); }
  });
  options.signal.addEventListener("abort", abort, { once: true });
  if (permit) {
    try {
      options.record?.(child.pid);
      options.signal.throwIfAborted();
      releaseReviewProcess(child, permit, close);
    } catch (error) { close(error); }
  }
  return {
    close,
    exited,
    drain(): Promise<boolean> {
      close();
      return drainage ??= confirmDrain();
    },
    send(payload: string): void {
      if (closed) throw failure ?? new Error("Tool connection unavailable");
      if (Buffer.byteLength(payload) > MESSAGE_LIMIT) throw new Error("Tool request exceeds frame limit");
      stdin.write(payload);
    },
  };
}
