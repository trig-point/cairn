import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HERDR_CONFIG_BACKUP } from "@cairn/connector";
import type { CairnConfigInput } from "@cairn/contract/config";
import { herdrRestoreKept, herdrRestoreOffProblem, herdrRestoreReadsOff, keepHerdrRestoreOff, putHerdrRestoreBack, type HerdrSettingPaths } from "./herdr-restore-setting.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";
import { serviceName } from "@cairn/host-service";
import type { ServicePlan } from "./host-install-record.ts";

type SwitchContext = Readonly<{
  platform: NodeJS.Platform;
  writeOperations?: ResolvedMemberContext["writeOperations"];
  print?: ((line: string) => void) | undefined;
}>;

/*
 * connector.restartResume and Herdr's restore setting are one pair, both Cairn's or both the earlier ones. An install
 * puts the first into its planned config. The restore goes off only right before services are applied, or on a steady
 * rerun; every other way out only puts it back, so a connector that never read the switch is never the only restorer.
 */
export async function setRestartResume(config: CairnConfigInput, paths: HerdrSettingPaths, executable: string, print?: SwitchContext["print"]): Promise<void> {
  if (config.connector === undefined) return;
  const binding = { executable, configPath: join(paths.herdr, "config.toml"), installConfigDirectory: paths.herdr };
  const problem = await herdrRestoreOffProblem(paths);
  if (problem === undefined) {
    config.connector.restartResume = binding;
    return;
  }
  // An earlier install's switch stays: without it, a restore that is already off would have nobody restarting agents.
  if (await restartSwitchWritten(paths.configPath) === true) {
    config.connector.restartResume = binding;
    if (await herdrRestoreReadsOff(paths) === true) {
      print?.(`Herdr's config was not edited: ${problem} Its restore is off, so Cairn keeps restarting agents.`);
      return;
    }
  }
  print?.(`Herdr keeps restoring agents itself: ${problem}`);
}

/** Whether the config on disk carries the switch, or why it cannot be read. */
async function restartSwitchWritten(configPath: string): Promise<boolean | Error> {
  try {
    const saved = JSON.parse((await readFile(configPath, "utf8")).replace(/^\uFEFF/u, "")) as { connector?: { restartResume?: unknown } } | null;
    return saved?.connector?.restartResume !== undefined;
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : error as Error; }
}

/** A failed put-back prints its cause and the manual fix, and the uninstall or rollback goes on. */
export async function putKeptBack(paths: HerdrSettingPaths, context: SwitchContext): Promise<void> {
  try {
    // Only a kept value is this switch's to put back; an open upgrade's backup stays for its own recovery.
    if (await herdrRestoreKept(paths)) await putHerdrRestoreBack(paths, context.platform, context.writeOperations);
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    // A parser quotes the file under its first line.
    const why = (cause instanceof Error ? cause.message : String(cause)).split("\n")[0];
    context.print?.(`Herdr's restore setting was not put back: ${why}. Set resume_agents_on_restore in ${join(paths.herdr, "config.toml")} by hand; the earlier value is in ${join(paths.herdr, HERDR_CONFIG_BACKUP)}.`);
  }
}

/** Makes Herdr's setting agree with the config that the next connector start reads. */
export async function settleRestartPair(paths: HerdrSettingPaths, context: SwitchContext): Promise<void> {
  const written = await restartSwitchWritten(paths.configPath);
  if (written instanceof Error) {
    // Nothing changes: which side the pair is on is unknown.
    const kept = await herdrRestoreKept(paths).catch((error: unknown) => error as Error);
    // Only a kept value shows that Cairn ever managed the setting.
    if (kept === false) return;
    const backup = kept === true ? `; the earlier value is in ${join(paths.herdr, HERDR_CONFIG_BACKUP)}` : `; the kept value could not be read (${kept.name})`;
    context.print?.(`Herdr's restore setting was left as it is: ${paths.configPath} cannot be read (${(written as NodeJS.ErrnoException).code ?? written.name}). Fix that file, or set resume_agents_on_restore in ${join(paths.herdr, "config.toml")} by hand${backup}.`);
    return;
  }
  if (!written) {
    await putKeptBack(paths, context);
    return;
  }
  const outcome = await keepHerdrRestoreOff(paths, context.platform, context.writeOperations);
  if (outcome.state === "unchanged") {
    if (await herdrRestoreReadsOff(paths) !== true) context.print?.(`Herdr still restores agents itself: ${outcome.problem.split("\n")[0]}`);
  } else if (outcome.changed) context.print?.("Turned off Herdr's own agent restore. Cairn restarts the agents it started; others come back as a shell.");
}

export async function putRestartPairBack(paths: HerdrSettingPaths, context: SwitchContext): Promise<void> {
  if (await restartSwitchWritten(paths.configPath) !== true) await settleRestartPair(paths, context);
}

/** An unfinished services stage leaves the restore off only where this run started the connector again. */
export function connectorWatch(paths: HerdrSettingPaths, context: SwitchContext) {
  let owed = true;
  const finished = () => { owed = false; };
  return { finished,
    applied: (plan: ServicePlan) => { if (serviceName(plan.spec.target).endsWith("connector")) finished(); },
    settle: async () => { if (owed) await putKeptBack(paths, context); } };
}
