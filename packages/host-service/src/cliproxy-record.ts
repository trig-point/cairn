import { findGatewayPin, MODEL_GATEWAY_CONTAINER_NAMES } from "@cairn/contract/fleet";
import type { CliproxyDocker } from "./cliproxy-management.ts";

type CliproxyInstallRecord = Readonly<{
  resources: readonly (Readonly<{ kind: "volume" }> | ContainerRecord)[];
}>;
type ContainerRecord = Readonly<{
  kind: "container"; name: string; image: string; volume: string; containerId?: string; created: boolean;
}>;

type InstalledGemini = Readonly<{ id: string; name: string; volume: string; image: string; running: boolean; startedAt: string }>;
type GeminiInspection =
  | Readonly<{ status: "verified"; target: InstalledGemini }>
  | Readonly<{ status: "install-record-unavailable" | "unreachable" | "container-identity-mismatch" }>;

/** Docker's running flag and start time, and nothing after them. */
const STATE = /^(true|false)\|([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,9})?Z)$/u;

export async function resolveInstalledGemini(record: CliproxyInstallRecord | undefined, adapter: CliproxyDocker,
  signal: AbortSignal, name?: string): Promise<InstalledGemini | undefined> {
  const result = await inspectInstalledGemini(record, adapter, signal, name);
  return result.status === "verified" ? result.target : undefined;
}

export async function inspectInstalledGemini(record: CliproxyInstallRecord | undefined, adapter: CliproxyDocker,
  signal: AbortSignal, name: string = MODEL_GATEWAY_CONTAINER_NAMES.gemini): Promise<GeminiInspection> {
  const resource = record?.resources.find((entry): entry is ContainerRecord => entry.kind === "container" && entry.name === name);
  if (resource?.containerId === undefined || !validContainerId(resource.containerId) || !resource.created
    || !validName(resource.volume) || findGatewayPin("gemini", resource.image)?.repoDigest !== resource.image) return { status: "install-record-unavailable" };
  if (signal.aborted) return { status: "unreachable" };
  const result = await adapter.run(["container", "inspect", "--format",
    '{{.Id}}|{{.Name}}|{{index .Config.Labels "cairn.created"}}|{{json .HostConfig.CapDrop}}|{{json .HostConfig.SecurityOpt}}|{{range .Mounts}}{{.Type}}:{{.Name}}:{{.Destination}}:{{.RW}}{{end}}|{{.State.Running}}|{{.State.StartedAt}}',
    resource.containerId], "capture", signal).catch(() => undefined);
  if (result?.exitCode !== 0 || signal.aborted) return { status: "unreachable" };
  const output = result.stdout.trim();
  const identity = `${resource.containerId}|/${name}|1|["ALL"]|["no-new-privileges"]|volume:${resource.volume}:/data:true|`;
  const state = output.startsWith(identity) ? STATE.exec(output.slice(identity.length)) : null;
  if (state === null) return { status: "container-identity-mismatch" };
  return { status: "verified", target: { id: resource.containerId, name, volume: resource.volume, image: resource.image,
    running: state[1] === "true", startedAt: state[2]! } };
}

function validName(value: string): boolean {
  return /^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/u.test(value);
}

function validContainerId(value: string): boolean {
  return /^[a-f0-9]{64}$/u.test(value);
}
