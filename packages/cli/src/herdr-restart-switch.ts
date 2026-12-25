import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { HERDR_CONFIG_BACKUP } from "@cairn/connector";
import type { CairnConfigInput } from "@cairn/contract/config";
import { herdrRestoreCanBeOff, herdrRestoreKept, keepHerdrRestoreOff, putHerdrRestoreBack, type HerdrSettingPaths } from "./herdr-restore-setting.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";

type SwitchContext = Readonly<{
  platform: NodeJS.Platform;
  writeOperations?: ResolvedMemberContext["writeOperations"];
  print?: ((line: string) => void) | undefined;
}>;

/*
 * connector.restartResume and Herdr's restore setting are one pair, both Cairn's or both the earlier ones. An install
 * puts the first into its planned config, and every way out after that config write calls settleRestartPair.
 */
export async function setRestartResume(config: CairnConfigInput, paths: HerdrSettingPaths, executable: string): Promise<void> {
  if (config.connector === undefined || !await herdrRestoreCanBeOff(paths)) return;
  config.connector.restartResume = { executable, configPath: join(paths.herdr, "config.toml"), installConfigDirectory: paths.herdr };
}

/** Whether the config on disk carries the switch; undefined where it cannot be read. */
export async function restartSwitchWritten(configPath: string): Promise<boolean | undefined> {
  try {
    const saved = JSON.parse((await readFile(configPath, "utf8")).replace(/^\uFEFF/u, "")) as { connector?: { restartResume?: unknown } } | null;
    return saved?.connector?.restartResume !== undefined;
  } catch (error) { return (error as NodeJS.ErrnoException).code === "ENOENT" ? false : undefined; }
}

/** A failed put-back prints its cause and the manual fix, and the uninstall or rollback goes on. */
async function putKeptBack(paths: HerdrSettingPaths, context: SwitchContext, wanted: () => Promise<boolean>): Promise<void> {
  try {
    // Only a kept value is this switch's to put back; an open upgrade's backup stays for its own recovery.
    if (await herdrRestoreKept(paths) && await wanted()) await putHerdrRestoreBack(paths, context.platform, context.writeOperations);
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    // A parser quotes the file under its first line.
    const why = (cause instanceof Error ? cause.message : String(cause)).split("\n")[0];
    context.print?.(`Herdr's restore setting was not put back: ${why}. Set resume_agents_on_restore in ${join(paths.herdr, "config.toml")} by hand; the earlier value is in ${join(paths.herdr, HERDR_CONFIG_BACKUP)}.`);
  }
}

export async function returnHerdrRestore(paths: HerdrSettingPaths, context: SwitchContext): Promise<void> {
  await putKeptBack(paths, context, () => Promise.resolve(true));
}

/** Makes Herdr's setting agree with the config that the next connector start reads. */
export async function settleRestartPair(paths: HerdrSettingPaths, context: SwitchContext): Promise<void> {
  if (await restartSwitchWritten(paths.configPath) !== true) {
    // An unreadable config changes nothing, and only a kept value is ever put back.
    await putKeptBack(paths, context, async () => await restartSwitchWritten(paths.configPath) === false);
    return;
  }
  const outcome = await keepHerdrRestoreOff(paths, context.platform, context.writeOperations);
  if (outcome.state === "unchanged") context.print?.(`Herdr still restores agents itself: ${outcome.problem}`);
  else if (outcome.changed) context.print?.("Turned off Herdr's own agent restore; Cairn restarts agents.");
}
