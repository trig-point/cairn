import { join } from "node:path";
import { HERDR_CONFIG_BACKUP } from "@cairn/connector";
import { parseExistingConfig, type CairnConfigInput } from "@cairn/contract/config";
import { herdrRestoreKept, keepHerdrRestoreOff, putHerdrRestoreBack, type HerdrSettingPaths } from "./herdr-restore-setting.ts";
import type { ResolvedMemberContext } from "./member-install-types.ts";

type SwitchContext = Readonly<{
  platform: NodeJS.Platform;
  writeOperations?: ResolvedMemberContext["writeOperations"];
  print?: ((line: string) => void) | undefined;
}>;

/** Tells the connector to bring agents back; it does so only while the running Herdr's restore reads as off. */
export function setRestartResume(config: CairnConfigInput, paths: HerdrSettingPaths, executable: string): void {
  if (config.connector === undefined) return;
  config.connector.restartResume = { executable, configPath: join(paths.herdr, "config.toml"), installConfigDirectory: paths.herdr };
}

/** The other half of the switch. Left on, Herdr restores its agents itself and the connector starts none. */
export async function turnHerdrRestoreOff(paths: HerdrSettingPaths, context: SwitchContext): Promise<void> {
  const outcome = await keepHerdrRestoreOff(paths, context.platform, context.writeOperations);
  if (outcome.state === "unchanged") context.print?.(`Herdr still restores agents itself: ${outcome.problem}`);
  else if (outcome.changed) context.print?.("Turned off Herdr's own agent restore; Cairn restarts agents.");
}

/** A setting that cannot be put back is said, with its cause and the way out, so the uninstall or rollback goes on. */
async function putKeptBack(paths: HerdrSettingPaths, context: SwitchContext, wanted: () => boolean): Promise<void> {
  try {
    // Only a kept value is this switch's to put back; an open upgrade's backup stays for its own recovery.
    if (await herdrRestoreKept(paths) && wanted()) await putHerdrRestoreBack(paths, context.platform, context.writeOperations);
  } catch (error) {
    const cause = error instanceof Error && error.cause instanceof Error ? error.cause : error;
    // A parser quotes the file under its first line.
    const why = (cause instanceof Error ? cause.message : String(cause)).split("\n")[0];
    context.print?.(`Herdr's restore setting was not put back: ${why}. Set resume_agents_on_restore in ${join(paths.herdr, "config.toml")} by hand; the earlier value is in ${join(paths.herdr, HERDR_CONFIG_BACKUP)}.`);
  }
}

export async function returnHerdrRestore(paths: HerdrSettingPaths, context: SwitchContext): Promise<void> {
  await putKeptBack(paths, context, () => true);
}

/** After a rollback to `configText`: a config without the switch leaves agents to Herdr, so Herdr gets its setting back. */
export async function returnHerdrRestoreFor(configText: string, configPath: string, paths: HerdrSettingPaths, context: SwitchContext): Promise<void> {
  await putKeptBack(paths, context, () => parseExistingConfig(configText, configPath).connector?.restartResume === undefined);
}
