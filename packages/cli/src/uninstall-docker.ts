import { findGatewayPin } from "@cairn/contract/fleet";
import type { ModelGatewayContainerRecord } from "./model-gateway-record.ts";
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

export const foreignContainerLine = (name: string): string => `Left Docker container ${name}: not the container the install created.`;

export const foreignVolumeLine = (name: string, commandPrefix = "docker"): string =>
  `Left Docker volume ${name}: it does not carry Cairn's label. Remove it with: ${commandPrefix} volume rm ${name}`;

/** Whether the container under a recorded name is the recorded one; the uninstall and its preview both ask this. */
export async function findRecordedContainer(adapter: ModelGatewayDockerAdapter, resource: ModelGatewayContainerRecord): Promise<Readonly<{ found: "ours"; id: string }> | Readonly<{ found: "absent" | "foreign" | "unchecked" }>> {
  const inspected = await adapter.run(["container", "inspect", "--format", "{{.Id}} {{.Config.Image}}", resource.name]);
  if (inspected.exitCode !== 0) {
    const listing = await adapter.run(["container", "ls", "--all", "--quiet", "--filter", `name=^${resource.name}$`]);
    return { found: listing.exitCode === 0 && listing.stdout.trim() === "" ? "absent" : "unchecked" };
  }
  const [id = "", image] = inspected.stdout.trim().split(" ");
  const gemini = findGatewayPin("gemini", resource.image) !== undefined;
  return (resource.containerId === undefined ? gemini || image !== resource.image : id !== resource.containerId) ? { found: "foreign" } : { found: "ours", id };
}

export async function removeContainer(adapter: ModelGatewayDockerAdapter, resource: ModelGatewayContainerRecord,
  print: (line: string) => void, problems: string[]): Promise<boolean> {
  const live = await findRecordedContainer(adapter, resource);
  if (live.found === "absent") { print(`Already absent: Docker container ${resource.name}.`); return true; }
  if (live.found === "unchecked") { problems.push(`Docker container ${resource.name} could not be inspected`); return false; }
  if (live.found !== "ours") { print(foreignContainerLine(resource.name)); return false; }
  // By the ID just checked: another container may take the name before the removal.
  const removed = await adapter.run(["container", "rm", "--force", live.id]);
  if (removed.exitCode !== 0) { problems.push(`Docker container ${resource.name} removal failed`); return false; }
  print(`Removed Docker container ${resource.name}.`);
  return true;
}

/** Only Docker's own empty listing proves it: an answer Docker did not give means the volume may still be there. */
export async function volumeGone(adapter: ModelGatewayDockerAdapter, name: string): Promise<boolean> {
  const listing = await adapter.run(["volume", "ls", "--quiet", "--filter", `name=^${name}$`]).catch((error: unknown) => ({ exitCode: 1, stdout: "", error }));
  return listing.exitCode === 0 && listing.stdout.trim() === "";
}

export async function removeVolume(adapter: ModelGatewayDockerAdapter, name: string, print: (line: string) => void, problems: string[]): Promise<void> {
  const removed = await adapter.run(["volume", "rm", name]);
  const listing = await adapter.run(["volume", "ls", "--quiet", "--filter", `name=^${name}$`]);
  if (listing.exitCode !== 0 || listing.stdout.trim() !== "") problems.push(`Docker volume ${name} removal failed`);
  else print(removed.exitCode === 0 ? `Removed Docker volume ${name}.` : `Already absent: Docker volume ${name}.`);
}
