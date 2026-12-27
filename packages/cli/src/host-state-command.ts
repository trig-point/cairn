import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { loadConfig, resolveFleetStatePath, type CairnConfig } from "@cairn/contract/config";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { putTaskXml, readTaskXml } from "@cairn/host-service";
import { resolveReviewStorePath } from "@cairn/review-store";
import { emitCommandRun } from "./command-telemetry.ts";
import { restoreHostState, saveHostState, type HostStatePaths, type HostSystem } from "./host-state.ts";
import { flipReleaseLink, readReleaseLink } from "./release-link.ts";
import type { Output } from "./tracked-work-rollback.ts";
import { windowsUserEnvironment } from "./windows-user-environment.ts";

export const HOST_STATE_USAGE = [
  "  cairn host-state save <new absolute folder>",
  "  cairn host-state restore <saved folder>",
].join("\n");

type Context = Output & Readonly<{ environment: NodeJS.ProcessEnv; platform: NodeJS.Platform }>;

export async function runHostStateCommand(args: readonly string[], context: Context): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  try {
    const [action, folder] = args;
    if (args.length !== 2 || folder === undefined || (action !== "save" && action !== "restore")) {
      context.warn(HOST_STATE_USAGE);
      return exitCode = 64;
    }
    const host = { system: windowsSystem(context), output: context };
    if (action === "restore") return exitCode = await restoreHostState(host, folder);
    return exitCode = await saveHostState({ ...host, paths: hostStatePaths(await loadConfig({ environment: context.environment }), context) }, folder);
  } catch (error) {
    context.warn(error instanceof Error ? error.message : String(error));
    return exitCode;
  } finally { await emitCommandRun("host-state-command.ts", started, exitCode, context.environment); }
}

export function hostStatePaths(config: CairnConfig, { environment, platform }: Pick<Context, "environment" | "platform">): HostStatePaths {
  const paths = resolveHostInstallPaths(environment, "");
  const launcher = platform === "win32" && environment.LOCALAPPDATA !== undefined ? join(environment.LOCALAPPDATA, "Cairn") : undefined;
  return {
    fleetStatePath: resolveFleetStatePath(config.sidecar.fleet?.statePath, environment),
    roots: {
      state: dirname(paths.recordPath), config: dirname(paths.configPath), publisher: dirname(paths.publisherConfigPath),
      history: config.reviewHistory?.databasePath ?? resolveReviewStorePath(environment, environment.HOME ?? homedir()),
      ...(config.connector === undefined ? {} : { connector: config.connector.paths.stateRoot }),
      ...(config.notifications?.kind === "configured" ? { notify: config.notifications.config.stateDirectory } : {}),
      ...(launcher === undefined ? {} : { launcher }),
    },
  };
}

function windowsSystem({ environment, platform, warn }: Context): HostSystem | undefined {
  if (platform !== "win32") return undefined;
  if (environment.LOCALAPPDATA === undefined) throw new Error("LOCALAPPDATA is not set.");
  const releases = join(environment.LOCALAPPDATA, "Cairn", "tools", "releases");
  return {
    async readTasks(names) {
      const reading = await readTaskXml(names);
      if ("step" in reading) throw new Error(`${reading.step}: ${reading.message}`);
      return reading.tasks;
    },
    async putTasks(tasks, gone) {
      const failure = await putTaskXml(tasks, gone);
      if (failure !== undefined) throw new Error(`${failure.step}: ${failure.message}`);
    },
    variable: windowsUserEnvironment,
    readRelease() {
      const link = readReleaseLink(releases);
      return link.kind === "link" ? link.target : undefined;
    },
    async switchRelease(release) { (await flipReleaseLink(releases, release)).warnings.forEach(warn); },
  };
}
