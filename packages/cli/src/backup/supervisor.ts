import { join } from "node:path";
import type { BackupRole } from "@cairn/host-service";
import { readJob, roleDirectoryOf, RUN_LOCK_FILE_NAME, STATUS_FILE_NAME } from "./job-file.ts";
import type { LockAttempt } from "./run-lock.ts";
import { nextStatus, readStatus, writeStatus } from "./status-file.ts";

export type ControllerExit = Readonly<{ code: number | null; signal: NodeJS.Signals | null }>;

export type SupervisedController = Readonly<{
  onStep(listener: (step: string) => void): void;
  exited: Promise<ControllerExit>;
  /** Settles once the controller's process group has no members left, or a ceiling passes. */
  groupEnded(): Promise<unknown>;
}>;

export type SupervisorDependencies = Readonly<{
  jobPath: string;
  spawnController(): SupervisedController;
  tryTakeRunLock(lockPath: string): Promise<LockAttempt>;
  now: () => Date;
  print: (line: string) => void;
}>;

/**
 * `cairn backup run`, the process launchd starts. It runs the deadline controller in a new process
 * group and holds the last step the controller forwarded. It uses that step only when the controller
 * ended by SIGKILL (the deadline's end). It then waits for the group to empty, because the controller
 * the same SIGKILL ended holds the lock until its last thread exits. Once the group is empty it records
 * `timed-out <step>` under the lock, or prints it when another run already holds the lock.
 */
export async function runBackupSupervisor(dependencies: SupervisorDependencies): Promise<number> {
  const startedAt = dependencies.now();
  let lastStep: string | undefined;
  const controller = dependencies.spawnController();
  controller.onStep((step) => {
    lastStep = step;
  });
  const exit = await controller.exited;
  if (exit.signal !== "SIGKILL") return exit.code ?? 1;
  const miss = `timed-out ${lastStep ?? "before the first step"}`;
  await controller.groupEnded();
  const roleDirectory = roleDirectoryOf(dependencies.jobPath);
  const attempt = await dependencies.tryTakeRunLock(join(roleDirectory, RUN_LOCK_FILE_NAME));
  if (attempt.kind !== "held") {
    dependencies.print(miss);
    return 1;
  }
  try {
    await recordTimedOut(dependencies, startedAt, miss);
  } finally {
    attempt.lock.release();
  }
  return 1;
}

/**
 * Writes `timed-out` with its one miss to the role's status. The caller holds the run lock, which is
 * what makes it the only writer. A job file that names no role gets no status; the line is printed.
 */
export async function recordTimedOut(
  dependencies: Pick<SupervisorDependencies, "jobPath" | "now" | "print">,
  startedAt: Date,
  miss: string,
): Promise<void> {
  try {
    const reading = await readJob(dependencies.jobPath);
    const role: BackupRole | undefined = "job" in reading ? reading.job.role : undefined;
    if (role === undefined) {
      dependencies.print(miss);
      return;
    }
    const statusPath = join(roleDirectoryOf(dependencies.jobPath), STATUS_FILE_NAME);
    const previous = await readStatus(statusPath);
    await writeStatus(
      statusPath,
      nextStatus(previous.kind === "read" ? previous.status : undefined, role, "job" in reading ? reading.job.intervalSeconds : null, {
        startedAt: startedAt.toISOString(),
        finishedAt: dependencies.now().toISOString(),
        outcome: "timed-out",
        misses: [miss],
        commit: null,
        excluded: [],
      }),
    );
    dependencies.print(`backup ${role}: timed-out: ${miss}`);
  } catch (error) {
    dependencies.print(`${miss}; status-write-failed ${error instanceof Error ? error.message : String(error)}`);
  }
}
