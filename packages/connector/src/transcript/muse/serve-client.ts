import { spawn, type ChildProcess } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

import { killWindowsTree } from "../../launch-models.ts";
import { isProcessGroupAlive } from "../codex/app-server.ts";

export type MuseServeFailureReason =
  | "executable-missing"
  | "spawn-failed"
  | "malformed-reply"
  | "rpc-error"
  | "eof"
  | "deadline"
  | "cancelled"
  | "stopped";

/**
 * Messages carry only a fixed category, the method, a numeric code or a Node error code: serve
 * and child text can contain credentials or command lines.
 */
export class MuseServeError extends Error {
  public readonly reason: MuseServeFailureReason;
  /** The JSON-RPC error code when reason is rpc-error. */
  public readonly rpcCode: number | undefined;
  /** The MSP error kind (`error.data.kind`) when reason is rpc-error. */
  public readonly rpcKind: string | undefined;

  public constructor(reason: MuseServeFailureReason, message: string, rpcCode?: number, rpcKind?: string) {
    super(message);
    this.name = "MuseServeError";
    this.reason = reason;
    this.rpcCode = rpcCode;
    this.rpcKind = rpcKind;
  }
}

/** The part of a child process the exchange uses, so tests can drive it without muse. */
export type MuseServeChild = Pick<ChildProcess, "stdin" | "stdout" | "stderr" | "pid" | "once" | "on" | "kill">;

export type MuseServeOptions = Readonly<{
  /** The executable to spawn; defaults to `muse` on PATH. */
  executablePath?: string;
  /** Arguments passed to the executable; defaults to `["serve"]`. */
  commandArgs?: readonly string[];
  /** Params sent with `initialize`; defaults to `{ clientInfo }`. */
  initializeParams?: Readonly<Record<string, unknown>>;
  /** Whether to send an `initialized` notification after `initialize`; defaults to true. */
  sendInitialized?: boolean;
  /** Diagnostic label for this server; defaults to `"muse serve"`. */
  label?: string;
  cwd: string;
  clientVersion: string;
  onDiagnostic: (message: string, error?: unknown) => void;
  env?: NodeJS.ProcessEnv;
  startChild?: () => MuseServeChild;
}>;

export type MuseServeCall = Readonly<{
  method: string;
  params: unknown;
  /** Milliseconds left of the caller's own absolute deadline, never a fresh timeout. */
  remainingMs: () => number;
  signal: AbortSignal;
}>;

/** Past this, a reply line is treated as malformed rather than buffered without bound. */
const MAX_REPLY_LINE_LENGTH = 16 * 1024 * 1024;
/** How long a stopped child gets to exit on SIGTERM before SIGKILL; a bound, never an expectation. */
const STOP_GRACE_MS = 5_000;
/** `muse` is a launcher whose worker is a second process, so the group is asked, not only the child. */
const GROUP_PROBE_INTERVAL_MS = 50;

type PendingCall = {
  resolve(result: unknown): void;
  reject(error: MuseServeError): void;
  cleanup(): void;
};

/**
 * One `muse serve` child, spoken to over newline-delimited JSON-RPC: lazily spawned and
 * initialized on the first call, then stopped by its owner, who waits for its exit because a
 * serve host holds every session it loaded until it exits.
 */
export class MuseServeClient {
  readonly #options: MuseServeOptions;
  #child: MuseServeChild | undefined;
  #starting: Promise<void> | undefined;
  #stopped = false;
  #gone = false;
  readonly #goneWaiters: Array<() => void> = [];
  readonly #decoder = new StringDecoder("utf8");
  #nextId = 1;
  #buffer = "";
  readonly #pending = new Map<number, PendingCall>();

  public constructor(options: MuseServeOptions) {
    this.#options = options;
  }

  public async call(request: MuseServeCall): Promise<unknown> {
    const label = this.#label();
    if (this.#stopped) {
      throw new MuseServeError("stopped", `${label} ${request.method} refused: the client is stopped`);
    }
    if (request.signal.aborted) {
      throw new MuseServeError("cancelled", `${label} ${request.method} was cancelled`);
    }
    if (request.remainingMs() <= 0) {
      throw new MuseServeError("deadline", `${label} ${request.method} ran out of time before it was sent`);
    }
    this.#starting ??= this.#start(request);
    await this.#starting;
    return await this.#request(request.method, request.params, request);
  }

  #label(): string {
    return this.#options.label ?? "muse serve";
  }

  /**
   * Ends the child and everything it started, and resolves true only once that was observed:
   * its process group on POSIX, `taskkill /T` on Windows.
   */
  public async stopAndWaitForExit(): Promise<boolean> {
    this.#stopped = true;
    const child = this.#child;
    if (child === undefined) {
      return true;
    }
    // A child from the test seam was not spawned here, so it has no tree of ours to signal.
    const pid = this.#options.startChild === undefined ? child.pid : undefined;
    const windows = process.platform === "win32";
    const group = windows ? undefined : pid;
    const gone = (): boolean => this.#gone && (group === undefined || !isProcessGroupAlive(group));
    if (gone()) {
      return true;
    }
    const signal = (name: NodeJS.Signals): void => {
      if (group === undefined) {
        child.kill(name);
        return;
      }
      try {
        process.kill(-group, name);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
          this.#options.onDiagnostic(`${this.#label()} process group ${String(group)} could not be signalled`, error);
        }
      }
    };
    // taskkill finds descendants only under a live parent, so it runs before stdin ends.
    if (windows && pid !== undefined) {
      if (!this.#gone && await killWindowsTree(pid) === "failed") {
        this.#options.onDiagnostic(`${this.#label()} process tree ${String(pid)} could not be stopped`);
        return false;
      }
      return await this.#waitFor(gone, STOP_GRACE_MS);
    }
    try {
      child.stdin?.end();
    } catch {
      // The kill below is the guarantee; a broken stdin changes nothing.
    }
    if (!gone()) {
      signal("SIGTERM");
    }
    if (await this.#waitFor(gone, STOP_GRACE_MS)) {
      return true;
    }
    signal("SIGKILL");
    return group !== undefined && await this.#waitFor(gone, STOP_GRACE_MS);
  }

  /** Settles true as soon as `done` holds: at the child's exit, or at a probe of its group. */
  #waitFor(done: () => boolean, boundMs: number): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
      let probe: NodeJS.Timeout | undefined;
      const finish = (result: boolean): void => {
        clearTimeout(bound);
        clearTimeout(probe);
        resolve(result);
      };
      const bound = setTimeout(() => finish(false), boundMs);
      const check = (): void => {
        if (done()) {
          finish(true);
        } else if (this.#gone) {
          probe = setTimeout(check, GROUP_PROBE_INTERVAL_MS);
        }
      };
      void this.#waitGone().then(check);
    });
  }

  /** Latches a terminal child state: an exit already seen, or a spawn that never started a process. */
  #markGone(): void {
    if (this.#gone) {
      return;
    }
    this.#gone = true;
    for (const waiter of this.#goneWaiters) {
      waiter();
    }
    this.#goneWaiters.length = 0;
  }

  #waitGone(): Promise<void> {
    return this.#gone ? Promise.resolve() : new Promise<void>((resolve) => this.#goneWaiters.push(resolve));
  }

  async #start(request: MuseServeCall): Promise<void> {
    const label = this.#label();
    const child = this.#options.startChild?.() ?? this.#spawn();
    this.#child = child;
    child.stderr?.resume();
    child.stdout?.on("data", (chunk: Buffer) => this.#onData(chunk));
    child.stdin?.on("error", () => {
      this.#failAll(new MuseServeError("eof", `${label} closed its input before it answered`));
    });
    child.stdout?.on("error", () => {
      this.#failAll(new MuseServeError("eof", `${label} closed its output before it answered`));
    });
    child.once("error", (error: NodeJS.ErrnoException) => {
      // A failed spawn has no pid and emits no exit, so it is already gone for the stop path.
      if (child.pid === undefined) {
        this.#markGone();
      }
      const reason: MuseServeFailureReason = error.code === "ENOENT" ? "executable-missing" : "spawn-failed";
      this.#failAll(new MuseServeError(reason, `${label} could not start: ${error.code ?? "spawn failed"}`));
    });
    child.once("exit", () => {
      this.#markGone();
      this.#failAll(new MuseServeError("eof", `${label} exited before it answered`));
    });
    const initializeParams = this.#options.initializeParams ?? {
      clientInfo: { name: "cairn_connector", version: this.#options.clientVersion },
    };
    await this.#request("initialize", initializeParams, request);
    if (this.#options.sendInitialized !== false) {
      this.#write({ jsonrpc: "2.0", method: "initialized", params: {} }, request);
    }
  }

  #spawn(): MuseServeChild {
    return spawn(this.#options.executablePath ?? "muse", this.#options.commandArgs ?? ["serve"], {
      cwd: this.#options.cwd,
      env: this.#options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
      // Its own process group on POSIX, so the stop reaches the worker behind the launcher.
      detached: process.platform !== "win32",
    });
  }

  async #request(method: string, params: unknown, bounds: MuseServeCall): Promise<unknown> {
    const label = this.#label();
    if (bounds.signal.aborted) {
      throw new MuseServeError("cancelled", `${label} ${method} was cancelled`);
    }
    const remaining = bounds.remainingMs();
    if (remaining <= 0) {
      throw new MuseServeError("deadline", `${label} ${method} ran out of time before it was sent`);
    }
    const id = this.#nextId++;
    return await new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new MuseServeError("deadline", `${label} ${method} did not answer in time`));
      }, remaining);
      timer.unref();
      const onAbort = (): void => {
        this.#pending.delete(id);
        clearTimeout(timer);
        reject(new MuseServeError("cancelled", `${label} ${method} was cancelled`));
      };
      bounds.signal.addEventListener("abort", onAbort, { once: true });
      this.#pending.set(id, {
        resolve,
        reject,
        cleanup: () => {
          clearTimeout(timer);
          bounds.signal.removeEventListener("abort", onAbort);
        },
      });
      this.#write({ jsonrpc: "2.0", id, method, params }, bounds);
    });
  }

  #write(message: Readonly<Record<string, unknown>>, bounds: MuseServeCall): void {
    const label = this.#label();
    // Cancellation during initialization must not create a session after its caller has stopped.
    if (bounds.signal.aborted) {
      const error = new MuseServeError("cancelled", `${label} ${String(message.method)} was cancelled`);
      this.#failAll(error);
      throw error;
    }
    try {
      this.#child?.stdin?.write(`${JSON.stringify(message)}\n`);
    } catch {
      this.#failAll(new MuseServeError("eof", `${label} closed its input before it answered`));
    }
  }

  #onData(chunk: Buffer | string): void {
    this.#buffer += typeof chunk === "string" ? chunk : this.#decoder.write(chunk);
    let index = this.#buffer.indexOf("\n");
    while (index >= 0) {
      const line = this.#buffer.slice(0, index);
      this.#buffer = this.#buffer.slice(index + 1);
      index = this.#buffer.indexOf("\n");
      if (line.trim().length > 0) this.#onLine(line);
    }
    if (this.#buffer.length > MAX_REPLY_LINE_LENGTH) {
      this.#buffer = "";
      this.#failAll(new MuseServeError("malformed-reply", "muse serve printed a reply line past the size bound"));
    }
  }

  #onLine(line: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      this.#options.onDiagnostic("muse serve printed a line that is not JSON; ignored");
      return;
    }
    if (!isRecord(parsed) || typeof parsed.id !== "number") {
      return; // A notification: this client makes calls and reads only their replies.
    }
    const pending = this.#pending.get(parsed.id);
    if (pending === undefined) {
      return;
    }
    this.#pending.delete(parsed.id);
    pending.cleanup();
    if (isRecord(parsed.error)) {
      const code = typeof parsed.error.code === "number" ? parsed.error.code : undefined;
      const kind = isRecord(parsed.error.data) && typeof parsed.error.data.kind === "string" ? parsed.error.data.kind : undefined;
      pending.reject(new MuseServeError("rpc-error", `muse serve refused the call with code ${String(code)}`, code, kind));
      return;
    }
    pending.resolve(parsed.result);
  }

  #failAll(error: MuseServeError): void {
    for (const pending of this.#pending.values()) {
      pending.cleanup();
      pending.reject(error);
    }
    this.#pending.clear();
  }
}

/** Whether the value is a plain record; shared with the muse session reader. */
export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
