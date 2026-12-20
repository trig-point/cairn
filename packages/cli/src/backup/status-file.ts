import { randomBytes } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BackupRole } from "@cairn/host-service";

export type RunOutcome =
  | "pushed"
  | "unchanged"
  | "failed"
  | "timed-out"
  | "repository-public-after-push"
  | "repository-visibility-unknown-after-push";

export type AttemptRecord = Readonly<{
  startedAt: string;
  finishedAt: string;
  outcome: RunOutcome;
  /** Every miss by name; empty only for `pushed` and `unchanged`. */
  misses: readonly string[];
  /** The verified remote commit this attempt left, or null when it verified none. */
  commit: string | null;
  /** Inbox paths outside the publisher's entry set, left out of the copy. */
  excluded: readonly string[];
}>;

type SuccessRecord = Readonly<{ at: string; commit: string; outcome: "pushed" | "unchanged" }>;

/** Written only by the run-lock holder. */
export type BackupStatus = Readonly<{
  role: BackupRole;
  intervalSeconds: number | null;
  lastAttempt: AttemptRecord;
  lastSuccess: SuccessRecord | null;
}>;

export type StatusReading =
  | Readonly<{ kind: "missing" }>
  | Readonly<{ kind: "unreadable"; problem: string }>
  | Readonly<{ kind: "read"; status: BackupStatus }>;

export function isSuccessfulOutcome(outcome: RunOutcome): outcome is "pushed" | "unchanged" {
  return outcome === "pushed" || outcome === "unchanged";
}

export async function readStatus(statusPath: string): Promise<StatusReading> {
  let text: string;
  try {
    text = await readFile(statusPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "missing" };
    return { kind: "unreadable", problem: describe(error) };
  }
  try {
    const value = JSON.parse(text) as BackupStatus;
    if (typeof value !== "object" || value === null || typeof value.lastAttempt !== "object" || value.lastAttempt === null) {
      return { kind: "unreadable", problem: `${statusPath} has no last attempt` };
    }
    return { kind: "read", status: value };
  } catch {
    return { kind: "unreadable", problem: `${statusPath} is not JSON` };
  }
}

/** A failed or timed-out attempt never moves `lastSuccess`; a success replaces it. */
export function nextStatus(
  previous: BackupStatus | undefined,
  role: BackupRole,
  intervalSeconds: number | null,
  attempt: AttemptRecord,
): BackupStatus {
  const lastSuccess =
    isSuccessfulOutcome(attempt.outcome) && attempt.commit !== null
      ? { at: attempt.finishedAt, commit: attempt.commit, outcome: attempt.outcome }
      : (previous?.lastSuccess ?? null);
  return { role, intervalSeconds: intervalSeconds ?? previous?.intervalSeconds ?? null, lastAttempt: attempt, lastSuccess };
}

/** Temp file and one rename, so a reader never sees half a status. */
export async function writeStatus(statusPath: string, status: BackupStatus): Promise<void> {
  const temporary = join(dirname(statusPath), `.status-${randomBytes(8).toString("hex")}.tmp`);
  try {
    await writeFile(temporary, `${JSON.stringify(status, null, 2)}\n`, { mode: 0o600 });
    await rename(temporary, statusPath);
  } catch (error) {
    await rm(temporary, { force: true }).catch(() => undefined);
    throw error;
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
