import { spawn } from "node:child_process";
import { createDockerBackendSelector } from "@cairn/host-service";

/** A Docker reply that may carry a key on stdout, so neither the caller nor this module logs it. 124 means it was killed at its timeout. */
export type DockerRun = Readonly<{ exitCode: number; stdout: string }>;

/**
 * Runs one Docker CLI command, writing `input` to its stdin, and kills it after
 * `timeoutMilliseconds`. Secrets travel only on stdin and stdout, never in argv, and stderr is
 * discarded because a failing script can echo its input there.
 */
export type DockerRunner = (argumentsList: readonly string[], input: string | undefined, timeoutMilliseconds: number, signal?: AbortSignal) => Promise<DockerRun>;

const MAX_STDOUT_BYTES = 256 * 1024;
const DOCKER_MISSING_EXIT = 127;
const DOCKER_KILLED_EXIT = 124;

/**
 * With `endpoint` (connector.modelGateway.dockerHost), every command goes to that endpoint only: no
 * WSL fallback and no remembered selection. A failure the endpoint cannot confirm it survived
 * becomes exit 127, which key admin reports as the gateway being unreachable.
 */
export function systemDockerRunner(platform: NodeJS.Platform = process.platform, endpoint?: string): DockerRunner {
  const execute = (program: string, argumentsList: readonly string[], input: string | undefined, timeoutMilliseconds: number, signal?: AbortSignal) => new Promise<DockerRun>((settle) => {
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
    child.on("error", () => { if (!signal?.aborted) settle({ exitCode: 127, stdout: "" }); });
    child.on("close", (code, signal) => {
      const exitCode = signal === "SIGKILL" ? 124 : size > limit ? 1 : code ?? 1;
      settle({ exitCode, stdout: Buffer.concat(chunks).toString("utf8") });
    });
    child.stdin.end(input ?? "");
  });
  if (endpoint !== undefined) {
    return async (argumentsList, input, timeoutMilliseconds, signal) => {
      const deadline = Date.now() + timeoutMilliseconds;
      const result = await execute("docker", ["--host", endpoint, ...argumentsList], input, timeoutMilliseconds, signal);
      if (result.exitCode === 0 || result.exitCode === DOCKER_KILLED_EXIT || result.exitCode === DOCKER_MISSING_EXIT) return result;
      const remaining = deadline - Date.now();
      if (remaining <= 0) return { exitCode: DOCKER_KILLED_EXIT, stdout: "" };
      const server = await execute("docker", ["--host", endpoint, "info", "--format", "{{.ServerVersion}}"], undefined, remaining, signal);
      if (server.exitCode === 0 && server.stdout.trim().length > 0) return result;
      return { exitCode: server.exitCode === DOCKER_KILLED_EXIT ? DOCKER_KILLED_EXIT : DOCKER_MISSING_EXIT, stdout: "" };
    };
  }
  let probeDeadline: number | undefined;
  const select = createDockerBackendSelector((program, argumentsList) => {
    const remaining = (probeDeadline ?? Date.now()) - Date.now();
    return remaining > 0 ? execute(program, argumentsList, undefined, remaining) : Promise.resolve({ exitCode: 124, stdout: "" });
  });
  let discovery: ReturnType<typeof select> | undefined;
  return async (argumentsList, input, timeoutMilliseconds, signal) => {
    if (platform !== "win32") return execute("docker", argumentsList, input, timeoutMilliseconds, signal);
    const deadline = Date.now() + timeoutMilliseconds;
    if (discovery === undefined) {
      probeDeadline = deadline;
      discovery = select().finally(() => { discovery = undefined; });
    }
    const chosen = await discovery;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { exitCode: 124, stdout: "" };
    if (chosen.backend === undefined) return { exitCode: chosen.native.exitCode === 124 || chosen.wsl?.exitCode === 124 ? 124 : 127, stdout: "" };
    return execute(chosen.backend === "wsl" ? "wsl.exe" : "docker",
      chosen.backend === "wsl" ? ["--exec", "docker", ...argumentsList] : argumentsList, input, remaining, signal);
  };
}
