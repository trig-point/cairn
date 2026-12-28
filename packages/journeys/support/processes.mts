#!/usr/bin/env node
import { spawn, execFile, execFileSync, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { EventEmitter, once } from "node:events";
import { dirname } from "node:path";
import { promisify } from "node:util";

export const HANG_CEILING_MS = 120_000;
export const WORK_CEILING_MS = HANG_CEILING_MS * 3 / 4;
const runFile = promisify(execFile);
type Row = { uid: number; pid: number; parent: number; group: number; state: string; identity: string; command: string };
export function bounded<Value>(promise: Promise<Value>, signal: AbortSignal): Promise<Value> {
  const handled = promise.then((value) => ({ value }), (error: unknown) => ({ error }));
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = (): void => reject(new Error("Journey hang ceiling reached", { cause: signal.reason }));
    signal.addEventListener("abort", abort, { once: true });
    void handled.then((result) => {
      signal.removeEventListener("abort", abort);
      if ("error" in result) reject(result.error instanceof Error ? result.error : new Error(String(result.error)));
      else resolve(result.value);
    });
  });
}
export async function stopOwnedChild(child: ChildProcess, boundary: {
  verify: () => Promise<boolean>; expectExit: () => void; terminate: () => void;
}, signal: AbortSignal): Promise<void> {
  if (!await boundary.verify()) throw new Error("Child ownership could not be verified");
  signal.throwIfAborted();
  const closed = once(child, "close", { signal });
  boundary.expectExit();
  boundary.terminate();
  await closed;
}
export type InstallerLaunch = {
  marker?: { alreadyStarted?: boolean; write: () => Promise<void>; clear: () => Promise<void> };
  prepareGuard?: (() => Promise<() => void>) | undefined;
  onStarted?: (pid: number) => void;
  timeoutMs?: number;
};

export function installStartMarker<Flag extends string, State extends Record<Flag, boolean>>(
  state: State, flag: Flag, persist: (state: State) => Promise<void>,
): NonNullable<InstallerLaunch["marker"]> {
  const save = async (value: boolean) => {
    const update = { [flag]: value };
    await persist({ ...state, ...update });
    Object.assign(state, update);
  };
  return { alreadyStarted: state[flag], write: () => save(true), clear: () => save(false) };
}

export class InstallerDidNotStart extends Error {
  constructor(cause: unknown) { super("Installer did not start", { cause }); }
}

export async function launchInstaller(program: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, output: number,
  launch: InstallerLaunch): Promise<number | null> {
  const marker = launch.marker?.alreadyStarted ? undefined : launch.marker;
  // The child can write before Node emits its spawn event.
  try { await marker?.write(); }
  catch (error) { throw new InstallerDidNotStart(error); }
  let started = false;
  let spawning = false;
  try {
    const check = await launch.prepareGuard?.();
    const signal = AbortSignal.timeout(launch.timeoutMs ?? 3_600_000);
    check?.();
    spawning = true;
    const child = spawn(program, args, { cwd, env, stdio: ["ignore", output, output], signal, windowsHide: true });
    return await new Promise<number | null>((resolve, reject) => {
      let failure: Error | undefined;
      child.once("spawn", () => {
        started = true;
        try { launch.onStarted?.(child.pid!); }
        catch (cause) { failure = cause instanceof Error ? cause : new Error("Install process observation failed", { cause }); }
      });
      child.once("error", error => { failure ??= error; });
      child.once("close", exit => { if (failure) reject(failure); else resolve(exit); });
    });
  } catch (error) {
    if (started) throw error;
    try { await marker?.clear(); }
    catch (clearError) { throw new InstallerDidNotStart(new AggregateError([error, clearError], "Install marker could not be cleared")); }
    throw spawning ? new InstallerDidNotStart(error) : error;
  }
}

const psEnvironment = { PATH: process.env.PATH, LC_ALL: "C", TZ: "UTC" };
const psColumns = "uid=,pid=,ppid=,pgid=,stat=,lstart=,command=";
const psArguments = [...(process.platform === "darwin" ? ["eww"] : ["-ww"]), "-axo", psColumns];
const journeyHerdrPath = /\/cj-[A-Za-z0-9]{6}\/bin\/herdr$/u;
function parseRows(stdout: string): Row[] {
  if (stdout.trim().length === 0) throw new Error("Process inventory was empty");
  return stdout.trim().split("\n").flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+((?:\S+\s+){4}\S+)\s+(.*)$/u.exec(line);
    if (match === null) return [];
    const [, uid, pid, parent, group, state, identity, command] = match;
    return [{ uid: Number(uid), pid: Number(pid), parent: Number(parent), group: Number(group), state: state!, identity: identity!, command: command! }];
  });
}
function ticks(stat: string): string {
  const identity = stat.slice(stat.lastIndexOf(")") + 2).split(/\s+/u)[19];
  if (identity === undefined || !/^\d+$/u.test(identity)) throw new Error("Malformed process start identity");
  return identity;
}
function remaining(deadline: number): number {
  const budget = deadline - Date.now();
  if (budget <= 0) throw new Error("Process cleanup deadline reached");
  return budget;
}
export function syncIdentity(pid: number, deadline: number): Row | undefined {
  try {
    const stdout = execFileSync("ps", ["-ww", "-p", String(pid), "-o", psColumns], { env: psEnvironment, encoding: "utf8", timeout: remaining(deadline), windowsHide: true });
    const row = parseRows(stdout)[0];
    if (row !== undefined && process.platform === "linux") row.identity = ticks(readFileSync(`/proc/${pid}/stat`, "utf8"));
    return row;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH" || (error as { status?: number }).status === 1) return undefined;
    throw error;
  }
}
async function rows(signal: AbortSignal): Promise<Row[]> {
  const { stdout } = await runFile("ps", psArguments, { env: psEnvironment, signal, maxBuffer: 32 * 1024 * 1024, windowsHide: true });
  const inventory = parseRows(stdout);
  if (process.platform !== "linux") return inventory;
  const identified = await Promise.all(inventory.map(async (row) => {
    try { return { ...row, identity: ticks(await bounded(readFile(`/proc/${row.pid}/stat`, "utf8"), signal)) }; }
    catch (error) {
      if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return undefined;
      throw error;
    }
  }));
  return identified.filter((row) => row !== undefined);
}
function alive(row: Row): boolean { return !row.state.startsWith("Z"); }
function orphanedByOwner(row: Row, uid: number): boolean {
  return row.uid === uid && row.parent === 1 && row.pid > 1 && alive(row);
}
function kill(pid: number): boolean {
  try { return process.kill(pid, "SIGKILL"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    return false;
  }
}
function killGroupOrProcess(pid: number, killPid: () => void): void {
  if (!kill(-pid)) killPid();
}
export class Processes {
  readonly events = new EventEmitter();
  readonly children: ChildProcess[] = [];
  readonly logs: string[] = [];
  readonly known = new Set<number>();
  readonly runMarker = randomUUID();
  private readonly groups = new Set<number>();
  private readonly roots = new Map<number, Row>();
  private readonly expectedStops = new WeakSet<ChildProcess>();
  private handlersInstalled = false;
  cleanupVerified = false;
  private interrupted = false;
  private readonly interrupt = (): void => {
    if (this.interrupted) return;
    this.interrupted = true;
    this.removeHandlers();
    this.lastCleanup();
  };
  private readonly sigint = (): void => { this.interrupt(); process.exit(130); };
  private readonly sigterm = (): void => { this.interrupt(); process.exit(143); };
  private readonly identities = new Map<number, Row>();
  private failure: Error | undefined;
  private survivors: Row[] = [];
  private cleanup: AbortSignal | undefined;
  private cleanupDeadline: number | undefined;
  private readonly workSignal: AbortSignal;
  private readonly workDeadline = Date.now() + WORK_CEILING_MS;
  private readonly environment: { platform: NodeJS.Platform; read: (pid: number) => Promise<string>; readSync: (pid: number) => string };
  private readonly killProcess: (pid: number) => void;
  private readonly inventory: typeof rows;
  constructor(signal = AbortSignal.timeout(WORK_CEILING_MS), environment = {
    platform: process.platform,
    read: (pid: number) => readFile(`/proc/${pid}/environ`, "utf8"),
    readSync: (pid: number) => readFileSync(`/proc/${pid}/environ`, "utf8"),
  }, killProcess: (pid: number) => void = kill, inventory = rows) { this.workSignal = signal; this.environment = environment; this.killProcess = killProcess; this.inventory = inventory; }
  cleanupSignal(): AbortSignal {
    if (this.cleanup === undefined) {
      const budget = HANG_CEILING_MS - WORK_CEILING_MS;
      this.cleanupDeadline = Date.now() + budget;
      // Reserve part of the cleanup budget for the synchronous last attempt.
      this.cleanup = AbortSignal.timeout(budget * 3 / 4);
    }
    return this.cleanup;
  }
  private deadline(): number { this.cleanupSignal(); return this.cleanupDeadline!; }
  async reapOrphanedHerdr(): Promise<void> {
    const uid = process.getuid?.();
    if (uid === undefined) return;
    const scratchDirectory = await realpath("/tmp");
    const errors: unknown[] = [];
    for (const row of await this.inventory(this.workSignal)) {
      if (!orphanedByOwner(row, uid)) continue;
      const program = /^(\/.*?\/cj-[A-Za-z0-9]{6}\/bin\/herdr) server(?:\s|$)/u.exec(row.command)?.[1];
      if (program === undefined) continue;
      const scratchParent = dirname(dirname(dirname(program)));
      if (scratchParent !== scratchDirectory && scratchParent !== "/tmp") continue;
      try {
        const fresh = syncIdentity(row.pid, this.workDeadline);
        if (fresh?.identity !== row.identity || !orphanedByOwner(fresh, uid) || fresh.command !== `${program} server`) continue;
        if (fresh.group === fresh.pid) killGroupOrProcess(fresh.pid, () => { kill(fresh.pid); });
        else kill(fresh.pid);
      } catch (error) { errors.push(error); }
    }
    if (errors.length > 0) throw new AggregateError(errors, "Could not reap orphaned journey herdr servers");
  }
  start(program: string, args: string[], env: NodeJS.ProcessEnv, ipc = false, stdin = false): ChildProcess {
    if (env.HOME === undefined || env.XDG_CONFIG_HOME === undefined || env.XDG_STATE_HOME === undefined) throw new Error("Process isolation missing");
    const child = spawn(program, args, { env: { ...env, CAIRN_JOURNEY_RUN: this.runMarker }, cwd: env.HOME, detached: true, stdio: ipc ? [stdin ? "pipe" : "ignore", "pipe", "pipe", "ipc"] : [stdin ? "pipe" : "ignore", "pipe", "pipe"], windowsHide: true });
    child.on("error", (error) => { this.failure = new Error(`${program} failed to start: ${error.message}`); this.events.emit("change"); });
    child.once("exit", (code, signal) => { if (!this.expectedStops.has(child)) this.failure ??= new Error(`${program} ${args.join(" ")} exited code=${code} signal=${signal}; ${this.logs.join("")}`); this.events.emit("change"); });
    child.stdout?.on("data", (chunk: Buffer) => this.log(chunk.toString()));
    child.stderr?.on("data", (chunk: Buffer) => this.log(chunk.toString()));
    this.children.push(child);
    this.installHandlers();
    if (child.pid !== undefined) {
      this.known.add(child.pid); this.groups.add(child.pid);
      const root = syncIdentity(child.pid, Math.min(this.workDeadline, Date.now() + HANG_CEILING_MS - WORK_CEILING_MS));
      if (root !== undefined) { this.roots.set(root.pid, root); this.identities.set(root.pid, root); }
    }
    return child;
  }
  private log(text: string): void {
    this.logs.push(text);
    while (this.logs.join("").length > 65_536 && this.logs.length > 1) this.logs.shift();
  }
  check(): void { if (this.failure !== undefined) throw this.failure; }
  async stop(child: ChildProcess): Promise<void> {
    this.check();
    await stopOwnedChild(child, {
      verify: async () => {
        if (!this.children.includes(child) || child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return false;
        const recorded = this.roots.get(child.pid);
        if (recorded === undefined) return false;
        const inventory = await this.capture();
        const fresh = inventory.find((row) => row.pid === child.pid);
        return fresh !== undefined && alive(fresh) && fresh.identity === recorded.identity && await this.owns(fresh);
      },
      expectExit: () => { this.expectedStops.add(child); },
      terminate: () => { this.killProcess(child.pid!); },
    }, this.workSignal);
  }
  async owns(row: Row, signal = this.workSignal): Promise<boolean> {
    const marker = `CAIRN_JOURNEY_RUN=${this.runMarker}`;
    if (this.environment.platform === "linux") {
      try {
        const environment = await bounded(this.environment.read(row.pid), signal);
        return environment.split("\0").includes(marker);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        if (code === "ENOENT" || code === "ESRCH") return false;
        // A recorded start identity remains proof of ownership when procfs denies access.
        if (code === "EACCES" || code === "EPERM") return this.deniedKnown(row.pid);
        throw error;
      }
    }
    return row.command.split(/\s+/u).includes(marker);
  }
  async capture(signal = this.workSignal): Promise<Row[]> {
    const inventory = await this.inventory(signal);
    const marked = await Promise.all(inventory.filter(alive).map(async (row) => ({ row, owned: await this.owns(row, signal) })));
    for (const { row, owned } of marked) {
      if (owned) { this.identities.set(row.pid, row); this.known.add(row.pid); }
    }
    for (const row of inventory.filter(alive)) {
      if (this.groupOwned(row, inventory)) { this.identities.set(row.pid, row); this.known.add(row.pid); }
    }
    return inventory;
  }
  private groupOwned(row: Row, inventory: Row[]): boolean {
    // A current identity anchors the group. On its own, a remembered group can belong to another process.
    const liveRoot = this.children.some((child) => child.pid === row.group && child.exitCode === null && child.signalCode === null && inventory.some((candidate) => candidate.pid === child.pid && alive(candidate) && this.roots.get(child.pid)?.identity === candidate.identity));
    const anchor = inventory.some((candidate) => alive(candidate) && candidate.group === row.group && this.identities.get(candidate.pid)?.identity === candidate.identity);
    return this.groups.has(row.group) && (liveRoot || anchor);
  }
  private async killVerified(row: Row, signal: AbortSignal): Promise<void> {
    const inventory = await this.inventory(signal);
    const fresh = inventory.find((candidate) => candidate.pid === row.pid);
    if (fresh?.identity !== row.identity || !alive(fresh)) return;
    if (await this.owns(fresh, signal) || this.identities.get(fresh.pid)?.identity === fresh.identity || this.groupOwned(fresh, inventory)) this.killProcess(fresh.pid);
  }
  private installHandlers(): void {
    if (this.handlersInstalled) return;
    this.handlersInstalled = true;
    process.once("SIGINT", this.sigint);
    process.once("SIGTERM", this.sigterm);
    process.once("exit", this.interrupt);
  }
  private removeHandlers(): void {
    process.removeListener("SIGINT", this.sigint);
    process.removeListener("SIGTERM", this.sigterm);
    process.removeListener("exit", this.interrupt);
    this.handlersInstalled = false;
  }
  private killLiveRootGroups(deadline: number): void {
    for (const child of this.children) {
      if (Date.now() >= deadline) return;
      if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
        try {
          const recorded = this.roots.get(child.pid);
          if (recorded !== undefined && syncIdentity(child.pid, deadline)?.identity === recorded.identity) this.killProcess(-child.pid);
        } catch { /* Another root must still be cleaned up. */ }
      }
    }
  }
  private async stopHerdrAfterCleanupFailure(): Promise<unknown[]> {
    const signal = AbortSignal.timeout(Math.max(1, this.deadline() - Date.now()));
    const results = await Promise.allSettled(this.children.map(async (child) => {
      const pid = child.pid;
      if (pid === undefined || child.exitCode !== null || child.signalCode !== null
        || !journeyHerdrPath.test(child.spawnfile) || child.spawnargs.length !== 2 || child.spawnargs[1] !== "server") return;
      this.expectedStops.add(child);
      // The unreaped child still owns its detached group even when process inventory fails.
      const exited = once(child, "exit", { signal });
      await Promise.all([exited, Promise.resolve().then(() => killGroupOrProcess(pid, () => { child.kill("SIGKILL"); }))]);
    }));
    return results.flatMap(result => result.status === "rejected" ? [result.reason as unknown] : []);
  }
  private lastCleanup(): void {
    const deadline = this.deadline();
    this.killLiveRootGroups(deadline);
    for (const recorded of this.identities.values()) {
      if (Date.now() >= deadline) return;
      try {
        const fresh = syncIdentity(recorded.pid, deadline);
        if (fresh?.identity === recorded.identity && alive(fresh)) this.killProcess(fresh.pid);
      } catch { /* Preserve the cleanup failure while attempting every recorded process. */ }
    }
  }
  private markedSync(row: Row): boolean {
    const marker = `CAIRN_JOURNEY_RUN=${this.runMarker}`;
    if (this.environment.platform === "darwin") return row.command.split(/\s+/u).includes(marker);
    try { return this.environment.readSync(row.pid).split("\0").includes(marker); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === "ENOENT" || code === "ESRCH") return false;
      if (code === "EACCES" || code === "EPERM") return this.deniedKnown(row.pid);
      throw error;
    }
  }
  private deniedKnown(pid: number): boolean {
    const recorded = this.identities.get(pid);
    if (recorded === undefined) return false;
    return syncIdentity(pid, this.cleanupDeadline ?? this.workDeadline)?.identity === recorded.identity;
  }
  private syncRows(): Row[] {
    const deadline = this.deadline();
    const stdout = execFileSync("ps", psArguments, { env: psEnvironment, encoding: "utf8", maxBuffer: 32 * 1024 * 1024, timeout: remaining(deadline), windowsHide: true });
    const inventory = parseRows(stdout).filter(alive);
    if (process.platform !== "linux") return inventory;
    return inventory.flatMap((row) => {
      if (Date.now() >= deadline) throw new Error("Process cleanup deadline reached");
      try { return [{ ...row, identity: ticks(readFileSync(`/proc/${row.pid}/stat`, "utf8")) }]; }
      catch (error) {
        if (["ENOENT", "ESRCH"].includes((error as NodeJS.ErrnoException).code ?? "")) return [];
        throw error;
      }
    });
  }
  private ownedSync(row: Row, inventory: Row[]): boolean {
    return this.markedSync(row) || this.groupOwned(row, inventory) || this.identities.get(row.pid)?.identity === row.identity;
  }
  private verifyLastCleanup(): boolean {
    try {
      const inventory = this.syncRows();
      for (const row of inventory) {
        if (Date.now() >= this.deadline()) return false;
        if (!this.ownedSync(row, inventory)) continue;
        const fresh = syncIdentity(row.pid, this.deadline());
        if (fresh?.identity === row.identity && alive(fresh)) this.killProcess(fresh.pid);
      }
      const remaining = this.syncRows();
      this.survivors = remaining.filter((row) => this.groups.has(row.group) || this.ownedSync(row, remaining));
      return this.survivors.length === 0;
    } catch { return false; }
  }
  private async drain(signal: AbortSignal): Promise<void> {
    try {
      while (true) {
        const inventory = await this.capture(signal);
        const survivors = inventory.filter((row) => alive(row) && this.identities.get(row.pid)?.identity === row.identity);
        this.survivors = inventory.filter((row) => alive(row) && (this.groups.has(row.group) || this.identities.get(row.pid)?.identity === row.identity));
        // Unproven helpers may exit on their own but must never authorize a signal.
        if (this.survivors.length === 0) return;
        for (const row of survivors.reverse()) await this.killVerified(row, signal);
      }
    } catch (error) {
      if (!signal.aborted) throw error;
      throw new Error(`Teardown survivors: ${this.survivors.map((row) => `${row.pid} ${row.command.split(/\s+\w+=/u)[0]}`).join(", ")}`, { cause: error });
    }
  }
  async close(): Promise<void> {
    if (this.cleanupVerified) return;
    const cleanupSignal = this.cleanupSignal();
    try {
      await this.drain(cleanupSignal);
      await bounded(Promise.all(this.children.map((child) => child.exitCode !== null || child.signalCode !== null ? Promise.resolve() : new Promise<void>((resolve) => child.once("close", resolve)))), cleanupSignal);
      this.cleanupVerified = this.survivors.length === 0;
      if (this.cleanupVerified) this.removeHandlers();
    } catch (error) {
      const [herdrErrors] = await Promise.all([
        this.stopHerdrAfterCleanupFailure(),
        Promise.resolve().then(() => this.lastCleanup()),
      ]);
      this.cleanupVerified = this.verifyLastCleanup();
      if (this.cleanupVerified) this.removeHandlers();
      if (herdrErrors.length > 0) throw new AggregateError([error, ...herdrErrors], "Journey cleanup failed while stopping herdr");
      if (!this.cleanupVerified && this.survivors.length > 0) throw new Error(`Teardown survivors: ${this.survivors.map((row) => `${row.pid} ${row.command.split(/\s+\w+=/u)[0]}`).join(", ")}`, { cause: error });
      throw error;
    }
    if (!this.cleanupVerified) throw new Error(`Unproven teardown survivors: ${this.survivors.map((row) => `${row.pid} ${row.command.split(/\s+\w+=/u)[0]}`).join(", ")}`);
  }
}
