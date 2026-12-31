import { win32 } from "node:path";
import type { ModelBalancerId } from "@cairn/contract/config";
import { MODEL_GATEWAY_CONTAINER_NAMES } from "@cairn/contract/fleet";
import { createWindowsTaskServiceManager, runWindowsServiceTool, type ServiceSpec } from "@cairn/host-service";
import { dockerAvailable, runDockerProgram, runDockerProgramWithInput, volumeLabelState } from "./model-gateway-install.ts";
import { CAIRN_CREATED_LABEL, type ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { DockerProgramRunner, ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";
import { quoted } from "./uninstall-state.ts";
import { createWslHolderManager, createWslHolderRuntime, wslHolderSpec } from "./setup-readiness-runtime.ts";
import { confirmReplacementHolder, keptWslDockerArguments, keptWslDockerCommand, removeKeptWslHolder, verifyKeptWslHolder, verifyWslDockerRoute, type KeptWslRuntime, type KeptWslTask } from "./uninstall-wsl-holder.ts";

export type KeptContainer = Readonly<{ name: string; id: string; image: string; imageId: string; volume: string; ports: readonly number[]; created: boolean; running: boolean; restart: string }>;
export type KeptManifest = Readonly<{
  version: number; nodeId?: string; dockerHost?: string; kinds: readonly ModelBalancerId[];
  codexOnboarding?: ModelGatewayInstallRecord["codexOnboarding"]; codexGatewayImage?: string;
  containers: readonly KeptContainer[]; volumes: readonly Readonly<{ name: string; created: boolean }>[];
  receiptImages: readonly Readonly<{ name: string; id?: string; ownership: string; removable?: boolean }>[];
  files: readonly Readonly<{ name: string; sha256: string }>[];
  wslHolder?: KeptWslTask;
}>;

const [labelKey = "", labelValue = ""] = CAIRN_CREATED_LABEL.split("=");
const CONTAINER_FORMAT = `{"id":{{json .Id}},"imageId":{{json .Image}},"running":{{json .State.Running}},"mounts":{{json .Mounts}},"label":{{json (index .Config.Labels "${labelKey}")}}}`;

type Result = Readonly<{ kind: "verified"; docker: ModelGatewayDockerAdapter }> | Readonly<{ kind: "refused"; reason: string; cause?: unknown }>;
const refused = (reason: string): Result => ({ kind: "refused", reason });
export const validKeptImageId = (id: unknown): id is string => typeof id === "string" && /^sha256:[a-f0-9]{64}$/u.test(id);

export async function inspectKeptGatewayObjects(manifest: KeptManifest, platform: NodeJS.Platform, docker: ModelGatewayDockerAdapter,
  environment: NodeJS.ProcessEnv, folder: string, runWsl: DockerProgramRunner = runDockerProgram, wsl?: KeptWslRuntime, swept?: boolean): Promise<Result> {
  const gemini = manifest.containers.find(({ name }) => name === MODEL_GATEWAY_CONTAINER_NAMES.gemini);
  if (manifest.dockerHost !== undefined) return refused(`Takeover cannot verify old machine keys at ${manifest.dockerHost}.`);
  if (gemini?.created === false) return refused(`Takeover cannot verify old machine keys for the externally owned Gemini container ${gemini.name}.`);
  const holder = manifest.wslHolder;
  if (holder !== undefined && platform !== "win32") return refused(`Kept gateways use Docker in WSL distribution ${holder.distribution}. Run setup on that Windows machine.`);
  const signal = AbortSignal.timeout(LOCAL_TOOL_HANG_CEILING_MS);
  const target = holder === undefined ? await readLocalEndpoint(docker, environment, signal)
    : await checkWslHolder(holder, environment, folder, signal, wsl, swept);
  if (target.kind === "refused") return target;
  const adapter = keptAdapter(docker, target, signal, runWsl);
  if (!await dockerAvailable(adapter)) return refused(`Docker did not answer at ${adapter.commandPrefix}. Start Docker, then retry.`);
  for (const container of manifest.containers) {
    const problem = await checkContainer(adapter, container, platform);
    if (problem !== undefined) return problem;
  }
  for (const volume of manifest.volumes) {
    const label = await volumeLabelState(adapter, volume.name);
    if (label === "unread") return missingOrUnreadable(adapter, "volume", volume.name);
    if (volume.created && label !== "cairn") return refused(`Docker volume ${volume.name} lost its ownership label. Restore the recorded volume, then retry.`);
  }
  return { kind: "verified", docker: adapter };
}

type DockerTarget = Readonly<{ kind: "local"; address: string }> | Readonly<{ kind: "wsl"; holder: KeptWslTask }>;

async function checkWslHolder(holder: KeptWslTask, environment: NodeJS.ProcessEnv, folder: string, signal: AbortSignal, wsl?: KeptWslRuntime, swept?: boolean):
  Promise<DockerTarget | Extract<Result, { kind: "refused" }>> {
  try {
    const runtime = wsl ?? keptWslInspectionRuntime(environment);
    const route = swept === undefined ? undefined : await verifyWslDockerRoute(runtime, holder, environment, signal);
    if (route !== undefined) return { kind: "refused", reason: route };
    await verifyKeptWslHolder(runtime, folder, holder, swept ? () => replacementHolder(environment, holder, runtime) : undefined);
    return { kind: "wsl", holder };
  } catch (cause) { return { kind: "refused", reason: `Could not confirm the kept WSL holder in ${holder.distribution}.`, cause }; }
}

function keptAdapter(docker: ModelGatewayDockerAdapter, target: DockerTarget, signal: AbortSignal, runWsl: DockerProgramRunner): ModelGatewayDockerAdapter {
  const localEndpoint = target.kind === "local" ? target.address : undefined;
  const holder = target.kind === "wsl" ? target.holder : undefined;
  return {
    get commandPrefix() { return holder === undefined ? docker.commandPrefix ?? "docker" : keptWslDockerCommand(holder); },
    hostPath: docker.hostPath,
    run: (args, mode = "capture", caller = signal) => holder === undefined ? docker.run(["--host", localEndpoint!, ...args], mode, caller)
      : runWsl("wsl.exe", [...keptWslDockerArguments(holder), ...args], mode, caller),
    runWithInput: (args, input, caller, output, mode) => {
      if (holder !== undefined) return runDockerProgramWithInput("wsl.exe", [...keptWslDockerArguments(holder), ...args], input, caller, output, mode);
      if (docker.runWithInput === undefined) return Promise.reject(new Error("Docker cannot supply gateway key input"));
      return docker.runWithInput(["--host", localEndpoint!, ...args], input, caller, output, mode);
    },
  };
}

async function readLocalEndpoint(docker: ModelGatewayDockerAdapter, environment: NodeJS.ProcessEnv, signal: AbortSignal):
  Promise<Readonly<{ kind: "local"; address: string }> | Extract<Result, { kind: "refused" }>> {
  if (environment.DOCKER_HOST || environment.DOCKER_CONTEXT || process.env.DOCKER_HOST || process.env.DOCKER_CONTEXT) {
    return { kind: "refused", reason: "Select a local Docker engine without DOCKER_HOST or DOCKER_CONTEXT, then retry." };
  }
  try {
    const endpoint = await docker.run(["context", "inspect", "--format", "{{json .}}"], "capture", signal);
    const context = endpoint.exitCode === 0 ? JSON.parse(endpoint.stdout) as { Endpoints?: { docker?: { Host?: unknown } } } | null : null;
    const address = context?.Endpoints?.docker?.Host;
    if (typeof address === "string" && /^(?:unix:\/\/\/[^\r\n]+|npipe:\/\/\/\/\.\/pipe\/[^\r\n]+)$/u.test(address)
      && !docker.commandPrefix?.includes("--host")) return { kind: "local", address };
    return { kind: "refused", reason: "Docker endpoint is not confirmed local. Select a local Docker engine, then retry." };
  } catch (cause) { return { kind: "refused", reason: "Docker endpoint could not be checked.", cause }; }
}

function keptWslInspectionRuntime(environment: NodeJS.ProcessEnv): KeptWslRuntime {
  const root = environment.SystemRoot ?? environment.SYSTEMROOT;
  if (root === undefined || !win32.isAbsolute(root)) throw new Error("Windows directory missing");
  const run: KeptWslRuntime["run"] = async (program, args, signal) => {
    const result = await runDockerProgram(program, args, "capture", signal);
    return { ...result, stderr: result.stderr ?? "" };
  };
  return { program: () => win32.join(root, "System32", "wsl.exe"), run,
    manager: folder => createWindowsTaskServiceManager({ platform: "win32", launcherDirectory: folder }) };
}

type Replacement = (spec: ServiceSpec) => Promise<ReturnType<KeptWslRuntime["manager"]>>;

async function replacementHolder(environment: NodeJS.ProcessEnv, saved: KeptWslTask, runtime: KeptWslRuntime,
  start?: { beforeInstall?: (() => Promise<void>) | undefined; fixture?: Replacement | undefined }): Promise<void> {
  const context = { environment, platform: "win32" as const, architecture: process.arch };
  const spec = wslHolderSpec(context);
  if (start?.fixture !== undefined) {
    await start.beforeInstall?.();
    return confirmReplacementHolder(runtime, saved, await start.fixture(spec), spec);
  }
  const manager = createWslHolderManager(context, runWindowsServiceTool);
  if (start !== undefined) {
    await start.beforeInstall?.();
    await createWslHolderRuntime(manager, spec).installHolder();
  }
  await confirmReplacementHolder(runtime, saved, manager, spec);
}

export async function handoffKeptHolder(environment: NodeJS.ProcessEnv, folder: string, holder: KeptWslTask,
  beforeInstall?: () => Promise<void>, runtime = keptWslInspectionRuntime(environment), fixture?: Replacement): Promise<void> {
  const verify = async () => {
    const problem = await verifyWslDockerRoute(runtime, holder, environment, AbortSignal.timeout(LOCAL_TOOL_HANG_CEILING_MS));
    if (problem !== undefined) throw new Error(problem);
  };
  await verify();
  await replacementHolder(environment, holder, runtime, { beforeInstall, fixture });
  await verify();
  await removeKeptWslHolder(runtime, folder, holder);
}

async function checkContainer(adapter: ModelGatewayDockerAdapter, container: KeptManifest["containers"][number],
  platform: NodeJS.Platform): Promise<Result | undefined> {
  const { name } = container;
  try {
    const inspected = await adapter.run(["container", "inspect", "--format", CONTAINER_FORMAT, name]);
    if (inspected.exitCode !== 0) return missingOrUnreadable(adapter, "container", name);
    const live = JSON.parse(inspected.stdout) as { id?: unknown; imageId?: unknown; mounts?: unknown; label?: unknown; running?: unknown } | null;
    if (typeof live?.id !== "string" || !/^[a-f0-9]{64}$/u.test(live.id) || !validKeptImageId(live.imageId) || !Array.isArray(live.mounts)
      || typeof live.running !== "boolean") return refused(unreadable(adapter, name));
    const mounted = (live.mounts as readonly ({ Type?: unknown; Name?: unknown } | null)[])
      .some(mount => mount?.Type === "volume" && mount.Name === container.volume);
    const changed = live.id !== container.id ? "container ID" : live.imageId !== container.imageId ? "image ID"
      : !mounted ? "volume" : container.created && live.label !== labelValue ? "ownership label" : undefined;
    if (changed !== undefined) return refused(`Docker container ${name} changed ${changed}. Restore the recorded container, then retry.`);
    if (!live.running && !name.endsWith("-login")) return refused(`${name} is stopped. Run: ${adapter.commandPrefix} start ${quoted(name, platform)}`);
    return undefined;
  } catch (cause) {
    return { kind: "refused", reason: unreadable(adapter, name), cause };
  }
}

async function missingOrUnreadable(adapter: ModelGatewayDockerAdapter, kind: "container" | "volume", name: string): Promise<Result> {
  try {
    const args = kind === "container" ? ["--all", "--format", "{{.Names}}"] : ["--format", "{{.Name}}"];
    const listed = await adapter.run([kind, "ls", ...args]);
    const names = listed.stdout.trim().split(/\r?\n/u).filter(Boolean);
    if (listed.exitCode === 0 && names.every(listedName => /^[a-zA-Z0-9][a-zA-Z0-9_.-]*$/u.test(listedName)) && !names.includes(name)) {
      return refused(`Docker ${kind} ${name} is missing. Restore the recorded ${kind}, then retry.`);
    }
    return refused(unreadable(adapter, name));
  } catch (cause) {
    return { kind: "refused", reason: unreadable(adapter, name), cause };
  }
}

function unreadable(adapter: ModelGatewayDockerAdapter, name: string): string {
  return `Docker could not verify ${name} at ${adapter.commandPrefix}. Check Docker, then retry.`;
}
