import { readFileSync } from "node:fs";
import { win32 } from "node:path";
import { recordedProgramArguments, serviceName, type ServiceDefinition, type ServiceTarget } from "@cairn/host-service";
import { SOURCE_REVISION_FILE_NAME, SOURCE_REVISION_URL_PATH, type CairnConfig } from "@cairn/contract/config";
import type { ReleaseLinkPaths } from "./definition-root.ts";
import { flipReleaseLink, pruneReleases, readReleaseLink, ReleaseLinkError, releasesToKeep, requireReleaseLinkTarget, trimFlipHistory, type ReleaseLinkFileSystem, type RetentionInputs } from "./release-link.ts";
import type { ServicePlan } from "./host-install-record.ts";
import { canonicalStartedRelease } from "./release-paths.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { releaseFlipBack, restoreGuardsWithFlipBack } from "./release-flip-back.ts";
import { isNotificationService } from "./notification-service.ts";
import { installWait, type ProgressContext } from "./install-progress.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";

type LinkRecord = NonNullable<InstallRecord["releaseLink"]>;
const same = (first: string, second: string) => win32.resolve(first).toLowerCase() === win32.resolve(second).toLowerCase();
const emptyLink = (): LinkRecord => ({ lastGood: null, intended: null, launcherPin: null, flips: [] });

const unreadableLink = (error: unknown) => `Could not read the release link: ${error instanceof Error ? error.message : String(error)}`;

/** The link is read each time: a move that failed, or one a restore made, shows only there. */
function linkNames(releases: string, release: string, fs: ReleaseLinkFileSystem | undefined): boolean {
  const reading = readReleaseLink(releases, fs);
  return reading.kind === "link" && same(reading.target, release);
}

function runsFromLink(previous: readonly ServiceDefinition[], kind: ServiceTarget["kind"], current: string): boolean {
  const prefix = `${win32.resolve(current).toLowerCase()}\\`;
  return (recordedProgramArguments(previous, kind) ?? []).some((argument) => win32.normalize(argument).toLowerCase().startsWith(prefix));
}

/**
 * Puts a missing `current` back and records a link moved outside an install. Returns what `current` names, which a
 * flip-back restores; undefined only on the first install onto the link.
 */
async function reconcileReleaseLink(link: ReleaseLinkPaths, record: InstallRecord, now: () => Date, checkOnly: boolean, fs: ReleaseLinkFileSystem | undefined): Promise<string | undefined> {
  const reading = readReleaseLink(link.releases, fs);
  const recorded = record.releaseLink?.flips.at(-1)?.to;
  if (reading.kind === "not-link") throw new ReleaseLinkError(`Refusing to replace a real folder: ${link.current}`);
  if (reading.kind === "missing" || reading.kind === "broken") {
    if (recorded === undefined) {
      if (reading.kind === "broken") throw new ReleaseLinkError(`The release link is broken and the record names no release: ${link.current}`);
      return undefined;
    }
    if (checkOnly) requireReleaseLinkTarget(link.releases, recorded, fs);
    else await flipReleaseLink(link.releases, recorded, fs === undefined ? {} : { fs });
    return recorded;
  }
  if (!reading.canonical) throw new ReleaseLinkError(`The release link names no release folder: ${reading.target}`);
  if (recorded !== undefined && !same(recorded, reading.target)) {
    const saved = record.releaseLink ?? emptyLink();
    record.releaseLink = { ...saved, flips: [...saved.flips, { from: recorded, to: reading.target, at: now().toISOString() }] };
  }
  return reading.target;
}

/**
 * An install that did not finish leaves `intended` set. Services the record says started from that release plan as
 * replace, by the same pending mark a failed restart uses; only services the record owns can be marked.
 */
function markUnfinishedReleaseServices(record: InstallRecord): void {
  const unfinished = record.releaseLink?.intended;
  if (unfinished === null || unfinished === undefined) return;
  for (const [name, service] of Object.entries(record.services)) {
    if (service.startedRelease !== undefined && same(service.startedRelease, unfinished) && !record.pendingRestarts.includes(name)) record.pendingRestarts.push(name);
  }
}

/** Committed with the config, before the flip, so an interrupted install is visible to the next one. */
function recordReleaseIntent(record: InstallRecord, link: ReleaseLinkPaths, previous: string | undefined): void {
  const saved = record.releaseLink ?? emptyLink();
  record.releaseLink = { ...saved, lastGood: saved.lastGood ?? previous ?? null, intended: link.release };
}

/** Points `current` at this install's release and confirms it reads back; a release already linked is left alone. */
async function flipToRelease(link: ReleaseLinkPaths, record: InstallRecord, previous: string | undefined, now: () => Date,
  print: (line: string) => void, fs?: ReleaseLinkFileSystem): Promise<void> {
  if (previous !== undefined && same(previous, link.release)) return;
  const flipped = await flipReleaseLink(link.releases, link.release, fs === undefined ? {} : { fs });
  flipped.warnings.forEach(print);
  if (!linkNames(link.releases, link.release, fs)) throw new ReleaseLinkError(`The release link does not read back as ${link.release}`);
  const saved = record.releaseLink ?? emptyLink();
  record.releaseLink = { ...saved, flips: [...saved.flips, { from: flipped.previous ?? null, to: link.release, at: now().toISOString() }] };
}

/** After readiness: this release is the last good one and no install is in progress. */
function finishReleaseLink(record: InstallRecord, link: ReleaseLinkPaths): void {
  const saved = record.releaseLink ?? emptyLink();
  const first = saved.flips[0];
  // The first link has no prior target, but a migrated host still needs its physical release for rollback.
  const flips = saved.flips.length === 1 && first?.from === null && same(first.to, link.release)
    && saved.lastGood !== null && !same(saved.lastGood, link.release) ? [{ ...first, from: saved.lastGood }] : saved.flips;
  record.releaseLink = { ...saved, lastGood: link.release, intended: null, flips };
}

/** The sidecar must serve the revision this release was built from; a mismatch means it is still the old process. */
export async function servedRevisionProblem(config: CairnConfig, link: ReleaseLinkPaths,
  served: (url: string) => Promise<string | undefined> = readServedRevision): Promise<string | undefined> {
  let expected: string;
  try { expected = readFileSync(win32.join(link.release, "apps", "web", "dist", SOURCE_REVISION_FILE_NAME), "utf8").trim(); }
  catch { return "This release has no web source revision"; }
  const actual = await served(`http://${config.sidecar.bindHost}:${config.sidecar.port}${SOURCE_REVISION_URL_PATH}`);
  return actual === expected ? undefined : `The sidecar serves ${actual ?? "nothing"}, not ${expected}`;
}

async function readServedRevision(url: string): Promise<string | undefined> {
  try {
    const reply = await fetch(url, { signal: AbortSignal.timeout(5_000) });
    return reply.status === 200 ? (await reply.text()).trim() : undefined;
  } catch { return undefined; }
}

type RestoreGuard = Parameters<import("@cairn/host-service").ServiceManager["replace"]>[3];

/**
 * One install's release link steps in order: reconcile before planning, intent with the config, flip before any
 * service, started releases as services apply, then finish or point the link back. Without a link every step does
 * nothing, so a real-path host takes the same path as before.
 */
export class LinkedInstall {
  private target: string | undefined;
  private back: (() => Promise<string | undefined>) | undefined;
  /** Services whose restored definition started through the link again, by the release it named then. */
  private readonly restarted = new Map<string, string>();
  private readonly fs: ReleaseLinkFileSystem | undefined;
  private rollbackCheck: ((release: string, applied: readonly string[]) => Promise<string | undefined>) | undefined;
  private readonly applied: string[] = [];
  private readonly link: ReleaseLinkPaths | undefined;
  private readonly record: InstallRecord;
  private readonly now: () => Date;
  private readonly persist: () => Promise<void>;
  private readonly print: (line: string) => void;

  private readonly progress: ProgressContext;
  private readonly clock: AdmissionClock;
  private readonly holdPrune: boolean;
  private readonly oldestStart: () => Promise<RetentionInputs["oldestLiveStart"]>;
  /** The record's release root and last good release before this install changed them. */
  private readonly previousReleases: readonly string[];

  /** Record dates come from the wall clock; the install's clock and progress line cover each wait. */
  constructor(link: ReleaseLinkPaths | undefined, record: InstallRecord, persist: () => Promise<void>, install: Readonly<{
    clock?: AdmissionClock | undefined; print: ((line: string) => void) | undefined; progress?: ProgressContext["progress"]; phases?: ProgressContext["phases"];
    /** When the oldest process in any recorded task started; without it the prune keeps every release. */
    oldestStart?: (() => Promise<RetentionInputs["oldestLiveStart"]>) | undefined;
    fs?: ReleaseLinkFileSystem;
    /** Held for an update: the prune waits, so the candidate release stays whole for the canary. */
    updateHold?: boolean;
  }>) {
    this.fs = install.fs;
    this.holdPrune = install.updateHold === true;
    this.link = link;
    this.record = record;
    this.persist = persist;
    this.clock = install.clock ?? admissionClock;
    this.now = () => new Date();
    this.print = install.print ?? (() => undefined);
    this.oldestStart = install.oldestStart ?? (() => Promise.resolve({ kind: "unknown" }));
    // The link path itself names whatever `current` targets, which the rollback target already keeps.
    this.previousReleases = [record.releaseRoot, record.releaseLink?.lastGood].filter((release): release is string =>
      typeof release === "string" && (link === undefined || !same(release, link.current)));
    this.progress = { ...(install.progress === undefined ? {} : { progress: install.progress }), ...(install.phases === undefined ? {} : { phases: install.phases }) };
  }

  /** A refusal message when the link cannot be reconciled; nothing has been written by then. */
  async reconcile(checkOnly = false): Promise<string | undefined> {
    if (this.link === undefined) return undefined;
    try { this.target = await reconcileReleaseLink(this.link, this.record, this.now, checkOnly, this.fs); }
    catch (error) {
      if (error instanceof ReleaseLinkError) return error.message;
      throw error;
    }
    markUnfinishedReleaseServices(this.record);
    return undefined;
  }

  /**
   * Sets the record's release root. The first time it becomes the link, the real release folder it named before is
   * what the host ran by real path; with no last good release recorded, it becomes that release, so a prune keeps it.
   * Both stages save the root here, so a configuration-only run and a failed first linked install still carry it.
   */
  setReleaseRoot(root: string): void {
    const previous = this.record.releaseRoot;
    this.record.releaseRoot = root;
    const link = this.link;
    if (link === undefined || previous === undefined || !same(root, link.current)) return;
    if (!canonicalStartedRelease(previous) || !/^[A-Za-z]:\\/u.test(previous) || !same(win32.dirname(previous), link.releases)) return;
    const saved = this.record.releaseLink ?? emptyLink();
    if (saved.lastGood === null) this.record.releaseLink = { ...saved, lastGood: previous };
  }

  /** The configuration stage never flips, so only the services stage records an intent. */
  intend(stage: "configuration" | "services"): void {
    if (this.link !== undefined && stage === "services") recordReleaseIntent(this.record, this.link, this.target);
  }

  async flip(): Promise<void> {
    if (this.link === undefined) return;
    // Armed first: a failed read-back or record write leaves the link moved.
    if (this.target !== undefined && !same(this.target, this.link.release)) {
      const fs = this.fs;
      this.back = releaseFlipBack({ releases: this.link.releases, previous: this.target, record: this.record, now: this.now, applied: () => this.applied, persist: this.persist,
        ...(fs === undefined ? {} : { flip: (releases: string, release: string) => flipReleaseLink(releases, release, { fs }), read: (releases: string) => readReleaseLink(releases, fs) }) });
    }
    await flipToRelease(this.link, this.record, this.target, this.now, this.print, this.fs);
    await this.persist();
  }

  /**
   * `checks` receives the release a restored definition naming the link will launch: the flip-back target, or the
   * release the link stays on. A refused check disarms the flip-back, so the link never moves onto a rejected release.
   * `rollbackCheck` vets the flip-back target before the link moves, whether a restore points it back or a
   * failure does with no restored definition. A refusal disarms the flip-back.
   */
  restoreGuards(checks: (linkTarget: string | undefined) => (plan: ServicePlan) => RestoreGuard,
    rollbackCheck: (release: string, applied: readonly string[]) => Promise<string | undefined>, localToWeb = false): (plan: ServicePlan) => RestoreGuard {
    this.rollbackCheck = rollbackCheck;
    const rollback = checks(this.link === undefined ? undefined : this.target ?? this.link.release);
    const checked = (plan: ServicePlan): RestoreGuard => {
      const guard = rollback(plan);
      return guard === undefined ? undefined : async (previous) => {
        const refusal = await guard(previous);
        if (refusal !== undefined) this.back = undefined;
        return refusal;
      };
    };
    const guards = restoreGuardsWithFlipBack(checked, this.back === undefined ? undefined : async () => {
      const blocked = this.back === undefined || this.target === undefined ? undefined : await this.rollbackCheck?.(this.target, this.applied);
      if (blocked !== undefined) {
        this.back = undefined;
        return blocked;
      }
      return this.back?.();
    });
    return (plan) => {
      if (localToWeb && isNotificationService(plan.spec)) return checked(plan);
      const guard = guards(plan);
      const link = this.link;
      // A plan with no check of its own still restarts through the link, on a rerun of the same release too.
      return link === undefined || plan.operation === "skip" ? guard : async (previous) => {
        const refusal = await guard?.(previous);
        const target = this.target;
        if (refusal === undefined && target !== undefined && this.wentBack(link, target)
          && runsFromLink(previous, plan.spec.target.kind, link.current)) this.restarted.set(serviceName(plan.spec.target), target);
        return refusal;
      };
    };
  }

  /** Neither a restore nor a failed install may throw here, so an unreadable link counts as not gone back. */
  private wentBack(link: ReleaseLinkPaths, target: string): boolean {
    try { return linkNames(link.releases, target, this.fs); }
    catch (error) {
      this.print(unreadableLink(error));
      return false;
    }
  }

  /** Why a ready install cannot count its release as the one `current` names; undefined when it can. */
  private movedOff(link: ReleaseLinkPaths): string | undefined {
    try { return linkNames(link.releases, link.release, this.fs) ? undefined : "The release link went back during the install"; }
    catch (error) { return unreadableLink(error); }
  }

  /** The plan as applied: a service run from the link records this release the moment it starts. */
  readonly planned = (plan: ServicePlan): ServicePlan =>
    this.link !== undefined && plan.spec.releaseLink !== undefined
      ? { ...plan, startedRelease: this.link.release, restartedRelease: () => this.restarted.get(serviceName(plan.spec.target)) } : plan;

  readonly started = (plan: ServicePlan): void => { this.applied.push(serviceName(plan.spec.target)); };

  /**
   * After readiness: a ready install still needs the sidecar to serve this release before the release counts as the
   * last good one, and an install that ends refused points the link back.
   */
  async settle<Outcome extends Readonly<{ status: string }>>(readiness: Outcome, served: (link: ReleaseLinkPaths) => Promise<string | undefined>,
    refused: (reason: string) => Outcome): Promise<Outcome> {
    let outcome = readiness;
    // A restore may have pointed the link back, so this release is not what `current` names.
    const moved = outcome.status === "written" && this.link !== undefined ? this.movedOff(this.link) : undefined;
    if (moved !== undefined) outcome = refused(moved);
    if (outcome.status === "written" && this.link !== undefined) {
      const link = this.link;
      const problem = await installWait(this.progress, "checking the served release", this.clock, () => served(link), (found) => found === undefined);
      if (problem === undefined) {
        const unfinished = this.record.releaseLink ?? emptyLink();
        finishReleaseLink(this.record, link);
        try { await this.persist(); }
        // The flip-back saves this record next, and must not carry a release that never settled.
        catch (error) { this.record.releaseLink = unfinished; throw error; }
        // This release is now the last good one; a later throw must not point the link back.
        this.back = undefined;
      } else outcome = refused(problem);
    }
    if (outcome.status !== "written") await this.failed();
    return outcome;
  }

  /**
   * After the launcher names this release: removes release folders nothing may still run, then trims the flip history
   * to what the next prune needs. It reads the record as saved, launcher pin included. Call it only after a written
   * install, which in link mode means settle finished this release. A prune never fails the install: an uncertain
   * reference keeps every release, and any error prints as a warning.
   */
  async prune(saved: Readonly<{ read: () => Promise<InstallRecord | undefined>; write: (record: InstallRecord) => Promise<void> }>, options?: Readonly<{
    oldestStart: () => Promise<RetentionInputs["oldestLiveStart"]>; rollbackTarget?: string;
  }>): Promise<void> {
    if (this.holdPrune) { this.print("Kept old releases: the sidecar is held for an update"); return; }
    if (this.link === undefined) return;
    const link = this.link;
    try {
      const record = await saved.read();
      if (record === undefined) { this.print("Kept old releases: the install record could not be read"); return; }
      // A record file that vanished reads back empty; writing it would drop everything the install recorded.
      if (record.releaseLink === undefined) { this.print("Kept old releases: the install record names no release link"); return; }
      const reading = readReleaseLink(link.releases, this.fs);
      const recorded = record.releaseLink ?? emptyLink();
      const oldest = await (options?.oldestStart ?? this.oldestStart)();
      const decision = releasesToKeep(link.releases, {
        linkTarget: reading.kind === "link" ? reading.target : undefined,
        rollbackTarget: { read: "ok", value: options?.rollbackTarget ?? this.target ?? null },
        launcherPin: { read: "ok", value: recorded.launcherPin },
        startedReleases: { read: "ok", value: Object.values(record.services).flatMap((service) => service.startedRelease ?? []) },
        previousReleases: { read: "ok", value: this.previousReleases },
        flipHistory: recorded.flips,
        oldestLiveStart: oldest,
      });
      pruneReleases(link.releases, decision, this.fs).warnings.forEach(this.print);
      if (decision.kind === "uncertain") return;
      await saved.write({ ...record, releaseLink: { ...recorded, flips: [...trimFlipHistory(recorded.flips, oldest)] } });
    } catch (error) { this.print(`Kept old releases: ${error instanceof Error ? error.message : String(error)}`); }
  }

  /**
   * Points the link back after any failure past the flip, once the target passes the same rollback check a restore
   * runs; a refusal leaves the link and `intended` on this release. Refusals print because the install already failed.
   */
  async failed(): Promise<void> {
    if (this.back === undefined || this.link === undefined || this.target === undefined) return;
    // A flip that moved nothing, or a restore that already went back, leaves no link to move.
    if (this.wentBack(this.link, this.target)) return;
    const blocked = await this.rollbackCheck?.(this.target, this.applied);
    if (blocked !== undefined) this.back = undefined;
    const refusal = blocked ?? await this.back?.();
    if (refusal !== undefined) this.print(refusal);
  }
}
