import type { DockerCommandResult, ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { dockerWindowsPipeMissing } from "./uninstall-docker-windows.ts";

function dockerDiagnostic(result: DockerCommandResult): string {
  return `${result.stderr ?? ""}\n${result.stdout}`;
}

function knownConnectionFailure(result: DockerCommandResult): boolean {
  if (result.exitCode === 0 || result.spawnErrorCode !== undefined) return false;
  const detail = dockerDiagnostic(result);
  if (/permission denied|access is denied|unauthorized|forbidden/iu.test(detail)) return false;
  return dockerWindowsPipeMissing(detail)
    || /^(?:error:\s*)?cannot connect to the docker daemon(?: at [^\r\n]+)?\.?\s+is the docker daemon running\?/imu.test(detail)
    || /(?:error during connect|failed to connect to the docker api)[^\r\n]*(?:no such file or directory|connection refused)/iu.test(detail);
}

export function dockerServerUnreachable(adapter: ModelGatewayDockerAdapter, result?: DockerCommandResult): boolean {
  const probes = adapter.failedServerProbes;
  if (probes === undefined) return result !== undefined && knownConnectionFailure(result);
  const nativeUnreachable = knownConnectionFailure(probes.native);
  const wslUnreachable = knownConnectionFailure(probes.wsl);
  const wslMissing = probes.wsl.spawnErrorCode === "ENOENT"
    || (probes.wsl.spawnErrorCode === undefined
      && /(?:WSL|Windows Subsystem for Linux) has no installed distributions|WSL_E_(?:DEFAULT_)?DISTRO_NOT_FOUND|execvpe\(docker\) failed: no such file or directory|the command ['"]docker['"] could not be found in this WSL 2 distro/iu.test(dockerDiagnostic(probes.wsl)));
  return (nativeUnreachable && (wslUnreachable || wslMissing)) || (wslUnreachable && probes.native.spawnErrorCode === "ENOENT");
}

export function leftoverDockerLine(kind: "container" | "volume" | "image", name: string): string {
  return `Left Docker ${kind} ${name}: server unreachable.`;
}
