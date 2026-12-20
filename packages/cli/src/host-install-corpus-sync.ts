import { join } from "node:path";
import { packagedTaskHost, parseWindowsTaskName, serviceName, type ServiceManager } from "@cairn/host-service";
import type { CairnConfig } from "@cairn/contract/config";
import type { HostPaths } from "./host-install-config.ts";
import type { InstallRecord } from "./host-install-record.ts";
import type { HostInstallContext } from "./install-types.ts";
import { admissionClock } from "./admission-probe.ts";
import { installWait } from "./install-progress.ts";
import { createCorpusSyncWindowsServiceManager, isRetiredCorpusSyncTarget, printHostCleanup, releaseStoppedRunIndexLock, resolveCorpusSyncPaths, windowsLauncherPath } from "./uninstall-legacy-corpus.ts";
import { ownedDefinitions, qualifyDefinitions } from "./uninstall-services.ts";
import { loginRoots, transcriptHomes } from "./uninstall-plan.ts";
import { qualifyFile, qualifyPath } from "./uninstall-files.ts";
import { applyState } from "./uninstall-state.ts";

export async function retireHostCorpusSync(record: InstallRecord, paths: HostPaths, context: HostInstallContext,
  hostManager: ServiceManager, config: CairnConfig): Promise<void> {
  const saved = record.corpusSyncService;
  if (saved === undefined || saved.adopted || !isRetiredCorpusSyncTarget(saved.target, context.platform)) return;
  const { target } = saved;
  const name = serviceName(target);
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/u.test(name)) return;
  const parsed = target.kind === "windows-task" ? parseWindowsTaskName(name) : undefined;
  if (parsed !== undefined && typeof parsed !== "string") return;
  const manager = target.kind !== "windows-task" ? hostManager : context.host?.manager ?? createCorpusSyncWindowsServiceManager(context.environment,
    context.runTool === undefined ? {} : { runTool: context.runTool, ...(process.platform === "win32" && process.arch === "x64" ? { taskHost: packagedTaskHost() } : {}) });
  const actual = await manager.inspect(target);
  if (actual.status === "absent") return;
  const print = context.print ?? (() => undefined);
  const definitions = ownedDefinitions(saved, parsed, actual);
  if (definitions === undefined) {
    const reason = actual.status === "unreadable" && actual.definitionMismatch === undefined ? "unreadable status" : "ownership mismatch";
    print(`Retired corpus sync removal refused: ${reason}.`);
    return;
  }
  const { protectedRoots } = loginRoots(context.environment, paths);
  const authoringRoot = config.corpus?.authoringRoot;
  protectedRoots.push(paths.corpusHome, context.repositoryRoot, ...transcriptHomes(config), ...(authoringRoot === undefined ? [] : [authoringRoot]));
  const launcher = parsed === undefined ? "" : windowsLauncherPath({ environment: context.environment, record }, parsed, "", target);
  await installWait(context, "removing retired corpus sync", context.clock ?? admissionClock, async endLine => {
    await qualifyDefinitions(name, saved, join(paths.home, "Library", "LaunchAgents"), launcher, protectedRoots, parsed);
    const removed = await manager.remove(target, definitions);
    if (target.kind === "launchd" && removed.outcome === "failed" && (removed.step === "status" || removed.step === "ownership")) {
      endLine();
      print(`Retired corpus sync removal refused: ${removed.step === "status" ? "unreadable status" : "ownership mismatch"}.`);
      return;
    }
    if (removed.outcome !== "removed" || (await manager.inspect(target)).status !== "absent") {
      throw new Error(`Retired corpus sync removal unconfirmed: ${name}`);
    }
    endLine();
    print(`Removed retired corpus sync job ${name}.`);
    printHostCleanup(removed.hostCleanup, print);
    // Uninstall still needs the saved definition to reject a task that reuses this name.
    await removeRetiredSyncState(context.environment, protectedRoots, print);
  });
}

async function removeRetiredSyncState(environment: NodeJS.ProcessEnv, protectedRoots: string[], print: (line: string) => void): Promise<void> {
  const { stateDirectory, ...saved } = resolveCorpusSyncPaths(environment);
  const services = join(stateDirectory, "services");
  await qualifyPath(stateDirectory, protectedRoots);
  const released = await releaseStoppedRunIndexLock({ runLockPath: saved.runLockPath, transitionPath: saved.transitionPath });
  if (released !== undefined) {
    print(released);
    // Keep the transition record if the old checkout still needs it to release an index lock.
    if (!released.startsWith("Released ")) return;
  }
  const initLockPath = join(stateDirectory, "init-lock.db");
  const databases = [saved.runLockPath, saved.supervisorGuardPath, initLockPath];
  const files = [...Object.values(saved), join(stateDirectory, "run.log"), initLockPath,
    ...databases.flatMap(path => [`${path}-wal`, `${path}-shm`, `${path}-journal`])];
  for (const path of files) await qualifyFile(path, protectedRoots);
  await qualifyPath(services, protectedRoots);
  await applyState([...files, services, stateDirectory], protectedRoots, print, [services, stateDirectory]);
}
