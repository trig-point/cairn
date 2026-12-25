import { createHash, randomUUID } from "node:crypto";
import { chmodSync, closeSync, fsyncSync, lstatSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { userInfo } from "node:os";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate as checkpoint, setTimeout as delay } from "node:timers/promises";
import { reviewCapacitySampleForWire, type ReviewActivity, type ReviewCalibration } from "@cairn/contract/fleet";
import { reviewPanelProfile, type ReviewProfileInput } from "./profile.ts";
import { readMuseContributorMode } from "../seat-cli-profile.ts";
import { installedAdmissionDirectory } from "./admission-host.ts";
import { ReviewLaunchLockHeld, reviewAdmissionPlatform as platform } from "./platform.ts";
import { jobHolderPid } from "./job-holder.ts";
import type { SeatLaunchRecord } from "../seat-cli-process.ts";
import { IncompleteReviewProcessCensus, inspectCalibrationLaunch, observeCalibrationProcesses, paidLaunchRetainReason,
  retryIncompleteCensus, signalCalibrationProcess, validPaidLaunchIdentity, type BoundPaidLaunch,
  type CalibrationLaunch, type ProcessBaseline, type ReviewProcessRows } from "./calibration-processes.ts";
import { checkPaidReviewTime, withPaidReviewPermit, type PaidReviewPermit, type PaidReviewWindow } from "./paid-admission.ts";
import { readRecoveryPlan, recoveredHost, type RecoveryProbe } from "./calibration-recovery.ts";
import { ReviewCapacityUnavailable } from "../judge-seat-supervisor.ts";
import { reviewSlotWaitMs } from "../review-time-limits.ts";

const databaseName = "admission.sqlite";
const lockName = "launch.lock";
const markerName = "installation.json";
const unknownOwnership = "Review ownership unknown";
const pollMs = 250;
const paidRetryMs = 10;
const paidReceiptBusyMs = 50;
// Panels started together swapped a machine; starts 30 seconds apart did not.
const unmeasuredStartSpacingMs = 30_000;
const selectedCapacityKey = "@review-capacity";
const approvalKey = (profile: string) => `@approval:${profile}`;

export type ReviewAdmissionService = Readonly<{ directory: string; uid: number; nodeId: string; profile?: ReviewProfileInput }>;
export type ReviewCapacitySnapshot = Readonly<{ activity: ReviewActivity | null; calibration: ReviewCalibration | null }>;

export function installedReviewAdmissionService(nodeId: string, account: { homedir: string; uid: number } = userInfo()): ReviewAdmissionService {
  return { directory: installedAdmissionDirectory(account.homedir), uid: account.uid, nodeId };
}

type CalibrationApproval = Readonly<{ nodeId: string; profile: ReviewProfileInput; measurement: ReviewCalibration; measurementDigest: string }>;
type StoredApproval = Readonly<{ nodeId: string; profileKey: string; measurementDigest: string }>;

function digest(value: string | Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function calibrationMeasurement(profile: string, value: unknown): ReviewCalibration | undefined {
  if (typeof value !== "object" || value === null || !("workloadVersion" in value) || !("rosterVersion" in value)) return undefined;
  const sample = reviewCapacitySampleForWire({ calibration: { revision: 0,
    profile: { workloadVersion: value.workloadVersion, rosterVersion: value.rosterVersion }, measurement: value } });
  const update = sample?.calibration;
  const measurement = update && "measurement" in update ? update.measurement : undefined;
  if (!measurement || profile !== `${measurement.workloadVersion}:${measurement.rosterVersion}` ||
    measurement.maxConcurrentPanels < 1 || measurement.measuredAt >= measurement.expiresAt) return undefined;
  return measurement;
}

function authorizedService(service: ReviewAdmissionService, directory: string, nodeId: string): boolean {
  return service.uid === process.geteuid?.() && service.directory === directory && service.nodeId === nodeId;
}
const leaseMs = 3_000;
const recoveryPollMs = 500;
const recoveryProbeMs = 2_500;
const schema = `
  CREATE TABLE authority (id TEXT PRIMARY KEY, node TEXT NOT NULL, boot TEXT NOT NULL, stamp INTEGER, spacing INTEGER NOT NULL) STRICT;
  CREATE TABLE calibration (profile TEXT PRIMARY KEY, value TEXT NOT NULL) STRICT;
  CREATE TABLE panels (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE,
    boot TEXT NOT NULL, pid INTEGER NOT NULL, birth TEXT NOT NULL, profile TEXT NOT NULL, step TEXT, slots INTEGER,
    phase TEXT NOT NULL CHECK (phase IN ('queued','reserved','burst','running','unresolved'))) STRICT;
  CREATE TABLE launches (id INTEGER PRIMARY KEY, run TEXT NOT NULL REFERENCES panels(id) ON DELETE CASCADE, pid INTEGER) STRICT;
  CREATE TABLE steps (id TEXT PRIMARY KEY, boot TEXT NOT NULL, pid INTEGER NOT NULL, birth TEXT NOT NULL,
    cutoff INTEGER NOT NULL, slots INTEGER NOT NULL, budget INTEGER NOT NULL, spacing INTEGER NOT NULL,
    expires INTEGER NOT NULL, recovery TEXT, phase TEXT NOT NULL CHECK (phase IN ('pending','active','stopped','done'))) STRICT;
  CREATE UNIQUE INDEX single_step ON steps ((1)) WHERE phase != 'done';
`;
const requestSchema = `
  ALTER TABLE panels ADD COLUMN fingerprint TEXT;
  CREATE TABLE requests (id TEXT PRIMARY KEY, fingerprint TEXT NOT NULL, boot TEXT NOT NULL, pid INTEGER NOT NULL, birth TEXT NOT NULL,
    state TEXT NOT NULL CHECK (state IN ('accepted','finished')), exit_code INTEGER, stdout TEXT, stderr TEXT, finished_at INTEGER) STRICT;
  PRAGMA user_version=1;
`;
const activationNeeded = "Review admission needs activation; run cairn review-panel activate";
export const reviewAdmissionNotSetUp = "Review admission is not set up on this machine; run cairn review-panel activate";

type Authority = { id: string; node: string; boot: string; stamp: number | null; spacing: number };
type Owner = { boot: string; pid: number; birth: string };
type Panel = Owner & { seq: number; id: string; profile: string; step: string | null; slots: number | null; phase: string;
  fingerprint: string | null; settled: number };
type RequestRow = Owner & { id: string; fingerprint: string; state: "accepted" | "finished"; exit_code: number | null; stdout: string | null; stderr: string | null };
export type ReviewRequestResult = Readonly<{ exitCode: number; stdout: string; stderr: string }>;
export type ReviewRequestState = { kind: "queued" } | { kind: "wait" } | { kind: "finished"; result: ReviewRequestResult };
export class ReviewRequestTaken extends Error {}
class AdmissionRefusal extends Error {}
export class ReviewStartRefused extends Error { constructor() { super("Review start refused: no slot is free"); } }
/** Thrown inside a reconcile so it rolls back before paid recovery runs. */
class UnknownOwner extends Error {}
type Step = Owner & { id: string; cutoff: number; slots: number; budget: number; spacing: number; expires: number; phase: string;
  lease: number; wall_expires: number; stamp: number | null; drained: number | null; recovery_ms: number; approval: string };
type PaidLaunch = Omit<CalibrationLaunch, "role"> & { role: string };
const noPaidChild = (launch: PaidLaunch) => launch.role === "paid-permit" && launch.pid === 0 && launch.birth === null;
// The command waits for a go that follows the receipt, so a dead owner's launch without one never ran.
const unreceipted = (launch: PaidLaunch) => launch.role === "paid-permit" && launch.pid === null && launch.birth === null;
/** A judge's row, which takes no panel slot. */
const judgeRow = (panel: Panel) => panel.id.startsWith("@paid:");
const freedByRestart = "restart this machine to clear it";
const freedByExit = "wait, or restart if it stays held";
// Only an unresolved panel or judge row is offered a restart: any other may still be working, or outlast one.
// A judge's process is the connector, so it goes unnamed.
function heldRefusal(holders: Iterable<Panel>, comesFree: (holder: Panel) => boolean, self?: string): string {
  const others = [...holders].filter(holder => holder.id !== self);
  const [first] = others;
  if (!first || others.some(holder => holder.step !== null || holder.phase !== "unresolved")) return unknownOwnership;
  const owner = judgeRow(first) || first.pid <= 0 ? "" : ` (process ${first.pid})`;
  const way = others.every(comesFree) ? freedByExit : freedByRestart;
  return `Review held by run ${first.id.replace(/^@paid:/u, "")}${owner}; ${way}`;
}
/** Whether a refusal names the run that holds it: no path or address fits this shape. */
export function namesHoldingRun(message: string): boolean {
  const [held, way, ...rest] = message.split("; ");
  return rest.length === 0 && /^Review held by run [\w.-]+(?: \(process \d+\))?$/u.test(held ?? "")
    && (way === freedByRestart || way === freedByExit);
}
const paidRecoveryCandidate = (panel: Panel) => judgeRow(panel) && panel.step === null && !panel.settled &&
  (panel.phase === "reserved" || panel.phase === "running" || panel.phase === "unresolved");
function paidReceiptProblem(launch: PaidLaunch): string | undefined {
  if (launch.role !== "paid-permit") return "unexpected launch role";
  if (launch.pid === null) return unreceipted(launch) ? undefined : "launch receipt malformed";
  if (launch.pid > 0 && launch.birth === null) return "launch birth missing";
  if (noPaidChild(launch) || validPaidLaunchIdentity(launch.pid, launch.birth)) return undefined;
  return "launch receipt malformed";
}
type StoppedCalibration = { step: Step; launches: CalibrationLaunch[]; identity: string };
type RecoveryWindow = { identity: string; plan: NonNullable<ReturnType<typeof readRecoveryPlan>>; next: number;
  first?: number; last?: number };
type Installation = { version: 1; path: string; id: string; node: string; database: string; lock: string };
type AdmissionOpenMode = "normal" | "read" | "paid";
export type ReviewStep = Readonly<{ approval: string; maxConcurrentPanels: number; totalStarts: number; spacingMs: number; durationMs: number;
  recoveryMs: number }>;
export type RecoverySample = Readonly<{ at: number; healthy: boolean }>;
type AdmissionHost = Readonly<{ boot: string; now(): number; wall(): number; inspect(pid: number, remainingMs?: number): string;
  launchIdentity?: typeof inspectCalibrationLaunch; observeLaunches?: typeof observeCalibrationProcesses;
  readRecoveryRows?: ReviewProcessRows }>;

function missing(error: unknown): boolean { return (error as NodeJS.ErrnoException).code === "ENOENT"; }
function sqliteBusy(error: unknown): boolean {
  return (((error as { errcode?: number } | null)?.errcode ?? 0) & 0xff) === 5;
}
function natural(value: number, minimum = 0): boolean { return Number.isSafeInteger(value) && value >= minimum; }
function monotonicMs(): number { return Number(process.hrtime.bigint() / 1_000_000n); }

function transaction<TResult>(database: DatabaseSync, operation: () => TResult, readOnly = false): TResult {
  database.exec(readOnly ? "BEGIN" : "BEGIN IMMEDIATE");
  try {
    const result = operation();
    database.exec("COMMIT");
    return result;
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
}

function migrateCalibration(database: DatabaseSync): void {
  transaction(database, () => {
    const version = database.prepare("PRAGMA user_version").get()?.user_version;
    if (version === 2) return;
    if (version !== 1) throw new Error(unknownOwnership);
    database.exec(`ALTER TABLE panels ADD COLUMN settled INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE launches ADD COLUMN birth TEXT;
      ALTER TABLE launches ADD COLUMN role TEXT NOT NULL DEFAULT 'seat';
      ALTER TABLE launches ADD COLUMN seat TEXT;
      ALTER TABLE launches ADD COLUMN stamp INTEGER;
      ALTER TABLE steps ADD COLUMN approval TEXT NOT NULL DEFAULT '';
      ALTER TABLE steps ADD COLUMN stamp INTEGER;
      ALTER TABLE steps ADD COLUMN lease INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE steps ADD COLUMN wall_expires INTEGER NOT NULL DEFAULT 0;
      ALTER TABLE steps ADD COLUMN drained INTEGER;
      ALTER TABLE steps ADD COLUMN recovery_ms INTEGER NOT NULL DEFAULT 0;
      UPDATE steps SET phase='stopped' WHERE phase='active';
      PRAGMA user_version=2`);
  });
}

export async function provisionReviewAdmission(node: string, directory = installedAdmissionDirectory()): Promise<void> {
  if (!/^[\w.-]+$/u.test(node)) throw new Error(unknownOwnership);
  const { DatabaseSync } = await import("node:sqlite");
  const parent = platform.privateDirectory(dirname(directory));
  if (platform.windows) directory = join(parent, basename(directory));
  try {
    lstatSync(directory, { bigint: true });
  } catch (error) {
    if (!missing(error)) throw error;
    const staging = mkdtempSync(join(dirname(directory), ".review-admission-"));
    try {
      const path = join(staging, databaseName);
      const database = new DatabaseSync(path);
      const id = randomUUID();
      try {
        if (!platform.windows) chmodSync(path, 0o600);
        database.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=FULL");
        const boot = platform.boot();
        transaction(database, () => {
          database.exec(schema + requestSchema);
          database.prepare("INSERT INTO authority VALUES (?, ?, ?, NULL, 0)").run(id, node, boot);
        });
      } finally { database.close(); }
      const lock = join(staging, lockName);
      writeFileSync(lock, "", { mode: 0o600 });
      const install: Installation = { version: 1, path: directory, id, node,
        database: platform.file(path), lock: platform.file(lock) };
      writeFileSync(join(staging, markerName), JSON.stringify(install), { mode: 0o600 });
      try { renameSync(staging, directory); }
      catch (renameError) {
        if (!["EEXIST", "ENOTEMPTY"].includes((renameError as NodeJS.ErrnoException).code ?? "")) throw renameError;
      }
    } finally { rmSync(staging, { recursive: true, force: true }); }
  }
  (await ReviewAdmission.open(directory, undefined, true, node)).close();
}

function contended(error: unknown): boolean {
  return error instanceof ReviewLaunchLockHeld || sqliteBusy(error) || error instanceof Error && sqliteBusy(error.cause);
}

/** Tries again, without blocking, while another process holds the lock or the store, inside the round's own time. */
async function retryWhileContended<TResult>(window: PaidReviewWindow, signal: AbortSignal,
  attempt: () => TResult | Promise<TResult>, repeatable = () => true): Promise<TResult> {
  for (;;) {
    checkPaidReviewTime(window, signal);
    try { return await attempt(); }
    catch (error) {
      if (!contended(error) || !repeatable()) throw error;
      await delay(pollMs, undefined, { signal });
    }
  }
}

export class ReviewAdmission {
  private readonly database: DatabaseSync;
  private readonly install: Installation;
  private readonly host: AdmissionHost;
  private readonly calibrationMembers = new Map<string, number>();
  private calibrationBaseline?: ProcessBaseline;
  /** How many panels this machine's config lets run together while no measurement is valid. */
  panelSlots = 1;

  private constructor(database: DatabaseSync, install: Installation, host: AdmissionHost) {
    this.database = database;
    this.install = install;
    this.host = host;
  }

  public credentialEvidenceDirectory(): string { return this.install.path; }

  static get activationSupported(): boolean { return platform.activationSupported; }

  static prepareActivationParent(directory: string): void { platform.prepareParent(dirname(directory)); }

  static async open(directory = installedAdmissionDirectory(), host?: AdmissionHost, upgrade = false, node?: string): Promise<ReviewAdmission> {
    return ReviewAdmission.openDatabase(directory, host, upgrade, node, "normal");
  }

  static async readCapacity(service: ReviewAdmissionService, host?: AdmissionHost): Promise<ReviewCapacitySnapshot> {
    try {
      if (service.uid !== process.geteuid?.()) throw new Error(unknownOwnership);
      const admission = await ReviewAdmission.openDatabase(service.directory, host, false, service.nodeId, "read");
      try { return admission.capacitySnapshot(service.profile); } finally { admission.close(); }
    } catch { return { activity: null, calibration: null }; }
  }

  private static async openDatabase(directory: string, host: AdmissionHost | undefined, upgrade: boolean,
    node: string | undefined, mode: AdmissionOpenMode): Promise<ReviewAdmission> {
    const readOnly = mode === "read";
    try {
      // Only the folder's own absence: an unreadable parent throws here and keeps the ownership text.
      if (!lstatSync(directory, { throwIfNoEntry: false })) throw new AdmissionRefusal(reviewAdmissionNotSetUp);
      directory = platform.privateDirectory(directory);
      const marker = join(directory, markerName);
      platform.file(marker);
      const install = JSON.parse(readFileSync(marker, "utf8")) as Installation;
      const path = join(directory, databaseName);
      if (install.version !== 1 || !platform.samePath(install.path, directory) || !install.node || !install.id
        || !platform.sameFile(install.database, platform.file(path)) || !platform.sameFile(install.lock, platform.file(join(directory, lockName)))) {
        throw new Error(unknownOwnership);
      }
      if (node !== undefined && install.node !== node) throw new AdmissionRefusal(`Review authority belongs to node ${install.node}, not ${node}`);
      const evidence = host ?? { boot: platform.boot(), now: monotonicMs, wall: Date.now, inspect: platform.inspect,
        launchIdentity: inspectCalibrationLaunch, observeLaunches: observeCalibrationProcesses };
      const { DatabaseSync } = await import("node:sqlite");
      const database = new DatabaseSync(path, { readOnly });
      try {
        database.exec(readOnly ? "PRAGMA query_only=ON; PRAGMA busy_timeout=250"
          : `PRAGMA foreign_keys=ON; PRAGMA synchronous=FULL; PRAGMA busy_timeout=${mode === "paid" ? 0 : 750}`);
        const admission = new ReviewAdmission(database, { ...install, path: directory }, evidence);
        admission.verifyDatabase(mode, upgrade);
        return admission;
      } catch (error) { database.close(); throw error; }
    } catch (error) {
      if (error instanceof AdmissionRefusal) throw error;
      throw new Error(unknownOwnership, { cause: error });
    }
  }

  private verifyDatabase(mode: AdmissionOpenMode, upgrade: boolean): void {
    const { database } = this;
    this.authority();
    if (database.prepare("PRAGMA foreign_key_check").get()) throw new Error(unknownOwnership);
    database.prepare("SELECT * FROM panels LIMIT 0").all();
    database.prepare("SELECT * FROM steps LIMIT 0").all();
    database.prepare("SELECT * FROM launches LIMIT 0").all();
    database.prepare("SELECT * FROM calibration LIMIT 0").all();
    const version = () => (database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version;
    if (version() === 0 && upgrade) this.locked(() => transaction(database, () => { if (version() === 0) database.exec(requestSchema); }));
    const installedVersion = version();
    if (installedVersion === 0 || installedVersion === 1 && mode === "paid") throw new AdmissionRefusal(activationNeeded);
    if (installedVersion === 1 && mode === "normal") this.locked(() => migrateCalibration(database));
    if (version() !== 2) throw new Error(unknownOwnership);
    database.prepare("SELECT * FROM requests LIMIT 0").all();
  }

  static async runPaid<TResult>(service: ReviewAdmissionService, id: string, profile: string, window: PaidReviewWindow,
    signal: AbortSignal, work: (permit: PaidReviewPermit, signal: AbortSignal) => Promise<TResult>): Promise<TResult> {
    checkPaidReviewTime(window, signal);
    if (platform.windows || service.uid !== process.geteuid?.()) throw new Error(unknownOwnership);
    const admission = await retryWhileContended(window, signal,
      () => ReviewAdmission.openDatabase(service.directory, undefined, false, service.nodeId, "paid")).catch((error: unknown) => {
        // The subscription judge drops this reason, so the connector log gets it here.
        if (error instanceof Error && error.message === reviewAdmissionNotSetUp) process.stderr.write(`${error.message}\n`);
        throw error;
      });
    const reservation = `@paid:${id}`;
    const reported = new Set<string>();
    try {
      await retryWhileContended(window, signal, () => {
        admission.recoverPaid(() => checkPaidReviewTime(window, signal), reported, window.readRecoveryRows);
        admission.reservePaid(reservation, profile, window, signal);
      });
      return await withPaidReviewPermit(window, signal,
        (start, abandoned) => admission.launchPaid(reservation, window, abandoned, reported, start),
        drained => admission.finishPaid(reservation, window, drained), work);
    } finally { admission.close(); }
  }

  static async paidReservationSettled(service: ReviewAdmissionService, id: string): Promise<boolean> {
    if (service.uid !== process.geteuid?.()) return false;
    const admission = await ReviewAdmission.openDatabase(service.directory, undefined, false, service.nodeId, "read");
    try {
      const row = admission.database.prepare("SELECT boot FROM panels WHERE id=?").get(`@paid:${id}`);
      return row === undefined || row.boot !== admission.host.boot;
    } finally { admission.close(); }
  }

  private paidLaunches(id: string): PaidLaunch[] {
    return this.database.prepare("SELECT * FROM launches WHERE run=? ORDER BY id").all(id) as PaidLaunch[];
  }

  private paidRecoverySnapshot(currentId?: string) {
    return transaction(this.database, () => ({
      authority: this.authority(),
      current: currentId === undefined ? undefined : this.panel(currentId),
      rows: this.panels().filter(panel => paidRecoveryCandidate(panel) && panel.boot === this.host.boot && panel.id !== currentId)
        .map(panel => ({ panel, launches: this.paidLaunches(panel.id) })),
    }), true);
  }

  private provePaidExit(panel: Panel, launches: PaidLaunch[], remaining: () => number, current?: Panel, readRows?: ReviewProcessRows) {
    remaining();
    const evidence = this.panelEvidence(panel, remaining);
    const pid = launches.find(launch => launch.pid !== null)?.pid ?? undefined;
    if (evidence === "unknown") return { pid, reason: "owner identity unverified" };
    if (evidence === "alive") return { pid, reason: panel.phase === "unresolved" || this.expiredPaidPermit(panel)
      ? "owner still running" : undefined };
    const bound: BoundPaidLaunch[] = [];
    for (const launch of launches) {
      const problem = paidReceiptProblem(launch);
      if (problem) return { pid: launch.pid ?? undefined, reason: problem };
      if (launch.pid) bound.push({ pid: launch.pid, birth: launch.birth! });
    }
    if (!bound.length) return panel.phase === "reserved" || panel.phase === "unresolved" && launches.some(unreceipted)
      ? undefined : { pid, reason: "no bound launch receipt" };
    if (current && this.evidence(current, remaining) !== "alive") return { pid, reason: "successor owner unverified" };
    const retained = paidLaunchRetainReason(bound, remaining, readRows);
    return retained && { pid: retained.pid ?? pid, reason: retained.reason };
  }

  private commitPaidRecovery(panel: Panel, launches: PaidLaunch[], authority: Authority, successor?: Panel): boolean {
    return transaction(this.database, () => {
      if (JSON.stringify(this.authority()) !== JSON.stringify(authority)) return false;
      const read = this.database.prepare("SELECT * FROM panels WHERE id=?");
      if (successor && JSON.stringify(read.get(successor.id)) !== JSON.stringify(successor)) return false;
      const current = read.get(panel.id);
      if (!current) return true;
      if (JSON.stringify(current) !== JSON.stringify(panel) ||
        JSON.stringify(this.paidLaunches(panel.id)) !== JSON.stringify(launches)) return false;
      this.database.prepare("DELETE FROM panels WHERE id=?").run(panel.id);
      return true;
    });
  }

  private recoverPaid(remaining: () => number, reported: Set<string>, readRows?: ReviewProcessRows, currentId?: string): void {
    const snapshot = this.paidRecoverySnapshot(currentId);
    const report = (panel: Panel, reason: string, pid?: number) => {
      if (reported.has(panel.id)) return;
      reported.add(panel.id);
      process.stderr.write(`Paid review retained ${panel.id}${pid === undefined ? "" : ` PID ${pid}`}: ${reason}\n`);
    };
    for (const { panel, launches } of snapshot.rows) {
      const retained = this.provePaidExit(panel, launches, remaining, snapshot.current, readRows);
      if (retained) {
        if (retained.reason) report(panel, retained.reason, retained.pid);
        continue;
      }
      const pid = launches.find(launch => launch.pid !== null)?.pid ?? undefined;
      remaining();
      // A busy store is thrown: the stale row it would leave reads as unknown ownership.
      if (!this.commitPaidRecovery(panel, launches, snapshot.authority, snapshot.current)) {
        report(panel, "admission changed during proof", pid);
      }
    }
    remaining();
  }

  private reservePaid(id: string, profile: string, window: PaidReviewWindow, signal: AbortSignal): void {
    checkPaidReviewTime(window, signal);
    if (profile.startsWith("@")) throw new Error("Invalid review profile");
    const remaining = () => checkPaidReviewTime(window, signal);
    const owner = this.owner(remaining);
    this.reconcile((unknown, unknownRuns) => {
      checkPaidReviewTime(window, signal);
      if (unknown) throw new Error(this.refusal(unknownRuns.values(), id));
      this.database.prepare("INSERT INTO panels (id,boot,pid,birth,profile,phase) VALUES (?,?,?,?,?,'queued')")
        .run(id, owner.boot, owner.pid, owner.birth, profile);
      if (!this.eligible(this.panel(id))) throw new ReviewCapacityUnavailable();
      this.setPhase(id, "reserved");
      checkPaidReviewTime(window, signal);
    }, false, this.observe(remaining));
  }

  private async launchPaid<TResult>(id: string, window: PaidReviewWindow, signal: AbortSignal,
    reported: Set<string>, start: (record: SeatLaunchRecord) => TResult): Promise<Awaited<TResult>> {
    const remaining = () => checkPaidReviewTime(window, signal);
    // Once the launch row is written, a second try would write a second one.
    let written = false;
    const launched = await retryWhileContended(window, signal, () => {
      this.recoverPaid(remaining, reported, window.readRecoveryRows, id);
      const observation = this.observe(remaining);
      return platform.lock(join(this.install.path, lockName), this.install.lock, () => {
        checkPaidReviewTime(window, signal);
        const attempt = this.reconcile((unknown, unknownRuns) => {
          const panel = this.panel(id);
          if (panel.phase !== "reserved" && panel.phase !== "running") throw new Error(unknownOwnership);
          if (panel.phase === "running" ? unknownRuns.has(id) : unknown)
            throw new Error(panel.phase === "running" ? unknownOwnership : this.refusal(unknownRuns.values(), id));
          checkPaidReviewTime(window, signal);
          // Other processes must see an overdue drain even if this owner cannot write again.
          const cutoff = this.host.now() + Math.floor(window.drainUntil - window.now());
          return this.database.prepare("INSERT INTO launches (run, role, stamp) VALUES (?, 'paid-permit', ?)")
            .run(id, cutoff).lastInsertRowid;
        }, false, observation);
        written = true;
        checkPaidReviewTime(window, signal);
        const record: SeatLaunchRecord = Object.assign((pid: number | undefined, birth?: string | null) =>
          this.recordPaidLaunch(id, attempt, pid, birth, window, signal), { paid: true as const });
        return { work: start(record) };
      }, remaining());
    }, () => !written);
    return await launched.work;
  }

  private recordPaidLaunch(id: string, attempt: number | bigint, pid: number | undefined,
    birth: string | null | undefined, window: PaidReviewWindow, signal: AbortSignal): void {
    const remaining = checkPaidReviewTime(window, signal);
    if (pid === undefined || !(pid === 0 ? birth === null : validPaidLaunchIdentity(pid, birth))) throw new Error(unknownOwnership);
    const milliseconds = Math.min(paidReceiptBusyMs, Math.floor(remaining));
    this.database.exec(`PRAGMA busy_timeout=${milliseconds}`);
    try {
      transaction(this.database, () => {
        this.authority();
        const panel = this.panel(id);
        if (!paidRecoveryCandidate(panel) || (panel.phase !== "reserved" && panel.phase !== "running")) throw new Error(unknownOwnership);
        checkPaidReviewTime(window, signal);
        const receipt = this.database.prepare(`UPDATE launches SET pid=?, birth=?
          WHERE id=? AND run=? AND role='paid-permit' AND pid IS NULL`).run(pid, birth ?? null, attempt, id);
        if (receipt.changes !== 1) throw new Error(unknownOwnership);
        if (pid > 0 && panel.phase === "reserved") this.setPhase(id, "running");
      });
    } finally { this.database.exec("PRAGMA busy_timeout=0"); }
  }

  private async finishPaid(id: string, window: PaidReviewWindow, drained: boolean): Promise<void> {
    // A completed process check is still valid if its settlement crosses the cutoff.
    while (true) {
      try {
        transaction(this.database, () => {
          this.authority();
          this.panel(id);
          if (drained) this.database.prepare("DELETE FROM panels WHERE id=?").run(id);
          else this.setPhase(id, "unresolved");
        });
        return;
      } catch (error) {
        const remaining = (window.drainDeadline?.() ?? window.drainUntil) - window.now();
        if (!sqliteBusy(error) || !Number.isFinite(remaining) || remaining <= 0) throw error;
        if (remaining <= paidRetryMs) await checkpoint();
        else await delay(paidRetryMs);
        if (window.now() >= (window.drainDeadline?.() ?? window.drainUntil)) throw error;
      }
    }
  }

  get node(): string { return this.install.node; }
  close(): void { this.database.close(); }

  private authority(): Authority {
    if (!platform.sameFile(this.install.database, platform.file(join(this.install.path, databaseName), false))) throw new Error(unknownOwnership);
    const rows = this.database.prepare("SELECT * FROM authority").all() as Authority[];
    const authority = rows[0];
    if (rows.length !== 1 || authority?.id !== this.install.id || authority.node !== this.node) throw new Error(unknownOwnership);
    return authority;
  }

  private locked<TResult>(action: () => TResult): TResult {
    const path = join(this.install.path, lockName);
    return platform.lock(path, this.install.lock, action);
  }

  private owner(remaining?: () => number): Owner {
    const birth = this.host.inspect(process.pid, remaining?.());
    if (birth === "dead" || birth === "unknown") throw new Error(unknownOwnership);
    return { birth, pid: process.pid, boot: this.host.boot };
  }

  private evidence(owner: Owner, remaining?: () => number): "alive" | "dead" | "unknown" {
    if (owner.boot !== this.host.boot) return "dead";
    const birth = this.host.inspect(owner.pid, remaining?.());
    if (birth === "unknown") return birth;
    return birth === owner.birth ? "alive" : "dead";
  }

  private panels(): Panel[] { return this.database.prepare("SELECT * FROM panels ORDER BY seq").all() as Panel[]; }
  private step(): Step | undefined {
    return this.database.prepare("SELECT * FROM steps WHERE phase != 'done'").get() as Step | undefined;
  }

  private setPhase(id: string, phase: string): void {
    this.database.prepare("UPDATE panels SET phase=? WHERE id=?").run(phase, id);
  }

  private panelEvidence(panel: Panel, remaining?: () => number): "alive" | "dead" | "unknown" {
    if (paidRecoveryCandidate(panel) && panel.boot === this.host.boot) {
      const ownerBirth = process.platform === "darwin" ? /^darwin:[1-9]\d*:\d{1,6}$/u : /^linux:\d+$/u;
      if (!natural(panel.pid, 1) || panel.pid > 2 ** 31 - 1 || !ownerBirth.test(panel.birth)) return "unknown";
    }
    return this.evidence(panel, remaining);
  }

  private observe(remaining?: () => number) {
    const candidates = this.panels().map(panel => ({ panel, evidence: this.panelEvidence(panel, remaining) }));
    const step = this.step();
    return { candidates, step, stepEvidence: step === undefined ? undefined : this.evidence(step, remaining) };
  }

  private panelDisposition(panel: Panel, evidence: "alive" | "dead" | "unknown" | undefined) {
    const possibleSpawn = evidence === "dead" && this.database.prepare(
      "SELECT 1 FROM launches WHERE run=? AND (pid IS NULL OR pid>0) LIMIT 1").get(panel.id);
    if (evidence === "dead" && (panel.phase === "queued" || panel.boot !== this.host.boot)) return "reclaim";
    if (evidence === "dead" && this.freedByExit(panel) && this.programsGone(panel.id)) return "reclaim";
    if (evidence === "dead" && !possibleSpawn && (panel.phase === "reserved" || panel.phase === "burst") &&
      (!paidRecoveryCandidate(panel) || this.paidLaunches(panel.id).every(noPaidChild))) return "reclaim";
    if (panel.phase === "unresolved" || evidence === "unknown" || evidence === "dead" || this.expiredPaidPermit(panel)) return "unknown";
    return "keep";
  }

  private jobLaunches(id: string): Array<{ pid: number | null; birth: string | null }> {
    return this.database.prepare("SELECT pid, birth FROM launches WHERE run=?").all(id) as Array<{ pid: number | null; birth: string | null }>;
  }

  /** Whether the end of its programs can free this row: each launched program has a recorded job holder. */
  private freedByExit(panel: Panel): boolean {
    return platform.windows && !judgeRow(panel) && panel.step === null && panel.boot === this.host.boot
      && this.jobLaunches(panel.id).every(launch => !launch.pid || jobHolderPid(launch.birth) !== undefined);
  }

  // The holder ends only after its job does, but a program can outlive a broken holder, so both must be gone.
  private programsGone(id: string): boolean {
    return this.jobLaunches(id).every(({ pid, birth }) => {
      // No program means safe to free: a worker resumes only after its record is written.
      if (!pid) return true;
      const holder = jobHolderPid(birth);
      return holder !== undefined && this.host.inspect(holder) === "dead" && this.host.inspect(pid) === "dead";
    });
  }

  private refusal(holders: Iterable<Panel>, self?: string): string {
    return heldRefusal(holders, holder => this.freedByExit(holder), self);
  }

  private expiredPaidPermit(panel: Panel): boolean {
    return panel.id.startsWith("@paid:") && this.database.prepare(
      "SELECT 1 FROM launches WHERE run=? AND role='paid-permit' AND stamp<=? LIMIT 1").get(panel.id, this.host.now()) !== undefined;
  }

  private reconcile<TResult>(operation: (unknown: boolean, unknownRuns: ReadonlyMap<string, Panel>) => TResult, stopExpired = false,
    { candidates, step, stepEvidence } = this.observe()): TResult {
    return transaction(this.database, () => {
      this.authority();
      const unknownRuns = new Map<string, Panel>();
      const currentStep = this.step();
      // A successor needs the launch records the stopped owner left behind.
      const preserve = currentStep?.phase === "stopped" &&
        !(currentStep.id === step?.id && stepEvidence === "alive") ? currentStep.id : undefined;
      const observations = new Map(candidates.map(candidate => [candidate.panel.id, candidate]));
      for (const panel of this.panels()) {
        if (panel.settled || panel.step === preserve) continue;
        const candidate = observations.get(panel.id);
        const evidence = candidate?.panel.seq === panel.seq ? candidate.evidence : undefined;
        const disposition = this.panelDisposition(panel, evidence);
        if (disposition === "reclaim") this.database.prepare("DELETE FROM panels WHERE id=?").run(panel.id);
        else if (disposition === "unknown") {
          unknownRuns.set(panel.id, evidence === "dead" ? { ...panel, phase: "unresolved" } : panel);
          if (evidence === "dead") this.setPhase(panel.id, "unresolved");
        }
      }
      if (step && (step.phase === "pending" || stopExpired && step.phase === "active") &&
        (stepEvidence !== "alive" || this.host.now() >= step.expires)) {
        this.database.prepare("UPDATE steps SET phase=CASE WHEN phase='pending' THEN 'done' ELSE 'stopped' END WHERE id=? AND phase=?")
          .run(step.id, step.phase);
      }
      return operation(unknownRuns.size > 0, unknownRuns);
    });
  }

  private calibrationRow(key: string): string | undefined {
    return (this.database.prepare("SELECT value FROM calibration WHERE profile=?").get(key) as { value: string } | undefined)?.value;
  }

  activateCalibration(service: ReviewAdmissionService, approval: CalibrationApproval, evidence: Uint8Array): void {
    if (!authorizedService(service, this.install.path, this.node) || approval.nodeId !== this.node) throw new Error(unknownOwnership);
    const resolved = reviewPanelProfile(approval.profile);
    const configured = service.profile && reviewPanelProfile(service.profile);
    const measurement = calibrationMeasurement(resolved.key, approval.measurement);
    if (!resolved.complete || !configured?.complete || configured.key !== resolved.key ||
      (resolved.muse !== null && resolved.museContributorMode !== readMuseContributorMode(this.install.path)) || !measurement ||
      evidence.byteLength === 0 || digest(evidence) !== measurement.evidenceRef) throw new Error("Review calibration approval is invalid");
    const value = JSON.stringify(measurement);
    const measurementDigest = digest(value);
    if (approval.measurementDigest !== measurementDigest) throw new Error("Review calibration approval is invalid");
    const binding: StoredApproval = { nodeId: this.node, profileKey: resolved.key, measurementDigest };
    this.locked(() => transaction(this.database, () => {
      this.authority();
      const now = this.host.wall();
      if (measurement.measuredAt > now || measurement.expiresAt <= now) throw new Error("Review calibration approval is invalid");
      const save = this.database.prepare("INSERT INTO calibration VALUES (?,?) ON CONFLICT(profile) DO UPDATE SET value=excluded.value");
      save.run(resolved.key, value);
      save.run(approvalKey(resolved.key), JSON.stringify(binding));
      save.run(selectedCapacityKey, resolved.key);
    }));
  }

  private readCalibration(profile: string): ReviewCalibration | undefined {
    try {
      if (this.calibrationRow(selectedCapacityKey) !== profile) return undefined;
      const value = this.calibrationRow(profile);
      const raw = this.calibrationRow(approvalKey(profile));
      if (value === undefined || raw === undefined) return undefined;
      const binding = JSON.parse(raw) as StoredApproval;
      if (binding.nodeId !== this.node || binding.profileKey !== profile || binding.measurementDigest !== digest(value)) return undefined;
      return calibrationMeasurement(profile, JSON.parse(value));
    } catch { return undefined; }
  }

  private activityVersion(): number {
    return (this.database.prepare("PRAGMA data_version").get() as { data_version: number }).data_version;
  }

  private capacitySnapshot(configured: ReviewProfileInput | undefined): ReviewCapacitySnapshot {
    const observedAt = this.host.wall();
    const version = this.activityVersion();
    const { candidates } = this.observe();
    const observed = new Map(candidates.map(candidate => [candidate.panel.id, candidate]));
    let profile: ReturnType<typeof reviewPanelProfile> | undefined;
    try {
      if (configured !== undefined) {
        const resolved = reviewPanelProfile(configured);
        if (resolved.muse === null || resolved.museContributorMode === readMuseContributorMode(this.install.path)) profile = resolved;
      }
    }
    catch { profile = undefined; }
    const snapshot = transaction(this.database, () => {
      this.authority();
      let activity: ReviewActivity | null = { activePanelCount: 0, observedAt };
      for (const panel of this.panels()) {
        if (panel.settled && panel.phase !== "unresolved") continue;
        const candidate = observed.get(panel.id);
        const evidence = candidate?.panel.seq === panel.seq && candidate.panel.phase === panel.phase
          ? candidate.evidence : undefined;
        const disposition = this.panelDisposition(panel, evidence);
        if (disposition === "unknown" || evidence === undefined) {
          activity = null;
          break;
        }
        if (disposition === "keep" && panel.phase !== "queued" && !judgeRow(panel)) {
          activity = { activePanelCount: activity.activePanelCount + 1, observedAt };
        }
      }
      const calibration = profile?.complete ? this.readCalibration(profile.key) : undefined;
      this.authority();
      return { activity, calibration: calibration ?? null };
    }, true);
    return this.activityVersion() === version ? snapshot : { ...snapshot, activity: null };
  }

  private measuredLimits(profile: string): { slots: number; spacing: number } | undefined {
    const measurement = this.readCalibration(profile);
    const now = this.host.wall();
    return measurement && measurement.measuredAt <= now && measurement.expiresAt > now
      ? { slots: measurement.maxConcurrentPanels, spacing: measurement.minStartSpacingMs } : undefined;
  }

  private limits(profile: string): { slots: number; spacing: number } {
    return this.measuredLimits(profile) ?? { slots: this.panelSlots, spacing: this.panelSlots > 1 ? unmeasuredStartSpacingMs : 0 };
  }

  /** The newcomer's own limits, tightened by what was measured for the panels already running. */
  private policy(panel: Panel, active: readonly Panel[]): { slots: number; spacing: number } {
    return active.reduce((limit, other) => {
      const next = this.measuredLimits(other.profile);
      return next ? { slots: Math.min(limit.slots, next.slots), spacing: Math.max(limit.spacing, next.spacing) } : limit;
    }, this.limits(panel.profile));
  }

  private eligible(panel: Panel): boolean {
    const step = this.step();
    if (panel.step) {
      if (step?.id !== panel.step || !this.calibrationLive(step) || step.budget < 1)
        throw new Error("Review calibration stopped");
    } else if (step && (step.phase !== "pending" || panel.seq > step.cutoff)) return false;
    const others = this.panels().filter(other => other.id !== panel.id && (!other.settled || other.phase === "unresolved"));
    const unresolved = others.filter(other => other.phase === "unresolved");
    if (unresolved.length > 0) throw new Error(this.refusal(unresolved));
    if (judgeRow(panel)) return !others.some(other => judgeRow(other) && (other.phase === "reserved" || other.phase === "running"));
    const panels = others.filter(other => !judgeRow(other));
    if (panels.some(other => other.phase === "reserved" || other.phase === "burst" ||
      other.phase === "queued" && other.seq < panel.seq && other.step === panel.step)) return false;
    const active = panels.filter(other => other.phase === "running");
    if (panel.step && step) return active.length < step.slots &&
      (step.stamp === null || this.host.now() - step.stamp >= step.spacing);
    const policy = this.policy(panel, active);
    const authority = this.authority();
    if (authority.boot !== this.host.boot) {
      this.database.prepare("UPDATE authority SET boot=?, stamp=?").run(this.host.boot, authority.stamp === null ? null : this.host.now());
      return (authority.stamp === null || policy.spacing === 0) && active.length < policy.slots;
    }
    return active.length < policy.slots && (authority.stamp === null ||
      this.host.now() - authority.stamp >= policy.spacing);
  }

  async reserve(id: string, profile: string, signal: AbortSignal, step?: string): Promise<void> {
    this.enqueue(id, profile, step);
    // A calibration step is bounded by its own expiry.
    await this.grant(id, signal, undefined, step === undefined ? reviewSlotWaitMs : Infinity);
  }

  /** Wall time, which also runs while the machine sleeps, as the seats' credential lifetimes do. */
  wall(): number { return this.host.wall(); }

  async grant(id: string, signal: AbortSignal, sampleHost?: RecoveryProbe, waitMs = reviewSlotWaitMs): Promise<void> {
    const began = this.host.now();
    const deadline = this.host.wall() + waitMs;
    let update = began;
    let recovery: RecoveryWindow | undefined;
    const reported = new Set<string>();
    try {
      while (true) {
        signal.throwIfAborted();
        const granted = this.recoveringUnknownOwner(signal, reported, () => this.reconcile((unknown, unknownRuns) => {
          if (unknown) throw new UnknownOwner(this.refusal(unknownRuns.values(), id));
          if (this.host.wall() >= deadline) throw new Error(`No review slot came free in ${reviewSlotWaitMs / 60_000} minutes; no seat was started`);
          const panel = this.panel(id);
          if (!this.eligible(panel)) return false;
          this.setPhase(id, "reserved");
          if (panel.fingerprint !== null) {
            if (this.database.prepare("SELECT 1 FROM requests WHERE id=?").get(id)) throw new ReviewRequestTaken();
            this.database.prepare("INSERT INTO requests (id,fingerprint,boot,pid,birth,state) VALUES (?,?,?,?,?,'accepted')")
              .run(id, panel.fingerprint, panel.boot, panel.pid, panel.birth);
          }
          return true;
        }));
        if (granted) return;
        if (sampleHost) recovery = await this.reclaimStoppedCalibration(id, sampleHost, signal, recovery);
        if (this.host.now() - update >= 2_000) {
          const holder = platform.windows ? this.waitingHolder(id) : undefined;
          const waitingOn = holder === undefined ? "" : ` held by PID ${holder}`;
          process.stderr.write(`Waiting for review capacity${waitingOn}, ${Math.floor((this.host.now() - began) / 1_000)}s elapsed\n`);
          update = this.host.now();
        }
        await delay(pollMs, undefined, { signal });
      }
    } catch (error) { await this.finish(id, true); throw error; }
  }

  private recoveringUnknownOwner<TResult>(signal: AbortSignal, reported: Set<string>, attempt: () => TResult): TResult {
    try { return attempt(); }
    catch (error) {
      if (!(error instanceof UnknownOwner) || platform.windows) throw error;
    }
    const deadline = performance.now() + recoveryProbeMs;
    try {
      this.recoverPaid(() => {
        const left = deadline - performance.now();
        if (left <= 0) throw new DOMException("Paid review recovery expired", "TimeoutError");
        return left;
      }, reported, this.host.readRecoveryRows);
    } catch (cause) {
      signal.throwIfAborted();
      throw new Error(unknownOwnership, { cause });
    }
    signal.throwIfAborted();
    return attempt();
  }

  private waitingHolder(id: string): number | undefined {
    const waiting = this.panel(id);
    const others = this.panels().filter(other => other.id !== id && !other.settled && !judgeRow(other));
    const ahead = others.find(other => other.phase === "reserved" || other.phase === "burst" ||
      other.phase === "queued" && other.seq < waiting.seq && other.step === waiting.step);
    if (ahead) return ahead.pid;
    // With a slot free, the wait is for the start spacing, which no process holds.
    const active = others.filter(other => other.phase === "running");
    return active.length >= this.policy(waiting, active).slots ? active[0]?.pid : undefined;
  }

  private stoppedCalibration(id: string): StoppedCalibration | undefined {
    const step = this.step();
    if (step?.phase !== "stopped" || !step.boot || !this.host.boot) return undefined;
    const sameBoot = step.boot === this.host.boot;
    if (sameBoot && (step.drained === null || !natural(step.drained) || step.drained > this.host.now())) return undefined;
    const first = this.database.prepare("SELECT id FROM panels WHERE phase='queued' AND step IS NULL ORDER BY seq LIMIT 1").get();
    if (first?.id !== id) return undefined;
    const panels = this.panels().filter(panel => panel.step === step.id);
    if (panels.some(panel => sameBoot ? !panel.settled || panel.boot !== step.boot : panel.boot === this.host.boot))
      return undefined;
    const launches = this.stepLaunches(step.id);
    return { step, launches, identity: JSON.stringify([step, panels, launches]) };
  }

  private calibrationProcessesExited({ step, launches }: StoppedCalibration): boolean {
    if (this.evidence(step) !== "dead") return false;
    // The launch gate commits intent before releasing a worker.
    if (step.boot !== this.host.boot || launches.every(launch => launch.pid === 0)) return true;
    try {
      const census = (this.host.observeLaunches ?? observeCalibrationProcesses)(launches, new Map());
      return census.complete && census.live.length === 0;
    } catch (error) {
      if (error instanceof IncompleteReviewProcessCensus) throw error;
      return false;
    }
  }

  private retryCalibrationCensus<TResult>(check: (deadline: number) => TResult, signal: AbortSignal): TResult | undefined {
    const deadline = performance.now() + recoveryProbeMs;
    try {
      return retryIncompleteCensus(() => {
        signal.throwIfAborted();
        return check(deadline);
      }, deadline);
    } catch (error) {
      if (!(error instanceof IncompleteReviewProcessCensus)) throw error;
      return undefined;
    }
  }

  private async reclaimStoppedCalibration(id: string, sampleHost: RecoveryProbe, signal: AbortSignal,
    prior: RecoveryWindow | undefined): Promise<RecoveryWindow | undefined> {
    const stopped = transaction(this.database, () => this.stoppedCalibration(id), true);
    if (!stopped) return undefined;
    const now = this.host.now();
    let window = prior?.identity === stopped.identity ? prior : undefined;
    if (!window) {
      if (!this.retryCalibrationCensus(() => this.calibrationProcessesExited(stopped), signal)) return undefined;
      const plan = readRecoveryPlan(this.install.path, this.node, stopped.step);
      if (!plan) return undefined;
      window = { identity: stopped.identity, plan, next: now };
    }
    if (now < window.next) return window;
    const probeSignal = AbortSignal.any([signal, AbortSignal.timeout(recoveryProbeMs)]);
    const sample = await sampleHost(probeSignal).catch(() => undefined);
    signal.throwIfAborted();
    const at = this.host.now();
    const next = at + recoveryPollMs;
    if (!sample || probeSignal.aborted || !recoveredHost(sample, window.plan.plan))
      return { identity: window.identity, plan: window.plan, next };
    const first = window.first !== undefined && window.last !== undefined && at > window.last && at - window.last <= leaseMs
      ? window.first : at;
    if (at - first < stopped.step.recovery_ms) return { identity: window.identity, plan: window.plan, next, first, last: at };
    const planIdentity = window.plan.identity;
    this.retryCalibrationCensus(deadline => this.locked(() => {
      if (performance.now() >= deadline) return;
      if (!this.calibrationProcessesExited(stopped) ||
        readRecoveryPlan(this.install.path, this.node, stopped.step)?.identity !== planIdentity) return;
      signal.throwIfAborted();
      transaction(this.database, () => {
        this.authority();
        const sampleAge = this.host.now() - at;
        if (this.stoppedCalibration(id)?.identity !== stopped.identity || sampleAge < 0 || sampleAge > leaseMs) return;
        const released = this.database.prepare("UPDATE steps SET phase='done', recovery=NULL WHERE id=? AND phase='stopped'").run(stopped.step.id);
        if (released.changes !== 1) throw new Error("Review calibration changed during recovery");
        this.database.prepare("DELETE FROM panels WHERE step=?").run(stopped.step.id);
      });
    }), signal);
    return undefined;
  }

  enqueue(id: string, profile: string, step?: string): void {
    if (profile.startsWith("@")) throw new Error("Invalid review profile");
    const owner = this.owner();
    transaction(this.database, () => {
      this.authority();
      this.database.prepare("INSERT INTO panels (id,boot,pid,birth,profile,step,phase) VALUES (?,?,?,?,?,?,'queued')")
        .run(id, owner.boot, owner.pid, owner.birth, profile, step ?? null);
    });
  }

  admit(id: string, profile: string, fingerprint: string): ReviewRequestState {
    if (profile.startsWith("@")) throw new Error("Invalid review profile");
    const owner = this.owner();
    return this.reconcile(() => {
      const known = this.requestState(id, fingerprint);
      if (known) return known;
      this.database.prepare("INSERT INTO panels (id,boot,pid,birth,profile,phase,fingerprint) VALUES (?,?,?,?,?,'queued',?)")
        .run(id, owner.boot, owner.pid, owner.birth, profile, fingerprint);
      return { kind: "queued" };
    });
  }

  /** Reconciles dead owners first, so a waiter never blocks on a crashed holder. */
  lookup(id: string, fingerprint: string): ReviewRequestState | undefined {
    const request = this.database.prepare("SELECT * FROM requests WHERE id=? AND state='accepted'").get(id) as RequestRow | undefined;
    const ownerDead = request !== undefined && this.evidence(request) === "dead";
    return this.reconcile(() => {
      if (ownerDead) {
        this.database.prepare(`UPDATE requests SET state='finished', exit_code=2, stdout='', stderr=?, finished_at=?
          WHERE id=? AND state='accepted' AND boot=? AND pid=? AND birth=?`)
          .run(`Review run ${id} ended without a result`, this.host.wall(), id, request.boot, request.pid, request.birth);
      }
      return this.requestState(id, fingerprint);
    });
  }

  private requestState(id: string, fingerprint: string): ReviewRequestState | undefined {
    const request = this.database.prepare("SELECT * FROM requests WHERE id=?").get(id) as RequestRow | undefined;
    const panel = this.database.prepare("SELECT fingerprint FROM panels WHERE id=?").get(id) as { fingerprint: string | null } | undefined;
    const held = request?.fingerprint ?? (panel ? panel.fingerprint ?? "" : undefined);
    if (held === undefined) return undefined;
    if (held !== fingerprint) throw new Error("Request ID was used for a different review");
    if (request?.state !== "finished") return { kind: "wait" };
    if (request.exit_code === null || request.stdout === null || request.stderr === null) throw new Error("Review result record is incomplete");
    return { kind: "finished", result: { exitCode: request.exit_code, stdout: request.stdout, stderr: request.stderr } };
  }

  /** Run IDs this authority owns, with the launcher PID that owns each. */
  admitted(): Map<string, number> {
    const rows = this.database.prepare("SELECT id, pid FROM panels UNION ALL SELECT id, pid FROM requests").all() as Array<{ id: string; pid: number }>;
    return new Map(rows.map(row => [row.id, row.pid]));
  }

  hasLivePanels(): boolean {
    return this.locked(() => this.observe().candidates.some(candidate => candidate.evidence !== "dead"));
  }

  private panel(id: string): Panel {
    const panel = this.database.prepare("SELECT * FROM panels WHERE id=?").get(id) as Panel | undefined;
    if (!panel || panel.pid !== process.pid || panel.boot !== this.host.boot) throw new Error(unknownOwnership);
    return panel;
  }

  async launch<TResult>(id: string, signal: AbortSignal,
    action: (record: SeatLaunchRecord) => TResult,
    role: CalibrationLaunch["role"] = "seat", seat?: string): Promise<Awaited<TResult>> {
    while (true) {
      signal.throwIfAborted();
      const observation = this.observe();
      const result = this.locked(() => {
        signal.throwIfAborted();
        const attempt = this.reconcile((unknown, unknownRuns) => {
          const panel = this.panel(id);
          // Another run's unknown row stops new starts, not a panel already under way.
          const underWay = !panel.step && (panel.phase === "burst" || panel.phase === "running");
          if (underWay ? unknownRuns.has(id) : unknown)
            throw new Error(underWay ? unknownOwnership : this.refusal(unknownRuns.values(), id));
          this.checkStep(id, false);
          if (panel.settled) throw new Error(unknownOwnership);
          const preparing = role === "preparation" && panel.phase === "reserved";
          if (!preparing && (panel.phase === "reserved" || panel.phase === "queued")) {
            if (!this.eligible(panel)) {
              // A granted slot is never queued again: the refusal ends the request.
              if (panel.phase === "reserved") throw new ReviewStartRefused();
              return undefined;
            }
            this.checkStep(id, true);
            this.database.prepare("UPDATE panels SET phase='burst', slots=? WHERE id=?")
              .run(panel.step ? this.step()!.slots : this.limits(panel.profile).slots, id);
          } else if (!preparing && panel.phase !== "burst" && panel.phase !== "running") throw new Error(unknownOwnership);
          return this.database.prepare("INSERT INTO launches (run,role,seat) VALUES (?,?,?)").run(id, role, seat ?? null).lastInsertRowid;
        }, true, observation);
        if (attempt === undefined) return undefined;
        // A lost spawn receipt must leave the earlier intent committed.
        try { signal.throwIfAborted(); this.checkStep(id, false); }
        catch (error) { this.database.prepare("UPDATE launches SET pid=0 WHERE id=?").run(attempt); throw error; }
        const panel = this.panel(id);
        const firstBurst = role === "seat" && panel.phase === "burst";
        const record = (pid: number | undefined, holder?: string | null) => {
          const job = platform.windows && pid !== undefined;
          if (job && jobHolderPid(holder) === undefined) throw new Error(unknownOwnership);
          const birth = job ? holder! : pid !== undefined && panel.step ? (this.host.launchIdentity ?? this.host.inspect)(pid) : null;
          transaction(this.database, () => {
            this.authority();
            if (platform.windows) {
              // The locked transaction committed the burst phase and pending launch before the job requested a permit.
              if (pid !== undefined) {
                signal.throwIfAborted();
                const current = this.panel(id);
                if (current.settled || current.phase === "queued" || current.birth !== panel.birth) throw new Error(unknownOwnership);
              }
              if (!this.database.prepare("SELECT 1 FROM launches WHERE id=? AND run=? AND pid IS NULL").get(attempt, id)) {
                throw new Error(unknownOwnership);
              }
            }
            const stamp = this.host.now();
            const firstSeat = panel.step && !this.database.prepare(
              "SELECT 1 FROM launches WHERE run=? AND role='seat' AND pid>0 LIMIT 1").get(id);
            this.database.prepare("UPDATE launches SET pid=?, birth=?, stamp=? WHERE id=?").run(pid ?? 0, birth, stamp, attempt);
            if (pid !== undefined && firstBurst) {
              if (firstSeat) this.database.prepare("UPDATE steps SET stamp=? WHERE id=?").run(stamp, panel.step);
              else if (panel.step) return;
              else this.database.prepare("UPDATE authority SET boot=?, stamp=?").run(this.host.boot, this.host.now());
            }
          });
          if (birth === "unknown") throw new Error(unknownOwnership);
          this.checkStep(id, false);
        };
        return { work: action(Object.assign(record, { ended: () => this.launchEnded(id, attempt) })) };
      });
      if (result !== undefined) return await result.work;
      await delay(pollMs, undefined, { signal });
    }
  }

  // A launch can end after the round was aborted, so this takes no signal and expects no earlier state.
  private launchEnded(id: string, attempt: number | bigint): void {
    try { this.database.prepare("UPDATE launches SET pid=0 WHERE id=? AND run=?").run(attempt, id); }
    catch (error) {
      process.stderr.write(`Review launch end not recorded: ${error instanceof Error ? error.message : String(error)}\n`);
    }
  }

  endBurst(id: string): void {
    transaction(this.database, () => {
      if (this.panel(id).phase === "burst") this.setPhase(id, "running");
    });
  }

  async finish(id: string, drained: boolean, result?: ReviewRequestResult): Promise<void> {
    for (let attempt = 0; ; attempt += 1) {
      try {
        transaction(this.database, () => {
          this.authority();
          const panel = this.panel(id);
          if (result && this.database.prepare(`UPDATE requests SET state='finished', exit_code=?, stdout=?, stderr=?, finished_at=?
            WHERE id=? AND state='accepted' AND boot=? AND pid=?`).run(result.exitCode, result.stdout, result.stderr,
            this.host.wall(), id, panel.boot, panel.pid).changes !== 1) throw new Error("Review result could not be recorded");
          if (panel.step && (!drained || this.database.prepare("SELECT 1 FROM launches WHERE run=? LIMIT 1").get(id))) {
            this.database.prepare("UPDATE panels SET settled=1, phase=CASE WHEN ? THEN phase ELSE 'unresolved' END WHERE id=?")
              .run(drained ? 1 : 0, id);
          } else if (drained) this.database.prepare("DELETE FROM panels WHERE id=?").run(id);
          else this.setPhase(id, "unresolved");
        });
        return;
      } catch (error) {
        if (attempt >= 40 || !sqliteBusy(error)) throw error;
        await delay(pollMs);
      }
    }
  }

  private checkStep(id: string, debit: boolean): void {
    const panel = this.panel(id);
    if (!panel.step) return;
    const step = this.step();
    if (step?.id !== panel.step || !this.calibrationLive(step) || debit && step.budget < 1)
      throw new Error("Review calibration stopped");
    if (debit) this.database.prepare("UPDATE steps SET budget=budget-1 WHERE id=?").run(step.id);
  }

  assertCalibrationRunning(id: string): void {
    const panel = this.panel(id);
    const step = this.step();
    if (!panel.step || step?.id !== panel.step) throw new Error("Review calibration stopped");
    if (this.calibrationLive(step)) return;
    this.locked(() => transaction(this.database, () => {
      this.authority();
      this.database.prepare("UPDATE steps SET phase='stopped' WHERE id=? AND phase='active'").run(step.id);
    }));
    throw new Error("Review calibration stopped");
  }

  private calibrationLive(step: Step): boolean {
    const now = this.host.now();
    return step.phase === "active" && step.boot === this.host.boot && now < step.expires && now < step.lease && this.host.wall() < step.wall_expires;
  }

  async reserveCalibration(plan: ReviewStep, signal: AbortSignal): Promise<string> {
    if (process.platform !== "darwin" && process.platform !== "linux") throw new Error("Review calibration requires macOS or Linux");
    const owner = this.owner();
    const id = randomUUID();
    if (!plan.approval.trim() || !natural(plan.maxConcurrentPanels, 1) || !natural(plan.totalStarts, 1) ||
      !natural(plan.spacingMs) || !natural(plan.durationMs, 1) || !natural(plan.recoveryMs, 1) ||
      !natural(this.host.now() + plan.durationMs) || !natural(this.host.wall() + plan.durationMs))
      throw new Error("Invalid review calibration plan");
    transaction(this.database, () => {
      this.authority();
      this.database.prepare(`INSERT INTO steps (id,boot,pid,birth,cutoff,slots,budget,spacing,expires,phase,wall_expires,approval,recovery_ms)
        VALUES (?,?,?,?,(SELECT COALESCE(MAX(seq),0) FROM panels),?,?,?,?,'pending',?,?,?)`)
        .run(id, owner.boot, owner.pid, owner.birth, plan.maxConcurrentPanels, plan.totalStarts, plan.spacingMs,
          this.host.now() + plan.durationMs, this.host.wall() + plan.durationMs, plan.approval, plan.recoveryMs);
    });
    try {
      while (true) {
        signal.throwIfAborted();
        if (this.reconcile((unknown, unknownRuns) => {
          if (unknown) throw new Error(this.refusal(unknownRuns.values()));
          const step = this.step();
          if (step?.id !== id || step.phase !== "pending" || this.host.wall() >= step.wall_expires) throw new Error("Review calibration stopped");
          if (this.panels().some(panel => panel.seq <= step.cutoff)) return false;
          this.database.prepare("UPDATE steps SET phase='active', lease=? WHERE id=?").run(this.host.now() + leaseMs, step.id);
          return true;
        })) {
          this.calibrationMembers.clear();
          this.calibrationBaseline = (this.host.observeLaunches ?? observeCalibrationProcesses)([], this.calibrationMembers).baseline;
          return id;
        }
        await delay(pollMs, undefined, { signal });
      }
    } catch (error) { this.stopCalibration(id); throw error; }
  }

  renewCalibration(id: string): boolean {
    return this.locked(() => transaction(this.database, () => {
      const step = this.ownedStep(id);
      if (!this.calibrationLive(step)) return false;
      this.database.prepare("UPDATE steps SET lease=? WHERE id=?").run(this.host.now() + leaseMs, id);
      return true;
    }));
  }

  private ownedStep(id: string): Step {
    this.authority();
    const step = this.database.prepare("SELECT * FROM steps WHERE id=?").get(id) as Step | undefined;
    const owner = this.owner();
    if (step?.id !== id || step.pid !== owner.pid || step.birth !== owner.birth || step.boot !== owner.boot)
      throw new Error("Review calibration owner changed");
    return step;
  }

  stopCalibration(id: string): void {
    this.locked(() => transaction(this.database, () => {
      this.ownedStep(id);
      this.database.prepare(`UPDATE steps SET phase=CASE phase WHEN 'pending' THEN 'done' ELSE 'stopped' END
        WHERE id=? AND phase IN ('pending','active')`).run(id);
    }));
  }

  calibrationLaunches(id: string): CalibrationLaunch[] {
    this.ownedStep(id);
    return this.stepLaunches(id);
  }

  private stepLaunches(id: string): CalibrationLaunch[] {
    return this.database.prepare(`SELECT launches.* FROM launches JOIN panels ON launches.run=panels.id
      WHERE panels.step=? ORDER BY launches.id`).all(id) as CalibrationLaunch[];
  }

  observeCalibration(id: string, cancel: boolean): boolean {
    const step = this.ownedStep(id);
    if (cancel && step.phase !== "stopped") throw new Error("Review calibration is active");
    const launches = this.calibrationLaunches(id);
    if (!this.calibrationBaseline) throw new Error("Review process census unavailable");
    const queued = this.panels().filter(panel => panel.step === null && panel.phase === "queued" && this.evidence(panel) === "alive");
    const regular = new Set(queued.map(panel => (this.host.launchIdentity ?? this.host.inspect)(panel.pid)));
    const observation = (this.host.observeLaunches ?? observeCalibrationProcesses)(launches, this.calibrationMembers, this.calibrationBaseline, regular);
    if (cancel) for (const process of observation.live) signalCalibrationProcess(process);
    return observation.complete && observation.live.length === 0 &&
      this.panels().every(panel => panel.step !== id || panel.settled !== 0);
  }

  markCalibrationDrained(id: string): number {
    if (!this.observeCalibration(id, false)) throw new Error("Review calibration processes remain");
    return this.locked(() => this.reconcile(unknown => {
      const step = this.ownedStep(id);
      if (unknown || step.phase !== "stopped" || this.panels().some(panel => panel.step === id && !panel.settled))
        throw new Error("Review calibration recovery pending");
      const now = this.host.now();
      this.database.prepare("UPDATE steps SET drained=? WHERE id=?").run(now, id);
      return now;
    }, true));
  }

  finishCalibration(id: string, samples: readonly RecoverySample[]): string {
    if (!this.observeCalibration(id, false)) throw new Error("Review calibration processes remain");
    return this.locked(() => this.reconcile(unknown => {
      const step = this.ownedStep(id);
      const first = samples[0];
      const last = samples.at(-1);
      const now = this.host.now();
      if (unknown || step.phase !== "stopped" || step.drained === null || !first || !last ||
        first.at < step.drained || last.at > now || now - last.at > leaseMs || last.at - first.at < step.recovery_ms ||
        samples.some((sample, index) => !sample.healthy || !natural(sample.at) ||
          (index > 0 && (sample.at <= samples[index - 1]!.at || sample.at - samples[index - 1]!.at > leaseMs))) ||
        this.panels().some(panel => panel.step === id && !panel.settled)) throw new Error("Review calibration recovery pending");
      const path = join(this.install.path, `recovery-${id}.json`);
      const receipt = JSON.stringify({ step: id, approval: step.approval, boot: step.boot, pid: step.pid, birth: step.birth,
        drainedAt: step.drained, launches: this.calibrationLaunches(id), processes: [...this.calibrationMembers], samples });
      const temporary = `${path}.${randomUUID()}.tmp`;
      try { writeFileSync(temporary, receipt, { flag: "wx", mode: 0o600, flush: true }); renameSync(temporary, path); }
      finally { rmSync(temporary, { force: true }); }
      const dir = openSync(this.install.path, "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
      platform.file(path);
      const persisted = readFileSync(path);
      if (!persisted.equals(Buffer.from(receipt))) throw new Error("Review calibration receipt changed");
      const digest = createHash("sha256").update(persisted).digest("hex");
      this.database.prepare("UPDATE steps SET phase='done', recovery=? WHERE id=?").run(digest, id);
      this.database.prepare("DELETE FROM panels WHERE step=?").run(id);
      return digest;
    }, true));
  }
}
