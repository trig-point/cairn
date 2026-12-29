import { readFile } from "node:fs/promises";
import { win32 } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { enabledTaskDefinitions, windowsTaskAssetHealthy, type ServiceDefinition, type ServiceManager, type ServiceSpec, type ToolRun } from "@cairn/host-service";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { WSL_HOLDER_START_MILLISECONDS } from "./outside-command-limits.ts";
import { entryAt } from "./uninstall-files.ts";
import { quoted } from "./uninstall-state.ts";

export const KEPT_WSL_TASK = "kept-model-gateways-wsl";
const TASK_PATH = `\\${KEPT_WSL_TASK}`;
const TARGET = { kind: "windows-task", taskName: KEPT_WSL_TASK } as const;
const START_POLL_MS = 250;

export type KeptWslTask = Readonly<{ name: typeof KEPT_WSL_TASK; distribution: string; definitions: readonly ServiceDefinition[] }>;
export type KeptWslRuntime = Readonly<{
  program: () => string;
  run: (program: string, args: readonly string[], signal?: AbortSignal) => Promise<ToolRun>;
  manager: (folder: string) => Pick<ServiceManager, "inspect" | "render" | "register" | "start">;
  clock?: Pick<AdmissionClock, "now" | "wait">;
}>;

type Container = Readonly<{ name: string; id: string }>;
const distributionName = (name: unknown): name is string => typeof name === "string" && name.trim() === name && name.length > 0 && !/["\p{Cc}]/u.test(name);
const distroArgs = (distribution: string): string[] => ["--distribution", distribution, "--exec"];
export const keptWslDockerCommand = (distribution: string): string => `wsl.exe --distribution ${quoted(distribution, "win32")} --exec docker`;
export const keptWslRemoval = [`schtasks.exe /End /TN '${TASK_PATH}'`, `schtasks.exe /Delete /TN '${TASK_PATH}' /F`];

export function validKeptWslTask(value: unknown, folder: string): value is KeptWslTask {
  const task = value as Partial<KeptWslTask> | null | undefined;
  if (task?.name !== KEPT_WSL_TASK || !distributionName(task.distribution) || !Array.isArray(task.definitions) || task.definitions.length !== 2) return false;
  const [taskDefinition, launcher] = task.definitions as readonly (Partial<ServiceDefinition> | null)[];
  return taskDefinition?.path === `windows-task:${TASK_PATH}` && typeof taskDefinition.text === "string" && taskDefinition.text !== ""
    && launcher?.path === win32.join(folder, `${KEPT_WSL_TASK}.ps1`) && typeof launcher.text === "string" && launcher.text !== "";
}

async function gatewayDistribution(runtime: KeptWslRuntime, program: string, containers: readonly Container[]): Promise<string> {
  const reading = await runtime.run(program, ["--exec", "printenv", "WSL_DISTRO_NAME"]);
  const distribution = reading.stdout.trim();
  if (reading.exitCode !== 0 || !distributionName(distribution)) throw new Error("could not read the default WSL distribution");
  if (containers.length === 0 || containers.some(({ id }) => id === "")) throw new Error("no confirmed gateway container IDs identify the WSL distribution");
  // The default can change between Docker inspection and task registration.
  const inspect = await runtime.run(program, [...distroArgs(distribution), "docker", "container", "inspect", "--format", "{{.Id}}", ...containers.map(({ name }) => name)]);
  if (inspect.exitCode !== 0 || !isDeepStrictEqual(inspect.stdout.trim().split(/\r?\n/u), containers.map(({ id }) => id))) {
    throw new Error(`Docker in ${distribution} does not hold the recorded gateway containers`);
  }
  return distribution;
}

async function confirmTask(runtime: KeptWslRuntime, manager: ReturnType<KeptWslRuntime["manager"]>, program: string,
  distribution: string, expected: readonly ServiceDefinition[]): Promise<KeptWslTask> {
  const clock = runtime.clock ?? admissionClock;
  const deadline = clock.now() + WSL_HOLDER_START_MILLISECONDS;
  const signal = AbortSignal.timeout(WSL_HOLDER_START_MILLISECONDS);
  do {
    const task = await manager.inspect(TARGET, { processIds: true });
    if (task.status !== "present" || !task.loaded || !isDeepStrictEqual(task.definitions, expected)
      || !windowsTaskAssetHealthy(task.definitions, task.assetHealth)) throw new Error(`could not verify task ${KEPT_WSL_TASK}`);
    if (task.running && task.processIds !== undefined) {
      // Scheduler can report Running while only the launcher has started.
      const listing = await runtime.run(win32.join(win32.dirname(program), "tasklist.exe"), ["/FI", "IMAGENAME eq wsl.exe", "/FO", "CSV", "/NH"], signal);
      if (listing.exitCode !== 0) throw new Error("could not check the task's WSL process");
      const pids = listing.stdout.split(/\r?\n/u).flatMap((line) => {
        const pid = /^"wsl\.exe","(\d+)",/iu.exec(line.trim())?.[1];
        return pid === undefined ? [] : [Number(pid)];
      });
      if (!signal.aborted && task.processIds.some((pid) => pids.includes(pid))) return { name: KEPT_WSL_TASK, distribution, definitions: task.definitions };
    }
    await clock.wait(Math.max(0, Math.min(START_POLL_MS, deadline - clock.now())), signal);
  } while (!signal.aborted && clock.now() < deadline);
  throw new Error(`task ${KEPT_WSL_TASK} did not start its WSL process in ${distribution}`);
}

async function startTask(manager: ReturnType<KeptWslRuntime["manager"]>, spec: ServiceSpec, expected: readonly ServiceDefinition[]): Promise<void> {
  const current = await manager.inspect(TARGET);
  if (current.status === "absent") {
    const launcher = expected[1]!;
    const existing = await entryAt(launcher.path);
    if (existing !== undefined && (!existing.isFile() || (await readFile(launcher.path, "utf8")).replace(/^\uFEFF/u, "") !== launcher.text)) {
      throw new Error(`the launcher for ${KEPT_WSL_TASK} differs`);
    }
    const result = await manager.register(spec);
    if (result.outcome !== "registered") throw new Error("message" in result ? result.message : `could not register task ${KEPT_WSL_TASK}`);
    return;
  }
  if (current.status !== "present" || !isDeepStrictEqual(enabledTaskDefinitions(current.definitions), expected)
    || !windowsTaskAssetHealthy(current.definitions, current.assetHealth)) throw new Error(`could not verify ownership of task ${KEPT_WSL_TASK}`);
  if (current.running) return;
  const result = await manager.start(TARGET, current.definitions);
  if (result.outcome !== "started") throw new Error("message" in result ? result.message : `could not start task ${KEPT_WSL_TASK}`);
}

export async function keepWslHolder(runtime: KeptWslRuntime, folder: string, containers: readonly Container[], saved?: KeptWslTask): Promise<KeptWslTask> {
  const program = runtime.program();
  const distribution = saved?.distribution ?? await gatewayDistribution(runtime, program, containers);
  const manager = runtime.manager(folder);
  const spec: ServiceSpec = { target: TARGET, program, arguments: [...distroArgs(distribution), "sleep", "infinity"],
    workingDirectory: folder, environment: {}, agentCommands: [], run: { kind: "always" } };
  const rendered = await manager.render(spec);
  if (rendered.status !== "rendered") throw new Error(`could not render task ${KEPT_WSL_TASK}`);
  const expected = rendered.definitions;
  if (saved !== undefined && !isDeepStrictEqual(saved.definitions, expected)) throw new Error(`the saved definition for ${KEPT_WSL_TASK} differs`);
  await startTask(manager, spec, expected);
  return confirmTask(runtime, manager, program, distribution, expected);
}
