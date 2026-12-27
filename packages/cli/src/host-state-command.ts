import { lstatSync, realpathSync } from "node:fs";
import { homedir, hostname } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, resolveDispatchRosterPath, resolveFleetStatePath, resolveModelSettingsPaths, type CairnConfig } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { installedAdmissionDirectory } from "@cairn/critic-harness";
import { readTaskXml } from "@cairn/host-service";
import { resolveReviewStorePath } from "@cairn/review-store";
import { admissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { saveHostState, type HostStatePaths, type HostSystem } from "./host-state.ts";
import { installWait, type InstallProgress } from "./install-progress.ts";
import { readReleaseLink, releaseLinkMode, releaseLinkStopped } from "./release-link.ts";
import type { Output } from "./tracked-work-rollback.ts";
import { bootstrapPaths } from "./uninstall-layout.ts";
import { windowsUserEnvironment } from "./windows-user-environment.ts";

export const HOST_STATE_USAGE = "  cairn host-state save <new absolute folder>";

type Context = Output & Readonly<{ environment: NodeJS.ProcessEnv; platform: NodeJS.Platform; repositoryRoot: string; progress?: InstallProgress }>;

export async function runHostStateCommand(args: readonly string[], context: Context): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    const [action, folder] = args;
    if (args.length !== 2 || folder === undefined || action !== "save") {
      context.warn(HOST_STATE_USAGE);
      return exitCode = 64;
    }
    const config = await loadConfig({ environment: context.environment });
    const host = { system: windowsSystem(context), output: context, machine: { nodeId: config.daemon.nodeId, computer: hostname() }, paths: hostStatePaths(config, context) };
    return exitCode = await installWait(context, "saving the host's state", admissionClock, () => saveHostState(host, folder));
  } catch (error) {
    context.warn(error instanceof Error ? error.message : String(error));
    return exitCode;
  } finally { await emitCommandRun("host-state-command.ts", started, exitCode, context.environment); }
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

function windowsSystem({ environment, platform, repositoryRoot }: Context): HostSystem | undefined {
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
    variable: windowsUserEnvironment,
    readRelease() {
      const link = releases === undefined ? { kind: "missing" as const } : readReleaseLink(releases);
      if (link.kind === "broken" || link.kind === "not-link") throw new Error("The link to the current release cannot be read.");
      if (link.kind === "missing" && releases !== undefined && releaseLinkStopped(releases)) throw new Error("A switch to another release stopped halfway. Run the update or the install again first.");
      return link.kind === "link" ? link.target : undefined;
    },
  };
}
