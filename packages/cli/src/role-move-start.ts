import { mkdir, readFile, rm } from "node:fs/promises";
import { join, win32 } from "node:path";
import { NEEDS_WEB_ADDRESS, SETUP_CONNECT_COMMAND } from "@cairn/contract";
import { ConfigResolutionError, loadConfig, type ConfigEnvironment } from "@cairn/contract/config";
import type { ConfigWriteOperations } from "@cairn/contract/config-writer";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { readHostMove } from "@cairn/contract/host-move";
import { gatewayMoveSourceMachine, readRecordEntries, type MoveReference } from "@cairn/contract/host-record";
import { hostInstallMode, resolveHostInstallPaths } from "@cairn/contract/install-config";
import { openProgramRun, readProgramRun, removeProgramRun, ROLE_MOVE_RUN, saveProgramRun, type ProgramRun } from "@cairn/contract/program-run";
import {
  DEFAULT_ROLE_MOVE_STEPS, describeLockRefusal, isRoleMoveServiceDefinition, protectInstallLock,
  recordedProgramArguments, resolveRoleMoveLockPath, ROLE_MOVE_SERVICE_NAME, ROLE_MOVE_START_COMMAND,
  roleMoveId, roleMoveServiceAction, roleMoveServiceSpec, roleMoveServiceTarget, roleMoveSteps, serviceName, tryTakeRunLock,
  type RoleMoveStepRegistry, type ServiceManager, type ServiceResult, type ServiceTarget,
} from "@cairn/host-service";
import type { AdmissionClock } from "./admission-probe.ts";
import { withReleaseLink, type ReleaseLinkPaths } from "./definition-root.ts";
import { hostCutoverPending } from "./host-install-cutover.ts";
import { installProgressClock, installWait, type InstallProgress } from "./install-progress.ts";
import type { Output } from "./tracked-work-rollback.ts";

const FIRST_PLAN_WAIT_MILLISECONDS = 30_000;
const FIRST_PLAN_POLL_MILLISECONDS = 250;

export async function refuseLocalRoleMove(environment: ConfigEnvironment, warn: Output["warn"]): Promise<boolean> {
  try {
    const config = await loadConfig({ environment });
    if (hostInstallMode(config) !== "local") {
      if (!await hostCutoverPending(resolveHostInstallPaths(environment, config.daemon.nodeId))) return false;
      warn(`Finish adding the web address with ${SETUP_CONNECT_COMMAND} first.`);
      return true;
    }
  } catch (error) {
    if (error instanceof ConfigResolutionError && error.failure === "missing") return false;
    throw error;
  }
  warn(`${NEEDS_WEB_ADDRESS}. Run ${SETUP_CONNECT_COMMAND} first.`);
  return true;
}

type RoleMoveStartRequest = Readonly<{
  role: MoveReference["role"];
  targetMachine: string;
}>;

type RoleMoveStartContext = Output & Readonly<{
  environment: ConfigEnvironment;
  platform: NodeJS.Platform;
  nodeProgram: string;
  cliPath: string;
  serviceName?: string;
  launchersDirectory?: string;
  manager: Pick<ServiceManager, "inspect" | "register" | "remove">;
  steps?: RoleMoveStepRegistry;
  writeOperations?: ConfigWriteOperations;
  clock?: RetryClock;
  progress?: InstallProgress;
  progressClock?: Pick<AdmissionClock, "now" | "schedule">;
  waitTimeoutMilliseconds?: number;
  pollIntervalMilliseconds?: number;
  releaseLink?: ReleaseLinkPaths;
}>;

type MoveJobRemoval = Readonly<{ ok: true; removed: boolean }> | Readonly<{ ok: false; message: string }>;

const secondsText = (milliseconds: number): string => {
  const seconds = Math.max(1, Math.ceil(milliseconds / 1_000));
  return `${String(seconds)} ${seconds === 1 ? "second" : "seconds"}`;
};

function serviceError(result: ServiceResult): string {
  return result.outcome === "failed" || result.outcome === "refused" ? result.message : `unexpected outcome: ${result.outcome}`;
}

async function removeOptionalFile(path: string, label: string): Promise<Readonly<{ ok: true; removed: boolean }> | Readonly<{ ok: false; message: string }>> {
  try {
    await rm(path);
    return { ok: true, removed: true };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, removed: false };
    return { ok: false, message: `could not remove leftover ${label} ${path}: ${error instanceof Error ? error.message : String(error)}` };
  }
}

/** Clears leftover Windows move launcher or interval seed files when the task is gone or just removed. */
async function clearWindowsMoveLeftovers(
  target: ServiceTarget,
  launchersDirectory: string | undefined,
  verifyLauncher: boolean,
): Promise<MoveJobRemoval> {
  if (target.kind !== "windows-task" || launchersDirectory === undefined) return { ok: true, removed: false };
  const launcherPath = /^[A-Za-z]:\\/u.test(launchersDirectory)
    ? win32.join(launchersDirectory, `${target.taskName}.ps1`)
    : join(launchersDirectory, `${target.taskName}.ps1`);
  const intervalPath = `${launcherPath}.interval`;
  let removedAny = false;
  if (verifyLauncher) {
    try {
      const text = await readFile(launcherPath, "utf8");
      const args = recordedProgramArguments([{ path: launcherPath, text }], "windows-task");
      if (args === undefined || args.length < 3 || args[1] !== "role-move" || args[2] !== roleMoveServiceAction(serviceName(target))) {
        return { ok: false, message: `a leftover launcher at ${launcherPath} is not Cairn's move program.` };
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { ok: false, message: `can't read leftover launcher ${launcherPath}: ${error instanceof Error ? error.message : String(error)}` };
      }
    }
  }
  const launcher = await removeOptionalFile(launcherPath, "launcher");
  if (!launcher.ok) return launcher;
  removedAny ||= launcher.removed;
  const interval = await removeOptionalFile(intervalPath, "interval seed");
  if (!interval.ok) return interval;
  return { ok: true, removed: removedAny || interval.removed };
}

/** Removes our own move service from outside and confirms it is absent. Foreign or unreadable jobs are refused. */
export async function removeOwnedMoveJob(
  manager: Pick<ServiceManager, "inspect" | "remove">,
  target: ServiceTarget,
  windowsLaunchersDirectory?: string,
  ifRegistered?: string,
): Promise<MoveJobRemoval> {
  const inspected = await manager.inspect(target);
  if (inspected.status === "absent") return clearWindowsMoveLeftovers(target, windowsLaunchersDirectory, true);
  if (inspected.status === "unreadable") return { ok: false, message: `can't check the move service: ${inspected.message}` };
  if (!isRoleMoveServiceDefinition(inspected.definitions, target.kind, serviceName(target))) {
    return { ok: false, message: `a service named ${serviceName(target)} is already registered, and it is not Cairn's move program.` };
  }
  if (ifRegistered !== undefined && inspected.loaded) return { ok: false, message: ifRegistered };
  const removed = await manager.remove(target, inspected.definitions);
  if (removed.outcome !== "removed" && !(removed.outcome === "refused" && removed.reason === "not-registered")) {
    return { ok: false, message: `could not remove the move service: ${serviceError(removed)}` };
  }
  const after = await manager.inspect(target);
  if (after.status === "unreadable") return { ok: false, message: `can't confirm the move service is gone: ${after.message}` };
  if (after.status !== "absent") return { ok: false, message: `the move service ${serviceName(target)} is still present after removal.` };
  const leftovers = await clearWindowsMoveLeftovers(target, windowsLaunchersDirectory, false);
  if (!leftovers.ok) return leftovers;
  return { ok: true, removed: true };
}

type MoveWaitContext = Readonly<{ progress?: InstallProgress; print: (line: string) => void; elapsed: true; heartbeat: true }>;

async function checkExistingRun(
  manager: Pick<ServiceManager, "inspect">,
  target: ServiceTarget,
  environment: ConfigEnvironment,
  waitContext: MoveWaitContext,
  waitClock: Pick<AdmissionClock, "now" | "schedule">,
  warn: (line: string) => void,
): Promise<Readonly<{ ok: true; previousEnded?: ProgramRun }> | Readonly<{ ok: false }>> {
  const current = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (current.kind === "unreadable") {
    warn(`Can't start move: can't read ${current.path}: ${current.cause}. See: cairn role-move status`);
    return { ok: false };
  }
  if (current.kind === "run" && current.run.end === null) {
    const inspected = await installWait(
      waitContext,
      "checking the move service",
      waitClock,
      () => manager.inspect(target),
      (result) => result.status !== "unreadable",
    );
    if (inspected.status === "absent" || (inspected.status === "present" && !inspected.loaded)) {
      warn(`Can't start move: ${current.run.id} is open, no program behind it. Clear it with: cairn role-move end`);
    } else {
      warn(`Can't start move: ${current.run.id} is still open. See: cairn role-move status`);
    }
    return { ok: false };
  }
  return current.kind === "run" ? { ok: true, previousEnded: current.run } : { ok: true };
}

async function rollbackAfterFailedRegister(
  manager: Pick<ServiceManager, "inspect">,
  target: ServiceTarget,
  id: string,
  previousEnded: ProgramRun | undefined,
  environment: ConfigEnvironment,
  writeOperations: ConfigWriteOperations | undefined,
  waitContext: MoveWaitContext,
  waitClock: Pick<AdmissionClock, "now" | "schedule">,
  warn: (line: string) => void,
): Promise<void> {
  // Only roll back the journal when the job is confirmed absent, so a live job never outlives its journal.
  let confirmedAbsent = false;
  let inspectError: string | undefined;
  try {
    const after = await installWait(
      waitContext,
      "checking the move service",
      waitClock,
      () => manager.inspect(target),
      (result) => result.status === "absent",
    );
    confirmedAbsent = after.status === "absent";
    if (after.status === "unreadable") inspectError = after.message;
  } catch (error) {
    inspectError = error instanceof Error ? error.message : String(error);
  }
  if (!confirmedAbsent) {
    const detail = inspectError === undefined ? "" : ` (${inspectError})`;
    warn(`The move service may still be registered${detail}, so the journal for ${id} was kept. Clear it with: cairn role-move end`);
    return;
  }
  try {
    if (previousEnded !== undefined) await saveProgramRun(previousEnded, environment, writeOperations);
    else await removeProgramRun(ROLE_MOVE_RUN, environment);
  } catch (error) {
    warn(`Could not roll back the journal for ${id}: ${error instanceof Error ? error.message : String(error)}. Clear it with: cairn role-move end`);
  }
}

/**
 * Starts a move under the move lock: clears any leftover owned job, opens the journal, registers the
 * 60-second service (rolling back only if the job is confirmed absent), then waits for this move's first plan.
 */
export async function startRoleMove(request: RoleMoveStartRequest, context: RoleMoveStartContext): Promise<number> {
  const {
    environment, platform, nodeProgram, cliPath, manager, steps = DEFAULT_ROLE_MOVE_STEPS,
    writeOperations, clock = systemRetryClock, progress, progressClock,
    waitTimeoutMilliseconds = FIRST_PLAN_WAIT_MILLISECONDS,
    pollIntervalMilliseconds = FIRST_PLAN_POLL_MILLISECONDS, releaseLink, print, warn,
  } = context;
  const factory = steps[request.role];
  if (factory === undefined) {
    warn(`Moving ${request.role} is not available yet.`);
    return 1;
  }

  const lockPath = resolveRoleMoveLockPath(environment);
  const attempt = await tryTakeRunLock(lockPath, ROLE_MOVE_START_COMMAND);
  if (attempt.kind === "busy") {
    warn(attempt.holder !== undefined
      ? `Can't start move: ${attempt.holder.command} is running.`
      : "Can't start move: another move start or program is running.");
    return 1;
  }
  if (attempt.kind !== "held") {
    warn(`Can't start move: ${describeLockRefusal(attempt)}.`);
    return 1;
  }

  let opened: ProgramRun;
  try {
    await protectInstallLock(lockPath);
    const target: ServiceTarget = roleMoveServiceTarget(platform, context.serviceName ?? ROLE_MOVE_SERVICE_NAME);
    const waitContext: MoveWaitContext = { ...(progress === undefined ? {} : { progress }), print, elapsed: true, heartbeat: true };
    const waitClock = progressClock ?? installProgressClock;
    const existing = await checkExistingRun(manager, target, environment, waitContext, waitClock, warn);
    if (!existing.ok) return 1;

    const entries = await readRecordEntries(environment);
    const running = entries.find(({ outcome }) => outcome === "open" || outcome === "started");
    if (running !== undefined) {
      warn(`Can't start move: moving ${running.role} to ${running.machine} (number ${String(running.number)}) is ${running.outcome}. See: cairn role-move status`);
      return 1;
    }

    const paths = resolveHostInstallPaths(environment, "");
    const launchersDir = platform === "win32" ? (context.launchersDirectory ?? join(paths.cairnState, "launchers")) : undefined;
    const cleared = await installWait(
      waitContext,
      "removing the previous move service",
      waitClock,
      () => removeOwnedMoveJob(manager, target, launchersDir),
      (result) => result.ok,
    );
    if (!cleared.ok) {
      warn(`Can't start move: ${cleared.message}`);
      return 1;
    }

    const number = (entries.findLast(({ role }) => role === request.role)?.number ?? 0) + 1;
    const old = request.role === "gateways" ? await gatewayMoveSourceMachine(entries, environment) : undefined;
    if (old === request.targetMachine) {
      warn("The gateway already runs there.");
      return 1;
    }
    const gatewayPair = old === undefined ? undefined : { old, destination: request.targetMachine };
    const id = roleMoveId({ role: request.role, number });
    const parts = await factory({ role: request.role, targetMachine: request.targetMachine, number }, { environment, report: () => undefined });
    const stepNames = roleMoveSteps(parts).map(({ name }) => name);
    await mkdir(paths.logDirectory, { recursive: true, mode: 0o700 });
    opened = await openProgramRun({ run: ROLE_MOVE_RUN, id, steps: stepNames, ...(gatewayPair === undefined ? {} : { gatewayPair }) }, environment, writeOperations);

    const logPath = platform === "win32" ? win32.join(paths.logDirectory, "role-move.log") : join(paths.logDirectory, "role-move.log");
    const spec = withReleaseLink(roleMoveServiceSpec({
      target, nodeProgram, cliPath, role: request.role, targetMachine: request.targetMachine, number,
      homeDirectory: paths.home, logPath,
      ...(environment.XDG_CONFIG_HOME === undefined ? {} : { configHome: environment.XDG_CONFIG_HOME }),
      ...(environment.XDG_STATE_HOME === undefined ? {} : { stateHome: environment.XDG_STATE_HOME }),
    }), releaseLink);

    const registration = await installWait(
      waitContext,
      `registering move service for ${id}`,
      waitClock,
      async (): Promise<Readonly<{ ok: true }> | Readonly<{ ok: false; message: string }>> => {
        try {
          const registered = await manager.register(spec);
          return registered.outcome === "registered" ? { ok: true } : { ok: false, message: serviceError(registered) };
        } catch (error) {
          return { ok: false, message: error instanceof Error ? error.message : String(error) };
        }
      },
      (result) => result.ok,
    );
    if (!registration.ok) {
      warn(`Can't register move service: ${registration.message}`);
      await rollbackAfterFailedRegister(manager, target, id, existing.previousEnded, environment, writeOperations, waitContext, waitClock, warn);
      return 1;
    }
  } finally {
    attempt.lock.release();
  }

  return waitForFirstPlan({
    id: opened.id, startedAtMs: Date.parse(opened.startedAt), role: request.role, targetMachine: request.targetMachine,
    environment, clock, ...(progress === undefined ? {} : { progress }), ...(progressClock === undefined ? {} : { progressClock }),
    waitTimeoutMilliseconds, pollIntervalMilliseconds, print, warn,
  });
}

async function pollFirstPlanOnce(options: Readonly<{
  id: string;
  startedAtMs: number;
  role: MoveReference["role"];
  targetMachine: string;
  environment: ConfigEnvironment;
  print: (line: string) => void;
  warn: (line: string) => void;
}>): Promise<number | undefined> {
  const { id, startedAtMs, role, targetMachine, environment, print, warn } = options;
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (reading.kind === "none") {
    warn(`The journal for ${id} is gone.`);
    return 1;
  }
  if (reading.kind === "unreadable") {
    warn(`Can't read ${reading.path}: ${reading.cause}`);
    return 1;
  }
  if (reading.run.id !== id) {
    warn(`Another move (${reading.run.id}) replaced ${id}.`);
    return 1;
  }
  if (reading.run.end === "went-back") {
    warn(`${id} went back before a plan: ${reading.run.reason ?? "unknown reason"}`);
    return 1;
  }
  if (reading.run.end === "completed") {
    print(`${id} is done.`);
    return 0;
  }
  let shown: Awaited<ReturnType<typeof readHostMove>>;
  try {
    shown = await readHostMove(environment);
  } catch (error) {
    warn(`Can't read the move plan: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
  if (shown !== undefined && shown.plan.role === role && shown.plan.to.nodeId === targetMachine && Date.parse(shown.plan.madeAt) >= startedAtMs) {
    print(`Plan ready for ${id}. Look later with: cairn role-move status`);
    return 0;
  }
  return undefined;
}

async function waitForFirstPlan(options: Readonly<{
  id: string;
  startedAtMs: number;
  role: MoveReference["role"];
  targetMachine: string;
  environment: ConfigEnvironment;
  clock: RetryClock;
  progress?: InstallProgress;
  progressClock?: Pick<AdmissionClock, "now" | "schedule">;
  waitTimeoutMilliseconds: number;
  pollIntervalMilliseconds: number;
  print: (line: string) => void;
  warn: (line: string) => void;
}>): Promise<number> {
  const { id, startedAtMs, role, targetMachine, environment, clock, progress, progressClock, waitTimeoutMilliseconds, pollIntervalMilliseconds, print, warn } = options;
  const waitLabel = secondsText(waitTimeoutMilliseconds);
  print(`Started ${id}. Waiting up to ${waitLabel} for the first plan (later: cairn role-move status).`);
  return installWait(
    { ...(progress === undefined ? {} : { progress }), print, elapsed: true, heartbeat: true },
    `waiting for the first plan for ${id}`,
    progressClock ?? installProgressClock,
    async (endLine) => {
      const finishPrint = (line: string) => { endLine(); print(line); };
      const finishWarn = (line: string) => { endLine(); warn(line); };
      const deadline = clock.now() + waitTimeoutMilliseconds;
      const signal = new AbortController().signal;
      for (;;) {
        const settled = await pollFirstPlanOnce({ id, startedAtMs, role, targetMachine, environment, print: finishPrint, warn: finishWarn });
        if (settled !== undefined) return settled;
        if (clock.now() >= deadline) {
          finishWarn(`Stopped waiting after ${waitLabel}; no plan yet. Look later with: cairn role-move status`);
          return 1;
        }
        const remaining = deadline - clock.now();
        await clock.wait(Math.min(pollIntervalMilliseconds, Math.max(1, remaining)), signal);
      }
    },
    (code) => code === 0,
  );
}
