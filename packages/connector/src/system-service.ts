import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { LAUNCH_DAEMONS_DIRECTORY, readInstalledStart } from "@cairn/host-service";

/** Whether an update here asks for the Mac password: a system service whose file still holds the whole job. */
export async function updateNeedsPassword(
  onError: (message: string, error: unknown) => void,
  platform: string = process.platform,
  environment: Readonly<{ XPC_SERVICE_NAME?: string | undefined }> = process.env,
  daemons: string = LAUNCH_DAEMONS_DIRECTORY,
): Promise<boolean> {
  const label = environment.XPC_SERVICE_NAME;
  if (platform !== "darwin" || label === undefined) return false;
  try {
    return await readInstalledStart(await readFile(join(daemons, `${label}.plist`), "utf8"), label) === undefined;
  } catch (error: unknown) {
    // No file here: launchd started this from somewhere else, as from a LaunchAgent.
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    onError("The system service file could not be read", error);
    return true;
  }
}
