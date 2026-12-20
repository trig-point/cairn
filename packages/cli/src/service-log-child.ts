import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { runsThroughServiceLog, type ServiceDefinition, type ServiceTarget } from "@cairn/host-service";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command.ts";

const run = promisify(execFile);

/** The PIDs of a process's children. */
export type ChildProcessReader = (pid: number) => Promise<readonly number[]>;

export const readChildProcesses: ChildProcessReader = async (pid) => {
  const { stdout } = await run("pgrep", ["-P", String(pid)], { encoding: "utf8", timeout: LOCAL_TOOL_HANG_CEILING_MS, windowsHide: true })
    .catch((error: unknown) => {
      // pgrep exits 1 with no output when nothing matches.
      if (error instanceof Error && "code" in error && error.code === 1 && "stdout" in error && error.stdout === "") return { stdout: "" };
      throw error;
    });
  const pids = stdout.trim() === "" ? [] : stdout.trim().split(/\s+/u).map(Number);
  if (pids.some(child => !Number.isSafeInteger(child) || child <= 0)) throw new Error(`Cannot read the children of process ${String(pid)}.`);
  return pids;
};

/**
 * The process a running launchd or systemd job runs its service in: the job's own process, or the log runner's only
 * child when the definition starts the service through the runner. Undefined without a job process or a single child.
 */
export async function supervisedServicePid(job: Readonly<{ definitions: readonly ServiceDefinition[]; pid?: number }>, kind: ServiceTarget["kind"],
  children: ChildProcessReader = readChildProcesses): Promise<number | undefined> {
  if (job.pid === undefined || !runsThroughServiceLog(job.definitions, kind)) return job.pid;
  const found = await children(job.pid);
  return found.length === 1 ? found[0] : undefined;
}
