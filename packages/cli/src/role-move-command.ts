import { realpathSync } from "node:fs";
import { join, win32 } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import type { ConfigEnvironment } from "@cairn/contract/config";
import { nodeConfigWriteOperations, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import type { RetryClock } from "@cairn/contract/connect-retry";
import { CLEANUP_GATEWAYS, DISCARD_GATEWAY_ROLE_PLAN, GATEWAY_ROLE_CLEANUP_COMMAND } from "@cairn/contract/gateway-move-state";
import { isMoveReplaced, readGatewayRestart, removeHostMove, removeMoveAnswer, removeMoveQuestion, removeMoveView, removeMoveYes } from "@cairn/contract/host-move";
import { configuredNodeId, isSameMove, moveRecordHolder, readMoveRefusal, readRecordEntries, readRunningMove, recordGuide, recordLostMove, recordMoveOutcome, UnreadableHostFile, type HostRecordEntry, type MoveReference } from "@cairn/contract/host-record";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { archiveDamagedProgramRun, canStillStartASide, endMoveByHand, journalMatchesMove, PROGRAM_RUN_SILENT_AFTER_MILLISECONDS, programRunProgress, programRunSeenAt, readProgramRun, readRoleMoveDecision, removeProgramRun, removeRoleMoveDecision, ROLE_MOVE_RUN, roleMoveStarted, saveRoleMoveDecision, type ProgramRun, type RoleMoveDecision } from "@cairn/contract/program-run";
import {
  createLaunchdServiceManager, createWindowsTaskServiceManager, DEFAULT_ROLE_MOVE_STEPS, describeLockRefusal,
  GATEWAY_RESTART_BUSY_EXIT, GATEWAY_RESTART_CANCEL, GATEWAY_RESTART_INSPECT, GATEWAY_RESTART_REGISTER, GATEWAY_RESTART_SERVICE_NAME, GATEWAY_RESTART_WORKER, withMoveInstallLocks, roleMoveServiceSpec,
  MoveInstallBusy, protectInstallLock, readRunLockHolder, resolveRoleMoveLockPath, ROLE_MOVE_SERVICE_NAME, roleMoveId, roleMoveServiceTarget,
  runRoleMove, tryTakeRunLock, type LockRefusal, type RoleMoveStepRegistry, type ServiceManager, type ServiceTarget,
} from "@cairn/host-service";
import type { AdmissionClock } from "./admission-probe.ts";
import { emitCommandRun } from "./command-telemetry.ts";
import { definitionRoot, withReleaseLink, type ReleaseLinkPaths } from "./definition-root.ts";
import { installProgressClock, installWait, type InstallProgress } from "./install-progress.ts";
import { ReleaseLinkError, type ReleaseLinkFileSystem } from "./release-link.ts";
import { refuseLocalRoleMove, removeOwnedMoveJob, startRoleMove } from "./role-move-start.ts";
import { markGatewayRestartEnded, reconcileGatewayRestart, registerGatewayRestart, runGatewayRestart, withGatewayRestartLock } from "./gateway-restart-job.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { removeGatewayCheckHelpers } from "./gateway-move-check-helpers.ts";
import { hostWriteOperations } from "./install-host.ts";
import type { GatewayRoleRestart } from "./gateway-role-restart.ts";
import { cleanEndedGatewayRolePlan } from "./gateway-move-role-step.ts";
import { gatewayRoleErrorKind, RoleRefusal } from "./gateway-role-files.ts";
import { MemberHandoffPending } from "./member-handoff-guard.ts";
import type { Output } from "./tracked-work-rollback.ts";

const ROLE_MOVE_END_COMMAND = "cairn role-move end";
const ROLE_MOVE_STATUS_COMMAND = "cairn role-move status";
const ROLE_MOVE_END_WAIT_COMMAND = "cairn role-move end-wait";
const RECOVER_OPEN_FLAG = "--recover-open";
const NEW_LOST_FLAG = "--new-lost";
const lostMoveCommand = `${ROLE_MOVE_END_COMMAND} ${NEW_LOST_FLAG}`;
const endWaitReference = ({ id, startedAt }: ProgramRun, recordAt: string): string => `${id}@${startedAt}@${recordAt}`;
const recoveryReference = (move: HostRecordEntry): string => `${roleMoveId(move)}@${move.at}`;

export const ROLE_MOVE_USAGE = `  cairn role-move <status|go-back|end-wait <move>|end [--give-up <move>|${RECOVER_OPEN_FLAG} <id@recordAt>|${NEW_LOST_FLAG} [<id@recordAt>]|${CLEANUP_GATEWAYS}|${DISCARD_GATEWAY_ROLE_PLAN}]|start --role <host|gateways> --to <machine>> (a move of the host or the gateways on this machine)`;

type Context = Output & Readonly<{
  environment: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  repositoryRoot?: string;
  releaseLinkFs?: ReleaseLinkFileSystem;
  nodeProgram?: string;
  cliPath?: string;
  serviceName?: string;
  agentsDirectory?: string;
  launchersDirectory?: string;
  manager?: ServiceManager;
  steps?: RoleMoveStepRegistry;
  writeOperations?: ConfigWriteOperations;
  clock?: RetryClock;
  progress?: InstallProgress;
  progressClock?: Pick<AdmissionClock, "now" | "schedule">;
  waitTimeoutMilliseconds?: number;
  pollIntervalMilliseconds?: number;
  now?: () => number;
  ask?: (question: string) => Promise<boolean>;
  emitTelemetry?: typeof emitCommandRun;
  exit?: (code: number) => void;
  checkDocker?: ModelGatewayDockerAdapter;
  isTaskRunning?: Parameters<typeof withMoveInstallLocks>[4];
  restartGateways?: () => Promise<GatewayRoleRestart>;
}>;

export async function runRoleMoveCommand(args: readonly string[], context: Context): Promise<number> {
  const started = process.hrtime.bigint();
  let exitCode = 1;
  let telemetrySent = false;
  const emitTelemetryOnce = async (code: number): Promise<void> => {
    if (telemetrySent) return;
    telemetrySent = true;
    await (context.emitTelemetry ?? emitCommandRun)("role-move-command.ts", started, code, context.environment);
  };
  try {
    switch (parseRoleMoveAction(args, context.warn)) {
      case GATEWAY_RESTART_CANCEL:
      case GATEWAY_RESTART_INSPECT:
      case GATEWAY_RESTART_REGISTER:
      case GATEWAY_RESTART_WORKER: return exitCode = await gatewayRestartCommand(args[0]!, args[1]!, context, emitTelemetryOnce);
      case "start": return exitCode = await runStart(args.slice(1), context);
      case "run": return exitCode = await runWorker(args.slice(1), context, emitTelemetryOnce);
      case "go-back": return exitCode = await decideMove(context, "go-back");
      case "end-wait": return exitCode = await decideMove(context, "end-wait", args[1]);
      case "status": return exitCode = await showMove(context);
      case "end": return exitCode = args[1] === CLEANUP_GATEWAYS || args[1] === DISCARD_GATEWAY_ROLE_PLAN
        ? await cleanupGatewayMove(context, args[1] === DISCARD_GATEWAY_ROLE_PLAN) : await endMove(context, args[1], args[2]);
      default: return exitCode = 64;
    }
  } catch (error) {
    context.warn(error instanceof Error ? error.message : String(error));
    if (error instanceof UnreadableHostFile && args[0] === "status") context.warn(`See ${recordGuide("gateways")}`);
    if (args[0] === "go-back" || args[0] === "end-wait") context.warn(`Check the move with ${ROLE_MOVE_STATUS_COMMAND}.`);
    return exitCode;
  } finally { await emitTelemetryOnce(exitCode); }
}

function parseRoleMoveAction(args: readonly string[], warn: Context["warn"]) {
  const [action, flag] = args;
  switch (action) {
    case GATEWAY_RESTART_CANCEL:
    case GATEWAY_RESTART_INSPECT:
    case GATEWAY_RESTART_REGISTER:
    case GATEWAY_RESTART_WORKER:
      if (args.length === 2) return action;
      break;
    case "start":
    case "run":
      return action;
    case "go-back":
      if (args.length === 1) return action;
      warn("Use cairn role-move go-back without arguments.");
      return undefined;
    case "end-wait":
      if (args.length === 2 && /^(host|gateways)-[1-9]\d*@[^@\s]+@[^@\s]+$/u.test(flag ?? "")) return action;
      warn(`Use ${ROLE_MOVE_END_WAIT_COMMAND} <move>. Copy the full move reference from ${ROLE_MOVE_STATUS_COMMAND}.`);
      return undefined;
    case "status":
      if (args.length === 1) return action;
      break;
    case "end":
      if (args.length === 1 || (args.length === 3 && (flag === "--give-up" || flag === RECOVER_OPEN_FLAG))) return action;
      if (args.length === 2 && (flag === CLEANUP_GATEWAYS || flag === DISCARD_GATEWAY_ROLE_PLAN)) return action;
      if (flag === NEW_LOST_FLAG && (args.length === 2 || args.length === 3)) return action;
      break;
  }
  warn(ROLE_MOVE_USAGE);
  return undefined;
}

async function gatewayRestartCommand(action: string, payload: string, context: Context, emitTelemetryOnce: (code: number) => Promise<void>): Promise<number> {
  const { environment, platform = process.platform } = context;
  if (!hasServiceManager(context)) throw new Error("Gateway restart jobs require launchd or Task Scheduler.");
  const target = roleMoveServiceTarget(platform, GATEWAY_RESTART_SERVICE_NAME);
  const manager = serviceManagerFor(context);
  const writes = hostWriteOperations({ platform, ...(context.writeOperations === undefined ? {} : { writeOperations: context.writeOperations }) });
  const paths = resolveHostInstallPaths(environment, "");
  const options = { environment, manager, target, writes, launchers: context.launchersDirectory ?? join(paths.cairnState, "launchers") };
  if (action === GATEWAY_RESTART_INSPECT || action === GATEWAY_RESTART_CANCEL) {
    return reconcileGatewayRestart(payload, action === GATEWAY_RESTART_CANCEL, options);
  }
  return withMoveInstallLocks(environment, "cairn role-move restart", async () => {
    if (action === GATEWAY_RESTART_WORKER) {
      const restart = context.restartGateways;
      if (restart === undefined) throw new Error("Gateway restart is unavailable.");
      await duringSelfRemoval(context, emitTelemetryOnce, onSelfRemoveStart => runGatewayRestart(payload, options, restart, onSelfRemoveStart));
      return 0;
    }
    const entry = resolveMoveEntry(context);
    if ("error" in entry) throw new Error(entry.error);
    const spec = withReleaseLink(roleMoveServiceSpec({
      cliPath: entry.cliPath, target, nodeProgram: context.nodeProgram ?? process.execPath, homeDirectory: paths.home,
      restartPayload: payload, logPath: join(paths.logDirectory, "gateway-restart.log"),
      ...(environment.XDG_CONFIG_HOME === undefined ? {} : { configHome: environment.XDG_CONFIG_HOME }),
      ...(environment.XDG_STATE_HOME === undefined ? {} : { stateHome: environment.XDG_STATE_HOME }),
    }), entry.releaseLink);
    await registerGatewayRestart(payload, options, spec);
    return 0;
  }, platform);
}

function parseRole(value: string | undefined): MoveReference["role"] | undefined {
  return value === "host" || value === "gateways" ? value : undefined;
}

function hasServiceManager(context: Context): boolean {
  return context.manager !== undefined || context.platform === "darwin" || context.platform === "win32";
}

function moveTarget(context: Context): ServiceTarget {
  return roleMoveServiceTarget(context.platform ?? process.platform, context.serviceName ?? ROLE_MOVE_SERVICE_NAME);
}

function serviceManagerFor(context: Context): ServiceManager {
  if (context.manager !== undefined) return context.manager;
  const platform = context.platform ?? process.platform;
  const paths = resolveHostInstallPaths(context.environment, "");
  if (platform === "win32") return createWindowsTaskServiceManager({ launcherDirectory: win32.join(paths.cairnState, "launchers") });
  return createLaunchdServiceManager({ agentsDirectory: context.agentsDirectory ?? join(paths.home, "Library", "LaunchAgents") });
}

/** Resolves the CLI entry and optional Windows `releases\current` link, matching host services. */
function resolveMoveEntry(context: Context): Readonly<{ cliPath: string; releaseLink?: ReleaseLinkPaths }> | Readonly<{ error: string }> {
  const platform = context.platform ?? process.platform;
  if (context.repositoryRoot !== undefined) {
    let resolved: ReturnType<typeof definitionRoot>;
    try {
      resolved = definitionRoot(
        { platform, repositoryRoot: context.repositoryRoot, environment: context.environment },
        context.releaseLinkFs,
      );
    } catch (error) {
      if (error instanceof ReleaseLinkError) return { error: error.message };
      throw error;
    }
    const defaultCli = platform === "win32"
      ? win32.join(resolved.root, "packages", "cli", "dist", "bin.js")
      : join(resolved.root, "packages", "cli", "dist", "bin.js");
    if (resolved.link === undefined) return { cliPath: context.cliPath ?? defaultCli };
    const releasePrefix = `${resolved.link.release.toLowerCase()}\\`;
    const cliPath = context.cliPath === undefined ? defaultCli
      : context.cliPath.toLowerCase().startsWith(releasePrefix)
        ? `${resolved.link.current}${context.cliPath.slice(resolved.link.release.length)}`
        : context.cliPath;
    return { cliPath, releaseLink: resolved.link };
  }
  const cliPath = context.cliPath ?? (process.argv[1] === undefined ? "" : realpathSync(process.argv[1]));
  return cliPath === "" ? { error: "Can't tell which cairn entry point is running." } : { cliPath };
}

async function runStart(args: readonly string[], context: Context): Promise<number> {
  let values: Readonly<Record<string, string | undefined>>;
  try {
    ({ values } = parseArgs({
      args: [...args], strict: true, allowPositionals: false,
      options: { role: { type: "string" }, to: { type: "string" } },
    }));
  } catch (error) {
    context.warn(error instanceof Error ? error.message : ROLE_MOVE_USAGE);
    return 64;
  }
  const role = parseRole(values.role);
  const targetMachine = values.to?.trim();
  if (role === undefined || targetMachine === undefined || targetMachine === "") {
    context.warn("Usage: cairn role-move start --role <host|gateways> --to <machine>");
    return 64;
  }
  if (await refuseLocalRoleMove(context.environment, context.warn)) return 1;
  const steps = context.steps ?? DEFAULT_ROLE_MOVE_STEPS;
  if (steps[role] === undefined) {
    context.warn(`Moving ${role} is not available yet.`);
    return 1;
  }
  const entry = resolveMoveEntry(context);
  if ("error" in entry) {
    context.warn(entry.error);
    return 1;
  }
  return startRoleMove(
    { role, targetMachine },
    {
      environment: context.environment, platform: context.platform ?? process.platform,
      nodeProgram: context.nodeProgram ?? process.execPath, cliPath: entry.cliPath,
      ...(context.serviceName === undefined ? {} : { serviceName: context.serviceName }),
      ...(context.launchersDirectory === undefined ? {} : { launchersDirectory: context.launchersDirectory }),
      ...(entry.releaseLink === undefined ? {} : { releaseLink: entry.releaseLink }),
      manager: serviceManagerFor(context), steps,
      ...(context.writeOperations === undefined ? {} : { writeOperations: context.writeOperations }),
      ...(context.clock === undefined ? {} : { clock: context.clock }),
      ...(context.progress === undefined ? {} : { progress: context.progress }),
      ...(context.progressClock === undefined ? {} : { progressClock: context.progressClock }),
      ...(context.waitTimeoutMilliseconds === undefined ? {} : { waitTimeoutMilliseconds: context.waitTimeoutMilliseconds }),
      ...(context.pollIntervalMilliseconds === undefined ? {} : { pollIntervalMilliseconds: context.pollIntervalMilliseconds }),
      print: context.print, warn: context.warn,
    },
  );
}

async function runWorker(args: readonly string[], context: Context, emitTelemetryOnce: (code: number) => Promise<void>): Promise<number> {
  let values: Readonly<Record<string, string | undefined>>;
  try {
    ({ values } = parseArgs({
      args: [...args], strict: true, allowPositionals: false,
      options: { role: { type: "string" }, to: { type: "string" }, number: { type: "string" } },
    }));
  } catch (error) {
    context.warn(error instanceof Error ? error.message : ROLE_MOVE_USAGE);
    return 64;
  }
  const role = parseRole(values.role);
  const targetMachine = values.to?.trim();
  const number = values.number !== undefined && /^[1-9]\d*$/u.test(values.number) ? Number(values.number) : undefined;
  if (role === undefined || targetMachine === undefined || targetMachine === "" || number === undefined) {
    context.warn("Usage: cairn role-move run --role <host|gateways> --to <machine> --number <n>");
    return 64;
  }
  const target = moveTarget(context);
  return duringSelfRemoval(context, emitTelemetryOnce, async onSelfRemoveStart => {
    const result = await runRoleMove({
      request: { role, targetMachine, number }, target, manager: serviceManagerFor(context),
      steps: context.steps ?? DEFAULT_ROLE_MOVE_STEPS, environment: context.environment,
      ...(context.writeOperations === undefined ? {} : { operations: context.writeOperations }),
      ...(context.clock === undefined ? {} : { clock: context.clock }),
      report: context.print,
      onSelfRemoveStart,
    });
    if (result.outcome === "failed") return 1;
    if ("removed" in result && !result.removed) return 1;
    return 0;
  });
}

async function duringSelfRemoval<Result>(context: Context, emitTelemetryOnce: (code: number) => Promise<void>,
  work: (onSelfRemoveStart: () => void) => Promise<Result>): Promise<Result> {
  // Install the exit-0 SIGTERM handler only during self-removal so SIGTERM ends a step normally.
  // Normal returns emit their real exit code in runRoleMoveCommand's finally; only SIGTERM emits 0 early.
  let sigtermInstalled = false;
  let sigtermExiting = false;
  const exitProcess = context.exit ?? ((code: number) => { process.exit(code); });
  const onSigterm = () => {
    if (sigtermExiting) return;
    sigtermExiting = true;
    void emitTelemetryOnce(0).then(
      () => { exitProcess(0); },
      (error: unknown) => {
        context.warn(error instanceof Error ? error.message : String(error));
        exitProcess(0);
      },
    );
  };
  try {
    return await work(() => {
      if (!sigtermInstalled) {
        sigtermInstalled = true;
        process.on("SIGTERM", onSigterm);
      }
    });
  } finally {
    if (sigtermInstalled) process.removeListener("SIGTERM", onSigterm);
  }
}

const localTime = (time: string): string => new Date(time).toLocaleString("en-US", { dateStyle: "medium", timeStyle: "long" });

function describe(run: ProgramRun): string[] {
  const { step, since, next, reason } = programRunProgress(run);
  const why = reason === null ? [] : [`Reason: ${reason}`];
  if (run.end !== null) return [`${run.id} ${run.end === "completed" ? "is done" : "went back"} since ${localTime(since)}.`, ...why];
  return [
    `${run.id} ${run.direction === "forward" ? "goes on" : "goes back"}: ${step ?? "last step"} since ${localTime(since)}.`,
    ...next === null ? [] : [`Next: ${next}.`],
    ...why,
  ];
}

type LockActivity =
  | Readonly<{ kind: "free" }>
  | Readonly<{ kind: "busy"; reason: string }>
  | Readonly<{ kind: "unreadable"; path: string; cause: string }>;

async function readLockActivity(environment: ConfigEnvironment): Promise<LockActivity> {
  const lockPath = resolveRoleMoveLockPath(environment);
  try {
    const holder = await readRunLockHolder(lockPath);
    return holder === undefined ? { kind: "free" } : { kind: "busy", reason: `${holder.command} is running.` };
  } catch (error) {
    return { kind: "unreadable", path: lockPath, cause: error instanceof Error ? error.message : String(error) };
  }
}

async function isJournalRecentlySeen(environment: ConfigEnvironment, now: number): Promise<boolean> {
  const seenAt = await programRunSeenAt(ROLE_MOVE_RUN, environment);
  return seenAt !== undefined && Math.abs(now - seenAt) < PROGRAM_RUN_SILENT_AFTER_MILLISECONDS;
}

async function unreadableJournalHint(context: Context, now: number): Promise<string | undefined> {
  const lock = await readLockActivity(context.environment);
  if (lock.kind === "busy") return `Can't end it: ${lock.reason}`;
  if (lock.kind === "unreadable") return `Can't end it: can't read the move lock ${lock.path}: ${lock.cause}`;
  if (await isJournalRecentlySeen(context.environment, now)) {
    return `Can't end it: the move program was at work in the last ${String(PROGRAM_RUN_SILENT_AFTER_MILLISECONDS / 1_000)} seconds.`;
  }
  const recorded = await readRunningMove(context.environment);
  if (recorded?.outcome === "started") return `${startedRecoveryRefusal(recorded)} ${lostMoveHint(recorded)}`;
  if (recorded?.outcome === "open") return `On the machine that holds the record, run ${ROLE_MOVE_END_COMMAND} ${RECOVER_OPEN_FLAG} ${recoveryReference(recorded)}.`;
  return undefined;
}

async function showOpenMove(openRun: ProgramRun, lock: Exclude<LockActivity, Readonly<{ kind: "unreadable" }>>, context: Context, now: number): Promise<number> {
  const { environment, print, warn } = context;
  const pending = await readPendingForStatus(openRun, context);
  if (pending !== undefined) print(`Pending request: ${pending}.`);
  let showWayOut = false;
  if (hasServiceManager(context)) {
    const manager = serviceManagerFor(context);
    const waitContext = { ...(context.progress === undefined ? {} : { progress: context.progress }), print, elapsed: true, heartbeat: true };
    const inspected = await installWait(
      waitContext,
      "checking the move service",
      context.progressClock ?? installProgressClock,
      () => manager.inspect(moveTarget(context)),
      (result) => result.status !== "unreadable",
    );
    if (inspected.status === "unreadable") {
      warn(`Can't tell whether the move program is running: can't read the move service: ${inspected.message}`);
      for (const line of describe(openRun)) print(line);
      return 1;
    }
    const jobCanRun = inspected.status === "present" && (inspected.loaded || inspected.running || inspected.jobHoldsProcesses === true);
    if (lock.kind === "free") {
      printOrphanedMove(openRun.id, jobCanRun, print);
      showWayOut = !jobCanRun || isStuck(openRun);
    }
  } else if (lock.kind === "free") {
    const recentlySeen = await isJournalRecentlySeen(environment, now);
    printOrphanedMove(openRun.id, recentlySeen, print);
    showWayOut = !recentlySeen || isStuck(openRun);
  }
  for (const line of describe(openRun)) print(line);
  if (showWayOut) for (const line of await wayOut(openRun, environment, true, pending)) print(line);
  return 0;
}

function printOrphanedMove(id: string, hasProgram: boolean, print: Context["print"]): void {
  if (!hasProgram) print(`${id} is open, no program behind it.`);
}

async function readPendingForStatus(run: ProgramRun, { environment, warn }: Context): Promise<RoleMoveDecision | undefined> {
  const entry = ownEntry(run, await readRecordEntries(environment));
  try {
    return await readRoleMoveDecision(run, environment, entry?.at);
  } catch (error) {
    if (!(error instanceof UnreadableHostFile)) throw error;
    warn(error.message);
    return undefined;
  }
}

async function showMove(context: Context): Promise<number> {
  const { environment, print, warn, now = Date.now } = context;
  const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
  if (reading.kind === "unreadable") {
    const seenAt = await programRunSeenAt(ROLE_MOVE_RUN, environment).catch((error: unknown) => {
      warn(`Can't read the journal's last change time: ${String(error)}`);
      return undefined;
    });
    const since = seenAt === undefined ? " (time unknown)" : ` since ${localTime(new Date(seenAt).toISOString())}`;
    warn(`Can't read ${reading.path}${since}: ${reading.cause}`);
    warn(await unreadableJournalHint(context, now()) ?? "To keep it under another name: cairn role-move end");
    return 1;
  }
  const lock = await readLockActivity(environment);
  if (lock.kind === "unreadable") {
    warn(`Can't tell whether the move program is running: can't read ${lock.path}: ${lock.cause}`);
    for (const line of reading.kind === "none" ? [] : describe(reading.run)) print(line);
    return 1;
  }
  if (reading.kind === "run" && reading.run.end === null) return showOpenMove(reading.run, lock, context, now());
  for (const line of reading.kind === "none" ? [] : describe(reading.run)) print(line);
  for (const line of await withoutProgram(environment, reading.kind === "none")) print(line);
  return 0;
}

/** The record can hold a running move on a machine where no move program has an open journal. */
async function withoutProgram(environment: ConfigEnvironment, isAlone: boolean): Promise<string[]> {
  const move = await readRunningMove(environment);
  if (move === undefined) return isAlone ? ["No move is running.", "To clear leftover move files: cairn role-move end"] : [];
  return [`Moving ${move.role} to ${move.machine} (number ${String(move.number)}) is ${move.outcome}. No move program journal here.`,
    ...move.outcome === "started" ? [lostMoveHint(move)] : [], endMoveByHand(environment)];
}

type Entries = readonly HostRecordEntry[];
const ownEntry = ({ id }: ProgramRun, entries: Entries) => entries.find(({ role, number }) => `${role}-${String(number)}` === id);
const isReplaced = ({ id }: ProgramRun, entries: Entries) => isMoveReplaced(id, entries);

async function decideMove(context: Context, action: RoleMoveDecision, expected?: string): Promise<number> {
  const { environment, print, warn } = context;
  const refuse = (reason: string) => {
    warn(`${reason} Check the move with ${ROLE_MOVE_STATUS_COMMAND}.`);
    return 1;
  };
  const lockPath = resolveRoleMoveLockPath(environment, "decision");
  const held = await tryTakeRunLock(lockPath, `cairn role-move ${action}`);
  if (held.kind === "busy") return refuse("The move is updating its decision. Try again.");
  if (held.kind !== "held") return refuse(`Can't record the request: ${held.message}.`);
  try {
    await protectInstallLock(lockPath);
    const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
    if (reading.kind === "unreadable") return refuse(`Can't read ${reading.path}: ${reading.cause}.`);
    if (reading.kind === "none") return refuse("There is no move program here. Run this on the machine running the move.");
    const { run } = reading;
    const entries = await readRecordEntries(environment);
    if (isReplaced(run, entries)) return refuse(`${run.id} has been replaced by a newer move.`);
    const entry = ownEntry(run, entries);
    const wrongReference = expected === undefined ? undefined : endWaitRefusal(expected, run, entry?.at);
    if (wrongReference !== undefined) return refuse(wrongReference);
    const outcome = entry?.outcome;
    const switched = outcome === "started" || outcome === "done";
    const started = switched ? `the host record says ${outcome} for ${run.id}. Let the move continue on the new machine.`
      : roleMoveStarted(run) ? `the journal says ${run.id} already started. Check the host record before continuing.` : undefined;
    if (action === "go-back" && started !== undefined) return refuse(`Can't go back: ${started}`);
    if (run.end !== null) return refuse(`${run.id} has ended.`);
    const ahead = whoIsAhead(run, entries);
    if (ahead !== undefined) return refuse(`A machine has a newer record. ${ahead.join(" ")}`);
    if (action === "end-wait" && (!switched || !isWritingFinalRecords(run))) {
      return refuse(`Can't end the wait for ${run.id} until it is writing the final records. Let the move continue.`);
    }
    const previous = await readRoleMoveDecision(run, environment);
    if (action === "go-back" && run.direction === "back" && previous === undefined) {
      return refuse(`${run.id} is already going back. Let it finish.`);
    }
    await saveRoleMoveDecision(run, action, environment, context.writeOperations, action === "end-wait" ? entry?.at : undefined);
    print(`Request saved for ${run.id}. Check progress with ${ROLE_MOVE_STATUS_COMMAND}.`);
    return 0;
  } finally {
    held.lock.release();
  }
}

function endWaitRefusal(expected: string, run: ProgramRun, recordAt?: string): string | undefined {
  const [named, startedAt, expectedRecordAt] = expected.split("@");
  if (named !== run.id) return `You named ${named}, but the move here is ${run.id}.`;
  if (startedAt !== run.startedAt) return `${run.id} started at a different time. Copy the current move reference.`;
  if (recordAt !== undefined && expectedRecordAt !== recordAt) return `The host record for ${run.id} changed. Copy the current move reference.`;
  return undefined;
}

const isWritingFinalRecords = (run: ProgramRun): boolean => run.direction === "forward" && run.steps.some(({ name, state }) => name === "done" && state === "begun");

/** Whether the step the run is at has failed. A run that turned back has a reason too, but that one doesn't stop it. */
const isStuck = (run: ProgramRun) => run.end === null && run.steps.some(({ name, reason }) => reason !== null && name === programRunProgress(run).step);

/** A machine's record is further than this host's: whoever ends or gives up the move here could start a second side. */
function whoIsAhead(run: ProgramRun, entries: Entries): string[] | undefined {
  const ahead = run.steps.find((step) => step.ahead !== undefined)?.ahead;
  if (ahead === undefined || run.end !== null) return undefined;
  const { machine, role, number, runsOn } = ahead;
  // The guide's entry: with it a person has said who runs the role, whichever role this run moves.
  if (entries.some((entry) => entry.role === role && entry.outcome === "done" && entry.number > number)) return undefined;
  return [...runsOn === null ? [] : [`${machine} says ${runsOn} ${role === "host" ? "is host" : "runs the gateways"}.`], `To correct the record: ${recordGuide(role)}`];
}

async function wayOut(run: ProgramRun, environment: ConfigEnvironment, showEndWait = false, pending?: RoleMoveDecision): Promise<string[]> {
  const entries = await readRecordEntries(environment);
  const ahead = whoIsAhead(run, entries);
  if (ahead !== undefined) return ahead;
  const entry = ownEntry(run, entries);
  const hints: string[] = [];
  if (showEndWait && entry?.previousMachine != null && !isReplaced(run, entries) && isWritingFinalRecords(run)
      && programRunProgress(run).reason?.startsWith(`Waiting for ${entry.previousMachine}:`) === true) {
    hints.push(`If ${entry.previousMachine} is gone, run ${ROLE_MOVE_END_WAIT_COMMAND} ${endWaitReference(run, entry.at)}.`);
  }
  if (pending !== undefined || findHalfway(run, entries) !== undefined) hints.push(`To give it up: cairn role-move end --give-up ${run.id}`);
  if (entry?.outcome === "started" && !isReplaced(run, entries)) hints.push(lostMoveHint(entry));
  if (hints.length === 0 && await readRunningMove(environment) === undefined) hints.push("To end it: cairn role-move end");
  return hints;
}

type Halfway = "goes back" | "finishes" | "waits";

/** A move whose old side may be stopped, or that a machine wasn't told of yet, although the record doesn't show it. */
function findHalfway(run: ProgramRun, entries: Entries): Halfway | undefined {
  const outcome = ownEntry(run, entries)?.outcome;
  if (outcome === undefined || run.end !== null || isReplaced(run, entries)) return undefined;
  if (run.direction === "back") return (outcome === "open" || outcome === "went-back") && canStillStartASide(run) ? "goes back" : undefined;
  if (outcome === "open") return "waits";
  return outcome === "done" && !canStillStartASide(run) ? "finishes" : undefined;
}

/** What the end of a move that wasn't over leaves behind: which machine, what its record says and what to do. */
function leftBehind(run: ProgramRun, entries: Entries): string[] {
  const opened = run.steps.findIndex(({ name }) => name === "open");
  if (run.end !== null || isReplaced(run, entries) || opened < 0 || run.steps[opened]!.state === "waiting") return [];
  const own = ownEntry(run, entries);
  // Without an entry nothing was opened, so only a later step can have stopped the old side.
  if (own === undefined && run.steps.slice(opened + 1).every(({ state }) => state === "waiting")) return [];
  const old = own?.previousMachine ?? "the old machine", next = own?.machine ?? "the new machine";
  // This machine's own record is right already. A move of the host is run by the old host.
  const here = own?.role === "host" ? old : entries.findLast(({ role, outcome }) => role === "host" && outcome === "done")?.machine;
  const mayStillSay = (machine: string, effect: string, word: string) => machine === here ? [] : [`The record on ${machine} may still say ${word}. ${effect} The next move corrects that.`];
  const cannotStart = "It can't start then.";
  if (own?.outcome === "done") return run.steps.some(({ name, state }) => name === "done" && state === "finished") ? [] : [...mayStillSay(next, "It runs with that.", "started"), ...mayStillSay(old, cannotStart, "open or started")];
  const correctOld = old === here ? "" : `If host-record.json on ${old} still says open, change it to went-back and remove receiverKey from that entry. `;
  return [
    ...run.direction === "back" && !canStillStartASide(run) ? [] : [`${correctOld}Check that ${next} doesn't run, then start ${old} if it isn't running.`],
    ...mayStillSay(next, cannotStart, "open"),
  ];
}

/** Why `end` leaves everything as it is under the held move lock, line by line, or undefined. */
async function whyNotEndUnderLock(run: ProgramRun | undefined, entries: Entries, giveUp: string | undefined, context: Context, now: number): Promise<string[] | undefined> {
  const halfway = run === undefined ? undefined : findHalfway(run, entries);
  const isAhead = run !== undefined && whoIsAhead(run, entries) !== undefined;
  if (run !== undefined && (isAhead || (halfway !== undefined && giveUp !== run.id))) {
    const why = isAhead ? "a machine is ahead" : `${run.id} still ${halfway ?? "waits"}`;
    return [`Can't end it: ${why}.`, ...describe(run).slice(1), ...await wayOut(run, context.environment)];
  }
  if (halfway === undefined) {
    const recorded = await readRunningMove(context.environment);
    if (recorded !== undefined) return [`Can't end it: moving ${recorded.role} to ${recorded.machine} (number ${String(recorded.number)}) is ${recorded.outcome}.`,
      ...recorded.outcome === "started" ? [lostMoveHint(recorded)] : []];
  }
  if (!hasServiceManager(context) && await isJournalRecentlySeen(context.environment, now)) {
    return [`Can't end it: the move program was at work in the last ${String(PROGRAM_RUN_SILENT_AFTER_MILLISECONDS / 1_000)} seconds.`];
  }
  return undefined;
}

async function acquireEndLock(environment: ConfigEnvironment, warn: (line: string) => void) {
  const lockPath = resolveRoleMoveLockPath(environment);
  const attempt = await tryTakeRunLock(lockPath, ROLE_MOVE_END_COMMAND);
  if (attempt.kind === "busy") {
    warn(attempt.holder !== undefined
      ? `Can't end it: ${attempt.holder.command} is running.`
      : "Can't end it: another move start or program is running.");
    return undefined;
  }
  if (attempt.kind !== "held") {
    warn(`Can't end it: ${describeLockRefusal(attempt)}.`);
    return undefined;
  }
  return { lock: attempt.lock, lockPath };
}

const decisionLockRefusal = (attempt: LockRefusal): string => attempt.kind === "busy"
  ? `${attempt.holder?.command ?? "Another move command"} is running`
  : attempt.message;

const startedRecoveryRefusal = (move: HostRecordEntry) =>
  `Can't recover ${roleMoveId(move)} as open. The record says started and ${move.machine} may already run the role.`;

const lostMoveHint = (move: HostRecordEntry) =>
  `Only if ${move.machine} is lost for good, run ${lostMoveCommand} ${recoveryReference(move)} on the machine that holds the record.`;
const lostMoveWarning = (move: HostRecordEntry) =>
  `The newer record blocks ${move.machine} when it starts or restarts and hears from the fleet. It can still start offline. If it is already running, stop it or block its access before reconnecting.`;

async function confirmRecovery(context: Context, owner: string, move: HostRecordEntry, lost: boolean, expected?: string): Promise<void> {
  const id = roleMoveId(move);
  const reference = recoveryReference(move);
  if (expected !== undefined && expected !== reference) throw new Error(`You named ${expected}, but the move here is ${reference}. Copy the current move reference from ${ROLE_MOVE_STATUS_COMMAND}.`);
  if (lost) {
    context.print(`Use this only if ${move.machine} is lost for good.`);
    context.print(lostMoveWarning(move));
  }
  if (expected === reference) return;
  const question = lost ? `On ${owner}, confirm that ${move.machine} is lost for good and return ${id} to ${move.previousMachine ?? "the old machine"}? [y/N] `
    : `On ${owner}, record ${id} as went back and keep the damaged journal? [y/N] `;
  const ask = context.ask ?? (process.stdin.isTTY === true && process.stdout.isTTY === true ? askTerminal : undefined);
  const flag = lost ? NEW_LOST_FLAG : RECOVER_OPEN_FLAG;
  if (ask === undefined) throw new Error(`Run ${ROLE_MOVE_END_COMMAND} ${flag} ${reference} on ${owner} to confirm without a terminal.`);
  if (!await ask(question)) throw new Error("Recovery cancelled.");
}

async function askTerminal(question: string): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try { return /^y(?:es)?$/iu.test((await prompt.question(question)).trim()); }
  finally { prompt.close(); }
}

async function requireRecoveryQuiet(context: Context, now: number, manager?: ServiceManager): Promise<void> {
  if (await isJournalRecentlySeen(context.environment, now)) throw new Error("Can't end it: the move program was at work recently.");
  if (manager === undefined) return;
  const inspected = await installWait(
    { ...(context.progress === undefined ? {} : { progress: context.progress }), print: context.print, elapsed: true, heartbeat: true },
    "checking the move service",
    context.progressClock ?? installProgressClock,
    () => manager.inspect(moveTarget(context)),
    result => result.status !== "unreadable",
  );
  if (inspected.status === "unreadable") throw new Error(`Can't check the move service: ${inspected.message}`);
  if (inspected.status === "present" && (inspected.running || inspected.jobHoldsProcesses === true)) throw new Error("Can't end it: the move program is running.");
}

async function requireSameRecovery(move: HostRecordEntry, context: Context, owner: string): Promise<void> {
  if ((await readProgramRun(ROLE_MOVE_RUN, context.environment)).kind !== "unreadable" || await configuredNodeId(context.environment) !== owner) {
    throw new Error(`Recovery conditions changed. Check ${ROLE_MOVE_STATUS_COMMAND} again.`);
  }
  const entries = await readRecordEntries(context.environment);
  const current = entries.findLast(({ role }) => role === move.role);
  if (current === undefined || current.outcome !== move.outcome || !isSameMove(current, move) || moveRecordHolder(current, entries) !== owner) {
    throw new Error(`The host record changed. Check ${ROLE_MOVE_STATUS_COMMAND} again.`);
  }
}

async function prepareRecovery(context: Context, entries: Entries, manager: ServiceManager | undefined,
  now: () => number, lost: boolean, run: ProgramRun | undefined, expected?: string): Promise<{ recorded: HostRecordEntry; owner: string } | undefined> {
  const recorded = await readRunningMove(context.environment);
  if (lost && (recorded?.outcome !== "started" || recorded.previousMachine === null || recorded.previousMachine === recorded.machine)) {
    throw new Error("Lost machine recovery requires a started move with an old machine.");
  }
  if (recorded === undefined) return undefined;
  if (!lost && recorded.outcome === "started") throw new Error(`${startedRecoveryRefusal(recorded)} ${lostMoveHint(recorded)}`);
  if (lost && run?.end === null) {
    if (!journalMatchesMove(run, recorded)) throw new Error("The move journal belongs to a different move.");
    const ahead = whoIsAhead(run, entries);
    if (ahead !== undefined) throw new Error(`A machine has a newer record. ${ahead.join(" ")}`);
  }
  const owner = moveRecordHolder(recorded, entries);
  if (owner === null) throw new Error("Can't tell which machine holds the host record.");
  if (await configuredNodeId(context.environment) !== owner) throw new Error(`Run ${ROLE_MOVE_END_COMMAND} on ${owner}.`);
  await requireRecoveryRecordCurrent(recorded, context.environment);
  await requireRecoveryQuiet(context, now(), manager);
  await confirmRecovery(context, owner, recorded, lost, expected);
  await requireRecoveryQuiet(context, now(), manager);
  if (!lost) await requireSameRecovery(recorded, context, owner);
  return { recorded, owner };
}

async function requireRecoveryRecordCurrent(move: HostRecordEntry, environment: ConfigEnvironment): Promise<void> {
  const refusal = await readMoveRefusal(move.role, undefined, environment)
    ?? (move.role === "gateways" ? await readMoveRefusal("host", undefined, environment) : undefined);
  if (refusal !== undefined) throw new Error(`Can't recover this move: ${refusal}`);
}

async function mayEndNormally(run: ProgramRun | undefined, entries: Entries, flag: string | undefined, giveUp: string | undefined,
  context: Context, now: number): Promise<boolean> {
  if (flag === RECOVER_OPEN_FLAG) throw new Error("Recovery requires a damaged journal and an open move.");
  const refusal = await whyNotEndUnderLock(run, entries, giveUp, context, now);
  if (refusal === undefined) return true;
  for (const line of refusal) context.warn(line);
  return false;
}

async function writeRecovery(context: Context, { recorded, owner }: { recorded: HostRecordEntry; owner: string }, lost: boolean): Promise<void> {
  const { environment, print, writeOperations } = context;
  if (!lost) await requireSameRecovery(recorded, context, owner);
  await requireRecoveryRecordCurrent(recorded, environment);
  if (lost) {
    const restored = await recordLostMove(recorded, environment, writeOperations);
    print(`${restored.machine} holds ${restored.role} at number ${String(restored.number)}. Check its services and fleet routing. See ${recordGuide(restored.role)}`);
    if (restored.role === "gateways" && restored.machine !== owner) {
      print(`Copy gateway entries ${String(recorded.number)} and ${String(restored.number)} to ${restored.machine} before starting its gateways.`);
    }
    return;
  }
  await recordMoveOutcome({ role: recorded.role, number: recorded.number, expectedAt: recorded.at }, "went-back", environment, writeOperations);
  print(`Check that ${recorded.previousMachine ?? "the old machine"} is running. Check ${recorded.machine} for an incomplete copy.`);
}

async function removeMoveServiceForEnd(
  context: Context,
  manager: ServiceManager,
  ifRegistered?: string,
): Promise<Readonly<{ ok: true; removed: boolean }> | Readonly<{ ok: false }>> {
  const target = moveTarget(context);
  const launchersDir = target.kind === "windows-task"
    ? (context.launchersDirectory ?? join(resolveHostInstallPaths(context.environment, "").cairnState, "launchers"))
    : undefined;
  const waitContext = { ...(context.progress === undefined ? {} : { progress: context.progress }), print: context.print, elapsed: true, heartbeat: true };
  const removal = await installWait(
    waitContext,
    "removing the move service",
    context.progressClock ?? installProgressClock,
    () => removeOwnedMoveJob(manager, target, launchersDir, ifRegistered),
    (result) => result.ok,
  );
  if (!removal.ok) {
    context.warn(`Can't end it: ${removal.message}`);
    return { ok: false };
  }
  return { ok: true, removed: removal.removed };
}

async function removeRestartJobForEnd(context: Context, manager: ServiceManager | undefined, entry?: HostRecordEntry): Promise<boolean> {
  if (manager === undefined) return false;
  const { environment, platform = process.platform } = context;
  if (entry !== undefined) {
    const queued = (await readGatewayRestart(environment))?.attempt.request;
    if (queued !== undefined && (queued.number !== entry.number || queued.recordAt !== entry.at
      || queued.old !== entry.previousMachine || queued.destination !== entry.machine)) return false;
  }
  const target = roleMoveServiceTarget(platform, GATEWAY_RESTART_SERVICE_NAME);
  const launchers = context.launchersDirectory ?? join(resolveHostInstallPaths(environment, "").cairnState, "launchers");
  const waiting = { print: context.print, elapsed: true, heartbeat: true,
    ...(context.progress === undefined ? {} : { progress: context.progress }) };
  const restart = await installWait(waiting, "removing the gateway restart job", context.progressClock ?? installProgressClock,
    () => removeOwnedMoveJob(manager, target, launchers), result => result.ok);
  if (!restart.ok) throw new Error(restart.message);
  const writes = hostWriteOperations({ platform, ...(context.writeOperations === undefined ? {} : { writeOperations: context.writeOperations }) });
  return await markGatewayRestartEnded(environment, writes, entry?.number) || restart.removed;
}

async function cleanupGatewayMove(context: Context, discard: boolean): Promise<number> {
  const { environment, platform = process.platform, warn, print } = context;
  const held = await acquireEndLock(environment, warn);
  if (held === undefined) return 1;
  try {
    await protectInstallLock(held.lockPath);
    return await withMoveInstallLocks(environment, GATEWAY_ROLE_CLEANUP_COMMAND, async () => {
      const writes = hostWriteOperations({ ...context, platform }) ?? nodeConfigWriteOperations;
      const restart = context.restartGateways;
      const manager = hasServiceManager(context) ? serviceManagerFor(context) : undefined;
      await cleanEndedGatewayRolePlan({ environment, platform, writes, discard, print,
        removeRestartJob: async entry => {
          try { await removeRestartJobForEnd(context, manager, entry); }
          catch (error) { throw new RoleRefusal(`Could not remove the gateway restart job (${gatewayRoleErrorKind(error)}). Run cleanup again.`, { cause: error }); }
        },
        restart: restart === undefined ? undefined : () => installWait({ ...context, elapsed: true, heartbeat: true },
          "restarting gateway role services", context.progressClock ?? installProgressClock, restart),
      });
      return 0;
    }, platform, context.isTaskRunning);
  } catch (error) {
    warn(error instanceof RoleRefusal || error instanceof MemberHandoffPending || error instanceof MoveInstallBusy ? error.message
      : `Gateway role cleanup did not finish (${gatewayRoleErrorKind(error)}). Run cleanup again.`);
    return 1;
  } finally { held.lock.release(); }
}

/** Cleans up an ended or abandoned move under the move lock after confirming the OS job is absent. */
async function endMove(context: Context, flag?: string, expected?: string): Promise<number> {
  const { environment, warn, now = Date.now } = context;
  const held = await acquireEndLock(environment, warn);
  if (held === undefined) return 1;
  let releaseDecision: (() => void) | undefined;
  try {
    await protectInstallLock(held.lockPath);
    const decisionPath = resolveRoleMoveLockPath(environment, "decision");
    const decision = await tryTakeRunLock(decisionPath, ROLE_MOVE_END_COMMAND);
    if (decision.kind !== "held") {
      warn(`Can't end it: ${decisionLockRefusal(decision)}. Try again.`);
      return 1;
    }
    releaseDecision = decision.lock.release;
    await protectInstallLock(decisionPath);
    const reading = await readProgramRun(ROLE_MOVE_RUN, environment);
    const run = reading.kind === "run" ? reading.run : undefined;
    const entries = await readRecordEntries(environment);
    const damaged = reading.kind === "unreadable";
    const giveUp = flag === "--give-up" ? expected : undefined;
    const manager = hasServiceManager(context) ? serviceManagerFor(context) : undefined;
    const lost = flag === NEW_LOST_FLAG;
    const recovery = lost || (damaged && giveUp === undefined) ? await prepareRecovery(context, entries, manager, now, lost, run, expected) : undefined;
    if (recovery === undefined && !await mayEndNormally(run, entries, flag, giveUp, context, now())) return 1;
    const ifRegistered = lost ? undefined : await pendingEndRefusal(run, entries, giveUp, environment);
    if (ifRegistered !== undefined && giveUp !== undefined) {
      warn(ifRegistered);
      return 1;
    }
    const finish = async () => {
      const serviceRemoval = manager !== undefined
        ? await removeMoveServiceForEnd(context, manager, ifRegistered)
        : endWithoutService(warn, ifRegistered);
      if (!serviceRemoval.ok) return 1;
      const restartRemoved = await removeRestartJobForEnd(context, manager);
      const own = run === undefined ? undefined : ownEntry(run, entries);
      if (recovery !== undefined) await writeRecovery(context, recovery, lost);
      if (!lost && own?.outcome === "open") await recordMoveOutcome(own, "went-back", environment);
      const cleared = await clearEndedMove(context, lost ? undefined : run, damaged);
      const ended = cleared || serviceRemoval.removed || restartRemoved || recovery !== undefined;
      const cleanup = recovery?.recorded ?? (giveUp === undefined ? undefined : own ?? entries.findLast(entry => roleMoveId(entry) === giveUp));
      if (cleanup?.role === "gateways") {
        const host = moveRecordHolder(cleanup, entries) ?? "the host";
        const machines = [...new Set([host, cleanup.previousMachine, cleanup.machine].filter(machine => machine !== null))];
        context.print(`Run ${GATEWAY_ROLE_CLEANUP_COMMAND} on ${machines.join(", ")} once each has the ended record.`);
      }
      if (ended) context.print("Ended.");
      const waiting = { print: context.print, elapsed: true, heartbeat: true, progress: context.progress };
      try {
        const helpersRemoved = await installWait(waiting, "removing gateway check helpers", context.progressClock ?? installProgressClock,
          () => removeGatewayCheckHelpers(environment, context.platform ?? process.platform, context.checkDocker));
        if (!ended) context.print(helpersRemoved ? "Ended." : "No move is running.");
      } finally {
        if (!lost && run !== undefined) for (const line of leftBehind(run, entries)) context.print(line);
      }
      return 0;
    };
    return await finishMoveEnd(context, finish);
  } finally {
    try { releaseDecision?.(); } finally { held.lock.release(); }
  }
}

async function finishMoveEnd({ environment, warn }: Context, finish: () => Promise<number>): Promise<number> {
  const ended = await withGatewayRestartLock(environment, finish, command => warn(`Can't end it: ${command} is running.`));
  return ended === GATEWAY_RESTART_BUSY_EXIT ? 1 : ended;
}

async function clearEndedMove({ environment, print }: Context, run: ProgramRun | undefined, damaged: boolean): Promise<boolean> {
  if (run !== undefined) for (const line of describe(run)) print(line);
  const yes = await removeMoveYes(environment);
  const plan = await removeHostMove(environment);
  const view = await removeMoveView(environment);
  // A program that died while it asked leaves its question, which the next move would serve.
  await removeMoveQuestion(environment);
  await removeMoveAnswer(environment);
  await removeRoleMoveDecision(environment);
  // Last, so that an end that broke off still shows the move.
  const archived = damaged ? await archiveDamagedProgramRun(ROLE_MOVE_RUN, environment) : undefined;
  if (archived !== undefined) print(`Damaged journal kept at ${archived}.`);
  const journal = damaged ? archived !== undefined : await removeProgramRun(ROLE_MOVE_RUN, environment);
  return yes || plan || view || journal;
}

function endWithoutService(warn: Context["warn"], refusal: string | undefined) {
  if (refusal === undefined) return { ok: true as const, removed: false };
  warn(refusal);
  return { ok: false as const };
}

async function pendingEndRefusal(run: ProgramRun | undefined, entries: Entries, giveUp: string | undefined, environment: ConfigEnvironment): Promise<string | undefined> {
  if (run !== undefined && run.end === null && giveUp !== run.id && !isReplaced(run, entries) && await readRoleMoveDecision(run, environment, ownEntry(run, entries)?.at) !== undefined) {
    return `${run.id} has a pending request. To give it up, run ${ROLE_MOVE_END_COMMAND} --give-up ${run.id}.`;
  }
  return undefined;
}
