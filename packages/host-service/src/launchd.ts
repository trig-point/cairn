import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { link, mkdir, open, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { CONNECTOR_SUPERVISOR_EXECUTABLES } from "@cairn/contract/config";
import { agentCliRefusal } from "./agent-cli-refusal.ts";
import { launchdAgentDirectories, resolveAgentCliInLoginShell, resolveServiceAgentCli, servicePathDirectories, type AgentCliLookup, type AgentCliResolver } from "./agent-cli-lookup.ts";
import { keepAgentWinners, launchdRecordedEnvironment } from "./launchd-agent-winners.ts";
import { launchdLaunchCommand, launchdPlistDifferences, launchdProgramArguments, escapeXml } from "./launchd-plist.ts";
import { confirmStartFolder, isStartProgram, launchdStart, launchdStartMissing, moveStartLink, pruneStartFolders, readConfirmedStart, readInstalledStart, readNextStart, startFolderName, writeStartFolder, type InstalledStart, type LaunchdStart } from "./launchd-start.ts";
import { createLaunchdDaemon, launchdRemovalCommand, SYSTEM_LAUNCHCTL, REMOVAL_NEEDS_SUDO, UPDATE_NEEDS_SUDO, type LaunchdBootOptions, type LaunchdDaemon } from "./launchd-daemon.ts";
import { AGY_LAUNCHER_PATH_KEY, AGY_PATH_KEY, antigravityPathProblem, antigravityRenderEvidence, definitionHasAntigravity, readAntigravityPaths,
  matchAcceptedDefinitions, revalidateServiceApply, serviceFileExists, verifyAntigravityPaths, verifyOwnedDefinitions, withAntigravityEnvironment, type PreparedAntigravityPaths } from "./antigravity-service.ts";
import { parseLaunchdReading } from "./darwin-launchd-reading.ts";
import { serviceCommand } from "./service-log.ts";
import { pathLeadProblem, serviceName, servicePathLead, SERVICE_ENVIRONMENT_KEYS, type AgentWinner, type ConnectorSnapshot, type PreviousJobState, type ServiceDefinition, type ServiceInspection,
  type ServiceInspectionOptions, type ServiceManager, type ServiceResult, type ServiceSpec, type ServiceTarget } from "./service.ts";

import type { ServiceToolRunner, ToolRun } from "./command-policy.ts";
import { missingLaunchdService } from "@cairn/contract";
export type { ToolRun, ToolRunner } from "./command-policy.ts";

/** The filesystem calls that write job definitions; `read` answers undefined for a missing file. */
type DefinitionFiles = Readonly<{
  makeDirectory(path: string): Promise<void>;
  read(path: string): Promise<string | undefined>;
  write(path: string, text: string): Promise<void>;
  move(fromPath: string, toPath: string): Promise<void>;
  remove(path: string): Promise<void>;
}>;

export type LaunchdServiceOptions = Readonly<{
  platform?: NodeJS.Platform;
  userId?: number;
  /** Where job definitions are written; defaults to the user's LaunchAgents directory. */
  agentsDirectory?: string;
  boot?: LaunchdBootOptions;
  resolveAgentCli?: AgentCliResolver;
  runTool?: ServiceToolRunner;
  /** Waits between checks that a booted-out job has left launchd. */
  pauseBetweenChecks?: () => Promise<void>;
  probeProcess?: (pid: number) => boolean;
  deadline?: (milliseconds: number) => AbortSignal;
  now?: () => number;
  endProcess?: (pid: number) => void;
}>;

export const LAUNCHD_SYSTEM_PATH = ["/usr/bin", "/bin", "/usr/sbin", "/sbin"] as const;

/**
 * The only variables a job definition may carry besides PATH. The plist is a file on disk, so
 * anything else (a provider key above all) is refused rather than persisted. The config loader
 * reads HOME and the two XDG roots; `PROCESS_LAUNCHED_BY_Q` keeps Kiro and Amazon Q shell
 * hooks out of agent panes (design decision 22). `CAIRN_INSTALLED_AGENT_KINDS` tells the
 * connector which installed CLIs to probe.
 */
export { SERVICE_ENVIRONMENT_KEYS };

const PLIST_LINTER = "/usr/bin/plutil";
const LABEL_PATTERN = /^[A-Za-z0-9_.-]+$/u;
const START_CHECK_LIMIT = 50;
const CHECK_SPACING_MILLISECONDS = 100;
const BOOTOUT_DEADLINE_MILLISECONDS = 10_000;
const INSPECT_DEADLINE_MILLISECONDS = 8_000;
/** launchd's default minimum run time: a process that ends sooner is one it holds back before the next start. */
const PROVEN_RUN_MILLISECONDS = 10_000;
/** The old process's shutdown, launchd's longest wait before a start, and room for the start itself. */
const RELEASE_START_MILLISECONDS = 45_000;

/** `plist` is the whole job. With `start` it lies behind the link, and `start.file` is what launchd reads. */
type PreparedJob = Readonly<{ label: string; definitionPath: string; plist: string; start?: LaunchdStart | undefined; environment: ReturnType<typeof launchdServiceEnvironment>;
  pair?: PreparedAntigravityPaths; agentWinners?: readonly AgentWinner[] }>;
type EndedProcess = Readonly<{ pid?: number; runs?: number }>;
/** A job launchd has just loaded: every start it counts is one of the new release. */
const NEVER_STARTED: EndedProcess = { runs: 0 };
type StepFailure = Readonly<{ step: string; message: string; unread?: UnreadableJob }>;

/** launchctl or ps gave no usable answer, so nothing is known about the job. */
class UnreadableJob extends Error {}

/** Reads again until there is an answer. When the time is up "could not read" is the result, never a yes or a no. */
async function untilRead<Reading>(options: LaunchdServiceOptions, what: string, read: (signal: AbortSignal) => Promise<Reading>): Promise<Reading> {
  const now = options.now ?? (() => performance.now());
  const signal = (options.deadline ?? AbortSignal.timeout)(BOOTOUT_DEADLINE_MILLISECONDS);
  let last = "no answer in time";
  for (const limit = now() + BOOTOUT_DEADLINE_MILLISECONDS; !signal.aborted && now() <= limit;) {
    try { return await read(signal); }
    catch (error) {
      if (error instanceof UnreadableJob) last = error.message;
      else if (!signal.aborted) throw error;
    }
    await (options.pauseBetweenChecks?.() ?? pause(CHECK_SPACING_MILLISECONDS, undefined, { signal })).catch((error: unknown) => { if (!signal.aborted) throw error; });
  }
  throw new UnreadableJob(`Could not read ${what}: ${last}`);
}
type DefinitionState = Readonly<{ text: string | undefined; loaded: boolean }>;
type StopMode = "stop" | "stop owned replacement" | "observe";
type RestoreMode = StopMode | "confirmed gone";
type TeardownResult = { gone: true; stopped: boolean; interrupted: string | undefined }
  | { gone: false; stopped: boolean; detail: string; running: boolean; refusal?: "status" | "ownership" };
type RestoreResult = Readonly<{ state: PreviousJobState; note: string; refusal?: string; previousRelease?: string;
  recovery?: "definition write failed" | "definition restored, not running" | "definition restored, activation unconfirmed" }>;
type PublicationProgress = { published: boolean; bootstrapAttempted: boolean; cleanupWarning?: string };
type MigrationProgress = {
  stop: "not attempted" | "attempted" | "confirmed";
  plistRemoved: boolean;
  wasLoaded: boolean;
  lastConfirmed: "loaded" | "unloaded";
  daemon: PublicationProgress;
};

const files: DefinitionFiles = {
  async makeDirectory(path) {
    await mkdir(path, { recursive: true });
  },
  async read(path) {
    try {
      return await readFile(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
      throw error;
    }
  },
  write: (path, text) => writeFile(path, text, { mode: 0o600 }),
  move: (fromPath, toPath) => rename(fromPath, toPath),
  remove: (path) => rm(path, { force: true }),
};

export function createLaunchdServiceManager(options: LaunchdServiceOptions = {}): ServiceManager & {
  unload(label: string): Promise<void>;
} {
  const agent = createLaunchdDomain(options);
  if (options.boot === undefined || (options.platform ?? process.platform) !== "darwin") return agent.manager;
  const boot = options.boot;
  const system = createLaunchdDaemon(boot, options.userId ?? process.getuid?.(), options.runTool ?? runToolProcess);
  const daemon = createLaunchdDomain(options, system);

  async function select(target: ServiceTarget, reading?: ServiceInspectionOptions) {
    if (target.kind !== "launchd" || !LABEL_PATTERN.test(target.label) || !boot.labels.includes(target.label)) return { current: agent, desired: agent };
    const name = target.label;
    try {
      if (boot.start !== "machine") {
        const installed = await Promise.all(boot.labels.map(label => system.read(label)));
        if (installed.every(text => text === undefined)) return { current: agent, desired: agent };
        if (boot.start === "sign-in") return { problem: "Cairn starts with this Mac. It cannot change back to starting at sign-in yet." };
      }
      const installed = await daemon.manager.inspect(target, reading);
      if (installed.status === "unreadable") return { problem: installed.message };
      const user = await agent.manager.inspect(target, reading);
      if (user.status === "unreadable") return { problem: user.message };
      if (installed.status === "present" && user.status === "present") return { problem: `${name} has both a LaunchAgent and a LaunchDaemon. Remove the duplicate before continuing.` };
      if (user.status === "present") return { current: agent, desired: daemon, inspection: user };
      return { current: daemon, desired: daemon, inspection: installed };
    } catch (error) { return { problem: errorText(error) }; }
  }

  return {
    unload: label => agent.manager.unload(label),
    async inspect(target, reading) {
      const scope = await select(target, reading);
      return scope.problem !== undefined ? { status: "unreadable", name: serviceName(target), message: scope.problem }
        : scope.inspection ?? scope.current.manager.inspect(target, reading);
    },
    async render(spec) {
      const scope = await select(spec.target);
      const name = serviceName(spec.target);
      if (scope.problem !== undefined) return { status: "refused", name, message: scope.problem };
      if (scope.desired === daemon && name.endsWith(".herdr")) {
        const legacy = await agent.manager.inspect({ kind: "launchd", label: "dev.herdr.server" });
        if (legacy.status !== "absent") return { status: "refused", name, message: legacy.status === "unreadable" ? legacy.message
          : "Remove the dev.herdr.server LaunchAgent before installing the Cairn Herdr LaunchDaemon." };
      }
      return scope.desired.manager.render(spec);
    },
    async preflight(target, definitions, operation) {
      const scope = await select(target);
      if (scope.problem !== undefined) return scope.problem;
      const name = serviceName(target);
      const definition = definitions.find(({ path }) => path === system.definitionPath(name));
      if (definition === undefined) return undefined;
      if (scope.current !== daemon) return system.authorize();
      switch (operation) {
        // launchd starts a loaded job again by itself.
        case "start": return scope.inspection?.status === "present" && scope.inspection.loaded ? undefined : system.authorize();
        case "replace":
          try { return await daemon.keepsServiceFile(name, definition.text) ? undefined : await system.authorize(UPDATE_NEEDS_SUDO); }
          catch (error) { return errorText(error); }
        case "register": return system.authorize();
        case undefined: return system.authorize(REMOVAL_NEEDS_SUDO);
      }
    },
    async register(spec, apply) {
      const scope = await select(spec.target);
      const name = serviceName(spec.target);
      if (scope.problem !== undefined) return refused(name, "replacement-blocked", scope.problem);
      if (scope.inspection?.status === "present") return refused(name, "already-registered", `${name} already exists; use replace`);
      return scope.desired.manager.register(spec, apply);
    },
    async replace(spec, beforeStop, apply, beforeRestore, restartHerdr) {
      const scope = await select(spec.target);
      const name = serviceName(spec.target);
      if (scope.problem !== undefined) return refused(name, "replacement-blocked", scope.problem);
      if (scope.desired === daemon && name.endsWith(".herdr") && restartHerdr !== true) {
        return refused(name, "replacement-blocked", "Replacing the Herdr LaunchDaemon requires --restart-herdr.");
      }
      return scope.desired.replace(spec, beforeStop, apply, beforeRestore, scope.current === scope.desired ? undefined : scope.current);
    },
    async remove(target, expected) {
      const scope = await select(target);
      if (scope.problem !== undefined) return refused(serviceName(target), "replacement-blocked", scope.problem);
      return scope.current.manager.remove(target, expected);
    },
    async removeSelf(target) {
      const scope = await select(target);
      if (scope.problem !== undefined) return refused(serviceName(target), "replacement-blocked", scope.problem);
      if (scope.current === daemon) return refused(serviceName(target), "unsupported-target", "self-removal is only supported for LaunchAgents");
      return scope.current.manager.removeSelf!(target);
    },
    async start(target, expected) {
      const scope = await select(target);
      if (scope.problem !== undefined) return refused(serviceName(target), "replacement-blocked", scope.problem);
      return scope.current.manager.start(target, expected);
    },
  };
}

export async function launchdDaemonRestartInvocation(label: string, options: LaunchdServiceOptions = {}) {
  if ((options.platform ?? process.platform) !== "darwin" || !LABEL_PATTERN.test(label)) return undefined;
  const boot = options.boot ?? { labels: [label] };
  const system = createLaunchdDaemon(boot, options.userId ?? process.getuid?.(), options.runTool ?? runToolProcess);
  if (await system.read(label) === undefined) return undefined;
  const actual = await createLaunchdServiceManager({ ...options, boot }).inspect({ kind: "launchd", label });
  if (actual.status === "unreadable") throw new Error(actual.message);
  if (actual.status !== "present" || !actual.loaded || actual.definitions[0]?.path !== system.definitionPath(label)) {
    throw new Error(`${label} LaunchDaemon is unloaded. Rerun cairn install to start it.`);
  }
  if (isStartProgram(launchdProgramArguments(actual.definitions[0].text)?.[0], label)) throw new Error(`The start program of ${label} is gone. Rerun cairn install.`);
  if (actual.pid === undefined) throw new Error(`${label} is not running yet. launchd is about to start it.`);
  const running = await readProcess(options, label, actual.pid);
  if (running.userId !== (options.userId ?? process.getuid?.())) throw new Error(`Process ${String(actual.pid)} of ${label} belongs to another account.`);
  // The daemon's KeepAlive starts it again, so the account needs no sudo to restart its own process.
  return { executable: "/bin/kill", arguments: ["-TERM", String(actual.pid)] };
}

type PriorLaunchdDomain = Readonly<{
  definitionPathFor(label: string): string;
  readReplacedDefinition(spec: ServiceSpec, job: PreparedJob): Promise<string | undefined | ServiceResult>;
  readBefore(job: PreparedJob, expectedPath?: string): Promise<Exclude<ReturnType<typeof launchdInspectionState>, string>>;
  guardDefinition(job: PreparedJob, expected: readonly ServiceDefinition[]): Promise<DefinitionState>;
  bootOut(label: string, expectedPath?: string): Promise<TeardownResult>;
  restorePrevious(label: string, previous: string | undefined, wasLoaded: boolean, guardedJob?: PreparedJob,
    beforeRestore?: Parameters<ServiceManager["replace"]>[3], stopMode?: RestoreMode): Promise<RestoreResult>;
  restoreMigratedAgent(job: PreparedJob, previous: string, progress: MigrationProgress, daemonGone: boolean,
    beforeRestore?: Parameters<ServiceManager["replace"]>[3]): Promise<RestoreResult>;
}>;

function createLaunchdDomain(options: LaunchdServiceOptions, daemon?: LaunchdDaemon) {
  const platform = options.platform ?? process.platform;
  const agentsDirectory = options.agentsDirectory ?? join(homedir(), "Library", "LaunchAgents");
  const resolveAgentCli = options.resolveAgentCli ?? resolveAgentCliInLoginShell;
  const runTool = options.runTool ?? runToolProcess;
  const launchctl = CONNECTOR_SUPERVISOR_EXECUTABLES.launchd;

  const domain = (): string => {
    if (daemon !== undefined) return "system";
    const userId = options.userId ?? process.getuid?.();
    if (userId === undefined) throw new Error("launchd needs the current user's numeric id");
    return `gui/${String(userId)}`;
  };
  const definitionPathFor = (label: string): string => daemon?.definitionPath(label) ?? join(agentsDirectory, `${label}.plist`);
  // A crash can leave a guarded stage behind, so each attempt owns a distinct path.
  const stagedPathFor = (label: string, guarded = false): string => join(agentsDirectory, `${label}.plist.next${guarded ? `-${randomUUID()}` : ""}`);
  const removeDefinition = daemon?.remove ?? files.remove;
  const now = options.now ?? (() => performance.now());
  const endProcess = options.endProcess ?? ((pid: number) => { process.kill(pid, "SIGTERM"); });
  type InstalledForm = Readonly<{ file: string; start?: InstalledStart }>;
  /** The service file and link behind each job text, as last read. */
  const installedAs = new Map<string, InstalledForm>();
  /** The same as an update found it, for putting exactly that back: during the update the old text can lie behind the new file. */
  const replacedFrom = new Map<string, InstalledForm>();
  async function publishDefinition(staged: string, job: PreparedJob, fresh: boolean, progress?: PublicationProgress): Promise<void> {
    if (daemon === undefined) {
      if (fresh) await link(staged, job.definitionPath);
      else await files.move(staged, job.definitionPath);
      return;
    }
    const { error, cleanupWarning } = await daemon.publish(serviceFileText(job), job.definitionPath, fresh);
    if (cleanupWarning !== undefined) {
      if (progress === undefined) process.emitWarning(cleanupWarning);
      else progress.cleanupWarning = cleanupWarning;
    }
    if (error !== undefined) throw new Error(error);
    if (progress !== undefined) progress.published = true;
  }
  const changeLaunchctl = (args: readonly string[], signal?: AbortSignal) =>
    daemon === undefined ? runTool(launchctl, args, signal) : daemon.elevated(SYSTEM_LAUNCHCTL, args, signal);
  const missingGui = daemon === undefined && options.boot !== undefined;
  const readJobAgain = (label: string, expectedPath?: string) => untilRead(options, `${label} from launchd`, signal => readJob(label, signal, expectedPath));
  const readBefore = (job: PreparedJob, expectedPath?: string) =>
    job.start === undefined ? readJob(job.label, teardownDeadline(), expectedPath) : readJobAgain(job.label, expectedPath);
  const readLoaded = (label: string, expectedPath?: string) => untilRead(options, `${label} from launchd`, async (signal): Promise<Readonly<{ loaded: boolean; username?: string }>> => {
    if (daemon !== undefined || expectedPath !== undefined) return readState(label, signal, expectedPath);
    // The exit code alone says whether a job is loaded, so another macOS wording cannot fail an install.
    const printed = await printJob(label, signal);
    if (printed.exitCode !== 0 && !missingLaunchdService(printed, missingGui)) throw new UnreadableJob(`launchctl print exited ${String(printed.exitCode)}: ${printed.stderr.trim()}`);
    return { loaded: printed.exitCode === 0 };
  });
  const isLoaded = async (label: string): Promise<boolean> => (await readLoaded(label)).loaded;

  const teardownDeadline = () => (options.deadline ?? AbortSignal.timeout)(BOOTOUT_DEADLINE_MILLISECONDS);
  const nextCheck = () => options.pauseBetweenChecks?.() ?? pause(CHECK_SPACING_MILLISECONDS);
  const pauseCheck = (signal: AbortSignal) => options.pauseBetweenChecks?.() ?? pause(CHECK_SPACING_MILLISECONDS, undefined, { signal });

  async function readState(label: string, signal: AbortSignal, expectedPath?: string) {
    signal.throwIfAborted();
    const printed = await printJob(label, signal);
    signal.throwIfAborted();
    const job = launchdInspectionState(printed, true, missingGui);
    if (typeof job === "string") throw new UnreadableJob(job);
    if (!job.loaded) return job;
    if (expectedPath !== undefined && job.path !== expectedPath) throw new Error(`${label} is loaded from a different definition`);
    return job;
  }

  async function readJob(label: string, signal: AbortSignal, expectedPath?: string) {
    const job = await readState(label, signal, expectedPath);
    if (job.loaded && job.running && job.pid === undefined) throw new UnreadableJob(`launchctl print missing PID for ${label}`);
    return job;
  }

  async function bootOut(label: string, expectedPath?: string, mode: RestoreMode = "stop",
      ownsLoadedJob?: (path: string, program: string | undefined) => boolean): Promise<TeardownResult> {
    let signal = teardownDeadline();
    const pids = new Set<number>();
    let readPath = mode === "stop" ? expectedPath : undefined;
    let stopped = false;
    let running = false;
    let interrupted: string | undefined;
    let commandFailure: string | undefined;
    while (!signal.aborted) {
      try {
        const current = await readJob(label, signal, readPath);
        running = current.running;
        rememberPid(pids, current);
        const next = nextBootoutStep(current, pids, { stopped, interrupted, commandFailure, mode, expectedPath, ownsLoadedJob }, options.probeProcess);
        if (typeof next !== "string") return next;
        if (next === "stop") {
          stopped = true;
          readPath = undefined;
          running = false;
          const result = await changeLaunchctl(["bootout", `${domain()}/${label}`], signal);
          commandFailure = daemonBootoutFailure(result, daemon);
          if (commandFailure !== undefined && signal.aborted) signal = teardownDeadline();
          continue;
        }
      } catch (error) {
        const refusal = initialBootOutFailure(mode, stopped, error);
        if (refusal !== undefined) return refusal;
        running = signal.aborted && running;
        interrupted ??= errorText(error);
      }
      const pauseFailure = await pauseBootout(signal);
      if (pauseFailure !== undefined) return { gone: false, stopped, running, detail: pauseFailure };
    }
    return { gone: false, stopped, running, detail: `Could not confirm removal of ${label}: ${errorText(signal.reason)}` };
  }

  async function pauseBootout(signal: AbortSignal): Promise<string | undefined> {
    if (signal.aborted) return undefined;
    try { await pauseCheck(signal); }
    catch (error) { if (!signal.aborted) return errorText(error); }
    return undefined;
  }

  async function bootIn(label: string, guarded = false): Promise<string | undefined> {
    const bootstrap = await changeLaunchctl(["bootstrap", domain(), definitionPathFor(label)]);
    if (bootstrap.exitCode !== 0) {
      return `launchctl bootstrap exited ${String(bootstrap.exitCode)}: ${bootstrap.stderr.trim()}`;
    }
    const job = await readLoaded(label, guarded ? definitionPathFor(label) : undefined);
    return job.loaded ? await unloadWrongAccount(label, job.username) : `launchctl bootstrap returned 0 but ${label} is not loaded`;
  }

  /** The start program belongs to the Cairn account, so launchd must never keep a job that runs it as another account. */
  async function unloadWrongAccount(label: string, username: string | undefined): Promise<string | undefined> {
    if (daemon === undefined || username === daemon.username()) return undefined;
    const account = username ?? "root";
    const teardown = await bootOut(label);
    if (!teardown.gone) return `launchd would run ${label} as ${account}, and Cairn could not confirm that it is unloaded (${teardown.detail}). Run sudo launchctl bootout ${domain()}/${label}`;
    return `launchd would run ${label} as ${account}, so it was unloaded`;
  }

  async function confirmRestoredProcess(label: string): Promise<boolean> {
    const path = definitionPathFor(label);
    const signal = (options.deadline ?? AbortSignal.timeout)(INSPECT_DEADLINE_MILLISECONDS);
    const parsed = await runTool(PLIST_LINTER, ["-convert", "json", "-o", "-", "--", path], signal);
    if (parsed.exitCode !== 0) throw Error(`Could not read restored launchd policy: ${parsed.stderr.trim() || parsed.stdout.trim()}`);
    const definition: unknown = JSON.parse(parsed.stdout);
    if (typeof definition !== "object" || definition === null || Array.isArray(definition)) throw Error("Invalid restored launchd definition");
    if (!("KeepAlive" in definition) || definition.KeepAlive !== true) return true;
    // Set until a read finishes in time, so running out of time never counts as absence.
    let unreadable: string | undefined = "launchctl print did not finish before the deadline";
    try {
      for (let check = 0; check < START_CHECK_LIMIT; check += 1) {
        const state = launchdInspectionState(await printJob(label, signal));
        signal.throwIfAborted();
        unreadable = typeof state === "string" ? state : undefined;
        if (typeof state !== "string" && state.running && state.path === path && state.pid !== undefined
          && !processExited(state.pid, options.probeProcess)) return true;
        await pauseCheck(signal);
      }
    } catch (error) {
      if (!signal.aborted) throw error;
    }
    // Only a readable reading confirms the job is not running.
    if (unreadable !== undefined) throw Error(unreadable);
    return false;
  }

  // Staging and linting before any bootout means a bad definition never costs the running job.
  async function stage(job: PreparedJob, stagedPath: string, guarded: boolean): Promise<StepFailure | undefined> {
    let ownsStage = !guarded;
    const text = serviceFileText(job);
    try {
      if (job.start !== undefined) await writeStartFolder(job.start.root, job.plist, runTool);
    } catch (error) { return { step: "stage", message: errorText(error) }; }
    try {
      await files.makeDirectory(agentsDirectory);
      if (guarded) {
        const staged = await open(stagedPath, "wx", 0o600);
        ownsStage = true;
        try { await staged.writeFile(text); } finally { await staged.close(); }
      } else await files.write(stagedPath, text);
      const lint = await runTool(PLIST_LINTER, ["-lint", stagedPath]);
      if (lint.exitCode === 0) return undefined;
      await files.remove(stagedPath).catch(() => undefined);
      return { step: "lint", message: `plutil rejected the job definition: ${lint.stdout.trim()} ${lint.stderr.trim()}`.trim() };
    } catch (error) {
      if (ownsStage) await files.remove(stagedPath).catch(() => undefined);
      return { step: "stage", message: `could not write ${stagedPath}: ${errorText(error)}` };
    }
  }

  // Moves the staged definition into place and loads it; every failure comes back as a value.
  async function install(job: PreparedJob, stagedPath: string, guarded: boolean, clear = false, progress?: PublicationProgress, fresh = false): Promise<StepFailure | undefined> {
    try {
      try {
        if (job.pair !== undefined) await verifyAntigravityPaths(job.pair);
      } catch (error) { return { step: "verify", message: errorText(error) }; }
      try {
        if (job.start !== undefined) await moveStartLink(job.start.root, startFolderName(job.plist));
        await publishDefinition(stagedPath, job, fresh, progress);
      } catch (error) {
        return { step: "install", message: `could not move the staged definition into place: ${errorText(error)}` };
      }
    } finally {
      if (guarded) await files.remove(stagedPath).catch(() => undefined);
    }
    try {
      if (progress !== undefined) progress.bootstrapAttempted = true;
      const booted = await bootIn(job.label, guarded);
      if (booted !== undefined) return { step: "bootstrap", message: booted };
      const replaces = progress !== undefined && job.start !== undefined;
      if (replaces) await confirmStarted(job, NEVER_STARTED);
      if (job.pair !== undefined || clear || job.agentWinners !== undefined) await confirmEnvironment(job);
      if (replaces) await confirmStartFolder(job.start.root, startFolderName(job.plist));
      return undefined;
    } catch (error) { return { step: "verify", message: errorText(error), ...(error instanceof UnreadableJob ? { unread: error } : {}) }; }
  }

  /** The new job was loaded and could not be read: it is left alone, and launchd's next start takes the confirmed release. */
  async function leaveUnread(job: PreparedJob, unread: UnreadableJob, beforeRestore?: Parameters<ServiceManager["replace"]>[3]): Promise<RestoreResult> {
    try {
      const confirmed = job.start === undefined ? undefined : await readConfirmedStart(job.start.root);
      if (confirmed !== undefined) return await linkBack(job, confirmed, {}, unread, beforeRestore);
    } catch (error) { return linkResult("lost", "the job was left as it is", undefined, error); }
    return linkResult("lost", "the job was left as it is");
  }

  // Runs after the running job was booted out, so it must leave launchd in a stated state.
  async function restorePrevious(
    label: string,
    previous: string | undefined,
    wasLoaded: boolean,
    guardedJob?: PreparedJob,
    beforeRestore?: Parameters<ServiceManager["replace"]>[3],
    stopMode: RestoreMode = "stop",
  ): Promise<RestoreResult> {
    try {
      let mode = stopMode;
      if (guardedJob !== undefined) {
        const allowed = await ownDefinitions(guardedJob, previous);
        const owned = await readOwnedDefinition(guardedJob, allowed, true);
        if (owned === undefined && mode !== "confirmed gone") mode = "observe";
      }
      const teardownFailure = await confirmRestoreTeardown(label, mode, guardedJob);
      if (teardownFailure !== undefined) return { state: "lost", note: teardownFailure };
      if (guardedJob === undefined) await files.remove(stagedPathFor(label)).catch(() => undefined);
      if (previous === undefined) {
        await removeDefinitionIfPresent(label);
        return wasLoaded
          ? { state: "lost", note: `the previous ${label} was booted out and cannot be restored: it had no definition file` }
          : { state: "restored", note: "no previous definition existed and none is left behind" };
      }
      const definitionPath = definitionPathFor(label);
      const refusal = await beforeRestore?.([{ path: definitionPath, text: previous }]);
      if (refusal !== undefined) {
        await removeDefinition(definitionPath);
        return { state: "lost", note: refusal, refusal };
      }
      const written = await writePreviousDefinition(definitionPath, previous, guardedJob)
        .catch((error: unknown): StepFailure => ({ step: "restore", message: errorText(error) }));
      if (written !== undefined) {
        return { state: "lost", note: `restoring the previous definition failed: ${written.message}`, recovery: "definition write failed" };
      }
      if (!wasLoaded) return { state: "restored", note: "previous definition restored (it was not loaded before)" };
      return await resumePrevious(label, guardedJob !== undefined);
    } catch (error) {
      return { state: "lost", note: `could not restore the previous job: ${errorText(error)}` };
    }
  }

  async function removeDefinitionIfPresent(label: string): Promise<void> {
    const path = definitionPathFor(label);
    if (daemon === undefined || await serviceFileExists(path)) await removeDefinition(path);
  }

  async function confirmRestoreTeardown(label: string, mode: RestoreMode, guardedJob?: PreparedJob): Promise<string | undefined> {
    if (mode === "confirmed gone" && guardedJob === undefined) return undefined;
    // Only the loop's own exit 113 read confirms absence: a transient error retries and a reload blocks the restore.
    const expectedPath = mode === "stop owned replacement" ? definitionPathFor(label) : guardedJob?.definitionPath;
    const stopped = await bootOut(label, expectedPath, mode);
    return stopped.gone ? undefined : stopped.detail;
  }

  async function resumePrevious(label: string, guarded: boolean): Promise<RestoreResult> {
    let note = "the previous definition was restored but is not running";
    try {
      const reloaded = await bootIn(label, guarded);
      if (reloaded !== undefined) note = `could not resume the previous job: ${reloaded}`;
      else if (await confirmRestoredProcess(label)) return { state: "restored", note: "previous definition restored and reloaded" };
    } catch (error) {
      return { state: "lost", note: `could not confirm the previous job resumed: ${errorText(error)}`, recovery: "definition restored, activation unconfirmed" };
    }
    return { state: "lost", note, recovery: "definition restored, not running" };
  }

  async function writePreviousDefinition(path: string, previous: string, guardedJob?: PreparedJob, fresh = false): Promise<StepFailure | undefined> {
    const { file, start } = replacedFrom.get(previous) ?? { file: previous };
    if (start !== undefined) await moveStartLink(start.root, start.folder);
    if (guardedJob === undefined) {
      await files.write(path, file);
      return undefined;
    }
    const restore = { ...guardedJob, plist: file, start: undefined };
    const stagedPath = stagedPathFor(restore.label, true);
    const staged = await stage(restore, stagedPath, true);
    if (staged !== undefined) return staged;
    try { await publishDefinition(stagedPath, restore, fresh); }
    finally { await files.remove(stagedPath).catch(() => undefined); }
    return undefined;
  }

  async function prepare(spec: ServiceSpec): Promise<PreparedJob | ServiceResult> {
    const name = serviceName(spec.target);
    const invalid = validate(spec, platform);
    if (invalid !== undefined) return invalid;
    const required = await Promise.all(spec.agentCommands.map(async (command) => snapshotLookup(spec.connectorSnapshot, command) ?? await resolveAgentCli(command)));
    const refusal = agentCliRefusal(name, required);
    if (refusal !== undefined) return refusal;
    const optional = await Promise.all((spec.optionalAgentCommands ?? []).map(async (command): Promise<AgentCliLookup> => {
      try {
        return await resolveAgentCli(command);
      } catch (error) {
        return { found: false, command, detail: errorText(error) };
      }
    }));
    const failed = agentCliRefusal(name, optional.filter((lookup) => !lookup.found && lookup.absent !== true));
    if (failed !== undefined) return failed;
    const agentDirectories = launchdAgentDirectories([...required, ...optional], servicePathLead(spec, dirname));
    const planned = keptEnvironment(name, spec, launchdServiceEnvironment(spec, agentDirectories));
    if ("outcome" in planned) return planned;
    const { agentWinners } = planned;
    try {
      const identity = await daemon?.identity(spec.environment.HOME);
      const asRecorded = spec.recordedEnvironment;
      const proposed = asRecorded === undefined ? planned.environment
        : withAntigravityEnvironment({ ...spec.environment, PATH: asRecorded.path }, asRecorded.antigravityPaths);
      const identified = identity === undefined ? proposed : { ...proposed, USER: identity.username };
      const { environment, pair } = asRecorded === undefined ? await keptPathReading(spec, identified) : { environment: identified, pair: undefined };
      const plist = renderPlist(name, spec, environment, identity);
      const linked = options.boot?.labels.includes(name) === true && spec.run.kind === "always";
      return { label: name, definitionPath: definitionPathFor(name), plist, environment, ...(linked ? { start: launchdStart(name, plist, daemon?.username()) } : {}),
        ...(pair === undefined ? {} : { pair }), ...(agentWinners === undefined ? {} : { agentWinners }) };
    } catch (error) { return refused(name, "invalid-spec", errorText(error)); }
  }

  async function readReplacedDefinition(spec: ServiceSpec, job: PreparedJob): Promise<string | undefined | ServiceResult> {
    const previous = await readDefinition(job.label);
    if (typeof previous === "object") return failed(job.label, previous, undefined, "untouched");
    if (previous !== undefined) replacedFrom.set(previous, installedAs.get(previous)!);
    const drift = keptWinnerDrift(spec, job, definitionPathFor(job.label), previous);
    return drift === undefined ? previous : refused(job.label, "replacement-blocked", drift);
  }

  async function readDefinition(label: string): Promise<string | undefined | StepFailure> {
    try {
      const file = await readServiceFile(label);
      return file === undefined ? undefined : await readWholeJob(file, label);
    } catch (error) {
      return { step: "read", message: `could not read ${definitionPathFor(label)}: ${errorText(error)}` };
    }
  }

  const readServiceFile = (label: string) => daemon === undefined ? files.read(definitionPathFor(label)) : daemon.read(label);

  async function readWholeJob(file: string, label: string): Promise<string> {
    const start = await readInstalledStart(file, label);
    const definition = start?.definition ?? file;
    installedAs.set(definition, start === undefined ? { file } : { file, start });
    return definition;
  }

  /** Whether installing `definition` leaves the service file as it is, so an update only moves the link. */
  async function keepsServiceFile(label: string, definition: string): Promise<boolean> {
    const file = await readServiceFile(label);
    return file === launchdStart(label, definition).file && await readInstalledStart(file, label) !== undefined && await isLoaded(label);
  }

  const printJob = (name: string, signal: AbortSignal) => runTool(launchctl, ["print", `${domain()}/${name}`], signal);

  /** A linked job's environment lies behind the link; launchd's reading then only proves which program it starts. */
  async function environmentApplied(name: string, printed: ToolRun, program: string | undefined, path: string, pair?: ServiceSpec["antigravityPaths"]): Promise<boolean> {
    if (!isStartProgram(program, name)) return environmentMatches(name, printed, path, pair);
    const definition = await readNextStart(program);
    const applied = definition === undefined ? undefined : launchdRecordedEnvironment(definition);
    return applied?.path === path && applied.antigravityPaths?.binary === pair?.binary && applied.antigravityPaths?.launcher === pair?.launcher;
  }

  function environmentMatches(name: string, printed: ToolRun, path: string, pair?: ServiceSpec["antigravityPaths"]): boolean {
    const blocks = ["default environment", "inherited environment", "environment"];
    const reading = parseLaunchdReading(printed.stdout, `${domain()}/${name}`, new Set(blocks));
    if (reading === undefined || reading.fields.get("environment")?.length !== 1) return false;
    const values = new Map<string, string>();
    for (const block of blocks) {
      if ((reading.fields.get(block)?.length ?? 0) > 1) return false;
      for (const key of ["PATH", AGY_PATH_KEY, AGY_LAUNCHER_PATH_KEY]) {
        const matches = reading.blocks.get(block)?.filter(line => line.startsWith(`${key} => `)) ?? [];
        if (matches.length > 1) return false;
        const required = pair !== undefined && (key !== AGY_LAUNCHER_PATH_KEY || pair.launcher !== undefined);
        if (required && block === "environment" && matches.length !== 1) return false;
        if (matches[0] !== undefined) values.set(key, matches[0].slice(key.length + 4));
      }
    }
    return values.get("PATH") === path && values.get(AGY_PATH_KEY) === pair?.binary && values.get(AGY_LAUNCHER_PATH_KEY) === pair?.launcher;
  }

  async function confirmEnvironment(job: PreparedJob): Promise<void> {
    for (let check = 0; check < START_CHECK_LIMIT; check += 1) {
      const { printed, state } = await untilRead(options, `${job.label} from launchd`, async signal => {
        const printed = await printJob(job.label, signal);
        const state = launchdInspectionState(printed);
        if (typeof state === "string") throw new UnreadableJob(state);
        return { printed, state };
      });
      if (!state.loaded || state.path !== job.definitionPath
        || !await environmentApplied(job.label, printed, state.program, job.environment.PATH, job.pair?.paths)) break;
      confirmAgentWinners(job);
      if (job.pair === undefined) return;
      if (state.pid !== undefined && !processExited(state.pid, options.probeProcess)) {
        await verifyAntigravityPaths(job.pair);
        return;
      }
      await nextCheck();
    }
    throw new Error(job.pair === undefined ? "launchd did not confirm the applied PATH" : "launchd did not confirm the applied Antigravity environment");
  }

  async function readOwnedDefinition(job: PreparedJob, expected: readonly ServiceDefinition[], recovery = false): Promise<string | undefined> {
    const path = job.definitionPath;
    const file = await files.read(path);
    if (file === undefined && await serviceFileExists(path)) throw new Error("Service definition exists without readable bytes");
    const text = file === undefined ? undefined : await readWholeJob(file, job.label);
    await verifyInstalled(path, text, expected, recovery);
    return text;
  }

  /** What a job's service file can stand for while it is replaced: the new job, the previous one or the confirmed one. */
  async function ownDefinitions(job: PreparedJob, previous?: string): Promise<ServiceDefinition[]> {
    const confirmed = job.start === undefined ? undefined : await readConfirmedStart(job.start.root);
    return [job.plist, previous, confirmed?.definition].flatMap(text => text === undefined ? [] : [{ path: job.definitionPath, text }]);
  }

  async function verifyInstalled(path: string, text: string | undefined, expected: readonly ServiceDefinition[], recovery = false): Promise<void> {
    matchAcceptedDefinitions(text === undefined ? [] : [{ path, text }], expected, recovery);
    const onDisk = text === undefined ? [] : [{ path, text: installedAs.get(text)?.file ?? text }];
    await verifyOwnedDefinitions(onDisk, onDisk, false, daemon?.owner);
  }

  async function guardDefinition(job: PreparedJob, expected: readonly ServiceDefinition[]): Promise<DefinitionState> {
    const text = await readOwnedDefinition(job, expected);
    const { loaded } = await readJobAgain(job.label, job.definitionPath);
    if (loaded && text === undefined) throw new Error("Loaded job has no owned service definition");
    return { text, loaded };
  }

  async function replacementStopFailure(label: string, stagedPath: string, teardown: TeardownResult,
    restore: (mode: RestoreMode) => Promise<RestoreResult>): Promise<ServiceResult | undefined> {
    const detail = teardown.gone ? teardown.interrupted : teardown.detail;
    if (detail === undefined) return undefined;
    await files.remove(stagedPath).catch(() => undefined);
    const failure = { step: "bootout", message: detail };
    if (teardown.gone) return replacementFailure(label, failure, await restore("confirmed gone"));
    if (teardown.running) return { ...failed(label, failure, "still running", "untouched"), recovery: "still running" };
    return failed(label, failure, undefined, teardown.stopped ? "lost" : "untouched");
  }

  async function checkStaged(job: PreparedJob, path: string): Promise<void> {
    const staged = [{ path, text: serviceFileText(job) }];
    await verifyOwnedDefinitions(staged, staged);
  }

  async function replacementOwnershipFailure(job: PreparedJob, stagedPath: string, expected: readonly ServiceDefinition[] | undefined,
    stopped: boolean, restore: (mode: RestoreMode) => Promise<RestoreResult>, readPrior: PriorLaunchdDomain["guardDefinition"]): Promise<ServiceResult | undefined> {
    if (expected === undefined) return undefined;
    try {
      await checkStaged(job, stagedPath);
      const current = await readPrior(job, expected);
      if (current.loaded) throw new Error("Service loaded again before apply");
    } catch (error) {
      await files.remove(stagedPath).catch(() => undefined);
      const failure = { step: "ownership", message: errorText(error) };
      return stopped ? replacementFailure(job.label, failure, await restore("confirmed gone")) : failed(job.label, failure, undefined, "untouched");
    }
    return undefined;
  }

  async function inspectAntigravity(printed: ToolRun, name: string, state: Exclude<ReturnType<typeof launchdInspectionState>, string>,
      pair: PreparedAntigravityPaths | undefined): Promise<boolean> {
    if (!state.loaded || state.pid === undefined || pair === undefined || !await environmentApplied(name, printed, state.program, pair.path, pair.paths)
        || processExited(state.pid, options.probeProcess)) return false;
    await verifyAntigravityPaths(pair);
    return !processExited(state.pid, options.probeProcess);
  }

  async function inspect(target: ServiceTarget, reading?: ServiceInspectionOptions): Promise<ServiceInspection> {
    const name = serviceName(target);
    const unsupported = targetProblem(target, platform, "inspect");
    if (unsupported !== undefined) return { status: "unreadable", name, message: unsupported };
    if (!LABEL_PATTERN.test(name)) return { status: "unreadable", name, message: `invalid launchd label: ${name}` };
    try {
      const definition = await readDefinition(name);
      if (typeof definition === "object") return { status: "unreadable", name, message: definition.message };
      const definitions = definition === undefined ? [] : [{ path: definitionPathFor(name), text: definition }];
      const expected = reading?.antigravity;
      if (expected !== undefined) await verifyInstalled(definitionPathFor(name), definition, definitions);
      const pair = expected !== undefined && definition !== undefined && definitionHasAntigravity(definition)
        ? await readAntigravityPaths(expected.paths, expected.path).catch(() => undefined) : undefined;
      const printed = await printJob(name, (options.deadline ?? AbortSignal.timeout)(INSPECT_DEADLINE_MILLISECONDS));
      const state = launchdInspectionState(printed, false, missingGui);
      if (typeof state === "string") return { status: "unreadable", name, message: state };
      // An owned file does not establish which definition launchd loaded for the label.
      if (state.loaded && state.path !== definitionPathFor(name)) {
        const definitionMismatch = { expectedPath: definitionPathFor(name), loadedPath: state.path };
        return { status: "unreadable", name, definitionMismatch, message: `${name} is loaded from ${definitionMismatch.loadedPath}, expected ${definitionMismatch.expectedPath}; the other job must be removed by hand` };
      }
      if (definition === undefined) {
        return state.loaded
          ? { status: "unreadable", name, message: `${name} is loaded but its definition is missing at ${definitionPathFor(name)}` }
          : { status: "absent", name };
      }
      if (definition.trim() === "") return { status: "unreadable", name, message: `${definitionPathFor(name)} is empty` };
      const antigravityReady = await inspectAntigravity(printed, name, state, pair);
      return { status: "present", name, definitions, loaded: state.loaded, running: state.running,
        ...(expected === undefined ? {} : { antigravityReady }),
        ...(state.loaded && state.pid !== undefined ? { pid: state.pid } : {}),
        // A waiting job has no PID but launchd still reports the program it will run.
        ...(state.loaded && state.program !== undefined ? { loadedProgram: programBehind(state.program, name, definition) } : {}) };
    } catch (error) {
      return { status: "unreadable", name, message: `could not inspect ${name}: ${errorText(error)}` };
    }
  }

  async function applyReplacement(job: PreparedJob, stagedPath: string, guarded: boolean, wasPaired: boolean,
    restore: (mode: RestoreMode) => Promise<RestoreResult>, beforeRestore?: Parameters<ServiceManager["replace"]>[3]): Promise<ServiceResult> {
    const progress: PublicationProgress = { published: false, bootstrapAttempted: false };
    const failure = await install(job, stagedPath, guarded, wasPaired && job.pair === undefined, progress);
    if (progress.cleanupWarning !== undefined) process.emitWarning(progress.cleanupWarning);
    if (failure === undefined) return appliedResult(job, "replaced");
    if (!guarded) await files.remove(stagedPath).catch(() => undefined);
    if (failure.unread !== undefined && job.start !== undefined) return replacementFailure(job.label, failure, await leaveUnread(job, failure.unread, beforeRestore));
    return replacementFailure(job.label, failure, await restore(progress.bootstrapAttempted ? "stop owned replacement" : "observe"));
  }

  async function confirmReplacementDefinitions(current: DefinitionState, previous: string | undefined, migration: boolean, job: PreparedJob): Promise<void> {
    if (current.text !== previous) throw new Error("Service definition changed during preparation");
    if (migration && (await guardDefinition(job, [])).loaded) throw new Error("LaunchDaemon loaded during preparation");
  }

  async function cleanUpMigratedDaemon(job: PreparedJob, progress: PublicationProgress): Promise<{ gone: boolean; warning?: string }> {
    if (!progress.published) return { gone: true };
    let gone = false;
    const target = `system/${job.label}`;
    const remove = launchdRemovalCommand(job.definitionPath);
    const bootout = `/usr/bin/sudo ${SYSTEM_LAUNCHCTL} bootout ${target}`;
    try {
      const expected = await ownDefinitions(job);
      gone = !(await readJobAgain(job.label, job.definitionPath)).loaded;
      const owned = await readOwnedDefinition(job, expected, true);
      if (!gone) {
        if (!progress.bootstrapAttempted) throw new Error("LaunchDaemon loaded before Cairn attempted bootstrap");
        const teardown = await bootOut(job.label, job.definitionPath, "stop", (path, program) =>
          isRecordedLaunchdJob(path, program, job.definitionPath, owned));
        if (!teardown.gone) throw new Error(teardown.detail);
        gone = true;
      }
      if (owned !== undefined && await readOwnedDefinition(job, expected, true) !== undefined) await removeDefinition(job.definitionPath);
      return { gone };
    } catch (error) {
      const stop = gone ? "" : ` If the daemon is loaded, run ${bootout}.`;
      return { gone, warning: `Could not clean up the LaunchDaemon: ${errorText(error)}. Verify the daemon definition.${stop} Then run ${remove}.` };
    }
  }

  async function restoreMigratedAgent(job: PreparedJob, previous: string, progress: MigrationProgress, daemonGone: boolean,
    beforeRestore?: Parameters<ServiceManager["replace"]>[3]): Promise<RestoreResult> {
    const expected = [{ path: job.definitionPath, text: previous }];
    try {
      const existing = await readOwnedDefinition(job, expected, true);
      const refusal = await beforeRestore?.(expected);
      if (refusal !== undefined) return { state: "lost", note: refusal, refusal };
      if (existing === undefined) {
        const written = await writePreviousDefinition(job.definitionPath, previous, job, true);
        if (written !== undefined) return { state: "lost", note: written.message, recovery: "definition write failed" };
      }
    } catch (error) {
      return { state: "lost", note: `Could not restore the LaunchAgent plist: ${errorText(error)}.`, recovery: "definition write failed" };
    }
    return confirmMigratedAgentRecovery(job, previous, progress, daemonGone);
  }

  async function confirmMigratedAgentRecovery(job: PreparedJob, previous: string, progress: MigrationProgress, daemonGone: boolean): Promise<RestoreResult> {
    try {
      const current = await readJob(job.label, teardownDeadline(), job.definitionPath);
      if (current.loaded) {
        if (!isRecordedLaunchdJob(current.path, current.program, job.definitionPath, previous)) throw new Error("Loaded job does not match the saved definition");
        progress.lastConfirmed = "loaded";
        if (await confirmRestoredProcess(job.label)) return { state: "restored", note: "Previous LaunchAgent plist restored and job confirmed loaded." };
        return { state: "lost", note: "Previous LaunchAgent plist restored but its process is not running.", recovery: "definition restored, not running" };
      }
      progress.lastConfirmed = "unloaded";
      if (!progress.wasLoaded) return { state: "restored", note: "Previous LaunchAgent plist restored. It was unloaded before migration." };
      if (daemonGone) return await resumePrevious(job.label, true);
      const path = job.definitionPath.replaceAll("'", "'\\''");
      return { state: "lost", note: `Previous LaunchAgent plist restored. After removing the daemon, run ${SYSTEM_LAUNCHCTL} bootstrap ${domain()} '${path}'.`,
        recovery: "definition restored, activation unconfirmed" };
    } catch (error) {
      return { state: "lost", note: `Previous LaunchAgent plist restored. Last confirmed state: ${progress.lastConfirmed}. Could not confirm recovery: ${errorText(error)}.`,
        recovery: "definition restored, activation unconfirmed" };
    }
  }

  async function stopMigratingAgent(origin: PriorLaunchdDomain, job: PreparedJob, progress: MigrationProgress): Promise<void> {
    const teardown = await origin.bootOut(job.label, job.definitionPath);
    if (teardown.stopped) {
      progress.wasLoaded = true;
      if (teardown.gone) progress.stop = "confirmed";
      else if (progress.stop === "not attempted") progress.stop = "attempted";
    }
    if (teardown.gone) progress.lastConfirmed = "unloaded";
    else if (teardown.running) progress.lastConfirmed = "loaded";
    const failure = teardown.gone ? teardown.interrupted : teardown.detail;
    if (failure !== undefined) throw new Error(failure);
  }

  async function migrateAgent(job: PreparedJob, prior: PreparedJob, stagedPath: string, origin: PriorLaunchdDomain, previous: string, wasLoaded: boolean,
    accepted: readonly ServiceDefinition[], beforeRestore?: Parameters<ServiceManager["replace"]>[3]): Promise<ServiceResult> {
    const progress: MigrationProgress = { stop: "not attempted", plistRemoved: false, wasLoaded, lastConfirmed: wasLoaded ? "loaded" : "unloaded",
      daemon: { published: false, bootstrapAttempted: false } };
    let step = "bootout";
    let failure: StepFailure | undefined;
    try {
      await stopMigratingAgent(origin, prior, progress);
      step = "ownership";
      await checkStaged(job, stagedPath);
      if ((await origin.guardDefinition(prior, accepted)).loaded) throw new Error("Service loaded again before apply");
      step = "delete";
      await files.remove(prior.definitionPath);
      progress.plistRemoved = true;
      step = "bootout";
      await stopMigratingAgent(origin, prior, progress);
      failure = await install(job, stagedPath, true, definitionHasAntigravity(previous) && job.pair === undefined, progress.daemon, true);
    } catch (error) {
      failure = { step, message: errorText(error) };
    }
    if (failure === undefined) {
      if (progress.daemon.cleanupWarning !== undefined) process.emitWarning(progress.daemon.cleanupWarning);
      return appliedResult(job, "replaced");
    }
    await files.remove(stagedPath).catch(() => undefined);
    if (progress.stop === "not attempted" && !progress.plistRemoved) return failed(job.label, failure, undefined, "untouched");
    if (failure.unread !== undefined) return replacementFailure(job.label, failure, await leaveUnread(job, failure.unread, beforeRestore));
    const cleanup = await cleanUpMigratedDaemon(job, progress.daemon);
    const restored = await origin.restoreMigratedAgent(prior, previous, progress, cleanup.gone, beforeRestore);
    const warnings = [progress.daemon.cleanupWarning, cleanup.warning].filter(warning => warning !== undefined).join(" ");
    if (warnings !== "") process.emitWarning(warnings);
    return replacementFailure(job.label, failure, appendRestoreWarning(restored, warnings));
  }

  /** Ends the job's current process and no other: launchd names it for this label, and it is read twice before the signal. */
  async function endOwnProcess(job: PreparedJob): Promise<EndedProcess> {
    const own = await untilRead(options, `the process of ${job.label}`, async signal => {
      const readRunning = async () => {
        const state = await readJob(job.label, signal, job.definitionPath);
        if (!state.loaded) throw new Error(`${job.label} is no longer loaded`);
        return { ...(state.runs === undefined ? {} : { runs: state.runs }),
          ...(state.pid === undefined ? {} : { pid: state.pid, ...await readProcessOnce(runTool, state.pid, signal) }) };
      };
      const first = await readRunning();
      if (first.pid === undefined) return first;
      const second = await readRunning();
      if (second.pid !== first.pid || second.identity !== first.identity) throw new UnreadableJob("it changed between two readings");
      return second;
    });
    const { pid, runs, userId } = own;
    const counted = runs === undefined ? {} : { runs };
    if (pid === undefined) return counted;
    if (userId !== (options.userId ?? process.getuid?.())) throw new Error(`Process ${String(pid)} of ${job.label} belongs to another account`);
    try { endProcess(pid); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error; }
    return { pid, ...counted };
  }

  const notStarted = (label: string, pid: number | undefined, ended: EndedProcess) =>
    pid !== undefined && pid === ended.pid ? `Process ${String(pid)} of ${label} did not end` : `${label} did not start`;

  /** Waits for launchd's next process of this job and until it has run long enough to count as started. */
  async function confirmStarted(job: PreparedJob, ended: EndedProcess): Promise<void> {
    const limit = now() + RELEASE_START_MILLISECONDS;
    let started: Readonly<{ pid: number; at: number }> | undefined;
    for (;;) {
      const state = await readJobAgain(job.label, job.definitionPath);
      if (!state.loaded) throw new Error(`${job.label} is no longer loaded`);
      const pid = state.running && state.pid !== ended.pid ? state.pid : undefined;
      // launchd counts a start that ended between two readings. With a process number the start is still under way.
      const endedAtOnce = started === undefined && !state.running && state.pid === undefined && ended.runs !== undefined && state.runs !== undefined && state.runs > ended.runs;
      if (endedAtOnce || (started !== undefined && pid !== started.pid)) throw new Error(`${job.label} ended right after it started`);
      if (started === undefined && pid !== undefined) started = { pid, at: now() };
      if (started !== undefined && now() - started.at >= PROVEN_RUN_MILLISECONDS) return;
      if (started === undefined && now() > limit) throw new Error(notStarted(job.label, state.pid, ended));
      await nextCheck();
    }
  }

  async function confirmRunning(label: string, path: string): Promise<void> {
    for (const limit = now() + RELEASE_START_MILLISECONDS; now() <= limit;) {
      const state = await readJobAgain(label, path);
      if (state.loaded && state.running) return;
      await nextCheck();
    }
    throw new Error(`${label} did not start`);
  }

  type LinkHooks = Readonly<{ beforeStop: Parameters<ServiceManager["replace"]>[1]; apply: Parameters<ServiceManager["replace"]>[2];
    beforeRestore: Parameters<ServiceManager["replace"]>[3]; guarded: boolean; accepted: readonly ServiceDefinition[] | undefined }>;

  /** The update of a job whose service file stays as it is: the link moves, the old process ends, launchd starts the new release. */
  async function replaceBehindLink(job: PreparedJob, previous: string, start: InstalledStart, hooks: LinkHooks): Promise<ServiceResult> {
    const { root, folder } = start;
    let next: string;
    try { next = await writeStartFolder(root, job.plist, runTool); }
    catch (error) { return failed(job.label, { step: "stage", message: errorText(error) }, undefined, "untouched"); }
    const blocked = await checkReplacementBoundary(hooks.beforeStop, hooks.guarded, hooks.apply, job, async () => {
      const current = await guardDefinition(job, hooks.accepted ?? []);
      if (current.text !== previous) throw new Error("Service definition changed during preparation");
    });
    if (blocked !== undefined) return refused(job.label, "replacement-blocked", blocked);
    let ended: EndedProcess | undefined;
    try {
      // With one link nothing better is known than the release it names, whether it ever ran or not.
      await confirmStartFolder(root, folder);
      await moveStartLink(root, next);
      ended = await endOwnProcess(job);
      await confirmStarted(job, ended);
      await confirmEnvironment(job);
      await confirmStartFolder(root, next);
    } catch (error) {
      return replacementFailure(job.label, { step: "start", message: errorText(error) }, await linkBack(job, start, ended, error, hooks.beforeRestore));
    }
    await pruneStartFolders(root, [next, folder]).catch((error: unknown) => { process.emitWarning(`Could not remove old start folders: ${errorText(error)}`); });
    return appliedResult(job, "replaced");
  }

  /** A switch killed between the two service files leaves only the confirmed folder, so this register is still an update. */
  async function confirmReturned(job: PreparedJob): Promise<ServiceResult | undefined> {
    const confirmed = job.start === undefined ? undefined : await readConfirmedStart(job.start.root);
    if (confirmed === undefined) return undefined;
    try {
      await confirmStarted(job, NEVER_STARTED);
      await confirmStartFolder(confirmed.root, startFolderName(job.plist));
      return undefined;
    } catch (error) { return replacementFailure(job.label, { step: "start", message: errorText(error) }, await linkBack(job, confirmed, NEVER_STARTED, error)); }
  }

  /** The link always goes back. The process only ends when the cause was seen: an unreadable job may be running well. */
  async function linkBack(job: PreparedJob, { root, folder, definition }: InstalledStart, ended: EndedProcess | undefined, cause: unknown,
    beforeRestore?: Parameters<ServiceManager["replace"]>[3]): Promise<RestoreResult> {
    try {
      const refusal = ended === undefined ? undefined : await beforeRestore?.([{ path: job.definitionPath, text: definition }]);
      if (refusal !== undefined) return { state: "lost", note: refusal, refusal };
      await moveStartLink(root, folder);
    } catch (error) {
      const said = "the link could not be put back to the previous release";
      return ended === undefined ? linkResult("untouched", said, undefined, error) : linkResult("lost", said, "definition write failed", error);
    }
    if (ended === undefined) return linkResult("untouched", "the previous release was not stopped");
    if (cause instanceof UnreadableJob) return linkResult("lost", "launchd starts the previous release next time", "definition restored, activation unconfirmed");
    try {
      await confirmStarted(job, await endOwnProcess(job));
      return linkResult("restored", "the previous release runs again");
    } catch (error) {
      return linkResult("lost", "could not confirm that the previous release runs", "definition restored, activation unconfirmed", error);
    }
  }

  /** Before the service file changes: the previous job goes behind the confirmed link, where every rerun finds it. */
  async function keepWayBack(job: PreparedJob, previous: string | undefined): Promise<void> {
    if (job.start === undefined || previous === undefined || isStartProgram(launchdProgramArguments(previous)?.[0], job.label)) return;
    try { await confirmStartFolder(job.start.root, await writeStartFolder(job.start.root, previous, runTool)); }
    catch (error) { process.emitWarning(`No way back to the previous release of ${job.label}: ${errorText(error)}`); }
  }

  /** Without a result the service file has to change, and may. */
  async function replaceLinkOrAuthorize(job: PreparedJob, previous: string | undefined,
    { migration, wasLoaded }: Readonly<{ migration: boolean; wasLoaded: boolean }>, hooks: LinkHooks): Promise<ServiceResult | undefined> {
    const installed = previous === undefined ? undefined : installedAs.get(previous);
    if (previous !== undefined && !migration && wasLoaded && installed?.start !== undefined && installed.file === job.start?.file) return replaceBehindLink(job, previous, installed.start, hooks);
    const denied = await daemon?.authorize(migration ? undefined : UPDATE_NEEDS_SUDO);
    return denied === undefined ? undefined : refused(job.label, "replacement-blocked", denied);
  }

  const currentDomain = { definitionPathFor, readReplacedDefinition, readBefore, bootOut, guardDefinition, restorePrevious,
    restoreMigratedAgent } satisfies PriorLaunchdDomain;
  async function replace(spec: ServiceSpec, beforeStop?: Parameters<ServiceManager["replace"]>[1], apply?: Parameters<ServiceManager["replace"]>[2],
      beforeRestore?: Parameters<ServiceManager["replace"]>[3], origin: PriorLaunchdDomain = currentDomain): Promise<ServiceResult> {
    const job = await prepare(spec);
    if ("outcome" in job) return job;
    const migration = origin !== currentDomain;
    const priorJob = { ...job, definitionPath: origin.definitionPathFor(job.label) };
    const previous = await origin.readReplacedDefinition(spec, job);
    if (typeof previous === "object") return previous;
    if (migration && previous === undefined) return refused(job.label, "replacement-blocked", "Migration needs an owned LaunchAgent definition");
    const wasPaired = previous !== undefined && definitionHasAntigravity(previous);
    const guarded = daemon !== undefined || apply !== undefined || job.pair !== undefined || wasPaired;
    const expectedPath = guarded ? priorJob.definitionPath : undefined;
    let wasLoaded: boolean;
    try { ({ loaded: wasLoaded } = await origin.readBefore(job, expectedPath)); }
    catch (error) { return failed(job.label, { step: "bootout", message: errorText(error) }, undefined, guarded ? "untouched" : "lost"); }
    if (!wasLoaded && previous === undefined) return refused(job.label, "not-registered", `${job.label} is not registered; use register`);
    const accepted = apply?.expectedDefinitions;
    if (guarded && accepted === undefined) return refused(job.label, "replacement-blocked", "Guarded replacement needs an accepted prior definition");
    const settled = await replaceLinkOrAuthorize(job, previous, { migration, wasLoaded }, { beforeStop, apply, beforeRestore, guarded, accepted });
    if (settled !== undefined) return settled;
    const stagedPath = stagedPathFor(job.label, guarded);
    const staged = await stage(job, stagedPath, guarded);
    if (staged !== undefined) return failed(job.label, staged, undefined, "untouched");
    await keepWayBack(job, previous);
    // Runs whatever the loaded read said: a job can load during staging, and bootOut stops it either way.
    const blocked = await checkReplacementBoundary(beforeStop, guarded, apply, job, async () => {
      await checkStaged(job, stagedPath);
      const current = await origin.guardDefinition(priorJob, accepted ?? []);
      await confirmReplacementDefinitions(current, previous, migration, job);
      wasLoaded = current.loaded;
    });
    if (blocked !== undefined) {
      await files.remove(stagedPath).catch(() => undefined);
      return refused(job.label, "replacement-blocked", blocked);
    }
    if (migration && previous !== undefined) return migrateAgent(job, priorJob, stagedPath, origin, previous, wasLoaded, accepted ?? [], beforeRestore);
    // The lane check can outlast the boot-out deadline, so the deadline starts after the check.
    const teardown = await origin.bootOut(job.label, expectedPath);
    const restore = (mode: RestoreMode) => origin.restorePrevious(job.label, previous, wasLoaded, guarded ? priorJob : undefined, beforeRestore, mode);
    const stopFailure = await replacementStopFailure(job.label, stagedPath, teardown, restore);
    if (stopFailure !== undefined) return stopFailure;
    const ownershipFailure = await replacementOwnershipFailure(priorJob, stagedPath, accepted, teardown.stopped, restore, origin.guardDefinition);
    if (ownershipFailure !== undefined) return ownershipFailure;
    return applyReplacement(job, stagedPath, guarded, wasPaired, restore, beforeRestore);
  }

  async function finishRemoval(name: string, path: string, guard: () => Promise<void> | undefined, existing: string | undefined): Promise<ServiceResult> {
    try {
      await guard();
      await removeDefinition(path);
      if (existing !== undefined && options.boot?.labels.includes(name) === true) await rm(launchdStart(name, existing).root, { recursive: true, force: true });
    } catch (error) {
      return failed(name, { step: "delete", message: `${name} is unloaded but its definition could not be deleted: ${errorText(error)}` });
    }
    return { outcome: "removed", name, definitionPath: path };
  }

  const manager: ServiceManager & { unload(label: string): Promise<void> } = {
    async unload(label) {
      if (platform !== "darwin" || !LABEL_PATTERN.test(label)) throw Error("Invalid launchd job.");
      const stopped = await bootOut(label);
      if (!stopped.gone) throw Error(stopped.detail);
    },
    async render(spec) {
      const name = serviceName(spec.target);
      try {
        const job = await prepare(spec);
        if ("outcome" in job) {
          return { status: "refused", name, message: "message" in job ? job.message : `could not render ${name}` };
        }
        return { status: "rendered", name, definitions: [{ path: job.definitionPath, text: job.plist }], environment: job.environment, ...antigravityRenderEvidence(job.pair),
          ...(daemon === undefined ? {} : { requiresOwnedPrior: true }),
          ...(job.agentWinners === undefined ? {} : { agentWinners: job.agentWinners }) };
      } catch (error) {
        return { status: "refused", name, message: `could not render ${name}: ${errorText(error)}` };
      }
    },
    inspect,
    async register(spec, apply) {
      const job = await prepare(spec);
      if ("outcome" in job) return job;
      const existing = await readDefinition(job.label);
      if (typeof existing === "object") return failed(job.label, existing);
      let loaded: boolean;
      try { loaded = existing !== undefined || await isLoaded(job.label); }
      catch (error) { return failed(job.label, { step: "read", message: errorText(error) }); }
      if (loaded) {
        return refused(job.label, "already-registered", `${job.label} already exists; use replace`);
      }
      const denied = await daemon?.authorize();
      if (denied !== undefined) return refused(job.label, "replacement-blocked", denied);
      const guarded = daemon !== undefined || apply !== undefined || job.pair !== undefined;
      const stagedPath = stagedPathFor(job.label, guarded);
      const staged = await stage(job, stagedPath, guarded);
      if (staged !== undefined) return failed(job.label, staged);
      if (guarded) {
        const blocked = await revalidateServiceApply(apply, job.pair, async () => {
          await checkStaged(job, stagedPath);
          const state = await guardDefinition(job, apply?.expectedDefinitions ?? []);
          if (state.text !== undefined) throw new Error("Fresh registration has a prior definition");
        });
        if (blocked !== undefined) {
          await files.remove(stagedPath);
          return refused(job.label, "replacement-blocked", blocked);
        }
      }
      const installFailure = await install(job, stagedPath, guarded, false, undefined, daemon !== undefined);
      if (installFailure === undefined) return await confirmReturned(job) ?? appliedResult(job, "registered");
      if (installFailure.unread !== undefined && job.start !== undefined) return failed(job.label, installFailure, (await leaveUnread(job, installFailure.unread)).note);
      const cleanup = await restorePrevious(job.label, undefined, false, guarded ? job : undefined);
      return failed(job.label, installFailure, cleanup.note);
    },

    replace: (spec, beforeStop, apply, beforeRestore) => replace(spec, beforeStop, apply, beforeRestore),

    async remove(target: ServiceTarget, expected?: readonly ServiceDefinition[]) {
      const name = serviceName(target);
      const unsupported = targetProblem(target, platform, "remove");
      if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
      if (!LABEL_PATTERN.test(name)) return refused(name, "invalid-spec", `invalid launchd label: ${name}`);
      const denied = await daemon?.authorize(REMOVAL_NEEDS_SUDO);
      if (denied !== undefined) return refused(name, "replacement-blocked", denied);
      const existing = await readDefinition(name);
      if (typeof existing === "object") return failed(name, existing);
      let loaded: boolean;
      try { loaded = expected === undefined && await isLoaded(name); }
      catch (error) { return failed(name, { step: "read", message: errorText(error) }); }
      const path = definitionPathFor(name);
      const guard = () => expected === undefined ? undefined
        : verifyInstalled(path, existing, expected);
      try { await guard(); }
      catch (error) { return failed(name, { step: "ownership", message: errorText(error) }); }
      if (loaded || expected !== undefined) {
        // A job can keep running from an older version of the plist at the same path.
        const ownsLoadedJob = expected === undefined ? undefined : (loadedPath: string, program: string | undefined) =>
          isRecordedLaunchdJob(loadedPath, program, path, existing);
        const stuck = await bootOut(name, undefined, "stop", ownsLoadedJob);
        if (!stuck.gone) return failed(name, { step: expected === undefined ? "bootout" : stuck.refusal ?? "bootout", message: stuck.detail });
        loaded ||= stuck.stopped;
      }
      if (!loaded && existing === undefined) {
        return refused(name, "not-registered", `${name} is not registered`);
      }
      return finishRemoval(name, path, guard, existing);
    },

    // The move lock is what makes sure that the job is ours.
    async removeSelf(target: ServiceTarget) {
      const name = serviceName(target);
      const unsupported = targetProblem(target, platform, "remove");
      if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
      if (daemon !== undefined) return refused(name, "unsupported-target", "self-removal is only supported for LaunchAgents");
      if (!LABEL_PATTERN.test(name)) return refused(name, "invalid-spec", `invalid launchd label: ${name}`);
      const existing = await readDefinition(name);
      if (typeof existing === "object") return failed(name, existing);
      let loaded: boolean;
      try { loaded = await isLoaded(name); }
      catch (error) { return failed(name, { step: "read", message: errorText(error) }); }
      if (!loaded && existing === undefined) return refused(name, "not-registered", `${name} is not registered`);
      const path = definitionPathFor(name);
      // Unlink the plist first: bootout delivers SIGTERM to this running job before returning.
      try { await files.remove(path); }
      catch (error) { return failed(name, { step: "delete", message: `${name} definition could not be deleted: ${errorText(error)}` }); }
      if (loaded) {
        const result = await runTool(launchctl, ["bootout", `${domain()}/${name}`]);
        if (result.exitCode !== 0 && !missingLaunchdService(result, missingGui)) {
          return failed(name, { step: "bootout", message: `launchctl bootout exited ${String(result.exitCode)}: ${result.stderr.trim()}` });
        }
      }
      return { outcome: "removed", name, definitionPath: path };
    },

    async start(target: ServiceTarget, expected: readonly ServiceDefinition[]) {
      const name = serviceName(target);
      const unsupported = targetProblem(target, platform, "start");
      if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
      if (!LABEL_PATTERN.test(name)) return refused(name, "invalid-spec", `invalid launchd label: ${name}`);
      const path = definitionPathFor(name);
      const existing = await readDefinition(name);
      if (typeof existing === "object") return failed(name, existing);
      if (existing === undefined) return refused(name, "not-registered", `${name} is not registered; use register`);
      // Planning calls a plutil reformat of the expected plist the same definition, so start must too.
      const missing = launchdStartMissing(name, expected, [{ path, text: existing }]);
      if (!missing && (expected.length !== 1 || expected[0]!.path !== path
        || (expected[0]!.text !== existing && launchdPlistDifferences(expected[0]!.text, existing)?.length !== 0))) {
        return failed(name, { step: "ownership", message: `${path} differs from the expected definition` });
      }
      try {
        const job = await readJobAgain(name);
        if (job.loaded && job.path !== path) return failed(name, { step: "ownership", message: `${name} is loaded from ${job.path}, expected ${path}` });
        // The running process goes on: only the folder launchd starts from next time was gone.
        if (missing) {
          const { root } = launchdStart(name, existing);
          await moveStartLink(root, await writeStartFolder(root, expected[0]!.text, runTool));
        }
        if (job.loaded && job.running) return { outcome: "started", name, definitionPath: path, alreadyRunning: true };
        if (job.loaded && daemon !== undefined) {
          await confirmRunning(name, path);
          return { outcome: "started", name, definitionPath: path };
        }
        const denied = await daemon?.authorize();
        if (denied !== undefined) return refused(name, "replacement-blocked", denied);
        if (!job.loaded) {
          const booted = await bootIn(name);
          if (booted !== undefined) return failed(name, { step: "bootstrap", message: booted });
        }
      } catch (error) {
        return failed(name, { step: "read", message: errorText(error) });
      }
      // Without -k, kickstart starts a stopped job and leaves a running one alone.
      const kicked = await changeLaunchctl(["kickstart", `${domain()}/${name}`]);
      if (kicked.exitCode !== 0) return failed(name, { step: "kickstart", message: `launchctl kickstart exited ${String(kicked.exitCode)}: ${kicked.stderr.trim()}` });
      return { outcome: "started", name, definitionPath: path };
    },
  };
  return { ...currentDomain, manager, replace, keepsServiceFile };
}

// With a snapshot, claude and codex come only from it; a missing or uncertain kind refuses rather than looking again.
function snapshotLookup(snapshot: ConnectorSnapshot | undefined, command: string): AgentCliLookup | undefined {
  if (snapshot === undefined || (command !== "claude" && command !== "codex")) return undefined;
  const kind = snapshot.kinds.find((entry) => (entry.status === "found" ? entry.lookup.command : entry.command) === command);
  if (kind?.status === "found") return kind.lookup;
  return { found: false, command, detail: kind?.status === "unknown" ? kind.detail : `the upgrade did not find ${command}` };
}

function keptEnvironment(name: string, spec: ServiceSpec, environment: ReturnType<typeof launchdServiceEnvironment>):
  Readonly<{ environment: ReturnType<typeof launchdServiceEnvironment>; agentWinners?: readonly AgentWinner[] }> | ServiceResult {
  if (spec.connectorSnapshot === undefined) return { environment };
  const kept = keepAgentWinners(name, spec.agentCommands, spec.connectorSnapshot.kinds, environment.PATH);
  if (kept.status === "kept") return { environment: launchdServiceEnvironment(spec, kept.path.split(":")), agentWinners: kept.winners };
  return { outcome: "refused", name, reason: "agent-cli-changed", command: kept.command, message: kept.message,
    ...(kept.from === undefined ? {} : { from: kept.from }), ...(kept.to === undefined ? {} : { to: kept.to }) };
}

// PATH order alone never rewrites a definition, so it never restarts the service (CAI-6118). The recorded
// order stays only while it passes the Antigravity read; otherwise the rendered order's read decides.
async function keptPathReading(spec: ServiceSpec, rendered: ReturnType<typeof launchdServiceEnvironment>) {
  const kept = keptPathOrder(spec.keptPath, rendered);
  const paths = spec.antigravityPaths;
  if (paths === undefined) return { environment: kept };
  const keptPair = kept === rendered ? undefined : await readAntigravityPaths(paths, kept.PATH).catch(() => undefined);
  if (keptPair !== undefined) return { environment: kept, pair: keptPair };
  return { environment: rendered, pair: await readAntigravityPaths(paths, rendered.PATH) };
}

function keptPathOrder(kept: string | undefined, environment: ReturnType<typeof launchdServiceEnvironment>): ReturnType<typeof launchdServiceEnvironment> {
  if (kept === undefined) return environment;
  const [prior, rendered] = [kept.split(":"), environment.PATH.split(":")];
  const sameDirectories = prior.length === rendered.length && new Set(prior).size === prior.length && rendered.every(directory => prior.includes(directory));
  return sameDirectories ? { ...environment, PATH: kept } : environment;
}

function serviceFileText(job: PreparedJob): string { return job.start?.file ?? job.plist; }

/** What a loaded program stands for: the start program becomes the command behind the link. */
function programBehind(program: string, label: string, definition: string): string {
  return isStartProgram(program, label) ? launchdLaunchCommand(definition)?.[0] ?? program : program;
}

/** One process as `ps` names it. The start time tells it apart from a later one with the same number. */
async function readProcessOnce(runTool: ServiceToolRunner, pid: number, signal: AbortSignal): Promise<Readonly<{ userId: number; identity: string }>> {
  const listed = await runTool("/bin/ps", ["-o", "uid=,lstart=", "-p", String(pid)], signal);
  const identity = listed.stdout.trim();
  if (listed.exitCode !== 0 || !/^\d+\s+\S/u.test(identity)) throw new UnreadableJob(`ps gave nothing for process ${String(pid)}`);
  return { userId: Number.parseInt(identity, 10), identity };
}

const readProcess = (options: LaunchdServiceOptions, label: string, pid: number) =>
  untilRead(options, `process ${String(pid)} of ${label}`, signal => readProcessOnce(options.runTool ?? runToolProcess, pid, signal));

function appliedResult(job: PreparedJob, outcome: "registered" | "replaced"): ServiceResult {
  return { outcome, name: job.label, definitionPath: job.definitionPath, path: job.environment.PATH,
    ...(job.agentWinners === undefined ? {} : { agentWinners: job.agentWinners }) };
}

// The plan was checked against these exact bytes; anything else must not stop the running job.
function keptWinnerDrift(spec: ServiceSpec, job: PreparedJob, priorPath: string, previous: string | undefined): string | undefined {
  const keep = spec.connectorSnapshot;
  if (keep === undefined) return undefined;
  if (keep.prior.path !== priorPath || keep.prior.text !== previous) return `${job.label} changed after it was checked`;
  if (keep.planned !== undefined && (keep.planned.length !== 1 || keep.planned[0]?.path !== job.definitionPath || keep.planned[0].text !== job.plist)) {
    return `${job.label} no longer renders as planned`;
  }
  return undefined;
}

function confirmAgentWinners(job: PreparedJob): void {
  for (const { command, executable } of job.agentWinners ?? []) {
    const loaded = resolveServiceAgentCli(command, { PATH: job.environment.PATH });
    if (!loaded.found || loaded.executable !== executable) throw new Error(`${job.label} does not resolve ${command} to ${executable}`);
  }
}

function rememberPid(pids: Set<number>, job: Readonly<{ loaded: boolean; pid?: number }>): void {
  if (job.loaded && job.pid !== undefined) pids.add(job.pid);
}

function launchdInspectionState(printed: ToolRun, readAllPids = false, missingGui = false): Readonly<{ loaded: false; running: false }> | Readonly<{ loaded: true; running: boolean; path: string; pid?: number; program?: string; username?: string; runs?: number }> | string {
  if (printed.exitCode !== 0) return missingLaunchdService(printed, missingGui)
    ? { loaded: false, running: false }
    : `launchctl print exited ${String(printed.exitCode)}: ${printed.stderr.trim()}`;
  const fields = serviceBlockFields(printed.stdout);
  if (typeof fields === "string") return fields;
  const states = fields.get("state") ?? [];
  switch (states.length) {
    case 0: return "launchctl print missing service-level state";
    case 1: break;
    default: return "launchctl print reported multiple service-level state entries";
  }
  const paths = fields.get("path") ?? [];
  if (paths.length === 0 || paths[0] === "") return "launchctl print missing service-level path";
  if (paths.length > 1) return "launchctl print reported multiple service-level path entries";
  const path = paths[0]!;
  const state = states[0]!;
  const programs = fields.get("program") ?? [];
  if (programs.length > 1) return "launchctl print reported multiple service-level program entries";
  const running = state === "running";
  const inactive = ["waiting", "exited", "not running", "spawn scheduled", "xpcproxy", "SIGTERMed"].includes(state);
  const program = programs[0];
  const runs = Number(fields.get("runs")?.[0]);
  const username = fields.get("username")?.[0];
  const job = { loaded: true, running, path, ...(program === undefined ? {} : { program }), ...(username === undefined ? {} : { username }), ...(Number.isSafeInteger(runs) ? { runs } : {}) } as const;
  if (running || (inactive && readAllPids)) {
    const pids = fields.get("pid") ?? [];
    if (pids.length > 1) return "launchctl print reported multiple service-level pid entries";
    if (pids.length === 0) return job;
    const pid = Number(pids[0]);
    if (!/^[1-9]\d*$/u.test(pids[0]!) || pid > 0x7fff_ffff) return "launchctl print reported an invalid service-level pid";
    return { ...job, pid };
  }
  if (inactive) return job;
  return `launchctl print reported an unknown service state: ${state}`;
}

function serviceBlockFields(output: string): Map<string, string[]> | string {
  const lines = output.trimEnd().split("\n");
  if (!lines[0]?.trim().endsWith("= {")) return "launchctl print missing service block";
  const fields = new Map<string, string[]>();
  let depth = 1;
  let ownIndent: string | undefined;
  for (const line of lines.slice(1)) {
    const trimmed = line.trim();
    if (trimmed === "") continue;
    if (trimmed === "}") { depth -= 1; if (depth === 0) return fields; continue; }
    if (depth === 1) {
      const indent = /^[\t ]*/u.exec(line)![0];
      ownIndent ??= indent;
      if (indent !== ownIndent) return "launchctl print inconsistent service-level indentation";
      const separator = trimmed.indexOf(" = ");
      if (separator >= 0) {
        const key = trimmed.slice(0, separator);
        const values = fields.get(key) ?? [];
        values.push(trimmed.slice(separator + 3));
        fields.set(key, values);
      }
    }
    if (trimmed.endsWith("= {")) depth += 1;
  }
  return "launchctl print incomplete service block";
}

function targetProblem(target: ServiceTarget, platform: NodeJS.Platform, verb: string): string | undefined {
  if (target.kind !== "launchd") return `the launchd module cannot ${verb} a ${target.kind} target`;
  if (platform !== "darwin") return `launchd jobs can only be managed on macOS, not ${platform}`;
  return undefined;
}

function validate(spec: ServiceSpec, platform: NodeJS.Platform): ServiceResult | undefined {
  const name = serviceName(spec.target);
  const unsupported = targetProblem(spec.target, platform, "register");
  if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
  const allowedKeys: readonly string[] = SERVICE_ENVIRONMENT_KEYS;
  const problems = [
    antigravityPathProblem(spec),
    LABEL_PATTERN.test(name) ? undefined : `label "${name}" is not a plain launchd label`,
    isAbsolute(spec.program) ? undefined : "program must be an absolute path",
    pathLeadProblem(spec, { dirname, isAbsolute }, ":"),
    isAbsolute(spec.workingDirectory) ? undefined : "workingDirectory must be an absolute path",
    spec.logPath === undefined || isAbsolute(spec.logPath) ? undefined : "logPath must be an absolute path",
    spec.logNode === undefined || isAbsolute(spec.logNode) ? undefined : "logNode must be an absolute path",
    "PATH" in spec.environment ? "environment must not set PATH; launchd builds it from command lookups" : undefined,
    ...Object.keys(spec.environment)
      .filter((key) => key !== "PATH" && !allowedKeys.includes(key))
      .map((key) => `environment key "${key}" is not one a service may persist (${allowedKeys.join(", ")})`),
    spec.run.kind === "every" && !(Number.isSafeInteger(spec.run.intervalSeconds) && spec.run.intervalSeconds > 0)
      ? "run.intervalSeconds must be a positive whole number"
      : undefined,
    spec.run.kind === "always" &&
    spec.run.restartThrottleSeconds !== undefined &&
    !(Number.isSafeInteger(spec.run.restartThrottleSeconds) && spec.run.restartThrottleSeconds > 0)
      ? "run.restartThrottleSeconds must be a positive whole number"
      : undefined,
  ].filter((problem) => problem !== undefined);
  return problems.length === 0 ? undefined : refused(name, "invalid-spec", problems.join("; "));
}

export function launchdServiceEnvironment(spec: Pick<ServiceSpec, "program" | "pathLead" | "environment" | "antigravityPaths">, agentDirectories: readonly string[]): Record<string, string> & { PATH: string } {
  const path = [...new Set([...servicePathDirectories(servicePathLead(spec, dirname), agentDirectories), ...LAUNCHD_SYSTEM_PATH])].join(":");
  return withAntigravityEnvironment({ ...spec.environment, PATH: path }, spec.antigravityPaths);
}

function renderPlist(label: string, spec: ServiceSpec, environment: Readonly<Record<string, string>>, identity?: Readonly<{ username: string; group: string }>): string {
  const text = (value: string): string => `<string>${escapeXml(value)}</string>`;
  const entries = [
    `<key>Label</key>${text(label)}`,
    ...(identity === undefined ? [] : [`<key>UserName</key>${text(identity.username)}`, `<key>GroupName</key>${text(identity.group)}`]),
    launchdProgramArgumentsElement(serviceCommand(spec)),
    `<key>WorkingDirectory</key>${text(spec.workingDirectory)}`,
    `<key>EnvironmentVariables</key><dict>${Object.entries(environment)
      .map(([key, value]) => `<key>${escapeXml(key)}</key>${text(value)}`)
      .join("")}</dict>`,
    "<key>RunAtLoad</key><true/>",
    spec.run.kind === "always"
      ? "<key>KeepAlive</key><true/>"
      : `<key>StartInterval</key><integer>${String(spec.run.intervalSeconds)}</integer>`,
    ...(spec.run.kind === "always" && spec.run.restartThrottleSeconds !== undefined
      ? [`<key>ThrottleInterval</key><integer>${String(spec.run.restartThrottleSeconds)}</integer>`]
      : []),
  ];
  return [
    "<?xml version=\"1.0\" encoding=\"UTF-8\"?>",
    `<plist version="1.0"><dict>${entries.join("")}</dict></plist>`,
    "",
  ].join("\n");
}

/** The plist's program and arguments element exactly as a launchd definition renders it. */
function launchdProgramArgumentsElement(programArguments: readonly string[]): string {
  return `<key>ProgramArguments</key><array>${programArguments.map((value) => `<string>${escapeXml(value)}</string>`).join("")}</array>`;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function refused(
  name: string,
  reason: "already-registered" | "not-registered" | "invalid-spec" | "unsupported-target" | "replacement-blocked",
  message: string,
): ServiceResult {
  return { outcome: "refused", name, reason, message };
}

function replacementFailure(label: string, failure: StepFailure, restore: RestoreResult): ServiceResult {
  if (restore.refusal !== undefined) return failed(label, { step: "rollback", message: restore.refusal }, undefined, restore.state);
  return { ...failed(label, failure, restore.note, restore.state), ...(restore.recovery === undefined ? {} : { recovery: restore.recovery }),
    ...(restore.previousRelease === undefined ? {} : { previousRelease: restore.previousRelease }) };
}

/** The fixed sentence goes to the person on its own; `detail` can hold a tool's words and stays in the note. */
function linkResult(state: PreviousJobState, previousRelease: string, recovery?: NonNullable<RestoreResult["recovery"]>, detail?: unknown): RestoreResult {
  return { state, previousRelease, note: detail === undefined ? previousRelease : `${previousRelease}: ${errorText(detail)}`, ...(recovery === undefined ? {} : { recovery }) };
}

function appendRestoreWarning(restore: RestoreResult, warning: string): RestoreResult {
  if (warning === "") return restore;
  const note = `${restore.note} ${warning}`;
  return restore.refusal === undefined ? { ...restore, note } : { ...restore, note, refusal: note };
}

function failed(name: string, failure: StepFailure, note?: string, previousJob?: PreviousJobState): Extract<ServiceResult, { outcome: "failed" }> {
  const message = note === undefined ? failure.message : `${failure.message}; ${note}`;
  return previousJob === undefined
    ? { outcome: "failed", name, step: failure.step, message }
    : { outcome: "failed", name, step: failure.step, message, previousJob };
}

function launchdJobDeparted(job: Readonly<{ loaded: boolean }>, pids: ReadonlySet<number>, probe?: LaunchdServiceOptions["probeProcess"]): boolean {
  return !job.loaded && [...pids].every(pid => processExited(pid, probe));
}

function initialBootOutFailure(mode: RestoreMode, stopped: boolean, error: unknown): TeardownResult | undefined {
  return mode === "stop" && !stopped
    ? { gone: false, stopped, running: false, detail: errorText(error), refusal: "status" } : undefined;
}

function isRecordedLaunchdJob(loadedPath: string, program: string | undefined, savedPath: string, definition: string | undefined): boolean {
  if (loadedPath !== savedPath || program === undefined || program === "" || definition === undefined) return false;
  const label = basename(savedPath, ".plist");
  return launchdLaunchCommand(definition)?.[0] === programBehind(program, label, definition);
}

function nextBootoutStep(job: Exclude<ReturnType<typeof launchdInspectionState>, string>, pids: ReadonlySet<number>, state: {
  stopped: boolean;
  interrupted: string | undefined;
  commandFailure: string | undefined;
  mode: RestoreMode;
  expectedPath: string | undefined;
  ownsLoadedJob: ((path: string, program: string | undefined) => boolean) | undefined;
}, probe: LaunchdServiceOptions["probeProcess"]): "stop" | "wait" | TeardownResult {
  const { stopped, interrupted, commandFailure, mode, expectedPath, ownsLoadedJob } = state;
  if (job.loaded && commandFailure !== undefined) return { gone: false, stopped: false, running: job.running, detail: commandFailure };
  if (job.loaded && !stopped && shouldBootOut(mode, job.path, expectedPath)) {
    return ownsLoadedJob?.(job.path, job.program) === false
      ? { gone: false, stopped, running: job.running, detail: "Loaded job does not match the saved definition", refusal: "ownership" }
      : "stop";
  }
  // launchd can hide the label while its processes are still exiting.
  return launchdJobDeparted(job, pids, probe) ? { gone: true, stopped, interrupted: commandFailure ?? interrupted } : "wait";
}

function daemonBootoutFailure(result: ToolRun, daemon: LaunchdDaemon | undefined): string | undefined {
  return daemon === undefined || result.exitCode === 0 ? undefined
    : `launchctl bootout exited ${String(result.exitCode)}: ${result.stderr.trim()}`;
}

async function checkReplacementBoundary(beforeStop: Parameters<ServiceManager["replace"]>[1], guarded: boolean,
  apply: Parameters<ServiceManager["replace"]>[2], job: PreparedJob, confirm: () => Promise<void>): Promise<string | undefined> {
  return await beforeStop?.() ?? (guarded ? revalidateServiceApply(apply, job.pair, confirm) : undefined);
}

function shouldBootOut(mode: RestoreMode, path: string, expectedPath?: string): boolean {
  return mode === "stop" || (mode === "stop owned replacement" && path === expectedPath);
}

/** Our jobs run as this user, so a PID we cannot signal (EPERM) is no longer ours. */
export function processExited(pid: number, probe: (pid: number) => boolean = pid => process.kill(pid, 0)): boolean {
  try { probe(pid); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ESRCH" || code === "EPERM") return true;
    throw error;
  }
  return false;
}

export function runToolProcess(executable: string, argumentList: readonly string[], signal?: AbortSignal, input?: string): Promise<ToolRun> {
  return new Promise((settle) => {
    let inputError: Error | undefined;
    const child = execFile(executable, [...argumentList], { encoding: "utf8", ...(signal === undefined ? {} : { signal, killSignal: "SIGKILL" as const }), windowsHide: true }, (error, stdout, stderr) => {
      const exitCode = error === null && inputError === undefined ? 0 : typeof error?.code === "number" ? error.code : 1;
      settle({ exitCode, stdout, stderr: stderr || error?.message || inputError?.message || "" });
    });
    if (input !== undefined) {
      child.stdin?.on("error", error => { inputError = error; });
      child.stdin?.end(input);
    }
  });
}
