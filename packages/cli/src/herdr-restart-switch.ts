import { join } from "node:path";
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

/** A setting that cannot be put back is said and left, so an uninstall goes on. */
export async function returnHerdrRestore(paths: HerdrSettingPaths, context: SwitchContext): Promise<void> {
  try {
    // Only a kept value is this switch's to put back; an open upgrade's backup stays for its own recovery.
    if (await herdrRestoreKept(paths)) await putHerdrRestoreBack(paths, context.platform, context.writeOperations);
  }
  catch (error) { context.print?.(error instanceof Error ? error.message : String(error)); }
}

/** After a rollback to `configText`: a config without the switch leaves agents to Herdr, so Herdr gets its setting back. */
export async function returnHerdrRestoreFor(configText: string, configPath: string, paths: HerdrSettingPaths, context: SwitchContext): Promise<void> {
  if (parseExistingConfig(configText, configPath).connector?.restartResume === undefined) await returnHerdrRestore(paths, context);
}
