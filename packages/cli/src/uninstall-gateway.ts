import { join } from "node:path";
import { findGatewayPin, MODEL_GATEWAY_CONTAINER_NAMES, MODEL_GATEWAY_IMAGES, MODEL_GATEWAY_VOLUME_NAMES } from "@cairn/contract/fleet";
import { GATEWAY_MOVE_LABEL, gatewayMoveKind, gatewayName, mergedResources, previousGatewayName, type GatewayMove, type ModelGatewayContainerRecord, type ModelGatewayInstallRecord, type ModelGatewayResourceRecord } from "./model-gateway-record.ts";
import type { DockerCommandResult, ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import type { InstallRecord } from "./install-shared-types.ts";
import { dockerAvailable, teamClaudeCaPath, volumeLabelState } from "./model-gateway-install.ts";
import { dockerServerUnreachable, findRecordedContainer, foreignContainerLine, foreignVolumeLine, leftoverDockerLine, removeContainer, removeVolume, volumeGone } from "./uninstall-docker.ts";
import { CODEX_LB_VOLUME, codexLoginPaths } from "./codex-lb-logins.ts";
import type { KeptPath } from "./uninstall-state.ts";
import { GEMINI_VOLUME, geminiVolumeEndpointLine } from "./uninstall-gateway-warnings.ts";
import { entryAt } from "./uninstall-files.ts";
import { staying, type Keeping } from "./kept-gateways.ts";

/** A gateway this machine handed over, with the adapter for its own Docker address. */
export type KeptGateway = Readonly<{ gateway: ModelGatewayInstallRecord; docker: ModelGatewayDockerAdapter }>;

export type RecordedGateways = Readonly<{ gateway: ModelGatewayInstallRecord | undefined; keptGateways: readonly KeptGateway[] }>;

/** The present gateway and the handed-over ones; one on the present gateway's Docker goes with it, in one pass. */
export function recordedGateway(record: InstallRecord, publicCaPath: string, presentHost: string | undefined,
  dockerAt: (host: string | undefined) => ModelGatewayDockerAdapter): RecordedGateways {
  let gateway = record.modelGateway;
  const keptGateways: KeptGateway[] = [];
  for (const { resources, dockerHost } of record.movedGateways ?? []) {
    if (gateway !== undefined && dockerHost === presentHost) gateway = { ...gateway, resources: mergedResources(resources, gateway.resources) };
    else keptGateways.push({ gateway: { resources, publicCaPath }, docker: dockerAt(dockerHost) });
  }
  return { gateway, keptGateways };
}

/** Every Docker that may hold codex-lb's volume. */
export function codexLoginDockers({ gateway, keptGateways }: RecordedGateways, present: ModelGatewayDockerAdapter): ModelGatewayDockerAdapter[] {
  const kept = keptGateways.filter((entry) => entry.gateway.resources.some((resource) => resource.kind === "volume" && resource.name === CODEX_LB_VOLUME));
  return [...gateway !== undefined || kept.length === 0 ? [present] : [], ...kept.map((entry) => entry.docker)];
}

/** Without its saved logins nobody can sign in to codex-lb's data again, so the file stays as long as that volume may. */
export async function heldCodexLogins(cairnState: string, adapters: readonly ModelGatewayDockerAdapter[]): Promise<KeptPath[]> {
  const path = codexLoginPaths(cairnState).saved;
  if (await entryAt(path) === undefined) return [];
  const gone = await Promise.all(adapters.map((adapter) => volumeGone(adapter, CODEX_LB_VOLUME)));
  const holder = adapters.find((_adapter, index) => !gone[index]);
  if (holder === undefined) return [];
  const address = ownAddress(holder);
  return [{ path, reason: `it holds the password for Docker volume ${CODEX_LB_VOLUME}${address === undefined ? "" : ` on ${address}`}`, volume: CODEX_LB_VOLUME }];
}

// The fixed names install gives the balancers (model-gateway-install.ts). A container counts only when it runs an image
// from the pinned repository, at any tag, so a balancer from an older build is found too.
const BALANCERS = [
  { image: MODEL_GATEWAY_IMAGES.claude.reference, containers: [MODEL_GATEWAY_CONTAINER_NAMES.claude, `${MODEL_GATEWAY_CONTAINER_NAMES.claude}-login`], volume: MODEL_GATEWAY_VOLUME_NAMES.claude },
  { image: MODEL_GATEWAY_IMAGES.codex.reference, containers: [MODEL_GATEWAY_CONTAINER_NAMES.codex], volume: CODEX_LB_VOLUME },
] as const;

function cairnImage(image: string, reference: string): boolean {
  const repository = reference.slice(0, reference.lastIndexOf(":"));
  return image.startsWith(`${repository}:`) || image.startsWith(`${repository}@`);
}

const dockerCommand = (adapter: ModelGatewayDockerAdapter): string => adapter.commandPrefix ?? "docker";

/** One balancer container by name: its record when it runs a Cairn image, with the volumes it mounts. */
async function discoverContainer(adapter: ModelGatewayDockerAdapter, name: string, balancer: (typeof BALANCERS)[number], left: string[], problems: string[]) {
  const inspected = await adapter.run(["container", "inspect", "--format", "{{.Id}} {{.Config.Image}} {{range .Mounts}}{{.Name}} {{end}}", name]);
  if (inspected.exitCode !== 0) {
    const listing = await adapter.run(["container", "ls", "--all", "--quiet", "--filter", `name=^${name}$`]);
    if (listing.exitCode !== 0 || listing.stdout.trim() !== "") problems.push(`Docker container ${name} could not be inspected; check it with: ${dockerCommand(adapter)} container inspect ${name}`);
    return undefined;
  }
  const [containerId = "", image = "", ...mounts] = inspected.stdout.trim().split(/\s+/u);
  if (!cairnImage(image, balancer.image)) {
    left.push(`Left Docker container ${name}: it runs ${image}, not a Cairn balancer image. Remove it with: ${dockerCommand(adapter)} container rm --force ${name}`);
    return undefined;
  }
  return { record: { kind: "container", name, image, volume: balancer.volume, ports: [], containerId, created: true } satisfies ModelGatewayContainerRecord, mounts };
}

/**
 * With no install record, finds Cairn's balancers by name, but only where the state folder shows this machine ran them
 * (the TeamClaude CA or the host's gateway key list). A volume goes only with a found container that mounts it. An
 * unreachable Docker or an unreadable answer is a problem, so that evidence stays. Every run then names, in `remaining`,
 * each Cairn balancer volume and image no container uses, until they are gone.
 */
export async function discoverGateway(cairnState: string, adapter: ModelGatewayDockerAdapter, left: string[], problems: string[], remaining: string[],
  dockerInstalled: boolean, keeping?: Keeping): Promise<ModelGatewayInstallRecord | undefined> {
  const evidence = [teamClaudeCaPath(cairnState), join(cairnState, "connector", "gateway-keys")];
  const found = (await Promise.all(evidence.map((path) => entryAt(path)))).some((entry) => entry !== undefined);
  if (!await dockerAvailable(adapter)) {
    if (found) problems.push("Start Docker to check balancer containers and volumes.");
    else if (dockerInstalled) remaining.push("Start Docker to check balancer volumes and images.");
    return undefined;
  }
  const resources: ModelGatewayResourceRecord[] = [];
  if (found) for (const balancer of BALANCERS) {
    const containers = [];
    for (const name of balancer.containers) containers.push(await discoverContainer(adapter, name, balancer, left, problems));
    resources.push(...containers.flatMap((container) => container === undefined ? [] : [container.record]));
    const volumes = await adapter.run(["volume", "ls", "--quiet", "--filter", `name=^${balancer.volume}$`]);
    if (volumes.exitCode !== 0) problems.push(`Docker volume ${balancer.volume} could not be listed; check it with: ${dockerCommand(adapter)} volume ls`);
    else if (volumes.stdout.trim() === balancer.volume && containers.some((container) => container?.mounts.includes(balancer.volume))) resources.push({ kind: "volume", name: balancer.volume, created: true });
  }
  const gateway = resources.length === 0 ? undefined : { resources, publicCaPath: teamClaudeCaPath(cairnState) };
  await unusedBalancerLeftovers(adapter, gateway, remaining, keeping);
  return gateway;
}

async function unused(adapter: ModelGatewayDockerAdapter, filter: string): Promise<boolean | undefined> {
  const users = await adapter.run(["container", "ls", "--all", "--quiet", "--filter", filter]);
  return users.exitCode === 0 ? users.stdout.trim() === "" : undefined;
}

/** Name every balancer volume left behind, including volumes mounted without local install evidence. */
async function unusedBalancerLeftovers(adapter: ModelGatewayDockerAdapter, gateway: ModelGatewayInstallRecord | undefined, remaining: string[], keeping: Keeping | undefined): Promise<void> {
  const removing = new Set([...gateway?.resources.map((resource) => resource.name) ?? [], ...gateway === undefined ? [] : createdImages(gateway)]);
  let listingFailed = false;
  for (const balancer of BALANCERS) {
    const repository = balancer.image.slice(0, balancer.image.lastIndexOf(":"));
    const volumes = await adapter.run(["volume", "ls", "--quiet", "--filter", `name=^${balancer.volume}$`]);
    const images = await adapter.run(["image", "ls", "--format", "{{.Repository}}:{{.Tag}}", repository]);
    if (volumes.exitCode !== 0 || images.exitCode !== 0) {
      if (!listingFailed) remaining.push("Docker could not list balancer volumes and images.");
      listingFailed = true;
      continue;
    }
    if (volumes.stdout.trim() === balancer.volume && !removing.has(balancer.volume) && !staying(keeping, "volume", balancer.volume)) {
      await nameVolumeLeftover(adapter, balancer.volume, remaining);
    }
    for (const image of images.stdout.split(/\r?\n/u).filter((line) => line !== "" && !line.endsWith(":<none>") && !removing.has(line) && !staying(keeping, "image", line))) {
      const idle = await unused(adapter, `ancestor=${image}`);
      if (idle === undefined) remaining.push(`Docker could not list the containers using ${image}; check them with: ${dockerCommand(adapter)} container ls --all --filter ancestor=${image}`);
      else if (idle) remaining.push(`Left Docker image ${image}: no container uses it. Remove it with: ${dockerCommand(adapter)} image rm ${image}`);
    }
  }
}

async function nameVolumeLeftover(adapter: ModelGatewayDockerAdapter, volume: string, remaining: string[]): Promise<void> {
  const idle = await unused(adapter, `volume=${volume}`);
  if (idle === undefined) remaining.push(`Docker could not list the containers using ${volume}; check them with: ${dockerCommand(adapter)} container ls --all --filter volume=${volume}`);
  else if (idle) remaining.push(`Left Docker volume ${volume}: no container uses it. Remove it with: ${dockerCommand(adapter)} volume rm ${volume}`);
  else remaining.push(`Left Docker volume ${volume}: a container uses it. Check with: ${dockerCommand(adapter)} container ls --all --filter volume=${volume}`);
}

/** The key file goes with the rest of the state; its registration lives on the host until the host revokes this machine. */
export const GATEWAY_KEY_NOTICE = "The host's balancers still list this machine's gateway key.";
export const BALANCER_SIGN_OUT ="Removing the balancer volumes signs the balancers out; sign in again after a reinstall.";

const leftVolumeLine = (adapter: ModelGatewayDockerAdapter, name: string): string =>
  `Left Docker volume ${name}: Cairn did not create its container. Remove it with: ${adapter.commandPrefix ?? "docker"} volume rm ${name}`;

/** The volumes Cairn created, apart from those a container of someone else holds or held. */
function volumesByOwner(gateway: ModelGatewayInstallRecord, foreign: ReadonlySet<string> = new Set()): Readonly<{ ours: string[]; left: string[] }> {
  const kept = new Set(gateway.resources.flatMap((resource) => resource.kind === "container" && (!resource.created || foreign.has(resource.name)) ? [resource.volume] : []));
  const names = gateway.resources.flatMap((resource) => resource.kind === "volume" && resource.created ? [resource.name] : []);
  return { ours: names.filter((name) => !kept.has(name)), left: names.filter((name) => kept.has(name)) };
}

/** The live volume under a recorded name: a person may have made it since, so only its label makes it Cairn's. */
async function findRecordedVolume(adapter: ModelGatewayDockerAdapter, name: string): Promise<"ours" | "absent" | "foreign" | "unchecked"> {
  const label = await volumeLabelState(adapter, name);
  if (label !== "unread") return label === "cairn" ? "ours" : "foreign";
  const listing = await adapter.run(["volume", "ls", "--quiet", "--filter", `name=^${name}$`]);
  return listing.exitCode === 0 && listing.stdout.trim() === "" ? "absent" : "unchecked";
}

/** What the preview and the run both say about a volume that is not removed. */
function keptVolumeLine(adapter: ModelGatewayDockerAdapter, name: string, found: "absent" | "foreign" | "unchecked"): string {
  const docker = adapter.commandPrefix ?? "docker";
  if (found === "absent") return `Already absent: Docker volume ${name}.`;
  if (found === "foreign") return foreignVolumeLine(name, docker);
  return `Left Docker volume ${name}: Docker could not read its label. Check it with: ${docker} volume inspect ${name}`;
}

/** The preview's line for each recorded volume that will not be removed. */
async function keptVolumes(adapter: ModelGatewayDockerAdapter, names: readonly string[]): Promise<Map<string, string>> {
  const kept = new Map<string, string>();
  for (const name of names) {
    const found = await findRecordedVolume(adapter, name);
    if (found !== "ours") kept.set(name, keptVolumeLine(adapter, name, found));
  }
  return kept;
}

/** True when a removal was tried on a volume with Cairn's label. */
async function removeRecordedVolumes(adapter: ModelGatewayDockerAdapter, names: readonly string[], print: (line: string) => void, problems: string[]): Promise<boolean> {
  let tried = false;
  for (const name of names) {
    const found = await findRecordedVolume(adapter, name);
    if (found === "ours") {
      await removeVolume(adapter, name, print, problems);
      tried = true;
    } else if (found === "unchecked") problems.push(keptVolumeLine(adapter, name, found));
    else print(keptVolumeLine(adapter, name, found));
  }
  return tried;
}

/** Preview lines for the balancer containers, volumes and images the install record says it created. */
export async function previewGateway(gateway: ModelGatewayInstallRecord | undefined, adapter: ModelGatewayDockerAdapter): Promise<string[]> {
  if (gateway === undefined) return [];
  const foreign = new Set<string>();
  const available = await dockerAvailable(adapter);
  const moved = available && gateway.move !== undefined ? await moveContainers(adapter, gateway.move) : undefined;
  const resources = gateway.resources.filter((resource) => !ofMove(resource, moved));
  if (available) for (const resource of resources) {
    if (resource.kind === "container" && resource.created && (await findRecordedContainer(adapter, resource)).found === "foreign") foreign.add(resource.name);
  }
  const { ours, left } = volumesByOwner(gateway, foreign);
  const kept = available ? await keptVolumes(adapter, ours) : new Map<string, string>();
  const lines = resources.map((resource) => left.includes(resource.name) ? leftVolumeLine(adapter, resource.name)
    : resource.kind === "volume" && kept.has(resource.name) ? kept.get(resource.name)!
    : foreign.has(resource.name) ? foreignContainerLine(resource.name) : resource.created
    ? `Would remove Docker ${resource.kind} ${resource.name}.`
    : `Left Docker ${resource.kind} ${resource.name}: it existed before the install. Remove it with: ${adapter.commandPrefix ?? "docker"} ${resource.kind} rm ${resource.kind === "container" ? "--force " : ""}${resource.name}`);
  if (gateway.move !== undefined && available && moved === undefined) lines.push(moveUnlisted(gateway.move));
  lines.unshift(...moved?.present.map((id) => `Would remove Docker container ${id.slice(0, 12)}.`) ?? []);
  for (const image of createdImages(gateway)) lines.push(`Would remove Docker image ${image}.`);
  if (ours.length > kept.size) lines.push(BALANCER_SIGN_OUT);
  const endpoints = await recordedEndpointLine(gateway, ours.filter((name) => !kept.has(name)), adapter);
  if (endpoints !== undefined) lines.push(endpoints);
  return lines;
}

async function recordedEndpointLine(gateway: ModelGatewayInstallRecord, ours: readonly string[], adapter: ModelGatewayDockerAdapter): Promise<string | undefined> {
  if (!ours.includes(GEMINI_VOLUME)) return undefined;
  const container = gateway.resources.find((resource) => resource.kind === "container" && resource.volume === GEMINI_VOLUME);
  return geminiVolumeEndpointLine(adapter, container?.kind === "container" ? container.image : undefined);
}

// A Gemini volume that stays takes no endpoints with it.
async function goingVolumes(gateway: ModelGatewayInstallRecord, adapter: ModelGatewayDockerAdapter): Promise<readonly string[]> {
  const { ours } = volumesByOwner(gateway);
  return ours.includes(GEMINI_VOLUME) && await findRecordedVolume(adapter, GEMINI_VOLUME) === "ours" ? ours : [];
}

function createdImages(gateway: ModelGatewayInstallRecord): string[] {
  return [...new Set([...gateway.resources.flatMap((resource) => resource.kind === "container" && resource.created
    && findGatewayPin("gemini", resource.image) === undefined ? [resource.image] : []),
  ...gateway.move === undefined || gatewayMoveKind(gateway.move) === "gemini" ? [] : [gateway.move.newImage]])];
}

function reportUnavailableDocker(gateway: ModelGatewayInstallRecord, probe: DockerCommandResult | undefined, adapter: ModelGatewayDockerAdapter,
  print: (line: string) => void, problems: string[], reported: Set<string>, recordPath: string): void {
  const address = ownAddress(adapter);
  // Without the record a later run would ask the local Docker, miss these volumes and drop codex-lb's saved login.
  if (address !== undefined) {
    problems.push(`Docker at ${address} did not answer. Make it reachable and run the uninstall again. If it is gone for good, remove "modelGateway", or the "movedGateways" entry with this address, from ${recordPath}.`);
    return;
  }
  if (!dockerServerUnreachable(adapter, probe)) {
    const reason = adapter.unavailableReason;
    problems.push(`Docker is unavailable for balancer container and volume checks${reason === undefined ? "" : `: ${reason}`}`);
    return;
  }
  // The install record can still name leftovers when Docker cannot list them.
  const leftovers = gateway.resources.filter((resource) => resource.created).map(({ kind, name }) => leftoverDockerLine(kind, name));
  const { move } = gateway;
  if (move !== undefined) {
    const server = gateway.resources.find((resource) => resource.kind === "container" && (resource.containerId === move.oldId || resource.containerId === move.newId));
    const names = [...server === undefined ? [] : [previousGatewayName(server.name)], move.oldId, ...move.newId === undefined ? [] : [move.newId]];
    leftovers.push(...names.map((name) => leftoverDockerLine("container", name)));
  }
  leftovers.push(...createdImages(gateway).map((image) => leftoverDockerLine("image", image)));
  for (const line of new Set(leftovers)) { reported.add(line); print(line); }
}

const moveUnlisted = (move: GatewayMove) => `Docker could not list the ${gatewayName(gatewayMoveKind(move))} update's containers`;

type MoveContainers = Readonly<{ all: readonly string[]; present: readonly string[] }>;

/** An unfinished update's containers, for the preview and the removal: neither has a name that says which one it is. */
async function moveContainers(adapter: ModelGatewayDockerAdapter, move: GatewayMove): Promise<MoveContainers | undefined> {
  const list = async (filter: string) => {
    const result = await adapter.run(["container", "ls", "--all", "--no-trunc", "--quiet", "--filter", filter]);
    return result.exitCode === 0 ? result.stdout.split(/\s+/u).filter((id) => id !== "") : undefined;
  };
  const labelled = await list(`label=${GATEWAY_MOVE_LABEL}=${move.oldId}`);
  if (labelled === undefined) return undefined;
  const all = [...new Set([move.oldId, ...(move.newId === undefined ? [] : [move.newId]), ...labelled])];
  const present: string[] = [];
  for (const id of all) {
    const found = await list(`id=${id}`);
    if (found === undefined) return undefined;
    if (found.length > 0) present.push(id);
  }
  return { all, present };
}

const ofMove = (resource: ModelGatewayResourceRecord, moved: MoveContainers | undefined) =>
  resource.kind === "container" && moved?.all.includes(resource.containerId ?? "") === true;

/** By ID. One that is already gone is not reported as removed. */
async function removeMoveContainers(adapter: ModelGatewayDockerAdapter, move: GatewayMove, print: (line: string) => void, problems: string[]): Promise<MoveContainers | undefined> {
  const moved = await moveContainers(adapter, move);
  if (moved === undefined) problems.push(moveUnlisted(move));
  for (const id of moved?.present ?? []) {
    const removed = await adapter.run(["container", "rm", "--force", id]);
    if (removed.exitCode !== 0) problems.push(`Docker container ${id} removal failed`);
    else print(`Removed Docker container ${id.slice(0, 12)}.`);
  }
  return moved;
}

/** The Docker address of its own that an adapter is aimed at; none for a local Docker. */
export const ownAddress = (adapter: ModelGatewayDockerAdapter): string | undefined => /^docker --host (\S+)$/u.exec(adapter.commandPrefix ?? "")?.[1];

export async function removeGateway(gateway: ModelGatewayInstallRecord | undefined, adapter: ModelGatewayDockerAdapter,
  print: (line: string) => void, problems: string[], reported: Set<string> = new Set(), recordPath = "the install record"): Promise<void> {
  if (gateway === undefined) return;
  const address = ownAddress(adapter);
  if (address === undefined && !gateway.resources.some((resource) => resource.created)) return;
  let probe: DockerCommandResult | undefined;
  try { probe = await adapter.run(["info", "--format", "{{.ServerVersion}}"]); }
  catch { probe = undefined; }
  if (probe === undefined || probe.exitCode !== 0 || probe.stdout.trim() === "") {
    reportUnavailableDocker(gateway, probe, adapter, print, problems, reported, recordPath);
    return;
  }
  if (!gateway.resources.some((resource) => resource.created)) return;
  const before = problems.length;
  const endpoints = await recordedEndpointLine(gateway, await goingVolumes(gateway, adapter), adapter);
  if (endpoints !== undefined) print(endpoints);
  const foreign = new Set<string>();
  const moved = gateway.move === undefined ? undefined : await removeMoveContainers(adapter, gateway.move, print, problems);
  for (const resource of gateway.resources) {
    if (ofMove(resource, moved)) continue;
    if (resource.kind === "container" && resource.created && !await removeContainer(adapter, resource, print, problems)) foreign.add(resource.name);
  }
  if (problems.length > before) return;
  const { ours, left } = volumesByOwner(gateway, foreign);
  const signedOut = await removeRecordedVolumes(adapter, ours, print, problems);
  for (const name of left) print(leftVolumeLine(adapter, name));
  if (signedOut) print(BALANCER_SIGN_OUT);
  for (const image of createdImages(gateway)) {
    const removed = await adapter.run(["image", "rm", image]);
    print(removed.exitCode === 0 ? `Removed Docker image ${image}.` : `Left Docker image ${image}: Docker refused to remove it. Remove it with: ${dockerCommand(adapter)} image rm ${image}`);
  }
}
