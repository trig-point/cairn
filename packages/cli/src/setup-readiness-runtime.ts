import { withSystemHome } from "@cairn/contract/config";
import { isDeepStrictEqual } from "node:util";
import { win32 } from "node:path";
import { isIP } from "node:net";
import { lstat, readFile } from "node:fs/promises";
import { createWindowsTaskServiceManager, enabledTaskDefinitions, legacyWindowsTaskDefinitions, packagedTaskHost, windowsTaskAssetHealthy, type ServiceDefinition, type ServiceManager, type ServiceSpec, type ToolRunner } from "@cairn/host-service";
import { discoverCorpusProgram } from "./corpus-program.ts";
import { hasCode, toolPaths } from "./setup-tool-platform.ts";
import { captureLoggedToolProcess } from "./setup-tool-process.ts";
import type { ReadinessResult, ReadinessRuntime } from "./setup-readiness-spec.ts";
import type { SetupToolCheck, SetupToolContext } from "./setup-tool-spec.ts";
import { SetupStepFailed } from "./setup-types.ts";
import { createSetupCommandRunner } from "./setup-command-runner.ts";
import { dockerGroupHint, findGatewayDocker, recordedGatewayContainerIds } from "./model-gateway-install.ts";
import { wslDockerPermissionHint, wslDockerPrerequisiteHint } from "./setup-prerequisites.ts";
import { configuredGatewayDockerEndpoint, readGatewayDockerRecord } from "./gateway-docker-endpoint.ts";
import { admissionClock, type AdmissionClock } from "./admission-probe.ts";
import { withinGatewayReadiness } from "./model-gateway-dashboard.ts";
import { WSL_HOLDER_START_MILLISECONDS } from "./outside-command-limits.ts";
import { wslHolderArguments } from "./uninstall-wsl-holder.ts";

export const WSL_HOLDER_TASK = "cairn-wsl-holder";
type HolderContext = Pick<SetupToolContext, "platform" | "environment" | "architecture">;

export async function captureReadinessProgram(context: SetupToolContext, program: string, argumentsList: readonly string[], options: Parameters<typeof captureLoggedToolProcess>[4] = {}): Promise<ReadinessResult> {
  try { return await captureLoggedToolProcess(context, program, argumentsList, context.environment, options); }
  catch (error) {
    if (hasCode(error, "ENOENT")) return { exitCode: 127, stdout: "", stderr: "" };
    throw error;
  }
}

export function wslHolderSpec(context: HolderContext): ServiceSpec {
  const root = context.environment.SystemRoot ?? context.environment.SYSTEMROOT;
  if (context.platform !== "win32" || root === undefined || !win32.isAbsolute(root)) throw new SetupStepFailed("Windows directory missing");
  return {
    target: { kind: "windows-task", taskName: WSL_HOLDER_TASK },
    program: win32.join(root, "System32", "wsl.exe"), arguments: ["--exec", ...wslHolderArguments(WSL_HOLDER_TASK)],
    workingDirectory: toolPaths(context).home, environment: {}, agentCommands: [], run: { kind: "always" },
  };
}

export function bareWslHolderSpec(spec: ServiceSpec): ServiceSpec {
  return { ...spec, arguments: ["--exec", "sleep", "infinity"] };
}

/** `socketPlatform` is set only when the probe went through a Unix socket, the one failure a docker group fixes. */
export function dockerServerCheck(result: Pick<ReadinessResult, "exitCode" | "stdout"> & Partial<Pick<ReadinessResult, "stderr">>, backend: "native" | "wsl", socketPlatform?: NodeJS.Platform): SetupToolCheck & { backend?: "native" | "wsl" } {
  if (result.exitCode !== 0) {
    const refused = backend === "wsl"
      ? wslDockerPermissionHint(`${result.stderr ?? ""}\n${result.stdout}`)
      : socketPlatform === undefined ? undefined : dockerGroupHint(result, socketPlatform);
    return refused === undefined
      ? { state: "absent", reason: "Start Docker with a running server" }
      : { state: "conflicting", reason: refused };
  }
  if (!/^\d+\.\d+(?:\.\d+)?(?:[-+][\w.-]+)?$/u.test(result.stdout.trim())) return { state: "unknown", reason: "Docker server version unconfirmed" };
  return { state: "done-and-ours", reason: "Docker server ready", backend };
}

function holderError(error: unknown): Error {
  return error instanceof Error ? error : new Error(typeof error === "string" ? error : "WSL holder operation failed", { cause: error });
}

async function checkMissingHolder(definitions: readonly ServiceDefinition[], renderBare?: () => ReturnType<ServiceManager["render"]>): Promise<SetupToolCheck> {
  const launcher = definitions.find(definition => definition.path.endsWith(".ps1"));
  if (launcher === undefined) return { state: "unknown", reason: "Cannot check WSL holder launcher" };
  try {
    const metadata = await lstat(launcher.path);
    if (!metadata.isFile()) return { state: "conflicting", reason: "WSL holder launcher differs" };
    if ((await readFile(launcher.path, "utf8")).replace(/^\uFEFF/u, "") !== launcher.text) {
      const bare = await renderBare?.();
      return bare?.status === "rendered" ? checkMissingHolder(bare.definitions) : { state: "conflicting", reason: "WSL holder launcher differs" };
    }
  } catch (error) { if (!hasCode(error, "ENOENT")) throw error; }
  return { state: "absent", reason: "Install WSL holder" };
}

export function createWslHolderRuntime(manager: ServiceManager, spec: ServiceSpec): Pick<ReadinessRuntime, "holder" | "installHolder"> {
  const holder = async (): Promise<SetupToolCheck> => {
    const reading = await manager.inspect(spec.target);
    if (reading.status !== "present" && reading.status !== "absent") return { state: "unknown", reason: "Cannot check WSL holder" };
    const expected = await manager.render(spec);
    if (expected.status !== "rendered") return { state: "unknown", reason: "Cannot check WSL holder ownership" };
    if (reading.status === "absent") return checkMissingHolder(expected.definitions, () => manager.render(bareWslHolderSpec(spec)));
    const live = enabledTaskDefinitions(reading.definitions);
    if (!isDeepStrictEqual(live, enabledTaskDefinitions(expected.definitions))) {
      const bare = await manager.render(bareWslHolderSpec(spec));
      const alternatives = bare.status === "rendered" ? [expected.definitions, bare.definitions] : [expected.definitions];
      const owned = alternatives.some((definitions, index) => {
        const legacy = legacyWindowsTaskDefinitions(definitions);
        return (legacy !== undefined && isDeepStrictEqual(live, enabledTaskDefinitions(legacy)))
          || (index > 0 && isDeepStrictEqual(live, enabledTaskDefinitions(definitions)));
      });
      return owned ? { state: "absent", reason: "Update WSL holder" } : { state: "conflicting", reason: "WSL holder task differs" };
    }
    if (!windowsTaskAssetHealthy(reading.definitions, reading.assetHealth)) return { state: "absent", reason: "Update WSL holder" };
    return reading.loaded && reading.running ? { state: "done-and-ours", reason: "WSL holder running" } : { state: "conflicting", reason: "Start the existing WSL holder task" };
  };
  return {
    holder,
    installHolder: async beforeInstall => {
      const before = await holder();
      if (before.state === "done-and-ours") return;
      if (before.state !== "absent") throw new Error(before.reason);
      await beforeInstall?.();
      let failure: Error | undefined;
      try {
        const result = await ((await manager.inspect(spec.target)).status === "present" ? manager.replace(spec) : manager.register(spec));
        if (result.outcome !== "registered" && result.outcome !== "replaced") failure = new Error("message" in result ? result.message : "WSL holder registration unconfirmed", { cause: result });
      } catch (error) { failure = holderError(error); }
      try {
        const after = await holder();
        if (after.state !== "done-and-ours") throw new Error(after.reason);
      } catch (error) {
        if (failure === undefined) throw error;
        // eslint-disable-next-line preserve-caught-error -- installHolder keeps the registration cause and redacts the later vendor failure.
        throw new Error(`${failure.message}; ${holderError(error).message}`, { cause: failure });
      }
    },
  };
}

export function createWslHolderManager(context: HolderContext, runTool: ToolRunner, createTaskManager = createWindowsTaskServiceManager, launcherDirectory?: string) {
  const local = context.environment.LOCALAPPDATA;
  if (local === undefined) throw new SetupStepFailed("LOCALAPPDATA missing");
  const taskHost = context.platform === "win32" && context.architecture === "x64" ? packagedTaskHost() : null;
  return createTaskManager({ platform: context.platform, launcherDirectory: launcherDirectory ?? win32.join(local, "Cairn", "setup"), runTool, taskHost });
}

/** Whether a Docker context address is a local engine; undefined when the address cannot be parsed. */
function localDockerAddress(address: string, windowsNative: boolean): boolean | undefined {
  if (windowsNative && /^npipe:\/{2,4}\.\/pipe\/[^/\\]+$/iu.test(address)) return true;
  let target: URL;
  try { target = new URL(address); }
  catch { return undefined; }
  return target.protocol === "tcp:" && (target.hostname.toLowerCase() === "localhost" || (isIP(target.hostname) === 4 && target.hostname.startsWith("127.")) || target.hostname === "[::1]");
}

const DOCKER_CONTEXT = ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"];

export function createSetupReadinessRuntime(context: SetupToolContext, createTaskManager: typeof createWindowsTaskServiceManager = createWindowsTaskServiceManager,
  gatewayEndpoint: () => string | undefined = () => configuredGatewayDockerEndpoint(context.environment),
  { captureProgram = captureReadinessProgram, clock = admissionClock }: { captureProgram?: typeof captureReadinessProgram; clock?: AdmissionClock } = {}): ReadinessRuntime {
  const capture = (program: string, argumentsList: readonly string[]) => captureProgram(context, program, argumentsList);
  const windowsHolder = () => createWslHolderRuntime(createWslHolderManager(context, createSetupCommandRunner(context), createTaskManager),
    wslHolderSpec(context));
  const unavailableDocker = async (availability: Readonly<Record<"wsl" | "native", "absent" | "unavailable">>) => {
    for (const backend of ["wsl", "native"] as const) {
      if (availability[backend] !== "unavailable") continue;
      const program = backend === "wsl" ? "wsl.exe" : "docker";
      const args = backend === "wsl" ? ["--exec", "docker", ...DOCKER_CONTEXT] : DOCKER_CONTEXT;
      const probe = await withinGatewayReadiness(clock, clock.now() + WSL_HOLDER_START_MILLISECONDS,
        signal => captureProgram({ ...context, signal }, program, args), false, context.signal);
      if (probe.exitCode === 127 || (backend === "wsl" && wslDockerPrerequisiteHint({
        code: probe.exitCode, output: `${probe.stdout}\n${probe.stderr}`,
      }) !== undefined)) continue;
      return { state: "unknown" as const, reason: backend === "wsl" ? "Start Docker in WSL, then rerun setup" : "Start Docker, then rerun setup" };
    }
    return undefined;
  };
  const docker = async () => {
    // A configured gateway endpoint is the only engine setup accepts: the current context and WSL are never asked.
    const inspect = async (backend: "native" | "wsl", configured?: string): Promise<Awaited<ReturnType<ReadinessRuntime["docker"]>>> => {
      const program = backend === "native" ? "docker" : "wsl.exe";
      const prefix = configured !== undefined ? ["--host", configured] : backend === "native" ? [] : ["--exec", "docker"];
      let unixSocket = false;
      if (configured === undefined) {
        const endpoint = await capture(program, [...prefix, ...DOCKER_CONTEXT]);
        if (endpoint.exitCode !== 0) return dockerServerCheck(endpoint, backend);
        const address = endpoint.stdout.trim();
        unixSocket = address.startsWith("unix:///") && address.length > 8;
        const local = unixSocket || localDockerAddress(address, context.platform === "win32" && backend === "native");
        if (local === undefined) return { state: "unknown", reason: "Docker endpoint unconfirmed" };
        if (!local) return { state: "conflicting", reason: "Select a local Docker engine" };
      }
      return dockerServerCheck(await capture(program, [...prefix, "info", "--format", "{{.ServerVersion}}"]), backend, unixSocket ? context.platform : undefined);
    };
    try {
      const configured = gatewayEndpoint();
      if (context.platform === "win32" && configured === undefined) {
        const reading = await withinGatewayReadiness(clock, clock.now() + WSL_HOLDER_START_MILLISECONDS,
          () => readGatewayDockerRecord(withSystemHome(context.environment)), false, context.signal);
        if ("error" in reading) throw reading.error;
        const ids = recordedGatewayContainerIds(reading.gateway);
        if (ids.size > 0) {
          const located = await findGatewayDocker((program, args, _mode, signal) =>
            captureProgram({ ...context, signal: signal ?? context.signal }, program, args), ids, clock, context.signal);
          if (located.kind === "found") return await inspect(located.backend);
          const unresolved = await unavailableDocker(located);
          if (unresolved !== undefined) return unresolved;
        }
      }
      const native = await inspect("native", configured);
      return native.state === "absent" && context.platform === "win32" && configured === undefined ? await inspect("wsl") : native;
    } catch { return { state: "unknown" as const, reason: "Cannot check Docker server" }; }
  };
  return {
    openSsh: async () => {
      const root = context.environment.SystemRoot ?? context.environment.SYSTEMROOT;
      if (root === undefined || !win32.isAbsolute(root)) throw new SetupStepFailed("Windows directory missing");
      try { await lstat(win32.join(root, "System32", "OpenSSH", "ssh.exe")); }
      catch (error) { if (hasCode(error, "ENOENT")) return { state: "absent", reason: "Install Windows OpenSSH Client" }; throw error; }
      const path = await discoverCorpusProgram(context.environment, "ssh", "win32");
      const result = await capture(path, ["-V"]);
      return result.exitCode === 0 && /^OpenSSH_for_Windows_\S+/u.test(result.stderr.trim()) ? { state: "done-and-ours", reason: "Windows OpenSSH ready", path } : { state: "unknown", reason: "Windows OpenSSH unconfirmed" };
    },
    docker,
    holder: () => windowsHolder().holder(),
    installHolder: beforeInstall => windowsHolder().installHolder(beforeInstall),
  };
}
