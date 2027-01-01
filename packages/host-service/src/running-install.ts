import type { ConfigEnvironment } from "@cairn/contract/config";
import { resolveInstallLockPath, resolveSetupLockPath } from "@cairn/contract/install-config";
import { describeLockRefusal, protectInstallLock, tryTakeRunLock } from "./run-lock.ts";
import { isAnyTaskRunning } from "./windows-powershell.ts";

/** Every task that updates the host or puts it back begins with this. Set in scripts/host-deploy-runner.mts (TASK_NAME, RESUME_TASK_NAME). */
const HOST_UPDATE_TASKS = "Cairn-deploy-";

const installLocks = (environment: ConfigEnvironment) => [
  { path: resolveSetupLockPath(environment), holder: "cairn setup" },
  { path: resolveInstallLockPath(environment), holder: "an install" },
] as const;

async function underLock<Result>({ path, holder }: ReturnType<typeof installLocks>[number], command: string,
  busy: (holder: string) => Result, work: () => Promise<Result>): Promise<Result> {
  const attempt = await tryTakeRunLock(path, command);
  if (attempt.kind === "busy") return busy(attempt.holder?.command ?? holder);
  if (attempt.kind !== "held") throw new Error(describeLockRefusal(attempt));
  try { await protectInstallLock(path); return await work(); }
  finally { attempt.lock.release(); }
}

async function runningUpdate(platform: NodeJS.Platform, isRunning: typeof isAnyTaskRunning): Promise<string | undefined> {
  return platform === "win32" && await isRunning(HOST_UPDATE_TASKS) ? "the host update or Windows sign-in restore" : undefined;
}

/** What installs or updates Cairn on this machine now, in words, or undefined. A throw means "can't tell". */
export async function readRunningInstall(environment: ConfigEnvironment, platform = process.platform, isRunning: typeof isAnyTaskRunning = isAnyTaskRunning): Promise<string | undefined> {
  const [setup, install] = installLocks(environment);
  for (const lock of [install, setup]) {
    const running = await underLock(lock, "cairn role-move", holder => holder, () => Promise.resolve(undefined));
    if (running !== undefined) return running;
  }
  return runningUpdate(platform, isRunning);
}

/** Holds both locks while starting the old side, after its record has stopped blocking installs. */
export async function withMoveRestartLocks(environment: ConfigEnvironment, start: () => Promise<void>,
  platform = process.platform, isRunning: typeof isAnyTaskRunning = isAnyTaskRunning): Promise<void> {
  await withMoveInstallLocks(environment, "restarting after a move", start, platform, isRunning);
}

export class MoveInstallBusy extends Error {}

export function withMoveInstallLocks<Result>(environment: ConfigEnvironment, command: string, work: () => Promise<Result>,
  platform = process.platform, isRunning: typeof isAnyTaskRunning = isAnyTaskRunning): Promise<Result> {
  const [setup, install] = installLocks(environment);
  const busy = (holder: string): never => { throw new MoveInstallBusy(`${holder} is running.`); };
  return underLock(setup, command, busy, () => underLock(install, command, busy, async () => {
    const running = await runningUpdate(platform, isRunning);
    if (running !== undefined) busy(running);
    return work();
  }));
}
