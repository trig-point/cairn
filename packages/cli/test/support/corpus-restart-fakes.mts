import { join } from "node:path";
import type { RestartClock } from "../../src/corpus-restart-clock.ts";
import { runCorpusRestart, type CanaryResult, type CorpusRestartRun, type MuxControl } from "../../src/corpus-restart-run.ts";
import type { CorpusPublication } from "../../src/corpus-restart-publication.ts";

export const LAUNCH = { command: "/usr/bin/node", args: ["/release/packages/mcp/dist/server.mjs"] };
export const PUBLICATION: CorpusPublication = { releaseSlot: "/release", sourceSha: "abc1234", bundleName: "server-abc1234-20261020T100000000Z.mjs",
  entryDevice: 1, entryInode: 2, bundleDigest: "digest" };

/** A clock that moves only when the test or the stepped runner moves it. */
export class SteppedClock implements RestartClock {
  private current = 0;
  private readonly waiters: { due: number; wake(): void }[] = [];
  public now(): number { return this.current; }
  public advance(milliseconds: number): void { this.current += milliseconds; }
  public after(milliseconds: number, signal?: AbortSignal): Promise<void> {
    if (milliseconds <= 0) return Promise.resolve();
    return new Promise(resolve => {
      const waiter = { due: this.current + milliseconds, wake: resolve };
      this.waiters.push(waiter);
      signal?.addEventListener("abort", () => { this.waiters.splice(this.waiters.indexOf(waiter), 1); resolve(); }, { once: true });
    });
  }
  /** Runs `work`, moving time to the earliest deadline whenever it waits on the clock. */
  public async run<Value>(work: Promise<Value>): Promise<Value> {
    let done = false;
    let idle = 0;
    const result = work.finally(() => { done = true; });
    while (!done) {
      await new Promise<void>(resolve => setImmediate(resolve));
      const next = this.waiters.toSorted((left, right) => left.due - right.due)[0];
      // Work that is pending with no clock waiter is hung; fail by name instead of spinning.
      idle = next === undefined ? idle + 1 : 0;
      if (idle > 1000) throw new Error("stepped run is hung with no clock waiter");
      if (!done && next !== undefined) {
        this.current = Math.max(this.current, next.due);
        for (const waiter of this.waiters.filter(candidate => candidate.due <= this.current)) { this.waiters.splice(this.waiters.indexOf(waiter), 1); waiter.wake(); }
      }
    }
    return result;
  }
}

export function replaced(owner: FakeOwner): void {
  owner.generation = `${owner.generation}-next`; owner.state = "CACHE_ONLY"; owner.live = false; owner.pid = 0;
}

export type FakeOwner = { id: string; cwd: string; generation: string; state: string; live: boolean; pid: number; error: string; args?: readonly string[] };

/** Answers like the pinned daemon's status and list, with every field the census parser requires. */
export class FakeMux implements MuxControl {
  public readonly owners: FakeOwner[];
  public readonly restarts: string[] = [];
  public readonly stops: string[] = [];
  public daemon = { pid: 4242, generation: "daemon_a" };
  public failSnapshot = false;
  public hangSnapshot = false;
  public snapshotStarts = 0;
  public beforeSnapshot: () => Promise<void> = () => Promise.resolve();
  public onRestart: (owner: FakeOwner) => void | Promise<void> = replaced;
  public constructor(count: number) {
    this.owners = Array.from({ length: count }, (_, index) => ({ id: `isolated-${String(index + 1).repeat(16)}`, cwd: `/work/${index + 1}`,
      generation: `owner_${index + 1}`, state: "READY", live: true, pid: 100 + index, error: "" }));
  }
  public async snapshot(): Promise<{ status: unknown; list: unknown }> {
    this.snapshotStarts++;
    await this.beforeSnapshot();
    return this.read();
  }
  private read(): Promise<{ status: unknown; list: unknown }> {
    if (this.failSnapshot) return Promise.reject(new Error("daemon unreachable"));
    if (this.hangSnapshot) return new Promise(() => undefined);
    const rows = this.owners.map(owner => ({ server_id: owner.id, command: LAUNCH.command, args: owner.args ?? LAUNCH.args, cwd: owner.cwd, engine_name: "mcp-mux" }));
    return Promise.resolve({ list: rows.length === 0 ? null : rows, status: { daemon: true, engine_name: "mcp-mux", pid: this.daemon.pid,
      daemon_generation: this.daemon.generation, shutting_down: false, maintenance_error_code: "", maintenance: [], owner_count: rows.length,
      servers: this.owners.map((owner, index) => ({ ...rows[index], owner_generation: owner.generation, upstream_live: owner.live,
        upstream_pid: owner.pid, materialization_state: owner.state, finalization_error: owner.error })) } });
  }
  /** Not async, so an `onRestart` that throws does so before returning a promise, as a closed client can. */
  public restart(serverId: string): Promise<void> {
    this.restarts.push(serverId);
    return Promise.resolve(this.onRestart(this.owners.find(owner => owner.id === serverId)!));
  }
  /** Adds a suffixed sibling of `of`, matching how the pinned daemon admits a reconnecting client. */
  public admit(of: FakeOwner, suffix: string, change: Partial<FakeOwner> = {}): FakeOwner {
    const sibling = { ...of, id: `${of.id}${suffix}`, generation: `${of.generation}${suffix}`, state: "READY", live: true, pid: 800, error: "", ...change };
    this.owners.push(sibling);
    return sibling;
  }
  public stop(serverId: string): Promise<void> { this.stops.push(serverId); return Promise.resolve(); }
  public close(): Promise<void> { return Promise.resolve(); }
}

export const PASSED: CanaryResult = { passed: true, bundle: PUBLICATION.bundleName, id: "isolated-cccccccccccccccc", cleanup: "absent", outcome: "passed" };

/** A capture that takes several microtask turns, so a zero-millisecond deadline cannot be won by an already-settled promise. */
export async function slowCapture(publication: CorpusPublication = PUBLICATION): Promise<CorpusPublication> {
  for (let turn = 0; turn < 6; turn++) await Promise.resolve();
  return publication;
}

export function fakeRun(mux: FakeMux, clock: RestartClock, overrides: Partial<CorpusRestartRun> = {}): CorpusRestartRun {
  const publication = overrides.publication ?? { initial: PUBLICATION, capture: () => slowCapture(), lockHeld: () => true };
  const expectedBundle = publication.initial.bundleName;
  return { identity: { installIdentity: "install", configPath: "/config.json", launchDigest: "launch", environmentRevision: "revision",
    namespace: "/scratch/.cm/00000000", endpoint: join("/scratch/.cm/00000000/mcp-mux-muxd.ctl.sock"), expectedBundle },
  launch: LAUNCH, clock, control: mux, publication, canary: () => Promise.resolve({ ...PASSED, bundle: expectedBundle }), ...overrides };
}
export async function execute(mux: FakeMux, overrides: Partial<CorpusRestartRun> = {}) {
  const clock = new SteppedClock();
  return { clock, receipt: await clock.run(runCorpusRestart(fakeRun(mux, clock, overrides))) };
}

/** What a restart leaves behind: a new generation with the given state. */
export const settle = (change: Partial<FakeOwner>) => (owner: FakeOwner): void => { owner.generation = `${owner.generation}-next`; Object.assign(owner, change); };
export const never = (): Promise<never> => new Promise(() => undefined);
export const publicationWith = (capture: () => Promise<CorpusPublication>, lockHeld: () => boolean = () => true) => ({ initial: PUBLICATION, capture, lockHeld });
