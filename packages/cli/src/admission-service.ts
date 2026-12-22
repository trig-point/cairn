import { spawn } from "node:child_process";
import { isAbsolute } from "node:path";
import { CONNECTOR_SUPERVISOR_EXECUTABLES, resolveConfigFilePath } from "@cairn/contract/config";
import { deliverChildInput, enabledTaskDefinitions, systemPowerShell, legacyWindowsTaskDefinitions, windowsTaskAssetHealthy, stopTaskJobLines, jobWaitUntilGoneLines, parseWindowsTaskName, readTaskJobProcesses, serviceName, serviceProgramArguments, taskProgramProcessId, windowsCommandLineArguments, type ServiceDefinition, type ServiceManager, type ServiceSpec, type ServiceTarget, type TaskJobReading } from "@cairn/host-service";

export type AdmissionCommand = (program: string, args: readonly string[], input?: string) => Promise<{ code: number; stdout: string; stderr?: string }>;
/** Reads the processes in a Windows task's job. */
export type TaskProcessReader = (taskName: string) => Promise<TaskJobReading>;
export type OwnedSidecarTarget = Extract<ServiceTarget, { kind: "launchd" | "windows-task" }>;
export type OwnedSidecar = Readonly<{
  target: OwnedSidecarTarget;
  definitions: readonly ServiceDefinition[];
  environment: NodeJS.ProcessEnv;
  programArguments: readonly string[];
  loaded: boolean;
  running: boolean;
  processFree: boolean;
  processIds?: readonly number[];
  pid?: number;
  /** A running Windows sidecar's command line as Windows split it: the program, then the arguments it really started with. */
  runningProgramArguments?: readonly string[];
}>;

export const runAdmissionCommand: AdmissionCommand = (program, args, input) => new Promise((settle, reject) => {
  const child = spawn(program === "powershell.exe" ? systemPowerShell() : program, [...args], { stdio: ["pipe", "pipe", "pipe"], timeout: 60_000, windowsHide: true });
  let stdout = "";
  let stderr = "";
  child.stderr.setEncoding("utf8");
  child.stderr.on("data", (chunk: string) => { stderr = (stderr + chunk).slice(0, 2_000_000); });
  child.stdout.setEncoding("utf8");
  child.stdout.on("data", (chunk: string) => { stdout += chunk; if (stdout.length > 2_000_000) child.kill(); });
  const delivered = deliverChildInput(child.stdin, input);
  child.on("error", () => reject(new Error("service command failed")));
  child.on("close", (code) => {
    void delivered.then((inputError) => inputError === undefined ? settle({ code: code ?? -1, stdout, stderr }) : reject(new Error("service command failed")));
  });
});

/** One-to-one: both sides name each path once, and every path carries the same bytes on both sides. */
export function equalDefinitions(left: readonly ServiceDefinition[], right: readonly ServiceDefinition[]): boolean {
  if (left.length === 0 || left.length !== right.length || !uniquePaths(left) || !uniquePaths(right)) return false;
  return left.every((definition) => right.find((current) => current.path === definition.path)?.text === definition.text);
}
const NORMAL_TASK_PRIORITY = `Task/Settings/Priority=${Buffer.from("4").toString("base64")}`;
const DEFAULT_TASK_PRIORITY = `Task/Settings/Priority=${Buffer.from("7").toString("base64")}`;

/** Admission can resume against the previous action and priority while the live task still matches its record. */
function acceptsRendered(recorded: readonly ServiceDefinition[], rendered: readonly ServiceDefinition[]): boolean {
  const previous = legacyWindowsTaskDefinitions(rendered);
  const forms = previous === undefined ? [rendered] : [rendered, previous];
  return forms.some(definitions => {
    if (equalDefinitions(recorded, definitions)) return true;
    const belowNormal = definitions.map(definition => {
      if (!definition.path.startsWith("windows-task:\\")) return definition;
      const text = definition.text.split("\n").map(line => line === NORMAL_TASK_PRIORITY ? DEFAULT_TASK_PRIORITY : line).join("\n");
      return { ...definition, text };
    });
    return equalDefinitions(recorded, belowNormal);
  });
}
function uniquePaths(definitions: readonly ServiceDefinition[]): boolean { return new Set(definitions.map((definition) => definition.path)).size === definitions.length; }

/** What an operator runs to stop, start or restart only the owned sidecar on its host's supervisor. */
export function ownedSidecarCommands(target: OwnedSidecarTarget): Readonly<{ stop: string; start: (definitionPath: string) => string; restart: string }> {
  if (target.kind === "windows-task") {
    const name = parseWindowsTaskName(target.taskName);
    if (typeof name !== "string") throw new Error(name.message);
    const task = `-TaskPath '\\' -TaskName '${name}'`;
    const wait = jobWaitUntilGoneLines(name);
    const start = `${wait}; Enable-ScheduledTask ${task}; Start-ScheduledTask ${task}`;
    return {
      stop: `Disable-ScheduledTask ${task}; Stop-ScheduledTask ${task}`,
      start: () => `& { $ErrorActionPreference = 'Stop'; ${start} }`,
      restart: `& {
  $ErrorActionPreference = 'Stop'
  $restartFailure = $null
  $graceful = $null
  try {
    Disable-ScheduledTask ${task} | Out-Null
    ${stopTaskJobLines(name, `Stop-ScheduledTask ${task}`)}
    if ($active -ne 0) { throw "Sidecar job still holds $active processes" }
    ${start} | Out-Null
  } catch { $restartFailure = $_ }
  finally {
    if ($null -ne $graceful) { [Console]::Error.WriteLine("Graceful stop: " + $graceful.outcome + $(if ($graceful.message) { ": " + $graceful.message })) }
    try { Enable-ScheduledTask ${task} | Out-Null }
    catch { [Console]::Error.WriteLine("Task enable failed: " + $_.Exception.Message); if ($null -eq $restartFailure) { $restartFailure = $_ } }
    try {
      $resultingTask = Get-ScheduledTask ${task} -ErrorAction Stop
      if ($null -eq $resultingTask -or $null -eq $resultingTask.Settings.Enabled) { throw 'Task enabled state missing' }
      [Console]::Error.WriteLine("Task state: " + $resultingTask.State + "; enabled=" + $resultingTask.Settings.Enabled)
      if (-not $resultingTask.Settings.Enabled -and $null -eq $restartFailure) { throw 'Task remains disabled' }
    } catch {
      [Console]::Error.WriteLine("Task state unreadable: " + $_.Exception.Message)
      if ($null -eq $restartFailure) { $restartFailure = $_ }
    }
  }
  if ($null -ne $restartFailure) { throw $restartFailure }
}`,
    };
  }
  const domain = `gui/${process.getuid?.()}`;
  return {
    stop: `launchctl bootout ${domain}/${target.label}`,
    start: (definitionPath) => `launchctl bootstrap ${domain} '${definitionPath.replace(/'/gu, "'\\''")}'`,
    restart: `launchctl kickstart -k ${domain}/${target.label}`,
  };
}

/** `expected` is the sidecar spec the host install registers; a Windows task is refused without it. */
export async function inspectOwnedSidecar(manager: ServiceManager, service: { target: ServiceTarget; definitions: readonly ServiceDefinition[] }, configPath: string, command: AdmissionCommand = runAdmissionCommand, expected?: ServiceSpec, taskProcesses: TaskProcessReader = readTaskJobProcesses): Promise<OwnedSidecar> {
  if (service.target.kind === "windows-task") return inspectOwnedSidecarTask(manager, { target: service.target, definitions: service.definitions }, configPath, expected, taskProcesses);
  if (service.target.kind !== "launchd" || service.definitions.length !== 1) throw new Error("service ownership unconfirmed");
  const current = await manager.inspect(service.target);
  if (current.status !== "present" || !equalDefinitions(service.definitions, current.definitions)) throw new Error("service definition changed or unreadable");
  const converted = await command("/usr/bin/plutil", ["-convert", "json", "-o", "-", "--", "-"], service.definitions[0]!.text);
  if (converted.code !== 0) throw new Error("service environment unconfirmed");
  const definition: unknown = JSON.parse(converted.stdout);
  const { logged, ...parsed } = parseDefinition(definition, service.target.label);
  if (resolveConfigFilePath(parsed.environment) !== configPath) throw new Error("service config path disagrees");
  const running = current.loaded && current.running ? await runningServiceProcess(command, service.target.label, logged) : undefined;
  // Read after the job and its child, so a child the runner has just spawned is already in the inventory.
  const pids = await processList(command, ["-u", String(process.getuid?.()), "-f", escapePattern(parsed.programArguments[1]!)]);
  const base = { target: service.target, definitions: current.definitions, ...parsed, loaded: current.loaded, running: current.running, processFree: pids.length === 0 };
  if (running === undefined) return base;
  if (!pids.includes(running.jobPid) || !pids.includes(running.pid)) throw new Error("running service process unconfirmed");
  return { ...base, pid: running.pid, processIds: logged ? pids.filter((pid) => pid !== running.jobPid) : pids };
}

/** Thrown while a logged job's runner has not yet spawned the sidecar. */
export class ServiceProcessStarting extends Error {
  constructor() { super("running service process unconfirmed"); }
}

async function runningServiceProcess(command: AdmissionCommand, label: string, logged: boolean): Promise<{ jobPid: number; pid: number }> {
  const status = await command(CONNECTOR_SUPERVISOR_EXECUTABLES.launchd, ["print", `gui/${process.getuid?.()}/${label}`]);
  const jobPid = status.code === 0 ? Number(/^\s*pid = (\d+)\s*$/mu.exec(status.stdout)?.[1]) : NaN;
  if (!Number.isSafeInteger(jobPid)) throw new Error("running service process unconfirmed");
  if (!logged) return { jobPid, pid: jobPid };
  // The job's process is the log runner, whose argv also names the entrypoint; the sidecar is its only child.
  const children = await processList(command, ["-P", String(jobPid)]);
  if (children.length === 0) throw new ServiceProcessStarting();
  if (children.length !== 1) throw new Error("running service process unconfirmed");
  return { jobPid, pid: children[0]! };
}

async function processList(command: AdmissionCommand, args: readonly string[]): Promise<readonly number[]> {
  const inventory = await command("/usr/bin/pgrep", args);
  if (![0, 1].includes(inventory.code) || (inventory.code === 1 && inventory.stdout.trim() !== "")) throw new Error("process inventory unconfirmed");
  const pids = inventory.stdout.trim() === "" ? [] : inventory.stdout.trim().split(/\s+/u).map(Number);
  if (pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0) || (inventory.code === 0 && pids.length === 0)) throw new Error("process inventory incomplete");
  return pids;
}

/**
 * A Windows task's launcher is a script, so its meaning is never parsed. The recorded definitions
 * must equal, byte for byte, both what the manager renders for the sidecar spec the install would
 * register and what Task Scheduler holds now; the values then come from that spec. The pid is the
 * spec's program as the launcher started it in the task's job, and only a job no process holds
 * confirms a stopped sidecar.
 */
async function inspectOwnedSidecarTask(manager: ServiceManager, service: { target: Extract<ServiceTarget, { kind: "windows-task" }>; definitions: readonly ServiceDefinition[] }, configPath: string, expected: ServiceSpec | undefined, taskProcesses: TaskProcessReader): Promise<OwnedSidecar> {
  if (expected === undefined || serviceName(expected.target) !== service.target.taskName || service.definitions.length !== 2) throw new Error("service ownership unconfirmed");
  const rendered = await manager.render(expected);
  if (rendered.status !== "rendered" || !acceptsRendered(service.definitions, rendered.definitions)) throw new Error("service definition unqualified");
  const current = await manager.inspect(service.target);
  // A stopped task is a disabled one, which reads back with only its Enabled setting changed.
  const live = current.status === "present" && !current.loaded ? enabledTaskDefinitions(current.definitions) : current.status === "present" ? current.definitions : [];
  if (current.status !== "present" || !equalDefinitions(service.definitions, live)) throw new Error("service definition changed or unreadable");
  if (!windowsTaskAssetHealthy(live, current.assetHealth)) throw new Error("service host file unhealthy");
  const home = expected.environment.HOME;
  if (home === undefined) throw new Error("service environment unqualified");
  const environment: NodeJS.ProcessEnv = { ...expected.environment, USERPROFILE: home };
  if (resolveConfigFilePath(environment) !== configPath) throw new Error("service config path disagrees");
  const inventory = await taskProcesses(service.target.taskName);
  if ("failure" in inventory) throw new Error("process inventory unconfirmed");
  const base = { target: service.target, definitions: live, environment, programArguments: [expected.program, ...expected.arguments], loaded: current.loaded, running: current.running, processFree: inventory.job === "absent" };
  if (!current.loaded || !current.running) return base;
  const launcherPath = live.find((definition) => !definition.path.startsWith("windows-task:"))?.path;
  const pid = launcherPath === undefined ? undefined : taskProgramProcessId(inventory, {
    launcherPath, program: expected.program, arguments: expected.arguments, ...(expected.releaseLink === undefined ? {} : { releaseLink: expected.releaseLink }),
  });
  if (pid === undefined) throw new Error("running service process unconfirmed");
  const processes = inventory.job === "present" ? inventory.processes : [];
  const running = processes.find((entry) => entry.pid === pid);
  return { ...base, pid, processIds: processes.map((entry) => entry.pid), ...(running === undefined ? {} : { runningProgramArguments: windowsCommandLineArguments(running.commandLine) }) };
}

function parseDefinition(value: unknown, label: string): { environment: NodeJS.ProcessEnv; programArguments: readonly string[]; logged: boolean } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw new Error("service definition invalid");
  const record = value as Record<string, unknown>;
  const declared: unknown = record.ProgramArguments;
  if (record.Label !== label || !Array.isArray(declared) || !declared.every((part: unknown) => typeof part === "string")) throw new Error("service command unqualified");
  const programArguments = serviceProgramArguments(declared);
  if (programArguments?.length !== 2 || !programArguments.every(isAbsolute)
    || (programArguments !== declared && (!isAbsolute(declared[0] ?? "") || (record.Program !== undefined && record.Program !== declared[0])))) throw new Error("service command unqualified");
  if (!programArguments[1]!.endsWith("/packages/sidecar/dist/bin.js")) throw new Error("service entrypoint unqualified");
  if (typeof record.EnvironmentVariables !== "object" || record.EnvironmentVariables === null || Array.isArray(record.EnvironmentVariables)) throw new Error("service environment missing");
  const environment = record.EnvironmentVariables as Record<string, unknown>;
  if (!Object.values(environment).every((part) => typeof part === "string") || typeof environment.HOME !== "string" || !isAbsolute(environment.HOME) || typeof environment.XDG_CONFIG_HOME !== "string" || !isAbsolute(environment.XDG_CONFIG_HOME)) throw new Error("service environment unqualified");
  return { environment: { ...environment } as NodeJS.ProcessEnv, programArguments, logged: programArguments !== declared };
}
function escapePattern(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"); }

/** On Windows no signal reaches the sidecar; it watches for the request file, so writing that was the trigger. */
export async function signalOwnedSidecar(service: OwnedSidecar, command: AdmissionCommand = runAdmissionCommand): Promise<boolean> {
  if (!service.loaded || !service.running || service.pid === undefined) return false;
  if (service.target.kind === "windows-task") return true;
  return (await command(CONNECTOR_SUPERVISOR_EXECUTABLES.launchd, ["kill", "SIGHUP", `gui/${process.getuid?.()}/${service.target.label}`])).code === 0;
}
