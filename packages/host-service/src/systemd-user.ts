import { spawn, type ChildProcess } from "node:child_process";
import { SYSTEMD_UNIT_TYPE_SUFFIX_PATTERN, SYSTEMD_USER_UNIT_NAME_MAX_LENGTH, SYSTEMD_USER_UNIT_NAME_PATTERN } from "@cairn/contract/config";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir, userInfo } from "node:os";
import { dirname, isAbsolute, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { agentCliRefusal } from "./agent-cli-refusal.ts";
import { launchdAgentDirectories, resolveAgentCliInLoginShell, servicePathDirectories, type AgentCliResolver } from "./agent-cli-lookup.ts";
import { AGY_LAUNCHER_PATH_KEY, AGY_PATH_KEY, antigravityPathProblem, antigravityRenderEvidence, definitionHasAntigravity, readAntigravityPaths, revalidateServiceApply, serviceFileExists as exists, verifyAntigravityPaths, verifyOwnedDefinitions,
  withAntigravityEnvironment, type PreparedAntigravityPaths } from "./antigravity-service.ts";
import type { ToolRun, ToolRunner } from "./command-policy.ts";
import { serviceCommand } from "./service-log.ts";
import { pathLeadProblem, serviceName, servicePathLead, SERVICE_ENVIRONMENT_KEYS, type PreviousJobState, type ServiceDefinition, type ServiceInspection,
  type ServiceInspectionOptions, type ServiceManager, type ServiceResult, type ServiceSpec, type ServiceTarget } from "./service.ts";
import { antigravityCheckCommand, INSTANCE_PROPERTIES, SOURCE_PROPERTIES, systemdAntigravityReady, verifySystemdSources } from "./systemd-service-evidence.ts";

export type SystemdUserServiceOptions = Readonly<{
  platform?: NodeJS.Platform;
  /** The account whose systemd manager runs the units; defaults to the current user. */
  userName?: string;
  /** Where unit files are written; defaults to `.config/systemd/user` in the home directory, which the user manager reads. */
  unitDirectory?: string;
  resolveAgentCli?: AgentCliResolver;
  runTool?: ToolRunner;
  toolTimeoutMilliseconds?: number;
  toolClock?: Readonly<{ schedule: (callback: () => void, milliseconds: number) => () => void }>;
  pauseBetweenChecks?: () => Promise<void>;
  deadline?: (milliseconds: number) => AbortSignal;
}>;

export const SYSTEMD_SYSTEM_PATH = ["/usr/local/sbin", "/usr/local/bin", "/usr/sbin", "/usr/bin", "/sbin", "/bin"] as const;

/** Seconds systemd waits before restarting an `always` unit when the spec sets no `restartThrottleSeconds`. */
export const SYSTEMD_RESTART_PAUSE_SECONDS = 10;

/** systemd's own pause for a throttled unit, whose wrapper already waited out a short run. */
const THROTTLED_RESTART_PAUSE_SECONDS = 1;
const POSIX_SHELL = "/bin/sh";
const THROTTLE_WRAPPER_NAME = "cairn-restart-throttle";

// launchd's ThrottleInterval, which no systemd setting matches: only a run shorter than the throttle waits.
// The program and arguments arrive as positional parameters, never script text; a stop signals the
// whole control group, so the shell and its sleep end together.
const THROTTLE_WRAPPER_SCRIPT = [
  "throttle=$1; shift",
  "started=$(date +%s)",
  "\"$@\"; status=$?",
  "elapsed=$(( $(date +%s) - started ))",
  "[ \"$elapsed\" -ge 0 ] || elapsed=0",
  "[ \"$elapsed\" -ge \"$throttle\" ] || sleep $(( throttle - elapsed ))",
  "exit \"$status\"",
].join("; ");

const SYSTEMCTL = "systemctl";
const LOGINCTL = "loginctl";
const SYSTEMD_ANALYZE = "systemd-analyze";
const UNIT_NAME_PATTERN = SYSTEMD_USER_UNIT_NAME_PATTERN;
const UNIT_TYPE_SUFFIX = SYSTEMD_UNIT_TYPE_SUFFIX_PATTERN;
const UNIT_NAME_LIMIT = SYSTEMD_USER_UNIT_NAME_MAX_LENGTH;
const NOT_LINGERING = /is not logged in or lingering/u;
const RUNNING_STATES: readonly string[] = ["active", "activating", "reloading"];
const STOPPED_STATES: readonly string[] = ["inactive", "failed"];
const RECOVERY_DEADLINE_MILLISECONDS = 15_000;
const RECOVERY_CHECK_SPACING_MILLISECONDS = 100;
const TIMESPAN_UNIT_SECONDS: ReadonlyMap<string, number> = new Map([
  ["us", 1e-6], ["ms", 1e-3], ["s", 1], ["min", 60], ["h", 3_600], ["d", 86_400], ["w", 604_800], ["month", 2_629_800], ["y", 31_557_600],
]);

type UnitNames = Readonly<{ service: string; timer: string }>;
type UnitTexts = Readonly<{ service: string; timer?: string | undefined }>;
type PreparedUnit = Readonly<{ name: string; units: UnitNames; texts: UnitTexts; environment: Readonly<Record<string, string> & { PATH: string }>;
  pair?: PreparedAntigravityPaths }>;
type StepFailure = Readonly<{ step: string; message: string }>;
// unitStopped is true once systemd has stopped the unit, even if a later check of that stop fails.
type StopFailure = StepFailure & Readonly<{ unitStopped: boolean }>;
type UnitState = ReadonlyMap<string, string>;
type Installed = Readonly<{ texts: UnitTexts | undefined; service: UnitState; timer: UnitState }>;

function isInactive(installed: Installed): boolean {
  return STOPPED_STATES.includes(installed.service.get("ActiveState") ?? "")
    && STOPPED_STATES.includes(installed.timer.get("ActiveState") ?? "") && installed.service.get("MainPID") === "0";
}

function unitRunning(state: UnitState): boolean {
  return state.get("LoadState") !== "not-found" && RUNNING_STATES.includes(state.get("ActiveState") ?? "");
}

function recoveredActivation(state: UnitState, enabled: string | undefined, active: boolean, path: string, timer: boolean): boolean {
  const enablement = state.get("UnitFileState");
  if (enablement !== enabled && !(enabled === "" && enablement === "disabled")) return false;
  if (state.get("LoadState") !== "loaded" || state.get("FragmentPath") !== path) return false;
  if (active) return state.get("ActiveState") === "active" && (timer || /^[1-9]\d*$/u.test(state.get("MainPID") ?? ""));
  return STOPPED_STATES.includes(state.get("ActiveState") ?? "") && (timer || state.get("MainPID") === "0");
}

const STATE_PROPERTIES = ["LoadState", "ActiveState", "SubState", "FragmentPath", "UnitFileState"] as const;
const POLICY_PROPERTIES = ["Restart", "RestartUSec", "StartLimitIntervalUSec"] as const;

/**
 * Whether the user's systemd manager lingers, so its units start at boot and outlive logout. For a
 * user neither logged in nor lingering, loginctl exits non-zero with a fixed message, which reads as
 * no; any other failure is returned as unread.
 */
export async function readSystemdUserLinger(
  options: Pick<SystemdUserServiceOptions, "userName" | "runTool" | "toolTimeoutMilliseconds" | "toolClock"> = {},
): Promise<boolean | Readonly<{ step: string; message: string }>> {
  const userName = options.userName ?? userInfo().username;
  const shown = await boundedToolRunner(options)(LOGINCTL, ["show-user", "--property=Linger", "--", userName]);
  if (shown.exitCode !== 0) {
    return NOT_LINGERING.test(shown.stderr)
      ? false
      : { step: "linger", message: `loginctl show-user ${userName} exited ${String(shown.exitCode)}: ${shown.stderr.trim()}` };
  }
  const parsed = parseProperties(shown.stdout, ["Linger"], `loginctl show-user ${userName}`);
  if (isFailure(parsed)) return { step: "linger", message: parsed.message };
  const linger = parsed.get("Linger");
  if (linger === "yes") return true;
  if (linger === "no") return false;
  return { step: "linger", message: `loginctl show-user ${userName} printed Linger=${String(linger)}, not yes or no` };
}

/**
 * Supervises processes as systemd user units in the home directory's `.config/systemd/user`. An `always` spec becomes
 * one service with `Restart=always` and no start rate limit; an `every` spec becomes a oneshot
 * service driven by a timer of the same name. Registration needs the user's manager to linger.
 */
export function createSystemdUserServiceManager(options: SystemdUserServiceOptions = {}): ServiceManager {
  const platform = options.platform ?? process.platform;
  const userName = options.userName ?? userInfo().username;
  const unitDirectory = options.unitDirectory ?? join(homedir(), ".config", "systemd", "user");
  const resolveAgentCli = options.resolveAgentCli ?? resolveAgentCliInLoginShell;
  const runTool = boundedToolRunner(options);

  const unitNames = (name: string): UnitNames => ({ service: `${name}.service`, timer: `${name}.timer` });
  const unitPath = (unit: string): string => join(unitDirectory, unit);
  const systemctl = (...argumentList: string[]): Promise<ToolRun> => runTool(SYSTEMCTL, ["--user", ...argumentList]);

  async function readUnit(unit: string, extra: readonly string[] = [], signal?: AbortSignal): Promise<UnitState | StepFailure> {
    // Only a service has a main process; systemd prints no MainPID for a timer.
    const processProperties = unit.endsWith(".service") ? ["MainPID"] : [];
    const properties = [...STATE_PROPERTIES, ...processProperties, ...extra];
    const shown = await runTool(SYSTEMCTL, ["--user", "show", `--property=${properties.join(",")}`, "--", unit], signal);
    if (shown.exitCode !== 0) {
      return { step: "read-state", message: `systemctl --user show ${unit} exited ${String(shown.exitCode)}: ${shown.stderr.trim()}` };
    }
    return parseProperties(shown.stdout, properties, `systemctl --user show ${unit}`);
  }

  const readLinger = (): Promise<boolean | StepFailure> => readSystemdUserLinger({ ...options, userName });

  async function readInstalled(name: string, sources = false, signal?: AbortSignal): Promise<Installed | StepFailure> {
    const units = unitNames(name);
    let service: string | undefined;
    let timer: string | undefined;
    try {
      service = await readText(unitPath(units.service));
      timer = await readText(unitPath(units.timer));
    } catch (error) {
      return { step: "read", message: `could not read the unit files for ${name}: ${errorText(error)}` };
    }
    const serviceState = await readUnit(units.service, sources ? [...SOURCE_PROPERTIES, ...INSTANCE_PROPERTIES] : [], signal);
    if (isFailure(serviceState)) return serviceState;
    const timerState = await readUnit(units.timer, sources ? SOURCE_PROPERTIES : [], signal);
    if (isFailure(timerState)) return timerState;
    const texts = service === undefined && timer === undefined ? undefined : { service: service ?? "", timer };
    return { texts, service: serviceState, timer: timerState };
  }

  // A unit loaded from a file this module did not write belongs to someone else and is never touched.
  function foreignUnit(name: string, installed: Installed): StepFailure | undefined {
    const units = unitNames(name);
    for (const [unit, state] of [[units.service, installed.service], [units.timer, installed.timer]] as const) {
      const fragment = state.get("FragmentPath") ?? "";
      if (state.get("LoadState") !== "not-found" && fragment !== "" && fragment !== unitPath(unit)) {
        return { step: "ownership", message: `${unit} is defined at ${fragment}, not ${unitPath(unit)}; it was left alone` };
      }
    }
    return undefined;
  }

  const isPresent = (installed: Installed): boolean =>
    installed.texts !== undefined
    || installed.service.get("LoadState") !== "not-found"
    || installed.timer.get("LoadState") !== "not-found";

  function definitionsFor(name: string, texts?: UnitTexts): readonly ServiceDefinition[] {
    if (texts === undefined) return [];
    const units = unitNames(name);
    return [{ path: unitPath(units.service), text: texts.service },
      ...(texts.timer === undefined ? [] : [{ path: unitPath(units.timer), text: texts.timer }])];
  }

  async function checkSources(name: string, installed: Installed, allowStale = false, signal?: AbortSignal): Promise<void> {
    const units = unitNames(name);
    await verifySystemdSources((tool, args) => runTool(tool, args, signal), unitDirectory, [
      { unit: units.service, state: installed.service }, { unit: units.timer, state: installed.timer },
    ], allowStale);
    for (const [unit, text] of [[units.service, installed.texts?.service], [units.timer, installed.texts?.timer]] as const) {
      if (text === undefined && await exists(unitPath(unit))) throw new Error(`${unit} exists without readable bytes`);
    }
  }

  async function guardedState(name: string, expected: readonly ServiceDefinition[], allowStale = false, signal?: AbortSignal): Promise<Installed> {
    const installed = await readInstalled(name, true, signal);
    if (isFailure(installed)) throw new Error(installed.message);
    await checkSources(name, installed, allowStale, signal);
    await verifyOwnedDefinitions(definitionsFor(name, installed.texts), expected);
    return installed;
  }

  async function prepare(spec: ServiceSpec, requireLinger = true): Promise<PreparedUnit | ServiceResult> {
    const name = serviceName(spec.target);
    const invalid = validate(spec, platform);
    if (invalid !== undefined) return invalid;
    const lookups = await Promise.all(spec.agentCommands.map((command) => resolveAgentCli(command)));
    const refusal = agentCliRefusal(name, lookups);
    if (refusal !== undefined) return refusal;
    const lingering = requireLinger ? await readLinger() : true;
    if (typeof lingering === "object") return failed(name, lingering);
    if (!lingering) {
      return {
        outcome: "refused",
        name,
        reason: "linger-disabled",
        user: userName,
        message: `${userName}'s systemd manager does not linger, so ${name} would stop at logout and not start at boot; `
          + `run "sudo loginctl enable-linger ${userName}" and register again`,
      };
    }
    const leadDirectory = servicePathLead(spec, dirname);
    const agentDirectories = launchdAgentDirectories(lookups, leadDirectory);
    const path = [...new Set([...servicePathDirectories(leadDirectory, agentDirectories), ...SYSTEMD_SYSTEM_PATH])].join(":");
    const environment = withAntigravityEnvironment({ ...spec.environment, PATH: path }, spec.antigravityPaths);
    const units = unitNames(name);
    try {
      const pair = spec.antigravityPaths === undefined ? undefined : await readAntigravityPaths(spec.antigravityPaths, environment.PATH);
      const service = renderService(name, spec, environment);
      const texts = spec.run.kind === "always" ? { service } : { service, timer: renderTimer(name, spec.run.intervalSeconds) };
      return { name, units, texts, environment, ...(pair === undefined ? {} : { pair }) };
    } catch (error) { return refused(name, "invalid-spec", errorText(error)); }
  }

  // Checks the definition with systemd's own parser before anything reaches the unit directory.
  async function stage(job: PreparedUnit): Promise<StepFailure | undefined> {
    let stagingDirectory: string | undefined;
    try {
      stagingDirectory = await mkdtemp(join(tmpdir(), "cairn-systemd-"));
      const staged = [join(stagingDirectory, job.units.service)];
      await writeFile(staged[0] ?? "", job.texts.service, { mode: 0o600 });
      if (job.texts.timer !== undefined) {
        staged.push(join(stagingDirectory, job.units.timer));
        await writeFile(staged[1] ?? "", job.texts.timer, { mode: 0o600 });
      }
      const verdict = await runTool(SYSTEMD_ANALYZE, ["--user", "verify", ...staged]);
      if (verdict.exitCode === 0) return undefined;
      return {
        step: "verify-definition",
        message: `systemd-analyze rejected the unit (exit ${String(verdict.exitCode)}): ${`${verdict.stdout.trim()} ${verdict.stderr.trim()}`.trim()}`,
      };
    } catch (error) {
      return { step: "stage", message: `could not stage the unit for checking: ${errorText(error)}` };
    } finally {
      if (stagingDirectory !== undefined) await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  async function writeUnitFiles(name: string, texts: UnitTexts, guarded = false): Promise<StepFailure | undefined> {
    const units = unitNames(name);
    let stagingDirectory: string | undefined;
    try {
      await mkdir(unitDirectory, { recursive: true });
      if (guarded) stagingDirectory = await mkdtemp(join(unitDirectory, ".cairn-stage-"));
      for (const definition of definitionsFor(name, texts)) {
        const staged = stagingDirectory === undefined ? definition.path : join(stagingDirectory, definition.path === unitPath(units.service) ? units.service : units.timer);
        await writeFile(staged, definition.text, { mode: 0o600 });
        if (staged !== definition.path) await rename(staged, definition.path);
      }
      if (texts.timer === undefined) await rm(unitPath(units.timer), { force: true });
    } catch (error) {
      return { step: "install", message: `could not write the unit files for ${name}: ${errorText(error)}` };
    } finally {
      if (stagingDirectory !== undefined) await rm(stagingDirectory, { recursive: true, force: true }).catch(() => undefined);
    }
    return undefined;
  }

  async function writeUnits(name: string, texts: UnitTexts, guarded = false): Promise<StepFailure | undefined> {
    return (await writeUnitFiles(name, texts, guarded)) ?? reload();
  }

  async function reload(signal?: AbortSignal): Promise<StepFailure | undefined> {
    const reloaded = await runTool(SYSTEMCTL, ["--user", "daemon-reload"], signal);
    return reloaded.exitCode === 0
      ? undefined
      : { step: "daemon-reload", message: `systemctl --user daemon-reload exited ${String(reloaded.exitCode)}: ${reloaded.stderr.trim()}` };
  }

  async function start(name: string, texts: UnitTexts): Promise<StepFailure | undefined> {
    const units = unitNames(name);
    const primary = texts.timer === undefined ? units.service : units.timer;
    const started = await systemctl("enable", "--now", "--", primary);
    if (started.exitCode !== 0) {
      return { step: "start", message: `systemctl --user enable --now ${primary} exited ${String(started.exitCode)}: ${started.stderr.trim()}` };
    }
    return confirmRunning(name, texts);
  }

  async function activateOwned(name: string, texts: UnitTexts, enabled: string | undefined, active: boolean,
    { signal, guarded = true }: { signal?: AbortSignal; guarded?: boolean } = {}): Promise<StepFailure | undefined> {
    const units = unitNames(name);
    const primary = texts.timer === undefined ? units.service : units.timer;
    const definitions = definitionsFor(name, texts);
    if (guarded) await guardedState(name, definitions, true, signal);
    if (enabled === "enabled" || enabled === "enabled-runtime") {
      const result = await runTool(SYSTEMCTL, ["--user", "enable", "--no-reload", ...(enabled === "enabled-runtime" ? ["--runtime"] : []), "--", primary], signal);
      if (result.exitCode !== 0) return { step: "enable", message: `systemd could not enable ${primary}: ${result.stderr.trim()}` };
    }
    if (guarded) await guardedState(name, definitions, true, signal);
    const reloaded = await reload(signal);
    if (reloaded !== undefined) return reloaded;
    if (guarded) await guardedState(name, definitions, false, signal);
    if (!active) return undefined;
    const started = await runTool(SYSTEMCTL, ["--user", "start", "--", primary], signal);
    return started.exitCode === 0 ? undefined : { step: "start", message: `systemd could not start ${primary}: ${started.stderr.trim()}` };
  }

  async function antigravityReady(name: string, state: UnitState, expected: PreparedAntigravityPaths, provenInvocation?: string): Promise<boolean> {
    const unit = unitNames(name).service;
    // A reload can clear ExecStartPre's status while the verified invocation keeps running.
    const invocation = state.get("InvocationID");
    const sameInvocation = invocation !== undefined && /^[0-9a-f]{32}$/u.test(invocation) && invocation === provenInvocation;
    if (!sameInvocation && !await systemdAntigravityReady(runTool, unit, state, expected.path, expected.paths)) return false;
    const current = await readUnit(unit, [...SOURCE_PROPERTIES, ...INSTANCE_PROPERTIES]);
    if (isFailure(current) || current.get("ActiveState") !== "active" || current.get("NeedDaemonReload") !== "no"
        || !["MainPID", "InvocationID", "FragmentPath", "DropInPaths"].every(key => current.get(key) === state.get(key))) return false;
    await verifyAntigravityPaths(expected);
    return true;
  }

  async function applyUnit(job: PreparedUnit, guarded: boolean): Promise<StepFailure | undefined> {
    if (!guarded) return await writeUnits(job.name, job.texts) ?? await start(job.name, job.texts);
    try {
      if (job.pair !== undefined) await verifyAntigravityPaths(job.pair);
      const started = await writeUnitFiles(job.name, job.texts, true) ?? await activateOwned(job.name, job.texts, "enabled", true)
        ?? await confirmRunning(job.name, job.texts);
      if (started !== undefined) return started;
      const expected = definitionsFor(job.name, job.texts);
      const live = await guardedState(job.name, expected);
      if (job.pair === undefined || await antigravityReady(job.name, live.service, job.pair)) return undefined;
      return { step: "verify", message: "systemd did not confirm the current Antigravity lookup" };
    } catch (error) {
      return { step: "verify", message: errorText(error) };
    }
  }

  // Reads back what systemd loaded, so a unit parsed differently from what was written is a failure.
  async function confirmRunning(name: string, texts: UnitTexts): Promise<StepFailure | undefined> {
    const units = unitNames(name);
    const service = await readUnit(units.service, POLICY_PROPERTIES);
    if (isFailure(service)) return service;
    const expected: [string, string, string][] = [
      [units.service, "LoadState", "loaded"],
      [units.service, "FragmentPath", unitPath(units.service)],
      [units.service, "StartLimitIntervalUSec", "0"],
    ];
    const actual = new Map<string, UnitState>([[units.service, service]]);
    let pauseMismatch: string | undefined;
    if (texts.timer === undefined) {
      expected.push(
        [units.service, "UnitFileState", "enabled"],
        [units.service, "Restart", "always"],
      );
      const pause = Number(/^RestartSec=(\d+)$/mu.exec(texts.service)?.[1]);
      if (timespanSeconds(service.get("RestartUSec") ?? "") !== pause) {
        pauseMismatch = `${units.service} RestartUSec=${String(service.get("RestartUSec"))} (expected ${String(pause)}s)`;
      }
    } else {
      const timer = await readUnit(units.timer);
      if (isFailure(timer)) return timer;
      actual.set(units.timer, timer);
      expected.push(
        [units.timer, "LoadState", "loaded"],
        [units.timer, "FragmentPath", unitPath(units.timer)],
        [units.timer, "UnitFileState", "enabled"],
        [units.timer, "ActiveState", "active"],
      );
    }
    const mismatches = expected
      .filter(([unit, property, value]) => actual.get(unit)?.get(property) !== value)
      .map(([unit, property, value]) => `${unit} ${property}=${String(actual.get(unit)?.get(property))} (expected ${value})`);
    if (pauseMismatch !== undefined) mismatches.push(pauseMismatch);
    if (texts.timer === undefined && !RUNNING_STATES.includes(service.get("ActiveState") ?? "")) {
      mismatches.push(`${units.service} ActiveState=${String(service.get("ActiveState"))} (expected active or activating)`);
    }
    return mismatches.length === 0
      ? undefined
      : { step: "verify", message: `systemd read the unit back differently: ${mismatches.join("; ")}` };
  }

  // Stops and disables every unit of the name, then checks that none of it is still running.
  async function stop(name: string, installed: Installed, guarded = false): Promise<StopFailure | undefined> {
    const units = unitNames(name);
    const hasTimer = installed.timer.get("LoadState") !== "not-found" || installed.texts?.timer !== undefined;
    const stopping = hasTimer ? [units.timer, units.service] : [units.service];
    const stopped = await systemctl("disable", "--now", ...(guarded ? ["--no-reload"] : []), "--", ...stopping);
    if (stopped.exitCode !== 0) {
      return {
        step: "stop",
        message: `systemctl --user disable --now ${stopping.join(" ")} exited ${String(stopped.exitCode)}: ${stopped.stderr.trim()}`,
        unitStopped: false,
      };
    }
    for (const unit of stopping) {
      const problem = await checkStop(unit);
      if (problem !== undefined) return problem;
    }
    return undefined;
  }

  async function checkStop(unit: string): Promise<StopFailure | undefined> {
    try {
      const state = await readUnit(unit);
      if (isFailure(state)) return { ...state, unitStopped: true };
      const activeState = state.get("ActiveState") ?? "";
      const mainProcess = state.get("MainPID") ?? "0";
      if (!STOPPED_STATES.includes(activeState) || mainProcess !== "0") {
        return { step: "stop", message: `${unit} is still ${activeState} with main pid ${mainProcess} after stopping`, unitStopped: false };
      }
      const reset = await resetFailed(unit, state);
      return reset === undefined ? undefined : { ...reset, unitStopped: true };
    } catch (error) {
      return { step: "read-state", message: errorText(error), unitStopped: true };
    }
  }

  async function resetFailed(unit: string, state: UnitState, signal?: AbortSignal): Promise<StepFailure | undefined> {
    if (state.get("ActiveState") !== "failed") return undefined;
    const reset = await runTool(SYSTEMCTL, ["--user", "reset-failed", "--", unit], signal);
    return reset.exitCode === 0 ? undefined
      : { step: "stop", message: `systemctl --user reset-failed ${unit} exited ${String(reset.exitCode)}: ${reset.stderr.trim()}` };
  }

  async function deleteUnits(name: string): Promise<StepFailure | undefined> {
    const units = unitNames(name);
    try {
      await rm(unitPath(units.service), { force: true });
      await rm(unitPath(units.timer), { force: true });
    } catch (error) {
      return { step: "delete", message: `${name} is stopped but its unit files could not be deleted: ${errorText(error)}` };
    }
    return reload();
  }

  async function confirmGone(name: string): Promise<StepFailure | undefined> {
    const units = unitNames(name);
    const leftovers: string[] = [];
    for (const unit of [units.service, units.timer]) {
      const state = await readUnit(unit);
      if (isFailure(state)) return state;
      if (state.get("LoadState") !== "not-found") leftovers.push(`${unit} LoadState=${String(state.get("LoadState"))}`);
      if (await exists(unitPath(unit))) leftovers.push(`${unitPath(unit)} exists`);
    }
    for (const wants of [join(unitDirectory, "default.target.wants", units.service), join(unitDirectory, "timers.target.wants", units.timer)]) {
      if (await exists(wants)) leftovers.push(`${wants} exists`);
    }
    return leftovers.length === 0
      ? undefined
      : { step: "verify-removal", message: `systemd still holds ${name}: ${leftovers.join("; ")}` };
  }

  // Undoes a registration that got past writing files; the note says what is left.
  async function undoRegister(name: string, installed: Installed & Readonly<{ texts: UnitTexts }>): Promise<string> {
    const stopped = await stop(name, installed);
    let deleted: StepFailure | undefined;
    try {
      deleted = await deleteUnits(name);
    } catch (error) {
      // Keep the pending definition readable while systemd may still cache it.
      const restored = await writeUnitFiles(name, installed.texts);
      if (restored !== undefined) throw new AggregateError([error, new Error(restored.message)], "unit cleanup and definition recovery failed", { cause: error });
      throw error;
    }
    const gone = deleted ?? (await confirmGone(name));
    const problems = [stopped, gone].filter((problem) => problem !== undefined).map((problem) => problem.message);
    return problems.length === 0 ? "nothing of it is left behind" : `cleanup was incomplete: ${problems.join("; ")}`;
  }

  // Runs after the running unit was stopped, so it must leave systemd in a stated state.
  async function restorePrevious(
    name: string,
    previous: UnitTexts,
    current: Installed,
    prior?: Installed,
  ): Promise<Readonly<{ state: PreviousJobState; note: string }>> {
    const loaded = current.service.get("LoadState") !== "not-found" || current.timer.get("LoadState") !== "not-found";
    const stopped = prior === undefined || loaded ? await stop(name, current, prior !== undefined) : undefined;
    if (stopped !== undefined) return { state: "lost", note: `the new unit could not be stopped: ${stopped.message}` };
    const written = prior === undefined ? await writeUnits(name, previous) : await writeUnitFiles(name, previous, true);
    if (written !== undefined) return { state: "lost", note: `restoring the previous unit failed: ${written.message}` };
    const started = prior === undefined ? await start(name, previous) : await restoreActivation(name, previous, prior);
    return started === undefined
      ? { state: "restored", note: "the previous unit and activation state were restored" }
      : { state: "lost", note: `the previous unit was restored but did not start: ${started.message}` };
  }

  async function restoreActivation(name: string, texts: UnitTexts, prior: Installed, recovery?: { signal: AbortSignal; guarded: boolean }): Promise<StepFailure | undefined> {
    const primary = texts.timer === undefined ? prior.service : prior.timer;
    const unit = texts.timer === undefined ? unitNames(name).service : unitNames(name).timer;
    const enabled = primary.get("UnitFileState");
    const active = RUNNING_STATES.includes(primary.get("ActiveState") ?? "");
    const restored = await activateOwned(name, texts, enabled, active, recovery);
    if (restored !== undefined) return restored;
    if (recovery !== undefined) {
      await waitForRecovery(recovery.signal, async () => {
        const state = await readUnit(unit, [], recovery.signal);
        return !isFailure(state) && recoveredActivation(state, enabled, active, unitPath(unit), texts.timer !== undefined) ? true : undefined;
      });
      return undefined;
    }
    const state = await readUnit(unit);
    return !isFailure(state) && (state.get("UnitFileState") === enabled || enabled === "" && state.get("UnitFileState") === "disabled")
      && RUNNING_STATES.includes(state.get("ActiveState") ?? "") === active
      ? undefined : { step: "restore", message: "systemd did not restore the previous activation state" };
  }

  async function waitForRecovery<Value>(signal: AbortSignal, check: () => Promise<Value | undefined>): Promise<Value> {
    while (true) {
      signal.throwIfAborted();
      const reading = await check();
      signal.throwIfAborted();
      if (reading !== undefined) return reading;
      await (options.pauseBetweenChecks?.() ?? pause(RECOVERY_CHECK_SPACING_MILLISECONDS, undefined, { signal }));
    }
  }

  // The prior files can still be loaded after disable. Wait for their activation to clear.
  async function recoverStopped(name: string, prior: Installed & { texts: UnitTexts }, guarded: boolean,
    failure: StepFailure): Promise<ServiceResult> {
    const signal = (options.deadline ?? AbortSignal.timeout)(RECOVERY_DEADLINE_MILLISECONDS);
    try {
      const current = await waitForRecovery(signal, async () => {
        const state = await readInstalled(name, guarded, signal);
        if (isFailure(state)) return undefined;
        const foreign = foreignUnit(name, state);
        if (foreign !== undefined) throw new Error(foreign.message);
        if (unitRunning(state.service) || unitRunning(state.timer)) throw new Error("Service started again before recovery");
        return isInactive(state) ? state : undefined;
      });
      if (guarded) await checkSources(name, current, true, signal);
      const actual = definitionsFor(name, current.texts);
      const expected = definitionsFor(name, prior.texts);
      if (guarded) await verifyOwnedDefinitions(actual, expected, true);
      else if (actual.some(definition => !expected.some(saved => saved.path === definition.path && saved.text === definition.text))) {
        throw new Error("The previous unit files changed after stopping");
      }
      const units = unitNames(name);
      const cleanup = await resetFailed(units.timer, current.timer, signal) ?? await resetFailed(units.service, current.service, signal);
      if (cleanup !== undefined) throw new Error(cleanup.message);
      signal.throwIfAborted();
      const written = actual.length === expected.length ? undefined : await writeUnitFiles(name, prior.texts, guarded);
      if (written !== undefined) throw new Error(written.message);
      const activation = await restoreActivation(name, prior.texts, prior, { signal, guarded });
      if (activation !== undefined) throw new Error(activation.message);
      return failed(name, failure, "the previous unit and activation state were restored", "restored");
    } catch (error) {
      const detail = signal.aborted ? "systemd did not confirm the previous activation before the recovery deadline" : errorText(error);
      return failed(name, failure, `could not restore the previous unit: ${detail}`, "lost");
    }
  }

  async function recoverGuarded(job: PreparedUnit, prior?: Installed): Promise<Readonly<{ state: PreviousJobState; note: string }>> {
    try {
      const current = await readInstalled(job.name, true);
      if (isFailure(current)) throw new Error(current.message);
      const inactive = isInactive(current);
      await checkSources(job.name, current, inactive);
      const actual = definitionsFor(job.name, current.texts);
      const known = [...definitionsFor(job.name, prior?.texts), ...definitionsFor(job.name, job.texts)];
      await verifyOwnedDefinitions(actual, known, true);
      if (current.texts === undefined && !inactive) throw new Error("No owned definition for the current activation");
      if (prior?.texts !== undefined) return await restorePrevious(job.name, prior.texts, current, prior);
      const stopped = isPresent(current) ? await stop(job.name, current, true) : undefined;
      const remaining = stopped ?? await deleteUnits(job.name) ?? await confirmGone(job.name);
      return remaining === undefined ? { state: "restored", note: "registration was removed" }
        : { state: "lost", note: remaining.message };
    } catch (error) { return { state: "lost", note: `guarded recovery stopped: ${errorText(error)}` }; }
  }

  async function inspectAntigravity(name: string, installed: Installed & { texts: UnitTexts }, active: boolean,
      definitions: readonly ServiceDefinition[], expected: NonNullable<ServiceInspectionOptions["antigravity"]>) {
    await verifyOwnedDefinitions(definitions, definitions);
    const state = installed.service;
    if (!active || state.get("NeedDaemonReload") !== "no" || !definitionHasAntigravity(installed.texts.service)) return { antigravityReady: false };
    const pair = await readAntigravityPaths(expected.paths, expected.path).catch(() => undefined);
    const ready = pair !== undefined && await antigravityReady(name, state, pair, expected.provenInvocation);
    const invocation = ready ? state.get("InvocationID") : undefined;
    return { antigravityReady: ready, ...(invocation === undefined ? {} : { antigravityInvocation: invocation }) };
  }

  async function checkReplacementOwnership(name: string, expected: readonly ServiceDefinition[]): Promise<StepFailure | undefined> {
    try {
      const current = await guardedState(name, expected, true);
      if (!isInactive(current)) throw new Error("Service started again before apply");
    } catch (error) {
      return { step: "ownership", message: errorText(error) };
    }
    return undefined;
  }

  function replacementStopFailure(name: string, prior: Installed & { texts: UnitTexts }, guarded: boolean,
    stopped: StopFailure): Promise<ServiceResult> | ServiceResult {
    return stopped.unitStopped ? recoverStopped(name, prior, guarded, stopped)
      : failed(name, stopped, "the old unit could not be stopped and may still be running; its definition was left as it was", "untouched");
  }

  async function inspect(target: ServiceTarget, reading?: ServiceInspectionOptions): Promise<ServiceInspection> {
    const name = serviceName(target);
    const unsupported = targetProblem(target, platform, "inspect") ?? unitNameProblem(name);
    if (unsupported !== undefined) return { status: "unreadable", name, message: unsupported };
    try {
      const expected = reading?.antigravity;
      const installed = await readInstalled(name, expected !== undefined);
      if ("step" in installed) return { status: "unreadable", name, message: installed.message };
      const stateProblem = systemdInspectionProblem(installed);
      if (stateProblem !== undefined) return { status: "unreadable", name, message: stateProblem };
      if (expected !== undefined) await checkSources(name, installed, true);
      if (!isPresent(installed)) return { status: "absent", name };
      const foreign = foreignUnit(name, installed);
      if (foreign !== undefined) return { status: "unreadable", name, message: foreign.message };
      if (installed.texts === undefined || installed.texts.service.trim() === "") {
        return { status: "unreadable", name, message: `${name} has no readable service definition at ${unitPath(unitNames(name).service)}` };
      }
      const hasTimer = installed.texts.timer !== undefined || installed.timer.get("LoadState") !== "not-found";
      if (hasTimer && (installed.texts.timer === undefined || installed.texts.timer.trim() === "")) {
        return { status: "unreadable", name, message: `${name} has no readable timer definition at ${unitPath(unitNames(name).timer)}` };
      }
      const definitions = definitionsFor(name, installed.texts);
      const loaded = inspectionLoaded(installed, hasTimer);
      const mainPid = Number(installed.service.get("MainPID"));
      const running = Number.isSafeInteger(mainPid) && mainPid > 0;
      const antigravity = expected === undefined ? {} : await inspectAntigravity(name, { ...installed, texts: installed.texts }, loaded && running, definitions, expected);
      return { status: "present", name, definitions, loaded, running, ...(running ? { pid: mainPid } : {}), ...antigravity };
    } catch (error) {
      if (error instanceof DOMException && error.name === "TimeoutError") throw error;
      return { status: "unreadable", name, message: `could not inspect ${name}: ${errorText(error)}` };
    }
  }

  return {
    async render(spec) {
      const name = serviceName(spec.target);
      try {
        const job = await prepare(spec, false);
        if ("outcome" in job) return { status: "refused", name, message: "message" in job ? job.message : `could not render ${name}` };
        return { status: "rendered", name, definitions: definitionsFor(name, job.texts),
          ...(job.pair === undefined ? {} : { environment: job.environment, ...antigravityRenderEvidence(job.pair) }) };
      } catch (error) {
        return { status: "refused", name, message: `could not render ${name}: ${errorText(error)}` };
      }
    },
    inspect,
    async register(spec, apply) {
      const job = await prepare(spec);
      if ("outcome" in job) return job;
      const installed = await readInstalled(job.name);
      if ("step" in installed) return failed(job.name, installed);
      if (isPresent(installed)) {
        const where = installed.service.get("FragmentPath") || installed.timer.get("FragmentPath") || unitPath(job.units.service);
        return refused(job.name, "already-registered", `${job.name} already exists (${where}); use replace`);
      }
      const staged = await stage(job);
      if (staged !== undefined) return failed(job.name, staged);
      const guarded = apply !== undefined || job.pair !== undefined;
      if (guarded) {
        const blocked = await revalidateServiceApply(apply, job.pair, async () => {
          const current = await guardedState(job.name, apply?.expectedDefinitions ?? []);
          if (isPresent(current)) throw new Error("Fresh registration has a prior definition");
        });
        if (blocked !== undefined) return refused(job.name, "replacement-blocked", blocked);
      }
      const started = await applyUnit(job, guarded);
      if (started === undefined) {
        return { outcome: "registered", name: job.name, definitionPath: unitPath(job.units.service), path: job.environment.PATH };
      }
      if (guarded) return failed(job.name, started, (await recoverGuarded(job)).note);
      const writtenState = { ...installed, texts: job.texts };
      return failed(job.name, started, await undoRegister(job.name, writtenState));
    },

    async replace(spec, beforeStop, apply) {
      const job = await prepare(spec);
      if ("outcome" in job) return job;
      const installed = await readInstalled(job.name);
      if ("step" in installed) return failed(job.name, installed, undefined, "untouched");
      if (!isPresent(installed)) return refused(job.name, "not-registered", `${job.name} is not registered; use register`);
      const foreign = foreignUnit(job.name, installed);
      if (foreign !== undefined) return failed(job.name, foreign, undefined, "untouched");
      if (installed.texts === undefined) {
        return failed(job.name, { step: "read", message: `${job.name} is loaded but has no unit file at ${unitPath(job.units.service)}` }, undefined, "untouched");
      }
      const guarded = apply !== undefined || job.pair !== undefined || definitionHasAntigravity(installed.texts.service);
      if (guarded && apply?.expectedDefinitions === undefined) return refused(job.name, "replacement-blocked", "Guarded replacement needs an accepted prior definition");
      const staged = await stage(job);
      if (staged !== undefined) return failed(job.name, staged, undefined, "untouched");
      const blocked = await beforeStop?.();
      if (blocked !== undefined) return refused(job.name, "replacement-blocked", blocked);
      let prior = installed;
      if (guarded) {
        const problem = await revalidateServiceApply(apply, job.pair, async () => {
          prior = await guardedState(job.name, apply?.expectedDefinitions ?? []);
          if (prior.texts === undefined) throw new Error("The owned unit disappeared during preparation");
        });
        if (problem !== undefined) return refused(job.name, "replacement-blocked", problem);
      }
      const loaded = prior.service.get("LoadState") !== "not-found" || prior.timer.get("LoadState") !== "not-found";
      const attemptedStop = !guarded || loaded;
      const previous = { ...prior, texts: prior.texts ?? installed.texts };
      const stopped = attemptedStop ? await stop(job.name, prior, guarded) : undefined;
      if (stopped !== undefined) return replacementStopFailure(job.name, previous, guarded, stopped);
      const ownershipFailure = guarded ? await checkReplacementOwnership(job.name, apply?.expectedDefinitions ?? []) : undefined;
      if (ownershipFailure !== undefined) {
        return attemptedStop ? recoverStopped(job.name, previous, guarded, ownershipFailure)
          : failed(job.name, ownershipFailure, undefined, "untouched");
      }
      const started = await applyUnit(job, guarded);
      if (started === undefined) {
        return { outcome: "replaced", name: job.name, definitionPath: unitPath(job.units.service), path: job.environment.PATH };
      }
      const current: Installed = { ...installed, texts: job.texts };
      const restore = guarded ? await recoverGuarded(job, prior) : await restorePrevious(job.name, installed.texts, current);
      return failed(job.name, started, restore.note, restore.state);
    },

    async remove(target: ServiceTarget) {
      const name = serviceName(target);
      const unsupported = targetProblem(target, platform, "remove");
      if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
      const badName = unitNameProblem(name);
      if (badName !== undefined) return refused(name, "invalid-spec", badName);
      const installed = await readInstalled(name);
      if ("step" in installed) return failed(name, installed);
      if (!isPresent(installed)) return refused(name, "not-registered", `${name} is not registered: no ${unitPath(`${name}.service`)} and systemd does not know it`);
      const foreign = foreignUnit(name, installed);
      if (foreign !== undefined) return failed(name, foreign);
      const problem = (await stop(name, installed)) ?? (await deleteUnits(name)) ?? (await confirmGone(name));
      if (problem !== undefined) return failed(name, problem);
      return { outcome: "removed", name, definitionPath: unitPath(`${name}.service`) };
    },

    async start(target: ServiceTarget, expected: readonly ServiceDefinition[]) {
      const name = serviceName(target);
      const unsupported = targetProblem(target, platform, "start");
      if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
      const badName = unitNameProblem(name);
      if (badName !== undefined) return refused(name, "invalid-spec", badName);
      const installed = await readInstalled(name);
      if ("step" in installed) return failed(name, installed);
      if (!isPresent(installed) || installed.texts === undefined) return refused(name, "not-registered", `${name} is not registered; use register`);
      const foreign = foreignUnit(name, installed);
      if (foreign !== undefined) return failed(name, foreign);
      const live = definitionsFor(name, installed.texts);
      if (live.length !== expected.length || !live.every((definition) => expected.some((wanted) => wanted.path === definition.path && wanted.text === definition.text))) {
        return failed(name, { step: "ownership", message: `${name} differs from the expected definition` });
      }
      const definitionPath = unitPath(`${name}.service`);
      const mainPid = Number(installed.service.get("MainPID"));
      const hasTimer = installed.texts.timer !== undefined;
      if (inspectionLoaded(installed, hasTimer) && Number.isSafeInteger(mainPid) && mainPid > 0) return { outcome: "started", name, definitionPath, alreadyRunning: true };
      const problem = await start(name, installed.texts);
      return problem === undefined ? { outcome: "started", name, definitionPath } : failed(name, problem);
    },
  };
}

function inspectionLoaded(installed: Installed, hasTimer: boolean): boolean {
  const primary = hasTimer ? installed.timer : installed.service;
  const enabled = primary.get("UnitFileState") === "enabled" || primary.get("UnitFileState") === "enabled-runtime";
  // An inactive timer never fires, even if its unit file is enabled.
  return installed.service.get("LoadState") === "loaded" && primary.get("LoadState") === "loaded" && enabled
    && (!hasTimer || primary.get("ActiveState") === "active");
}

function systemdInspectionProblem(installed: Installed): string | undefined {
  const loadStates = ["loaded", "not-found", "masked", "error", "bad-setting"];
  const fileStates = ["enabled", "enabled-runtime", "linked", "linked-runtime", "alias", "masked", "masked-runtime", "static", "disabled", "indirect", "generated", "transient"];
  const activeStates = ["active", "reloading", "inactive", "failed", "activating", "deactivating", "maintenance", "refreshing"];
  for (const [kind, state] of [["service", installed.service], ["timer", installed.timer]] as const) {
    const load = state.get("LoadState");
    const file = state.get("UnitFileState");
    if (load === undefined || !loadStates.includes(load)) return `${kind} has an unknown LoadState: ${String(load)}`;
    if (!(load === "not-found" && file === "") && (file === undefined || !fileStates.includes(file))) {
      return `${kind} has an unknown UnitFileState: ${String(file)}`;
    }
    const active = state.get("ActiveState");
    if (active === undefined || !activeStates.includes(active)) return `${kind} has an unknown ActiveState: ${String(active)}`;
  }
  const mainPid = installed.service.get("MainPID");
  if (mainPid === undefined || !/^\d+$/u.test(mainPid) || !Number.isSafeInteger(Number(mainPid))) return `service has an invalid MainPID: ${String(mainPid)}`;
  return undefined;
}

function targetProblem(target: ServiceTarget, platform: NodeJS.Platform, verb: string): string | undefined {
  if (target.kind !== "systemd-user") return `the systemd module cannot ${verb} a ${target.kind} target`;
  if (platform !== "linux") return `systemd user units can only be managed on Linux, not ${platform}`;
  return undefined;
}

// A newline would end the unit line early and let the rest of the value become a new directive.
function hasControlCharacter(value: string): boolean {
  return [...value].some((character) => {
    const code = character.codePointAt(0) ?? 0;
    return code < 0x20 || code === 0x7f;
  });
}

function unitNameProblem(name: string): string | undefined {
  if (!UNIT_NAME_PATTERN.test(name)) {
    return `unit name "${name}" must start with a letter or digit and hold only letters, digits, ".", "_" and "-"`;
  }
  if (UNIT_TYPE_SUFFIX.test(name)) return `unit name "${name}" must not carry a unit type suffix; the module adds .service`;
  if (name.length > UNIT_NAME_LIMIT) return `unit name "${name}" is longer than ${String(UNIT_NAME_LIMIT)} characters`;
  return undefined;
}

function validate(spec: ServiceSpec, platform: NodeJS.Platform): ServiceResult | undefined {
  const name = serviceName(spec.target);
  const unsupported = targetProblem(spec.target, platform, "register");
  if (unsupported !== undefined) return refused(name, "unsupported-target", unsupported);
  const allowedKeys: readonly string[] = SERVICE_ENVIRONMENT_KEYS;
  const written = [spec.program, ...spec.arguments, spec.pathLead ?? "", spec.workingDirectory, spec.logPath ?? "", spec.logNode ?? "", ...Object.values(spec.environment)];
  const problems = [
    antigravityPathProblem(spec),
    unitNameProblem(name),
    isAbsolute(spec.program) ? undefined : "program must be an absolute path",
    pathLeadProblem(spec, { dirname, isAbsolute }, ":"),
    isAbsolute(spec.workingDirectory) ? undefined : "workingDirectory must be an absolute path",
    spec.logPath === undefined || isAbsolute(spec.logPath) ? undefined : "logPath must be an absolute path",
    spec.logNode === undefined || isAbsolute(spec.logNode) ? undefined : "logNode must be an absolute path",
    written.some(hasControlCharacter) ? "program, arguments, paths and environment values must not hold control characters" : undefined,
    "PATH" in spec.environment ? "environment must not set PATH; it is built from agentCommands" : undefined,
    ...Object.keys(spec.environment)
      .filter((key) => key !== "PATH" && !allowedKeys.includes(key))
      .map((key) => `environment key "${key}" is not one a service may persist (${allowedKeys.join(", ")})`),
    spec.run.kind === "every" && !(Number.isSafeInteger(spec.run.intervalSeconds) && spec.run.intervalSeconds > 0)
      ? "run.intervalSeconds must be a positive whole number"
      : undefined,
    spec.run.kind === "always"
    && spec.run.restartThrottleSeconds !== undefined
    && !(Number.isSafeInteger(spec.run.restartThrottleSeconds) && spec.run.restartThrottleSeconds > 0)
      ? "run.restartThrottleSeconds must be a positive whole number"
      : undefined,
  ].filter((problem) => problem !== undefined);
  return problems.length === 0 ? undefined : refused(name, "invalid-spec", problems.join("; "));
}

function renderService(name: string, spec: ServiceSpec, environment: Readonly<Record<string, string> & { PATH: string }>): string {
  const always = spec.run.kind === "always";
  const check = spec.antigravityPaths === undefined ? [] : antigravityCheckCommand(environment.PATH, spec.antigravityPaths);
  const unsetKeys = spec.antigravityPaths === undefined ? [AGY_PATH_KEY, AGY_LAUNCHER_PATH_KEY]
    : spec.antigravityPaths.launcher === undefined ? [AGY_LAUNCHER_PATH_KEY] : [];
  return [
    "[Unit]",
    `Description=Cairn service ${name}`,
    // The default start rate limit parks a unit that keeps failing in "failed" for good.
    "StartLimitIntervalSec=0",
    "",
    "[Service]",
    `Type=${always ? "simple" : "oneshot"}`,
    systemdExecStartLine(commandLine(spec)),
    `WorkingDirectory=${literal(spec.workingDirectory)}`,
    ...Object.entries(environment).map(([key, value]) => `Environment=${quoted(`${key}=${value}`)}`),
    ...(unsetKeys.length === 0 ? [] : [`UnsetEnvironment=${unsetKeys.join(" ")}`]),
    ...(check.length === 0 ? [] : [`ExecStartPre=:${check[0]} ${check.slice(1).map(quoted).join(" ")}`]),
    ...(spec.run.kind === "always"
      ? ["Restart=always", `RestartSec=${String(spec.run.restartThrottleSeconds === undefined ? SYSTEMD_RESTART_PAUSE_SECONDS : THROTTLED_RESTART_PAUSE_SECONDS)}`]
      : []),
    ...(always ? ["", "[Install]", "WantedBy=default.target"] : []),
    "",
  ].join("\n");
}

function commandLine(spec: ServiceSpec): readonly string[] {
  const direct = serviceCommand(spec);
  if (spec.run.kind !== "always" || spec.run.restartThrottleSeconds === undefined) return direct;
  return [POSIX_SHELL, "-c", THROTTLE_WRAPPER_SCRIPT, THROTTLE_WRAPPER_NAME, String(spec.run.restartThrottleSeconds), ...direct];
}

function renderTimer(name: string, intervalSeconds: number): string {
  return [
    "[Unit]",
    `Description=Cairn schedule for ${name}`,
    "",
    "[Timer]",
    "OnActiveSec=0",
    `OnUnitActiveSec=${String(intervalSeconds)}s`,
    "AccuracySec=1s",
    "",
    "[Install]",
    "WantedBy=timers.target",
    "",
  ].join("\n");
}

/** A value systemd reads verbatim apart from `%` specifiers. */
function literal(value: string): string {
  return value.replaceAll("%", "%%");
}

/** A double-quoted word: systemd unescapes backslashes and quotes inside and expands `%` specifiers. */
function quoted(value: string): string {
  return `"${literal(value.replaceAll("\\", "\\\\").replaceAll("\"", "\\\""))}"`;
}

/** The unit's ExecStart line for these command words; reading a line back is checked against it. */
export function systemdExecStartLine(words: readonly string[]): string {
  return `ExecStart=${words.map(commandWord).join(" ")}`;
}

/** An ExecStart word, which also expands `$NAME` from the environment. */
function commandWord(value: string): string {
  // A replacer function, because "$$" in a replacement string means a single "$".
  return quoted(value).replaceAll("$", () => "$$");
}

/** Seconds in a span as systemctl prints it ("10s", "5min", "1min 30s"); undefined when unreadable. */
function timespanSeconds(text: string): number | undefined {
  if (text.trim() === "") return undefined;
  let total = 0;
  for (const part of text.trim().split(/\s+/u)) {
    const match = /^(\d+)([a-z]+)$/u.exec(part);
    const unitSeconds = match === null ? undefined : TIMESPAN_UNIT_SECONDS.get(match[2] ?? "");
    if (match === null || unitSeconds === undefined) return undefined;
    total += Number(match[1]) * unitSeconds;
  }
  return total;
}

function isFailure<Value extends object>(value: Value | StepFailure): value is StepFailure {
  return "step" in value;
}

function parseProperties(stdout: string, properties: readonly string[], source: string): UnitState | StepFailure {
  const values = new Map<string, string>();
  const repeated = new Set<string>();
  for (const line of stdout.split("\n")) {
    if (line.trim() === "") continue;
    const separator = line.indexOf("=");
    if (separator <= 0) return { step: "read-state", message: `${source} printed an unreadable line: ${JSON.stringify(line)}` };
    const key = line.slice(0, separator);
    if (values.has(key)) repeated.add(key);
    values.set(key, line.slice(separator + 1));
  }
  const missing = properties.filter((property) => !values.has(property));
  if (missing.length > 0 || repeated.size > 0) {
    return {
      step: "read-state",
      message: `${source} did not print exactly one of each property (missing ${missing.join(", ") || "none"}; repeated ${[...repeated].join(", ") || "none"})`,
    };
  }
  return values;
}

async function readText(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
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

function failed(name: string, failure: StepFailure, note?: string, previousJob?: PreviousJobState): ServiceResult {
  const message = note === undefined ? failure.message : `${failure.message}; ${note}`;
  return previousJob === undefined
    ? { outcome: "failed", name, step: failure.step, message }
    : { outcome: "failed", name, step: failure.step, message, previousJob };
}

function boundedToolRunner(options: SystemdUserServiceOptions): (executable: string, argumentList: readonly string[], signal?: AbortSignal) => Promise<ToolRun> {
  const milliseconds = options.toolTimeoutMilliseconds ?? 15_000;
  if (!Number.isFinite(milliseconds) || milliseconds <= 0) throw new RangeError("systemd tool deadline must be positive and finite");
  const schedule = options.toolClock?.schedule.bind(options.toolClock) ?? ((callback: () => void, delay: number) => {
    const timer = setTimeout(callback, delay);
    return () => clearTimeout(timer);
  });
  return (executable, argumentList, signal) => new Promise<ToolRun>((settle, reject) => {
    signal?.throwIfAborted();
    let child: ChildProcess | undefined;
    let finished = false;
    const interrupt = (reason: unknown): void => {
      if (finished) return;
      if (child?.pid !== undefined) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") {
            complete(error);
            return;
          }
        }
      }
      complete(reason);
    };
    const onAbort = () => interrupt(signal?.reason);
    const cancel = schedule(() => {
      const command = argumentList[0] === "--user" ? argumentList[1] : argumentList[0];
      interrupt(new DOMException(`${executable} ${command ?? "run"} timed out`, "TimeoutError"));
    }, milliseconds);
    const complete = (error: unknown, result?: ToolRun): void => {
      if (finished) return;
      finished = true;
      cancel();
      signal?.removeEventListener("abort", onAbort);
      if (error !== undefined) reject(error instanceof Error ? error : new Error(typeof error === "string" ? error : "systemd tool failed", { cause: error }));
      else if (result !== undefined) settle(result);
      else reject(new Error("systemd tool returned no result"));
    };
    signal?.addEventListener("abort", onAbort, { once: true });
    try {
      if (options.runTool !== undefined) {
        options.runTool(executable, argumentList).then((result) => complete(undefined, result), (error: unknown) => complete(error));
      } else {
        child = runToolProcess(executable, argumentList, complete);
      }
    } catch (error) { complete(error); }
  });
}

function runToolProcess(executable: string, argumentList: readonly string[], complete: (error: unknown, result?: ToolRun) => void): ChildProcess {
  // ssh and wsl.exe can omit the runtime directory needed to reach the user manager.
  const runtimeDirectory = process.env.XDG_RUNTIME_DIR ?? `/run/user/${String(process.getuid?.() ?? "")}`;
  const environment = { ...process.env, LC_ALL: "C", SYSTEMD_PAGER: "", XDG_RUNTIME_DIR: runtimeDirectory };
  const child = spawn(executable, [...argumentList], { env: environment, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  const append = (text: string, output: "stdout" | "stderr"): void => {
    if (output === "stdout") stdout += text;
    else stderr += text;
    if (Buffer.byteLength(stdout) > 1_048_576 || Buffer.byteLength(stderr) > 1_048_576) {
      try { if (child.pid !== undefined) process.kill(-child.pid, "SIGKILL"); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "ESRCH") { complete(error); return; } }
      complete(new Error(`${executable} output limit exceeded`));
    }
  };
  child.stdout?.setEncoding("utf8").on("data", (text: string) => append(text, "stdout"));
  child.stderr?.setEncoding("utf8").on("data", (text: string) => append(text, "stderr"));
  child.once("error", (error) => complete(undefined, { exitCode: 1, stdout, stderr: error.message }));
  child.once("close", (exitCode, signal) => complete(undefined, { exitCode: exitCode ?? 1, stdout,
    stderr: signal !== null && stderr === "" ? `${executable} ended with ${signal}` : stderr }));
  return child;
}
