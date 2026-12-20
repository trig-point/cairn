import type { RunJobAnswer, RunJobScript } from "@cairn/host-service";
import type { Scheduler } from "./git.ts";
import { describeLockRefusal, type LockAttempt } from "./run-lock.ts";

/** How long `cairn backup run` waits for the worker's `hello` before it ends the run (A1.4). */
export const STARTUP_CEILING_MILLISECONDS = 60_000;

/** What the worker sends over the run's named pipe; `hello` first, `completed` last. */
export type PipeMessage =
  | Readonly<{ kind: "hello" }>
  | Readonly<{ kind: "step"; step: string }>
  | Readonly<{ kind: "escalate"; step: string }>
  | Readonly<{ kind: "completed"; code: number }>;

export function isPipeMessage(value: unknown): value is PipeMessage {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as { kind?: unknown; step?: unknown; code?: unknown };
  switch (candidate.kind) {
    case "hello":
      return true;
    case "step":
    case "escalate":
      return typeof candidate.step === "string";
    case "completed":
      return typeof candidate.code === "number";
    default:
      return false;
  }
}

/** One run-job script the supervisor started; `finished` settles once its process has exited. */
export type ScriptProcess = Readonly<{
  finished: Promise<RunJobAnswer>;
  /** Ends the script through the supervisor's own handle to it. */
  kill(): void;
}>;

/** The launcher, which joins the run job before it starts the worker; `exited` carries its exit code. */
export type LauncherProcess = Readonly<{
  exited: Promise<number | null>;
  kill(): void;
}>;

/** The run's named pipe: it accepts one connection, and `closed` settles once that connection (or, with none, the listener) is closed. */
export type WorkerChannel = Readonly<{
  onMessage(listener: (message: PipeMessage) => void): void;
  closed: Promise<void>;
  close(): void;
}>;

export type WindowsSupervisorPorts = Readonly<{
  takeRunLock(): Promise<LockAttempt>;
  startScript(kind: RunJobScript): ScriptProcess;
  /** Listens on the run's pipe; settles once it is listening, or with why it cannot. */
  openChannel(): Promise<WorkerChannel | Readonly<{ failure: string }>>;
  startLauncher(): LauncherProcess;
  /** Writes `timed-out` with its miss to the status file; called only while the lock is held. */
  recordTimedOut(miss: string): Promise<void>;
  scheduleAfter: Scheduler;
  deadlineMilliseconds: number;
  graceMilliseconds: number;
  startupCeilingMilliseconds: number;
  pollMilliseconds: number;
  print(line: string): void;
}>;

type Phase = "running" | "completing" | "terminating" | "done";

/**
 * `cairn backup run` on Windows (CAI-2142). It holds the run lock, the deadline and a handle to the
 * run's job object from outside that job, so the lock is always released by a process that outlives
 * every member. Admission is the lock alone.
 *
 * The run is `running`, then `completing` or `terminating`, then done. `completing` starts only when
 * the launcher exits while `running`; it counts the job until it is empty, keeping the lock and the
 * deadline while a detached descendant lives, and a count is acted on only while still `completing`.
 * The deadline, the worker's `escalate` and a missing `hello` enter `terminating`, which nothing
 * leaves except an `empty` answer. On every path the lock is released only after the launcher has
 * exited, a `count` or `terminate` started after that exit has reported the job empty, and every
 * script this process started has exited, so no late joiner can outlive the release (A6).
 *
 * Exit 0 is trusted only after the worker's `completed 0`: a process ended by kill-on-close also
 * exits 0.
 */
export async function runWindowsSupervisor(ports: WindowsSupervisorPorts): Promise<number> {
  const attempt = await ports.takeRunLock();
  if (attempt.kind !== "held") {
    ports.print(describeLockRefusal(attempt));
    return 1;
  }
  const lock = attempt.lock;
  const started: Array<Promise<RunJobAnswer>> = [];
  const allScriptsExited = (): Promise<unknown> => Promise.allSettled(started);

  const runScript = (kind: RunJobScript): Promise<RunJobAnswer> => {
    const script = ports.startScript(kind);
    started.push(script.finished);
    let stalled = false;
    const cancelGrace = ports.scheduleAfter(ports.graceMilliseconds, () => {
      stalled = true;
      script.kill();
    });
    return script.finished.then((answer) => {
      cancelGrace();
      if (!stalled) return answer;
      return { kind: "failed", failure: { step: kind, message: `stalled past the ${String(ports.graceMilliseconds / 1000)} s grace and was killed` } };
    });
  };

  const created = await runScript("create");
  if (created.kind !== "created") {
    ports.print(created.kind === "failed" ? `run-job-failed ${created.failure.step} ${created.failure.message}` : "run-job-failed create unexpected answer");
    await allScriptsExited();
    lock.release();
    return 1;
  }

  const opened = await ports.openChannel();
  if ("failure" in opened) {
    ports.print(`run-job-failed channel ${opened.failure}`);
    await allScriptsExited();
    lock.release();
    return 1;
  }
  const channel = opened;

  return new Promise<number>((finish) => {
    let phase: Phase = "running";
    let lastStep: string | undefined;
    let completedCode: number | undefined;
    let launcherExited = false;
    let workerCode: number | null = null;
    let cancelPoll = (): void => undefined;

    const launcher = ports.startLauncher();
    const cancelDeadline = ports.scheduleAfter(ports.deadlineMilliseconds, () => terminate(`timed-out ${lastStep ?? "before the first step"}`));
    const cancelStartup = ports.scheduleAfter(ports.startupCeilingMilliseconds, () => terminate("startup-timed-out"));
    const stopTimers = (): void => {
      cancelDeadline();
      cancelStartup();
      cancelPoll();
    };

    const release = async (beforeRelease: () => Promise<void>, exitCode: () => number): Promise<void> => {
      phase = "done";
      stopTimers();
      await allScriptsExited();
      await beforeRelease();
      lock.release();
      finish(exitCode());
    };

    // Read after the channel has closed, so a `completed` sent before the worker exited has been seen.
    const completionCode = (): number => {
      if (workerCode !== 0) return workerCode ?? 1;
      if (completedCode === 0) return 0;
      ports.print("worker-unconfirmed the worker exited 0 without reporting completion, so the run is not counted as done");
      return 1;
    };

    const countUntilEmpty = (): void => {
      void runScript("count").then((answer) => {
        if (phase !== "completing") return;
        if (answer.kind === "counted" && answer.active === 0) {
          void release(async () => {
            channel.close();
            await channel.closed;
          }, completionCode);
          return;
        }
        // Members remain, or the count could not be read, which counts as members present.
        cancelPoll = ports.scheduleAfter(ports.pollMilliseconds, countUntilEmpty);
      });
    };

    let terminationMiss = "";
    const terminateUntilEmpty = (): void => {
      void runScript("terminate").then((answer) => {
        if (phase !== "terminating") return;
        if (answer.kind === "empty") {
          void release(async () => {
            channel.close();
            await ports.recordTimedOut(terminationMiss);
          }, () => 1);
          return;
        }
        ports.print(`run-job-terminate-retry ${answer.kind === "failed" ? `${answer.failure.step} ${answer.failure.message}` : answer.kind}`);
        // A stalled script was killed at the grace and is replaced at once; a failed one after a poll.
        if (answer.kind === "failed" && answer.failure.message.startsWith("stalled past")) terminateUntilEmpty();
        else cancelPoll = ports.scheduleAfter(ports.pollMilliseconds, terminateUntilEmpty);
      });
    };

    function terminate(miss: string): void {
      if (phase === "terminating" || phase === "done") return;
      phase = "terminating";
      terminationMiss = miss;
      stopTimers();
      if (launcherExited) {
        terminateUntilEmpty();
        return;
      }
      // Ends a launcher and node that already joined; its answer is never the one that releases.
      void runScript("terminate");
      launcher.kill();
    }

    channel.onMessage((message) => {
      switch (message.kind) {
        case "hello":
          cancelStartup();
          return;
        case "step":
          lastStep = message.step;
          return;
        case "escalate":
          lastStep = message.step;
          terminate(`timed-out ${message.step}`);
          return;
        case "completed":
          completedCode = message.code;
          return;
      }
    });

    void launcher.exited.then((code) => {
      launcherExited = true;
      workerCode = code;
      cancelStartup();
      if (phase === "running") {
        phase = "completing";
        countUntilEmpty();
      } else if (phase === "terminating") {
        terminateUntilEmpty();
      }
    });
  });
}
