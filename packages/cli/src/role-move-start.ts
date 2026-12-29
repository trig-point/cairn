import { mkdir } from "node:fs/promises";
import { join, win32 } from "node:path";
import type { ConfigEnvironment } from "@cairn/contract/config";
import type { ConfigWriteOperations } from "@cairn/contract/config-writer";
import { systemRetryClock, type RetryClock } from "@cairn/contract/connect-retry";
import { readHostMove } from "@cairn/contract/host-move";
import { readRecordEntries, type MoveReference } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { openProgramRun, readProgramRun, removeProgramRun, ROLE_MOVE_RUN } from "@cairn/contract/program-run";
import {
  DEFAULT_ROLE_MOVE_STEPS, describeLockRefusal, protectInstallLock, resolveRoleMoveLockPath, ROLE_MOVE_SERVICE_NAME,
  ROLE_MOVE_START_COMMAND, roleMoveId, roleMoveServiceSpec, roleMoveServiceTarget, roleMoveSteps, tryTakeRunLock,
  type RoleMoveStepRegistry, type ServiceManager, type ServiceTarget,
} from "@cairn/host-service";
import { withReleaseLink, type ReleaseLinkPaths } from "./definition-root.ts";
import type { Output } from "./tracked-work-rollback.ts";

export const FIRST_PLAN_WAIT_MILLISECONDS = 30_000;
const FIRST_PLAN_POLL_MILLISECONDS = 250;

export type RoleMoveStartRequest = Readonly<{
  role: MoveReference["role"];
  targetMachine: string;
  serviceName?: string;
}>;

export type RoleMoveStartContext = Output & Readonly<{
  environment: ConfigEnvironment;
  platform: NodeJS.Platform;
  nodeProgram: string;
  cliPath: string;
  manager: Pick<ServiceManager, "register">;
  steps?: RoleMoveStepRegistry;
  writeOperations?: ConfigWriteOperations;
  clock?: RetryClock;
  waitTimeoutMilliseconds?: number;
  pollIntervalMilliseconds?: number;
  releaseLink?: ReleaseLinkPaths;
}>;

const secondsText = (milliseconds: number): string => {
  const seconds = Math.max(1, Math.ceil(milliseconds / 1_000));
  return `${String(seconds)} ${seconds === 1 ? "second" : "seconds"}`;
};

function registrationError(result: Awaited<ReturnType<ServiceManager["register"]>>): string {
  return result.outcome === "failed" || result.outcome === "refused" ? result.message : `unexpected outcome: ${result.outcome}`;
}

/**
 * Starts a move by opening its journal and registering the 60-second service under the move lock,
 * rolling back the journal if registration fails, then waits for the first plan or early go-back.
 */
export async function startRoleMove(request: RoleMoveStartRequest, context: RoleMoveStartContext): Promise<number> {
  const {
    environment, platform, nodeProgram, cliPath, manager, steps = DEFAULT_ROLE_MOVE_STEPS,
    writeOperations, clock = systemRetryClock, waitTimeoutMilliseconds = FIRST_PLAN_WAIT_MILLISECONDS,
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
    warn("Can't start move: another move start or program is running.");
    return 1;
  }
  if (attempt.kind !== "held") {
    warn(`Can't start move: ${describeLockRefusal(attempt)}.`);
    return 1;
  }

  let id: string;
  let number: number;
  try {
    await protectInstallLock(lockPath);
    const current = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (current.kind === "unreadable") {
      warn(`Can't start move: can't read ${current.path}: ${current.cause}. See cairn role-move status or clear it with: cairn role-move end`);
      return 1;
    }
    if (current.kind === "run" && current.run.end === null) {
      warn(`Can't start move: ${current.run.id} is still open. Clear it with: cairn role-move end`);
      return 1;
    }
    const entries = await readRecordEntries(environment);
    const running = entries.find(({ outcome }) => outcome === "open" || outcome === "started");
    if (running !== undefined) {
      warn(`Can't start move: moving ${running.role} to ${running.machine} (number ${String(running.number)}) is ${running.outcome}. See: cairn role-move status`);
      return 1;
    }
    number = (entries.findLast(({ role }) => role === request.role)?.number ?? 0) + 1;
    id = roleMoveId({ role: request.role, number });
    const parts = await factory({ role: request.role, targetMachine: request.targetMachine, number }, { environment, report: () => undefined });
    const stepNames = roleMoveSteps(parts).map(({ name }) => name);
    const paths = resolveHostInstallPaths(environment, "");
    await mkdir(paths.logDirectory, { recursive: true, mode: 0o700 });
    await openProgramRun({ run: ROLE_MOVE_RUN, id, steps: stepNames }, environment, writeOperations);

    const target: ServiceTarget = roleMoveServiceTarget(platform, request.serviceName ?? ROLE_MOVE_SERVICE_NAME);
    const logPath = platform === "win32" ? win32.join(paths.logDirectory, "role-move.log") : join(paths.logDirectory, "role-move.log");
    const spec = withReleaseLink(roleMoveServiceSpec({
      target, nodeProgram, cliPath, role: request.role, targetMachine: request.targetMachine, number,
      homeDirectory: paths.home, logPath,
      ...(environment.XDG_CONFIG_HOME === undefined ? {} : { configHome: environment.XDG_CONFIG_HOME }),
      ...(environment.XDG_STATE_HOME === undefined ? {} : { stateHome: environment.XDG_STATE_HOME }),
    }), releaseLink);

    let registered: Awaited<ReturnType<ServiceManager["register"]>>;
    try {
      registered = await manager.register(spec);
    } catch (error) {
      await removeProgramRun(ROLE_MOVE_RUN, environment);
      warn(`Can't register move service: ${error instanceof Error ? error.message : String(error)}`);
      return 1;
    }
    if (registered.outcome !== "registered") {
      await removeProgramRun(ROLE_MOVE_RUN, environment);
      warn(`Can't register move service: ${registrationError(registered)}`);
      return 1;
    }
  } finally {
    attempt.lock.release();
  }

  return waitForFirstPlan({ id, role: request.role, targetMachine: request.targetMachine, environment, clock, waitTimeoutMilliseconds, pollIntervalMilliseconds, print, warn });
}

async function waitForFirstPlan(options: Readonly<{
  id: string;
  role: MoveReference["role"];
  targetMachine: string;
  environment: ConfigEnvironment;
  clock: RetryClock;
  waitTimeoutMilliseconds: number;
  pollIntervalMilliseconds: number;
  print: (line: string) => void;
  warn: (line: string) => void;
}>): Promise<number> {
  const { id, role, targetMachine, environment, clock, waitTimeoutMilliseconds, pollIntervalMilliseconds, print, warn } = options;
  const waitLabel = secondsText(waitTimeoutMilliseconds);
  print(`Started ${id}. Waiting up to ${waitLabel} for the first plan (later: cairn role-move status).`);
  const deadline = clock.now() + waitTimeoutMilliseconds;
  const signal = new AbortController().signal;
  for (;;) {
    const shown = await readHostMove(environment).catch((error: unknown) => {
      if (error instanceof Error) return undefined;
      throw error;
    });
    if (shown !== undefined && shown.plan.role === role && shown.plan.to.nodeId === targetMachine) {
      print(`Plan ready for ${id}. Look later with: cairn role-move status`);
      return 0;
    }
    const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (reading.kind === "run" && reading.run.id === id) {
      if (reading.run.end === "went-back") {
        warn(`${id} went back before a plan: ${reading.run.reason ?? "unknown reason"}`);
        return 1;
      }
      if (reading.run.end === "completed") {
        print(`${id} is done.`);
        return 0;
      }
    }
    if (clock.now() >= deadline) {
      warn(`Stopped waiting after ${waitLabel}; no plan yet. Look later with: cairn role-move status`);
      return 1;
    }
    const remaining = deadline - clock.now();
    await clock.wait(Math.min(pollIntervalMilliseconds, Math.max(1, remaining)), signal);
  }
}
