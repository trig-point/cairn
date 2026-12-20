import { readdir } from "node:fs/promises";
import { waitFor } from "./processes.mts";

function processExists(pid: number): boolean {
  try { return process.kill(pid, 0); }
  catch (error) {
    // This user can always open its own helpers, so EPERM means Windows gave the PID to another principal's process.
    if (!["ESRCH", "EPERM"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
    return false;
  }
}

export function waitForAfterExitHelpers(temporary: string, readPids: () => Promise<Set<number>>, signal: AbortSignal): Promise<Set<number>> {
  return waitFor(async () => {
    if ((await readdir(temporary)).some(name => name.endsWith(".cmd"))) return;
    const pids = await readPids();
    return [...pids].some(processExists) ? undefined : pids;
  }, "after-exit helpers to close", signal);
}

export async function removeAfterExitScratch(remove: () => Promise<void>, signal: AbortSignal): Promise<void> {
  // Windows can report EBUSY after the helper processes have exited.
  await waitFor(async () => {
    await remove();
    return true;
  }, "after-exit scratch removal", signal);
}
