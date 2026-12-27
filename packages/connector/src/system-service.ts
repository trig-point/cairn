import { existsSync } from "node:fs";
import { join } from "node:path";
import { LAUNCH_DAEMONS_DIRECTORY } from "@cairn/host-service";

/** Whether launchd started this process from a system service file; a LaunchAgent has no file there. */
export function runsAsSystemService(
  platform: string = process.platform,
  environment: Readonly<{ XPC_SERVICE_NAME?: string | undefined }> = process.env,
  exists: (path: string) => boolean = existsSync,
): boolean {
  const label = environment.XPC_SERVICE_NAME;
  return platform === "darwin" && label !== undefined && exists(join(LAUNCH_DAEMONS_DIRECTORY, `${label}.plist`));
}
