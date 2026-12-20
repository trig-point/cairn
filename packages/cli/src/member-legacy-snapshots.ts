import { join } from "node:path";
import { parseExistingConfig } from "@cairn/contract/config";
import { MEMBER_INSTALL_SERVICE_PREFIX, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { parseCorpusConfig } from "@cairn/corpus-core/corpus-write-guard";
import { serviceName, type ServiceManager, type ServiceTarget } from "@cairn/host-service";
import { describeLockRefusal, tryTakeRunLock } from "./backup/run-lock.ts";
import { readInstallRecord } from "./host-install-record.ts";
import type { MemberInstallRecord } from "./install-shared-types.ts";
import { MEMBER_SNAPSHOT_SERVICE, definitionsMatch, memberServiceTarget, removePreviousMemberServices } from "./member-install-services.ts";
import { readOptionalText } from "./optional-text.ts";
import { SetupStepFailed, type SetupCheck } from "./setup-types.ts";
import { cacheKind, checkArtifactKind, entryAt, isGitCheckout, qualifyCache, qualifyPath, removeArtifact } from "./uninstall-files.ts";
import { LEGACY_SNAPSHOT_PRODUCER_LABEL } from "./uninstall-legacy-corpus.ts";
import { loginRoots, refuseCorpusOverlap, transcriptHomes } from "./uninstall-plan.ts";
import { keptLine, removalGuard } from "./uninstall-state.ts";
import type { UninstallEnvironment } from "./uninstall-layout.ts";

export type LegacySnapshotContext = Readonly<{ environment: UninstallEnvironment; platform: NodeJS.Platform; manager: ServiceManager; servicePrefix?: string }>;
type CleanPlan = Readonly<{ kind: "clean"; root: string; cache: string[]; protectedRoots: string[]; record: MemberInstallRecord; job: string | undefined; present: boolean; repo: string | undefined }>;
type Plan = Readonly<{ kind: "named"; line?: string }> | CleanPlan;

/** The registered old snapshot job: owned only when this install recorded it, did not adopt it and its definition still matches. */
async function oldSnapshotJob(context: LegacySnapshotContext, record: MemberInstallRecord): Promise<Readonly<{ owned?: string; foreign?: string }> | undefined> {
  const target = memberServiceTarget({ platform: context.platform, servicePrefix: context.servicePrefix ?? MEMBER_INSTALL_SERVICE_PREFIX }, MEMBER_SNAPSHOT_SERVICE);
  const saved = record.services[serviceName(target)];
  let job: Readonly<{ owned?: string; foreign?: string }> | undefined;
  for (const candidate of [target, ...context.platform === "darwin" ? [{ kind: "launchd", label: LEGACY_SNAPSHOT_PRODUCER_LABEL } as ServiceTarget] : []]) {
    const live = await context.manager.inspect(candidate);
    if (live.status === "unreadable") throw new Error(`old snapshot job ${serviceName(candidate)} is unreadable: ${live.message}`);
    if (live.status === "absent") continue;
    const owned = candidate === target && saved !== undefined && !saved.adopted && saved.recorded !== null && definitionsMatch(saved.recorded, live.definitions);
    if (!owned) return { foreign: serviceName(candidate) };
    job = { owned: serviceName(target) };
  }
  return job;
}

/**
 * Plans the member cleanup from what uninstall already trusts: its state-file and cache guards, its authoring and login
 * roots plus the member config's authoring root, and its overlap refusal. A job this install did not record stops it.
 */
async function planLegacySnapshots(context: LegacySnapshotContext): Promise<Plan> {
  const paths = resolveHostInstallPaths(context.environment, "");
  const { protectedRoots } = loginRoots(context.environment, paths);
  for (const path of [paths.configPath, paths.recordPath, paths.publisherConfigPath, paths.lockPath]) await qualifyPath(path, protectedRoots);
  const problems: string[] = [];
  const record = await readInstallRecord(paths.recordPath, problems) as MemberInstallRecord;
  if (problems.length > 0) throw new Error(problems[0]);
  const job = await oldSnapshotJob(context, record);
  if (job?.foreign !== undefined) return { kind: "named", line: `Left ${paths.corpusHome}: old snapshot job ${job.foreign} is not this install's.` };
  const config = await readOptionalText(paths.configPath).then((text) => text === undefined ? undefined : parseExistingConfig(text, paths.configPath));
  const publisherText = await readOptionalText(paths.publisherConfigPath);
  const publisher = publisherText === undefined ? null : parseCorpusConfig(publisherText);
  if (publisherText !== undefined && publisher === null) throw new Error(`invalid publisher config ${paths.publisherConfigPath}`);
  if (publisher !== null) protectedRoots.push(publisher.canonical.authoringRoot);
  protectedRoots.push(...transcriptHomes(config), ...config?.corpus?.authoringRoot === undefined ? [] : [config.corpus.authoringRoot]);
  const root = paths.corpusHome;
  for (const corpusRoot of [root, config?.paths.corpusRoot ?? root]) refuseCorpusOverlap(protectedRoots, corpusRoot, publisher?.corpusHome ?? root);
  await qualifyPath(root, protectedRoots);
  if (job === undefined && await entryAt(root) === undefined) return { kind: "named" };
  const cache = ["snapshots", "leases", "current", "current.json"].map((name) => join(root, name));
  const present = (await Promise.all(cache.map(entryAt))).some((entry) => entry !== undefined);
  const repo = join(root, "repo");
  const kept = await entryAt(repo) === undefined ? undefined : keptLine({ path: repo, reason: await isGitCheckout(repo) ? "Git checkout" : "old snapshot clone", removable: true }, context.platform);
  return { kind: "clean", root, cache, protectedRoots, record, job: job?.owned, present, repo: kept };
}

/** Uninstall's checks on every cache entry, before any change; the returned per-path check runs again just before each removal. */
async function guardCache(plan: CleanPlan): Promise<(path: string) => Promise<void>> {
  await qualifyCache(plan.cache, plan.root, plan.protectedRoots);
  const check = await removalGuard(plan.protectedRoots);
  for (const path of plan.cache) { await checkArtifactKind(path, cacheKind(plan.root, path)); await check(path); }
  return check;
}

/** The step's check: a refusal is conflicting with the guard's message; anything this run will not remove is named once. */
export async function checkLegacySnapshots(context: LegacySnapshotContext, print: (line: string) => void): Promise<SetupCheck> {
  let plan: Plan;
  try { plan = await planLegacySnapshots(context); }
  catch (error) { return { state: "conflicting", reason: left(error).message }; }
  if (plan.kind === "named") { if (plan.line !== undefined) print(plan.line); return { state: "done-and-ours" }; }
  if (plan.repo !== undefined) print(plan.repo);
  return plan.job !== undefined || plan.present ? { state: "absent" } : { state: "done-and-ours" };
}

/** Removes the owned old job, then each cache entry; it removes only from the plan made once the install lock is held. */
export async function removeLegacySnapshots(context: LegacySnapshotContext, signal: AbortSignal, print: (line: string) => void): Promise<void> {
  const paths = resolveHostInstallPaths(context.environment, "");
  // Taking the lock can create its file, so a refusal or a run with nothing to remove returns or throws before it.
  try {
    const before = await planLegacySnapshots(context);
    if (before.kind === "named" || before.job === undefined && !before.present) return;
    await guardCache(before);
  } catch (error) { throw left(error); }
  signal.throwIfAborted();
  const lock = await tryTakeRunLock(paths.lockPath, "clean up legacy member snapshots");
  if (lock.kind !== "held") throw new SetupStepFailed(lock.kind === "busy" ? "Old snapshot folders left: the install lock is held; rerun setup." : `Old snapshot folders left: ${describeLockRefusal(lock)}.`);
  try {
    const plan = await planLegacySnapshots(context);
    if (plan.kind === "named") return;
    const check = await guardCache(plan);
    signal.throwIfAborted();
    if (plan.job !== undefined) {
      const { record } = plan;
      // A copy: the record entry stays, and the next install still treats the name as retained.
      await removePreviousMemberServices(context.manager, { ...record, services: { ...record.services }, pendingRestarts: [...record.pendingRestarts],
        memberApplication: { configDigest: record.memberApplication?.configDigest ?? "", pending: record.memberApplication?.pending ?? false, pendingCleanup: [plan.job] } });
      print(`Removed service ${plan.job}.`);
    }
    for (const path of plan.cache) {
      signal.throwIfAborted();
      await check(path);
      await removeArtifact(path, (line) => { if (line === `Removed ${path}.`) print(line); }, cacheKind(plan.root, path));
    }
  } catch (error) { throw signal.aborted ? error : left(error); }
  finally { lock.lock.release(); }
}

function left(error: unknown): Error {
  return error instanceof SetupStepFailed ? error : new SetupStepFailed(`Old snapshot folders left: ${(error instanceof Error ? error.message : String(error)).replace(/\.$/u, "")}.`);
}
