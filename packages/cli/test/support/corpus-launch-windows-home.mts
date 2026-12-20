import { mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { registerDarwinFixtureDirectory } from "../../../../test-support/darwin-file-fixtures.mts";
import { privateTempDirectory } from "../../../../test-support/private-directory.mts";
import { BACKUP_TEST_HANG_CEILING_MILLISECONDS } from "./backup-hang-ceiling.mts";
import { waitFor } from "./processes.mts";

export async function windowsLaunchHome(temporaryRoot: string, homeBytes: number, renameDirectory = rename) {
  // Reserve a short parent so the destination stays within the Darwin socket limit.
  const root = await mkdtemp(join(temporaryRoot, "l"));
  const home = join(root, "h".repeat(Math.max(1, homeBytes - Buffer.byteLength(root) - 1)));
  const cleanup = () => rm(root, { recursive: true, force: true });
  try {
    const staging = await privateTempDirectory(join(root, "staging-"));
    const deadline = performance.now() + BACKUP_TEST_HANG_CEILING_MILLISECONDS / 2;
    await waitFor(async () => {
      try { await renameDirectory(staging, home); return true; }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "EPERM" || performance.now() >= deadline) throw error;
        return undefined;
      }
    }, "private launch HOME rename");
    await registerDarwinFixtureDirectory(home);
    return { home, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
