import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, resolveConfigFilePath, resolveDispatchRosterPath, resolveFleetStatePath, resolveModelSettingsPaths, type CairnConfig } from "@cairn/contract/config";
import { resolveHostInstallPaths, resolveInstallLockPath } from "@cairn/contract/install-config";
import { HOST_STATE_RESTORE_READY, HOST_STATE_RESTORE_WAIT_EXIT_CODE } from "@cairn/contract/config-values";
import { HOST_STATE } from "@cairn/contract/host-state-list";
import { readInstallMoveRefusal } from "@cairn/contract/program-run";
import { installedAdmissionDirectory } from "@cairn/critic-harness";
import { describeLockRefusal, protectInstallLock, putTaskXml, readTaskJobProcesses, readTaskXml, tryTakeRunLock, type RunLock } from "@cairn/host-service";
import { resolveReviewStorePath } from "@cairn/review-store";
import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { hostStateFiles, restoreHostState, saveHostState, type HostStatePaths, type HostSystem } from "./host-state.ts";
import { installWait, type InstallProgress } from "./install-progress.ts";
import { configFile, registeredEntry, switchedOff } from "./mcp-registration-record.ts";
import { setupAgents } from "./setup-agent-types.ts";
import { flipReleaseLink, readReleaseLink, releaseLinkMode, releaseLinkStopped, requireReleaseLinkTarget } from "./release-link.ts";
import type { Output } from "./tracked-work-rollback.ts";
import { bootstrapPaths } from "./uninstall-layout.ts";
import { windowsUserEnvironment } from "./windows-user-environment.ts";

export const HOST_STATE_USAGE = [
  "  cairn host-state save <new absolute folder> [--for-update]",
  "  cairn host-state restore <saved folder> [--replace-changed] [--from-update-hold]",
  "  --replace-changed: also puts back what was changed since the save, or since a restore stopped, and keeps each changed file beside the saved one.",
  "  --from-update-hold: after a held update that opened its stores, also puts back what changed since the save on a first restore, and keeps each changed file beside the saved one.",
].join("\n");

type Context = Output & Readonly<{ environment: NodeJS.ProcessEnv; platform: NodeJS.Platform; repositoryRoot: string; progress?: InstallProgress }>;

export async function runHostStateCommand(args: readonly string[], context: Context): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  let restoreLock: RunLock | undefined;
  try {
    const [action, folder, ...option] = args;
    const replaceChanged = action === "restore" && option.includes("--replace-changed");
    const fromUpdateHold = action === "restore" && option.includes("--from-update-hold");
    const forUpdate = action === "save" && option.length === 1 && option[0] === "--for-update";
    const checkRestore = action === "check-restore" && context.platform === "win32";
    if (folder === undefined || !hostStateOptions(action, option) || !hostStateAction(action, checkRestore)) {
      context.warn(hostStateUsage(context.platform));
      return exitCode = 64;
    }
    if (context.platform === "win32" && action !== "save") {
      const path = resolveInstallLockPath(context.environment);
      const attempt = await tryTakeRunLock(path, "Windows host-state restore");
      if (attempt.kind !== "held") {
        context.warn(`Cannot lock the Windows host-state restore: ${describeLockRefusal(attempt)}`);
        return exitCode = attempt.kind === "busy" ? HOST_STATE_RESTORE_WAIT_EXIT_CODE : 1;
      }
      restoreLock = attempt.lock;
      await protectInstallLock(path);
      const moving = await readInstallMoveRefusal(context.environment, { throwIfUnreadable: true });
      if (moving !== undefined) {
        context.warn(moving);
        return exitCode = HOST_STATE_RESTORE_WAIT_EXIT_CODE;
      }
    }
    if (action === "check-restore") {
      context.print(HOST_STATE_RESTORE_READY);
      return exitCode = 0;
    }
    const host = { system: windowsSystem(context, action), output: context, program: `${context.platform === "win32" ? "& " : ""}"${process.execPath}" "${process.argv[1] ?? "cairn"}"` };
    const computer = hostname();
    if (action === "restore") {
      const machine = { nodeId: liveNodeId(context), computer };
      return exitCode = await installWait(context, "putting the host's state back", admissionClock, () => restoreHostState({ ...host, machine }, folder, replaceChanged, fromUpdateHold));
    }
    const config = await loadConfig({ environment: context.environment });
    const saving = { ...host, machine: { nodeId: config.daemon.nodeId, computer }, paths: hostStatePaths(config, context), forUpdate };
    return exitCode = await installWait(context, "saving the host's state", admissionClock, () => saveHostState(saving, folder));
  } catch (error) {
    context.warn(error instanceof Error ? error.message : String(error));
    return exitCode;
  } finally {
    try { restoreLock?.release(); }
    finally { await emitCommandRun("host-state-command.ts", started, exitCode, context.environment); }
  }
}

function hostStateUsage(platform: NodeJS.Platform): string {
  return platform === "win32" ? `${HOST_STATE_USAGE}\n  cairn host-state check-restore <saved folder>` : HOST_STATE_USAGE;
}

function hostStateOptions(action: string | undefined, option: readonly string[]): boolean {
  if (action === "restore") return option.every((flag) => flag === "--replace-changed" || flag === "--from-update-hold") && new Set(option).size === option.length;
  if (action === "save") return option.length === 0 || option.length === 1 && option[0] === "--for-update";
  return option.length === 0;
}

function hostStateAction(action: string | undefined, checkRestore: boolean): action is "save" | "restore" | "check-restore" {
  return action === "save" || action === "restore" || checkRestore;
}

/** The failed update may have left a config that cannot be read. Its text can hold keys, so only the kind of error is said. */
function liveNodeId({ environment, warn }: Context): string | undefined {
  try { return (JSON.parse(readFileSync(resolveConfigFilePath(environment), "utf8")) as { daemon?: { nodeId?: string } }).daemon?.nodeId; }
  catch (error) {
    warn(`The config cannot be read (${(error as Error).name}). The computer's name is checked instead.`);
    return undefined;
  }
}

/** The deploy runner is installed separately and loads this list from the unpacked release. */
export async function rehearsalStores(configPath: string) {
  const config = await loadConfig({ configPath });
  // Ask output can hold raw credentials. A new SQLite store needs an explicit decision here.
  const allowed = new Set([
    "tracked-work", "operator-asks", "operator-rulings", "app-surface", "reset-news", "design-decision-notices",
    "director-inbox", "workflow-changes", "pull-request-agents", "lane-attempts", "sender-identity", "agent-messages",
    "session-tickets", "readiness-starts", "readiness", "lifted-stops", "pinned-sizes", "turn-completions", "terminals",
    "webhooks", "start-attempts", "lane-copies", "corpus-operations", "notifications", "review-places", "review-history",
  ]);
  return hostStateFiles(hostStatePaths(config, { environment: process.env, platform: process.platform }),
    HOST_STATE.filter(entry => allowed.has(entry.name) && entry.kind === "sqlite" && entry.keys !== true));
}

function hostStatePaths(config: CairnConfig, { environment, platform }: Pick<Context, "environment" | "platform">): HostStatePaths {
  const paths = resolveHostInstallPaths(environment, "");
  const home = environment.HOME ?? homedir();
  const bootstrap = bootstrapPaths(environment, platform, home);
  if (bootstrap === undefined) throw new Error("LOCALAPPDATA is not set, so Cairn's tools folder is unknown.");
  if (config.notifications?.kind === "invalid") throw new Error("The notification settings are invalid, so their folder is unknown.");
  const roster = resolveDispatchRosterPath(config.fleet.dispatchRosterPath, environment);
  return {
    fleetStatePath: resolveFleetStatePath(config.sidecar.fleet?.statePath, environment),
    roots: {
      state: dirname(paths.recordPath), config: dirname(paths.configPath), publisher: dirname(paths.publisherConfigPath), herdr: paths.herdr,
      account: dirname(installedAdmissionDirectory(home)), roster, besideRoster: dirname(roster), models: resolveModelSettingsPaths(undefined, environment).installedPath,
      history: config.reviewHistory?.databasePath ?? resolveReviewStorePath(environment, home),
      ...(config.connector === undefined ? {} : { connector: config.connector.paths.stateRoot }),
      ...(config.notifications === undefined ? {} : { notify: config.notifications.config.stateDirectory }),
      launcher: bootstrap.root, commands: bootstrap.bin,
    },
  };
}

export async function registeredAgents(environment: NodeJS.ProcessEnv): ReturnType<HostSystem["registeredAgents"]> {
  const found: string[] = [], unread: { agent: string; reason: string }[] = [];
  for (const agent of setupAgents) {
    try {
      const entry = await registeredEntry(agent, configFile(agent, environment, environment.USERPROFILE ?? homedir()));
      if (entry !== undefined && !switchedOff(agent, entry)) found.push(agent);
    } catch (error) { unread.push({ agent, reason: (error as Error).name }); }
  }
  return { found, unread };
}

function windowsSystem({ environment, platform, repositoryRoot, warn }: Context, action: "save" | "restore"): HostSystem | undefined {
  if (platform !== "win32") return undefined;
  const mode = releaseLinkMode({ platform, role: "host", ownRoot: repositoryRoot, localAppData: environment.LOCALAPPDATA });
  if (mode.kind === "refused") throw new Error(mode.reason);
  // The link names the host's release, also when this cairn runs from another folder.
  const folder = join(environment.LOCALAPPDATA ?? "", "Cairn", "tools", "releases");
  const releases = lstatSync(folder, { throwIfNoEntry: false }) === undefined ? undefined : realpathSync.native(folder);
  return {
    async readTasks(names) {
      const reading = await readTaskXml(names);
      if ("step" in reading) throw new Error(`${reading.step}: ${reading.message}`);
      return reading.tasks;
    },
    async putTasks(tasks, gone, off) {
      const failure = await putTaskXml(tasks, gone, off);
      if (failure !== undefined) throw new Error(`${failure.step}: ${failure.message}`);
    },
    async running(names) {
      const readings = await Promise.all(names.map(async (name) => ({ name, reading: await readTaskJobProcesses(name) })));
      const failed = readings.flatMap(({ reading }) => "failure" in reading ? [reading.failure] : [])[0];
      if (failed !== undefined) throw new Error(`${failed.step}: ${failed.message}`);
      return readings.filter(({ reading }) => "job" in reading && reading.job === "present").map(({ name }) => name);
    },
    variable: windowsUserEnvironment,
    readRelease() {
      const link = releases === undefined ? { kind: "missing" as const } : readReleaseLink(releases);
      if (link.kind === "broken" || link.kind === "not-link") throw new Error("The link to the current release cannot be read.");
      // The way back is what repairs such a switch.
      if (action === "save" && link.kind === "missing" && releases !== undefined && releaseLinkStopped(releases)) throw new Error("A switch to another release stopped halfway. Run the update or the install again first.");
      return link.kind === "link" ? link.target : undefined;
    },
    releaseProblem(release) {
      if (releases === undefined) return "There is no releases folder.";
      try { requireReleaseLinkTarget(releases, release); return undefined; } catch (error) { return (error as Error).message; }
    },
    registeredAgents: () => registeredAgents(environment),
    async switchRelease(release) { if (releases !== undefined) (await flipReleaseLink(releases, release)).warnings.forEach(warn); },
  };
}
