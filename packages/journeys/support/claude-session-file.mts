import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { performance } from "node:perf_hooks";
import { syncIdentity, WORK_CEILING_MS } from "./processes.mts";

export type ClaudeStatus = "busy" | "idle" | "waiting";

/**
 * Keeps `sessions/<pid>.json` for this process as Claude Code does, and returns the writer of its status.
 * Without the file Cairn cannot tell whether a resting Claude is idle.
 */
export function claudeSessionFile(claudeHome: string, sessionId: string): (status: ClaudeStatus) => void {
  const { pid } = process;
  const procStart = syncIdentity(pid, Date.now() + WORK_CEILING_MS)?.identity;
  if (procStart === undefined) throw new Error("Stand-in start time missing");
  const folder = join(claudeHome, "sessions");
  const file = join(folder, `${pid}.json`);
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  const remove = (): void => { rmSync(file, { force: true }); };
  process.once("exit", remove);
  for (const signal of ["SIGHUP", "SIGINT", "SIGTERM"] as const) {
    // A signal skips "exit"; sending it again keeps the end that the lane's shell sees.
    process.once(signal, () => { remove(); process.kill(pid, signal); });
  }
  const startedAt = Math.round(performance.timeOrigin);
  return (status) => {
    const now = Date.now();
    // A rename, so that Cairn never reads half a file.
    writeFileSync(`${file}.next`, JSON.stringify({ pid, sessionId, cwd: process.cwd(), startedAt, procStart, kind: "interactive",
      entrypoint: "cli", status, updatedAt: now, statusUpdatedAt: now }), { mode: 0o600 });
    renameSync(`${file}.next`, file);
  };
}
