
import type { ProcessTableRead } from "./process-table.ts";

export interface MuseProofOptions {
  readonly onDiagnostic?: (message: string, error: unknown) => void;
}

const MUSE_BINARY = /^muse-bin-\d/u;

/** Whether a Muse lives anywhere under the pane's shell, so a suspended one counts; undefined where it cannot be told. */
export async function readPaneRunsMuse(
  processInfo: unknown, readProcesses: () => Promise<ProcessTableRead>, options: MuseProofOptions = {},
): Promise<boolean | undefined> {
  const shell = (processInfo as { shell_pid?: unknown } | undefined)?.shell_pid;
  if (typeof shell !== "number" || !Number.isSafeInteger(shell) || shell <= 0) return undefined;
  const table = await readProcesses();
  // A table without the pane's shell says nothing about what runs under it.
  if (table.kind !== "ok" || !table.rows.some((row) => row.pid === shell)) {
    options.onDiagnostic?.("Muse processes not read.", new Error(table.kind === "ok" ? "shell not listed" : table.detail));
    return undefined;
  }
  const under = new Set([shell]);
  for (let size = 0; size !== under.size;) {
    size = under.size;
    for (const row of table.rows) if (row.pid !== undefined && row.parentPid !== undefined && under.has(row.parentPid)) under.add(row.pid);
  }
  return table.rows.some((row) => row.pid !== undefined && under.has(row.pid) && MUSE_BINARY.test(row.basename ?? ""));
}
