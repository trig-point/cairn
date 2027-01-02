/**
 * Windows `ServiceManager`: each service is a Task Scheduler task whose action runs a generated
 * PowerShell launcher. The launcher joins a job object named from the task before it starts the
 * program, and replace and remove stop the task by ending that job (see windows-job.ts).
 *
 * Every change to a registered task runs in Task Scheduler's order: disable the task so no trigger
 * starts it again, end its job, then unregister or register the new definition. A trigger that
 * fires between two of those steps therefore starts nothing.
 *
 * A failed `replace` reports `previousJob` as:
 * - `untouched`: reading the previous definition failed, so nothing was changed;
 * - `restored`: the previous definition was registered again as it was read (enabled or not, and
 *   started if it was running), and every stop before that completed;
 * - `lost`: a stop did not complete, putting the previous definition back failed, or the new task's
 *   job may still be running, in which case nothing is put back beside it.
 * A failed non-Herdr stop tries to put the previous definition back. A Herdr stop refusal can leave the task
 * disabled while the server is still running. A `remove` with expected definitions checks ownership
 * before each mutation. Other failed removes leave the task disabled and say so.
 *
 * Residuals:
 * - A process created through WMI (Win32_Process.Create) is not a child of the program, so it is
 *   outside the job and outlives a stop. The job allows no breakaway, so no program can move a
 *   child out of it; the services Cairn runs create no processes through WMI.
 * - `register` reports registered when the launcher then exits 1 because another process holds the
 *   job name: Task Scheduler's read-back cannot see the launcher's exit. Nothing of the task runs.
 * - A stop terminates whatever job holds the name, even one another process created. Every process
 *   in such a job was put there by a holder of PROCESS_TERMINATE on it (AssignProcessToJobObject
 *   requires it) or created by one of its members, so the stop ends nothing its creator could not
 *   end already; the launcher itself never joins a job it did not create.
 */
import { launcherArgumentsLine, launcherLineValue, recordedProgramArguments } from "./recorded-arguments.ts";
import { randomUUID } from "node:crypto";
import { win32 } from "node:path";
import { isWindowsDrivePath } from "./windows-path.ts";
import { readFile } from "node:fs/promises";
import { gzipSync } from "node:zlib";
import { setTimeout as pause } from "node:timers/promises";
import { createWindowsAgentCliResolver, type AgentCliResolver } from "./agent-cli-lookup.ts";
import { SERVICE_ENVIRONMENT_KEYS, type ToolRunner } from "./launchd.ts";
import type { AssetHealth, HostCleanup, PreviousJobState, ServiceApplyOptions, ServiceDefinition, ServiceInspection, ServiceInspectionOptions, ServiceManager, ServiceResult, ServiceSpec, ServiceTarget } from "./service.ts";
import { pathLeadProblem, serviceName, servicePathLead } from "./service.ts";
import { parseWindowsTaskName, windowsTaskHostPath, windowsTaskLauncherPath, type WindowsTaskName } from "./windows-task-name.ts";
import { gracefulStopNote, jobReadBackLines, launcherJobLines, samePathOrdinalIgnoreCase, stopTaskJob, type JobStop } from "./windows-job.ts";
import { windowsServiceLogLines } from "./windows-service-log.ts";
import { ASCII_EMIT, nativeArgumentProblem, quote, runScript, runToolProcess, scriptInvocation, withPowerShellScript, withWindowsScriptSignal, type Answer, type ScriptOutcome, type StepFailure } from "./windows-powershell.ts";
import { windowsTaskXml, windowsTaskXmlPolicy, windowsTaskXmlPreparation } from "./windows-task-xml.ts";
import { windowsTaskHostFile } from "./windows-task-action.ts";
import { windowsTaskHostAsset } from "./windows-task-host-asset.ts";
import { taskHostFiles, type TaskHostFiles, type TaskHostWrite } from "./windows-task-host-file.ts";
import { WINDOWS_TASK_HOST_METADATA } from "./windows-task-host-metadata.ts";
import { readStartupReceipt, readWindowsExecutablePair, releaseLinkLines, validStartupText, windowsChallengeRead, windowsChallengeWrite, windowsLauncherOwnership, WINDOWS_PAIR_MARKER, windowsPairedLauncher, windowsPairPreflight, windowsPairProblem, windowsStartupRead, type WindowsExecutablePair } from "./windows-task-startup.ts";

const WINDOWS_TASK_INSPECTION_TIMEOUT_MILLISECONDS = 15_000;
/** Task Scheduler and the host's own command line stay well inside Windows' path limits below this. */
const MAXIMUM_HOST_PATH_LENGTH = 240;

export type WindowsTaskServiceOptions = Readonly<{
  platform?: NodeJS.Platform;
  /** Absolute Windows directory that holds each task's launcher script (`<task name>.ps1`). */
  launcherDirectory: string;
  resolveAgentCli?: AgentCliResolver;
  runTool?: ToolRunner;
  /**
   * The host program tasks start through. Omitted, it is used when this process drives the real Task
   * Scheduler on Windows x64; `null` keeps the previous PowerShell action.
   */
  taskHost?: Readonly<{ digest: string; files: TaskHostFiles }> | null;
  now?: () => Date;
  clock?: Readonly<{
    now(): number;
    schedule(callback: () => void, milliseconds: number): () => void;
    wait(milliseconds: number, signal: AbortSignal): Promise<void>;
  }>;
}>;

/** One scheduled task as Task Scheduler reads it back; an unset value reads as "". */
export type ScheduledTaskReading = Readonly<{
  name: string;
  taskPath: string;
  state: string;
  timeLimit: string;
  restartCount: number;
  restartInterval: string;
  /** `Highest` or `Limited`; "" when the reading carries none. */
  runLevel: string;
  triggerLimits: readonly string[];
  actions: readonly string[];
}>;

export type TimeLimitOffence = Readonly<{ name: string; taskPath: string; limit: string }>;

/**
 * `passed` is the only outcome a deploy may proceed on. `no-matching-tasks` and `unreadable` are
 * distinct from a pass so that a preflight which saw nothing never reads as one that checked.
 */
export type TimeLimitPreflight =
  | Readonly<{ outcome: "passed"; namePrefix: string; tasks: readonly ScheduledTaskReading[] }>
  | Readonly<{ outcome: "failed"; namePrefix: string; offences: readonly TimeLimitOffence[]; message: string }>
  | Readonly<{ outcome: "no-matching-tasks"; namePrefix: string; message: string }>
  | Readonly<{ outcome: "unreadable"; namePrefix: string; message: string }>;

/** Every Cairn task is registered with no execution time limit; Task Scheduler's default is PT72H. */
export const WINDOWS_TASK_TIME_LIMIT = "PT0S";
/**
 * How long an `always` launcher waits before rerunning a program that exited. A graceful stop runs
 * Stop-ScheduledTask inside this pause, so Cairn's own services carry no restartThrottleSeconds.
 */
const WINDOWS_SERVICE_RESTART_PAUSE_SECONDS = 10;

/** Only Herdr's task may set it: a planned socket for Herdr's default session. */
const HERDR_SOCKET_VARIABLE = "HERDR_SOCKET_PATH";
const HERDR_SOCKET_LINE = `$env:${HERDR_SOCKET_VARIABLE} = `;

const MINIMUM_REPETITION_SECONDS = 60;

type WindowsTaskIdentity = Readonly<{ name: WindowsTaskName; launcherPath: string }>;

function windowsTaskIdentity(target: ServiceTarget, launcherDirectory: string): WindowsTaskIdentity | Extract<ServiceResult, { outcome: "refused" }> {
  const name = parseWindowsTaskName(serviceName(target));
  return typeof name === "string" ? { name, launcherPath: windowsTaskLauncherPath(name, launcherDirectory) } : name;
}


type WindowsTaskServiceManager = ServiceManager & {
  stop(target: ServiceTarget, expected: readonly ServiceDefinition[]): Promise<{ outcome: "stopped"; name: string; gracefulStop?: string } | Extract<ServiceResult, { outcome: "failed" | "refused" }>>;
  remove(target: ServiceTarget, expected?: readonly ServiceDefinition[]): Promise<ServiceResult>;
};

export function createWindowsTaskServiceManager(options: WindowsTaskServiceOptions): WindowsTaskServiceManager {
  const platform = options.platform ?? process.platform;
  const runTool = options.runTool ?? runToolProcess;
  const resolveAgentCli = options.resolveAgentCli ?? createWindowsAgentCliResolver(runTool);
  const now = options.now ?? (() => new Date());
  const clock = options.clock ?? {
    now: () => performance.now(),
    schedule(callback: () => void, milliseconds: number) { const timer = setTimeout(callback, milliseconds); return () => clearTimeout(timer); },
    wait: (milliseconds: number, signal: AbortSignal) => pause(milliseconds, undefined, { signal }).catch((error: unknown) => { if (!signal.aborted) throw error; }),
  };
  const boundaries = new Map<string, string>();
  const taskHost = resolveTaskHost(options, platform);

  async function prepare(spec: ServiceSpec): Promise<PreparedTask | ServiceResult> {
    if (spec.antigravityPaths !== undefined && taskHost === undefined) return antigravityUnsupported(spec);
    const identity = windowsTaskIdentity(spec.target, options.launcherDirectory);
    if ("outcome" in identity) return identity;
    const { name, launcherPath } = identity;
    const invalid = validate(spec, platform, options.launcherDirectory, identity);
    if (invalid !== undefined) return invalid;
    const pairProblem = windowsPairProblem(spec);
    if (pairProblem !== undefined) return refused(name, "invalid-spec", pairProblem);
    const pair = await verifyPair(spec, name);
    if (pair !== undefined && "failure" in pair) return failed(name, pair.failure);
    const lookups = await Promise.all(spec.agentCommands.map((command) => resolveAgentCli(command)));
    const unresolved = lookups.filter((lookup) => !lookup.found);
    if (unresolved.length > 0) {
      const details = unresolved.map((lookup) => `${lookup.command} (${lookup.found ? "" : lookup.detail})`);
      return {
        outcome: "refused",
        name,
        reason: "agent-cli-unresolved",
        commands: unresolved.map((lookup) => lookup.command),
        message: `could not resolve ${details.join(", ")}; refusing to register ${name} with a PATH that lacks it`,
      };
    }
    const agentDirectories = lookups.flatMap((lookup) => (lookup.found ? [lookup.directory] : []));
    const pathDirectories = uniqueIgnoringCase([servicePathLead(spec, (path) => win32.dirname(path)), ...agentDirectories]);
    let boundary: string | undefined;
    if (spec.run.kind === "every") {
      const reading = await run("interval-read", intervalReadScript(name, launcherPath), name);
      if ("failure" in reading) return failed(name, reading.failure);
      if (reading.answer.status === "seed" && validBoundary(reading.answer.boundary)) boundary = reading.answer.boundary;
      else if (reading.answer.status === "missing" && reading.answer.taskPresent === false) {
        // Task Scheduler drops milliseconds, so the XML and interval seed must start at a whole second.
        boundary = boundaries.get(name) ?? new Date(Math.floor(now().getTime() / 1000) * 1000).toISOString();
      } else return refused(name, "invalid-spec", `interval seed missing or unreadable for ${name}; repair it manually before changing this task`);
      boundaries.set(name, boundary);
    }
    const host = taskHost === undefined ? undefined : { path: windowsTaskHostPath(taskHost.digest, options.launcherDirectory), digest: taskHost.digest, files: taskHost.files };
    if (host !== undefined && host.path.length > MAXIMUM_HOST_PATH_LENGTH) return refused(name, "invalid-spec", `the task host path is over ${String(MAXIMUM_HOST_PATH_LENGTH)} characters; use a shorter launcher directory`);
    return { ...identity, pathDirectories, launcher: renderLauncher(name, spec, pathDirectories, launcherPath, pair),
      xml: windowsTaskXml(name, launcherPath, spec.run, boundary, host?.path), boundary, host, pair };
  }

  const run = (operation: string, body: string, name?: string): Promise<ScriptOutcome> => runScript(runTool, operation, body, undefined, name === undefined ? [] : [name]);

  async function verifyPair(spec: ServiceSpec, name: WindowsTaskName) {
    if (spec.antigravityPaths === undefined) return undefined;
    const result = await run("antigravity-paths", windowsPairPreflight(spec.antigravityPaths), name);
    if ("failure" in result) return result;
    return readWindowsExecutablePair(result.answer) ?? { failure: unreadable("antigravity-paths", result.answer) };
  }

  async function revalidate(task: PreparedTask, spec: ServiceSpec, apply?: ServiceApplyOptions): Promise<string | undefined> {
    try {
      const blocked = await apply?.revalidate?.();
      if (blocked !== undefined) return blocked;
      const pair = await verifyPair(spec, task.name);
      if (pair !== undefined && "failure" in pair) return pair.failure.message;
      if (JSON.stringify(pair) !== JSON.stringify(task.pair)) return "Antigravity paths changed after preparation";
    } catch (error) { return error instanceof Error ? error.message : String(error); }
    return undefined;
  }

  async function awaitReceipt(task: WindowsTaskIdentity & Readonly<{ launcher: string; host: TaskHostIdentity | undefined }>,
    challenge: string | undefined): Promise<StepFailure | undefined> {
    if (challenge === undefined) return undefined;
    const deadline = clock.now() + WINDOWS_TASK_INSPECTION_TIMEOUT_MILLISECONDS;
    const signal = AbortSignal.timeout(WINDOWS_TASK_INSPECTION_TIMEOUT_MILLISECONDS);
    do {
      const inspect = () => run("inspect", inspectScript(task.name, task.launcherPath, false, true), task.name);
      const result = await (runTool === runToolProcess ? withWindowsScriptSignal(signal, inspect) : inspect());
      if (signal.aborted) break;
      if ("failure" in result) return result.failure;
      if (result.answer.status !== "present" || result.answer.launcher !== task.launcher || typeof result.answer.definition !== "string") break;
      const host = windowsTaskHostFile(taskDefinitions(task, result.answer.definition, task.launcher));
      if (host?.path !== task.host?.path) return { step: "verify", message: "Antigravity startup task host differs from the expected host" };
      if (readStartupReceipt(result.answer.startupReceipt)?.challenge === challenge) return undefined;
      if (result.answer.lookupFailed === challenge) {
        const path = result.answer.lookupRejectedPath;
        return { step: "verify", message: typeof path === "string" ? `Antigravity lookup rejected ${path}` : "Antigravity lookup rejected this start" };
      }
      await clock.wait(100, signal);
    } while (clock.now() < deadline && !signal.aborted);
    return { step: "verify", message: "Antigravity startup receipt missing for this attempt" };
  }

  /** Disables the task and reads back that it is; a task already gone is reported as such. */
  async function disable(name: WindowsTaskName, runner = runTool): Promise<Readonly<{ disabled: boolean }> | Readonly<{ failure: StepFailure }>> {
    const outcome = await runScript(runner, "disable", disableScript(name), undefined, [name]);
    if ("failure" in outcome) return { failure: outcome.failure };
    if (outcome.answer.status === "not-registered") return { disabled: false };
    if (outcome.answer.status !== "disabled" || outcome.answer.enabled !== false) return { failure: unreadable("disable", outcome.answer) };
    return { disabled: true };
  }

  // Only a task the failed script registered is disabled and stopped, so it never touches another task.
  async function undoRegistration(task: PreparedTask, answer: Answer | undefined, write: TaskHostWrite | undefined, expected?: readonly ServiceDefinition[]): Promise<string> {
    const flags = [answer?.launcherWritten, answer?.registered, answer?.started];
    if (answer?.status !== "failed" || flags.some((flag) => typeof flag !== "boolean")) {
      return `the register script's state is unknown, so nothing was cleaned up; check Task Scheduler for ${task.name}${write?.created === true ? ` and the task host ${task.host!.path}` : ""}`;
    }
    const notes: string[] = [];
    if (answer.registered === true) {
      const runner = expected === undefined ? runTool : ownedRemovalRunner(runTool, task.name, task.launcherPath, expected, true);
      const disabled = await disable(task.name, runner);
      if ("failure" in disabled) return `disabling what it registered failed (${disabled.failure.message}); ${task.name} is left registered`;
      const stop = await stopTaskJob(runner, task.name);
      if ("failure" in stop) return `stopping what it registered failed (${stop.failure.message}); ${task.name} is left registered and disabled`;
      const graceful = gracefulStopNote(stop);
      if (graceful !== undefined) notes.push(graceful);
    }
    const cleanup = await run("unregister", cleanupScript(task, answer.registered === true, answer.launcherWritten === true, expected), task.name);
    if ("failure" in cleanup) notes.push(`cleanup failed: ${cleanup.failure.message}`);
    else if (cleanup.answer.taskRemains !== false || cleanup.answer.launcherRemains !== false) {
      notes.push(`cleanup left ${JSON.stringify(cleanup.answer)}`);
    }
    const kept = await discardHost(task, write);
    if (kept !== undefined) notes.push(kept);
    return notes.length === 0 ? "nothing was left behind" : notes.join("; ");
  }

  /** Registers the previous definition again; `state` is what to report when that succeeds. */
  async function putBack(task: PreparedTask, previous: PreviousTask, failure: StepFailure, state: PreviousJobState,
    ownership?: string): Promise<ServiceResult> {
    const refusal = await previous.beforeRestore?.(previous.launcher === null ? [] : taskDefinitions(task, previous.xml, previous.launcher));
    if (refusal !== undefined) return failed(task.name, { step: "rollback", message: refusal }, "lost");
    const restore = await run("replace-restore", restoreScript(task, previous, ownership), task.name);
    if ("failure" in restore) {
      return failed(task.name, failure, "lost", `putting the previous task back failed (${restore.failure.message}); ${task.name} may be left disabled`);
    }
    if (restore.answer.status !== "restored" || restore.answer.enabled !== previous.wasEnabled) {
      return failed(task.name, failure, "lost", `the previous task was put back but reads back as ${JSON.stringify(restore.answer)}`);
    }
    if (previous.wasRunning && previous.challenge !== undefined) {
      // The restored action can run a different release's host.
      const problem = previous.host === undefined || previous.launcher === null
        ? { message: "previous packaged task host or launcher missing" }
        : await hostProblem(previous.host) ?? await awaitReceipt({ ...task, launcher: previous.launcher, host: previous.host }, previous.challenge);
      if (problem !== undefined) return failed(task.name, failure, "lost", `previous startup could not be confirmed (${problem.message})`);
    }
    const note = state === "restored" ? "previous task restored" : "the previous definition was put back, but its job did not end cleanly";
    const result = failed(task.name, failure, state, note);
    return previous.wasRunning && state === "restored" ? { ...result, previousStarted: true } : result;
  }

  async function placeHost(task: PreparedTask): Promise<Readonly<{ write: TaskHostWrite | undefined }> | Readonly<{ failure: StepFailure }>> {
    if (task.host === undefined) return { write: undefined };
    try { return { write: await task.host.files.write(task.host.path) }; }
    catch (error) { return { failure: { step: "write-host", message: `could not write the task host ${task.host.path}: ${error instanceof Error ? error.message : String(error)}` } }; }
  }

  // Removes a host file this run wrote, but only when no task names it and nothing holds it; says what stayed.
  async function discardHost(task: PreparedTask, write: TaskHostWrite | undefined): Promise<string | undefined> {
    if (task.host === undefined || write?.created !== true) return undefined;
    const references = await run("host-references", hostReferencesScript(task.host.path), task.name);
    if ("failure" in references || typeof references.answer.count !== "number") return `kept ${task.host.path}: could not tell whether a task uses it`;
    if (references.answer.count > 0) return `kept ${task.host.path}: a task still uses it`;
    return (await task.host.files.remove(task.host.path)) === "removed" ? undefined : `kept ${task.host.path}: it is in use`;
  }

  // Best effort: a cleanup that cannot finish never fails the operation that already succeeded.
  async function reapHosts(keep: string | undefined): Promise<HostCleanup | undefined> {
    if (taskHost === undefined) return undefined;
    const removed: string[] = [];
    const kept: { path: string; reason: string }[] = [];
    try {
      const candidates = await taskHost.files.candidates(options.launcherDirectory, keep);
      if (candidates.length === 0) return undefined;
      const listed = await run("host-references", hostReferencesListScript());
      if ("failure" in listed || !Array.isArray(listed.answer.paths)) return { removed: [], kept: candidates.map((path) => ({ path, reason: "could not tell whether a task uses it" })) };
      const used = new Set((listed.answer.paths as unknown[]).map((entry) => String(entry).toLowerCase()));
      for (const path of candidates) {
        if (used.has(path.toLowerCase())) kept.push({ path, reason: "a task uses it" });
        else if ((await taskHost.files.remove(path)) === "removed") removed.push(path);
        else kept.push({ path, reason: "it is in use" });
      }
      return { removed, kept };
    } catch (error) { return { removed, kept, unfinished: error instanceof Error ? error.message : String(error) }; }
  }

  async function removedResult(name: WindowsTaskName, launcherPath: string): Promise<ServiceResult> {
    const hostCleanup = await reapHosts(undefined);
    return { outcome: "removed", name, definitionPath: launcherPath, ...(hostCleanup === undefined ? {} : { hostCleanup }) };
  }

  async function hostProblem(host: TaskHostIdentity | undefined): Promise<StepFailure | undefined> {
    if (host === undefined) return undefined;
    const health = await hashHostFile(run, host.path, host.digest);
    return health.host === "ok" ? undefined : { step: "verify", message: `the task host ${host.path} reads back ${health.host}` };
  }

  // The new launcher may have started, so it is stopped before the previous task goes back; otherwise two
  // copies of the service could run, and that leaves the previous job lost.
  async function undoReplacement(task: PreparedTask, previous: PreviousTask, failure: StepFailure,
    restartHerdr: boolean, guard?: GuardedReplacement): Promise<ServiceResult> {
    const herdr = herdrStop(task, task.launcher, restartHerdr);
    const runner = guard === undefined ? runTool
      : ownedRemovalRunner(runTool, task.name, task.launcherPath, guard.next, true, guard.prior);
    const disabledNew = herdr === undefined ? await disable(task.name, runner) : undefined;
    const stopNew = disabledNew !== undefined && "failure" in disabledNew ? disabledNew : await stopTaskJob(runner, task.name, false, herdr);
    if ("failure" in stopNew) {
      return failed(task.name, failure, "lost", `the new task's job may still be running (${stopNew.failure.message}), so the previous task was not put back`);
    }
    const graceful = "job" in stopNew ? gracefulStopNote(stopNew) : undefined;
    return putBack(task, previous, graceful === undefined ? failure : { ...failure, message: `${failure.message}; ${graceful}` }, "restored", guard === undefined ? undefined
      : ownedTaskGuard(task.name, task.launcherPath, guard.next, true, guard.prior));
  }

  async function replaceTask(task: PreparedTask, spec: ServiceSpec, previous: PreviousTask, write: TaskHostWrite | undefined,
    beforeStop: Parameters<ServiceManager["replace"]>[1], restartHerdr: boolean, challenge?: string, guard?: GuardedReplacement): Promise<ServiceResult> {
    const runner = guard === undefined ? runTool : ownedRemovalRunner(runTool, task.name, task.launcherPath, guard.prior, true);
    const herdr = herdrStop(task, previous.launcher, restartHerdr);
    if (beforeStop === undefined && herdr === undefined && guard === undefined) {
      const disabled = await disable(task.name);
      if ("failure" in disabled) return putBack(task, previous, disabled.failure, "restored");
    }
    const blocked = await beforeStop?.();
    if (blocked !== undefined) return refused(task.name, "replacement-blocked", blocked);
    // Disable inside the stop call when guarded so nothing awaits between the check and the call.
    const stop = await stopTaskJob(runner, task.name, beforeStop !== undefined || guard !== undefined,
      herdr === undefined ? undefined : { ...herdr, enabledRecovery: herdr.identity?.direct === true && restartHerdr
        ? herdrEnabledRecovery(task, previous) : undefined });
    if ("failure" in stop) {
      if (guard !== undefined) return failed(task.name, stop.failure, "lost");
      if (herdr !== undefined) return refused(task.name, "replacement-blocked", `Herdr not upgraded. ${stop.failure.message}`);
      return putBack(task, previous, stop.failure, stop.failure.step === "disable" ? "restored" : "lost");
    }
    const ownership = guard === undefined ? undefined : ownedTaskGuard(task.name, task.launcherPath, guard.prior, true);
    const install = await run("replace-install", replaceInstallScript(task, spec, challenge, ownership), task.name);
    const problem = "failure" in install ? install.failure
      : registrationProblem(install.answer, "replaced", task) ?? await hostProblem(task.host) ?? await awaitReceipt(task, challenge);
    if (problem !== undefined) return undoReplacement(task, previous, problem, restartHerdr, guard);
    const replaced = registeredResult("replaced", task, runLevelChange(previous.runLevel, readTask(install.answer?.task)?.runLevel ?? ""), write, await reapHosts(task.host?.path));
    return withGracefulStop(replaced, stop);
  }

  async function renderPrepared(task: PreparedTask): Promise<readonly ServiceDefinition[] | StepFailure> {
    const rendered = await run("render", `${windowsTaskXmlPreparation(task.xml)}\n${windowsTaskXmlPolicy}\n$definition = Normalize-CairnTask $xml\nEmit @{ status = 'rendered'; definition = $definition }`);
    if ("failure" in rendered) return rendered.failure;
    if (rendered.answer.status !== "rendered" || typeof rendered.answer.definition !== "string" || rendered.answer.definition === "") {
      return { step: "render", message: "task rendering returned no definition" };
    }
    return taskDefinitions(task, rendered.answer.definition, task.launcher);
  }

  async function guardReplacement(task: PreparedTask, spec: ServiceSpec, apply?: ServiceApplyOptions) {
    const prior = apply?.expectedDefinitions;
    if (prior === undefined) return { refused: "Guarded replacement needs an accepted prior definition" };
    const next = await renderPrepared(task);
    if ("step" in next) return { refused: next.message };
    const ownership = ownedTaskGuard(task.name, task.launcherPath, prior, true);
    const checked = await run("replace-ownership", replaceReadScript(task, ownership), task.name);
    if ("failure" in checked) return { refused: checked.failure.message };
    const previous = readPrevious(checked.answer);
    if (previous?.launcher == null) return { refused: "Accepted prior task could not be read" };
    const blocked = await revalidate(task, spec, apply);
    return blocked === undefined ? { guard: { prior, next }, previous: { ...previous, host: windowsTaskHostFile(prior) } } : { refused: blocked };
  }

  return {
    async render(spec) {
      const task = await prepare(spec);
      if ("outcome" in task) return { status: "refused", name: task.name, message: task.outcome === "refused" || task.outcome === "failed" ? task.message : "task preparation failed" };
      const definitions = await renderPrepared(task);
      if ("step" in definitions) return { status: "refused", name: task.name, message: definitions.message };
      return { status: "rendered", name: task.name, definitions };
    },
    async inspect(target, detail) {
      const identity = windowsTaskIdentity(target, options.launcherDirectory);
      if ("outcome" in identity) return { status: "unreadable", name: identity.name, message: identity.message };
      const { name, launcherPath } = identity;
      const problem = targetProblem(target, platform, "inspect");
      if (problem !== undefined) return { status: "unreadable", name, message: problem };
      const unconfirmed: ServiceInspection = { status: "unreadable", name, message: `${name} inspection timed out; check Task Scheduler` };
      const expected = detail?.antigravity;
      const readStableTask = async (): Promise<ServiceInspection | undefined> => {
        const reading = await run("inspect", inspectScript(name, launcherPath, detail?.processIds === true, taskHost !== undefined, expected), name);
        if ("failure" in reading) return { status: "unreadable", name, message: reading.failure.message };
        const answer = reading.answer;
        if (answer.status === "absent") {
          // A task can disappear from Scheduler while its named job still holds processes.
          if (!Number.isSafeInteger(answer.jobActive) || Number(answer.jobActive) < 0) return { status: "unreadable", name, message: "absent task inspection did not confirm its job stopped" };
          if (answer.jobActive !== 0) return { status: "unreadable", name, message: `scheduled task is absent but its job holds ${String(answer.jobActive)} running processes` };
          return { status: "absent", name };
        }
        if (answer.status !== "present" || typeof answer.definition !== "string" || answer.definition === "" || typeof answer.launcher !== "string" || answer.launcher === "" || typeof answer.enabled !== "boolean" || typeof answer.running !== "boolean" || typeof answer.jobActive !== "number" || !Number.isSafeInteger(answer.jobActive) || answer.jobActive < 0) return { status: "unreadable", name, message: "task inspection returned incomplete state" };
        // Scheduler can report Running before the launcher creates its job.
        if (answer.running && answer.jobActive === 0) return undefined;
        const definitions = taskDefinitions({ name, launcherPath }, answer.definition, answer.launcher);
        const assetHealth = await readHostHealth(run, definitions);
        const running = answer.enabled && answer.running && answer.jobActive > 0;
        // A disabled task's job can still hold processes that a stop would end.
        const liveJob = !running && answer.jobActive > 0 ? { jobHoldsProcesses: true as const } : {};
        const processIds = detail?.processIds === true && Array.isArray(answer.jobPids) && answer.jobPids.length === answer.jobActive
          && answer.jobPids.every((pid): pid is number => typeof pid === "number" && Number.isSafeInteger(pid) && pid > 0)
          ? answer.jobPids : undefined;
        return { status: "present", name, definitions, loaded: answer.enabled, running, ...liveJob,
          ...(processIds === undefined ? {} : { processIds }), ...(assetHealth === undefined ? {} : { assetHealth }),
          ...inspectStartup(answer.launcher, answer, running && assetHealth?.host === "ok") };
      };
      const initial = await readStableTask();
      if (initial !== undefined) return initial;
      const deadline = clock.now() + WINDOWS_TASK_INSPECTION_TIMEOUT_MILLISECONDS;
      const abort = new AbortController();
      const expired = Promise.withResolvers<ServiceInspection>();
      const cancel = clock.schedule(() => { abort.abort(); expired.resolve(unconfirmed); }, WINDOWS_TASK_INSPECTION_TIMEOUT_MILLISECONDS);
      const poll = async (): Promise<ServiceInspection> => {
        while (!abort.signal.aborted) {
          const remaining = deadline - clock.now();
          if (remaining <= 0) return unconfirmed;
          await clock.wait(Math.min(100, remaining), abort.signal);
          if (abort.signal.aborted) return unconfirmed;
          const inspected = await readStableTask();
          if (abort.signal.aborted || clock.now() > deadline) return unconfirmed;
          if (inspected !== undefined) return inspected;
        }
        return unconfirmed;
      };
      try { return await Promise.race([poll(), expired.promise]); }
      finally { abort.abort(); cancel(); }
    },
    async register(spec, apply) {
      if (apply !== undefined && taskHost === undefined) return antigravityUnsupported(spec);
      const challenge = attemptChallenge(spec, apply);
      if (challenge === false) return refused(serviceName(spec.target), "replacement-blocked", "Guarded Antigravity apply needs an attempt challenge");
      const task = await prepare(spec);
      if ("outcome" in task) return task;
      let expected: readonly ServiceDefinition[] | undefined;
      if (challenge !== undefined || apply !== undefined) {
        if ((apply?.expectedDefinitions?.length ?? 0) !== 0) return refused(task.name, "replacement-blocked", "Guarded registration requires an absent definition");
        const definitions = await renderPrepared(task);
        if ("step" in definitions) return failed(task.name, definitions);
        expected = definitions;
        const blocked = await revalidate(task, spec, apply);
        if (blocked !== undefined) return refused(task.name, "replacement-blocked", blocked);
      }
      const placed = await placeHost(task);
      if ("failure" in placed) return failed(task.name, placed.failure);
      const outcome = await run("register", registerScript(task, spec, challenge, expected !== undefined), task.name);
      if ("failure" in outcome) return failed(task.name, outcome.failure, undefined, await undoRegistration(task, outcome.answer, placed.write, expected));
      if (outcome.answer.status === "exists") {
        const kept = await discardHost(task, placed.write);
        return refused(task.name, "already-registered", `${task.name} is already a scheduled task; use replace${kept === undefined ? "" : `; ${kept}`}`);
      }
      const problem = registrationProblem(outcome.answer, "registered", task) ?? await hostProblem(task.host) ?? await awaitReceipt(task, challenge);
      if (problem !== undefined) {
        const registeredNow = { status: "failed", launcherWritten: true, registered: true, started: true };
        return failed(task.name, problem, undefined, await undoRegistration(task, registeredNow, placed.write, expected));
      }
      return registeredResult("registered", task, undefined, placed.write, await reapHosts(task.host?.path));
    },

    async replace(spec, beforeStop, apply, beforeRestore, restartHerdr = false) {
      if (apply !== undefined && taskHost === undefined) return antigravityUnsupported(spec);
      const challenge = attemptChallenge(spec, apply);
      if (challenge === false) return refused(serviceName(spec.target), "replacement-blocked", "Guarded Antigravity apply needs an attempt challenge");
      const task = await prepare(spec);
      if ("outcome" in task) return task;
      const read = await run("replace-read", replaceReadScript(task), task.name);
      if ("failure" in read) return failed(task.name, read.failure, "untouched");
      if (read.answer.status === "not-registered") {
        return refused(task.name, "not-registered", `${task.name} is not a scheduled task; use register`);
      }
      const previous = readPrevious(read.answer);
      if (previous === undefined) return failed(task.name, unreadable("replace-read", read.answer), "untouched");
      let guard: GuardedReplacement | undefined;
      let previousOwned = previous;
      if (challenge !== undefined || apply !== undefined || previous.launcher?.includes(WINDOWS_PAIR_MARKER)) {
        const checked = await guardReplacement(task, spec, apply);
        if (checked.refused !== undefined) return refused(task.name, "replacement-blocked", checked.refused);
        previousOwned = checked.previous;
        guard = checked.guard;
      }
      const placed = await placeHost(task);
      if ("failure" in placed) return failed(task.name, placed.failure, "untouched");
      const result = await replaceTask(task, spec, { ...previousOwned, beforeRestore }, placed.write, beforeStop, restartHerdr, challenge, guard);
      if ((result.outcome === "refused" && result.reason === "replacement-blocked")
        || (result.outcome === "failed" && (result.previousJob === "restored" || result.previousJob === "untouched"))) {
        const kept = await discardHost(task, placed.write);
        if (kept !== undefined) return { ...result, message: `${result.message}; ${kept}` };
      }
      return result;
    },

    async stop(target: ServiceTarget, expected: readonly ServiceDefinition[]) {
      const identity = windowsTaskIdentity(target, options.launcherDirectory);
      if ("outcome" in identity) return identity;
      const { name, launcherPath } = identity;
      const unsupported = targetProblem(target, platform, "stop");
      if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
      const runner = ownedRemovalRunner(runTool, name, launcherPath, expected);
      const disabled = await disable(name, runner);
      if ("failure" in disabled) return failed(name, disabled.failure);
      const stopped = await stopTaskJob(runner, name);
      if ("failure" in stopped) return failed(name, stopped.failure);
      const graceful = gracefulStopNote(stopped);
      return { outcome: "stopped", name, ...(graceful === undefined ? {} : { gracefulStop: graceful }) };
    },

    async start(target: ServiceTarget, expected: readonly ServiceDefinition[]) {
      const identity = windowsTaskIdentity(target, options.launcherDirectory);
      if ("outcome" in identity) return identity;
      const { name, launcherPath } = identity;
      const unsupported = targetProblem(target, platform, "start");
      if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
      const started = await run("start", startScript(name, launcherPath, expected), name);
      if ("failure" in started) return failed(name, started.failure);
      const answer = started.answer;
      if (answer.status === "not-registered") return refused(name, "not-registered", `${name} is not a scheduled task; use register`);
      if (answer.status === "job-holds") {
        return { outcome: "refused", name, reason: "job-holds-processes", message: `${name} is not running but its job holds ${String(answer.jobActive)} processes; nothing was started` };
      }
      if (answer.status === "running") return { outcome: "started", name, definitionPath: launcherPath, alreadyRunning: true };
      if (answer.status !== "started") return failed(name, unreadable("start", answer));
      return { outcome: "started", name, definitionPath: launcherPath };
    },

    async remove(target: ServiceTarget, expected?: readonly ServiceDefinition[]) {
      const identity = windowsTaskIdentity(target, options.launcherDirectory);
      if ("outcome" in identity) return identity;
      const { name, launcherPath } = identity;
      const unsupported = targetProblem(target, platform, "remove");
      if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
      const runner = expected === undefined ? runTool : ownedRemovalRunner(runTool, name, launcherPath, expected);
      const check = await run("remove-check", presenceScript(name), name);
      if ("failure" in check) return failed(name, check.failure);
      if (check.answer.status === "not-registered") {
        return refused(name, "not-registered", `${name} is not a scheduled task, so there is nothing to remove`);
      }
      if (check.answer.status !== "present") return failed(name, unreadable("remove-check", check.answer));
      const disabled = await disable(name, runner);
      if ("failure" in disabled) return failed(name, disabled.failure);
      const stop = await stopTaskJob(runner, name);
      if ("failure" in stop) return failed(name, stop.failure, undefined, expected !== undefined && stop.failure.step === "ownership"
        ? `${name} ownership is unverified; no further changes made` : `${name} is left disabled, so no trigger starts it`);
      const outcome = await runScript(runner, "remove", removeScript(name, launcherPath, expected !== undefined), undefined, [name]);
      if ("failure" in outcome) return failed(name, outcome.failure);
      const { status, taskRemains, launcherRemains, jobActive } = outcome.answer;
      if (status !== "removed" || typeof jobActive !== "number") return failed(name, unreadable("remove", outcome.answer));
      if (taskRemains !== false || launcherRemains !== false || jobActive !== 0) {
        const left = [
          taskRemains === false ? undefined : "the scheduled task",
          launcherRemains === false ? undefined : `the launcher ${launcherPath}`,
          jobActive === 0 ? undefined : `${String(jobActive)} running processes in the task's job`,
        ].filter((item) => item !== undefined);
        return failed(name, { step: "verify", message: `after removal Task Scheduler still shows ${left.join(" and ")}` });
      }
      return withGracefulStop(await removedResult(name, launcherPath), stop);
    },

    // The move lock is what makes sure that the job is ours.
    async removeSelf(target: ServiceTarget) {
      const identity = windowsTaskIdentity(target, options.launcherDirectory);
      if ("outcome" in identity) return identity;
      const { name, launcherPath } = identity;
      const unsupported = targetProblem(target, platform, "remove");
      if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
      const intervalPath = `${launcherPath}.interval`;
      const outcome = await run("remove-self", removeSelfScript(name, launcherPath, intervalPath), name);
      if ("failure" in outcome) {
        const partial = outcome.answer === undefined ? undefined : formatRemoveSelfIncomplete(name, launcherPath, intervalPath, outcome.answer, outcome.failure.message);
        return failed(name, partial === undefined ? outcome.failure : { step: outcome.failure.step, message: partial });
      }
      const { status, step, taskRemains, launcherRemains, intervalRemains } = outcome.answer;
      if (status === "not-registered") {
        return refused(name, "not-registered", `${name} is not a scheduled task, so there is nothing to remove`);
      }
      if (status === "removed" && taskRemains === false && launcherRemains === false && intervalRemains === false) {
        return removedResult(name, launcherPath);
      }
      const partial = formatRemoveSelfIncomplete(name, launcherPath, intervalPath, outcome.answer);
      if (partial === undefined) return failed(name, unreadable("remove-self", outcome.answer));
      return failed(name, { step: typeof step === "string" && step !== "" ? step : "verify", message: partial });
    },
  };
}

/**
 * Lists every scheduled task, in any folder, whose name starts with `namePrefix` (case-insensitive,
 * as Task Scheduler compares names) and fails naming each one whose time limit is not PT0S.
 */
export async function checkWindowsTaskTimeLimits(
  namePrefix: string,
  options: Readonly<{ runTool?: ToolRunner }> = {},
): Promise<TimeLimitPreflight> {
  if (typeof parseWindowsTaskName(namePrefix) !== "string") {
    return { outcome: "unreadable", namePrefix, message: `"${namePrefix}" is not a plain task-name prefix` };
  }
  const outcome = await runScript(options.runTool ?? runToolProcess, "preflight", preflightScript(namePrefix));
  if ("failure" in outcome) {
    return { outcome: "unreadable", namePrefix, message: `could not list scheduled tasks: ${outcome.failure.message}` };
  }
  const tasks = Array.isArray(outcome.answer.tasks) ? outcome.answer.tasks.map(readTask) : undefined;
  if (outcome.answer.status !== "listed" || tasks === undefined || tasks.some((task) => task === undefined)) {
    return { outcome: "unreadable", namePrefix, message: `the task listing did not parse: ${JSON.stringify(outcome.answer)}` };
  }
  const readings = tasks.filter((task) => task !== undefined);
  if (readings.length === 0) {
    return { outcome: "no-matching-tasks", namePrefix, message: `no scheduled task name starts with "${namePrefix}"` };
  }
  const offences = readings.flatMap(timeLimitOffences);
  if (offences.length === 0) return { outcome: "passed", namePrefix, tasks: readings };
  const named = offences.map((offence) => `${offence.taskPath}${offence.name} (${offence.limit})`);
  return {
    outcome: "failed",
    namePrefix,
    offences,
    message: `these Cairn scheduled tasks carry a time limit other than ${WINDOWS_TASK_TIME_LIMIT}: ${named.join(", ")}`,
  };
}

// Windows compares paths without case, so C:\Windows\System32 and C:\WINDOWS\system32 are one entry.
function uniqueIgnoringCase(directories: readonly string[]): string[] {
  const seen = new Set<string>();
  return directories.filter((directory) => {
    const key = directory.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function antigravityUnsupported(spec: ServiceSpec): ServiceResult {
  return refused(serviceName(spec.target), "unsupported-target", "Antigravity and guarded apply are unavailable for Windows tasks");
}

function attemptChallenge(spec: ServiceSpec, apply: ServiceApplyOptions | undefined): string | false | undefined {
  if (spec.antigravityPaths === undefined) return undefined;
  if (apply === undefined) return randomUUID();
  const challenge = apply.attemptChallenge;
  return typeof challenge === "string" && challenge.length > 0 && challenge.length <= 256 && validStartupText(challenge) ? challenge : false;
}

type TaskHostIdentity = NonNullable<ReturnType<typeof windowsTaskHostFile>>;
type TaskHostPlan = TaskHostIdentity & Readonly<{ files: TaskHostFiles }>;
type PreparedTask = WindowsTaskIdentity & Readonly<{ pathDirectories: readonly string[]; launcher: string; xml: string; boundary: string | undefined; host: TaskHostPlan | undefined; pair: WindowsExecutablePair | undefined }>;

function resolveTaskHost(options: WindowsTaskServiceOptions, platform: NodeJS.Platform): Readonly<{ digest: string; files: TaskHostFiles }> | undefined {
  if (options.taskHost !== undefined) return options.taskHost ?? undefined;
  // Custom machine doubles cannot activate the packaged host; the policy-backed runner still can.
  if ((options.runTool !== undefined && options.runTool !== runToolProcess) || platform !== "win32" || process.platform !== "win32" || process.arch !== "x64") return undefined;
  return packagedTaskHost();
}

/** The host program shipped in this package, written from its verified bytes. */
export function packagedTaskHost(): Readonly<{ digest: string; files: TaskHostFiles }> {
  const digest = WINDOWS_TASK_HOST_METADATA.sha256;
  return { digest, files: taskHostFiles(digest, async () => (await windowsTaskHostAsset()).bytes) };
}

const DISABLED_LINE = `Task/Settings/Enabled=${Buffer.from("false", "utf8").toString("base64")}`;
const ENABLED_LINE = `Task/Settings/Enabled=${Buffer.from("true", "utf8").toString("base64")}`;

/**
 * Disabling a task, as stopping it does, changes only its normalized `Task/Settings/Enabled` line.
 * This reads such a task back as the enabled definition it was registered as, so a stopped task can
 * still be matched to its record; a definition with any other difference is returned unchanged.
 */
export function enabledTaskDefinitions(definitions: readonly ServiceDefinition[]): readonly ServiceDefinition[] {
  return definitions.map((definition) => {
    if (!definition.path.startsWith("windows-task:\\")) return definition;
    const lines = definition.text.split("\n");
    if (lines.filter((line) => line === DISABLED_LINE).length !== 1) return definition;
    return { path: definition.path, text: lines.map((line) => line === DISABLED_LINE ? ENABLED_LINE : line).join("\n") };
  });
}

function taskDefinitions(task: Pick<PreparedTask, "name" | "launcherPath">, definition: string, launcher: string) {
  return [{ path: `windows-task:\\${task.name}`, text: definition }, { path: task.launcherPath, text: launcher }];
}

function validBoundary(value: unknown): value is string {
  return typeof value === "string" && Number.isFinite(Date.parse(value)) && Date.parse(value) % 1000 === 0 && new Date(value).toISOString() === value;
}

function intervalReadScript(name: WindowsTaskName, launcherPath: string): string {
  return `try {
  $step = 'read-interval-seed'
  try { $boundary = [IO.File]::ReadAllText(${quote(`${launcherPath}.interval`)}) }
  catch [IO.FileNotFoundException] { Emit @{ status = 'missing'; taskPresent = ($null -ne (Find-Task ${quote(name)})) }; exit 0 }
  catch [IO.DirectoryNotFoundException] { Emit @{ status = 'missing'; taskPresent = ($null -ne (Find-Task ${quote(name)})) }; exit 0 }
  Emit @{ status = 'seed'; boundary = $boundary }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 }`;
}

function inspectStartup(launcher: string, answer: Answer, trusted: boolean) {
  if (!launcher.includes(WINDOWS_PAIR_MARKER)) return {};
  const startupReceipt = trusted ? readStartupReceipt(answer.startupReceipt) : undefined;
  return startupReceipt === undefined ? { antigravityReady: false } : { antigravityReady: answer.antigravityMatches === true, startupReceipt };
}

function inspectScript(name: WindowsTaskName, launcherPath: string, processIds: boolean, startup = false,
  expected?: ServiceInspectionOptions["antigravity"]): string {
  const proof = startup ? windowsStartupRead(name, launcherPath, expected) : undefined;
  return `try {
  $task = Find-Task ${quote(name)}
  if ($null -eq $task) {
    ${jobReadBackLines(name)}
    Emit @{ status = 'absent'; jobActive = $jobActive }; exit 0
  }
  if ($task.TaskPath -cne '\\' -or ![String]::Equals($task.TaskName, ${quote(name)}, [StringComparison]::OrdinalIgnoreCase)) { throw 'task root or name mismatch' }
  ${windowsTaskXmlPolicy}
  $step = 'inspect-xml'; $definition = Normalize-CairnTask ([string](Export-ScheduledTask -TaskPath '\\' -TaskName ${quote(name)}))
  $step = 'inspect-launcher'; $launcher = [IO.File]::ReadAllText(${quote(launcherPath)})
  ${proof === undefined ? "" : proof.evidence + "\n  "}${jobReadBackLines(name, processIds, proof?.member)}
  Emit @{ status = 'present'; definition = $definition; launcher = $launcher; enabled = [bool]$task.Settings.Enabled; running = (([string]$task.State) -eq 'Running'); jobActive = $jobActive${processIds ? "; jobPids = $jobPids" : ""}${startup ? "; startupReceipt = $startupReceipt; antigravityMatches = $antigravityMatches; lookupFailed = $lookupFailed; lookupRejectedPath = $lookupRejectedPath" : ""} }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 }`;
}

// A bad host file never makes the task unreadable; ownership and health are judged apart.
async function readHostHealth(run: (operation: string, body: string) => Promise<ScriptOutcome>, definitions: readonly ServiceDefinition[]): Promise<AssetHealth | undefined> {
  const host = windowsTaskHostFile(definitions);
  return host === undefined ? undefined : hashHostFile(run, host.path, host.digest);
}

async function hashHostFile(run: (operation: string, body: string) => Promise<ScriptOutcome>, path: string, digest: string): Promise<AssetHealth> {
  const outcome = await run("host-health", hostHealthScript(path));
  if ("failure" in outcome) return { host: "unreadable", path };
  if (outcome.answer.status === "missing") return { host: "missing", path };
  if (outcome.answer.status !== "hashed" || typeof outcome.answer.digest !== "string") return { host: "unreadable", path };
  return outcome.answer.digest === digest ? { host: "ok" } : { host: "altered", path };
}

// Every host file path a registered task starts, so cleanup deletes only files no task names.
function hostReferencesListScript(): string {
  return `${ASCII_EMIT}try {
  $step = 'list-tasks'
  $paths = @(Get-ScheduledTask -ErrorAction Stop | ForEach-Object { $_.Actions } | ForEach-Object { [string]$_.Execute } | Where-Object { $_ -match 'cairn-task-host-[0-9a-f]{64}\\.exe$' })
  Emit @{ status = 'listed'; paths = $paths }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 }`;
}

// Counts the tasks whose action starts this host file, so a file one of them uses is never deleted.
function hostReferencesScript(hostPath: string): string {
  return `${ASCII_EMIT}try {
  $step = 'list-tasks'
  $count = @(Get-ScheduledTask -ErrorAction Stop | ForEach-Object { $_.Actions } | Where-Object { [String]::Equals([string]$_.Execute, ${quote(hostPath)}, [StringComparison]::OrdinalIgnoreCase) }).Count
  Emit @{ status = 'counted'; count = $count }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 }`;
}

// Open with delete sharing so hashing never fights a running instance of the same file.
function hostHealthScript(hostPath: string): string {
  return `try {
  $step = 'hash-host'
  try { $stream = [IO.File]::Open(${quote(hostPath)}, [IO.FileMode]::Open, [IO.FileAccess]::Read, [IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete) }
  catch [IO.FileNotFoundException] { Emit @{ status = 'missing' }; exit 0 }
  catch [IO.DirectoryNotFoundException] { Emit @{ status = 'missing' }; exit 0 }
  try { $digest = ([BitConverter]::ToString([Security.Cryptography.SHA256]::Create().ComputeHash($stream))).Replace('-', '').ToLowerInvariant() } finally { $stream.Dispose() }
  Emit @{ status = 'hashed'; digest = $digest }
} catch { Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }; exit 1 }`;
}

function timeLimitOffences(task: ScheduledTaskReading): TimeLimitOffence[] {
  const settings = task.timeLimit === WINDOWS_TASK_TIME_LIMIT
    ? []
    : [{ name: task.name, taskPath: task.taskPath, limit: task.timeLimit === "" ? "unset, so Task Scheduler's PT72H default" : task.timeLimit }];
  const triggers = task.triggerLimits
    .filter((limit) => limit !== "" && limit !== WINDOWS_TASK_TIME_LIMIT)
    .map((limit) => ({ name: task.name, taskPath: task.taskPath, limit: `trigger limit ${limit}` }));
  return [...settings, ...triggers];
}

// A host task must read back as exactly the host and its quoted launcher; a previous-form task keeps the launcher check.
function actionProblem(actions: readonly string[], task: PreparedTask): string | undefined {
  if (task.host === undefined) return actions.some((action) => action.includes(task.launcherPath)) ? undefined : `no action runs ${task.launcherPath}`;
  const wanted = `${task.host.path} "${task.launcherPath}"`;
  return actions.length === 1 && actions[0]!.toLowerCase() === wanted.toLowerCase() ? undefined : `the action is not exactly ${wanted}`;
}

// Checks Task Scheduler's own read-back, so a registration that silently kept a default fails.
function registrationProblem(
  answer: Answer,
  expected: "registered" | "replaced",
  task: PreparedTask,
): Readonly<{ step: string; message: string }> | undefined {
  const reading = readTask(answer.task);
  if (answer.status !== expected || reading === undefined) return unreadable(expected, answer);
  const problems = [
    ...timeLimitOffences(reading).map((offence) => `time limit is ${offence.limit}, not ${WINDOWS_TASK_TIME_LIMIT}`),
    reading.restartCount > 0 ? undefined : "restart on failure is off",
    answer.enabled === true ? undefined : "the task is not enabled",
    actionProblem(reading.actions, task),
  ].filter((problem) => problem !== undefined);
  if (problems.length === 0) return undefined;
  return { step: "verify", message: `Task Scheduler read ${task.name} back wrong: ${problems.join("; ")}` };
}

/** Adds the stop's graceful note to a replaced or removed result, when the stop needed the hard path. */
function withGracefulStop(result: ServiceResult, stop: JobStop): ServiceResult {
  const graceful = gracefulStopNote(stop);
  return graceful === undefined || (result.outcome !== "replaced" && result.outcome !== "removed") ? result : { ...result, gracefulStop: graceful };
}

function registeredResult(
  outcome: "registered" | "replaced",
  task: PreparedTask,
  change?: Readonly<{ from: string; to: string }>,
  write?: TaskHostWrite,
  hostCleanup?: HostCleanup,
): ServiceResult {
  const result = { outcome, name: task.name, definitionPath: task.launcherPath, path: task.pathDirectories.join(";"),
    ...(write?.alteredAside === undefined ? {} : { hostAlteredAside: write.alteredAside }),
    ...(hostCleanup === undefined ? {} : { hostCleanup }) };
  return change === undefined ? result : { ...result, runLevelChange: change };
}

// A run level that could not be read on either side is not reported as a change.
function runLevelChange(from: string, to: string): Readonly<{ from: string; to: string }> | undefined {
  return from !== "" && to !== "" && from !== to ? { from, to } : undefined;
}

function readTask(value: unknown): ScheduledTaskReading | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const task = value as Record<string, unknown>;
  const strings = ["name", "taskPath", "state", "timeLimit", "restartInterval"] as const;
  if (strings.some((key) => typeof task[key] !== "string")) return undefined;
  if (typeof task.restartCount !== "number") return undefined;
  const isStringList = (list: unknown): list is string[] =>
    Array.isArray(list) && list.every((item) => typeof item === "string");
  if (!isStringList(task.triggerLimits) || !isStringList(task.actions)) return undefined;
  return {
    name: task.name as string,
    taskPath: task.taskPath as string,
    state: task.state as string,
    timeLimit: task.timeLimit as string,
    restartCount: task.restartCount,
    restartInterval: task.restartInterval as string,
    runLevel: typeof task.runLevel === "string" ? task.runLevel : "",
    triggerLimits: task.triggerLimits,
    actions: task.actions,
  };
}

function unreadable(step: string, answer: unknown): Readonly<{ step: string; message: string }> {
  return { step, message: `Task Scheduler's answer did not parse: ${JSON.stringify(answer)}` };
}

function targetProblem(target: ServiceTarget, platform: NodeJS.Platform, verb: string): string | undefined {
  if (target.kind !== "windows-task") return `the Windows task module cannot ${verb} a ${target.kind} target (CAI-2224)`;
  if (platform !== "win32") return `scheduled tasks can only be managed on Windows, not ${platform}`;
  return undefined;
}

function validate(spec: ServiceSpec, platform: NodeJS.Platform, launcherDirectory: string, identity: WindowsTaskIdentity): ServiceResult | undefined {
  const { name } = identity;
  const unsupported = targetProblem(spec.target, platform, "register");
  if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
  const allowedKeys: readonly string[] = [...SERVICE_ENVIRONMENT_KEYS, "USERPROFILE", ...(isHerdrTask(name) ? [HERDR_SOCKET_VARIABLE] : [])];
  const problems = [
    isWindowsDrivePath(launcherDirectory) ? undefined : "the launcher directory must be an absolute Windows path",
    isWindowsDrivePath(spec.program) ? undefined : "program must be an absolute Windows path",
    pathLeadProblem(spec, { dirname: (path) => win32.dirname(path), isAbsolute: isWindowsDrivePath }, ";"),
    isWindowsDrivePath(spec.workingDirectory) ? undefined : "workingDirectory must be an absolute Windows path",
    spec.logPath === undefined || isWindowsDrivePath(spec.logPath) ? undefined : "logPath must be an absolute Windows path",
    // The launcher compares the link and its folder as written, so only one spelling of the path may be accepted.
    spec.releaseLink === undefined || isWindowsDrivePath(spec.releaseLink) && validStartupText(spec.releaseLink)
      && win32.normalize(spec.releaseLink) === spec.releaseLink && !spec.releaseLink.endsWith("\\")
      ? undefined : "releaseLink must be a normalized absolute Windows path",
    ...spec.arguments.map(nativeArgumentProblem),
    "PATH" in spec.environment ? "environment must not set PATH; it is built from agentCommands" : undefined,
    windowsHomeProblem(spec.environment),
    ...Object.keys(spec.environment)
      .filter((key) => key !== "PATH" && !allowedKeys.includes(key))
      .map((key) => `environment key "${key}" is not one a service may persist (${allowedKeys.join(", ")})`),
    spec.run.kind === "always" &&
    spec.run.restartThrottleSeconds !== undefined &&
    !(Number.isSafeInteger(spec.run.restartThrottleSeconds) && spec.run.restartThrottleSeconds > 0)
      ? "run.restartThrottleSeconds must be a positive whole number"
      : undefined,
    spec.run.kind === "every" &&
    !(Number.isSafeInteger(spec.run.intervalSeconds) && spec.run.intervalSeconds >= MINIMUM_REPETITION_SECONDS)
      ? `run.intervalSeconds must be a whole number of at least ${String(MINIMUM_REPETITION_SECONDS)} (Task Scheduler's shortest repetition)`
      : undefined,
  ].filter((problem) => problem !== undefined);
  return problems.length === 0 ? undefined : refused(name, "invalid-spec", problems.join("; "));
}

function windowsHomeProblem(environment: Readonly<Record<string, string>>): string | undefined {
  const home = environment.HOME;
  const profile = environment.USERPROFILE;
  for (const value of [home, profile]) {
    if (value !== undefined && (value.trim() === "" || value.includes("\0")
      || !(isWindowsDrivePath(win32.normalize(value)) || /^\\\\[^\\]+\\[^\\]+(?:\\|$)/u.test(win32.normalize(value))))) {
      return "HOME_INVALID: HOME and USERPROFILE must name absolute Windows directories";
    }
  }
  if (home !== undefined && profile !== undefined && win32.normalize(home) !== win32.normalize(profile)) {
    return "HOME_USERPROFILE_MISMATCH: HOME and USERPROFILE must identify the same directory";
  }
  return undefined;
}


/**
 * With a throttle, a run that lasted that long restarts at once and a shorter one waits out only the
 * rest of it; without one, a fixed pause keeps an instant failure from looping.
 */
function restartPause(name: WindowsTaskName, throttleSeconds: number | undefined, note: (text: string) => string): string[] {
  if (throttleSeconds === undefined) {
    const pause = String(WINDOWS_SERVICE_RESTART_PAUSE_SECONDS);
    return [note(`"cairn: ${name} exited $exitCode; restarting in ${pause} s"`), `  Start-Sleep -Seconds ${pause}`];
  }
  return [
    `  $wait = ${String(throttleSeconds)} - ([DateTime]::UtcNow - $runStarted).TotalSeconds`,
    "  if ($wait -gt 0) {",
    note(`"cairn: ${name} exited $exitCode; restarting in $([math]::Ceiling($wait)) s"`),
    "    Start-Sleep -Milliseconds ([int][math]::Ceiling($wait * 1000))",
    "  } else {",
    note(`"cairn: ${name} exited $exitCode; restarting now"`),
    "  }",
  ];
}

function launcherProgramLines(program: string, argumentList: readonly string[]): [string, string] {
  return [`$program = ${quote(program)}`, launcherArgumentsLine(argumentList)];
}

export { launcherArgumentsLine } from "./recorded-arguments.ts";

/**
 * The launcher text names `program` with exactly `argumentList`, as this module renders them. The
 * program line compares ordinally without regard to case, as Windows compares paths; the arguments line is exact.
 */
export function launcherRunsProgram(launcherText: string, program: string, argumentList: readonly string[]): boolean {
  if (program === "") return false;
  const [programLine, argumentsLine] = launcherProgramLines(program, argumentList);
  const lines = launcherText.split("\r\n");
  return lines.some((line) => samePathOrdinalIgnoreCase(line, programLine)) && lines.includes(argumentsLine);
}

function renderLauncher(name: WindowsTaskName, spec: ServiceSpec, pathDirectories: readonly string[], launcherPath: string, pair: WindowsExecutablePair | undefined): string {
  const runArguments = spec.releaseLink === undefined ? "@programArguments" : "@runArguments";
  const invoke = spec.logPath === undefined
    ? `  & $program ${runArguments} *> $null`
    : `  & $program ${runArguments} 2>&1 | ForEach-Object { $serviceLog.Write("$_") }`;
  const note = (text: string): string => {
    if (spec.logPath === undefined) return "";
    return `  if ($null -eq $serviceLog) { [Console]::Error.WriteLine(${text}) } else { $serviceLog.Write(${text}) }`;
  };
  const paired = pair === undefined ? undefined : windowsPairedLauncher(name, launcherPath, spec, pathDirectories, pair);
  const runOnce = paired?.spawn.map(line => `  ${line}`) ?? ["  $global:LASTEXITCODE = -1", invoke, "  $exitCode = $LASTEXITCODE"];
  const body = spec.run.kind === "always"
    ? ["while ($true) {", "  $runStarted = [DateTime]::UtcNow", ...runOnce, ...restartPause(name, spec.run.restartThrottleSeconds, note), "}"]
    : [...runOnce.map((line) => line.trimStart()), "exit $exitCode"];
  return [
    `# Launcher for the scheduled task ${name}, written by @cairn/host-service. Replace rewrites it.`,
    "$ErrorActionPreference = 'Continue'",
    "[Console]::OutputEncoding = [Text.Encoding]::UTF8",
    ...launcherJobLines(name, note, spec.logPath === undefined ? [] : windowsServiceLogLines(spec.logPath)),
    ...(paired?.setup ?? [`$env:PATH = ${quote(`${pathDirectories.join(";")};`)} + $env:PATH`]),
    ...Object.entries(spec.environment).filter(([key]) => key !== "HOME" && key !== "USERPROFILE")
      .map(([key, value]) => `$env:${key} = ${quote(value)}`),
    // A User-level HERDR_SOCKET_PATH (CAI-5773) reaches every task; a server planned without one must not inherit it.
    ...(isHerdrTask(name) && spec.environment[HERDR_SOCKET_VARIABLE] === undefined ? [`$env:${HERDR_SOCKET_VARIABLE} = $null`] : []),
    ...windowsHomeLines(spec.environment),
    `Set-Location -LiteralPath ${quote(spec.workingDirectory)}${paired === undefined ? "" : " -ErrorAction Stop"}`,
    ...launcherProgramLines(spec.program, spec.arguments),
    ...(spec.releaseLink === undefined ? [] : releaseLinkLines(name, spec.releaseLink, note)),
    ...body.filter((line) => line !== ""),
    "",
  ].join("\r\n");
}

function windowsHomeLines(environment: Readonly<Record<string, string>>): string[] {
  const home = environment.HOME ?? environment.USERPROFILE;
  if (home === undefined) return [];
  const canonical = win32.normalize(home);
  return [`$env:HOME = ${quote(canonical)}`, `$env:USERPROFILE = ${quote(canonical)}`];
}


// Creates a FileSecurity owned by this user so launchers written from an elevated window still pass strict ownership checks.
function ownerFileSecurityLines(): string {
  return `$ownerUser = [Security.Principal.WindowsIdentity]::GetCurrent().User
  $launcherSecurity = [Security.AccessControl.FileSecurity]::new()
  $launcherSecurity.SetOwner($ownerUser)
  $launcherSecurity.SetAccessRuleProtection($true, $false)
  $launcherSecurity.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($ownerUser, 'FullControl', 'Allow'))`;
}

function writeOwnedLauncherLines(textExpression: string, createNew: boolean, includeSecurity = false): string {
  const prefix = includeSecurity ? `${ownerFileSecurityLines()}\n  ` : "";
  const mode = createNew ? "CreateNew" : "Create";
  const applyOwner = createNew ? "" : "$stream.SetAccessControl($launcherSecurity)\n    ";
  return `${prefix}$stream = [IO.FileStream]::new($launcherPath, [IO.FileMode]::${mode}, [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $launcherSecurity)
  try {
    ${applyOwner}$writer = [IO.StreamWriter]::new($stream, [Text.UTF8Encoding]::new($true), 1024, $true)
    try { $writer.Write(${textExpression}); $writer.Flush() } finally { $writer.Dispose() }
    $stream.Flush($true)
  } finally { $stream.Dispose() }`;
}

function taskDefinition(task: PreparedTask, spec: ServiceSpec, replace = false, createNew = false): string {
  const launcherBytes = Buffer.from(task.launcher, "utf8").toString("base64");
  return `$name = ${quote(task.name)}
$launcherPath = ${quote(task.launcherPath)}
$launcherText = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${launcherBytes}'))
${windowsTaskXmlPreparation(task.xml)}
function Write-Launcher {
  ${ownerFileSecurityLines()}
  $launcherDir = [IO.Path]::GetDirectoryName($launcherPath)
  if (![IO.Directory]::Exists($launcherDir)) {
    $dirSecurity = [Security.AccessControl.DirectorySecurity]::new()
    $dirSecurity.SetOwner($ownerUser)
    $dirSecurity.SetAccessRuleProtection($true, $false)
    $dirSecurity.AddAccessRule([Security.AccessControl.FileSystemAccessRule]::new($ownerUser, 'FullControl', 'ContainerInherit, ObjectInherit', 'None', 'Allow'))
    [IO.Directory]::CreateDirectory($launcherDir, $dirSecurity) | Out-Null
  }
  ${spec.run.kind === "every" ? `$seed = ${quote(`${task.launcherPath}.interval`)}
  try {
    $handle = [IO.FileStream]::new($seed, [IO.FileMode]::CreateNew, [Security.AccessControl.FileSystemRights]::FullControl, [IO.FileShare]::None, 4096, [IO.FileOptions]::None, $launcherSecurity)
    try { $bytes = [Text.Encoding]::UTF8.GetBytes(${quote(task.boundary!)}); $handle.Write($bytes, 0, $bytes.Length); $handle.Flush($true) } finally { $handle.Dispose() }
  } catch [IO.IOException] { if ([IO.File]::ReadAllText($seed) -cne ${quote(task.boundary!)}) { throw 'interval seed changed before registration' } }` : ""}
  ${writeOwnedLauncherLines("$launcherText", createNew)}
}
function Register-Service {
  Register-ScheduledTask -TaskPath '\\' -TaskName $name -Xml $xml${replace ? " -Force" : ""} | Out-Null
}
`;
}

function registerScript(task: PreparedTask, spec: ServiceSpec, challenge?: string, guarded = false): string {
  return `${taskDefinition(task, spec, false, guarded)}
$launcherWritten = $false; $registered = $false; $started = $false
try {
  if ($null -ne (Find-Task $name)) { Emit @{ status = 'exists' }; exit 0 }
  $step = 'write-launcher'; Write-Launcher; $launcherWritten = $true
  ${challenge === undefined ? "" : "$step = 'write-challenge'\n" + windowsChallengeWrite(task.launcherPath, challenge)}
  $step = 'register'; Register-Service; $registered = $true
  $step = 'start'; Start-ScheduledTask -TaskPath '\\' -TaskName $name; $started = $true
  $step = 'read-back'; $read = Find-Task $name; Emit @{ status = 'registered'; task = (Describe-Task $read); enabled = [bool]$read.Settings.Enabled }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message; launcherWritten = $launcherWritten; registered = $registered; started = $started }
  exit 1
}
`;
}

// Removes only what the failed register script reports it created.
function cleanupScript(task: PreparedTask, registered: boolean, launcherWritten: boolean, expected?: readonly ServiceDefinition[]): string {
  return `$name = ${quote(task.name)}
$launcherPath = ${quote(task.launcherPath)}
try {
  ${expected === undefined || !launcherWritten ? "" : `$step = 'ownership'
  ${ownedTaskGuard(task.name, task.launcherPath, expected, true)}
  ${registered ? "Assert-CairnTaskOwnership" : "Assert-CairnLauncherOwnership; if ($null -ne (Find-Task $name)) { throw 'task appeared during cleanup' }"}`}
  $step = 'unregister'
  ${registered ? "if ($null -ne (Find-Task $name)) { Unregister-ScheduledTask -TaskPath '\\' -TaskName $name -Confirm:$false }" : "# the task was never registered"}
  $step = 'delete-launcher'
  ${launcherWritten ? "if (Test-Path -LiteralPath $launcherPath) { Remove-Item -LiteralPath $launcherPath -Force }" : "# the launcher was never written"}
  Emit @{ status = 'cleaned'; taskRemains = ${registered ? "($null -ne (Find-Task $name))" : "$false"}; launcherRemains = ${launcherWritten ? "(Test-Path -LiteralPath $launcherPath)" : "$false"} }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

type PreviousTask = Readonly<{ beforeRestore?: Parameters<ServiceManager["replace"]>[3]; xml: string; launcher: string | null; wasRunning: boolean; wasEnabled: boolean; runLevel: string; challenge?: string; host?: TaskHostIdentity | undefined }>;
type GuardedReplacement = Readonly<{ prior: readonly ServiceDefinition[]; next: readonly ServiceDefinition[] }>;

function isHerdrTask(name: string): boolean {
  return name.toLowerCase().endsWith(".herdr");
}

// Replace reads the prior launcher and undo reads the new one, so this handles both the start-guard and direct shapes.
function herdrStop(task: PreparedTask, launcher: string | null, restartHerdr: boolean) {
  if (!isHerdrTask(task.name)) return undefined;
  return { launcherPath: task.launcherPath, restartHerdr, identity: launcher === null ? undefined : recordedHerdrIdentity(task.launcherPath, launcher) };
}

/** The server a Herdr launcher runs and its socket, or undefined when either is missing or the launcher mixes both shapes. */
function recordedHerdrIdentity(launcherPath: string, launcher: string): Readonly<{ executable: string; socketPath: string; direct: boolean }> | undefined {
  const args = recordedProgramArguments([{ path: launcherPath, text: launcher }], "windows-task");
  const legacy = args?.includes("--herdr") === true || args?.includes("--socket-path") === true;
  if (legacy && launcher.split("\r\n").some((line) => line.startsWith(HERDR_SOCKET_LINE))) return undefined;
  const executable = legacy ? recordedHerdrPath(args, "--herdr") : launcherLineValue(launcher, "$program = ");
  const socketPath = legacy ? recordedHerdrPath(args, "--socket-path") : launcherLineValue(launcher, HERDR_SOCKET_LINE);
  return executable === undefined || socketPath === undefined || !isWindowsDrivePath(executable) || !isWindowsDrivePath(socketPath)
    ? undefined : { executable: win32.normalize(executable), socketPath, direct: !legacy && args?.length === 1 && args[0] === "server" };
}

function recordedHerdrPath(args: readonly string[] | undefined, option: string): string | undefined {
  if (args === undefined) return undefined;
  const index = args.indexOf(option);
  const value = args[index + 1];
  return index >= 0 && index === args.lastIndexOf(option) && value !== undefined && isWindowsDrivePath(value) ? value : undefined;
}

function readPrevious(answer: Answer): PreviousTask | undefined {
  const { status, xml, launcher, wasRunning, wasEnabled, runLevel } = answer;
  if (status !== "read" || typeof xml !== "string" || xml === "" || typeof wasRunning !== "boolean" || typeof wasEnabled !== "boolean") return undefined;
  if (launcher !== null && typeof launcher !== "string") return undefined;
  return { xml, launcher, wasRunning, wasEnabled, runLevel: typeof runLevel === "string" ? runLevel : "",
    ...(typeof answer.challenge === "string" ? { challenge: answer.challenge } : {}) };
}

function replaceReadScript(task: PreparedTask, ownership?: string): string {
  return `$name = ${quote(task.name)}
$launcherPath = ${quote(task.launcherPath)}
try {
  $existing = Find-Task $name
  if ($null -eq $existing) { Emit @{ status = 'not-registered' }; exit 0 }
  ${ownership === undefined ? "" : `$step = 'ownership'
  ${ownership}
  Assert-CairnTaskOwnership
  $launcher = [IO.File]::ReadAllText($launcherPath)
  if ($launcher.Contains(${quote(WINDOWS_PAIR_MARKER)})) { ${windowsChallengeRead(task.launcherPath)} }`}
  $step = 'export'
  Emit @{ status = 'read'; xml = [string](Export-ScheduledTask -TaskPath '\\' -TaskName $name); wasRunning = (([string]$existing.State) -eq 'Running'); wasEnabled = [bool]$existing.Settings.Enabled
          runLevel = [string]$existing.Principal.RunLevel
          launcher = $(if (Test-Path -LiteralPath $launcherPath) { [IO.File]::ReadAllText($launcherPath) } else { $null })${ownership === undefined ? "" : "; challenge = $priorChallenge"} }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

function replaceInstallScript(task: PreparedTask, spec: ServiceSpec, challenge?: string, ownership?: string): string {
  return `${taskDefinition(task, spec, true)}
try {
  ${ownership === undefined ? "" : `$step = 'ownership'
  ${ownership}
  Assert-CairnTaskOwnership`}
  $step = 'write-launcher'; Write-Launcher
  ${challenge === undefined ? "" : "$step = 'write-challenge'\n" + windowsChallengeWrite(task.launcherPath, challenge)}
  $step = 'register'; Register-Service
  $step = 'start'; Start-ScheduledTask -TaskPath '\\' -TaskName $name
  $step = 'read-back'; $read = Find-Task $name; Emit @{ status = 'replaced'; task = (Describe-Task $read); enabled = [bool]$read.Settings.Enabled }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

function restoreScript(task: PreparedTask, previous: PreviousTask, ownership?: string): string {
  const encode = (text: string): string => Buffer.from(text, "utf8").toString("base64");
  const decode = (text: string): string => `[Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encode(text)}'))`;
  return `$name = ${quote(task.name)}
$launcherPath = ${quote(task.launcherPath)}
try {
  ${ownership === undefined ? "" : `$step = 'ownership'
  ${ownership}
  Assert-CairnTaskOwnership`}
  ${ownership === undefined ? `$step = 'restore-task'
  Register-ScheduledTask -TaskPath '\\' -TaskName $name -Xml (${decode(previous.xml)}) -Force | Out-Null` : ""}
  $step = 'restore-launcher'
  ${previous.launcher === null
    ? "if (Test-Path -LiteralPath $launcherPath) { Remove-Item -LiteralPath $launcherPath -Force }"
    : writeOwnedLauncherLines(`(${decode(previous.launcher)})`, false, true)}
  ${previous.challenge === undefined ? "" : "$step = 'restore-challenge'\n" + windowsChallengeWrite(task.launcherPath, previous.challenge)}
  ${ownership === undefined ? "" : `$step = 'restore-task'
  Register-ScheduledTask -TaskPath '\\' -TaskName $name -Xml (${decode(previous.xml)}) -Force | Out-Null`}
  $step = 'restart'
  ${previous.wasRunning ? "Start-ScheduledTask -TaskPath '\\' -TaskName $name" : "# the previous task was not running"}
  $step = 'read-back'
  Emit @{ status = 'restored'; enabled = [bool](Find-Task $name).Settings.Enabled }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

function disableScript(name: WindowsTaskName): string {
  return `$name = ${quote(name)}
try {
  $step = 'find'
  if ($null -eq (Find-Task $name)) { Emit @{ status = 'not-registered' }; exit 0 }
  $step = 'disable'; Disable-ScheduledTask -TaskPath '\\' -TaskName $name | Out-Null
  $step = 'read-back'; Emit @{ status = 'disabled'; enabled = [bool](Find-Task $name).Settings.Enabled }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

const enableTask = `Enable-ScheduledTask -TaskPath '\\' -TaskName $name | Out-Null`;

// Ownership is asserted before each write; Enabled is the one line a stopped task may differ in.
function startScript(name: WindowsTaskName, launcherPath: string, expected: readonly ServiceDefinition[]): string {
  return `$name = ${quote(name)}
try {
  $step = 'find'
  $task = Find-Task $name
  if ($null -eq $task) { Emit @{ status = 'not-registered' }; exit 0 }
  ${ownedTaskGuard(name, launcherPath, expected)}
  Assert-CairnTaskOwnership
${jobReadBackLines(name)}
  if ($jobActive -gt 0) {
    if ([bool]$task.Settings.Enabled -and ([string]$task.State) -eq 'Running') { Emit @{ status = 'running' }; exit 0 }
    Emit @{ status = 'job-holds'; jobActive = $jobActive }; exit 0
  }
  if (-not [bool]$task.Settings.Enabled) { $step = 'enable'; Assert-CairnTaskOwnership; ${enableTask} }
  $step = 'start'; Assert-CairnTaskOwnership; Start-ScheduledTask -TaskPath '\\' -TaskName $name
  Emit @{ status = 'started' }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

function presenceScript(name: WindowsTaskName): string {
  return `$name = ${quote(name)}
try {
  $step = 'find'
  Emit @{ status = $(if ($null -eq (Find-Task $name)) { 'not-registered' } else { 'present' }) }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

// Runs after the task is disabled and its job ended; the read-back also finds the job empty or gone.
function removeScript(name: WindowsTaskName, launcherPath: string, owned = false): string {
  return `$name = ${quote(name)}
$launcherPath = ${quote(launcherPath)}
try {
  $step = 'unregister'; Unregister-ScheduledTask -TaskPath '\\' -TaskName $name -Confirm:$false
  $step = 'delete-launcher'
  ${owned ? "$step = 'ownership'; Assert-CairnLauncherOwnership; $step = 'delete-launcher'" : ""}
  if (Test-Path -LiteralPath $launcherPath) { Remove-Item -LiteralPath $launcherPath -Force }
${jobReadBackLines(name)}
  $step = 'read-back'
  Emit @{ status = 'removed'; taskRemains = ($null -ne (Find-Task $name)); launcherRemains = (Test-Path -LiteralPath $launcherPath); jobActive = $jobActive }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

function formatRemoveSelfIncomplete(
  name: WindowsTaskName,
  launcherPath: string,
  intervalPath: string,
  answer: Readonly<Record<string, unknown>>,
  fallbackError?: string,
): string | undefined {
  const { status, errors, taskRemains, launcherRemains, intervalRemains } = answer;
  if (status !== "incomplete" && status !== "failed") return undefined;
  const known = (value: unknown): boolean | undefined => typeof value === "boolean" ? value : undefined;
  const task = known(taskRemains);
  const launcher = known(launcherRemains);
  const interval = known(intervalRemains);
  const left = [
    task === true ? "the scheduled task" : undefined,
    launcher === true ? `the launcher ${launcherPath}` : undefined,
    interval === true ? `the interval seed ${intervalPath}` : undefined,
  ].filter((item): item is string => item !== undefined);
  const details = Array.isArray(errors) && errors.length > 0
    ? errors.filter((entry): entry is string => typeof entry === "string")
    : fallbackError === undefined ? [] : [fallbackError];
  const prefix = task === false && left.length > 0
    ? `the scheduled task ${name} is gone, but left behind ${left.join(" and ")}`
    : left.length > 0
      ? `after self-removal Windows still shows ${left.join(" and ")}`
      : `self-removal of ${name} did not finish`;
  return details.length > 0 ? `${prefix} (${details.join("; ")})` : prefix;
}

// Proven self-removal order: disable, unregister, launcher, interval. Never stops its own job so this process finishes cleanly.
function removeSelfScript(name: WindowsTaskName, launcherPath: string, intervalPath: string): string {
  return `$name = ${quote(name)}
$launcherPath = ${quote(launcherPath)}
$intervalPath = ${quote(intervalPath)}
$errors = New-Object System.Collections.Generic.List[string]
$firstStep = $null
$step = 'find'
$taskRemains = $null
$launcherRemains = $null
$intervalRemains = $null
try {
  $hadTask = $null -ne (Find-Task $name)
  $step = 'check-files'
  $hadLauncher = Test-Path -LiteralPath $launcherPath
  $hadInterval = Test-Path -LiteralPath $intervalPath
  if (-not $hadTask -and -not $hadLauncher -and -not $hadInterval) {
    Emit @{ status = 'not-registered' }
    exit 0
  }
  $taskCleared = -not $hadTask
  if ($hadTask) {
    $step = 'disable'
    $disabled = $false
    try { Disable-ScheduledTask -TaskPath '\\' -TaskName $name | Out-Null; $disabled = $true }
    catch { $firstStep = $step; $errors.Add("$($step): $($_.Exception.Message)") }
    if ($disabled) {
      $step = 'unregister'
      $unregistered = $false
      try { Unregister-ScheduledTask -TaskPath '\\' -TaskName $name -Confirm:$false; $unregistered = $true }
      catch { $firstStep = $step; $errors.Add("$($step): $($_.Exception.Message)") }
      if ($unregistered) {
        $step = 'check-after-unregister'
        try { $taskCleared = $null -eq (Find-Task $name) }
        catch { if ($null -eq $firstStep) { $firstStep = $step }; $errors.Add("$($step): $($_.Exception.Message)") }
      }
      if (-not $taskCleared) {
        if ($null -eq $firstStep) { $firstStep = 'unregister' }
        $step = 're-enable'
        try { Enable-ScheduledTask -TaskPath '\\' -TaskName $name | Out-Null }
        catch { $errors.Add("$($step): $($_.Exception.Message)") }
        $step = 'check-after-re-enable'
        try {
          if ($null -eq (Find-Task $name)) { $taskCleared = $true }
        } catch { $errors.Add("$($step): $($_.Exception.Message)") }
      }
    }
  }
  $taskRemains = -not $taskCleared
  if ($taskCleared) {
    if (Test-Path -LiteralPath $launcherPath) {
      $step = 'delete-launcher'
      try { Remove-Item -LiteralPath $launcherPath -Force }
      catch { if ($null -eq $firstStep) { $firstStep = $step }; $errors.Add("$($step): $($_.Exception.Message)") }
    }
    if (Test-Path -LiteralPath $intervalPath) {
      $step = 'delete-interval'
      try { Remove-Item -LiteralPath $intervalPath -Force }
      catch { if ($null -eq $firstStep) { $firstStep = $step }; $errors.Add("$($step): $($_.Exception.Message)") }
    }
  }
  $step = 'read-back'
  $taskRemains = $null -ne (Find-Task $name)
  $launcherRemains = Test-Path -LiteralPath $launcherPath
  $intervalRemains = Test-Path -LiteralPath $intervalPath
  Emit @{
    status = $(if ($errors.Count -eq 0 -and -not $taskRemains -and -not $launcherRemains -and -not $intervalRemains) { 'removed' } else { 'incomplete' })
    step = $firstStep
    errors = @($errors)
    taskRemains = $taskRemains
    launcherRemains = $launcherRemains
    intervalRemains = $intervalRemains
  }
} catch {
  if ($null -eq $firstStep) { $firstStep = $step }
  $errors.Add("$($step): $($_.Exception.Message)")
  Emit @{
    status = 'failed'
    step = $firstStep
    message = ($errors -join '; ')
    errors = @($errors)
    taskRemains = $taskRemains
    launcherRemains = $launcherRemains
    intervalRemains = $intervalRemains
  }
  exit 1
}
`;
}

// Disable changes Enabled; ownership still requires every other Scheduler field and launcher text.
function ownedTaskGuard(name: WindowsTaskName, launcherPath: string, expected: readonly ServiceDefinition[], native = false,
  recovery?: readonly ServiceDefinition[], rawExpectedXml = false): string {
  const payload = gzipSync(Buffer.from(JSON.stringify([...expected, ...(recovery ?? [])]), "utf8")).toString("base64");
  const count = recovery === undefined ? 1 : 2;
  return `${windowsTaskXmlPolicy}
  $expected = ConvertFrom-Json ((New-Object IO.StreamReader (New-Object IO.Compression.GZipStream ((New-Object IO.MemoryStream (,[Convert]::FromBase64String('${payload}'))), [IO.Compression.CompressionMode]::Decompress))).ReadToEnd())
  $taskDefinitions = @($expected | Where-Object { $_.path -ceq ${quote(`windows-task:\\${name}`)} })
  $launcherDefinitions = @($expected | Where-Object { $_.path -ceq ${quote(launcherPath)} })
  if (@($expected).Count -ne ${count * 2} -or $taskDefinitions.Count -ne ${count} -or $launcherDefinitions.Count -ne ${count}) { throw 'definition ownership unverified: invalid expected paths' }
  function Assert-CairnLauncherOwnership {
    $previousStep = $script:step; $script:step = 'ownership'
    ${native ? windowsLauncherOwnership(launcherPath) : ""}
    if ($launcherDefinitions.text -cnotcontains [IO.File]::ReadAllText(${quote(launcherPath)})) { throw 'launcher ownership changed' }
    $script:step = $previousStep
  }
  function Assert-CairnTaskOwnership {
    $previousStep = $script:step; $script:step = 'ownership'
    $task = Find-Task ${quote(name)}
    if ($null -eq $task -or $task.TaskPath -cne '\\' -or ![String]::Equals($task.TaskName, ${quote(name)}, [StringComparison]::OrdinalIgnoreCase)) { throw 'task ownership changed' }
    $actual = Normalize-CairnTask ([string](Export-ScheduledTask -TaskPath '\\' -TaskName ${quote(name)}))
    $actualOwner = ($actual.Split("\n") | Where-Object { !$_.StartsWith('Task/Settings/Enabled=') }) -join "\n"
    $expectedOwners = @($taskDefinitions | ForEach-Object { (${rawExpectedXml ? '(Normalize-CairnTask $_.text)' : '$_.text'}.Split("\n") | Where-Object { !$_.StartsWith('Task/Settings/Enabled=') }) -join "\n" })
    if ($expectedOwners -cnotcontains $actualOwner) { throw 'task definition ownership changed' }
    Assert-CairnLauncherOwnership
    $script:step = $previousStep
  }`;
}

function herdrEnabledRecovery(task: PreparedTask, previous: PreviousTask) {
  if (previous.launcher === null) return undefined;
  return {
    guard: ownedTaskGuard(task.name, task.launcherPath, [
      { path: `windows-task:\\${task.name}`, text: previous.xml },
      { path: task.launcherPath, text: previous.launcher },
    ], false, undefined, true),
    enable: enableTask,
  };
}

function ownedRemovalRunner(runTool: ToolRunner, name: WindowsTaskName, launcherPath: string, expected: readonly ServiceDefinition[],
  native = false, recovery?: readonly ServiceDefinition[]): ToolRunner {
  const guard = `try {
  $step = 'ownership'
  ${ownedTaskGuard(name, launcherPath, expected, native, recovery)}
  Assert-CairnTaskOwnership
} catch { Emit @{ status = 'failed'; step = 'ownership'; message = ('definition ownership unverified: ' + $_.Exception.Message) }; exit 1 }
`;
  return async (executable, argumentsList) => {
    const original = (await readFile(argumentsList.at(-1)!, "utf8")).replace(/^\uFEFF/u, "");
    const operation = original.split("\n")[0]!.slice("# cairn-operation: ".length);
    const source = gzipSync(Buffer.from(original, "utf8")).toString("base64");
    const rewrite = `$scriptText = (New-Object IO.StreamReader (New-Object IO.Compression.GZipStream ((New-Object IO.MemoryStream (,[Convert]::FromBase64String('${source}'))), [IO.Compression.CompressionMode]::Decompress))).ReadToEnd()
try {
  $tokens = $null; $errors = $null
  $syntax = [Management.Automation.Language.Parser]::ParseInput($scriptText, [ref]$tokens, [ref]$errors)
  if ($errors.Count -ne 0) { throw 'removal script did not parse' }
  $writes = $syntax.FindAll({ param($node)
    ($node -is [Management.Automation.Language.CommandAst] -and $node.GetCommandName() -in @('Disable-ScheduledTask', 'Stop-ScheduledTask', 'Unregister-ScheduledTask')) -or
    ($node -is [Management.Automation.Language.InvokeMemberExpressionAst] -and $node.Member.Value -cin @('TerminateAndWait', 'SendStop'))
  }, $true)
  $offsets = @($writes | ForEach-Object {
    $statement = $_
    while ($null -ne $statement -and $statement -isnot [Management.Automation.Language.StatementAst]) { $statement = $statement.Parent }
    if ($null -eq $statement) { throw 'removal statement is unverified' }
    while ($statement.Parent -is [Management.Automation.Language.AssignmentStatementAst]) { $statement = $statement.Parent }
    $statement.Extent.StartOffset
  })
  if ($offsets.Count -eq 0) { throw 'removal script contains no verified operation' }
  foreach ($offset in ($offsets | Sort-Object -Unique -Descending)) { $scriptText = $scriptText.Insert($offset, "Assert-CairnTaskOwnership; ") }
} catch { Emit @{ status = 'failed'; step = 'ownership'; message = $_.Exception.Message }; exit 1 }
. ([scriptblock]::Create($scriptText))`;
    const invocation = scriptInvocation(operation, "");
    if ("failure" in invocation) return { exitCode: 1, stdout: `cairn-task-result:${JSON.stringify({ status: "failed", ...invocation.failure })}`, stderr: "" };
    const prelude = invocation.script;
    return withPowerShellScript(`${prelude}${guard}${rewrite}`, (argumentList) => runTool(executable, argumentList));
  };
}

function preflightScript(namePrefix: string): string {
  return `$prefix = ${quote(namePrefix)}
try {
  $step = 'list'
  $matching = @(Get-ScheduledTask | Where-Object { ([string]$_.TaskName).StartsWith($prefix, [StringComparison]::OrdinalIgnoreCase) })
  Emit @{ status = 'listed'; tasks = @($matching | ForEach-Object { Describe-Task $_ }) }
} catch {
  Emit @{ status = 'failed'; step = $step; message = $_.Exception.Message }
  exit 1
}
`;
}

function refused(
  name: string,
  reason: "already-registered" | "not-registered" | "invalid-spec" | "unsupported-target" | "replacement-blocked",
  message: string,
): Extract<ServiceResult, { outcome: "refused" }> {
  return { outcome: "refused", name, reason, message };
}

function failed(name: string, failure: StepFailure, previousJob?: PreviousJobState, note?: string): Extract<ServiceResult, { outcome: "failed" }> {
  const message = note === undefined ? failure.message : `${failure.message}; ${note}`;
  return previousJob === undefined
    ? { outcome: "failed", name, step: failure.step, message }
    : { outcome: "failed", name, step: failure.step, message, previousJob };
}
