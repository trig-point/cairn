import { spawn } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { connect, type Socket } from "node:net";
import { fileURLToPath } from "node:url";
import { AtomicOpenError, openAtomicSession as openOver, type AtomicClientTransport, type AtomicSession, type AtomicSessionOptions } from "./windows-atomic-client.ts";
import { windowsAtomicAsset } from "./windows-atomic-asset.ts";
import { rebaseCallerBudget, validateSessionBudget, type SessionBudget } from "./windows-atomic-budget.ts";
import { encodeFrame, FrameDecoder, type Frame } from "./windows-atomic-frame.ts";
import { ATOMIC_PROTOCOL } from "./windows-atomic-hello.ts";
import { directoryAbsent, verifyStaged } from "./windows-atomic-staged.ts";

export type AtomicSpawnOptions = Readonly<{ executable: string; runId: string; ownerPid?: number; env?: NodeJS.ProcessEnv | undefined }>;

/** The guardian's owner pipe, created only after reading its secret. */
const atomicOwnerPipe = (runId: string): string => `\\\\.\\pipe\\cairn-atomic-${runId}-owner`;

/** Starts the guardian image and speaks to it over its owner pipe, its raw output streams and its exit. */
export function spawnAtomicTransport(options: AtomicSpawnOptions): AtomicClientTransport {
  const decoder = new FrameDecoder(options.runId);
  const child = spawn(options.executable, ["guardian", "--protocol", ATOMIC_PROTOCOL, "--owner-pid", String(options.ownerPid ?? process.pid), "--run", options.runId], {
    stdio: ["pipe", "pipe", "pipe"], env: options.env, windowsHide: true,
  });
  let exited = false;
  // Only a real exit settles this one: a child error says nothing about the process.
  const guardianExited = new Promise<void>((resolve) => { child.once("exit", () => resolve()); });
  const guardianExit = new Promise<number | null>((resolve) => {
    child.once("exit", (code) => {
      exited = true;
      resolve(code);
      // A pipe held open by anything other than this guardian must not block a receive; buffered data drains first.
      if (socket !== undefined) setImmediate(() => end(new Error("the guardian exited")));
    });
    child.on("error", () => { exited = true; resolve(null); });
  });
  child.stdin.on("error", () => undefined);

  const inbox: Frame[] = [];
  let waiting: Readonly<{ resolve(frame: Frame): void; reject(error: Error): void }> | undefined;
  let ended: Error | undefined;
  let socket: Socket | undefined;
  const end = (error: Error): void => {
    ended ??= error;
    const waiter = waiting;
    waiting = undefined;
    waiter?.reject(ended);
  };
  const deliver = (frame: Frame): void => {
    const waiter = waiting;
    waiting = undefined;
    if (waiter === undefined) inbox.push(frame); else waiter.resolve(frame);
  };
  const attach = (connected: Socket): void => {
    socket = connected;
    connected.on("data", (chunk: Buffer) => {
      try { for (const frame of decoder.push(chunk)) deliver(frame); } catch { end(new Error("the owner pipe sent a bad frame")); connected.destroy(); }
    });
    connected.on("error", () => undefined);
    connected.on("close", () => end(new Error("the owner pipe closed")));
  };
  // The pipe exists only once the guardian reads its secret; retry until it appears or the guardian exits.
  let retryMs = 1;
  const dial = (): void => {
    if (exited || ended !== undefined) { end(new Error("the guardian exited before its pipe opened")); return; }
    const attempt = connect(atomicOwnerPipe(options.runId));
    attempt.once("connect", () => {
      attempt.removeAllListeners("error");
      if (exited || ended !== undefined) { attempt.destroy(); end(new Error("the guardian exited")); return; }
      attach(attempt);
    });
    attempt.once("error", () => {
      attempt.destroy();
      setTimeout(dial, retryMs);
      retryMs = Math.min(retryMs * 2, 50);
    });
  };

  return {
    bootstrap: (secret) => { child.stdin.end(secret); dial(); },
    send: (frame) => {
      if (socket === undefined || ended !== undefined) throw new Error("the owner pipe is not open");
      socket.write(encodeFrame(frame));
    },
    receive: () => {
      const queued = inbox.shift();
      if (queued !== undefined) return Promise.resolve(queued);
      if (ended !== undefined) return Promise.reject(ended);
      return new Promise((resolve, reject) => { waiting = { resolve, reject }; });
    },
    stdout: child.stdout,
    stderr: child.stderr,
    guardianExit,
    guardianExited,
    killGuardian: () => {
      end(new Error("the guardian was ended"));
      socket?.destroy();
      if (!exited) child.kill();
    },
    now: () => Math.floor(performance.now()),
    after: (until, expire) => {
      const timer = setTimeout(expire, Math.max(0, until - Math.floor(performance.now())));
      return () => clearTimeout(timer);
    },
    random: (size) => randomBytes(size),
    verifyStaged,
    directoryAbsent,
  };
}

type PublicSessionOptions<Options> = Options extends unknown ? Omit<Options, "runId" | "origin"> : never;
export type AtomicOpenOptions = PublicSessionOptions<AtomicSessionOptions> & Readonly<{
  runId?: string;
  /** The guardian's environment, inherited by the target; defaults to this process's environment. */
  env?: NodeJS.ProcessEnv | undefined;
  /** When `budget.callerRemainingMs` was measured via `performance.now()`. Defaults to the call time. */
  openOrigin?: number;
}>;

/** Opener dependencies, exposed so tests can count spawns and step the clock. */
export type AtomicOpenSeams = Readonly<{
  executable(): Promise<string>;
  spawn(options: AtomicSpawnOptions): AtomicClientTransport;
  now(): number;
}>;

const PACKAGED: AtomicOpenSeams = {
  executable: async () => fileURLToPath((await windowsAtomicAsset()).url),
  spawn: spawnAtomicTransport,
  now: () => Math.floor(performance.now()),
};

/** Refuses a malformed, over-limit or spent budget, charging the caller from `openOrigin` to `now`. */
function chargedBudget(budget: SessionBudget, openOrigin: number, now: number): SessionBudget {
  try {
    const valid = validateSessionBudget(budget);
    return { ...valid, callerRemainingMs: rebaseCallerBudget(valid.callerRemainingMs, openOrigin, now) };
  } catch {
    throw new AtomicOpenError("bounds");
  }
}

export async function openAtomicSessionWith(options: AtomicOpenOptions, seams: AtomicOpenSeams): Promise<AtomicSession> {
  const openOrigin = Math.floor(options.openOrigin ?? seams.now());
  chargedBudget(options.budget, openOrigin, seams.now());
  const executable = await seams.executable();
  const { env, ...session } = options;
  const runId = session.runId ?? randomUUID();
  let transport: AtomicClientTransport;
  try { transport = seams.spawn({ executable, runId, env }); } catch { throw new AtomicOpenError("launch"); }
  const origin = seams.now();
  let budget: SessionBudget;
  try { budget = chargedBudget(options.budget, openOrigin, origin); } catch (error) { transport.killGuardian(); throw error; }
  // The client starts its clock at the same sample the rebase used, so spawn time is charged and nothing is skipped.
  return openOver({ ...session, runId, origin, budget }, transport);
}

/**
 * Opens a supervised Windows session on this package's verified guardian image. Time from `openOrigin` to the
 * session's own origin, including asset checks and spawn, comes out of the caller's remaining budget; a budget
 * that is malformed, over its limits or already spent is refused before any process starts.
 */
export async function openAtomicSession(options: AtomicOpenOptions): Promise<AtomicSession> {
  return openAtomicSessionWith(options, PACKAGED);
}
