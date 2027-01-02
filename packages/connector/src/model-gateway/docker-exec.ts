import { spawn } from "node:child_process";
import { addAbortListener } from "node:events";
import { readFile } from "node:fs/promises";
import { createDockerBackendSelector, findGatewayDockerBackend, type DockerProbeResult, type GatewayDockerBackend, type GatewayDockerSearch, type GatewayDockerTargets } from "@cairn/host-service";

/** A Docker reply that may carry a key on stdout, so neither the caller nor this module logs it. 124 means it was killed at its timeout. */
export type DockerRun = Readonly<{ exitCode: number; stdout: string }>;

/**
 * Runs one Docker CLI command, writing `input` to its stdin, and kills it after
 * `timeoutMilliseconds`. Secrets travel only on stdin and stdout, never in argv, and stderr is
 * discarded because a failing script can echo its input there.
 */
export type DockerRunner = (argumentsList: readonly string[], input: string | undefined, timeoutMilliseconds: number, signal?: AbortSignal) => Promise<DockerRun>;

export type SystemDockerRunnerOptions = Readonly<{
  recordPath?: string | (() => string); readTargets?: () => Promise<GatewayDockerTargets>; onDiagnostic?: (message: string) => void;
  onSearch?: (outcome: GatewayDockerSearch["kind"]) => void; now?: () => number; cacheMilliseconds?: number;
}>;

/** A container's ID or name, as Docker takes it. */
const CONTAINER_REFERENCE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u;
const MAX_STDOUT_BYTES = 256 * 1024;
const DOCKER_MISSING_EXIT = 127;
const DOCKER_KILLED_EXIT = 124;
const WSL_COMMAND_RESERVE_MILLISECONDS = 1_000;
export const GATEWAY_DOCKER_MATCH_CACHE_MILLISECONDS = 30_000;
export const ANOTHER_DOCKER_DIAGNOSTIC = "model gateway: another Docker answered without any recorded gateway container";
const UNREADABLE_RECORD_DIAGNOSTIC = "model gateway: gateway install record could not be read; refusing to select Docker";
export function recordedGatewayTargets(containers: readonly RecordedContainer[]): GatewayDockerTargets {
  return { ids: new Set(containers.flatMap((entry) => entry.id === undefined ? [] : [entry.id])), names: new Set(containers.flatMap((entry) => entry.name === undefined ? [] : [entry.name])) };
}

export type RecordedContainer = Readonly<{ id: string | undefined; name: string | undefined; dockerHost: string | undefined }>;
type RawResource = Readonly<{ kind?: unknown; name?: unknown; containerId?: unknown; created?: unknown }>;

/** Cairn's own by ID only: a move renames it, and a new one can take the old name. Its owner may have replaced theirs, so the name counts too. */
export function recordedGatewayContainers(resources: unknown, dockerHost: string | undefined): RecordedContainer[] {
  if (!Array.isArray(resources)) throw new Error("Invalid gateway install record.");
  const reference = (value: unknown) => {
    if (value !== undefined && (typeof value !== "string" || !CONTAINER_REFERENCE.test(value))) throw new Error("Invalid gateway install record.");
    return value;
  };
  return (resources as readonly RawResource[]).filter(({ kind }) => kind === "container").map(({ name, containerId, created }) => {
    const id = reference(containerId);
    const named = created === true && id !== undefined ? undefined : reference(name);
    if (id === undefined && named === undefined) throw new Error("Invalid gateway install record.");
    return { id, name: named, dockerHost };
  });
}

type RecordReading = Readonly<{ kind: "targets"; targets: GatewayDockerTargets }> | Readonly<{ kind: "unreadable"; cause: unknown }>;
type DiscoveryOutcome = Readonly<{ kind: "backend"; backend: GatewayDockerBackend }> | Readonly<{ kind: "failed"; exitCode: number }>;

async function readInstallRecordTargets(recordPath: string | (() => string)): Promise<RecordReading> {
  try {
    const parsed = JSON.parse(await readFile(typeof recordPath === "string" ? recordPath : recordPath(), "utf8")) as { version?: unknown; modelGateway?: unknown };
    const gateway = parsed?.modelGateway;
    if (parsed?.version !== 1 || (gateway !== undefined && (typeof gateway !== "object" || gateway === null || Array.isArray(gateway)))) return { kind: "unreadable", cause: new Error("Invalid gateway install record.") };
    const resources = (gateway as { resources?: unknown } | undefined)?.resources;
    if (resources === undefined) return { kind: "targets", targets: { ids: new Set(), names: new Set() } };
    return { kind: "targets", targets: recordedGatewayTargets(recordedGatewayContainers(resources, undefined)) };
  } catch (error) {
    if (error instanceof Error && "code" in error && error.code === "ENOENT") return { kind: "targets", targets: { ids: new Set(), names: new Set() } };
    return { kind: "unreadable", cause: error };
  }
}

/**
 * With `endpoint` (connector.modelGateway.dockerHost), every command goes to that endpoint only: no
 * WSL fallback and no remembered selection. A failure the endpoint cannot confirm it survived
 * becomes exit 127, which key admin reports as the gateway being unreachable.
 */
export function systemDockerRunner(platform: NodeJS.Platform = process.platform, endpoint?: string, options?: SystemDockerRunnerOptions): DockerRunner {
  const now = options?.now ?? (() => Date.now());
  const cacheMilliseconds = options?.cacheMilliseconds ?? GATEWAY_DOCKER_MATCH_CACHE_MILLISECONDS;
  const execute = (program: string, argumentsList: readonly string[], input: string | undefined, timeoutMilliseconds: number, signal?: AbortSignal) => new Promise<DockerProbeResult>((settle) => {
    if (signal?.aborted) { settle({ exitCode: 124, stdout: "" }); return; }
    const child = spawn(program, [...argumentsList], {
      stdio: ["pipe", "pipe", "ignore"],
      signal,
      timeout: timeoutMilliseconds,
      killSignal: "SIGKILL",
      windowsHide: true,
    });
    const limit = signal === undefined ? MAX_STDOUT_BYTES : 5 * 1024 * 1024;
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout.on("data", (chunk: Buffer) => {
      size += chunk.byteLength;
      if (size <= limit) chunks.push(chunk);
    });
    child.stdin.on("error", () => undefined);
    child.on("error", (error: NodeJS.ErrnoException) => {
      if (!signal?.aborted) settle({ exitCode: 127, stdout: "", ...(typeof error.code === "string" ? { spawnErrorCode: error.code } : {}) });
    });
    child.on("close", (code, closeSignal) => {
      const exitCode = closeSignal === "SIGKILL" ? 124 : size > limit ? 1 : code ?? 1;
      settle({ exitCode, stdout: Buffer.concat(chunks).toString("utf8") });
    });
    child.stdin.end(input ?? "");
  });
  const toRun = ({ exitCode, stdout }: DockerProbeResult): DockerRun => ({ exitCode, stdout });
  if (endpoint !== undefined) {
    return async (argumentsList, input, timeoutMilliseconds, signal) => {
      const deadline = Date.now() + timeoutMilliseconds;
      const result = toRun(await execute("docker", ["--host", endpoint, ...argumentsList], input, timeoutMilliseconds, signal));
      if (result.exitCode === 0 || result.exitCode === DOCKER_KILLED_EXIT || result.exitCode === DOCKER_MISSING_EXIT) return result;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { exitCode: DOCKER_KILLED_EXIT, stdout: "" };
      const server = await execute("docker", ["--host", endpoint, "info", "--format", "{{.ServerVersion}}"], undefined, remaining, signal);
      if (server.exitCode === 0 && server.stdout.trim().length > 0) return result;
      return { exitCode: server.exitCode === DOCKER_KILLED_EXIT ? DOCKER_KILLED_EXIT : DOCKER_MISSING_EXIT, stdout: "" };
    };
  }
  const hasRecord = options?.readTargets !== undefined || options?.recordPath !== undefined;
  const readTargets = async (): Promise<RecordReading> => {
    if (options?.readTargets === undefined) return await readInstallRecordTargets(options!.recordPath!);
    try { return { kind: "targets", targets: await options.readTargets() }; }
    catch (error) { return { kind: "unreadable", cause: error }; }
  };
  let remembered: Readonly<{ backend: GatewayDockerBackend; expiresAt: number }> | undefined;
  let reportedDiagnostic: string | undefined;
  let probeDeadline: number | undefined;
  let discovery: Promise<DiscoveryOutcome> | undefined;
  const reportOnce = (message: string) => { if (reportedDiagnostic !== message) { reportedDiagnostic = message; options?.onDiagnostic?.(message); } };
  const remember = (backend: GatewayDockerBackend) => { reportedDiagnostic = undefined; remembered = cacheMilliseconds > 0 ? { backend, expiresAt: now() + cacheMilliseconds } : undefined; };
  const fallbackSelect = createDockerBackendSelector((program, argumentsList) => {
    const remaining = (probeDeadline ?? now()) - now();
    return remaining > 0 ? execute(program, argumentsList, undefined, remaining) : Promise.resolve({ exitCode: DOCKER_KILLED_EXIT, stdout: "" });
  });
  // Cap native Docker listings at half the remaining budget; WSL gets the rest minus a command reserve so cold starts finish.
  const listingProbe = (program: string, argumentsList: readonly string[]) => {
    const remaining = (probeDeadline ?? now()) - now();
    if (remaining <= 0) return Promise.resolve({ exitCode: DOCKER_KILLED_EXIT, stdout: "" });
    const limit = program === "docker" ? Math.floor(remaining / 2) : remaining - Math.min(WSL_COMMAND_RESERVE_MILLISECONDS, Math.floor(remaining / 2));
    return execute(program, argumentsList, undefined, Math.max(1, limit));
  };
  const runCommand = async (backend: GatewayDockerBackend, argumentsList: readonly string[], input: string | undefined, deadline: number, signal?: AbortSignal): Promise<DockerRun> => {
    const remaining = deadline - now();
    if (remaining <= 0) return { exitCode: DOCKER_KILLED_EXIT, stdout: "" };
    return toRun(await execute(backend === "wsl" ? "wsl.exe" : "docker", backend === "wsl" ? ["--exec", "docker", ...argumentsList] : argumentsList, input, remaining, signal));
  };
  const selectRecorded = async (targets: GatewayDockerTargets): Promise<DiscoveryOutcome> => {
    const found = await findGatewayDockerBackend(listingProbe, targets);
    options?.onSearch?.(found.kind);
    if (found.kind === "found") { remember(found.backend); return { kind: "backend", backend: found.backend }; }
    remembered = undefined;
    if (found.kind === "absent") {
      if (found.native.status === "absent" || found.wsl.status === "absent") reportOnce(ANOTHER_DOCKER_DIAGNOSTIC);
      return { kind: "failed", exitCode: DOCKER_MISSING_EXIT };
    }
    if (found.reason !== undefined) reportOnce(`model gateway: ${found.reason}`);
    const timedOut = found.native.result.exitCode === DOCKER_KILLED_EXIT || found.wsl.result.exitCode === DOCKER_KILLED_EXIT || (probeDeadline ?? now()) - now() <= 0;
    return { kind: "failed", exitCode: timedOut ? DOCKER_KILLED_EXIT : DOCKER_MISSING_EXIT };
  };
  const selectBackend = async (): Promise<DiscoveryOutcome> => {
    if (hasRecord) {
      const reading = await readTargets();
      if (reading.kind === "unreadable") {
        options?.onSearch?.("unavailable"); remembered = undefined; reportOnce(UNREADABLE_RECORD_DIAGNOSTIC);
        return { kind: "failed", exitCode: DOCKER_MISSING_EXIT };
      }
      if (reading.targets.ids.size > 0 || (reading.targets.names?.size ?? 0) > 0) return await selectRecorded(reading.targets);
    }
    const chosen = await fallbackSelect();
    if (chosen.backend === undefined) {
      return { kind: "failed", exitCode: chosen.native.exitCode === DOCKER_KILLED_EXIT || chosen.wsl?.exitCode === DOCKER_KILLED_EXIT ? DOCKER_KILLED_EXIT : DOCKER_MISSING_EXIT };
    }
    reportedDiagnostic = undefined;
    return { kind: "backend", backend: chosen.backend };
  };
  const discover = (deadline: number): Promise<DiscoveryOutcome> => {
    if (discovery === undefined) {
      probeDeadline = deadline;
      discovery = selectBackend().finally(() => { discovery = undefined; });
    }
    return discovery;
  };
  const awaitDiscovery = async (deadline: number, signal?: AbortSignal): Promise<DiscoveryOutcome> => {
    if (signal?.aborted) return { kind: "failed", exitCode: DOCKER_KILLED_EXIT };
    const pending = discover(deadline);
    if (signal === undefined) return await pending;
    const aborted = Promise.withResolvers<DiscoveryOutcome>();
    const listener = addAbortListener(signal, () => aborted.resolve({ kind: "failed", exitCode: DOCKER_KILLED_EXIT }));
    try { return await Promise.race([pending, aborted.promise]); } finally { listener[Symbol.dispose](); }
  };
  return async (argumentsList, input, timeoutMilliseconds, signal) => {
    if (platform !== "win32") return toRun(await execute("docker", argumentsList, input, timeoutMilliseconds, signal));
    const deadline = now() + timeoutMilliseconds;
    const cached = remembered !== undefined && now() < remembered.expiresAt ? remembered.backend : undefined;
    if (cached !== undefined) {
      const result = await runCommand(cached, argumentsList, input, deadline, signal);
      if (result.exitCode !== 0) remembered = undefined;
      return result;
    }
    const chosen = await awaitDiscovery(deadline, signal);
    if (chosen.kind === "failed") return { exitCode: chosen.exitCode, stdout: "" };
    const result = await runCommand(chosen.backend, argumentsList, input, deadline, signal);
    if (result.exitCode !== 0) remembered = undefined;
    return result;
  };
}
