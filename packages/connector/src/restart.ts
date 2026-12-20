import { execFile, spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { lstat, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { basename, resolve, sep } from "node:path";
import { resolveConfigFilePath, type CairnConfig } from "@cairn/contract/config";
import { createLaunchdServiceManager, gracefulStopNote, launchdDaemonRestartInvocation, parseWindowsTaskName, stopTaskJob } from "@cairn/host-service";
import {
  CONNECTOR_SUPERVISOR_EXECUTABLES,
  DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS,
  DEFAULT_CONNECTOR_SUPERVISOR_TARGETS,
  LEGACY_CONNECTOR_LAUNCHD_LABEL,
} from "@cairn/contract/config";
import {
  acquireNodeLock,
  NodeLockUnavailableError,
  nodeLockPath,
  type NodeLock,
} from "./actions/node-lock.ts";

const RESTART_NODE_LOCK_WAIT_MS = 15_000;

export type ConnectorRestartInvocation = Readonly<{
  executable: string;
  arguments: readonly string[];
}>;

export type RestartConnectorOptions = Readonly<{
  platform: NodeJS.Platform;
  nodeId: string;
  userId?: number;
  runSupervisor?: (invocation: ConnectorRestartInvocation) => Promise<void>;
  isSupervisorAvailable?: (invocation: ConnectorRestartInvocation) => Promise<boolean>;
  /** Lists the labels launchd has loaded for this user; the default reads `launchctl list`, which changes nothing. */
  listLaunchdLabels?: () => Promise<readonly string[]>;
  /** Reads a loaded job's plist; the default inspects the user's LaunchAgents folder and converts the plist with plutil, read-only. */
  readLaunchdJob?: (label: string) => Promise<LaunchdJobReading>;
  /** This connector's own launch. An older job is restarted only when it runs this program, entrypoint and config. */
  ownLaunch?: ConnectorLaunch;
  readCurrentProcessRecord?: (stateRoot: string, nodeId: string) => Promise<ConnectorProcessRecord | undefined>;
  isProcessAlive?: (record: ConnectorProcessRecord, platform: NodeJS.Platform) => Promise<boolean>;
  /** Reads a systemd user unit's state; the default asks `systemctl --user show`. */
  readSystemdUnit?: (unit: string, userId?: number) => Promise<SystemdUnitReading>;
  /** Lists a process's direct children; the default reads /proc. A unit started through the log runner runs the connector as its only child. */
  readChildProcesses?: (pid: number) => Promise<readonly number[]>;
  clock?: RestartClock;
  toolTimeoutMilliseconds?: number;
  toolClock?: Readonly<{ schedule(callback: () => void, milliseconds: number): () => void }>;
  startConnector: () => Promise<void>;
}>;

/** A loaded launchd job's Program, ProgramArguments and EnvironmentVariables. */
type LaunchdJobReading = Readonly<{ program?: string; programArguments: readonly string[]; environment: Readonly<Record<string, string>> }>;
type ConnectorLaunch = Readonly<{ program: string; entrypoint: string; configPath: string }>;

/** One activation of a systemd unit: systemd gives each start a new InvocationID. */
type SystemdUnitReading = Readonly<{ activeState: string; mainPid: number; invocationId: string }>;

export type StopUnsupervisedConnectorOptions = Readonly<{
  stateRoot: string;
  nodeId: string;
  entrypoint: string;
  platform: NodeJS.Platform;
  onCompromised: (error: Error) => void;
  waitForExit?: (pid: number) => Promise<void>;
  readProcessIdentity?: (pid: number, platform: NodeJS.Platform) => Promise<ProcessIdentity | undefined>;
  clock?: RestartClock;
}>;

type ProcessIdentity = Readonly<{ startTime: string; commandLine: string }>;
type ConnectorProcessRecord = Readonly<{
  pid: number;
  entrypoint: string;
  ownerId: string;
  cwd: string;
  startTime?: string;
}>;
type RestartClock = Readonly<{
  now(): number;
  sleep(milliseconds: number): Promise<void>;
}>;

export async function restartConnector(
  config: CairnConfig,
  options: RestartConnectorOptions,
): Promise<"supervisor" | "foreground"> {
  const restartStartedAt = Date.now();
  const connectorConfig = config.connector;
  if (connectorConfig === undefined) {
    throw new Error("config key \"connector\" is absent; the connector cannot be restarted");
  }

  const configuredSupervisor = connectorConfig.supervisor;
  const supervisor = configuredSupervisor === null
    ? undefined
    : configuredSupervisor ?? defaultSupervisorFor(options.platform);
  if (supervisor === undefined) {
    await options.startConnector();
    return "foreground";
  }

  const invocation = connectorRestartInvocation(
    supervisor,
    options.platform,
    options.userId,
    connectorConfig.restartTimeoutMilliseconds,
  );
  if (supervisor.kind === "systemd-user") {
    const unit = systemdServiceUnit(supervisor.unitName);
    const supervisorIsAvailable = await withSystemdDeadline(options, "show", (trackChild) =>
      options.isSupervisorAvailable === undefined
        ? isSystemdUnitLoaded(supervisor.unitName, options.userId, trackChild)
        : options.isSupervisorAvailable(invocation));
    // A missing installed unit must not fall back to an unsupervised connector.
    if (!supervisorIsAvailable) {
      throw new Error(`systemd user unit ${unit} is not loaded; nothing was restarted`);
    }
    const readUnit = (name: string, userId?: number): Promise<SystemdUnitReading> =>
      withSystemdDeadline(options, "show", (trackChild) => options.readSystemdUnit === undefined
        ? readSystemdUnit(name, userId, trackChild)
        : options.readSystemdUnit(name, userId));
    const before = await readUnit(unit, options.userId);
    await withSystemdDeadline(options, "restart", async (trackChild) => {
      if (options.runSupervisor !== undefined) await options.runSupervisor(invocation);
      else await runSystemctl(invocation.arguments, options.userId, trackChild);
    });
    await waitForSystemdReplacement(unit, before, connectorConfig.paths.stateRoot, connectorConfig.restartTimeoutMilliseconds, options, readUnit);
    return "supervisor";
  }
  const presentInvocation = await presentSupervisorInvocation(supervisor, invocation, configuredSupervisor === undefined, options,
    connectorConfig.restartTimeoutMilliseconds);
  if (presentInvocation === undefined) {
    await options.startConnector();
    return "foreground";
  }
  const previousOwner = await (options.readCurrentProcessRecord ?? readCurrentProcessRecord)(
    connectorConfig.paths.stateRoot,
    options.nodeId,
  );
  if (supervisor.kind === "windows-task" && options.runSupervisor === undefined) {
    const taskName = parseWindowsTaskName(supervisor.taskName);
    if (typeof taskName !== "string") throw new Error(taskName.message);
    const stopped = await stopTaskJob(undefined, taskName);
    if ("failure" in stopped) throw new Error(`cannot stop connector task ${taskName}: ${stopped.failure.message}`);
    const graceful = gracefulStopNote(stopped);
    if (graceful !== undefined) process.stderr.write(`warning: connector task ${taskName}: ${graceful}\n`);
  }
  await (options.runSupervisor ?? runSupervisor)(presentInvocation);
  await waitForReplacementConnector(
    connectorConfig.paths.stateRoot,
    options.nodeId,
    previousOwner,
    restartStartedAt,
    connectorConfig.restartTimeoutMilliseconds,
    options,
  );
  return "supervisor";
}

export function connectorRestartInvocation(
  supervisor: NonNullable<NonNullable<CairnConfig["connector"]>["supervisor"]>,
  platform: NodeJS.Platform,
  userId?: number,
  restartTimeoutMilliseconds = DEFAULT_CONNECTOR_RESTART_TIMEOUT_MILLISECONDS,
): ConnectorRestartInvocation {
  if (supervisor.kind === "launchd") {
    if (platform !== "darwin") {
      throw new Error("a launchd connector supervisor can only be restarted on macOS");
    }
    if (userId === undefined || !Number.isSafeInteger(userId) || userId < 0) {
      throw new Error("macOS launchd restart needs the current user's numeric id");
    }
    return {
      executable: CONNECTOR_SUPERVISOR_EXECUTABLES.launchd,
      arguments: ["kickstart", "-k", `gui/${String(userId)}/${supervisor.label}`],
    };
  }

  if (supervisor.kind === "systemd-user") {
    if (platform !== "linux") {
      throw new Error("a systemd user connector supervisor can only be restarted on Linux");
    }
    return {
      executable: CONNECTOR_SUPERVISOR_EXECUTABLES.systemdUser,
      arguments: ["--user", "restart", "--", systemdServiceUnit(supervisor.unitName)],
    };
  }

  if (platform !== "win32") {
    throw new Error("a Windows scheduled-task connector supervisor can only be restarted on Windows");
  }
  const restartTask = [
    "$ErrorActionPreference = 'Stop'",
    "try {",
    `  $task = Get-ScheduledTask -TaskName '${supervisor.taskName}' -ErrorAction Stop`,
    "  if ($task.State -eq 'Running') {",
    "    Stop-ScheduledTask -InputObject $task -ErrorAction Stop",
    `    $deadline = [DateTime]::UtcNow.AddMilliseconds(${String(restartTimeoutMilliseconds)})`,
    "    do {",
    `      $task = Get-ScheduledTask -TaskName '${supervisor.taskName}' -ErrorAction Stop`,
    "      if ($task.State -ne 'Running') { break }",
    "      if ([DateTime]::UtcNow -ge $deadline) { throw 'scheduled task did not leave Running before the restart deadline' }",
    "      Start-Sleep -Milliseconds 100",
    "    } while ($true)",
    "  }",
    "  Start-ScheduledTask -InputObject $task -ErrorAction Stop",
    "} catch { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }",
  ].join("\n");
  return {
    executable: CONNECTOR_SUPERVISOR_EXECUTABLES.windowsTask,
    arguments: ["-NoProfile", "-NonInteractive", "-Command", restartTask],
  };
}

export async function recordConnectorProcess(
  nodeLock: NodeLock,
  entrypoint: string,
  pid = process.pid,
  readIdentity: (processId: number, platform: NodeJS.Platform) => Promise<ProcessIdentity | undefined> =
    readProcessIdentity,
): Promise<NodeLock & Readonly<{ ownerId: string }>> {
  const resolvedEntrypoint = resolve(entrypoint);
  let processIdentity: ProcessIdentity | undefined;
  try {
    processIdentity = await readIdentity(pid, process.platform);
  } catch (error: unknown) {
    try {
      await nodeLock.release();
    } catch (releaseError: unknown) {
      throw new AggregateError(
        [error, releaseError],
        `cannot record connector process ${String(pid)} and could not release its node lock`,
        { cause: releaseError },
      );
    }
    throw error;
  }
  if (processIdentity === undefined) {
    await nodeLock.release();
    throw new Error(`cannot record connector process ${String(pid)} because its process identity is unavailable`);
  }
  const ownerPath = connectorOwnerPath(nodeLock.path);
  const processRecord: ConnectorProcessRecord = {
    pid,
    entrypoint: resolvedEntrypoint,
    ownerId: randomUUID(),
    cwd: process.cwd(),
    startTime: processIdentity.startTime,
  };
  const temporaryOwnerPath = `${ownerPath}.${processRecord.ownerId}.tmp`;
  try {
    await writeFile(temporaryOwnerPath, `${JSON.stringify(processRecord)}\n`, {
      flag: "wx",
      mode: 0o600,
    });
    await rename(temporaryOwnerPath, ownerPath);
  } catch (error: unknown) {
    try {
      await rm(temporaryOwnerPath, { force: true });
    } finally {
      await nodeLock.release();
    }
    throw error;
  }
  return {
    path: nodeLock.path,
    ownerId: processRecord.ownerId,
    release: async () => {
      try {
        const currentRecord = await readCurrentConnectorProcess(nodeLock.path);
        if (currentRecord?.ownerId === processRecord.ownerId) {
          await rm(ownerPath, { force: true });
        }
      } finally {
        await nodeLock.release();
      }
    },
  };
}

export async function stopUnsupervisedConnector(
  options: StopUnsupervisedConnectorOptions,
): Promise<NodeLock> {
  const lockPath = nodeLockPath(options.stateRoot, options.nodeId);
  const lockDirectory = `${lockPath}.lock`;
  await refuseLegacyLockDirectory(lockPath, lockDirectory);
  let processRecord: ConnectorProcessRecord;
  try {
    processRecord = parseConnectorProcessRecord(
      await readFile(connectorOwnerPath(lockPath), "utf8"),
    );
  } catch (error: unknown) {
    if (isMissingFile(error)) {
      if (!(await isDirectoryPath(lockDirectory))) {
        return await acquireRestartNodeLock(options);
      }
      throw legacyLockDirectoryError(lockPath, lockDirectory);
    }
    throw error;
  }

  if (processRecord.entrypoint !== resolve(options.entrypoint)) {
    throw new Error(
      `connector lock at ${lockDirectory} belongs to a different connector executable`,
    );
  }
  if (processRecord.startTime === undefined) {
    throw new Error(
      `connector restart record at ${lockDirectory} has no process start time; refusing to signal its pid`,
    );
  }
  const processIdentity = await (options.readProcessIdentity ?? readProcessIdentity)(
    processRecord.pid,
    options.platform,
  );
  if (processIdentity === undefined) {
    return await acquireRestartNodeLock(options, processRecord, true);
  }
  if (!sameProcessIdentity(processRecord, processIdentity)) {
    throw new Error(`process ${String(processRecord.pid)} identity changed; refusing to signal it`);
  }
  if (!commandLineHasEntrypoint(
    processIdentity.commandLine,
    processRecord.entrypoint,
    options.platform,
    processRecord.cwd,
  )) {
    throw new Error(
      `process ${String(processRecord.pid)} does not match the connector recorded at ${processRecord.entrypoint}`,
    );
  }

  await refuseLegacyLockDirectory(lockPath, lockDirectory);

  const immediatelyBeforeSignal = await (options.readProcessIdentity ?? readProcessIdentity)(
    processRecord.pid,
    options.platform,
  );
  if (immediatelyBeforeSignal === undefined) {
    return await acquireRestartNodeLock(options, processRecord, true);
  }
  if (!sameProcessIdentity(processRecord, immediatelyBeforeSignal)
    || !commandLineHasEntrypoint(
      immediatelyBeforeSignal.commandLine,
      processRecord.entrypoint,
      options.platform,
      processRecord.cwd,
    )) {
    throw new Error(`process ${String(processRecord.pid)} identity changed before signal; refusing to signal it`);
  }

  try {
    process.kill(processRecord.pid, "SIGTERM");
  } catch (error: unknown) {
    if (!isMissingProcess(error)) {
      throw error;
    }
  }
  await (options.waitForExit ?? waitForProcessExit)(processRecord.pid);
  return await acquireRestartNodeLock(options, processRecord, true);
}

async function acquireRestartNodeLock(
  options: StopUnsupervisedConnectorOptions,
  expectedRecord?: ConnectorProcessRecord,
  waitForLockRelease = false,
): Promise<NodeLock> {
  const clock = options.clock ?? REAL_RESTART_CLOCK;
  const deadline = clock.now() + RESTART_NODE_LOCK_WAIT_MS;
  while (true) {
    try {
      return await acquireNodeLock({
        stateRoot: options.stateRoot,
        nodeId: options.nodeId,
        onCompromised: options.onCompromised,
      });
    } catch (error: unknown) {
      if (!(error instanceof NodeLockUnavailableError) || !waitForLockRelease) {
        throw error;
      }

      const currentRecord = await readCurrentConnectorProcess(
        nodeLockPath(options.stateRoot, options.nodeId),
      );
      if (
        expectedRecord === undefined
        || (currentRecord !== undefined && !sameConnectorProcess(currentRecord, expectedRecord))
      ) {
        throw new Error(
          `connector lock at ${error.lockPath}.lock changed while restart was waiting; refusing to stop another copy`,
          { cause: error },
        );
      }
      if (clock.now() >= deadline) {
        throw error;
      }
      const remainingMilliseconds = deadline - clock.now();
      if (remainingMilliseconds <= 0) {
        throw error;
      }
      await clock.sleep(Math.min(50, remainingMilliseconds));
    }
  }
}

async function readCurrentConnectorProcess(
  lockPath: string,
): Promise<ConnectorProcessRecord | undefined> {
  try {
    return parseConnectorProcessRecord(await readFile(connectorOwnerPath(lockPath), "utf8"));
  } catch (error: unknown) {
    if (isMissingFile(error)) {
      return undefined;
    }
    throw error;
  }
}

function sameConnectorProcess(
  first: ConnectorProcessRecord,
  second: ConnectorProcessRecord,
): boolean {
  return first.pid === second.pid
    && first.entrypoint === second.entrypoint
    && first.ownerId === second.ownerId;
}

function defaultSupervisorFor(
  platform: NodeJS.Platform,
): NonNullable<NonNullable<CairnConfig["connector"]>["supervisor"]> | undefined {
  if (platform === "darwin") {
    return DEFAULT_CONNECTOR_SUPERVISOR_TARGETS.darwin;
  }
  if (platform === "win32") {
    return DEFAULT_CONNECTOR_SUPERVISOR_TARGETS.win32;
  }
  return undefined;
}

function systemdServiceUnit(unitName: string): string {
  return `${unitName}.service`;
}

// A user manager is reached through XDG_RUNTIME_DIR, which a non-login shell (ssh, wsl.exe -u) may lack.
function systemdUserEnvironment(userId?: number): NodeJS.ProcessEnv {
  return { ...process.env, XDG_RUNTIME_DIR: process.env.XDG_RUNTIME_DIR ?? `/run/user/${String(userId ?? "")}` };
}

/** `systemctl show` exits 0 for an unknown unit, so absence is read from LoadState. */
async function isSystemdUnitLoaded(unitName: string, userId: number | undefined, trackChild: (child: ChildProcess) => void): Promise<boolean> {
  const unit = systemdServiceUnit(unitName);
  const stdout = await runSystemctl(["--user", "show", "--property=LoadState", "--value", "--", unit], userId, trackChild);
  return stdout.trim() === "loaded";
}

/**
 * The restart for a supervisor that exists. With no configured supervisor, a Mac whose default job is absent restarts
 * its loaded pre-CAI-2830 connector job instead of starting a second connector beside it.
 */
async function presentSupervisorInvocation(
  supervisor: Exclude<NonNullable<NonNullable<CairnConfig["connector"]>["supervisor"]>, Readonly<{ kind: "systemd-user" }>>,
  invocation: ConnectorRestartInvocation,
  inferred: boolean,
  options: RestartConnectorOptions,
  restartTimeoutMilliseconds: number,
): Promise<ConnectorRestartInvocation | undefined> {
  if (supervisor.kind === "launchd" && options.isSupervisorAvailable === undefined) {
    const daemon = await launchdDaemonRestartInvocation(supervisor.label, { platform: options.platform });
    if (daemon !== undefined) return daemon;
  }
  const available = options.isSupervisorAvailable === undefined
    ? await isSupervisorAvailable(supervisor, options.userId)
    : await options.isSupervisorAvailable(invocation);
  if (available) return invocation;
  if (!inferred || options.platform !== "darwin") return undefined;
  const older = (await (options.listLaunchdLabels ?? (() => listLaunchdLabels(options.userId)))())
    .filter((label) => LEGACY_CONNECTOR_LAUNCHD_LABEL.test(label));
  if (older.length > 1) throw new Error(`several older connector jobs are loaded (${older.join(", ")}); set connector.supervisor to the one to restart`);
  const [label] = older;
  if (label === undefined) return undefined;
  // kickstart -k stops the job before anything checks the replacement, so it must be this install's connector first.
  const reading = await (options.readLaunchdJob ?? readLaunchdJob)(label);
  if (options.ownLaunch === undefined || !await runsThisConnector(reading, options.ownLaunch)) {
    throw new Error(`${label} is loaded but does not run this install's connector; set connector.supervisor to the job to restart`);
  }
  return connectorRestartInvocation({ kind: "launchd", label }, options.platform, options.userId, restartTimeoutMilliseconds);
}

async function runsThisConnector(reading: LaunchdJobReading, own: ConnectorLaunch): Promise<boolean> {
  // launchd runs Program in place of ProgramArguments[0], so a plist that sets it is not checked by the arguments.
  if (reading.program !== undefined) return false;
  const [program, entrypoint, ...rest] = reading.programArguments;
  if (program === undefined || entrypoint === undefined || rest.length > 0) return false;
  try {
    const [jobProgram, jobEntrypoint, ownProgram, ownEntrypoint] = await Promise.all([program, entrypoint, own.program, own.entrypoint].map((path) => realpath(path)));
    return jobProgram === ownProgram && jobEntrypoint === ownEntrypoint && resolveConfigFilePath(reading.environment) === own.configPath;
  } catch { return false; }
}

async function readLaunchdJob(label: string): Promise<LaunchdJobReading> {
  const inspection = await createLaunchdServiceManager().inspect({ kind: "launchd", label });
  const plist = inspection.status === "present" ? inspection.definitions[0]?.path : undefined;
  if (plist === undefined) throw new Error(`${label} is loaded but its plist could not be read; set connector.supervisor to the job to restart`);
  const stdout = await new Promise<string>((resolveText, rejectText) => {
    execFile("/usr/bin/plutil", ["-convert", "json", "-o", "-", plist], { windowsHide: true }, (error, text, stderr) => {
      if (error === null) resolveText(text);
      else rejectText(new Error(`plutil could not read ${plist}: ${stderr.trim() || error.message}`, { cause: error }));
    });
  });
  const parsed = JSON.parse(stdout) as { Program?: unknown; ProgramArguments?: unknown; EnvironmentVariables?: unknown };
  const programArguments = Array.isArray(parsed.ProgramArguments) && parsed.ProgramArguments.every((item) => typeof item === "string") ? parsed.ProgramArguments : [];
  const environment = typeof parsed.EnvironmentVariables === "object" && parsed.EnvironmentVariables !== null ? parsed.EnvironmentVariables as Record<string, string> : {};
  // Any Program key, even a malformed one, counts as set so the job is refused.
  return { ...(parsed.Program === undefined ? {} : { program: typeof parsed.Program === "string" ? parsed.Program : JSON.stringify(parsed.Program) }),
    programArguments, environment };
}

/** The third column of `launchctl list`; an unreadable listing refuses rather than reading as empty. */
function listLaunchdLabels(userId?: number): Promise<readonly string[]> {
  return new Promise((resolveLabels, rejectLabels) => {
    execFile(CONNECTOR_SUPERVISOR_EXECUTABLES.launchd, ["list"], { windowsHide: true }, (error, stdout, stderr) => {
      const [header, ...rows] = stdout.trimEnd().split(/\r?\n/u);
      const labels = rows.map((row) => row.split("\t")[2]);
      if (error !== null || header !== "PID\tStatus\tLabel" || labels.some((label) => label === undefined || label === "")) {
        rejectLabels(new Error(`launchctl list could not be read for user ${String(userId ?? "")}: ${stderr.trim() || error?.message || "unexpected listing"}`,
          { cause: error ?? undefined }));
        return;
      }
      resolveLabels(labels as string[]);
    });
  });
}

function isSupervisorAvailable(
  supervisor: Exclude<NonNullable<NonNullable<CairnConfig["connector"]>["supervisor"]>, Readonly<{ kind: "systemd-user" }>>,
  userId?: number,
): Promise<boolean> {
  const executable = supervisor.kind === "launchd"
    ? CONNECTOR_SUPERVISOR_EXECUTABLES.launchd
    : CONNECTOR_SUPERVISOR_EXECUTABLES.windowsTask;
  const argumentsList = supervisor.kind === "launchd"
    ? ["print", `gui/${String(userId ?? "")}/${supervisor.label}`]
    : [
        "-NoProfile",
        "-NonInteractive",
        "-Command",
        `try { Get-ScheduledTask -TaskName '${supervisor.taskName}' -ErrorAction Stop | Out-Null } catch { if ($_.FullyQualifiedErrorId -like 'CmdletizationQuery_NotFound_TaskName,*' -or $_.FullyQualifiedErrorId -like 'NoMatchingTaskFound,*') { exit 3 }; [Console]::Error.WriteLine($_.Exception.Message); exit 1 }`,
      ];
  const notFoundExitStatus = supervisor.kind === "launchd" ? 113 : 3;
  return new Promise<boolean>((resolveAvailability, rejectAvailability) => {
    execFile(
      executable,
      argumentsList,
      { windowsHide: true },
      (error, stdout, stderr) => {
        if (error === null) {
          resolveAvailability(true);
          return;
        }
        const errorCode = (error as Error & Readonly<{ code?: unknown }>).code;
        if (errorCode === notFoundExitStatus) {
          resolveAvailability(false);
          return;
        }
        const detail = stderr.trim() || stdout.trim() || error.message;
        rejectAvailability(new Error(
          `${executable} could not check whether the connector supervisor exists: ${detail}`,
          { cause: error },
        ));
      },
    );
  });
}

export async function readCurrentProcessRecord(
  stateRoot: string,
  nodeId: string,
): Promise<ConnectorProcessRecord | undefined> {
  const lockPath = nodeLockPath(stateRoot, nodeId);
  return await readCurrentConnectorProcess(lockPath);
}

async function waitForReplacementConnector(
  stateRoot: string,
  nodeId: string,
  previousOwner: ConnectorProcessRecord | undefined,
  restartStartedAt: number,
  timeoutMilliseconds: number,
  options: RestartConnectorOptions,
): Promise<void> {
  const clock = options.clock ?? REAL_RESTART_CLOCK;
  const deadline = clock.now() + timeoutMilliseconds;
  let lastSeen = "no connector owner record";
  while (true) {
    const currentOwner = await (options.readCurrentProcessRecord ?? readCurrentProcessRecord)(
      stateRoot,
      nodeId,
    );
    if (currentOwner === undefined) {
      lastSeen = "no connector owner record";
    } else if (
      previousOwner !== undefined
      && (currentOwner.ownerId === previousOwner.ownerId || currentOwner.pid === previousOwner.pid)
    ) {
      lastSeen = `the old owner remains (pid ${String(currentOwner.pid)}, owner ${currentOwner.ownerId})`;
    } else if (
      previousOwner === undefined
      && !isProcessStartTimeAfter(currentOwner.startTime, restartStartedAt)
    ) {
      lastSeen = `owner ${currentOwner.ownerId} at pid ${String(currentOwner.pid)} started before the restart began`;
    } else if (await (options.isProcessAlive ?? isRecordedProcessAlive)(currentOwner, options.platform)) {
      return;
    } else {
      lastSeen = `owner ${currentOwner.ownerId} at pid ${String(currentOwner.pid)} is not the recorded live process`;
    }

    const remainingMilliseconds = deadline - clock.now();
    if (remainingMilliseconds <= 0) {
      throw new Error(
        `supervisor returned success but did not produce a live replacement connector within ${String(timeoutMilliseconds)} ms; last seen: ${lastSeen}`,
      );
    }
    await clock.sleep(Math.min(100, remainingMilliseconds));
  }
}

/**
 * Accepts only a new activation of the unit whose main process, or the log runner's only child, is the recorded, live connector. Start
 * times are not compared: ps reports them to the whole second, so a restart within one second of the
 * request would read as stale.
 */
async function waitForSystemdReplacement(
  unit: string,
  before: SystemdUnitReading,
  stateRoot: string,
  timeoutMilliseconds: number,
  options: RestartConnectorOptions,
  readUnit: (unit: string, userId?: number) => Promise<SystemdUnitReading>,
): Promise<void> {
  const clock = options.clock ?? REAL_RESTART_CLOCK;
  const deadline = clock.now() + timeoutMilliseconds;
  let lastSeen: string;
  while (true) {
    const current = await readUnit(unit, options.userId);
    if (current.activeState !== "active" || current.mainPid === 0) {
      lastSeen = `${unit} is ${current.activeState} with no main process`;
    } else if (current.invocationId === "" || current.invocationId === before.invocationId || current.mainPid === before.mainPid) {
      lastSeen = `${unit} still runs its previous activation (pid ${String(before.mainPid)})`;
    } else {
      const owner = await (options.readCurrentProcessRecord ?? readCurrentProcessRecord)(stateRoot, options.nodeId);
      const children = owner === undefined || owner.pid === current.mainPid ? undefined
        : await (options.readChildProcesses ?? readLinuxChildProcesses)(current.mainPid).catch((error: unknown) => error instanceof Error ? error : new Error(String(error)));
      const ownerProblem = systemdOwnerProblem(current.mainPid, owner?.pid, children);
      const alive = ownerProblem === undefined && owner !== undefined
        && await (options.isProcessAlive ?? isRecordedProcessAlive)(owner, options.platform);
      if (alive) return;
      lastSeen = ownerProblem ?? `owner ${owner!.ownerId} at pid ${String(owner!.pid)} is not the recorded live process`;
    }
    const remainingMilliseconds = deadline - clock.now();
    if (remainingMilliseconds <= 0) {
      throw new Error(`systemctl restarted ${unit} but no live replacement connector appeared within ${String(timeoutMilliseconds)} ms; last seen: ${lastSeen}`);
    }
    await clock.sleep(Math.min(100, remainingMilliseconds));
  }
}

function systemdOwnerProblem(mainPid: number, ownerPid: number | undefined, children: readonly number[] | Error | undefined): string | undefined {
  if (children instanceof Error) return `the children of main process ${String(mainPid)} are unreadable: ${children.message}`;
  if (ownerPid !== undefined && (ownerPid === mainPid || (children?.length === 1 && children[0] === ownerPid))) return undefined;
  const missingOwner = `main process ${String(mainPid)} has not recorded itself as the connector owner`;
  return children === undefined ? missingOwner : `${missingOwner}, and its children are [${children.join(", ")}]`;
}

async function readLinuxChildProcesses(pid: number): Promise<readonly number[]> {
  const tasks = await readdir(`/proc/${String(pid)}/task`);
  const children = await Promise.all(tasks.map(async (task) => (await readFile(`/proc/${String(pid)}/task/${task}/children`, "utf8")).trim()));
  const pids = children.flatMap((listed) => listed === "" ? [] : listed.split(/\s+/u)).map(Number);
  if (pids.some((child) => !Number.isSafeInteger(child) || child <= 0)) throw new Error(`Cannot read the children of process ${String(pid)}.`);
  return pids;
}

async function readSystemdUnit(unit: string, userId: number | undefined, trackChild: (child: ChildProcess) => void): Promise<SystemdUnitReading> {
  const stdout = await runSystemctl(["--user", "show", "--property=ActiveState,MainPID,InvocationID", "--", unit], userId, trackChild);
  const values = new Map(stdout.split("\n").flatMap((line) => {
    const separator = line.indexOf("=");
    return separator === -1 ? [] : [[line.slice(0, separator), line.slice(separator + 1)] as const];
  }));
  const activeState = values.get("ActiveState");
  const mainPid = Number(values.get("MainPID"));
  const invocationId = values.get("InvocationID");
  if (activeState === undefined || invocationId === undefined || !Number.isSafeInteger(mainPid) || mainPid < 0) {
    throw new Error(`systemctl --user show ${unit} printed no readable ActiveState, MainPID and InvocationID`);
  }
  return { activeState, mainPid, invocationId };
}

function withSystemdDeadline<Result>(
  options: RestartConnectorOptions,
  step: "show" | "restart",
  operation: (trackChild: (child: ChildProcess) => void) => Promise<Result>,
): Promise<Result> {
  const milliseconds = options.toolTimeoutMilliseconds ?? 15_000;
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) throw new RangeError("systemd tool deadline must be positive and finite");
  const schedule = options.toolClock?.schedule.bind(options.toolClock) ?? ((callback: () => void, delay: number) => {
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  });
  return new Promise<Result>((resolveResult, rejectResult) => {
    let child: ChildProcess | undefined;
    let finished = false;
    const cancel = schedule(() => {
      if (finished) return;
      finished = true;
      cancel();
      try { killSystemctlGroup(child); }
      catch (error) { rejectResult(error instanceof Error ? error : new Error("systemctl process cleanup failed", { cause: error })); return; }
      rejectResult(new DOMException(`systemctl ${step} timed out`, "TimeoutError"));
    }, milliseconds);
    const finish = (): boolean => {
      if (finished) return false;
      finished = true;
      cancel();
      return true;
    };
    const fail = (error: unknown): void => {
      if (finish()) rejectResult(error instanceof Error ? error : new Error(typeof error === "string" ? error : "systemctl failed", { cause: error }));
    };
    try {
      operation((started) => { child = started; }).then((result) => { if (finish()) resolveResult(result); }, fail);
    } catch (error) { fail(error); }
  });
}

function killSystemctlGroup(child: ChildProcess | undefined): void {
  if (child?.pid === undefined) return;
  // Descendants can keep the output pipes open after their parent exits.
  try { process.kill(-child.pid, "SIGKILL"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
}

function runSystemctl(argumentsList: readonly string[], userId: number | undefined, trackChild: (child: ChildProcess) => void): Promise<string> {
  return new Promise<string>((resolveOutput, rejectOutput) => {
    const child = spawn(CONNECTOR_SUPERVISOR_EXECUTABLES.systemdUser, [...argumentsList], {
      env: systemdUserEnvironment(userId), detached: true, stdio: ["ignore", "pipe", "pipe"],
    });
    trackChild(child);
    let stdout = "";
    let stderr = "";
    let outputLimited = false;
    const append = (text: string, output: "stdout" | "stderr"): void => {
      if (outputLimited) return;
      if (output === "stdout") stdout += text;
      else stderr += text;
      if (Buffer.byteLength(stdout) > 1_048_576 || Buffer.byteLength(stderr) > 1_048_576) {
        outputLimited = true;
        try { killSystemctlGroup(child); }
        catch (error) { rejectOutput(error instanceof Error ? error : new Error("systemctl process cleanup failed", { cause: error })); return; }
        rejectOutput(new Error("systemctl output limit exceeded"));
      }
    };
    child.stdout.setEncoding("utf8").on("data", (text: string) => append(text, "stdout"));
    child.stderr.setEncoding("utf8").on("data", (text: string) => append(text, "stderr"));
    child.once("error", rejectOutput);
    child.once("close", (exitCode, signal) => {
      if (exitCode === 0) resolveOutput(stdout);
      else rejectOutput(new Error(`systemctl ${argumentsList[1] ?? "run"} failed: ${stderr.trim() || stdout.trim() || signal || String(exitCode)}`));
    });
  });
}

function isProcessStartTimeAfter(startTime: string | undefined, restartStartedAt: number): boolean {
  const parsedStartTime = parseProcessStartTime(startTime);
  return parsedStartTime !== undefined && parsedStartTime > restartStartedAt;
}

function parseProcessStartTime(startTime: string | undefined): number | undefined {
  if (startTime === undefined || startTime.length === 0) {
    return undefined;
  }
  const parsedStartTime = /^\d{4}-\d{2}-\d{2}T/u.test(startTime)
    ? Date.parse(startTime)
    : Date.parse(`${startTime} UTC`);
  return Number.isNaN(parsedStartTime) ? undefined : parsedStartTime;
}

async function isRecordedProcessAlive(
  processRecord: ConnectorProcessRecord,
  platform: NodeJS.Platform,
): Promise<boolean> {
  const currentIdentity = await readProcessIdentity(processRecord.pid, platform);
  return currentIdentity !== undefined
    && sameProcessIdentity(processRecord, currentIdentity)
    && commandLineHasEntrypoint(
      currentIdentity.commandLine,
      processRecord.entrypoint,
      platform,
      processRecord.cwd,
    );
}

const REAL_RESTART_CLOCK: RestartClock = {
  now: () => performance.now(),
  sleep: async (milliseconds) => {
    await new Promise<void>((resolveSleep) => setTimeout(resolveSleep, milliseconds));
  },
};

function runSupervisor(invocation: ConnectorRestartInvocation): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    execFile(
      invocation.executable,
      [...invocation.arguments],
      { windowsHide: true, env: process.env },
      (error, stdout, stderr) => {
        if (error !== null) {
          const detail = stderr.trim() || stdout.trim() || error.message;
          reject(new Error(
            `${invocation.executable} failed to restart the connector: ${detail}`,
            { cause: error },
          ));
          return;
        }
        resolve();
      },
    );
  });
}

function connectorOwnerPath(lockPath: string): string {
  return `${lockPath}.connector-owner.json`;
}

function parseConnectorProcessRecord(text: string): ConnectorProcessRecord {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text) as unknown;
  } catch (error: unknown) {
    throw new Error("connector restart record is not valid JSON", { cause: error });
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("connector restart record must be an object");
  }
  const record = parsed as Record<string, unknown>;
  if (!Number.isSafeInteger(record.pid) || (record.pid as number) < 1) {
    throw new Error("connector restart record has an invalid process id");
  }
  if (typeof record.entrypoint !== "string" || record.entrypoint.length === 0) {
    throw new Error("connector restart record has no executable path");
  }
  if (typeof record.ownerId !== "string" || record.ownerId.length === 0) {
    throw new Error("connector restart record has no owner id");
  }
  return {
    pid: record.pid as number,
    entrypoint: resolve(record.entrypoint),
    ownerId: record.ownerId,
    cwd: resolve(typeof record.cwd === "string" && record.cwd.length > 0 ? record.cwd : process.cwd()),
    ...(typeof record.startTime === "string" && record.startTime.length > 0
      ? { startTime: record.startTime }
      : {}),
  };
}

function requiredRecordString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`connector restart record has no ${fieldName}`);
  }
  return value;
}

function sameProcessIdentity(record: ConnectorProcessRecord, identity: ProcessIdentity): boolean {
  return record.startTime !== undefined && record.startTime === identity.startTime;
}

async function readProcessIdentity(
  pid: number,
  platform: NodeJS.Platform,
): Promise<ProcessIdentity | undefined> {
  try {
    process.kill(pid, 0);
  } catch (error: unknown) {
    if (isMissingProcess(error)) {
      return undefined;
    }
    throw error;
  }

  if (platform === "win32") {
    const query = await runCommand("powershell.exe", [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      `$process = Get-CimInstance Win32_Process -Filter 'ProcessId = ${String(pid)}'; if ($null -eq $process) { exit 3 }; [Console]::Out.WriteLine((ConvertTo-Json -Compress @{ startTime = $process.CreationDate.ToUniversalTime().ToString('o'); commandLine = $process.CommandLine }))`,
    ]);
    if (query.error !== null) {
      if (processIsMissing(pid)) {
        return undefined;
      }
      throw new Error(
        `powershell.exe could not verify connector process ${String(pid)}: ${query.stderr.trim() || query.error.message}`,
        { cause: query.error },
      );
    }
    try {
      const parsed: unknown = JSON.parse(query.stdout.trim());
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        throw new Error("process query returned no object");
      }
      const values = parsed as Record<string, unknown>;
      return {
        startTime: requiredRecordString(values.startTime, "process start time"),
        commandLine: requiredRecordString(values.commandLine, "process command line"),
      };
    } catch (error: unknown) {
      throw new Error(`powershell.exe returned invalid identity for process ${String(pid)}`, { cause: error });
    }
  }

  const psEnvironment = { ...process.env, LC_ALL: "C", TZ: "UTC" };
  const [startTimeResult, commandLineResult] = await Promise.all([
    runCommand("ps", ["-p", String(pid), "-o", "lstart="], { env: psEnvironment }),
    runCommand("ps", ["-ww", "-p", String(pid), "-o", "command="], { env: psEnvironment }),
  ]);
  if (startTimeResult.error !== null || commandLineResult.error !== null) {
    if (processIsMissing(pid)) {
      return undefined;
    }
    const failure = startTimeResult.error ?? commandLineResult.error;
    const diagnostic = startTimeResult.stderr.trim() || commandLineResult.stderr.trim();
    throw new Error(
      `ps could not verify connector process ${String(pid)}: ${diagnostic || failure?.message || "no process identity output"}`,
      { cause: failure ?? undefined },
    );
  }
  const startTime = startTimeResult.stdout.trim();
  const commandLine = commandLineResult.stdout.trim();
  if (startTime.length === 0 || commandLine.length === 0) {
    if (processIsMissing(pid)) {
      return undefined;
    }
    throw new Error(`ps returned incomplete identity for live connector process ${String(pid)}`);
  }
  return { startTime, commandLine };
}

function runCommand(
  executable: string,
  argumentsList: readonly string[],
  options: Readonly<{ env?: NodeJS.ProcessEnv }> = {},
): Promise<Readonly<{ error: Error | null; stdout: string; stderr: string }>> {
  return new Promise((resolveCommand) => {
    execFile(executable, [...argumentsList], {
      encoding: "utf8",
      ...options,
      windowsHide: true,
    }, (error, stdout, stderr) => {
      resolveCommand({ error, stdout: String(stdout), stderr: String(stderr) });
    });
  });
}

function processIsMissing(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error: unknown) {
    if (isMissingProcess(error)) {
      return true;
    }
    throw error;
  }
}

function commandLineHasEntrypoint(
  commandLine: string,
  entrypoint: string,
  platform: NodeJS.Platform,
  workingDirectory = process.cwd(),
): boolean {
  const argumentsList = parseCommandLine(commandLine, platform);
  const executablePath = argumentsList[0];
  if (executablePath === undefined || normalizeExecutableBasename(executablePath, platform)
    !== normalizeExecutableBasename(process.execPath, platform)) {
    return false;
  }
  const scriptArgument = nodeScriptArgument(argumentsList.slice(1));
  if (scriptArgument === undefined || scriptArgument.startsWith("-")) {
    return false;
  }
  const resolvedScript = resolve(workingDirectory, scriptArgument);
  return normalizeProcessPath(resolvedScript, platform) === normalizeProcessPath(entrypoint, platform);
}

function normalizeExecutableBasename(executablePath: string, platform: NodeJS.Platform): string {
  const executableName = basename(executablePath).toLowerCase();
  return platform === "win32" ? executableName.replace(/\.exe$/u, "") : executableName;
}

function nodeScriptArgument(argumentsList: readonly string[]): string | undefined {
  const optionsWithoutScript = new Set(["-e", "--eval", "-p", "--print"]);
  const optionsWithValues = new Set([
    "-r", "--require", "--import", "--loader",
    "--experimental-loader", "--conditions", "-C", "--title", "--inspect-port",
    "--watch-path", "--test-name-pattern", "--env-file", "--openssl-config",
    "--test-reporter", "--test-reporter-destination", "--test-skip-pattern", "--test-timeout",
    "--test-concurrency", "--icu-data-dir", "--max-http-header-size", "--redirect-warnings",
    "--secure-heap", "--stack-trace-limit", "--trace-event-categories",
  ]);
  for (let argumentIndex = 0; argumentIndex < argumentsList.length; argumentIndex += 1) {
    const argument = argumentsList[argumentIndex];
    if (argument === undefined) {
      continue;
    }
    if (argument === "--") {
      return argumentsList[argumentIndex + 1];
    }
    if (optionsWithoutScript.has(argument)) {
      return undefined;
    }
    if (argument.startsWith("--eval=") || argument.startsWith("--print=")
      || (argument.startsWith("-e") && argument.length > 2)
      || (argument.startsWith("-p") && argument.length > 2)) {
      return undefined;
    }
    if (optionsWithValues.has(argument)) {
      argumentIndex += 1;
      continue;
    }
    if (argument.startsWith("--require=") || argument.startsWith("--import=")
      || argument.startsWith("--loader=") || argument.startsWith("--experimental-loader=")) {
      continue;
    }
    if (argument.startsWith("-")) {
      continue;
    }
    return argument;
  }
  return undefined;
}

function parseCommandLine(commandLine: string, platform: NodeJS.Platform): string[] {
  const parserState: CommandLineParserState = {
    argumentsList: [],
    currentArgument: "",
    quote: undefined,
  };
  for (let characterIndex = 0; characterIndex < commandLine.length; characterIndex += 1) {
    const character = commandLine[characterIndex];
    if (character !== undefined) {
      characterIndex = consumeCommandLineCharacter(commandLine, characterIndex, character, platform, parserState);
    }
  }
  finishCommandLineArgument(parserState);
  return parserState.argumentsList;
}

type CommandLineParserState = {
  argumentsList: string[];
  currentArgument: string;
  quote: "'" | '"' | undefined;
};

function consumeCommandLineCharacter(
  commandLine: string,
  characterIndex: number,
  character: string,
  platform: NodeJS.Platform,
  parserState: CommandLineParserState,
): number {
  if (platform === "win32" && character === "\\") {
    return appendWindowsBackslashes(commandLine, characterIndex, parserState);
  }
  if (platform !== "win32" && character === "\\" && characterIndex + 1 < commandLine.length) {
    const escapedCharacterIndex = characterIndex + 1;
    parserState.currentArgument += commandLine[escapedCharacterIndex] ?? "";
    return escapedCharacterIndex;
  }
  if (isCommandLineQuote(character, platform) && (parserState.quote === undefined || parserState.quote === character)) {
    parserState.quote = parserState.quote === undefined ? character : undefined;
    return characterIndex;
  }
  if (/\s/u.test(character) && parserState.quote === undefined) {
    finishCommandLineArgument(parserState);
    return characterIndex;
  }
  parserState.currentArgument += character;
  return characterIndex;
}

function appendWindowsBackslashes(
  commandLine: string,
  characterIndex: number,
  parserState: CommandLineParserState,
): number {
  let slashCount = 1;
  while (commandLine[characterIndex + 1] === "\\") {
    slashCount += 1;
    characterIndex += 1;
  }
  if (commandLine[characterIndex + 1] !== '"') {
    parserState.currentArgument += "\\".repeat(slashCount);
    return characterIndex;
  }
  parserState.currentArgument += "\\".repeat(Math.floor(slashCount / 2));
  if (slashCount % 2 === 1) {
    parserState.currentArgument += '"';
  } else {
    parserState.quote = parserState.quote === '"' ? undefined : '"';
  }
  return characterIndex + 1;
}

function isCommandLineQuote(character: string, platform: NodeJS.Platform): character is "'" | '"' {
  return character === '"' || (platform !== "win32" && character === "'");
}

function finishCommandLineArgument(parserState: CommandLineParserState): void {
  if (parserState.currentArgument.length === 0) {
    return;
  }
  parserState.argumentsList.push(parserState.currentArgument);
  parserState.currentArgument = "";
}

function normalizeProcessPath(path: string, platform: NodeJS.Platform): string {
  const normalizedPath = resolve(path).split(sep).join("/");
  return platform === "win32" ? normalizedPath.toLowerCase() : normalizedPath;
}

async function waitForProcessExit(pid: number): Promise<void> {
  const deadline = performance.now() + 15_000;
  while (performance.now() < deadline) {
    try {
      process.kill(pid, 0);
    } catch (error: unknown) {
      if (isMissingProcess(error)) {
        return;
      }
      throw error;
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 50));
  }
  throw new Error(`connector process ${String(pid)} did not stop; refusing to start another copy`);
}

async function isDirectoryPath(path: string): Promise<boolean> {
  try {
    return (await lstat(path)).isDirectory();
  } catch (error: unknown) {
    if (isMissingFile(error)) {
      return false;
    }
    throw error;
  }
}

async function refuseLegacyLockDirectory(lockPath: string, lockDirectory: string): Promise<void> {
  if (await isDirectoryPath(lockDirectory)) {
    throw legacyLockDirectoryError(lockPath, lockDirectory);
  }
}

function legacyLockDirectoryError(lockPath: string, lockDirectory: string): NodeLockUnavailableError {
  return new NodeLockUnavailableError(
    lockPath,
    `an older release's directory lock is present; stop every older connector, including one a supervisor manages, then remove the empty directory ${lockDirectory} by hand`,
  );
}

function isMissingFile(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && (error as Readonly<{ code?: unknown }>).code === "ENOENT";
}

function isMissingProcess(error: unknown): boolean {
  return typeof error === "object"
    && error !== null
    && (error as Readonly<{ code?: unknown }>).code === "ESRCH";
}
