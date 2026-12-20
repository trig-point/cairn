import type { Scheduler } from "./git.ts";
import { describeLockRefusal, type LockAttempt } from "./run-lock.ts";

/** The hard bound on one run; step budgets inside it are checked by the worker between steps. */
export const RUN_DEADLINE_MILLISECONDS = 15 * 60 * 1000;
/** Between the group SIGTERM and the group SIGKILL, as `timeout -k` does. */
export const TERMINATION_GRACE_MILLISECONDS = 10_000;
/** How often the controller looks again at a group whose worker exited while other members remained. */
export const GROUP_POLL_MILLISECONDS = 1_000;

export type WorkerMessage = Readonly<{ kind: "step"; step: string }> | Readonly<{ kind: "escalate"; step: string }>;

export type ControllerWorker = Readonly<{
  onMessage(listener: (message: WorkerMessage) => void): void;
  onExit(listener: (code: number | null) => void): void;
}>;

export type ControllerHooks = Readonly<{
  deadlineMilliseconds: number;
  graceMilliseconds: number;
  scheduleAfter: Scheduler;
  /** Installs a SIGTERM handler that ignores the signal, so the controller outlives its own group SIGTERM. */
  ignoreTermination(): void;
  /** The run lock for this job; the controller holds it until its group is empty or it is killed. */
  takeRunLock(): Promise<LockAttempt>;
  print(line: string): void;
  /** Signals the controller's own process group; the controller is its leader, so the ID cannot be reused. */
  signalOwnGroup(signal: "SIGTERM" | "SIGKILL"): void;
  /** Hands each reported step to `cairn backup run`, which records it only if this controller dies by SIGKILL. */
  forwardStep(step: string): void;
  /** Whether any process other than this controller is still alive in its group; true when unreadable. */
  groupHasOtherMembers(): boolean;
  startWorker(): ControllerWorker;
  exit(code: number): void;
}>;

/**
 * The POSIX timeout arrangement (IEEE Std 1003.1-2024, timeout): this process leads a new process
 * group and stays in it until the last signal, and the worker, git and ssh run in that group. It
 * takes the run lock before it starts the worker and holds it for the group's whole life, so no later
 * run gets past the lock while any member of this group is alive; a run that cannot take it prints
 * why, starts nothing and returns `refused`, so its caller can end without cutting that line. When the worker exits and no other member is left, it cancels both callbacks, releases the
 * lock and exits with the worker's status, sending no signal. A worker that exits (or dies) while
 * members remain is not completion: the deadline stays armed, and the controller exits only once
 * they are gone. At the deadline it signals SIGTERM to the group and, after the grace, SIGKILL, which
 * ends every member including this process, and the kernel releases the lock with it. A descendant
 * that changes its own process group escapes, as it escapes timeout; git and ssh do not.
 */
export async function runDeadlineController(hooks: ControllerHooks): Promise<"refused" | "started"> {
  hooks.ignoreTermination();
  const attempt = await hooks.takeRunLock();
  if (attempt.kind !== "held") {
    hooks.print(describeLockRefusal(attempt));
    return "refused";
  }
  let escalated = false;
  let cancelDeadline: () => void = () => undefined;
  let cancelGroupPoll: () => void = () => undefined;
  const escalate = (): void => {
    if (escalated) return;
    escalated = true;
    cancelDeadline();
    cancelGroupPoll();
    hooks.signalOwnGroup("SIGTERM");
    hooks.scheduleAfter(hooks.graceMilliseconds, () => hooks.signalOwnGroup("SIGKILL"));
  };
  const worker = hooks.startWorker();
  cancelDeadline = hooks.scheduleAfter(hooks.deadlineMilliseconds, escalate);
  worker.onMessage((message) => {
    hooks.forwardStep(message.step);
    if (message.kind === "escalate") escalate();
  });
  worker.onExit((code) => {
    // Once escalated, the grace SIGKILL still has to reach any member that ignored SIGTERM.
    if (escalated) return;
    const exitOnceGroupIsEmpty = (): void => {
      if (escalated) return;
      if (hooks.groupHasOtherMembers()) {
        cancelGroupPoll = hooks.scheduleAfter(GROUP_POLL_MILLISECONDS, exitOnceGroupIsEmpty);
        return;
      }
      cancelDeadline();
      try {
        attempt.lock.release();
      } finally {
        hooks.exit(code ?? 1);
      }
    };
    exitOnceGroupIsEmpty();
  });
  return "started";
}
