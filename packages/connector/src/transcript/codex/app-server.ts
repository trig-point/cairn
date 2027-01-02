import { spawn, type ChildProcess } from "node:child_process";
import { opendir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { join, posix, win32 } from "node:path";

import {
  DEFAULT_CODEX_APP_SERVER_IDLE_STOP_MILLISECONDS,
  DEFAULT_CODEX_HOME_RELATIVE_PATH,
} from "@cairn/contract/config";
import { CODEX_APP_SERVER_FLOOR, cliVersionParts } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs, type MonotonicClock } from "@cairn/herdr-client";
import { createAgentCliResolver, resolveServiceAgentCli, runResolvedAgentCli, withWindowsScriptSignal, type AgentCliResolution } from "@cairn/host-service";

import {
  CODEX_CATALOG_KILL_GRACE_MS,
  killCodexTree,
  killWindowsTree,
  type KillContext,
  type TreeKillOutcome,
} from "../../launch-models.ts";
import type { UplinkTimer } from "../../uplink/socket.ts";

const MIN_CODEX_APP_SERVER_VERSION = cliVersionParts(CODEX_APP_SERVER_FLOOR);
const CODEX_APP_SERVER_START_STEP_CAP_MS = 10_000;
/** Give fresh launches time for a cold start and leave room for thread creation and herdr. */
const CODEX_THREAD_STARTUP_CAP_MS = 25_000;
/** The delay before the Nth restart after an unexpected exit or a failed start; the last repeats. */
const CODEX_APP_SERVER_RESTART_BACKOFF_MS: readonly number[] = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
/** A child that stays up this long resets the backoff. */
const CODEX_APP_SERVER_STABLE_UPTIME_MS = 60_000;
/** How long the child is kept for a reply its caller gave up on (a cancelled create's thread). */
const LATE_REPLY_CAP_MS = 15_000;
/** How often a dead root's process group is checked for survivors, on the injected timer. */
export const PROCESS_GROUP_PROBE_INTERVAL_MS = 100;
/**
 * From a child's kill, the longest a replacement waits for its process group (the SIGKILL grace
 * plus a margin). Past it the waiters are refused as deadline and nothing spawns until it is gone.
 */
export const PROCESS_GROUP_EXIT_BOUND_MS = CODEX_CATALOG_KILL_GRACE_MS + 1_000;
/** The same bound on Windows, where taskkill starts as its own process and can take a second or more. */
export const WINDOWS_TREE_EXIT_BOUND_MS = 10_000;
/** In UTF-16 units. One Codex item measured 1,033,893 characters, and a page can hold many. */
const DEFAULT_MAX_REPLY_LINE_LENGTH = 64 * 1024 * 1024;

const NIL_THREAD_ID = "00000000-0000-0000-0000-000000000000";
const UUID_SHAPE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
/** How codex 0.159.0 answers a method it does not know. */
const UNKNOWN_METHOD_CODE = -32600;
const ATTRIBUTABLE_LINE_HEAD = /^\{"id":(-?\d+)[,}]/u;
const ATTRIBUTION_HEAD_LENGTH = 32;

export type CodexAppServerFailureReason =
  | "executable-missing"
  | "executable-path-required"
  | "spawn-failed"
  | "unsupported-version"
  | "codex-home-mismatch"
  | "malformed-reply"
  | "oversized-reply"
  | "rpc-error"
  | "eof"
  | "deadline"
  | "start-timeout"
  | "cancelled"
  | "stopped";

/**
 * Messages carry only a fixed category, the JSON-RPC method, a numeric code or a Node error code:
 * app-server and child text can contain credentials or command lines.
 */
export class CodexAppServerError extends Error {
  public readonly reason: CodexAppServerFailureReason;
  /** The JSON-RPC error code when reason is rpc-error. */
  public readonly rpcCode: number | undefined;

  public constructor(reason: CodexAppServerFailureReason, message: string, rpcCode?: number) {
    super(message);
    this.name = "CodexAppServerError";
    this.reason = reason;
    this.rpcCode = rpcCode;
  }
}

function startupTimeout(stage: string): CodexAppServerError {
  return new CodexAppServerError("start-timeout", `startup timed out at ${stage}`);
}

/** The part of a child process the exchange uses, so tests can drive it without codex. */
export type AppServerChild = Pick<ChildProcess, "stdin" | "stdout" | "stderr" | "pid" | "once" | "on">;

/** What a start spawns: the configured executable (or codex from PATH), where, and with what environment. */
export type AppServerLaunch = Readonly<{
  executablePath: string | undefined;
  /** `-c` flags placed after `app-server`. */
  configArgs: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
}>;

export type CodexHomeSource = "config" | "environment" | "default";

export type CodexAppServerOptions = Readonly<{
  executablePath: string | undefined;
  configArgs?: readonly string[];
  codexHome: string;
  codexHomeSource: CodexHomeSource;
  /** The child's working directory, which must lie outside the connector's install tree. */
  workingDirectory: string;
  idleStopMilliseconds: number;
  clientVersion: string;
  timer: UplinkTimer;
  clock?: MonotonicClock;
  onDiagnostic: (message: string, error?: unknown) => void;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
  maxReplyLineLength?: number;
  /** Whether any process remains in the group; defaults to a signal-0 probe of the group. */
  processGroupAlive?: (processGroupId: number) => boolean;
  /** Resolves a path's real location for the CODEX_HOME check; defaults to fs realpath. */
  realpath?: (path: string) => Promise<string>;
  startChild?: (launch: AppServerLaunch) => AppServerChild;
  reapChild?: (child: AppServerChild) => void;
  /** Windows only: runs `taskkill /PID <pid> /T /F` and settles with its result; defaults to killWindowsTree. */
  killTree?: (pid: number) => Promise<TreeKillOutcome>;
}>;

export type CodexAppServerCall = Readonly<{
  method: string;
  params: unknown;
  /** Milliseconds left of the caller's own absolute deadline, never a fresh timeout. */
  remainingMs: () => number;
  signal: AbortSignal;
  /**
   * For a thread/start whose caller gave up: receives the thread id of a reply that arrives later.
   * Any other late outcome is logged as a possible orphan instead.
   */
  onLateThread?: (threadId: string) => void;
}>;

/** What thread operations and transcript readers need from the supervisor. */
export type CodexAppServerClient = Pick<CodexAppServer, "call">;

/** What the transcript reader calls, plus the version to name in its counts once a server has started. */
export type CodexTranscriptServer = CodexAppServerClient & Partial<Pick<CodexAppServer, "codexVersion">>;

/**
 * CODEX_HOME for the child: the config key, then the connector's own environment variable (the
 * pre-13.4 thread code inherited it), then `<home>/.codex`.
 */
export function resolveCodexHome(
  configured: string | undefined,
  environment: NodeJS.ProcessEnv,
  homeDirectory: string,
): Readonly<{ path: string; source: CodexHomeSource }> {
  if (configured !== undefined) {
    return { path: configured, source: "config" };
  }
  const inherited = environment.CODEX_HOME;
  if (inherited !== undefined && inherited.length > 0) {
    return { path: inherited, source: "environment" };
  }
  return { path: join(homeDirectory, DEFAULT_CODEX_HOME_RELATIVE_PATH), source: "default" };
}

/** The thread id of a thread/start result, lower-cased, or undefined when it is not UUID-shaped. */
export function readThreadId(result: unknown): string | undefined {
  const thread = isRecord(result) ? result.thread : undefined;
  const threadId = isRecord(thread) ? thread.id : undefined;
  return typeof threadId === "string" && UUID_SHAPE.test(threadId) ? threadId.toLowerCase() : undefined;
}

/**
 * A supervisor from the connector.transcript config keys, shared by the connector and lane-start.
 * It runs in the user's home, never inside an install tree; absent keys take their defaults.
 */
export function codexAppServerFromConfig(options: Readonly<{
  transcript: Readonly<{
    codexHome?: string | undefined;
    codexExecutablePath?: string | undefined;
    appServerIdleStopMilliseconds: number;
  }> | undefined;
  clientVersion: string;
  timer: UplinkTimer;
  onDiagnostic: (message: string, error?: unknown) => void;
  configArgs?: readonly string[];
  invocation?: Readonly<{ executable: string; cwd: string; environment: NodeJS.ProcessEnv & { CODEX_HOME: string } }>;
  environment?: NodeJS.ProcessEnv;
}>): CodexAppServer {
  const homeDirectory = homedir();
  const environment = options.environment ?? process.env;
  const codexHome = resolveCodexHome(options.transcript?.codexHome, environment, homeDirectory);
  return new CodexAppServer({
    executablePath: options.invocation?.executable ?? options.transcript?.codexExecutablePath,
    ...(options.configArgs === undefined ? {} : { configArgs: options.configArgs }),
    codexHome: options.invocation?.environment.CODEX_HOME ?? codexHome.path,
    codexHomeSource: options.invocation === undefined ? codexHome.source : "config",
    workingDirectory: options.invocation?.cwd ?? homeDirectory,
    env: options.invocation?.environment ?? environment,
    idleStopMilliseconds: options.transcript?.appServerIdleStopMilliseconds ?? DEFAULT_CODEX_APP_SERVER_IDLE_STOP_MILLISECONDS,
    clientVersion: options.clientVersion,
    timer: options.timer,
    onDiagnostic: options.onDiagnostic,
  });
}

/** The version after the first "/" of initialize's userAgent, e.g. "cairn-connector/0.159.0 (...)". */
function parseCodexVersion(userAgent: unknown): readonly [number, number, number] | undefined {
  if (typeof userAgent !== "string") {
    return undefined;
  }
  const slash = userAgent.indexOf("/");
  const match = slash < 0 ? null : /^(\d+)\.(\d+)\.(\d+)/u.exec(userAgent.slice(slash + 1));
  if (match === null) {
    return undefined;
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function requireSupportedCodexVersion(userAgent: unknown): readonly [number, number, number] {
  const version = parseCodexVersion(userAgent);
  if (version === undefined || !versionAtLeast(version, MIN_CODEX_APP_SERVER_VERSION)) {
    throw new CodexAppServerError(
      "unsupported-version",
      `codex app-server ${version === undefined ? "reported no readable version" : version.join(".")} is older than ${MIN_CODEX_APP_SERVER_VERSION.join(".")}`,
    );
  }
  return version;
}

function versionAtLeast(version: readonly number[], floor: readonly number[]): boolean {
  for (let index = 0; index < floor.length; index += 1) {
    const difference = (version[index] ?? 0) - (floor[index] ?? 0);
    if (difference !== 0) {
      return difference > 0;
    }
  }
  return true;
}

/**
 * Codex reports its home canonicalized (a configured /tmp path comes back as /private/tmp on
 * macOS), so a lexical match is tried first and real paths only when it differs.
 */
export async function sameCodexHome(
  reported: string,
  configured: string,
  platform: NodeJS.Platform,
  resolveRealPath: (path: string) => Promise<string> = realpath,
): Promise<boolean> {
  const normalize = (value: string) => normalizeCodexHome(value, platform);
  if (normalize(reported) === normalize(configured)) {
    return true;
  }
  try {
    const [reportedReal, configuredReal] = await Promise.all([resolveRealPath(reported), resolveRealPath(configured)]);
    return normalize(reportedReal) === normalize(configuredReal);
  } catch {
    return false;
  }
}

function normalizeCodexHome(path: string, platform: NodeJS.Platform): string {
  return platform === "win32" ? win32.resolve(path).toLowerCase() : posix.resolve(path);
}

async function readableCodexDirectory(path: string): Promise<string> {
  const directory = await realpath(path);
  await (await opendir(directory)).close();
  return directory;
}

export async function sameReadableCodexDirectory(
  pane: string | undefined,
  connector: string | undefined,
  platform: NodeJS.Platform,
  resolveDirectory = readableCodexDirectory,
): Promise<boolean> {
  const paths = platform === "win32" ? win32 : posix;
  if (pane === undefined || connector === undefined || !paths.isAbsolute(pane) || !paths.isAbsolute(connector)) {
    throw new Error("An absolute Codex folder is required");
  }
  const [panePath, connectorPath] = await Promise.all([resolveDirectory(pane), resolveDirectory(connector)]);
  return normalizeCodexHome(panePath, platform) === normalizeCodexHome(connectorPath, platform);
}

/** A dying child: waiters race its exit against the bound, which marks it overdue. */
type ExitingChild = {
  readonly pid: number | undefined;
  readonly exited: Promise<void>;
  /** Settles when the bound passes or the supervisor stops, so waiters re-check. */
  readonly released: Promise<void>;
  readonly release: () => void;
  readonly boundTimer: unknown;
  overdue: boolean;
};

type RunningChild = {
  readonly child: AppServerChild;
  readonly session: AppServerSession;
  /** Settles once the process and its whole process group (POSIX) or process tree (Windows) are gone. */
  readonly exited: Promise<void>;
  /** Set before a stop the supervisor chose, so the exit is not counted as a crash. */
  stopping: boolean;
  /** Whether Node has emitted the child's exit, after which its pid may belong to another process. */
  readonly exitReported: () => boolean;
  /** Windows: set once taskkill has been sent, so a child is killed at most once. */
  killSent: boolean;
};

/**
 * A stdio `codex app-server` child (task 13.4): the connector's shared one serves chat reads, and
 * a thread create or archive runs and stops its own. It starts on the first call that needs it,
 * probes the version and home, stops after the configured idle time, and restarts lazily with
 * backoff after a crash.
 */
export class CodexAppServer {
  readonly #options: CodexAppServerOptions;
  readonly #platform: NodeJS.Platform;
  readonly #stopController = new AbortController();
  #running: RunningChild | undefined;
  #codexVersion: string | undefined;
  #starting: Promise<AppServerSession> | undefined;
  /** The last child while it is still dying; no replacement starts before its group is gone. */
  #exiting: ExitingChild | undefined;
  #backoff: { promise: Promise<void>; release: () => void; timer: unknown } | undefined;
  #failures = 0;
  #active = 0;
  #idleTimer: unknown;
  #stableTimer: unknown;
  #stopped = false;
  /** While set, a stopped supervisor keeps probing its last child's process group. */
  #awaitingExit = false;

  public constructor(options: CodexAppServerOptions) {
    this.#options = options;
    this.#platform = options.platform ?? process.platform;
  }

  /** The running child's process id, for diagnostics and the smoke; undefined while none runs. */
  public get pid(): number | undefined {
    return this.#running?.child.pid;
  }

  /** The version the last successful handshake reported; undefined before one. */
  public get codexVersion(): string | undefined {
    return this.#codexVersion;
  }

  /** Sends one JSON-RPC request, starting the child first when none is running. */
  public async call(request: CodexAppServerCall): Promise<unknown> {
    if (this.#stopped) {
      throw new CodexAppServerError("stopped", `codex ${request.method} refused: the connector is stopping`);
    }
    if (request.signal.aborted) {
      throw new CodexAppServerError("cancelled", `codex ${request.method} was cancelled`);
    }
    if (request.remainingMs() <= 0) {
      throw new CodexAppServerError("deadline", `codex ${request.method} had no time left in the action budget`);
    }
    this.#active += 1;
    this.#clearIdle();
    try {
      const session = await this.#ready(request);
      return await session.call(request);
    } finally {
      this.#active -= 1;
      this.#scheduleIdle();
    }
  }

  /** Stops the child for good; later calls are refused as stopped. */
  public stop(): void {
    this.#stopped = true;
    const stopped = new CodexAppServerError("stopped", "codex app-server was stopped");
    this.#stopController.abort(stopped);
    this.#clearIdle();
    this.#options.timer.clearTimeout(this.#stableTimer);
    const backoff = this.#backoff;
    if (backoff !== undefined) {
      this.#options.timer.clearTimeout(backoff.timer);
      this.#backoff = undefined;
      backoff.release();
    }
    if (this.#running !== undefined) {
      this.#stopChild(this.#running, stopped);
    }
    const exiting = this.#exiting;
    if (exiting !== undefined) {
      this.#options.timer.clearTimeout(exiting.boundTimer);
      exiting.release();
    }
  }

  /**
   * False on Windows with no configured executable: the npm shim makes codex.exe a grandchild whose
   * exit this supervisor cannot observe, so a stop cannot show that a thread's writer was released.
   */
  public get observesCodexExit(): boolean {
    return this.#platform !== "win32" || this.#options.executablePath !== undefined;
  }

  /**
   * Stops like stop(), then settles true once the last child is gone, or false when the platform's
   * exit bound passes first. A thread's writer is held until then. On POSIX, gone means the
   * child's whole process group; on Windows it means the child itself, under this threat model:
   *
   * - W1, the holder. The writer is a LockFileEx lock on a File owned by the codex app-server
   *   process that answered thread/start (codex rust-v0.159.0, 687a119f: rollout/src/writer_lock.rs
   *   lines 27-30 and 52-65, rollout/src/recorder.rs lines 148 and 1005-1008). Rust opens Windows
   *   files non-inheritable, so no descendant holds it. For a thread create or archive that process
   *   is this child, spawned directly from connector.transcript.codexExecutablePath with no shell.
   * - W2, the proof. The child's exit event. libuv reports it from the process handle it holds, so
   *   it means the process has terminated. No process table is read.
   * - W3, the kill. Until Node emits exit, `taskkill /PID <pid> /T /F` is sent and its result read.
   *   The handle libuv holds keeps Windows from reusing the pid, and /T takes the descendants along
   *   while the tree is intact. After exit, nothing is killed by pid.
   * - W4, liveness. The exit event releases a waiting replacement even after the bound, so nothing
   *   wedges; a stop past the bound settles false and names the child.
   * - W5, the shim. Thread operations refuse a shim launch before spawning (see observesCodexExit).
   *   The shared chat-read child may still use the shim, because reads take no writer.
   *
   * Residuals:
   * - Windows releases a terminated process's file locks, but Microsoft's LockFileEx documentation
   *   notes that release timing depends on system resources; the exit event proves the holder is
   *   gone, not that the lock is immediately free. A pane resumes only after the create returns and
   *   herdr launches the agent, which leaves slack.
   * - A descendant that outlives the taskkill (one started after it, say) is left running, holding
   *   no writer.
   * - taskkill opens the pid by number a moment after it is spawned; a child that exits in that
   *   moment, with Node reporting the exit, frees its pid before taskkill opens it.
   */
  public async stopAndWaitForExit(waitMs = this.#exitBoundMs()): Promise<boolean> {
    this.#awaitingExit = true;
    this.stop();
    const exiting = this.#exiting;
    const lookupExit = this.#platform === "win32" ? undefined : this.#starting?.then(() => undefined, () => undefined);
    const exited = exiting?.exited ?? lookupExit;
    if (exited === undefined) {
      this.#awaitingExit = false;
      return true;
    }
    if (waitMs <= 0) {
      this.#awaitingExit = false;
      return false;
    }
    const timer = this.#options.timer;
    return await new Promise<boolean>((resolve) => {
      const bound = timer.setTimeout(() => {
        this.#awaitingExit = false;
        if (this.#platform === "win32") {
          this.#options.onDiagnostic(
            `codex app-server ${String(exiting?.pid)} did not exit within ${String(this.#exitBoundMs())} ms of its kill`,
          );
        }
        resolve(false);
      }, Math.min(waitMs, this.#exitBoundMs()));
      void exited.then(() => {
        timer.clearTimeout(bound);
        this.#awaitingExit = false;
        resolve(true);
      });
    });
  }

  async #ready(request: CodexAppServerCall): Promise<AppServerSession> {
    for (;;) {
      if (this.#stopped) {
        throw new CodexAppServerError("stopped", `codex ${request.method} refused: the connector is stopping`);
      }
      if (this.#starting !== undefined) {
        return await this.#bounded(this.#starting, request);
      }
      if (this.#running !== undefined) {
        return this.#running.session;
      }
      const exiting = this.#exiting;
      if (exiting !== undefined) {
        if (exiting.overdue) {
          throw new CodexAppServerError(
            "deadline",
            `codex ${request.method} refused: the previous app-server's process group outlived its bound`,
          );
        }
        await this.#bounded(Promise.race([exiting.exited, exiting.released]), request);
        continue;
      }
      if (this.#backoff !== undefined) {
        await this.#bounded(this.#backoff.promise, request);
        continue;
      }
      const starting = this.#start(request.method);
      this.#starting = starting;
      void starting.catch(() => undefined).finally(() => {
        if (this.#starting === starting) {
          this.#starting = undefined;
        }
      });
      return await this.#bounded(starting, request);
    }
  }

  /** Waits on shared work within one caller's own deadline and cancellation. */
  async #bounded<Value>(work: Promise<Value>, request: CodexAppServerCall): Promise<Value> {
    const remaining = request.remainingMs();
    if (remaining <= 0) {
      throw new CodexAppServerError("deadline", `codex ${request.method} had no time left to wait for the app-server`);
    }
    const timer = this.#options.timer;
    return await new Promise<Value>((resolve, reject) => {
      const onAbort = (): void => {
        finish();
        reject(new CodexAppServerError("cancelled", `codex ${request.method} was cancelled`));
      };
      const handle = timer.setTimeout(() => {
        finish();
        reject(new CodexAppServerError("deadline", `codex ${request.method} timed out waiting for the app-server`));
      }, Math.ceil(remaining));
      const finish = (): void => {
        timer.clearTimeout(handle);
        request.signal.removeEventListener("abort", onAbort);
      };
      request.signal.addEventListener("abort", onAbort, { once: true });
      work.then((value) => {
        finish();
        resolve(value);
      }, (error: unknown) => {
        finish();
        reject(error instanceof CodexAppServerError
          ? error
          : new CodexAppServerError("malformed-reply", "codex app-server start failed unexpectedly"));
      });
    });
  }

  async #start(method: string): Promise<AppServerSession> {
    const options = this.#options;
    const startupDeadline = method === "thread/start"
      ? Deadline.after(CODEX_THREAD_STARTUP_CAP_MS, options.clock ?? monotonicNowMs)
      : undefined;
    const remainingMs = () => startupDeadline?.remainingMs() ?? CODEX_APP_SERVER_START_STEP_CAP_MS;
    const launch: AppServerLaunch = {
      executablePath: options.executablePath,
      configArgs: options.configArgs ?? [],
      cwd: options.workingDirectory,
      env: { ...(options.env ?? process.env), CODEX_HOME: options.codexHome },
    };
    let running: RunningChild;
    try {
      const child = options.startChild?.(launch);
      if (child !== undefined) running = this.#registerChild(child);
      else if (launch.executablePath === undefined) running = await this.#spawnResolvedAppServer(launch, remainingMs);
      else running = this.#registerChild(spawnAppServer(launch.executablePath, ["app-server", ...launch.configArgs], launch, this.#platform));
    } catch (error: unknown) {
      const failure = error instanceof CodexAppServerError ? error : spawnFailure(error);
      if (!this.#stopped) this.#recordStartFailure(failure);
      throw failure;
    }
    const neverCancelled = new AbortController().signal;
    let stage = "initialize";
    const step = (rpcMethod: string, params: unknown): Promise<unknown> => {
      stage = rpcMethod;
      return running.session.call({ method: rpcMethod, params, remainingMs, signal: neverCancelled });
    };
    try {
      const initialized = await step("initialize", {
        clientInfo: { name: "cairn-connector", version: options.clientVersion },
        capabilities: { experimentalApi: true },
      });
      const reply = isRecord(initialized) ? initialized : {};
      const version = requireSupportedCodexVersion(reply.userAgent);
      stage = "CODEX_HOME check";
      const sameHome = typeof reply.codexHome === "string" && await this.#checkCodexHome(reply.codexHome, remainingMs());
      if (!sameHome) {
        throw new CodexAppServerError("codex-home-mismatch", "codex app-server does not run under the configured CODEX_HOME");
      }
      running.session.notify("initialized");
      await this.#probeCapability(step);
      this.#requireStarted(running, remainingMs(), stage);
      this.#codexVersion = version.join(".");
      options.onDiagnostic(
        `codex app-server started: pid ${String(running.child.pid)}, codex ${this.#codexVersion}, CODEX_HOME from ${options.codexHomeSource}`,
      );
      this.#stableTimer = options.timer.setTimeout(() => {
        this.#failures = 0;
      }, CODEX_APP_SERVER_STABLE_UPTIME_MS);
      return running.session;
    } catch (error: unknown) {
      const cause = error instanceof CodexAppServerError
        ? error
        : new CodexAppServerError("malformed-reply", "codex app-server start failed unexpectedly");
      const failure = cause.reason === "deadline" ? startupTimeout(stage) : cause;
      if (this.#running === running) {
        this.#stopChild(running, failure);
        this.#recordStartFailure(failure);
      }
      throw failure;
    }
  }

  #requireStarted(running: RunningChild, remainingMs: number, stage: string): void {
    const expired = remainingMs <= 0;
    if (expired || this.#running !== running) {
      throw expired ? startupTimeout(stage) : new CodexAppServerError("eof", "codex app-server exited while starting");
    }
  }

  #recordStartFailure(failure: CodexAppServerError): void {
    const detail = failure.reason === "start-timeout" ? failure.message : failure.reason;
    this.#recordFailure(`codex app-server did not start: ${detail}`);
  }

  #registerChild(child: AppServerChild): RunningChild {
    const options = this.#options;
    let exitReported = false;
    // Registered before the session's own exit handling, so a reap started by the exit sees it.
    child.once("exit", () => {
      exitReported = true;
    });
    const exited = new Promise<void>((resolve) => {
      child.once("exit", () => this.#awaitGroupGone(child.pid, resolve));
      // A spawn that failed has no process to wait for, and emits no exit.
      child.on("error", () => {
        if (child.pid === undefined) {
          resolve();
        }
      });
    });
    const running: RunningChild = {
      child,
      exited,
      stopping: false,
      exitReported: () => exitReported,
      killSent: false,
      session: new AppServerSession(child, {
        timer: options.timer,
        maxLineLength: options.maxReplyLineLength ?? DEFAULT_MAX_REPLY_LINE_LENGTH,
        onEnd: (error) => this.#childEnded(running, error),
        onLateSettled: () => this.#scheduleIdle(),
        onPossibleOrphan: (method, why, caller) => options.onDiagnostic(
          `${caller === "gave-up" ? "a cancelled" : "a pending"} codex ${method} gave ${ORPHAN_CATEGORY[why]}; anything it created may be orphaned`,
        ),
      }),
    };
    this.#running = running;
    return running;
  }

  async #spawnResolvedAppServer(launch: AppServerLaunch, remainingMs: () => number): Promise<RunningChild> {
    const lookup = this.#platform !== "win32" && launch.env.CAIRN_INSTALLED_AGENT_KINDS !== undefined
      ? resolveServiceAgentCli("codex", launch.env)
      : await this.#lookupCodex(launch.env, remainingMs());
    this.#stopController.signal.throwIfAborted();
    if (remainingMs() <= 0 || (!lookup.found && lookup.timedOut)) throw startupTimeout("executable lookup");
    if (!lookup.found) throw lookup.absent
      ? new CodexAppServerError("executable-missing", "codex app-server executable was not found")
      : new CodexAppServerError("spawn-failed", "codex app-server executable lookup failed");
    const started = Promise.withResolvers<RunningChild>();
    void runResolvedAgentCli(lookup, ["app-server", ...launch.configArgs], this.#platform, (program, args, env) => {
      const child = spawnAppServer(program, args, { ...launch, env }, this.#platform);
      // Stop must see the child before the resolved start yields.
      started.resolve(this.#registerChild(child));
      // Windows command shims use a temporary script that must outlive the child.
      return new Promise<void>(resolve => { child.once("close", resolve); });
    }).catch(started.reject);
    return started.promise;
  }

  async #lookupCodex(env: NodeJS.ProcessEnv, remainingMs: number): Promise<AgentCliResolution> {
    const timeout = new AbortController();
    const signal = AbortSignal.any([this.#stopController.signal, timeout.signal]);
    signal.throwIfAborted();
    const cancelled = Promise.withResolvers<never>();
    const abort = () => cancelled.reject(signal.reason);
    if (this.#platform === "win32") signal.addEventListener("abort", abort, { once: true });
    const timer = this.#options.timer;
    const expiry = startupTimeout("executable lookup");
    if (remainingMs <= 0) throw expiry;
    const deadline = timer.setTimeout(() => timeout.abort(expiry), Math.ceil(remainingMs));
    try {
      const resolveCli = createAgentCliResolver(this.#platform, undefined, env, "login", undefined, signal);
      const lookup = withWindowsScriptSignal(signal, () => resolveCli("codex"));
      if (this.#platform === "win32") return await Promise.race([lookup, cancelled.promise]);
      const result = await lookup;
      signal.throwIfAborted();
      return result;
    } finally {
      timer.clearTimeout(deadline);
      signal.removeEventListener("abort", abort);
    }
  }

  async #checkCodexHome(reported: string, remainingMs: number): Promise<boolean> {
    const { codexHome, realpath, timer } = this.#options;
    const expiry = startupTimeout("CODEX_HOME check");
    if (remainingMs <= 0) throw expiry;
    const work = sameCodexHome(reported, codexHome, this.#platform, realpath);
    let handle: unknown;
    const expired = new Promise<never>((_resolve, reject) => {
      handle = timer.setTimeout(() => reject(expiry), Math.ceil(remainingMs));
    });
    try {
      return await Promise.race([work, expired]);
    } finally {
      timer.clearTimeout(handle);
    }
  }

  /** A nil thread id answers "not supported yet" on a codex that has the method, -32600 on one without. */
  async #probeCapability(step: (method: string, params: unknown) => Promise<unknown>): Promise<void> {
    try {
      await step("thread/items/list", { threadId: NIL_THREAD_ID, limit: 1 });
    } catch (error: unknown) {
      if (!(error instanceof CodexAppServerError) || error.reason !== "rpc-error") {
        throw error;
      }
      if (error.rpcCode === UNKNOWN_METHOD_CODE) {
        throw new CodexAppServerError("unsupported-version", "codex app-server has no thread/items/list");
      }
    }
  }

  #childEnded(running: RunningChild, error: CodexAppServerError): void {
    if (this.#running !== running) {
      return;
    }
    this.#running = undefined;
    this.#trackExit(running);
    this.#options.timer.clearTimeout(this.#stableTimer);
    this.#clearIdle();
    if (running.stopping) {
      return;
    }
    // A protocol failure leaves a live child that must not keep serving.
    this.#reap(running);
    this.#recordFailure(`codex app-server ended unexpectedly: ${error.reason}`);
  }

  /** The bound runs from this moment, when the child has been ended and its kill sent. */
  #trackExit(running: RunningChild): void {
    let release: () => void = () => undefined;
    const released = new Promise<void>((resolve) => {
      release = resolve;
    });
    const exiting: ExitingChild = {
      pid: running.child.pid,
      exited: running.exited,
      released,
      release,
      overdue: false,
      boundTimer: this.#options.timer.setTimeout(() => {
        exiting.overdue = true;
        this.#options.onDiagnostic(this.#platform === "win32"
          ? `codex app-server ${String(exiting.pid)} did not exit within ${String(this.#exitBoundMs())} ms of its kill; no replacement starts until it does`
          : "codex app-server process group outlived its kill; no replacement starts until it is gone");
        exiting.release();
      }, this.#exitBoundMs()),
    };
    this.#exiting = exiting;
    void running.exited.then(() => {
      this.#options.timer.clearTimeout(exiting.boundTimer);
      if (this.#exiting === exiting) {
        this.#exiting = undefined;
      }
    });
  }

  /**
   * A POSIX shim launcher can exit on SIGTERM while its worker ignores it until the SIGKILL, so a
   * replacement waits for the whole group. On Windows the child's own exit is the proof (see
   * stopAndWaitForExit).
   */
  #awaitGroupGone(processGroupId: number | undefined, resolve: () => void): void {
    if (processGroupId === undefined || this.#platform === "win32") {
      resolve();
      return;
    }
    const groupAlive = this.#options.processGroupAlive ?? isProcessGroupAlive;
    // Probing outlives the bound, so a later call recovers once the group is finally gone.
    const probe = (): void => {
      if (!groupAlive(processGroupId)) {
        resolve();
        return;
      }
      if (this.#stopped && !this.#awaitingExit) {
        return;
      }
      this.#options.timer.setTimeout(probe, PROCESS_GROUP_PROBE_INTERVAL_MS);
    };
    probe();
  }

  #recordFailure(message: string): void {
    this.#failures += 1;
    if (this.#stopped) {
      this.#options.onDiagnostic(message);
      return;
    }
    const schedule = CODEX_APP_SERVER_RESTART_BACKOFF_MS;
    const delay = schedule[Math.min(this.#failures, schedule.length) - 1] ?? 0;
    this.#options.onDiagnostic(`${message}; next start no sooner than ${String(delay)} ms`);
    let release: () => void = () => undefined;
    const promise = new Promise<void>((resolve) => {
      release = resolve;
    });
    const timer = this.#options.timer.setTimeout(() => {
      this.#backoff = undefined;
      release();
    }, delay);
    this.#backoff = { promise, release, timer };
  }

  #stopChild(running: RunningChild, error: CodexAppServerError): void {
    running.stopping = true;
    running.session.end(error);
    try {
      // eslint-disable-next-line cairn/child-stdin-error-listener -- the AppServerSession built with this child listens for stdin errors.
      running.child.stdin?.end();
    } catch {
      // The kill below covers a child whose stdin is already gone.
    }
    this.#reap(running);
  }

  #reap(running: RunningChild): void {
    const child = running.child;
    if (this.#options.reapChild !== undefined) {
      this.#options.reapChild(child);
      return;
    }
    if (this.#platform === "win32") {
      const pid = child.pid;
      if (pid !== undefined && !running.exitReported() && !running.killSent) {
        running.killSent = true;
        void (this.#options.killTree ?? killWindowsTree)(pid).then((outcome) => {
          if (outcome === "failed") {
            this.#options.onDiagnostic(`taskkill failed on codex app-server ${String(pid)}; waiting for it to exit`);
          }
        });
      }
      return;
    }
    const killContext: KillContext = {
      timer: this.#options.timer,
      platform: this.#platform,
      onDiagnostic: (message) => this.#options.onDiagnostic(message),
    };
    void killCodexTree(child as ChildProcess, killContext);
  }

  #exitBoundMs(): number {
    return this.#platform === "win32" ? WINDOWS_TREE_EXIT_BOUND_MS : PROCESS_GROUP_EXIT_BOUND_MS;
  }

  /** A reply still owed to a caller that gave up counts as activity, so the idle stop waits for it. */
  #scheduleIdle(): void {
    if (this.#active > 0 || this.#running === undefined || this.#running.session.lateCount > 0 || this.#stopped) {
      return;
    }
    this.#clearIdle();
    const idleMs = this.#options.idleStopMilliseconds;
    this.#idleTimer = this.#options.timer.setTimeout(() => {
      this.#idleTimer = undefined;
      const running = this.#running;
      if (running !== undefined && this.#active === 0 && running.session.lateCount === 0) {
        this.#options.timer.clearTimeout(this.#stableTimer);
        this.#stopChild(running, new CodexAppServerError("stopped", "codex app-server stopped when idle"));
        this.#options.onDiagnostic(`codex app-server stopped after ${String(idleMs)} ms idle`);
      }
    }, idleMs);
  }

  #clearIdle(): void {
    if (this.#idleTimer !== undefined) {
      this.#options.timer.clearTimeout(this.#idleTimer);
      this.#idleTimer = undefined;
    }
  }
}

function spawnAppServer(executable: string, args: readonly string[], launch: AppServerLaunch, platform: NodeJS.Platform): ChildProcess {
  return spawn(executable, args, {
    cwd: launch.cwd,
    env: launch.env,
    stdio: ["pipe", "pipe", "pipe"],
    windowsHide: true,
    detached: platform !== "win32",
  });
}

function isProcessGroupAlive(processGroupId: number): boolean {
  try {
    process.kill(-processGroupId, 0);
    return true;
  } catch (error: unknown) {
    // EPERM means a member exists that this user may not signal.
    return errorCode(error) !== "ESRCH";
  }
}

function spawnFailure(error: unknown): CodexAppServerError {
  const code = errorCode(error);
  return code === "ENOENT"
    ? new CodexAppServerError("executable-missing", "codex app-server executable was not found")
    : new CodexAppServerError("spawn-failed", `could not start codex app-server: ${code}`);
}

type PendingCall = Readonly<{
  method: string;
  /** A thread/start: rejecting it without a readable thread id may leave a thread nobody holds. */
  ownsOrphan: boolean;
  resolve: (result: unknown) => void;
  reject: (error: CodexAppServerError) => void;
}>;

type SessionOptions = Readonly<{
  timer: UplinkTimer;
  maxLineLength: number;
  onEnd: (error: CodexAppServerError) => void;
  /** A late reply arrived, or its wait ran out; the child may be idle now. */
  onLateSettled: () => void;
  /** A thread/start that may have minted a thread ended without handing its id to anyone. */
  onPossibleOrphan: (method: string, why: OrphanReason, caller: "gave-up" | "waiting") => void;
}>;

type OrphanReason = "cap" | "ended" | "oversized" | "refused" | "unreadable";

const ORPHAN_CATEGORY: Readonly<Record<OrphanReason, string>> = {
  cap: `no reply within ${String(LATE_REPLY_CAP_MS)} ms`,
  ended: "no reply before the app-server ended",
  oversized: "a reply over the line cap",
  refused: "an error reply",
  unreadable: "a reply naming no readable thread",
};

type LateReply = Readonly<{
  method: string;
  onThread: (threadId: string) => void;
  expiry: unknown;
}>;

type LateOutcome =
  | Readonly<{ kind: "thread"; threadId: string }>
  | Readonly<{ kind: "abandoned"; why: OrphanReason }>;

/** Read before a late entry is settled, so no reply shape can drop it unreported. */
function lateOutcomeOf(message: Readonly<Record<string, unknown>>): LateOutcome {
  if (isRecord(message.error)) {
    return { kind: "abandoned", why: "refused" };
  }
  const threadId = "result" in message ? readThreadId(message.result) : undefined;
  return threadId === undefined ? { kind: "abandoned", why: "unreadable" } : { kind: "thread", threadId };
}

/** One child's JSON-RPC exchange: newline-delimited requests out, replies matched back by id. */
class AppServerSession {
  readonly #child: AppServerChild;
  readonly #options: SessionOptions;
  readonly #pending = new Map<number, PendingCall>();
  readonly #late = new Map<number, LateReply>();
  #nextId = 1;
  #lineParts: string[] = [];
  #lineLength = 0;
  #discarding = false;
  #ended: CodexAppServerError | undefined;

  public constructor(child: AppServerChild, options: SessionOptions) {
    this.#child = child;
    this.#options = options;
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => this.#receive(chunk));
    child.stdout?.once("end", () => this.end(new CodexAppServerError("eof", "codex app-server closed its output")));
    child.stderr?.resume();
    child.stdin?.on("error", () => undefined);
    child.on("error", (error: Error) => this.end(spawnFailure(error)));
    child.once("exit", (code) => {
      this.end(new CodexAppServerError("eof", `codex app-server exited with code ${String(code)}`));
    });
  }

  public async call(request: CodexAppServerCall): Promise<unknown> {
    if (this.#ended !== undefined) {
      throw this.#ended;
    }
    const { method, signal } = request;
    if (signal.aborted) {
      throw new CodexAppServerError("cancelled", `codex ${method} was cancelled`);
    }
    const remaining = request.remainingMs();
    if (remaining <= 0) {
      throw new CodexAppServerError("deadline", `codex ${method} had no time left in the action budget`);
    }
    const id = this.#nextId;
    this.#nextId += 1;
    const timer = this.#options.timer;
    return await new Promise<unknown>((resolve, reject) => {
      const cleanup = (): void => {
        this.#pending.delete(id);
        timer.clearTimeout(handle);
        signal.removeEventListener("abort", onAbort);
      };
      const giveUp = (error: CodexAppServerError): void => {
        cleanup();
        if (request.onLateThread !== undefined && this.#ended === undefined) {
          const expiry = timer.setTimeout(() => this.#settleLate(id, { kind: "abandoned", why: "cap" }), LATE_REPLY_CAP_MS);
          this.#late.set(id, { method, onThread: request.onLateThread, expiry });
        }
        reject(error);
      };
      const onAbort = (): void => giveUp(new CodexAppServerError("cancelled", `codex ${method} was cancelled`));
      const handle = timer.setTimeout(() => {
        giveUp(new CodexAppServerError("deadline", `codex ${method} did not answer within the action budget`));
      }, Math.ceil(remaining));
      this.#pending.set(id, {
        method,
        ownsOrphan: request.onLateThread !== undefined,
        resolve: (result) => {
          cleanup();
          resolve(result);
        },
        reject: (error) => {
          cleanup();
          reject(error);
        },
      });
      signal.addEventListener("abort", onAbort, { once: true });
      this.#write({ id, method, params: request.params });
    });
  }

  /** Replies still owed to callers that gave up. */
  public get lateCount(): number {
    return this.#late.size;
  }

  public notify(method: string): void {
    this.#write({ method });
  }

  /** Fails every in-flight call with the first ending's reason; later endings change nothing. */
  public end(error: CodexAppServerError): void {
    if (this.#ended !== undefined) {
      return;
    }
    this.#ended = error;
    for (const id of [...this.#late.keys()]) {
      this.#settleLate(id, { kind: "abandoned", why: "ended" });
    }
    for (const pending of [...this.#pending.values()]) {
      if (pending.ownsOrphan) {
        this.#options.onPossibleOrphan(pending.method, "ended", "waiting");
      }
      pending.reject(error);
    }
    this.#options.onEnd(error);
  }

  #write(message: unknown): void {
    try {
      this.#child.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch (error: unknown) {
      this.end(new CodexAppServerError("eof", `could not write to codex app-server: ${errorCode(error)}`));
    }
  }

  /** Scans each chunk once, so a long line costs linear time, and never holds more than the cap. */
  #receive(chunk: string): void {
    let rest = chunk;
    while (rest.length > 0 && this.#ended === undefined) {
      const newline = rest.indexOf("\n");
      const segment = newline < 0 ? rest : rest.slice(0, newline);
      const lineEnds = newline >= 0;
      rest = lineEnds ? rest.slice(newline + 1) : "";
      if (this.#discarding) {
        this.#discarding = !lineEnds;
        continue;
      }
      if (this.#lineLength + segment.length > this.#options.maxLineLength) {
        const head = this.#lineHead(segment);
        this.#lineParts = [];
        this.#lineLength = 0;
        if (!this.#failOversized(head)) {
          return;
        }
        this.#discarding = !lineEnds;
        continue;
      }
      this.#lineParts.push(segment);
      this.#lineLength += segment.length;
      if (lineEnds) {
        const line = this.#lineParts.join("").trim();
        this.#lineParts = [];
        this.#lineLength = 0;
        if (line.length > 0) {
          this.#dispatch(line);
        }
      }
    }
  }

  /**
   * The only exit for a late entry, and the only code that removes one or cancels its cap: the
   * handler gets a readable thread id, or the possible orphan is logged. A handler runs before the
   * idle recheck, so a call it makes counts as activity.
   */
  #settleLate(id: number, outcome: LateOutcome): void {
    const late = this.#late.get(id);
    if (late === undefined) {
      return;
    }
    this.#late.delete(id);
    this.#options.timer.clearTimeout(late.expiry);
    if (outcome.kind === "thread") {
      late.onThread(outcome.threadId);
    } else {
      this.#options.onPossibleOrphan(late.method, outcome.why, "gave-up");
    }
    if (this.#ended === undefined) {
      this.#options.onLateSettled();
    }
  }

  #lineHead(segment: string): string {
    let head = "";
    for (const part of [...this.#lineParts, segment]) {
      head += part.slice(0, ATTRIBUTION_HEAD_LENGTH - head.length);
      if (head.length >= ATTRIBUTION_HEAD_LENGTH) {
        break;
      }
    }
    return head;
  }

  /**
   * Only a line that begins exactly with {"id":<integer> is pinned on one call, since a nested id
   * would misroute the failure. Any other oversized line ends the child. Returns whether it lives.
   */
  #failOversized(head: string): boolean {
    const match = ATTRIBUTABLE_LINE_HEAD.exec(head);
    if (match === null) {
      this.end(new CodexAppServerError("oversized-reply", "codex app-server sent an oversized line"));
      return false;
    }
    const id = Number(match[1]);
    this.#settleLate(id, { kind: "abandoned", why: "oversized" });
    const pending = this.#pending.get(id);
    if (pending?.ownsOrphan === true) {
      this.#options.onPossibleOrphan(pending.method, "oversized", "waiting");
    }
    pending?.reject(
      new CodexAppServerError("oversized-reply", "codex app-server reply was larger than the line cap"),
    );
    return true;
  }

  #dispatch(line: string): void {
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      this.end(new CodexAppServerError("malformed-reply", "codex app-server sent a line that is not JSON"));
      return;
    }
    if (!isRecord(message) || typeof message.id !== "number" || "method" in message) {
      // Notifications and server-initiated requests carry nothing a caller waits on.
      return;
    }
    if (this.#late.has(message.id)) {
      this.#settleLate(message.id, lateOutcomeOf(message));
      return;
    }
    const pending = this.#pending.get(message.id);
    if (pending === undefined) {
      return;
    }
    if (pending.ownsOrphan) {
      const outcome = lateOutcomeOf(message);
      if (outcome.kind === "abandoned") {
        this.#options.onPossibleOrphan(pending.method, outcome.why, "waiting");
      }
    }
    if ("error" in message) {
      const error = isRecord(message.error) ? message.error : {};
      const code = typeof error.code === "number" && Number.isInteger(error.code) ? error.code : undefined;
      pending.reject(new CodexAppServerError(
        "rpc-error",
        `codex app-server refused ${pending.method}: ${code === undefined ? "without a numeric code" : String(code)}`,
        code,
      ));
      return;
    }
    if (!("result" in message)) {
      pending.reject(new CodexAppServerError("malformed-reply", "codex app-server reply had no result"));
      return;
    }
    pending.resolve(message.result);
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): string {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return typeof code === "string" && /^[A-Z][A-Z0-9_]*$/u.test(code) ? code : "unknown error";
}
