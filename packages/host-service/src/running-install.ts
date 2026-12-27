import type { ConfigEnvironment } from "@cairn/contract/config";
import { resolveInstallLockPath } from "@cairn/contract/install-config";
import { describeLockRefusal, protectInstallLock, tryTakeRunLock } from "./run-lock.ts";
import { isTaskRunning } from "./windows-powershell.ts";

/** The program that updates the host. Its name is set in scripts/host-deploy-runner.mts (TASK_NAME). */
const HOST_UPDATE_TASK = "Cairn-deploy-runner";

/** What installs or updates Cairn on this machine now, in words, or undefined. A throw means "can't tell". */
export async function readRunningInstall(environment: ConfigEnvironment, platform = process.platform, isRunning: (task: string) => Promise<boolean> = isTaskRunning): Promise<string | undefined> {
  const path = resolveInstallLockPath(environment);
  // Taken for a moment: a holder that could not leave its name is still seen.
  const attempt = await tryTakeRunLock(path, "cairn role-move");
  if (attempt.kind === "busy") return attempt.holder?.command ?? "an install";
  if (attempt.kind !== "held") throw new Error(describeLockRefusal(attempt));
  try { await protectInstallLock(path); } finally { attempt.lock.release(); }
  // The update program holds the lock only while it installs, not before and after.
  return platform === "win32" && await isRunning(HOST_UPDATE_TASK) ? "the host update" : undefined;
}
