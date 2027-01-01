import { basename } from "node:path";

import { processSubtree, readProcessParents, type GeminiLockOptions } from "./gemini-lock.ts";

export const MUSE_PROGRAM = /^muse-bin-/u;

/** The muse-bin in front of the pane, which is not always its group's leader. */
export async function museInFront(processInfo: unknown, options: GeminiLockOptions): Promise<number | undefined> {
  const processes = (processInfo as { foreground_processes?: unknown } | undefined)?.foreground_processes;
  if (!Array.isArray(processes) || processes.some((entry: unknown) => {
    if (typeof entry !== "object" || entry === null) return true;
    const { argv, pid } = entry as { argv?: unknown; pid?: unknown };
    return !Array.isArray(argv) || typeof argv[0] !== "string"
      || typeof pid !== "number" || !Number.isSafeInteger(pid) || pid <= 0;
  })) {
    throw new Error("Unreadable pane processes");
  }
  const pids = new Set<number>(processes.flatMap((entry: { pid?: unknown; argv?: unknown }) => {
    const program: unknown = Array.isArray(entry?.argv) ? entry.argv[0] : undefined;
    return typeof program === "string" && MUSE_PROGRAM.test(basename(program)) && typeof entry.pid === "number"
      ? [entry.pid] : [];
  }));
  if (pids.size <= 1) return pids.values().next().value;
  const parents = await readProcessParents(options);
  for (const pid of pids) {
    const subtree = new Set(processSubtree(pid, parents));
    if ([...pids].every((foreground) => subtree.has(foreground))) return pid;
  }
  throw new Error("Two Muse processes are in front");
}
