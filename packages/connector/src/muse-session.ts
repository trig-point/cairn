import { randomBytes } from "node:crypto";
import { isResumeSessionId } from "@cairn/contract";

import {
  MuseServeError,
  isRecord,
  type MuseServeClient,
  type MuseServeFailureReason,
} from "./transcript/muse/serve-client.ts";

/** A session operation's failure; categories match the serve client's, as CodexThreadError matches its own. */
export class MuseSessionError extends MuseServeError {
  public constructor(reason: MuseServeFailureReason, message: string, rpcCode?: number, rpcKind?: string) {
    super(reason, message, rpcCode, rpcKind);
    this.name = "MuseSessionError";
  }
}

/** A fresh serve client for one session operation, stopped and awaited by that operation. */
export type MuseSessionServer = Pick<MuseServeClient, "call" | "stopAndWaitForExit">;

export type MuseSessionOptions = Readonly<{
  startServer: () => MuseSessionServer;
  /** The session's workspace root; the session records it and `muse resume` runs in it. */
  cwd: string;
  /** Milliseconds left of the action's own absolute deadline, never a fresh timeout. */
  remainingMs: () => number;
  signal: AbortSignal;
  onDiagnostic: (message: string, error?: unknown) => void;
  /** Mints the session id; defaults to a UUIDv7. Tests fix it. */
  newSessionId?: () => string;
}>;

/** A created, persisted session whose serve child has already exited. */
export interface OpenMuseSession {
  readonly sessionId: string;
  /** Nothing is left to release: the session's own child exited before the create returned. */
  reap(): Promise<void>;
}

/** A lowercase UUIDv7: the id shape `muse serve` requires for a caller-chosen session id. */
export function newMuseSessionId(nowMs: number = Date.now()): string {
  const bytes = randomBytes(16);
  bytes[0] = Math.floor(nowMs / 2 ** 40) & 0xff;
  bytes[1] = Math.floor(nowMs / 2 ** 32) & 0xff;
  bytes[2] = Math.floor(nowMs / 2 ** 24) & 0xff;
  bytes[3] = Math.floor(nowMs / 2 ** 16) & 0xff;
  bytes[4] = Math.floor(nowMs / 2 ** 8) & 0xff;
  bytes[5] = nowMs & 0xff;
  bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
  bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
  const hex = bytes.toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

let museSessionBusy = false;
const museSessionWaiters: Array<() => void> = [];

function releaseMuseSession(): void {
  const next = museSessionWaiters.shift();
  if (next === undefined) museSessionBusy = false;
  else next();
}

// Keep creates apart until exit so a later start cannot prune an unnamed session.
async function acquireMuseSession(options: MuseSessionOptions): Promise<() => void> {
  if (options.signal.aborted) throw new MuseSessionError("cancelled", "muse session create was cancelled");
  const remaining = options.remainingMs();
  if (remaining <= 0) throw new MuseSessionError("deadline", "muse session create ran out of time");
  if (!museSessionBusy) {
    museSessionBusy = true;
    return releaseMuseSession;
  }
  return await new Promise<() => void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      options.signal.removeEventListener("abort", onAbort);
    };
    const cancel = (reason: "cancelled" | "deadline") => {
      const index = museSessionWaiters.indexOf(enter);
      if (index >= 0) museSessionWaiters.splice(index, 1);
      cleanup();
      reject(new MuseSessionError(reason, `muse session create ${reason} while waiting`));
    };
    const onAbort = () => cancel("cancelled");
    const enter = () => {
      cleanup();
      let expired: boolean;
      try {
        expired = options.remainingMs() <= 0;
      } catch (error: unknown) {
        reject(error instanceof Error ? error : new Error("muse session deadline read failed", { cause: error }));
        releaseMuseSession();
        return;
      }
      if (options.signal.aborted || expired) {
        reject(new MuseSessionError(options.signal.aborted ? "cancelled" : "deadline", "muse session create expired while waiting"));
        releaseMuseSession();
        return;
      }
      resolve(releaseMuseSession);
    };
    const timer = setTimeout(() => cancel("deadline"), remaining);
    timer.unref();
    options.signal.addEventListener("abort", onAbort, { once: true });
    museSessionWaiters.push(enter);
  });
}

/**
 * Creates a muse session on its own serve child: `session/start` with a connector-minted UUIDv7
 * id, in the given directory. The child has exited before this settles, on every path, so the
 * pane's `muse resume` never meets a live host holding the session (MSP `sessionInUse`).
 * Never retried: a lost reply may already have minted the session.
 */
export async function openMuseSession(options: MuseSessionOptions): Promise<OpenMuseSession> {
  const release = await acquireMuseSession(options);
  try {
    const sessionId = (options.newSessionId ?? newMuseSessionId)();
    const opened = await openServeSession(options, "muse serve", {
      method: "session/start",
      // Left to itself `muse serve` records its sign-in provider, which `muse resume` then refuses on the gateway.
      params: { commandId: newMuseSessionId(), sessionId, workspaceRoot: options.cwd, providerId: "meta" },
      extract: (reply) => sessionIdOf(reply, sessionId),
      afterStart: async (server) => {
        const commandId = newMuseSessionId();
        let renamed: unknown;
        try {
          renamed = await server.call({
            method: "session/rename",
            params: { commandId, sessionId, name: sessionId },
            remainingMs: options.remainingMs,
            signal: options.signal,
          });
        } catch (error: unknown) {
          if (error instanceof MuseServeError && error.reason === "rpc-error" && error.rpcCode === -32601) {
            options.onDiagnostic("muse serve does not support session/rename", error);
            return;
          }
          throw error;
        }
        // Muse removes unnamed, unturned sessions when a later session starts.
        if (isRecord(renamed) && renamed.commandId === commandId && renamed.status === "rejected") {
          throw new MuseSessionError("rpc-error", "session/rename rejected the session name");
        }
        if (!isRecord(renamed) || renamed.commandId !== commandId || renamed.status !== "accepted" || renamed.name !== sessionId) {
          throw new MuseSessionError("malformed-reply", "session/rename did not accept the session name");
        }
      },
    });
    if (options.signal.aborted) throw new MuseSessionError("cancelled", "muse session create was cancelled during shutdown");
    if (options.remainingMs() <= 0) throw new MuseSessionError("deadline", "muse session create timed out during shutdown");
    return opened;
  } finally {
    release();
  }
}

/** Creates an Antigravity conversation via `agy acp` (`session/new`) and waits for the child to exit. */
export async function openGeminiSession(options: Omit<MuseSessionOptions, "newSessionId">): Promise<OpenMuseSession> {
  return await openServeSession(options, "agy acp", {
    method: "session/new",
    params: { cwd: options.cwd, mcpServers: [] },
    extract: (reply) => {
      const sessionId = isRecord(reply) ? reply.sessionId : undefined;
      if (!isResumeSessionId(sessionId)) {
        throw new MuseSessionError("malformed-reply", "session/new did not return a valid conversation id");
      }
      return sessionId;
    },
  });
}

async function openServeSession(
  options: Omit<MuseSessionOptions, "newSessionId">,
  label: string,
  spec: Readonly<{ method: string; params: Record<string, unknown>; extract: (reply: unknown) => string;
    afterStart?: (server: MuseSessionServer) => Promise<void> }>,
): Promise<OpenMuseSession> {
  const server = options.startServer();
  let outcome: Readonly<{ sessionId: string }> | MuseSessionError;
  try {
    const started = await server.call({
      method: spec.method,
      params: spec.params,
      remainingMs: options.remainingMs,
      signal: options.signal,
    });
    outcome = { sessionId: spec.extract(started) };
    await spec.afterStart?.(server);
  } catch (error: unknown) {
    const cause = error instanceof MuseServeError
      ? error
      : new MuseServeError("malformed-reply", `${label} session exchange failed unexpectedly`);
    outcome = new MuseSessionError(cause.reason, cause.message, cause.rpcCode, cause.rpcKind);
  }
  const exited = await server.stopAndWaitForExit();
  if (outcome instanceof MuseSessionError) {
    if (!exited) {
      options.onDiagnostic(`${label} outlived its kill after a failed session create`);
    }
    throw outcome;
  }
  if (!exited) {
    throw new MuseSessionError("deadline", `${label} outlived its kill, so it may still hold the session`);
  }
  return { sessionId: outcome.sessionId, reap: () => Promise.resolve() };
}

function sessionIdOf(result: unknown, minted: string): string {
  const session = isRecord(result) ? result.session : undefined;
  const reported = isRecord(session) ? session.sessionId : undefined;
  if (reported !== minted) {
    throw new MuseSessionError("malformed-reply", "session/start did not return the minted session id");
  }
  return minted;
}
