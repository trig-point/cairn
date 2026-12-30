import type { ConfigEnvironment } from "@cairn/contract/config";
import { confirmConfigFileSurvives, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { readRunningMove, type MoveReference } from "@cairn/contract/host-record";
import { OPERATOR_GO_BACK_REASON, programRunProgress, readProgramRun, readRoleMoveDecision, resolveProgramRunPath, ROLE_MOVE_RUN, saveProgramRun, type RoleMoveDecision } from "@cairn/contract/program-run";
import { deliverHostMoveEnd, sendMoveProgramReport } from "./move-record-remote.ts";
import { continueRoleMove, type RoleMoveParts } from "./move-record.ts";
import { resolveRoleMoveLockPath } from "./role-move-service.ts";
import { describeLockRefusal, protectInstallLock, tryTakeRunLock, type LockAttempt } from "./run-lock.ts";
import type { ServiceManager, ServiceResult, ServiceTarget } from "./service.ts";

export const ROLE_MOVE_START_COMMAND = "cairn role-move start";
export const ROLE_MOVE_RUN_COMMAND = "cairn role-move run";

/** How long a tick waits if `cairn role-move start` still holds the lock right after registration. */
const START_HANDOFF_WAIT_MILLISECONDS = 5_000;
const MOVE_LOCK_POLL_MILLISECONDS = 100;

export type RoleMoveRequest = Readonly<{
  role: MoveReference["role"];
  targetMachine: string;
  number: number;
}>;

/**
 * Step builder for a role move (real steps come from CAI-7553 and CAI-7554). Must return the exact same
 * step names on every call for the same move because `readStartedRun` refuses a different step list.
 */
export type RoleMoveStepFactory = (
  request: RoleMoveRequest,
  context: Readonly<{ environment: ConfigEnvironment; report: (line: string) => void }>,
) => Promise<RoleMoveParts> | RoleMoveParts;

/** Where host-move and gateway-move tickets register their step builders without changing the runner. */
export type RoleMoveStepRegistry = Readonly<Partial<Record<MoveReference["role"], RoleMoveStepFactory>>>;

/** Empty until the host and gateway move tickets plug in their real steps. */
export const DEFAULT_ROLE_MOVE_STEPS: RoleMoveStepRegistry = {};

export const roleMoveId = ({ role, number }: MoveReference): string => `${role}-${String(number)}`;

export type RoleMoveRunOutcome =
  | Readonly<{ outcome: "completed" | "went-back" | "removed"; removed: boolean }>
  | Readonly<{ outcome: "again" | "busy" }>
  | Readonly<{ outcome: "other-run"; id: string }>
  | Readonly<{ outcome: "failed"; message: string }>;

export type RoleMoveRunOptions = Readonly<{
  request: RoleMoveRequest;
  target: ServiceTarget;
  manager: Pick<ServiceManager, "removeSelf">;
  steps?: RoleMoveStepRegistry;
  environment?: ConfigEnvironment;
  operations?: ConfigWriteOperations;
  clock?: RetryClock;
  report?: (line: string) => void;
  /** Called right before `removeSelf` starts so the CLI can flush telemetry and treat SIGTERM as a clean exit. */
  onSelfRemoveStart?: () => Promise<void> | void;
}>;

async function takeRunnerLock(lockPath: string, clock: RetryClock): Promise<LockAttempt> {
  const signal = new AbortController().signal;
  for (let waited = 0; ; waited += MOVE_LOCK_POLL_MILLISECONDS) {
    const attempt = await tryTakeRunLock(lockPath, ROLE_MOVE_RUN_COMMAND);
    if (attempt.kind !== "busy" || attempt.holder?.command !== ROLE_MOVE_START_COMMAND || waited >= START_HANDOFF_WAIT_MILLISECONDS) {
      return attempt;
    }
    await clock.wait(MOVE_LOCK_POLL_MILLISECONDS, signal);
  }
}

async function underDecisionLock<Value>(environment: ConfigEnvironment, clock: RetryClock, work: () => Promise<Value>): Promise<Value> {
  const path = resolveRoleMoveLockPath(environment, "decision");
  const signal = new AbortController().signal;
  for (;;) {
    const held = await tryTakeRunLock(path, ROLE_MOVE_RUN_COMMAND);
    if (held.kind === "busy") {
      await clock.wait(MOVE_LOCK_POLL_MILLISECONDS, signal);
      continue;
    }
    if (held.kind !== "held") throw new Error(`Can't lock the move decision: ${held.message}.`);
    try {
      await protectInstallLock(path);
      return await work();
    } finally {
      held.lock.release();
    }
  }
}

async function removeOwnJob(
  manager: Pick<ServiceManager, "removeSelf">,
  target: ServiceTarget,
  expectedId: string,
  environment: ConfigEnvironment,
  operations: ConfigWriteOperations | undefined,
  report: (line: string) => void,
  onSelfRemoveStart?: () => Promise<void> | void,
): Promise<boolean> {
  // Re-read under the lock so a newer start that replaced the journal never loses its job.
  const current = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (current.kind === "unreadable") {
    report(`Can't read ${current.path}: ${current.cause}; keeping move job.`);
    return false;
  }
  if (current.kind === "run" && (current.run.id !== expectedId || current.run.end === null)) return false;
  if (current.kind === "run") {
    // Confirm the ended journal survived on disk before removing the job that would otherwise retry it.
    try {
      await confirmConfigFileSurvives(resolveProgramRunPath(ROLE_MOVE_RUN, environment), operations);
    } catch (error) {
      report(`Could not confirm ended journal on disk: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }
  if (manager.removeSelf === undefined) {
    report("Self-removal is not supported by this service manager.");
    return false;
  }
  await onSelfRemoveStart?.();
  const result: ServiceResult = await manager.removeSelf(target);
  if (result.outcome === "removed" || (result.outcome === "refused" && result.reason === "not-registered")) return true;
  const message = result.outcome === "failed" || result.outcome === "refused" ? result.message : result.outcome;
  report(`Could not remove move job: ${message}`);
  return false;
}

async function recordRunnerFailure(
  expectedId: string,
  message: string,
  environment: ConfigEnvironment,
  operations: ConfigWriteOperations | undefined,
  report: (line: string) => void,
): Promise<void> {
  try {
    const current = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (current.kind !== "run" || current.run.id !== expectedId || current.run.end !== null) return;
    const stepName = programRunProgress(current.run).step;
    if (stepName === null) {
      // On the way back, journal.reason says why the move turned round; never overwrite it (the log carries the line).
      if (current.run.direction === "forward") {
        await saveProgramRun({ ...current.run, reason: message }, environment, operations);
      }
      return;
    }
    const now = new Date().toISOString();
    const steps = current.run.steps.map((step) => step.name === stepName ? { ...step, reason: message, at: step.at ?? now } : step);
    await saveProgramRun({ ...current.run, steps }, environment, operations);
  } catch (error) {
    report(`Could not record failure in move journal: ${error instanceof Error ? error.message : String(error)}`);
  }
}

/**
 * One scheduled invocation of the move program. Holds the SQLite run lock across work and
 * self-removal so a concurrent `start` gets "busy" and never loses its newly registered job.
 */
export async function runRoleMove(options: RoleMoveRunOptions): Promise<RoleMoveRunOutcome> {
  const {
    request, target, manager, steps = DEFAULT_ROLE_MOVE_STEPS, environment = process.env,
    operations, clock = systemRetryClock, report = () => undefined, onSelfRemoveStart,
  } = options;
  const expectedId = roleMoveId(request);
  const lockPath = resolveRoleMoveLockPath(environment);
  const attempt = await takeRunnerLock(lockPath, clock);
  if (attempt.kind === "busy") {
    report(describeLockRefusal(attempt));
    return { outcome: "busy" };
  }
  if (attempt.kind !== "held") {
    const message = describeLockRefusal(attempt);
    report(message);
    return { outcome: "failed", message };
  }
  try {
    await protectInstallLock(lockPath);
    const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (reading.kind === "unreadable") {
      const message = `Can't read ${reading.path}: ${reading.cause}`;
      report(message);
      return { outcome: "failed", message };
    }
    if (reading.kind === "none") {
      const removed = await removeOwnJob(manager, target, expectedId, environment, operations, report, onSelfRemoveStart);
      return { outcome: "removed", removed };
    }
    if (reading.run.id !== expectedId) {
      report(`Journal belongs to ${reading.run.id}, not ${expectedId}; leaving job alone.`);
      return { outcome: "other-run", id: reading.run.id };
    }
    const removeAfterConfirmation = async () => {
      if (request.role === "host") {
        const ended = await readProgramRun(ROLE_MOVE_RUN, environment);
        if (ended.kind !== "run" || ended.run.id !== expectedId || ended.run.end === null) return false;
        try { await deliverHostMoveEnd(ended.run, environment, clock); }
        catch (error) { report(`Waiting for ${request.targetMachine} to confirm the move outcome: ${String(error)}`); return false; }
      }
      return removeOwnJob(manager, target, expectedId, environment, operations, report, onSelfRemoveStart);
    };
    if (reading.run.end !== null) {
      const removed = await removeAfterConfirmation();
      return { outcome: reading.run.end, removed };
    }
    const factory = steps[request.role];
    if (factory === undefined) {
      const message = `Moving ${request.role} is not available yet.`;
      await recordRunnerFailure(expectedId, message, environment, operations, report);
      report(message);
      return { outcome: "failed", message };
    }
    let result: Awaited<ReturnType<typeof continueRoleMove>>;
    try {
      const parts = await factory(request, { environment, report });
      const readDecision = (recordAt?: string) => readRoleMoveDecision(reading.run, environment, recordAt);
      const decision = (recordAt?: string) => underDecisionLock(environment, clock, () => readDecision(recordAt));
      const withDecision = <Result>(work: (decision: RoleMoveDecision | undefined) => Promise<Result>) =>
        underDecisionLock(environment, clock, async () => work(await readDecision()));
      const writeUnlessGoingBack = (write: () => Promise<void>) => underDecisionLock(environment, clock, async () => {
        if (await readDecision() === "go-back") throw new Error(OPERATOR_GO_BACK_REASON);
        await write();
      });
      const reportAlive = request.role === "host" ? async (signal: AbortSignal) => {
        const move = await readRunningMove(environment);
        if (move?.role === "host" && move.number === request.number && move.outcome === "started" && !signal.aborted) {
          await sendMoveProgramReport({ kind: "alive", entry: move }, environment, signal);
        }
      } : undefined;
      result = await continueRoleMove(parts, { environment, ...(operations === undefined ? {} : { operations }), clock,
        ...(reportAlive === undefined ? {} : { reportAlive }) }, { environment, decision, writeUnlessGoingBack, withDecision });
    } catch (error) {
      const message = (error instanceof Error ? error.message : String(error)) || "unknown error";
      await recordRunnerFailure(expectedId, message, environment, operations, report);
      report(message);
      return { outcome: "failed", message };
    }
    if (result === "again") return { outcome: "again" };
    const removed = await removeAfterConfirmation();
    return { outcome: result, removed };
  } finally {
    attempt.lock.release();
  }
}
