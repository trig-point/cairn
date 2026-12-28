import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { resolveFleetStateLockPaths } from "@cairn/contract/config";
import { readRegistrySnapshot } from "@cairn/contract/fleet-revocation";
import { readKnownRoles, UnreadableHostFile } from "@cairn/contract/host-record";
import { readRunLockAcquisition } from "./run-lock.ts";

export type ReportedMachines =
  | Readonly<{ kind: "read"; machines: readonly Readonly<{ nodeId: string; name?: string; hasReported: boolean }>[] }>
  /** Nobody counts as reported; `reason` is one sentence for the screen. */
  | Readonly<{ kind: "unreadable"; reason: string }>;

/** The word under which the host's server takes the fleet state lock. Other commands take the same lock while it is stopped. */
export const SERVER_LOCK_COMMAND = "cairn sidecar";

const NO_START = "Cairn's server isn't running on the host, or couldn't save its start. Restart it.";

/**
 * Every admitted machine, and whether it has reported its roles since the host's server started. Only then does
 * readMoveRefusal know what that machine knows. For a program that has only the files; it holds no lock a server needs.
 */
export async function readReportedMachines(statePath: string): Promise<ReportedMachines> {
  try {
    const start = await runningStart(statePath);
    if (start === undefined) return { kind: "unreadable", reason: NO_START };
    const reports = new Map((await readKnownRoles(statePath)).map((row) => [row.nodeId, row]));
    // After the reports: a machine that joins in between must not count by its earlier credential's report.
    const admitted = await admittedMachines(statePath);
    const end = await runningStart(statePath);
    if (end !== start) return { kind: "unreadable", reason: end === undefined ? NO_START : "Cairn's server just restarted on the host. Try again." };
    return { kind: "read", machines: admitted.map(({ nodeId, credentialGeneration, machineName, operatorMachineName }) => {
      const report = reports.get(nodeId);
      const name = operatorMachineName || machineName;
      return { nodeId, ...name === undefined ? {} : { name }, hasReported: report?.credentialGeneration === credentialGeneration && report.reportedStart === start };
    }) };
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    return { kind: "unreadable", reason: error.message };
  }
}

/** The server takes the fleet state lock at each start. Its ID is gone before the next start can fail to save its own. */
async function runningStart(statePath: string): Promise<string | undefined> {
  const { runLockPath } = resolveFleetStateLockPaths(statePath);
  return readRunLockAcquisition(runLockPath, SERVER_LOCK_COMMAND).catch((error: unknown) => { throw new UnreadableHostFile(runLockPath, error); });
}

async function admittedMachines(statePath: string) {
  let cause: unknown;
  // A home folder may sit behind a link.
  const folder = await realpath(dirname(statePath)).catch((error: unknown) => { throw new UnreadableHostFile(statePath, error); });
  const registry = await readRegistrySnapshot(join(folder, basename(statePath)), process.platform, (error) => { cause = error; });
  if (registry.kind !== "present") throw new UnreadableHostFile(statePath, cause ?? registry.kind);
  return registry.snapshot.admitted;
}
