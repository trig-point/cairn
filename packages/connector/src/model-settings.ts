import { randomUUID } from "node:crypto";
import { closeSync, fstatSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { isModelSettingKey, parseFleetDefaults, validateModelValues, type FleetDefaults, type FleetSettings } from "@cairn/contract/fleet";
import { modelDefaultsVersion, mergeRegistries, parseInstallRecord, parseRegistry, type InstallRecord, type Mode } from "@cairn/fleet-settings";

type Paths = Readonly<{ installedPath: string; recordPath: string; lockPath: string }>;
type FleetRecord = InstallRecord & Readonly<{ fleetVersion?: string; fleetValues?: Readonly<Record<string, string>> }>;
type Release = () => void;
type Pending = Readonly<{ defaults: FleetDefaults; owns: () => boolean; sequence: number }>;

export { modelDefaultsVersion } from "@cairn/fleet-settings";

function textOf(values: Readonly<Record<string, string>>): string {
  return Object.keys(values).sort().map((key) => `${key}=${values[key]}\n`).join("");
}

function mergeMode(reset: string | undefined): Mode {
  if (reset === "all") return "reset-all";
  return reset === undefined ? "install" : { kind: "reset", key: reset };
}

function codeOf(error: unknown): unknown {
  return typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
}

function readOptional(path: string): string | null {
  try { return readFileSync(path, "utf8"); }
  catch (error) { if (codeOf(error) === "ENOENT") return null; throw error; }
}

function discard(path: string): void {
  try { unlinkSync(path); } catch (error) { if (codeOf(error) !== "ENOENT") throw error; }
}

function stage(path: string, text: string): string {
  const temporary = `${path}.${randomUUID()}.installing`;
  const descriptor = openSync(temporary, "wx", 0o600);
  try { writeFileSync(descriptor, text); fsyncSync(descriptor); }
  finally { closeSync(descriptor); }
  return temporary;
}

function syncDirectory(path: string): void {
  if (process.platform === "win32") return;
  const descriptor = openSync(dirname(path), "r");
  try { fsyncSync(descriptor); } finally { closeSync(descriptor); }
}

function pidAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; }
  catch (error) { return codeOf(error) !== "ESRCH"; }
}

type LockSnapshot = { inode: bigint; pid: number | undefined };

/** The inode and the pid come from one open descriptor, so they always describe the same file. */
function lockSnapshot(path: string): LockSnapshot | undefined {
  let descriptor: number;
  try { descriptor = openSync(path, "r"); }
  catch (error) { if (codeOf(error) === "ENOENT") return undefined; throw error; }
  try {
    const content = readFileSync(descriptor, "utf8");
    return { inode: fstatSync(descriptor, { bigint: true }).ino, pid: /^[1-9][0-9]*$/u.test(content) ? Number(content) : undefined };
  } finally { closeSync(descriptor); }
}

/*
 * CAI-3143: unlinking by path after a check can delete a replacement taken in between. The lock is
 * moved aside first, and only the moved file is inspected; a replacement is linked back without clobbering.
 */
function discardIfUnchanged(path: string, expected: LockSnapshot): void {
  const aside = `${path}.${process.pid}.${randomUUID()}.stale`;
  try { renameSync(path, aside); }
  catch (error) { if (codeOf(error) === "ENOENT") return; throw error; }
  const moved = lockSnapshot(aside);
  if (moved?.inode === expected.inode && moved.pid === expected.pid) { discard(aside); return; }
  try { linkSync(aside, path); }
  catch (error) { throw new Error(`settings lock ${path} was replaced while being broken; the replacement is at ${aside}`, { cause: error }); }
  discard(aside);
}

function tryLock(path: string): Release | undefined {
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, String(process.pid), { flag: "wx", mode: 0o600 });
  try {
    try { linkSync(temporary, path); }
    catch (error) { if (codeOf(error) === "EEXIST") return undefined; throw error; }
    const inode = statSync(temporary, { bigint: true }).ino;
    return () => {
      const current = lockSnapshot(path);
      if (current?.inode === inode && current.pid === process.pid) discard(path);
    };
  } finally { discard(temporary); }
}

async function acquireSettingsLock(path: string): Promise<Release> {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const deadline = performance.now() + 5_000;
  for (;;) {
    const held = tryLock(path);
    if (held !== undefined) return held;
    const previous = lockSnapshot(path);
    if (previous?.pid !== undefined && !pidAlive(previous.pid)) {
      // CAI-3143: a breaker killed while holding the break lock would block every later break.
      const breaker = lockSnapshot(`${path}.break`);
      if (breaker?.pid !== undefined && !pidAlive(breaker.pid)) discardIfUnchanged(`${path}.break`, breaker);
      const releaseBreak = tryLock(`${path}.break`);
      if (releaseBreak !== undefined) {
        try {
          const current = lockSnapshot(path);
          if (current?.inode === previous.inode && current.pid === previous.pid && !pidAlive(current.pid)) discardIfUnchanged(path, current);
        } finally { releaseBreak(); }
      }
    }
    if (performance.now() >= deadline) throw new Error("settings lock unavailable");
    await delay(50);
  }
}

function readFleetRecord(text: string): FleetRecord {
  const record = parseInstallRecord(JSON.parse(text)) as FleetRecord;
  if (record.fleetVersion !== undefined || record.fleetValues !== undefined) {
    const values = validateModelValues(record.fleetValues);
    if (record.fleetVersion !== modelDefaultsVersion(values)
      || Object.entries(values).some(([key, value]) => record.values[key] !== value)) throw new Error("invalid fleet record");
  }
  return record;
}

/** Owns one installed file; queued snapshots retain the control link that delivered them. */
export class ModelSettingsStore {
  private pending: Pending | undefined;
  private running: Promise<void> | undefined;
  private sequence = 0;
  private latest: FleetDefaults | undefined;
  private last: FleetSettings = { family: "models", appliedVersion: null, pinned: [], recordState: "absent", freshness: "current" };
  private applyFailed = false;
  private failedVersion: string | undefined;
  private stopped = false;

  private readonly paths: Paths;
  private readonly options: Readonly<{
    acquire?: (path: string) => Promise<Release>;
    beforeCommit?: () => Promise<void>;
    diagnostic?: (message: string) => void;
  }>;

  public constructor(paths: Paths, options: Readonly<{
    acquire?: (path: string) => Promise<Release>;
    beforeCommit?: () => Promise<void>;
    diagnostic?: (message: string) => void;
  }> = {}) { this.paths = paths; this.options = options; }

  public receive(value: FleetDefaults, owns: () => boolean): void {
    let defaults: FleetDefaults;
    try {
      defaults = parseFleetDefaults(value);
      if (defaults.version !== modelDefaultsVersion(defaults.values)) throw new Error("defaults hash mismatch");
    } catch {
      this.applyFailed = true;
      this.options.diagnostic?.("fleet settings: invalid defaults");
      return;
    }
    if (this.stopped || !owns()) return;
    if (this.latest?.version !== defaults.version) this.sequence += 1;
    this.latest = defaults;
    if (this.failedVersion === defaults.version) return;
    this.pending = { defaults, owns, sequence: this.sequence };
    this.run();
  }

  private run(): void {
    if (this.running !== undefined) return;
    this.running = this.drain().finally(() => {
      this.running = undefined;
      if (this.pending !== undefined && !this.stopped) this.run();
    });
  }

  private async drain(): Promise<void> {
    while (this.pending !== undefined && !this.stopped) {
      const work = this.pending;
      this.pending = undefined;
      if (this.failedVersion === work.defaults.version) continue;
      try { await this.apply(work); }
      catch { this.noteFailure(work.defaults.version); }
    }
  }

  public async settled(): Promise<void> {
    while (this.running !== undefined) await this.running;
  }

  public stop(): void { this.stopped = true; this.pending = undefined; }

  private noteFailure(version: string): void {
    this.applyFailed = true;
    if (this.failedVersion !== version) this.options.diagnostic?.("fleet settings: apply failed");
    this.failedVersion = version;
  }

  public sample(): FleetSettings {
    const fail = (recordState: FleetSettings["recordState"], error: NonNullable<FleetSettings["error"]>): FleetSettings => {
      this.last = { ...this.last, appliedVersion: null, recordState, freshness: "stale", error };
      return this.last;
    };
    let localText: string | null;
    try { localText = readOptional(this.paths.installedPath); }
    catch { return fail(this.last.recordState, "file-unreadable"); }
    if (localText === null) return fail("absent", "file-missing");
    let local: ReturnType<typeof parseRegistry>;
    try { local = parseRegistry(localText, "installed models"); }
    catch { return fail(this.last.recordState, "file-malformed"); }
    let recordText: string | null;
    try { recordText = readOptional(this.paths.recordPath); }
    catch { return fail("unreadable", "record-unreadable"); }
    if (recordText === null) {
      this.last = { family: "models", appliedVersion: null, pinned: [], recordState: "absent", freshness: "current",
        ...(this.applyFailed ? { error: "apply-failed" } : {}) };
      return this.last;
    }
    let record: FleetRecord;
    try { record = readFleetRecord(recordText); }
    catch { return fail("malformed", "record-malformed"); }
    if (record.host !== hostname()) return fail("failed", "record-foreign");
    const pinned = [...local.entries].filter(([key, entry]) => record.values[key] !== undefined && entry.value !== record.values[key])
      .map(([key]) => key).filter(isModelSettingKey).sort();
    if (Object.keys(record.fleetValues ?? {}).some((key) => !local.entries.has(key))) {
      this.last = { family: "models", appliedVersion: null, pinned, recordState: "present", freshness: "stale", error: "file-incomplete" };
      return this.last;
    }
    this.last = { family: "models", appliedVersion: record.fleetVersion ?? null, pinned, recordState: "present", freshness: "current",
      ...(this.applyFailed ? { error: "apply-failed" } : {}) };
    if (this.latest === undefined && record.fleetValues !== undefined && record.fleetVersion !== undefined) {
      this.latest = { family: "models", version: record.fleetVersion, values: record.fleetValues };
    }
    return this.last;
  }

  public async reset(key: string): Promise<Readonly<{ appliedVersion: string; pinned: readonly string[] }>> {
    await this.settled();
    this.sample();
    const defaults = this.latest;
    if (defaults === undefined || this.stopped) throw new Error("defaults unavailable");
    if (key !== "all" && !Object.hasOwn(defaults.values, key)) throw new Error("reset key unavailable");
    this.failedVersion = undefined;
    const work = { defaults, owns: () => !this.stopped, sequence: ++this.sequence };
    try { await this.apply(work, key); }
    catch (error) { this.noteFailure(defaults.version); throw error; }
    const reading = this.sample();
    if (reading.appliedVersion !== defaults.version || reading.error !== undefined
      || (key === "all" ? reading.pinned.length !== 0 : reading.pinned.includes(key))) throw new Error("reset incomplete");
    return { appliedVersion: defaults.version, pinned: reading.pinned };
  }

  private async apply(work: Pending, reset?: string): Promise<void> {
    if (this.stopped || !work.owns()) return;
    const release = await (this.options.acquire ?? acquireSettingsLock)(this.paths.lockPath);
    try {
      if (this.stopped || !work.owns() || work.sequence !== this.sequence) return;
      const localText = readOptional(this.paths.installedPath);
      const previousText = readOptional(this.paths.recordPath);
      let previous: FleetRecord | undefined;
      if (previousText !== null) {
        try { previous = readFleetRecord(previousText); }
        catch { if (reset === undefined) throw new Error("record malformed"); }
      }
      if (previous?.host !== hostname()) {
        if (previous !== undefined && reset === undefined) throw new Error("record foreign");
        previous = undefined;
      }
      // Without a baseline, local intent is unknown until the operator requests a reset.
      if (localText !== null && previous === undefined && reset === undefined) throw new Error("record absent");
      const templateText = textOf(work.defaults.values);
      const template = parseRegistry(templateText, "fleet defaults");
      const local = parseRegistry(localText ?? "", "installed models");
      const text = mergeRegistries(templateText, template, local, previous, mergeMode(reset)).text;
      const values = { ...previous?.values, ...work.defaults.values };
      const record: FleetRecord = { version: 1, template: previous?.template ?? this.paths.installedPath, host: hostname(),
        templateCommit: previous?.templateCommit ?? null, writtenAt: new Date().toISOString(), values,
        fleetVersion: work.defaults.version, fleetValues: work.defaults.values };
      await this.options.beforeCommit?.();
      if (this.stopped || !work.owns() || work.sequence !== this.sequence) return;
      if (readOptional(this.paths.installedPath) !== localText || readOptional(this.paths.recordPath) !== previousText) throw new Error("settings changed during apply");
      mkdirSync(dirname(this.paths.installedPath), { recursive: true, mode: 0o700 });
      const settingsStage = stage(this.paths.installedPath, text);
      const recordStage = stage(this.paths.recordPath, JSON.stringify(record, null, 2) + "\n");
      try {
        if (localText === null) linkSync(settingsStage, this.paths.installedPath);
        else renameSync(settingsStage, this.paths.installedPath);
        syncDirectory(this.paths.installedPath);
        renameSync(recordStage, this.paths.recordPath);
        syncDirectory(this.paths.recordPath);
        this.applyFailed = false;
        this.failedVersion = undefined;
      } finally { discard(settingsStage); discard(recordStage); }
    } finally { release(); }
  }
}
