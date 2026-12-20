import {
  CodexAppServerError,
  isRecord,
  readThreadId,
  type CodexAppServer,
  type CodexAppServerClient,
  type CodexAppServerFailureReason,
} from "./transcript/codex/app-server.ts";
import type { UplinkTimer } from "./uplink/socket.ts";

/**
 * The one model-visible line every web-spawned Codex conversation starts with. Codex 0.159.0 on
 * Windows resumes a thread only once it has a rollout file, and injecting an item is what writes
 * one without a model turn (CAI-2034).
 */
export const CAIRN_CODEX_SESSION_LINE = "Cairn agent session.";

/** An archive's cap: waiting for its child to start, and the thread/archive call itself. */
const CODEX_ARCHIVE_CAP_MS = 3_000;

export type CodexThreadFailureReason = CodexAppServerFailureReason;

/** A thread operation's failure; it names the thread once thread/start has, since it persists. */
export class CodexThreadError extends CodexAppServerError {
  public readonly threadId: string | undefined;

  public constructor(reason: CodexThreadFailureReason, message: string, threadId?: string, rpcCode?: number) {
    super(reason, message, rpcCode);
    this.name = "CodexThreadError";
    this.threadId = threadId;
  }
}

/**
 * A fresh app-server for one thread operation, built from the same config as the connector's
 * shared one plus the launch route's `-c` flags for a create. The operation stops it and waits
 * for its child to exit, because a Codex app server keeps a created thread's writer until it exits (incident-819).
 */
export type CodexThreadServer = CodexAppServerClient & Pick<CodexAppServer, "stopAndWaitForExit" | "observesCodexExit">;

const SHIM_REFUSAL = "on Windows a Codex thread create or archive needs connector.transcript.codexExecutablePath set to codex.exe:"
  + " under the npm shim, codex.exe is a grandchild whose exit the connector cannot observe,"
  + " so it cannot show that the thread's writer was released";

export type CodexThreadOptions = Readonly<{
  startServer: () => CodexThreadServer;
  /** The thread's working directory; the thread records it and `codex resume` runs in it. */
  cwd: string;
  /** Milliseconds left of the action's own absolute deadline, never a fresh timeout. */
  remainingMs: () => number;
  signal: AbortSignal;
  onDiagnostic: (message: string, error?: unknown) => void;
}>;

/** A created, persisted thread whose app-server child has already exited. */
export interface OpenCodexThread {
  readonly threadId: string;
  /** Nothing is left to release: the thread's own child exited before the create returned. */
  reap(): Promise<void>;
}

/**
 * Creates a Codex thread on its own app-server child: `thread/start` in the given directory, then
 * one injected developer line so the thread has a rollout file before anything resumes it. The
 * child has exited before this settles, on every path, so the pane's `codex resume` can take the
 * thread's writer. Never retried: a lost reply may already have minted a thread. On Windows it
 * refuses as executable-path-required, before any child starts, unless codex.exe is configured.
 */
export async function openCodexThread(options: CodexThreadOptions): Promise<OpenCodexThread> {
  const { remainingMs, signal } = options;
  const server = options.startServer();
  if (!server.observesCodexExit) {
    options.onDiagnostic(`codex thread was not created: ${SHIM_REFUSAL}`);
    throw new CodexThreadError("executable-path-required", `codex thread was not created: ${SHIM_REFUSAL}`);
  }
  let createdId: string | undefined;
  let outcome: Readonly<{ threadId: string }> | CodexThreadError;
  try {
    const started = await server.call({
      method: "thread/start",
      params: { cwd: options.cwd },
      remainingMs,
      signal,
    });
    createdId = threadIdOf(started);
    const injected = await server.call({
      method: "thread/inject_items",
      params: {
        threadId: createdId,
        items: [{
          type: "message",
          role: "developer",
          content: [{ type: "input_text", text: CAIRN_CODEX_SESSION_LINE }],
        }],
      },
      remainingMs,
      signal,
    });
    if (!isEmptyRecord(injected)) {
      throw new CodexThreadError("malformed-reply", "thread/inject_items did not return an empty result");
    }
    outcome = { threadId: createdId };
  } catch (error: unknown) {
    const cause = error instanceof CodexAppServerError
      ? error
      : new CodexAppServerError("malformed-reply", "codex thread exchange failed unexpectedly");
    outcome = new CodexThreadError(cause.reason, cause.message, createdId, cause.rpcCode);
  }
  const exited = await server.stopAndWaitForExit();
  if (outcome instanceof CodexThreadError) {
    if (!exited) {
      options.onDiagnostic(`codex app-server outlived its kill after a failed thread create${
        outcome.threadId === undefined ? "" : ` (thread ${outcome.threadId})`}`);
    }
    throw outcome;
  }
  const threadId = outcome.threadId;
  if (!exited) {
    throw new CodexThreadError("deadline", "codex app-server outlived its kill, so it may still hold the thread", threadId);
  }
  return { threadId, reap: () => Promise.resolve() };
}

export type ArchiveCodexThreadOptions = Readonly<{
  startServer: () => CodexThreadServer;
  threadId: string;
  signal: AbortSignal;
  timer: UplinkTimer;
  onDiagnostic: (message: string, error?: unknown) => void;
}>;

/**
 * Archives an unlaunched thread on its own app-server child, bounded by its own cap instead of an
 * action's deadline; the child is stopped and awaited afterwards. Best effort and never retried:
 * logs a fixed category, never throws, and returns whether the thread was archived. On Windows
 * it starts no child unless codex.exe is configured.
 */
export async function archiveCodexThread(options: ArchiveCodexThreadOptions): Promise<boolean> {
  if (options.signal.aborted) {
    options.onDiagnostic(`could not archive unlaunched codex thread ${options.threadId}: cancelled`);
    return false;
  }
  const server = options.startServer();
  if (!server.observesCodexExit) {
    options.onDiagnostic(`could not archive unlaunched codex thread ${options.threadId}: ${SHIM_REFUSAL}`);
    return false;
  }
  const capped = new AbortController();
  const stop = (): void => capped.abort();
  options.signal.addEventListener("abort", stop, { once: true });
  let capHit = false;
  const capTimer = options.timer.setTimeout(() => {
    capHit = true;
    capped.abort();
  }, CODEX_ARCHIVE_CAP_MS);
  let archived = false;
  try {
    await server.call({
      method: "thread/archive",
      params: { threadId: options.threadId },
      remainingMs: () => (capped.signal.aborted ? 0 : CODEX_ARCHIVE_CAP_MS),
      signal: capped.signal,
    });
    archived = true;
  } catch (error: unknown) {
    const reason = capHit ? "deadline" : error instanceof CodexAppServerError ? error.reason : "malformed-reply";
    options.onDiagnostic(`could not archive unlaunched codex thread ${options.threadId}: ${reason}`);
  } finally {
    options.timer.clearTimeout(capTimer);
    options.signal.removeEventListener("abort", stop);
  }
  if (!await server.stopAndWaitForExit()) {
    options.onDiagnostic(`codex app-server for the archive of thread ${options.threadId} outlived its kill`);
  }
  return archived;
}

function threadIdOf(result: unknown): string {
  const threadId = readThreadId(result);
  if (threadId === undefined) {
    throw new CodexThreadError("malformed-reply", "thread/start did not return a UUID-shaped thread id");
  }
  return threadId;
}

function isEmptyRecord(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0;
}
