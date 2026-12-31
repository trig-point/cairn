import { inspect } from "node:util";
import { findGatewayPin } from "@cairn/contract/fleet";
import { MODEL_BALANCER_IDS, type ModelBalancerId } from "@cairn/contract/config";
import { withGatewayCheckHelpers, type CheckHelpers } from "./gateway-move-check-helpers.ts";
import { helperOutput } from "./gateway-move-volume.ts";
import { failedStep, refusal, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { buildPlan, type ContainerPlan } from "./model-gateway-install.ts";
import { gatewayName, resolveInstalledGemini, type ModelGatewayInstallRecord } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter, ModelGatewayPlanOverride } from "./model-gateway-runtime.ts";

/** Environment values of a container. JSON and `inspect` show the names only; `entries` is the one way to the values. */
export class PrivateEnvironment {
  readonly #entries: ReadonlyMap<string, string>;
  constructor(entries: ReadonlyMap<string, string>) { this.#entries = entries; }
  names(): string[] { return [...this.#entries.keys()]; }
  entries(): (readonly [string, string])[] { return [...this.#entries]; }
  toJSON(): string[] { return this.names(); }
  [inspect.custom](): string[] { return this.names(); }
}

export type GatewayMoveContainer = Readonly<{
  kind: ModelBalancerId;
  plan: ContainerPlan;
  id: string;
  /** What the container was made from: a reference for a pin, an image ID otherwise. */
  image: string;
  imageId: string;
  architecture: string;
  /** `pull` names a registry digest; `stream` is an image that is in no registry. */
  transfer: Readonly<{ pull: string }> | Readonly<{ stream: true }>;
  imageBytes: number;
  volumeBytes: number;
  environment: PrivateEnvironment;
  /** Undefined where the image's own applies. */
  command?: readonly string[];
  entrypoint?: string;
  stopTimeout?: number;
  ports: readonly Readonly<{ hostPort: number; containerPort: number }>[];
  restartPolicy: string;
  createdByCairn: boolean;
}>;

export type GatewayMoveSource = Readonly<{
  engineId: string;
  containers: readonly GatewayMoveContainer[];
  refusals: readonly GatewayMoveRefusal[];
}>;

export type PortProblem = (kind: ModelBalancerId, port: number) => Promise<string | undefined>;

/** Docker's own output can hold environment values, so a failure names only the step. */
export async function dockerText(adapter: ModelGatewayDockerAdapter, argumentsList: readonly string[], step: string, signal?: AbortSignal): Promise<string> {
  const result = await adapter.run(argumentsList, "capture", signal);
  signal?.throwIfAborted();
  if (result.exitCode !== 0) throw new Error(`Docker could not ${step}.`);
  return result.stdout.trim();
}

/** Free bytes of the engine's data drive, read from inside a container. */
export function parseFreeBytes(dfOutput: string): number {
  const free = Number(dfOutput.trim().split("\n").at(-1)?.split(/\s+/u)[3]);
  if (!Number.isFinite(free)) throw new Error("Docker did not report free disk space.");
  return free * 1024;
}

/** Room the old engine needs while its gateways' data is packed. */
export const GATEWAY_MOVE_HEADROOM_BYTES = 1024 ** 3;

function recordRefusals(gateway: ModelGatewayInstallRecord): GatewayMoveRefusal[] {
  return [
    // "accepted" is recorded only when the old container could not be removed, and that one still mounts the data.
    ...(gateway.move === undefined ? [] : [refusal("update-unfinished", "A TeamClaude update is not finished. Run: cairn model-gateway update")]),
    ...(gateway.unfinished === undefined ? [] : [refusal("setup-unfinished", `Setup is not finished for: ${gateway.unfinished.map(gatewayName).join(", ")}.`)]),
    ...(gateway.removingGemini === undefined ? [] : [refusal("removal-unfinished", "Gemini's removal is not finished.")]),
  ];
}

function setUpBalancers(gateway: ModelGatewayInstallRecord, override: ModelGatewayPlanOverride | undefined, stateDirectory: string): ModelBalancerId[] {
  if (gateway.balancers !== undefined) return [...gateway.balancers];
  const names = new Set(gateway.resources.map((resource) => resource.name));
  const plan = buildPlan(stateDirectory, override, MODEL_BALANCER_IDS);
  return plan === undefined ? [] : MODEL_BALANCER_IDS.filter((kind) => names.has(plannedContainer(plan, kind).name));
}

function plannedContainer(plan: NonNullable<ReturnType<typeof buildPlan>>, kind: ModelBalancerId): ContainerPlan {
  return kind === "claude" ? plan.teamClaude : kind === "codex" ? plan.codexLb : plan.cliproxy;
}

export type ReadOldGatewayInputs = Readonly<{
  adapter: ModelGatewayDockerAdapter;
  environment: NodeJS.ProcessEnv;
  gateway: ModelGatewayInstallRecord;
  stateDirectory: string;
  codexGatewayImage: string | undefined;
  /** This machine's client ports after the move, saved or default, and who says whether they are free. */
  clientPorts: Readonly<Partial<Record<ModelBalancerId, number>>>;
  portProblem: PortProblem;
  override?: ModelGatewayPlanOverride;
  signal?: AbortSignal;
}>;

/** Reads the old machine and changes nothing. */
export async function readOldGateway(inputs: ReadOldGatewayInputs): Promise<GatewayMoveSource> {
  const refusals = recordRefusals(inputs.gateway);
  const containers: GatewayMoveContainer[] = [];
  let engineId = "";
  try {
    await withGatewayCheckHelpers(inputs.environment, inputs.adapter, async helpers => {
      engineId = await dockerText(inputs.adapter, ["info", "--format", "{{.ID}}"], "read the engine's ID", inputs.signal);
      await readGateways(inputs, containers, refusals, helpers);
    });
  } catch (error) {
    refusals.push(failedStep("Reading this gateway", error, inputs.signal));
  }
  return { engineId, containers, refusals };
}

async function readGateways(inputs: ReadOldGatewayInputs, containers: GatewayMoveContainer[], refusals: GatewayMoveRefusal[], helpers: CheckHelpers): Promise<void> {
  const { adapter, gateway, stateDirectory, override, signal } = inputs;
  const balancers = setUpBalancers(gateway, override, stateDirectory);
  const plan = buildPlan(stateDirectory, override, balancers);
  if (plan === undefined || balancers.length === 0) {
    refusals.push(refusal("nothing-set-up", "No gateway is set up here."));
    return;
  }
  const logDriver = await dockerText(adapter, ["info", "--format", "{{.LoggingDriver}}"], "read the engine's log driver", signal);
  for (const kind of balancers) {
    const read = await readContainer(inputs, plannedContainer(plan, kind), kind, logDriver, helpers);
    if ("code" in read) refusals.push(read);
    else containers.push(read);
    const port = inputs.clientPorts[kind];
    const problem = port === undefined ? undefined : await inputs.portProblem(kind, port);
    if (problem !== undefined) refusals.push(refusal("client-port-taken", `Port ${port} on this machine is not free (${problem})`));
  }
  const first = containers[0];
  if (first !== undefined) {
    const free = parseFreeBytes(await helperOutput(adapter, ["run", "--rm", "--network", "none", "--entrypoint", "df", first.imageId, "-Pk", "/"], "Docker could not read free disk space.", signal ?? new AbortController().signal, [], helpers));
    if (free < GATEWAY_MOVE_HEADROOM_BYTES) refusals.push(refusal("old-engine-disk", "Not enough free disk in this machine's Docker."));
  }
}

type Inspected = Readonly<{
  Id: string; Image: string;
  State: Readonly<{ Running: boolean; Restarting: boolean; Paused: boolean; Health?: Readonly<{ Status: string }> }>;
  NetworkSettings: Readonly<{ Networks: Readonly<Record<string, unknown>> | null }>;
  Config: Readonly<Record<string, unknown>> & Readonly<{ Image: string; Env: readonly string[] | null; Cmd: readonly string[] | null; Entrypoint: readonly string[] | null; Hostname: string; StopTimeout?: number }>;
  HostConfig: Readonly<Record<string, unknown>> & Readonly<{ RestartPolicy: Readonly<{ Name: string; MaximumRetryCount?: number }>; NetworkMode: string;
    PortBindings: Readonly<Record<string, readonly Readonly<{ HostIp: string; HostPort: string }>[] | null>> | null;
    LogConfig: Readonly<{ Type: string; Config: Readonly<Record<string, string>> | null }> }>;
  Mounts: readonly Readonly<{ Type: string; Name?: string; Destination: string; RW: boolean }>[];
}>;

type InspectedImage = Readonly<{ Size: number; Architecture: string; RepoDigests: readonly string[] | null;
  Config: Readonly<Record<string, unknown>> & Readonly<{ Env?: readonly string[] | null; Cmd?: readonly string[] | null; Entrypoint?: readonly string[] | null }> }>;

async function readContainer(inputs: ReadOldGatewayInputs, plan: ContainerPlan, kind: ModelBalancerId, logDriver: string, helpers: CheckHelpers): Promise<GatewayMoveContainer | GatewayMoveRefusal> {
  const { adapter, gateway } = inputs;
  const name = plan.name;
  const { signal } = inputs;
  const found = await adapter.run(["container", "inspect", "--format", "{{json .}}", name], "capture", signal);
  signal?.throwIfAborted();
  if (found.exitCode !== 0) return refusal("gateway-down", `${gatewayName(kind)} has no container ${name}.`);
  const container = JSON.parse(found.stdout) as Inspected;
  const { Running, Restarting, Paused, Health } = container.State;
  if (!Running || Restarting || Paused || Health?.Status === "unhealthy") return refusal("gateway-down", `${gatewayName(kind)} is not running well. Start it first.`);
  const image = JSON.parse(await dockerText(adapter, ["image", "inspect", "--format", "{{json .}}", container.Image], `read ${name}'s image`, signal)) as InspectedImage;
  const reference = container.Config.Image;
  const pin = findGatewayPin(kind, reference);
  const named = kind === "codex" && inputs.codexGatewayImage === container.Image;
  if (!named && (pin === undefined || !(image.RepoDigests ?? []).includes(pin.repoDigest))) {
    return refusal("image-unknown", `${name} runs an image that Cairn does not know.`);
  }
  if (kind === "gemini" && await resolveInstalledGemini(gateway, adapter, signal ?? new AbortController().signal, name) === undefined) {
    return refusal("gemini-identity", `${name} is not the Gemini container Cairn installed.`);
  }
  const cannot = settingsThatStay(container, image, kind, plan, logDriver);
  const volume = await dockerText(adapter, ["volume", "inspect", "--format", "{{.Driver}} {{len .Options}}", plan.volume], `read volume ${plan.volume}`, signal);
  if (volume !== "local 0") cannot.push("volume driver");
  if (cannot.length > 0) return refusal("setting-cannot-move", `${name} has settings that cannot move: ${cannot.join(", ")}.`);
  const measured = await helperOutput(adapter, ["run", "--rm", "--network", "none", "--user", "0", "--entrypoint", "du",
    "--volume", `${plan.volume}:/measure:ro`, container.Image, "-sk", "/measure"], `Docker could not measure volume ${plan.volume}.`, signal ?? new AbortController().signal, [], helpers);
  const imageEnvironment = new Set(image.Config.Env ?? []);
  const environment = (container.Config.Env ?? []).filter((entry) => !imageEnvironment.has(entry))
    .map((entry) => [entry.slice(0, entry.indexOf("=")), entry.slice(entry.indexOf("=") + 1)] as const);
  const resource = gateway.resources.find((entry) => entry.kind === "container" && entry.name === name);
  const { Cmd: command, Entrypoint: entrypoint, StopTimeout: stopTimeout } = container.Config;
  const ownEntrypoint = entrypoint !== null && !same(entrypoint, image.Config.Entrypoint);
  return {
    kind, plan, id: container.Id, image: named ? container.Image : reference, imageId: container.Image, architecture: image.Architecture,
    transfer: named ? { stream: true } : { pull: pin!.repoDigest },
    imageBytes: image.Size, volumeBytes: Number.parseInt(measured, 10) * 1024,
    environment: new PrivateEnvironment(new Map(environment)),
    // Docker drops the image's command beside another entrypoint, so the command goes along then.
    ...(command === null || !ownEntrypoint && same(command, image.Config.Cmd) ? {} : { command }),
    ...(ownEntrypoint ? { entrypoint: entrypoint[0]! } : {}),
    ...(stopTimeout === undefined ? {} : { stopTimeout }),
    ports: Object.entries(container.HostConfig.PortBindings ?? {}).flatMap(([port, bindings]) =>
      (bindings ?? []).map((binding) => ({ hostPort: Number(binding.HostPort), containerPort: Number.parseInt(port, 10) }))),
    restartPolicy: container.HostConfig.RestartPolicy.Name,
    createdByCairn: resource?.kind === "container" && resource.created && resource.containerId === container.Id,
  };
}

const same = (left: unknown, right: unknown) => JSON.stringify(left ?? null) === JSON.stringify(right ?? null);

/** HostConfig entries that must be unset, because the new container is not given them. */
const UNSET_SETTINGS = ["Privileged", "CapAdd", "Devices", "DeviceRequests", "DeviceCgroupRules", "VolumesFrom", "Links", "ExtraHosts", "Dns", "DnsOptions", "DnsSearch",
  "GroupAdd", "PidMode", "UTSMode", "UsernsMode", "CgroupParent", "Memory", "MemoryReservation", "NanoCpus", "CpuShares", "CpuQuota", "CpuPeriod", "CpusetCpus",
  "PidsLimit", "Ulimits", "Sysctls", "ReadonlyRootfs", "OomScoreAdj", "Init", "AutoRemove", "PublishAllPorts"] as const;

const DOCKER_SHM_BYTES = 64 * 1024 ** 2;

const unset = (value: unknown) => value === undefined || value === null || value === false || value === 0 || value === ""
  || typeof value === "object" && Object.keys(value).length === 0;

function onlyVolume(mounts: Inspected["Mounts"], plan: ContainerPlan): boolean {
  const [volume, ...more] = mounts.filter((entry) => entry.Type !== "tmpfs");
  return volume?.Type === "volume" && more.length === 0 && volume.Name === plan.volume && volume.Destination === plan.mountPath && volume.RW;
}

function loopbackOnly(portBindings: Inspected["HostConfig"]["PortBindings"], plan: ContainerPlan): boolean {
  const bindings = Object.entries(portBindings ?? {}).flatMap(([port, entries]) => (entries ?? []).map((entry) => ({ port, ...entry })));
  return bindings.every((entry) => entry.port.endsWith("/tcp") && entry.HostIp === "127.0.0.1")
    && plan.ports.every((port) => bindings.some((entry) => entry.port === `${port.containerPort}/tcp` && entry.HostPort === String(port.hostPort)));
}

/** The names of the settings of an old container that the new one would not get. */
function settingsThatStay(container: Inspected, image: InspectedImage, kind: ModelBalancerId, plan: ContainerPlan, logDriver: string): string[] {
  const { HostConfig: host, Config: config, Mounts: mounts } = container;
  const found: string[] = UNSET_SETTINGS.filter((name) => !unset(host[name]));
  const gemini = kind === "gemini";
  if (!same(host["ShmSize"] ?? DOCKER_SHM_BYTES, DOCKER_SHM_BYTES)) found.push("ShmSize");
  if (!same(host["CapDrop"] ?? [], gemini ? ["ALL"] : [])) found.push("CapDrop");
  if (!same(host["SecurityOpt"] ?? [], gemini ? ["no-new-privileges"] : [])) found.push("SecurityOpt");
  if (host.LogConfig.Type !== (gemini ? "none" : logDriver) || !unset(host.LogConfig.Config)) found.push("LogConfig");
  if (host.NetworkMode !== "bridge" && host.NetworkMode !== "default") found.push("NetworkMode");
  if (!same(host["Tmpfs"] ?? {}, plan.tmpfs === undefined ? {} : { [plan.tmpfs.path]: plan.tmpfs.options })) found.push("Tmpfs");
  found.push(...["User", "WorkingDir", "Healthcheck", "StopSignal"].filter((name) => !unset(config[name]) && !same(config[name], image.Config[name])));
  if (config.Hostname !== container.Id.slice(0, 12)) found.push("Hostname");
  const imageEnvironment = new Set(image.Config.Env ?? []);
  found.push(...Object.entries({
    // One executable is all `docker create` takes, and it cannot clear the image's.
    Entrypoint: !same(config.Entrypoint, image.Config.Entrypoint) && (config.Entrypoint?.length ?? 0) !== 1,
    Env: (config.Env ?? []).some((entry) => !entry.includes("=") && !imageEnvironment.has(entry)),
    IpcMode: !unset(host["IpcMode"]) && host["IpcMode"] !== "private" && host["IpcMode"] !== "shareable",
    RestartPolicy: (host.RestartPolicy.MaximumRetryCount ?? 0) > 0,
  }).filter(([, stays]) => stays).map(([name]) => name));
  if (!onlyVolume(mounts, plan)) found.push("Mounts");
  if (Object.keys(container.NetworkSettings.Networks ?? {}).some((network) => network !== "bridge")) found.push("Networks");
  if (!loopbackOnly(host.PortBindings, plan)) found.push("PortBindings");
  return found;
}
