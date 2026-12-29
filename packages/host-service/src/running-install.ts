import type { ConfigEnvironment } from "@cairn/contract/config";
import { resolveInstallLockPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { describeLockRefusal, protectInstallLock, tryTakeRunLock } from "./run-lock.ts";
import { isAnyTaskRunning } from "./windows-powershell.ts";

/** Every task that updates the host or puts it back begins with this. Set in scripts/host-deploy-runner.mts (TASK_NAME, RESUME_TASK_NAME). */
const HOST_UPDATE_TASKS = "Cairn-deploy-";

/** What installs or updates Cairn on this machine now, in words, or undefined. A throw means "can't tell". */
export async function readRunningInstall(environment: ConfigEnvironment, platform = process.platform, isRunning: (nameStart: string) => Promise<boolean> = isAnyTaskRunning): Promise<string | undefined> {
  // Setup writes before and after the installs it runs, under a lock of its own.
  const locks = [[resolveSetupLockPath(environment), "cairn setup"], [resolveInstallLockPath(environment), "an install"]] as const;
  for (const [path, holder] of locks) {
    // Taken for a moment: a holder that could not leave its name is still seen.
    const attempt = await tryTakeRunLock(path, "cairn role-move");
    if (attempt.kind === "busy") return attempt.holder?.command ?? holder;
    if (attempt.kind !== "held") throw new Error(describeLockRefusal(attempt));
    try { await protectInstallLock(path); } finally { attempt.lock.release(); }
  }
  // The update program holds the lock only while it installs, not before and after. It runs only on Windows
  // (scripts/host-deploy-runner.mts); a Mac host is updated by the installer, under the lock.
  return platform === "win32" && await isRunning(HOST_UPDATE_TASKS) ? "the host update" : undefined;
}
