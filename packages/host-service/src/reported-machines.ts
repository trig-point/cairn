import { existsSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { resolveFleetStateLockPaths } from "@cairn/contract/config";
import { readRegistrySnapshot } from "@cairn/contract/fleet-revocation";
import { readKnownRoles, UnreadableHostFile } from "@cairn/contract/host-record";
import { installLockDiagnosticPaths } from "@cairn/contract/install-config";
import { readRunLockAcquisition } from "./run-lock.ts";

export type ReportedMachines =
  | Readonly<{ kind: "read"; machines: readonly Readonly<{ nodeId: string; hasReported: boolean }>[] }>
  /** Nobody counts as reported; `reason` is one sentence for the screen. */
  | Readonly<{ kind: "unreadable"; reason: string }>;

/**
 * Every admitted machine, and whether it has reported its roles since the host's server started. Only then does
 * readMoveRefusal know what that machine knows. For a program that has only the files; it holds no lock a server needs.
 */
export async function readReportedMachines(statePath: string): Promise<ReportedMachines> {
  try {
    const start = await runningStart(statePath);
    if ("reason" in start) return { kind: "unreadable", ...start };
    const admitted = await admittedMachines(statePath);
    const reports = new Map((await readKnownRoles(statePath)).map((row) => [row.nodeId, row]));
    return { kind: "read", machines: admitted.map(({ nodeId, credentialGeneration }) => {
      const report = reports.get(nodeId);
      return { nodeId, hasReported: report?.credentialGeneration === credentialGeneration && report.reportedStart === start.id };
    }) };
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    return { kind: "unreadable", reason: error.message };
  }
}

/** The server takes the fleet state lock at each start. Its ID is gone before the next start can fail to save its own. */
async function runningStart(statePath: string): Promise<{ id: string } | { reason: string }> {
  const { runLockPath } = resolveFleetStateLockPaths(statePath);
  const { holderPath } = installLockDiagnosticPaths(runLockPath);
  const id = await readRunLockAcquisition(runLockPath).catch((error: unknown) => { throw new UnreadableHostFile(holderPath, error); });
  if (id !== undefined) return { id };
  return { reason: existsSync(holderPath) ? "Cairn's server isn't running on this host."
    : `No machine has reported since the host's start: Cairn's server is stopped or couldn't write ${holderPath}. Restart Cairn on the host.` };
}

async function admittedMachines(statePath: string) {
  let cause: unknown;
  // A home folder may sit behind a link.
  const folder = await realpath(dirname(statePath)).catch((error: unknown) => { throw new UnreadableHostFile(statePath, error); });
  const registry = await readRegistrySnapshot(join(folder, basename(statePath)), process.platform, (error) => { cause = error; });
  if (registry.kind !== "present") throw new UnreadableHostFile(statePath, cause ?? registry.kind);
  return registry.snapshot.admitted;
}
