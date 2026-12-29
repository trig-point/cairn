import { parseCorpusCensus, selectCorpusOwners, type CorpusCensus, type CorpusLaunchTuple, type CorpusOwner } from "./corpus-restart-census.ts";
import { within, type RestartClock } from "./corpus-restart-clock.ts";
import { samePublication, type CorpusPublication } from "./corpus-restart-publication.ts";
import { createCorpusRestartReceipt, type CorpusRestartEvidence, type CorpusRestartReceipt } from "./corpus-restart-receipt.ts";

export const OBSERVATION_MILLISECONDS = 240_000;
const FINAL_MILLISECONDS = 120_000;
const POLL_MILLISECONDS = 50;
// One read (a census or a publication capture) never waits longer than this, whatever time the run has left.
const READ_MILLISECONDS = 60_000;
// Held back from every read but the last publication read, so that read always has time to run.
const READ_RESERVE_MILLISECONDS = 10_000;
// A settle read may finish this long after the owner's limit, so the limit itself still gets a reading.
const SETTLE_GRACE_MILLISECONDS = 5_000;
const CANARY_MILLISECONDS = 90_000;

export type MuxControl = Readonly<{
  snapshot(): Promise<Readonly<{ status: unknown; list: unknown }>>;
  restart(serverId: string): Promise<void>;
  stop(serverId: string): Promise<void>;
  close(): Promise<void>;
}>;

export type CanaryResult = Readonly<{
  passed: boolean; bundle: string | null; id: string | null; cleanup: "absent" | "failed";
  outcome: "passed" | "unavailable" | "identity" | "refused";
  refusal?: string;
}>;

type Failure = CorpusRestartEvidence["failures"][number];
type Selected = CorpusRestartEvidence["selected"][number];
export type CorpusRestartRun = Readonly<{
  identity: NonNullable<CorpusRestartEvidence["identity"]>; launch: CorpusLaunchTuple; clock: RestartClock;
  publication: Readonly<{ initial: CorpusPublication; capture(): Promise<CorpusPublication>; lockHeld(): boolean }>;
  control: MuxControl; canary(daemon: Readonly<{ pid: number; generation: string }>, limits: CanaryLimits): Promise<CanaryResult>; timeoutMilliseconds?: number;
}>;
/** What the run tells a canary: how long it may take, and whether it may still start a child. */
export type CanaryLimits = Readonly<{ milliseconds: number; mayStart(): boolean }>;

type Standing = Readonly<{ kind: "unretired" | "gone" | "ready" | "awaiting" | "incomplete" | "blocked"; row?: CorpusOwner }>;
type Family = Readonly<{ launch: CorpusLaunchTuple; originals: ReadonlySet<string>; oldPids: ReadonlySet<number>; claimed: ReadonlySet<string> }>;
type Lists = { retired: string[]; exited: string[]; ready: string[]; awaitingDemand: string[]; readinessIncomplete: string[]; outcomeUnknown: string[]; notAttempted: string[]; newAdmissions: string[] };
export const baseId = (id: string): string => id.replace(/-r[1-9][0-9]*$/u, "");
const sameLaunch = (row: CorpusOwner, launch: CorpusLaunchTuple): boolean => row.command === launch.command && row.args.length === launch.args.length && row.args.every((argument, index) => argument === launch.args[index]);

/**
 * What the daemon reports for one original owner. A restart gives the same ID a new generation; the reconnecting client then
 * asks for a suffixed sibling of that ID, so readiness can appear under either and the idle same-ID owner never leaves CACHE_ONLY.
 * A sibling counts only if it runs the registered launch, no earlier owner claimed it, and its child is not a retired owner's child.
 */
function standing(id: string, generation: string, rows: readonly CorpusOwner[], family: Family): Standing {
  if (rows.some(row => row.server_id === id && row.owner_generation === generation)) return { kind: "unretired" };
  const candidates = rows.filter(row => baseId(row.server_id) === baseId(id) && sameLaunch(row, family.launch)
    && (row.server_id === id ? row.owner_generation !== generation : !family.originals.has(row.server_id) && !family.claimed.has(row.server_id)));
  const blocked = candidates.find(row => row.materialization_state === "FINALIZE_BLOCKED" || row.finalization_error !== "");
  if (blocked !== undefined) return { kind: "blocked", row: blocked };
  const ready = candidates.find(row => row.materialization_state === "READY" && row.upstream_live && row.upstream_pid > 0 && !family.oldPids.has(row.upstream_pid));
  if (ready !== undefined) return { kind: "ready", row: ready };
  const unfinished = candidates.find(row => row.materialization_state !== "CACHE_ONLY");
  if (unfinished !== undefined) return { kind: "incomplete", row: unfinished };
  return candidates[0] === undefined ? { kind: "gone" } : { kind: "awaiting", row: candidates[0] };
}

function replacement(row: CorpusOwner): NonNullable<Selected["replacement"]> {
  return { id: row.server_id, generation: row.owner_generation, pid: row.upstream_pid, live: row.upstream_live, state: row.materialization_state, finalizationError: row.finalization_error };
}

function canaryFailures(canary: CanaryResult): readonly Failure[] {
  if (canary.outcome === "identity" || canary.outcome === "refused" || canary.cleanup === "failed") return [{ stage: "canary", exitCode: 1 }];
  return canary.outcome === "unavailable" ? [{ stage: "canary-unavailable", exitCode: 3 }] : [];
}

const REFUSED: CanaryResult = { passed: false, bundle: null, id: null, cleanup: "absent", outcome: "refused" };
// If the run stops waiting for a canary or the canary throws, cleanup is unknown, which counts as a refusal.
const ABANDONED: CanaryResult = { passed: false, bundle: null, id: null, cleanup: "failed", outcome: "unavailable" };

/** Calls the canary within the time given, only while the lock is held; a late one, or one that throws, is recorded as its own failure and counts as abandoned, and the hook is told to start nothing more. */
async function callCanary(run: CorpusRestartRun, daemon: Readonly<{ pid: number; generation: string }>, milliseconds: number, ledger: Ledger): Promise<CanaryResult | "unlocked"> {
  const abandoned = new AbortController();
  const limits: CanaryLimits = { milliseconds, mayStart: () => !abandoned.signal.aborted && heldNow(run) };
  try {
    const result = await within<CanaryResult | "unlocked">(run.clock, milliseconds, () => (heldNow(run) ? run.canary(daemon, limits) : "unlocked"));
    if (result === "unlocked") return result;
    if (result === "late") { abandoned.abort(); ledger.fail("deadline-canary", 1); return ABANDONED; }
    for (const failure of canaryFailures(result)) ledger.fail(failure.stage, failure.exitCode);
    return result;
  } catch { abandoned.abort(); ledger.fail("canary", 1); return ABANDONED; }
}

const heldNow = (run: CorpusRestartRun): boolean => {
  try { return run.publication.lockHeld(); }
  catch { return false; }
};

/** The receipt's evidence lists and failures, filed from what one census says about each selected owner. */
class Ledger {
  public readonly failures: Failure[] = [];
  public readonly selected: Selected[] = [];
  public readonly lists: Lists = { retired: [], exited: [], ready: [], awaitingDemand: [], readinessIncomplete: [], outcomeUnknown: [], notAttempted: [], newAdmissions: [] };
  private readonly launch: CorpusLaunchTuple;

  public constructor(launch: CorpusLaunchTuple, seed?: Readonly<{ selected: readonly Selected[]; lists: Lists }>) {
    this.launch = launch;
    if (seed === undefined) return;
    this.selected.push(...seed.selected.map(entry => ({ ...entry })));
    for (const key of Object.keys(this.lists) as (keyof Lists)[]) this.lists[key].push(...seed.lists[key]);
  }

  public fail(stage: string, exitCode: Failure["exitCode"]): void {
    if (!this.failures.some(failure => failure.stage === stage && failure.exitCode === exitCode)) this.failures.push({ stage, exitCode });
  }

  public refused(): boolean { return this.failures.some(failure => failure.exitCode === 1); }

  public standing(index: number, census: CorpusCensus): Standing {
    const entry = this.selected[index]!;
    const family: Family = { launch: this.launch, originals: new Set(this.selected.map(other => other.id)), oldPids: new Set(this.selected.map(other => other.oldPid)),
      claimed: new Set(this.selected.flatMap((other, at) => at === index || other.replacement === null ? [] : [other.replacement.id])) };
    return standing(entry.id, entry.oldGeneration, census.owners, family);
  }

  /** Files one owner; true once its classification is final. A settled filing treats an unfinished owner as failed. */
  public file(index: number, now: Standing, settled: boolean): boolean {
    const id = this.selected[index]!.id;
    for (const list of [this.lists.retired, this.lists.exited, this.lists.ready, this.lists.awaitingDemand, this.lists.readinessIncomplete]) {
      const at = list.indexOf(id); if (at >= 0) list.splice(at, 1);
    }
    if (now.kind !== "unretired") this.lists.retired.push(id);
    this.selected[index] = { ...this.selected[index]!, replacement: now.row === undefined ? null : replacement(now.row) };
    const target = { gone: this.lists.exited, ready: this.lists.ready, awaiting: this.lists.awaitingDemand }[now.kind as "gone" | "ready" | "awaiting"];
    if (target !== undefined) { target.push(id); return true; }
    if (now.kind === "blocked") { this.fail("finalization", 1); return true; }
    if (!settled) return false;
    if (now.kind === "unretired") this.fail("retirement", 1);
    else { this.lists.readinessIncomplete.push(id); this.fail("readiness", 3); }
    return true;
  }

  /** Owners the daemon holds that no selected owner or replacement accounts for; each census replaces the earlier answer. */
  public admissions(census: CorpusCensus): void {
    const known = new Set([...this.selected.map(entry => entry.id), ...this.selected.flatMap(entry => entry.replacement === null ? [] : [entry.replacement.id])]);
    this.lists.newAdmissions.splice(0, this.lists.newAdmissions.length, ...census.owners.map(owner => owner.server_id).filter(id => !known.has(id)));
  }

  /**
   * Re-derives every attempted owner and the admissions from one census. Retirement, replacement and readiness are replaced;
   * a refusal (exit 1) or lost publication recorded earlier stays, because a later healthy reading does not undo it.
   */
  public refile(census: CorpusCensus): void {
    const unsent = new Set([...this.lists.notAttempted, ...this.lists.outcomeUnknown]);
    const transient = this.failures.findIndex(failure => failure.stage === "readiness" && failure.exitCode === 3);
    if (transient >= 0) this.failures.splice(transient, 1);
    const attempted = this.selected.flatMap((entry, index) => unsent.has(entry.id) ? [] : [index]);
    for (const index of attempted) this.selected[index] = { ...this.selected[index]!, replacement: null };
    for (const index of attempted) this.file(index, this.standing(index, census), true);
    this.admissions(census);
  }
}

/**
 * Restarts each selected owner once under the held publication lock and records what the daemon reports, never what a reply claims.
 * One deadline runs from the start of the run: every read and wait is bounded by the smaller of its own limit and the deadline less a
 * reserve for the last publication read, and a spent deadline is a failure at the stage that ran out, never a publication change.
 */
class Restart {
  private readonly run: CorpusRestartRun;
  private readonly ledger: Ledger;
  private daemon: CorpusRestartEvidence["daemon"] = null;
  private canary: CanaryResult = REFUSED;
  private censusComplete = false;
  private intact = true;
  private start = 0;
  private end: number | undefined;

  public constructor(run: CorpusRestartRun) { this.run = run; this.ledger = new Ledger(run.launch); }

  /** Time a read may take: its own limit (and `until`, if given), but never into the reserve. */
  private budget(limit: number, until?: number): number {
    const now = this.run.clock.now();
    const room = this.end === undefined ? limit : Math.min(limit, this.end - READ_RESERVE_MILLISECONDS - now);
    return Math.max(0, until === undefined ? room : Math.min(room, until - now));
  }

  private async publicationIntact(last = false): Promise<boolean> {
    if (!this.intact) return false;
    if (!heldNow(this.run)) { this.intact = false; return false; }
    // The last read may spend the reserve, but is capped like any other read.
    const allowed = last ? Math.min(READ_MILLISECONDS, Math.max(0, (this.end ?? this.start + READ_MILLISECONDS) - this.run.clock.now())) : this.budget(READ_MILLISECONDS);
    try {
      const captured = await within(this.run.clock, allowed, () => this.run.publication.capture());
      if (captured === "late") { this.ledger.fail("deadline-publication", 1); return false; }
      this.intact = samePublication(this.run.publication.initial, captured);
    } catch { this.ledger.fail("publication-read", 1); return false; }
    return this.intact;
  }

  private async census(until?: number): Promise<CorpusCensus | null> {
    try {
      const taken = await within(this.run.clock, this.budget(READ_MILLISECONDS, until), () => this.run.control.snapshot());
      if (taken === "late") { this.ledger.fail("deadline-census", 1); return null; }
      const parsed = parseCorpusCensus(taken.status, taken.list);
      if (!parsed.ok) { this.ledger.fail("census", 1); return null; }
      const { pid, daemonGeneration } = parsed.value;
      if (this.daemon === null) this.daemon = { preexisted: true, pid, generation: daemonGeneration, unchanged: true };
      else if (this.daemon.pid !== pid || this.daemon.generation !== daemonGeneration) {
        this.daemon = { ...this.daemon, unchanged: false }; this.ledger.fail("daemon", 1); return null;
      }
      return parsed.value;
    } catch { this.ledger.fail("daemon", 1); return null; }
  }

  private async settle(index: number, limit: number): Promise<void> {
    for (;;) {
      const current = await this.census(limit + SETTLE_GRACE_MILLISECONDS);
      if (current === null) return;
      if (this.ledger.file(index, this.ledger.standing(index, current), this.run.clock.now() >= limit)) return;
      await this.run.clock.after(Math.max(0, Math.min(POLL_MILLISECONDS, limit - this.run.clock.now())));
    }
  }

  /** The send decision time, taken after the publication read; the reserve is checked in `attempt` when sending. */
  private async mayStart(): Promise<number | null> {
    if (this.ledger.refused()) return null;
    if (!await this.publicationIntact()) {
      if (!this.intact) this.ledger.fail("publication", 4);
      return null;
    }
    return this.run.clock.now();
  }

  /** The last checks run in the same synchronous step as the restart call, so nothing can land between them and the side effect. */
  private attempt(owner: CorpusOwner): "lock" | "budget" | Promise<"acknowledged"> {
    if (!heldNow(this.run)) return "lock";
    if (this.run.clock.now() + OBSERVATION_MILLISECONDS + FINAL_MILLISECONDS > this.end!) return "budget";
    return this.run.control.restart(owner.server_id).then(() => "acknowledged" as const);
  }

  private async send(owner: CorpusOwner): Promise<"acknowledged" | "unsent" | "unknown"> {
    const sent = await within(this.run.clock, OBSERVATION_MILLISECONDS, () => Promise.resolve().then(() => this.attempt(owner)).then(result => result, () => "rejected" as const));
    if (sent === "acknowledged") return "acknowledged";
    if (sent === "lock") { this.intact = false; this.ledger.fail("publication", 4); return "unsent"; }
    if (sent === "budget") { this.ledger.fail("budget", 1); return "unsent"; }
    // A rejection can follow delivery, so a rerun must not resend on that basis.
    this.ledger.lists.outcomeUnknown.push(owner.server_id);
    this.ledger.fail(sent === "late" ? "restart-unsettled" : "restart-refused", 1);
    return "unknown";
  }

  private async restartAll(chosen: readonly CorpusOwner[]): Promise<void> {
    const skip = (from: number): void => { this.ledger.lists.notAttempted.push(...chosen.slice(from).map(entry => entry.server_id)); };
    for (const [index, owner] of chosen.entries()) {
      const decided = await this.mayStart();
      if (decided === null) return skip(index);
      const sent = await this.send(owner);
      if (sent !== "acknowledged") return skip(sent === "unsent" ? index : index + 1);
      await this.settle(index, decided + OBSERVATION_MILLISECONDS);
      if (this.ledger.refused()) return skip(index + 1);
    }
  }

  private async select(first: CorpusCensus): Promise<void> {
    const chosen = selectCorpusOwners(first, this.run.launch);
    this.end ??= this.start + READ_MILLISECONDS + FINAL_MILLISECONDS + (chosen.ok ? chosen.value.length : 0) * OBSERVATION_MILLISECONDS;
    if (!chosen.ok) { this.ledger.fail("selection", 1); return; }
    this.ledger.selected.push(...chosen.value.map(owner => ({ id: owner.server_id, oldGeneration: owner.owner_generation, oldPid: owner.upstream_pid, replacement: null })));
    if (this.run.publication.initial.bundleName !== this.run.identity.expectedBundle) this.ledger.fail("expected-bundle", 1);
    await this.restartAll(chosen.value);
  }

  /** Runs the canary only while the lock is held and nothing has refused the run; a spent deadline or a throw is its own failure. */
  private async prove(first: CorpusCensus): Promise<void> {
    if (this.ledger.failures.some(failure => failure.exitCode === 1 || failure.exitCode === 4)) return;
    if (!heldNow(this.run)) { this.intact = false; this.ledger.fail("publication", 4); return; }
    // `within` starts the hook a microtask later, so callCanary checks the lock again right before the hook's first side effect.
    const result = await callCanary(this.run, { pid: first.pid, generation: first.daemonGeneration }, this.budget(CANARY_MILLISECONDS), this.ledger);
    if (result === "unlocked") { this.intact = false; this.ledger.fail("publication", 4); return; }
    this.canary = result;
  }

  /** The daemon's final read, skipped if an earlier read or the selection already failed, since an unreadable daemon would only spend the reserve again and an empty selection would file every owner as new. */
  private async sweep(): Promise<void> {
    if (this.ledger.failures.some(failure => ["census", "deadline-census", "daemon", "selection"].includes(failure.stage))) return;
    const final = await this.census();
    if (final !== null) this.ledger.refile(final);
  }

  public async execute(): Promise<CorpusRestartReceipt> {
    this.start = this.run.clock.now();
    if (this.run.timeoutMilliseconds !== undefined) this.end = this.start + this.run.timeoutMilliseconds;
    const first = await this.census();
    if (first !== null) {
      this.censusComplete = true;
      await this.select(first);
      await this.prove(first);
      await this.sweep();
      await this.publicationIntact(true);
    }
    const { canary, ledger } = this;
    return createCorpusRestartReceipt({ identity: this.run.identity, daemon: this.daemon,
      publication: { ...this.run.publication.initial, lockHeld: heldNow(this.run), unchanged: this.intact },
      censusComplete: this.censusComplete, selected: ledger.selected, ...ledger.lists,
      canary: { passed: canary.passed, bundle: canary.bundle, id: canary.id, cleanup: canary.cleanup }, failures: ledger.failures });
  }
}

export function runCorpusRestart(run: CorpusRestartRun): Promise<CorpusRestartReceipt> { return new Restart(run).execute(); }

/** A readiness wait, a spent deadline or a failed read of the earlier attempt says nothing about the daemon or the tree, so it is not carried forward. */
const replays = (failure: { stage: string; exitCode: number }): boolean => failure.exitCode !== 3 && failure.stage !== "publication-read" && !failure.stage.startsWith("deadline-");

/** Whether the tree is still the one the earlier run saw; a late or failed read is recorded as its own failure and leaves the answer as it was. */
async function publicationStill(run: CorpusRestartRun, prior: CorpusRestartReceipt, ledger: Ledger, intact: boolean, milliseconds: number): Promise<boolean> {
  if (!intact || !heldNow(run)) return false;
  try {
    const captured = await within(run.clock, milliseconds, () => run.publication.capture());
    if (captured === "late") { ledger.fail("deadline-publication", 1); return intact; }
    return samePublication(prior.publication!, captured);
  } catch { ledger.fail("publication-read", 1); return intact; }
}

/** One census from the daemon the earlier run saw; any other daemon, an unreadable one, or a late read is a failure and returns nothing. */
async function readSameDaemon(run: CorpusRestartRun, prior: CorpusRestartReceipt, ledger: Ledger, milliseconds: number): Promise<CorpusCensus | null> {
  try {
    const taken = await within(run.clock, milliseconds, () => run.control.snapshot());
    if (taken === "late") { ledger.fail("deadline-census", 1); return null; }
    const parsed = parseCorpusCensus(taken.status, taken.list);
    if (!parsed.ok) { ledger.fail("census", 1); return null; }
    if (prior.daemon === null || parsed.value.pid !== prior.daemon.pid || parsed.value.daemonGeneration !== prior.daemon.generation) { ledger.fail("daemon", 1); return null; }
    return parsed.value;
  } catch { ledger.fail("daemon", 1); return null; }
}

function reconciledReceipt(run: CorpusRestartRun, prior: CorpusRestartReceipt, ledger: Ledger, now: { intact: boolean; rerun: CanaryResult | undefined; censused: boolean }): CorpusRestartReceipt {
  const canary = now.rerun ?? prior.canary;
  return createCorpusRestartReceipt({ identity: prior.identity, daemon: prior.daemon, publication: prior.publication === null ? null : { ...prior.publication, lockHeld: heldNow(run), unchanged: now.intact },
    censusComplete: now.censused, selected: ledger.selected, ...ledger.lists,
    canary: { passed: canary.passed, bundle: canary.bundle, id: canary.id, cleanup: canary.cleanup }, failures: ledger.failures });
}

type Reproof = Readonly<{ lockLost: boolean; rerun?: CanaryResult; census?: CorpusCensus | null }>;

/** Runs the canary again and reads the daemon once more, unless the lock is gone; the allowance is taken after the lock check, which can itself take time. */
async function reprove(run: CorpusRestartRun, prior: CorpusRestartReceipt, ledger: Ledger, allowance: () => number, read: () => Promise<CorpusCensus | null>): Promise<Reproof> {
  if (!heldNow(run)) return { lockLost: true };
  const proved = await callCanary(run, prior.daemon!, allowance(), ledger);
  if (proved === "unlocked") return { lockLost: true };
  const census = await read();
  if (census !== null) ledger.refile(census);
  return { lockLost: false, rerun: proved, census };
}

/**
 * Re-reads every attempted owner from the daemon under one deadline and never sends a restart. A publication change or lost lock
 * recorded by the earlier run stays, since restoring the tree afterwards does not make the restart that ran under it safe; a
 * deadline failure from the earlier attempt does not, because it says nothing about the daemon or the tree.
 */
export async function reconcileCorpusRestart(prior: CorpusRestartReceipt, run: CorpusRestartRun): Promise<CorpusRestartReceipt> {
  const end = run.clock.now() + (run.timeoutMilliseconds ?? FINAL_MILLISECONDS);
  const room = (limit: number): number => Math.max(0, Math.min(limit, end - READ_RESERVE_MILLISECONDS - run.clock.now()));
  const ledger = new Ledger(run.launch, { selected: prior.selected, lists: { retired: [...prior.retired], exited: [...prior.exited], ready: [...prior.ready],
    awaitingDemand: [...prior.awaitingDemand], readinessIncomplete: [...prior.readinessIncomplete], outcomeUnknown: [...prior.outcomeUnknown],
    notAttempted: [...prior.notAttempted], newAdmissions: [...prior.newAdmissions] } });
  for (const failure of prior.failures.filter(replays)) ledger.fail(failure.stage, failure.exitCode);
  let intact = prior.publication !== null && prior.publication.unchanged && prior.publication.lockHeld;
  const checkPublication = async (milliseconds: number): Promise<void> => { intact = await publicationStill(run, prior, ledger, intact, milliseconds); };
  const read = (): Promise<CorpusCensus | null> => readSameDaemon(run, prior, ledger, room(READ_MILLISECONDS));
  await checkPublication(room(READ_MILLISECONDS));
  let census = await read();
  const censused = census !== null;
  let rerun: CanaryResult | undefined;
  if (census !== null) {
    // A refused selection names no owners, so a census filed against it would list every owner as new.
    if (!ledger.failures.some(failure => failure.stage === "selection")) ledger.refile(census);
    if (intact && !ledger.refused()) {
      const reproof = await reprove(run, prior, ledger, () => room(CANARY_MILLISECONDS), read);
      if (reproof.lockLost) intact = false;
      else { rerun = reproof.rerun; census = reproof.census ?? null; }
    }
  }
  // The last read may spend the reserve, but is capped like any other read.
  await checkPublication(Math.min(READ_MILLISECONDS, Math.max(0, end - run.clock.now())));
  return reconciledReceipt(run, prior, ledger, { intact, rerun, censused });
}
