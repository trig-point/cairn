import { join } from "node:path";
import { readJob, roleDirectoryOf, STATUS_FILE_NAME } from "./job-file.ts";
import { isSuccessfulOutcome, readStatus } from "./status-file.ts";

export type StatusReport = Readonly<{ exitCode: number; lines: readonly string[] }>;

/**
 * Healthy means the last attempt succeeded and the last success is no older than two intervals.
 * Before the first verified push there is no success, so a fresh job reports unhealthy: `init`
 * proves read access only, and write access is proven by a run.
 */
export async function describeBackupStatus(jobPath: string, now: Date): Promise<StatusReport> {
  const reading = await readJob(jobPath);
  if ("problem" in reading) return { exitCode: 1, lines: [`job-file-invalid ${reading.problem}`] };
  const job = reading.job;
  const status = await readStatus(join(roleDirectoryOf(jobPath), STATUS_FILE_NAME));
  if (status.kind === "missing") return { exitCode: 1, lines: [`backup ${job.role}: no run has recorded a status yet`] };
  if (status.kind === "unreadable") return { exitCode: 1, lines: [`backup ${job.role}: status unreadable: ${status.problem}`] };
  const { lastAttempt, lastSuccess } = status.status;
  const lines = [
    `backup ${job.role}: last attempt ${lastAttempt.finishedAt} ${lastAttempt.outcome}${lastAttempt.commit === null ? "" : ` ${lastAttempt.commit}`}`,
    ...lastAttempt.misses.map((miss) => `  missed: ${miss}`),
    ...lastAttempt.excluded.map((path) => `  left out of the copy (not an inbox entry): ${path}`),
    lastSuccess === null ? "  no verified backup yet" : `  last success ${lastSuccess.at} ${lastSuccess.outcome} ${lastSuccess.commit}`,
  ];
  const stale =
    lastSuccess === null || now.getTime() - Date.parse(lastSuccess.at) > 2 * job.intervalSeconds * 1000 || Number.isNaN(Date.parse(lastSuccess.at));
  if (stale && lastSuccess !== null) lines.push(`  the last success is older than two intervals (${String(2 * job.intervalSeconds)} seconds)`);
  return { exitCode: stale || !isSuccessfulOutcome(lastAttempt.outcome) ? 1 : 0, lines };
}
