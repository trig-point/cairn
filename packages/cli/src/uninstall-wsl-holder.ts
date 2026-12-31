import { readFile, rm } from "node:fs/promises";
import { win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { createDockerBackendSelector, enabledTaskDefinitions, serviceName, windowsTaskAssetHealthy, type ServiceDefinition, type ServiceManager, type ServiceSpec, type ToolRun } from "@cairn/host-service";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { WSL_HOLDER_START_MILLISECONDS } from "./outside-command-limits.ts";
import { entryAt } from "./uninstall-files.ts";
import { quoted } from "./uninstall-state.ts";

const KEPT_WSL_TASK = "kept-model-gateways-wsl";
const TASK_PATH = `\\${KEPT_WSL_TASK}`;
const TARGET = { kind: "windows-task", taskName: KEPT_WSL_TASK } as const;
const START_POLL_MS = 250;
const HOLDER_SCRIPT = "sleep infinity & wait";

type WslDocker = Readonly<{ distribution: string; socket: string }>;
export type KeptWslTask = WslDocker & Readonly<{ name: typeof KEPT_WSL_TASK; definitions: readonly ServiceDefinition[] }>;
export type KeptWslRuntime = Readonly<{
  program: () => string;
  run: (program: string, args: readonly string[], signal?: AbortSignal) => Promise<ToolRun & { spawnErrorCode?: string }>;
  manager: (folder: string) => Pick<ServiceManager, "inspect" | "render" | "register" | "start" | "remove">;
  clock?: Pick<AdmissionClock, "now" | "wait">;
}>;

type Container = Readonly<{ name: string; id: string }>;
const distributionName = (name: unknown): name is string => typeof name === "string" && name.trim() === name && name.length > 0 && !/["\p{Cc}]/u.test(name);
const unixSocket = (address: unknown): address is string => typeof address === "string" && /^unix:\/\/\/[^"\p{Cc}]+$/u.test(address);
const distroArgs = (distribution: string): string[] => ["--distribution", distribution, "--exec"];
const unsetDockerEnvironment = ["env", "-u", "DOCKER_HOST", "-u", "DOCKER_CONTEXT"];
export const wslHolderArguments = (taskName: string): readonly string[] => ["sh", "-c", HOLDER_SCRIPT, taskName];

export async function verifyWslDockerRoute(runtime: KeptWslRuntime, saved: WslDocker, environment: NodeJS.ProcessEnv, signal: AbortSignal): Promise<string | undefined> {
  const expected = `${saved.distribution} at ${saved.socket}`;
  if (environment.DOCKER_HOST || environment.DOCKER_CONTEXT || process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT) {
    return `Clear DOCKER_HOST and DOCKER_CONTEXT to use kept Docker in ${expected}.`;
  }
  const context = ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"];
  const native = await runtime.run("docker", context, signal);
  const noNative = native.spawnErrorCode === "ENOENT";
  if (!noNative && (native.exitCode !== 0 || !/^npipe:\/{2,4}\.\/pipe\/[^\r\n]+$/u.test(native.stdout.trim()))) {
    return `Cannot verify native Docker before using ${expected}.`;
  }
  const program = runtime.program();
  const distro = await runtime.run(program, ["--exec", "printenv", "WSL_DISTRO_NAME"], signal);
  if (distro.exitCode !== 0 || distro.stdout.trim() !== saved.distribution) return `The default WSL distribution must be ${saved.distribution} to use the kept gateways.`;
  const ambient = await runtime.run(program, ["--exec", "printenv", "DOCKER_HOST", "DOCKER_CONTEXT"], signal);
  const socket = await runtime.run(program, ["--exec", "docker", ...context], signal);
  if (signal.aborted || ambient.exitCode !== 1 || ambient.stdout.trim() !== "" || socket.exitCode !== 0 || socket.stdout.trim() !== saved.socket) {
    return `The default Docker socket in ${saved.distribution} must be ${saved.socket} without Docker overrides.`;
  }
  const selected = await createDockerBackendSelector((executable, args) =>
    executable === "docker" && noNative ? Promise.resolve(native) : runtime.run(executable === "docker" ? executable : program, args, signal))();
  if (signal.aborted || selected.native.exitCode === 124) return `Cannot verify native Docker before using ${expected}.`;
  if (selected.backend === "native") return `Native Docker shadows kept Docker in ${expected}. Stop native Docker, then retry.`;
  if (selected.backend !== "wsl") return `Default Docker in ${expected} did not answer. Start Docker, then retry.`;
  return undefined;
}

export const keptWslDockerArguments = ({ distribution, socket }: WslDocker): string[] =>
  [...distroArgs(distribution), ...unsetDockerEnvironment, "docker", "--host", socket];
export const keptWslDockerCommand = ({ distribution, socket }: WslDocker): string =>
  `wsl.exe --distribution ${quoted(distribution, "win32")} --exec ${unsetDockerEnvironment.join(" ")} docker --host ${quoted(socket, "win32")}`;
export const keptWslRemoval = [`schtasks.exe /Change /TN '${TASK_PATH}' /Disable`, `schtasks.exe /End /TN '${TASK_PATH}'`, `schtasks.exe /Delete /TN '${TASK_PATH}' /F`];

export function validKeptWslTask(value: unknown, folder: string): value is KeptWslTask {
  const task = value as Partial<KeptWslTask> | null | undefined;
  if (task?.name !== KEPT_WSL_TASK || !distributionName(task.distribution) || !unixSocket(task.socket)
    || !Array.isArray(task.definitions) || task.definitions.length !== 2) return false;
  const [taskDefinition, launcher] = task.definitions as readonly (Partial<ServiceDefinition> | null)[];
  return taskDefinition?.path === `windows-task:${TASK_PATH}` && typeof taskDefinition.text === "string" && taskDefinition.text !== ""
    && launcher?.path === win32.join(folder, `${KEPT_WSL_TASK}.ps1`) && typeof launcher.text === "string" && launcher.text !== "";
}

async function gatewayDistribution(runtime: KeptWslRuntime, program: string, containers: readonly Container[]): Promise<WslDocker> {
  const reading = await runtime.run(program, ["--exec", "printenv", "WSL_DISTRO_NAME"]);
  const distribution = reading.stdout.trim();
  if (reading.exitCode !== 0 || !distributionName(distribution)) throw new Error("could not read the default WSL distribution");
  if (containers.length === 0 || containers.some(({ id }) => id === "")) throw new Error("no confirmed gateway container IDs identify the WSL distribution");
  const prefix = distroArgs(distribution);
  const endpoint = await runtime.run(program, [...prefix, "docker", "context", "inspect"]);
  const socket = dockerSocket(endpoint, distribution);
  // The default distribution and Docker context can both change after discovery.
  const inspect = await runtime.run(program, [...keptWslDockerArguments({ distribution, socket }),
    "container", "inspect", "--format", "{{.Id}}", ...containers.map(({ name }) => name)]);
  if (inspect.exitCode !== 0 || !isDeepStrictEqual(inspect.stdout.trim().split(/\r?\n/u), containers.map(({ id }) => id))) {
    throw new Error(`Docker in ${distribution} does not hold the recorded gateway containers`);
  }
  return { distribution, socket };
}

function dockerSocket(reading: ToolRun, distribution: string): string {
  if (reading.exitCode !== 0) throw new Error(`could not read the Docker context in ${distribution}`);
  type Context = { Endpoints?: { docker?: { Host?: unknown } } } | null;
  let readingValue: unknown;
  try { readingValue = JSON.parse(reading.stdout) as unknown; }
  catch (cause) { throw new Error(`could not read the Docker context in ${distribution}`, { cause }); }
  const context = (Array.isArray(readingValue) ? readingValue.length === 1 ? (readingValue as readonly unknown[])[0] : undefined : readingValue) as Context | undefined;
  const socket = context?.Endpoints?.docker?.Host;
  if (!unixSocket(socket)) throw new Error(`Docker in ${distribution} must use a local Unix socket`);
  return socket;
}

async function linuxHolderRunning(runtime: KeptWslRuntime, program: string, distribution: string, taskName: string, signal: AbortSignal): Promise<boolean> {
  const reading = await runtime.run(program, [...distroArgs(distribution), "ps", "-ww", "-eo", "pid=,ppid=,args="], signal);
  if (reading.exitCode !== 0) throw new Error(`could not check the Linux process for task ${taskName} in ${distribution}`);
  const rows = reading.stdout.split(/\r?\n/u).flatMap((line) => {
    const fields = /^\s*(\d+)\s+(\d+)\s+(.*)$/u.exec(line);
    return fields === null ? [] : [{ pid: fields[1], parent: fields[2], args: fields[3] }];
  });
  const launchers = rows.filter(({ args }) => args === wslHolderArguments(taskName).join(" "));
  return launchers.length === 1 && rows.some(({ args, parent }) => parent === launchers[0]?.pid && args === "sleep infinity");
}

async function confirmTask(runtime: KeptWslRuntime, manager: ReturnType<KeptWslRuntime["manager"]>, program: string,
  docker: WslDocker, expected: readonly ServiceDefinition[], wait = true, target: ServiceSpec["target"] = TARGET): Promise<readonly ServiceDefinition[]> {
  const taskName = serviceName(target);
  const clock = runtime.clock ?? admissionClock;
  const deadline = clock.now() + WSL_HOLDER_START_MILLISECONDS;
  const signal = AbortSignal.timeout(WSL_HOLDER_START_MILLISECONDS);
  do {
    const task = await manager.inspect(target, { processIds: true });
    if (signal.aborted) break;
    if (task.status !== "present" || !task.loaded || !isDeepStrictEqual(task.definitions, expected)
      || !windowsTaskAssetHealthy(task.definitions, task.assetHealth)) throw new Error(`could not verify task ${taskName}`);
    if (task.running && task.processIds !== undefined) {
      // Scheduler can report Running while only the launcher has started.
      const listing = await runtime.run(win32.join(win32.dirname(program), "tasklist.exe"), ["/FO", "CSV", "/NH"], signal);
      if (listing.exitCode !== 0) throw new Error(`could not check the WSL process for task ${taskName}`);
      const pids = listing.stdout.split(/\r?\n/u).flatMap((line) => {
        const pid = /^"wsl(?:host)?\.exe","(\d+)",/iu.exec(line.trim())?.[1];
        return pid === undefined ? [] : [Number(pid)];
      });
      if (!signal.aborted && task.processIds.some((pid) => pids.includes(pid)) && await linuxHolderRunning(runtime, program, docker.distribution, taskName, signal)) {
        return task.definitions;
      }
    }
    if (!wait) break;
    await clock.wait(Math.max(0, Math.min(START_POLL_MS, deadline - clock.now())), signal);
  } while (!signal.aborted && clock.now() < deadline);
  throw new Error(`task ${taskName} did not start its WSL process in ${docker.distribution}`);
}

export async function verifyKeptWslHolder(runtime: KeptWslRuntime, folder: string, saved: KeptWslTask, afterRemoval?: () => Promise<void>): Promise<void> {
  const manager = runtime.manager(folder);
  if (afterRemoval !== undefined) {
    const task = await manager.inspect(TARGET);
    if (task.status === "absent" || (task.status === "present" && !task.loaded
      && isDeepStrictEqual(enabledTaskDefinitions(task.definitions), saved.definitions))) return afterRemoval();
  }
  await confirmTask(runtime, manager, runtime.program(), saved, saved.definitions, false);
}

export async function confirmReplacementHolder(runtime: KeptWslRuntime, saved: KeptWslTask, manager: ReturnType<KeptWslRuntime["manager"]>, spec: ServiceSpec): Promise<void> {
  const rendered = await manager.render(spec);
  if (rendered.status !== "rendered") throw new Error(`Could not render task ${serviceName(spec.target)} in ${saved.distribution}.`);
  await confirmTask(runtime, manager, runtime.program(), saved, rendered.definitions, true, spec.target);
}

export async function removeKeptWslHolder(runtime: KeptWslRuntime, folder: string, saved: KeptWslTask): Promise<void> {
  const manager = runtime.manager(folder);
  const current = await manager.inspect(TARGET);
  if (current.status === "absent") {
    const launcher = saved.definitions[1];
    if (launcher?.path !== win32.join(folder, `${KEPT_WSL_TASK}.ps1`)) throw new Error(`Could not verify the launcher for ${KEPT_WSL_TASK}.`);
    const existing = await entryAt(launcher.path);
    if (existing === undefined) return;
    if (!existing.isFile() || (await readFile(launcher.path, "utf8")).replace(/^\uFEFF/u, "") !== launcher.text) {
      throw new Error(`The launcher for ${KEPT_WSL_TASK} differs.`);
    }
    await rm(launcher.path, { force: true });
    return;
  }
  if (current.status !== "present" || !isDeepStrictEqual(enabledTaskDefinitions(current.definitions), saved.definitions)) {
    throw new Error(`Could not verify task ${KEPT_WSL_TASK} before removal.`);
  }
  if ((await manager.remove(TARGET, saved.definitions)).outcome !== "removed" || (await manager.inspect(TARGET)).status !== "absent") {
    throw new Error(`Could not confirm removal of ${KEPT_WSL_TASK}.`);
  }
}

async function startTask(manager: ReturnType<KeptWslRuntime["manager"]>, spec: ServiceSpec, expected: readonly ServiceDefinition[]): Promise<boolean> {
  const current = await manager.inspect(TARGET);
  if (current.status === "absent") {
    const launcher = expected[1]!;
    const existing = await entryAt(launcher.path);
    if (existing !== undefined && (!existing.isFile() || (await readFile(launcher.path, "utf8")).replace(/^\uFEFF/u, "") !== launcher.text)) {
      throw new Error(`the launcher for ${KEPT_WSL_TASK} differs`);
    }
    const result = await manager.register(spec).catch(async cause => {
      await rollBackTask(manager, expected, cause);
      throw cause;
    });
    if (result.outcome !== "registered") {
      const cause = new Error("message" in result ? result.message : `could not register task ${KEPT_WSL_TASK}`);
      if (result.outcome === "failed") await rollBackTask(manager, expected, cause);
      throw cause;
    }
    return true;
  }
  if (current.status !== "present" || !isDeepStrictEqual(enabledTaskDefinitions(current.definitions), expected)
    || !windowsTaskAssetHealthy(current.definitions, current.assetHealth)) throw new Error(`could not verify ownership of task ${KEPT_WSL_TASK}`);
  if (current.running) return false;
  const result = await manager.start(TARGET, current.definitions);
  if (result.outcome !== "started") throw new Error("message" in result ? result.message : `could not start task ${KEPT_WSL_TASK}`);
  return false;
}

async function rollBackTask(manager: ReturnType<KeptWslRuntime["manager"]>, expected: readonly ServiceDefinition[], cause: unknown): Promise<void> {
  try {
    const current = await manager.inspect(TARGET);
    if (current.status === "absent") return;
    if (current.status !== "present" || !isDeepStrictEqual(enabledTaskDefinitions(current.definitions), expected)) {
      throw new Error(`could not verify ownership of ${KEPT_WSL_TASK}`);
    }
    const removed = await manager.remove(TARGET, expected);
    if (removed.outcome !== "removed" || (await manager.inspect(TARGET)).status !== "absent") {
      throw new Error("message" in removed ? removed.message : `could not confirm removal of ${KEPT_WSL_TASK}`);
    }
  } catch (rollback) {
    const detail = (error: unknown) => error instanceof Error ? error.message : String(error);
    throw new AggregateError([cause, rollback], `${detail(cause)}. Could not remove the replacement WSL task: ${detail(rollback)}. Remove it with:\n${keptWslRemoval.join("\n")}`, { cause: rollback });
  }
}

export async function keepWslHolder(runtime: KeptWslRuntime, folder: string, containers: readonly Container[], saved: KeptWslTask | undefined,
  publish?: (task: KeptWslTask) => Promise<void>): Promise<void> {
  const program = runtime.program();
  const docker = saved === undefined ? await gatewayDistribution(runtime, program, containers) : { distribution: saved.distribution, socket: saved.socket };
  const manager = runtime.manager(folder);
  const spec: ServiceSpec = { target: TARGET, program, arguments: [...distroArgs(docker.distribution), ...wslHolderArguments(KEPT_WSL_TASK)],
    workingDirectory: folder, environment: {}, agentCommands: [], run: { kind: "always" } };
  const rendered = await manager.render(spec);
  if (rendered.status !== "rendered") throw new Error(`could not render task ${KEPT_WSL_TASK}`);
  const expected = rendered.definitions;
  if (saved !== undefined && !isDeepStrictEqual(enabledTaskDefinitions(saved.definitions), expected)) throw new Error(`the saved definition for ${KEPT_WSL_TASK} differs`);
  const created = await startTask(manager, spec, expected);
  try {
    const definitions = await confirmTask(runtime, manager, program, docker, expected);
    await publish?.({ name: KEPT_WSL_TASK, ...docker, definitions });
  } catch (cause) {
    if (created) await rollBackTask(manager, expected, cause);
    throw cause;
  }
}
