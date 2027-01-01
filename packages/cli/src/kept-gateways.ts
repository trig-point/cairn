/** The model gateways an uninstall leaves running: what stays, and the folder that records it for a later install. */
import { createHash } from "node:crypto";
import { constants, type BigIntStats } from "node:fs";
import { chmod, lstat, mkdir, open, readFile, readdir, rm } from "node:fs/promises";
import { basename, join } from "node:path";
import { findGatewayPin, MODEL_GATEWAY_CONTAINER_NAMES } from "@cairn/contract/fleet";
import { ConfigPublicationError, nodeConfigWriteOperations, readConfigFileSnapshot, writeConfigFileAtomically, type ConfigWriteOperations } from "@cairn/contract/config-writer";
import { gatewayDockerEndpointSchema, MODEL_BALANCER_IDS, type CairnConfigInput, type ModelBalancerId } from "@cairn/contract/config";
import type { ReceiptEntry } from "@cairn/contract/install-receipt";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { createWindowsConfigWriteOperations, inspectNativeFile, isPrivateNativeReading, nativeHandleIdentity, securePrivateDirectory } from "@cairn/host-service";
import { gatewayMoveSourceFiles } from "./gateway-move-items.ts";
import { CODEX_LB_VOLUME } from "./codex-lb-logins.ts";
import { needFinished } from "./gateway-role-files.ts";
import { configuredLocalGateway } from "./gateway-docker-endpoint.ts";
import { dockerAvailable, volumeLabelState } from "./model-gateway-install.ts";
import { validGatewayResources, type ModelGatewayContainerRecord, type ModelGatewayInstallRecord, type ModelGatewayResourceRecord } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { classifyKeptTakeover, type InstallRecord } from "./install-shared-types.ts";
import { readInstallRecord } from "./host-install-record.ts";
import { readOptionalText } from "./optional-text.ts";
import { entryAt } from "./uninstall-files.ts";
import { quoted, removalCommand } from "./uninstall-state.ts";
import { findRecordedContainer } from "./uninstall-docker.ts";
import { keptWslDockerCommand, keptWslRemoval, keepWslHolder, validKeptWslTask, type KeptWslRuntime, type KeptWslTask } from "./uninstall-wsl-holder.ts";
import { inspectKeptGatewayObjects, validKeptImageId, type KeptContainer, type KeptManifest } from "./kept-gateway-inspection.ts";

// Stays through the product's rename: a fresh install under other names finds it.
const KEPT_GATEWAYS_FOLDER = ".kept-model-gateways";
const MANIFEST = "kept.json";
const REMOVE_NOTES = "remove.txt";
const CA_FILE = "teamclaude-ca.pem";
export const KEPT_FILES = { keys: "keys.json", codexLogins: "codex-lb-logins.json", codexOperator: "codex-lb-operator.json", codexGuest: "codex-lb-guest.json", ca: CA_FILE } as const;
const VERSION = 1;
export const KEEP_OPTION = "--keep-gateways";
const COMMAND = "cairn uninstall";

export type Keeping = Readonly<{
  folder: string;
  /** `kind name` of every Docker object that stays. */
  objects: ReadonlySet<string>;
  /** True when the folder was already complete before this run. */
  earlier: boolean;
  /** Lines for the "Kept:" list. */
  stays: readonly string[];
  save: () => Promise<void>;
  beforeWslRemoval?: () => Promise<void>;
  closing: () => readonly string[];
}>;

type KeepInputs = Readonly<{
  requested: boolean; home: string; cairnState: string; configPath: string; platform: NodeJS.Platform;
  record: InstallRecord; receipt: readonly ReceiptEntry[]; docker: ModelGatewayDockerAdapter; address: string | undefined; environment: NodeJS.ProcessEnv;
  wsl?: KeptWslRuntime | undefined;
  folderIO?: KeptFolderIO;
}>;

type KeptFolderIO = Readonly<{
  secure: (folder: string) => Promise<void>;
  isPrivate: (path: string) => Promise<boolean>;
  operations: ConfigWriteOperations;
}>;
type PublishKeptFolder = (manifest: Omit<KeptManifest, "files">, notes: string) => Promise<void>;

export const keptGatewaysFolder = (home: string): string => join(home, KEPT_GATEWAYS_FOLDER);
export const keptRetirementPath = (home: string, digest: string): string => `${keptGatewaysFolder(home)}.retiring-${digest}`;

export async function orphanedKeptRetirement(home: string, record: InstallRecord | undefined): Promise<string | undefined> {
  if (await keptEntry(home) === undefined) return undefined;
  const state = classifyKeptTakeover(null, record);
  const matching = state.kind === "retiring" ? basename(keptRetirementPath(home, state.marker.digest)) : undefined;
  const orphan = (await readdir(home)).find(name => name.startsWith(`${KEPT_GATEWAYS_FOLDER}.retiring-`) && name !== matching);
  if (orphan !== undefined) return `${join(home, orphan)} may hold sign-ins. Delete it by hand before retrying.`;
  return undefined;
}

export async function removeKeptRetirement(path: string, platform: NodeJS.Platform): Promise<void> {
  try {
    const entry = await keptEntry(path);
    if (entry === undefined) return;
    if (!entry.isDirectory()) throw new Error("The kept gateway retirement path is not a directory.");
    if (!await isPrivate(path, platform, "directory", entry)) throw new Error("The kept gateway retirement directory is not private.");
    await rm(path, { recursive: true, force: true });
  } catch (cause) {
    throw new Error(`Could not retire ${path}: ${cause instanceof Error ? cause.message : "removal unconfirmed"}`, { cause });
  }
}

const refusal = (what: string) => ({ refusal: `Nothing removed. ${what}` }) as const;
const objectKey = (kind: "container" | "volume" | "image", name: string): string => `${kind} ${name}`;
export const staying = (keeping: Keeping | undefined, kind: "container" | "volume" | "image", name: string): boolean => keeping?.objects.has(objectKey(kind, name)) === true;

/** What a present gateway still has to lose once the kept objects are taken out; nothing left is no gateway. */
export function withoutKept(gateway: ModelGatewayInstallRecord | undefined, keeping: Keeping | undefined): ModelGatewayInstallRecord | undefined {
  if (gateway === undefined || keeping === undefined) return gateway;
  // A sign-in helper that is already gone still has its record entry, with the kept container's image.
  const resources = gateway.resources.filter((resource) => !staying(keeping, resource.kind, resource.name)
    && !(resource.kind === "container" && resource.name.endsWith("-login") && staying(keeping, "image", resource.image)));
  return resources.length === 0 ? undefined : { ...gateway, resources };
}

/** Undefined when nothing is kept; a refusal stops the uninstall before it changes anything. */
export async function decideKeeping(inputs: KeepInputs): Promise<Readonly<{ refusal: string }> | Readonly<{ keeping: Keeping | undefined }>> {
  const folder = keptGatewaysFolder(inputs.home);
  const found = await readKeptFolder(folder, inputs.platform, inputs.folderIO?.isPrivate);
  if (found.kind === "newer") return refusal(`${folder} was written by a newer Cairn. Update Cairn.`);
  if (found.kind === "exposed") return refusal(`${folder} can't be read: it is not private to you. Make it private to you, or delete that folder, then run: ${COMMAND}`);
  if (found.kind === "damaged") return refusal(`${folder} can't be read: it is damaged. Restore it, or delete that folder, then run: ${COMMAND}`);
  if (found.kind === "complete") return { keeping: keepingOf(found.manifest, folder, inputs, true) };
  if (!inputs.requested) {
    if (found.kind === "absent") return { keeping: undefined };
    const notes = join(folder, REMOVE_NOTES);
    const recover = inputs.platform === "win32" && (await entryAt(notes))?.isFile() === true ? ` If a replacement WSL task was created, see ${notes} before deleting the folder.` : "";
    return refusal(`${folder} is incomplete. To keep the gateways, run: ${COMMAND} ${KEEP_OPTION}.${recover} To delete them, delete that folder, then run: ${COMMAND}`);
  }
  const planned = await planKept(inputs);
  return "refusal" in planned ? planned : { keeping: keepingOf(planned.manifest, folder, inputs, false, planned.sources) };
}

function unfinished(record: InstallRecord): string | undefined {
  // No kinds: a codex-lb sign-in that was never confirmed does not stop keeping it.
  try { needFinished(record, []); return undefined; }
  catch (error) { return error instanceof Error ? error.message : String(error); }
}

type Source = Readonly<{ name: string; path: string; required: boolean }>;

/** A config that does not parse leaves the Docker address unknown, which looks like a Docker that does not answer. */
function configReadable(environment: NodeJS.ProcessEnv): boolean {
  try { configuredLocalGateway(environment); return true; }
  catch (error) {
    if (!(error instanceof Error)) throw error;
    return false;
  }
}

/** The gateway this record and this Docker allow to be kept. */
async function keepable({ record, docker, environment, configPath, wsl }: KeepInputs): Promise<Readonly<{ refusal: string }> | Readonly<{ gateway: ModelGatewayInstallRecord }>> {
  if (record.member !== undefined) return refusal(`${KEEP_OPTION} works only on the host.`);
  const gateway = record.modelGateway;
  if (gateway === undefined) return record.movedGateways === undefined ? refusal("There are no model gateways to keep.")
    : refusal(`The gateways moved to another machine. Run: ${COMMAND}`);
  const owed = unfinished(record);
  if (owed !== undefined) return refusal(owed);
  if (!await dockerAvailable(docker)) return refusal(configReadable(environment)
    ? `Docker did not answer. Start it, then run: ${COMMAND} ${KEEP_OPTION}. If Docker is gone for good, run: ${COMMAND}`
    : `${configPath} can't be read. Fix it, then run: ${COMMAND} ${KEEP_OPTION}`);
  if (usesWsl(docker) && wsl === undefined) return refusal("Windows Task Scheduler is required to keep gateways in WSL.");
  return { gateway };
}

const usesWsl = (docker: ModelGatewayDockerAdapter): boolean => docker.commandPrefix?.startsWith("wsl.exe") === true;

type Objects = Readonly<{ containers: readonly KeptContainer[]; volumes: KeptManifest["volumes"] }>;

/** Each recorded object as Docker holds it now. */
async function liveObjects(docker: ModelGatewayDockerAdapter, gateway: ModelGatewayInstallRecord): Promise<Readonly<{ refusal: string }> | Objects> {
  const containers: KeptContainer[] = [];
  const volumes: { name: string; created: boolean }[] = [];
  for (const resource of gateway.resources) {
    if (resource.kind === "volume") {
      const volume = await liveVolume(docker, resource);
      if ("refusal" in volume) return volume;
      volumes.push(volume);
      continue;
    }
    const live = await inspectKept(docker, resource);
    // TeamClaude's sign-in helper is removed after each sign-in.
    if (live === "missing" && resource.name.endsWith("-login")) continue;
    if (live === "missing") return refusal(`Docker container ${resource.name} is missing. Run cairn install, then run: ${COMMAND} ${KEEP_OPTION}`);
    if (live === "other") return refusal(`Docker container ${resource.name} is not the one Cairn recorded.`);
    const found = live === "unread" ? "unchecked" : (await findRecordedContainer(docker, resource)).found;
    if (live === "unread" || found === "unchecked") return refusal(`Docker container ${resource.name} could not be read. Run: ${COMMAND} ${KEEP_OPTION}`);
    containers.push({ ...live, created: live.created && found === "ours" });
  }
  return { containers, volumes };
}

async function liveVolume(docker: ModelGatewayDockerAdapter, resource: Objects["volumes"][number]): Promise<Readonly<{ refusal: string }> | Objects["volumes"][number]> {
  const listed = await docker.run(["volume", "ls", "--quiet", "--filter", `name=^${resource.name}$`]);
  if (listed.exitCode !== 0) return refusal(`Docker volume ${resource.name} could not be read. Run: ${COMMAND} ${KEEP_OPTION}`);
  if (listed.stdout.trim() !== resource.name) return refusal(`Docker volume ${resource.name} is missing. Run cairn install, then run: ${COMMAND} ${KEEP_OPTION}`);
  const label = await volumeLabelState(docker, resource.name);
  if (label === "unread") return refusal(`Docker volume ${resource.name} could not be read. Run: ${COMMAND} ${KEEP_OPTION}`);
  return { name: resource.name, created: resource.created && label === "cairn" };
}

async function planKept(inputs: KeepInputs): Promise<Readonly<{ refusal: string }> | Readonly<{ manifest: Omit<KeptManifest, "files">; sources: readonly Source[] }>> {
  const allowed = await keepable(inputs);
  if ("refusal" in allowed) return allowed;
  const { gateway } = allowed;
  const objects = await liveObjects(inputs.docker, gateway);
  if ("refusal" in objects) return objects;
  const { containers, volumes } = objects;
  const config = JSON.parse(await readOptionalText(inputs.configPath) ?? "{}") as CairnConfigInput;
  const sources = await keptSources(inputs, gateway, config);
  if ("refusal" in sources) return sources;
  const block = config.connector?.modelGateway;
  const dockerHost = block?.mode === "gateway" ? block.dockerHost : undefined;
  const nodeId = config.daemon?.nodeId;
  const image = config.connector?.codexGatewayImage;
  const receiptImages = await imagesNow(inputs);
  return { sources: sources.sources, manifest: {
    version: VERSION, containers, volumes, kinds: gateway.balancers ?? kindsOf(containers),
    ...(nodeId === undefined ? {} : { nodeId }), ...(dockerHost === undefined ? {} : { dockerHost }),
    ...(gateway.codexOnboarding === undefined ? {} : { codexOnboarding: gateway.codexOnboarding }),
    ...(image === undefined ? {} : { codexGatewayImage: image }),
    receiptImages,
  } };
}

/** A plain uninstall removes a receipt's image only by the ID it recorded, so a name that moved on is not listed. */
async function imagesNow({ docker, receipt }: KeepInputs): Promise<KeptManifest["receiptImages"]> {
  const images: KeptManifest["receiptImages"][number][] = [];
  for (const entry of receipt) {
    if (entry.kind !== "docker" || entry.object !== "image") continue;
    const inspected = entry.ownership !== "created" || entry.id === undefined ? undefined
      : await docker.run(["image", "inspect", "--format", "{{.Id}}", entry.name], "capture");
    images.push({ name: entry.name, ownership: entry.ownership, ...(entry.id === undefined ? {} : { id: entry.id }),
      removable: inspected?.exitCode === 0 && inspected.stdout.trim() === entry.id });
  }
  return images;
}

const kindsOf = (containers: readonly KeptContainer[]): ModelBalancerId[] => (Object.entries(MODEL_GATEWAY_CONTAINER_NAMES) as [ModelBalancerId, string][])
  .flatMap(([kind, name]) => containers.some((container) => container.name === name) ? [kind] : []);

async function inspectKept(docker: ModelGatewayDockerAdapter, resource: ModelGatewayContainerRecord): Promise<KeptContainer | "missing" | "other" | "unread"> {
  const inspected = await docker.run(["container", "inspect", "--format", "{{.Id}} {{.Image}} {{.Config.Image}} {{.State.Running}} {{.HostConfig.RestartPolicy.Name}}", resource.name]);
  if (inspected.exitCode !== 0) {
    const listing = await docker.run(["container", "ls", "--all", "--quiet", "--filter", `name=^${resource.name}$`]);
    return listing.exitCode === 0 && listing.stdout.trim() === "" ? "missing" : "unread";
  }
  const [id = "", imageId = "", image = "", running = "", restart = ""] = inspected.stdout.trim().split(" ");
  // An owner may replace a container Cairn only uses.
  if (resource.created && resource.containerId !== undefined && resource.containerId !== id) return "other";
  return { name: resource.name, id, image, imageId, running: running === "true", restart, volume: resource.volume, ports: resource.ports, created: resource.created };
}

async function keptSources(inputs: KeepInputs, gateway: ModelGatewayInstallRecord, config: CairnConfigInput): Promise<Readonly<{ refusal: string }> | Readonly<{ sources: readonly Source[] }>> {
  const has = (name: string) => gateway.resources.some((resource) => resource.kind === "container" && resource.name === name);
  const moving = gatewayMoveSourceFiles({ stateDirectory: inputs.cairnState, connectorStateRoot: join(inputs.cairnState, "connector") }, config.connector)
    .filter((file) => file.name === "keys" || has(MODEL_GATEWAY_CONTAINER_NAMES.codex));
  const wanted: Source[] = moving.map((file) => ({ name: KEPT_FILES[file.name], path: file.path, required: file.required }));
  if (has(MODEL_GATEWAY_CONTAINER_NAMES.claude)) wanted.push({ name: CA_FILE, path: gateway.publicCaPath, required: true });
  for (const { path, required } of wanted) {
    if (required && await entryAt(path) === undefined) return refusal(`${path} is missing. Run cairn install, then run: ${COMMAND} ${KEEP_OPTION}`);
  }
  return { sources: wanted };
}

function keepingOf(manifest: KeptManifest | Omit<KeptManifest, "files">, folder: string, inputs: KeepInputs, earlier: boolean, sources: readonly Source[] = []): Keeping {
  const objects = new Set([
    ...manifest.containers.flatMap((container) => [objectKey("container", container.name), objectKey("image", container.image)]),
    ...manifest.volumes.map((volume) => objectKey("volume", volume.name)),
    ...manifest.receiptImages.map((image) => objectKey("image", image.name)),
  ]);
  let removal: readonly string[] = [];
  const names = (list: readonly string[]) => [...new Set(list)].join(", ");
  // TeamClaude's sign-in helper is normally stopped and is no gateway.
  const gateways = manifest.containers.filter((container) => !container.name.endsWith("-login"));
  const listed = (state: string, running: boolean) => {
    const found = gateways.filter((container) => container.running === running).map((container) => container.name);
    return found.length === 0 ? [] : [`  Model gateways, ${state}: ${names(found)}`];
  };
  // Beside a moved gateway the same names exist on two Dockers.
  const where = inputs.record.movedGateways === undefined ? "" : ` on ${inputs.address ?? "this machine's Docker"}`;
  const stays = earlier ? [`  Model gateways kept by an earlier uninstall. To delete them, see ${join(folder, REMOVE_NOTES)}.`] : [
    ...listed("still running", true),
    ...listed("stopped", false),
    `  Gateway volumes: ${names(manifest.volumes.map((volume) => volume.name))}`,
    `  Gateway images: ${names(manifest.containers.map((container) => container.image))}`,
    `  Gateway sign-ins, accounts and keys${where}`,
    `  Gateway files: ${folder}`,
    "  Other machines can't reach the gateways until Cairn is installed here again.",
    ...gateways.filter((container) => container.restart !== "always")
      .map((container) => `  ${container.name} will not start again by itself after a restart.`),
  ];
  let saved = false;
  const wsl = manifest.wslHolder !== undefined || !earlier && usesWsl(inputs.docker);
  const handover = async (publish?: (task: KeptWslTask) => Promise<void>) => {
    if (inputs.wsl === undefined) throw new Error("Windows Task Scheduler is required to keep gateways in WSL.");
    await keepWslHolder(inputs.wsl, folder, manifest.containers, manifest.wslHolder, publish);
  };
  const save = async () => {
    if (earlier || saved) return;
    await writeKeptFolder(folder, sources, inputs.platform, async (publish) => {
      const finish = async (holder?: KeptWslTask) => {
        const complete = holder === undefined ? manifest : { ...manifest, wslHolder: holder };
        const logins = sources.some((source) => source.name === "codex-lb-logins.json");
        const writtenFor = holder === undefined ? complete.dockerHost ?? await dockerContext(inputs.docker) : `in WSL distribution ${holder.distribution}`;
        removal = removalLines(complete, folder, inputs.platform, inputs.docker, { logins, writtenFor });
        await publish(complete, `${removal.join("\n")}\n`);
      };
      if (!wsl) { await finish(); return; }
      try { await handover(finish); }
      catch (cause) {
        const detail = cause instanceof Error ? cause.message : String(cause);
        throw new Error(`${detail}. If the replacement task remains, see ${join(folder, REMOVE_NOTES)}`, { cause });
      }
    }, wsl, inputs.folderIO);
    saved = true;
  };
  return { folder, objects, earlier, stays, save,
    ...(wsl ? { beforeWslRemoval: earlier ? () => handover() : save } : {}),
    closing: () => saved ? ["Model gateways kept. To delete them for good:", ...removal.map((line) => `  ${line}`), `These commands are also in ${join(folder, REMOVE_NOTES)}.`] : [],
  };
}

/** The name of the Docker the commands were written for; none when Docker does not tell. */
async function dockerContext(docker: ModelGatewayDockerAdapter): Promise<string | undefined> {
  const shown = await docker.run(["context", "show"], "capture");
  const name = shown.stdout.trim();
  return shown.exitCode === 0 && name !== "" ? `context ${name}` : undefined;
}

/** Commands for what Cairn made; what it only uses is named and left to its owner. */
function removalLines(manifest: Omit<KeptManifest, "files">, folder: string, platform: NodeJS.Platform, docker: ModelGatewayDockerAdapter,
  notes: Readonly<{ logins: boolean; writtenFor: string | undefined }>): string[] {
  const command = manifest.wslHolder !== undefined ? keptWslDockerCommand(manifest.wslHolder)
    : manifest.dockerHost === undefined ? docker.commandPrefix ?? "docker" : `docker --host ${quoted(manifest.dockerHost, platform)}`;
  const borrowed = manifest.containers.filter((container) => !container.created);
  const borrowedVolumes = new Set(borrowed.map((container) => container.volume));
  const borrowedImages = new Set(borrowed.map((container) => container.image));
  const containers = manifest.containers.filter((container) => container.created).map((container) => manifest.wslHolder === undefined ? container.name : container.id);
  const volumes = manifest.volumes.filter((volume) => volume.created && !borrowedVolumes.has(volume.name)).map((volume) => volume.name);
  // An update leaves the earlier image, which only the receipt still names.
  // Only the receipt says whether Cairn pulled a CLIProxyAPI image.
  const made = [...manifest.containers.flatMap((container) => findGatewayPin("gemini", container.image) === undefined ? [container.image] : []), ...manifest.receiptImages.flatMap((image) => image.removable === true ? [image.name] : [])];
  const images = [...new Set(made)].filter((image) => !borrowedImages.has(image));
  const unmade = manifest.containers.map((container) => container.image).filter((image) => !images.includes(image));
  const foreign = [...new Set([...borrowed.map((container) => container.name), ...manifest.volumes.map((volume) => volume.name).filter((name) => !volumes.includes(name)), ...borrowedImages, ...unmade])];
  const line = (kind: string, names: readonly string[]) => names.length === 0 ? [] : [`${command} ${kind} ${names.map((name) => quoted(name, platform)).join(" ")}`];
  const password = notes.logins && !volumes.includes(CODEX_LB_VOLUME)
    ? [`# This folder holds the only saved password for volume ${CODEX_LB_VOLUME}.`] : [];
  const removeFolder = removalCommand([folder], platform);
  const cleanup = manifest.wslHolder === undefined ? [removeFolder] : [...keptWslRemoval,
    "for ($attempt = 1; $attempt -le 20; $attempt++) {",
    `  try { ${removeFolder} -ErrorAction Stop; break }`,
    "  catch { if ($attempt -eq 20) { throw }; Start-Sleep -Milliseconds 250 }",
    "}"];
  return [...notes.writtenFor === undefined ? [] : [`# Written for Docker ${notes.writtenFor}.`], ...line("container rm --force", containers), ...line("volume rm", volumes), ...line("image rm", images),
    ...foreign.length === 0 ? [] : [`# Not made by Cairn, so not listed: ${foreign.join(", ")}`],
    ...password, "# Only after the commands above worked:", ...cleanup];
}

async function writeKeptFolder(folder: string, sources: readonly Source[], platform: NodeJS.Platform,
  finish: (publish: PublishKeptFolder) => Promise<void>, wsl: boolean, folderIO?: KeptFolderIO): Promise<void> {
  await mkdir(folder, { recursive: true, mode: 0o700 });
  if (!(await lstat(folder)).isDirectory()) throw new Error(`${folder} is not a folder`);
  if (folderIO !== undefined) await folderIO.secure(folder);
  else if (platform === "win32") await securePrivateDirectory(folder, { platform });
  else await chmod(folder, 0o700);
  const operations = folderIO?.operations ?? (platform === "win32" ? createWindowsConfigWriteOperations() : nodeConfigWriteOperations);
  const write = (name: string, text: string) => writeConfigFileAtomically(join(folder, name), text, { replaceExisting: true, flushFolder: true }, operations);
  if (wsl) await write(REMOVE_NOTES, `# If the replacement WSL task was created, remove it before deleting this folder.\n${keptWslRemoval.join("\n")}\n`);
  const files: { name: string; sha256: string }[] = [];
  for (const { name, path, required } of sources) {
    // An optional file may have been written, or not, while the question was open.
    if (!required && await entryAt(path) === undefined) continue;
    const text = await readFile(path, "utf8");
    await write(name, text);
    files.push({ name, sha256: sha256(text) });
  }
  await finish(async (manifest, notes) => {
    await write(REMOVE_NOTES, notes);
    const manifestPath = join(folder, MANIFEST), text = `${JSON.stringify({ ...manifest, files })}\n`;
    let written = false;
    try {
      // The manifest comes last so a failed copy remains incomplete.
      await writeConfigFileAtomically(manifestPath, text, { replaceExisting: !wsl, flushFolder: true }, operations);
      written = true;
      const readback = await readKeptFolder(folder, platform, folderIO?.isPrivate);
      if (readback.kind !== "complete") throw new Error(`${folder} could not be read back`);
    } catch (cause) {
      if (wsl && (written || cause instanceof ConfigPublicationError && cause.outcome === "unconfirmed")) {
        await discardKeptManifest(manifestPath, text, operations, cause);
      }
      throw cause;
    }
  });
}

async function discardKeptManifest(path: string, text: string, operations: ConfigWriteOperations, cause: unknown): Promise<void> {
  try {
    const current = await readConfigFileSnapshot(path, undefined, operations);
    if (current.baseline === null) return;
    if (current.text !== text || current.links !== 1) throw new Error(`${path} changed before cleanup`);
    await operations.removeFile(path);
  } catch (cleanup) {
    const detail = (error: unknown) => error instanceof Error ? error.message : String(error);
    throw new AggregateError([cause, cleanup], `${detail(cause)}. Could not discard the kept manifest: ${detail(cleanup)}`, { cause: cleanup });
  }
}

const sha256 = (text: string): string => createHash("sha256").update(text).digest("hex");

type KeptFolder = Readonly<{ kind: "absent" | "incomplete" | "exposed" | "damaged" | "newer"; cause?: unknown }>
  | Readonly<{ kind: "complete"; manifest: KeptManifest; digest: string; files: ReadonlyMap<string, string> }>;

async function isPrivate(path: string, platform: NodeJS.Platform, kind: "file" | "directory", entry: BigIntStats): Promise<boolean> {
  if (platform === "win32") return isPrivateNativeReading(await inspectNativeFile(path, kind), path, nativeHandleIdentity(entry));
  // A Windows process has no user ID or mode to compare.
  const user = process.getuid?.();
  return user === undefined || entry.uid === BigInt(user) && (entry.mode & 0o777n) === (kind === "file" ? 0o600n : 0o700n);
}

const sameIdentity = (left: BigIntStats, right: BigIntStats): boolean => left.dev === right.dev && left.ino === right.ino;

async function readKeptFile(path: string, entry: BigIntStats,
  privateFile: (path: string, kind: "file" | "directory", entry: BigIntStats) => Promise<boolean>): Promise<string | undefined> {
  if (!entry.isFile() || entry.nlink !== 1n) throw new Error("Unsafe kept file");
  const flags = constants.O_RDONLY | (process.platform === "win32" ? 0 : constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const handle = await open(path, flags);
  try {
    const opened = await handle.stat({ bigint: true });
    if (!opened.isFile() || opened.nlink !== 1n || !sameIdentity(entry, opened)) throw new Error("Kept file changed");
    if (!await privateFile(path, "file", opened)) return undefined;
    const text = await handle.readFile("utf8");
    const current = await lstat(path, { bigint: true });
    if (!current.isFile() || current.nlink !== 1n || !sameIdentity(opened, current) ||
      current.ctimeNs !== opened.ctimeNs || current.mtimeNs !== opened.mtimeNs) throw new Error("Kept file changed");
    return text;
  } finally { await handle.close(); }
}

async function readKeptFolder(folder: string, platform: NodeJS.Platform, privateFile = (path: string, kind: "file" | "directory", entry: BigIntStats) => isPrivate(path, platform, kind, entry)): Promise<KeptFolder> {
  try { return await readKeptFolderContents(folder, privateFile); }
  catch (cause) { return { kind: "damaged", cause }; }
}

const keptEntry = (path: string) => lstat(path, { bigint: true }).catch((cause: NodeJS.ErrnoException) => {
  if (cause.code === "ENOENT") return undefined;
  throw cause;
});

async function readKeptFolderContents(folder: string,
  privateFile: (path: string, kind: "file" | "directory", entry: BigIntStats) => Promise<boolean>): Promise<KeptFolder> {
  const entry = await keptEntry(folder);
  if (entry === undefined) return { kind: "absent" };
  if (!entry.isDirectory()) return { kind: "damaged" };
  if (!await privateFile(folder, "directory", entry)) return { kind: "exposed" };
  const path = join(folder, MANIFEST);
  const manifestEntry = await keptEntry(path);
  if (manifestEntry === undefined) return { kind: "incomplete" };
  const text = await readKeptFile(path, manifestEntry, privateFile);
  if (text === undefined) return { kind: "exposed" };
  const manifest = JSON.parse(text) as Partial<KeptManifest> | null;
  if (typeof manifest?.version === "number" && manifest.version > VERSION) return { kind: "newer" };
  if (manifest?.version !== VERSION || ![manifest.containers, manifest.volumes, manifest.receiptImages, manifest.files, manifest.kinds].every(Array.isArray)) return { kind: "damaged" };
  if (manifest.wslHolder !== undefined && !validKeptWslTask(manifest.wslHolder, folder)) return { kind: "damaged" };
  const names = new Set<string>();
  const files = new Map<string, string>();
  for (const file of manifest.files!) {
    if (file == null || !Object.values(KEPT_FILES).some(name => name === file.name) || names.has(file.name)
      || typeof file.sha256 !== "string" || !/^[a-f0-9]{64}$/u.test(file.sha256)) return { kind: "damaged" };
    names.add(file.name);
    const held = join(folder, file.name);
    const fileEntry = await keptEntry(held);
    const contents = fileEntry === undefined ? undefined : await readKeptFile(held, fileEntry, privateFile);
    if (contents === undefined || sha256(contents) !== file.sha256) return { kind: "damaged" };
    files.set(file.name, contents);
  }
  const current = await lstat(folder, { bigint: true });
  if (!current.isDirectory() || !sameIdentity(entry, current) || current.ctimeNs !== entry.ctimeNs) return { kind: "damaged" };
  return { kind: "complete", manifest: manifest as KeptManifest, digest: sha256(text), files };
}

function validKeptObjects(manifest: KeptManifest): boolean {
  const { containers, volumes, kinds, dockerHost, receiptImages } = manifest;
  if (kinds.length === 0 || new Set(kinds).size !== kinds.length || !kinds.every(kind => MODEL_BALANCER_IDS.includes(kind))
    || dockerHost !== undefined && !gatewayDockerEndpointSchema.safeParse(dockerHost).success
    || dockerHost !== undefined && manifest.wslHolder !== undefined) return false;
  const servers = kinds.map(kind => MODEL_GATEWAY_CONTAINER_NAMES[kind]);
  if (containers.some(container => container?.name === MODEL_GATEWAY_CONTAINER_NAMES.claude)
    && !manifest.files.some(file => file.name === CA_FILE)) return false;
  const allowed = [...Object.values(MODEL_GATEWAY_CONTAINER_NAMES), `${MODEL_GATEWAY_CONTAINER_NAMES.claude}-login`];
  if (!containers.every(container => container != null && allowed.includes(container.name) && typeof container.id === "string"
    && /^[a-f0-9]{64}$/u.test(container.id) && validKeptImageId(container.imageId) && typeof container.running === "boolean"
    && typeof container.restart === "string") || !servers.every(name => containers.some(container => container.name === name))) return false;
  if (!validGatewayResources([...containers.map(container => ({ ...container, kind: "container", containerId: container.id })),
    ...volumes.map(volume => ({ ...volume, kind: "volume" }))])
    || !containers.every(container => volumes.some(volume => volume.name === container.volume))) return false;
  return receiptImages.every(image => image != null && typeof image.name === "string" && /^[a-zA-Z0-9][a-zA-Z0-9_.:/@-]*$/u.test(image.name)
    && (image.ownership === "created" || image.ownership === "pre-existing" || image.ownership === "shared")
    && (image.id === undefined || validKeptImageId(image.id)) && (image.removable === undefined || typeof image.removable === "boolean"));
}

export async function readVerifiedKeptGateways(environment: NodeJS.ProcessEnv, platform: NodeJS.Platform, docker: ModelGatewayDockerAdapter, takeover = false, onRetiring?: () => void) {
  const home = environment.HOME;
  if (home === undefined) return undefined;
  const folder = keptGatewaysFolder(home);
  const found = await readKeptFolder(folder, platform);
  const problems: string[] = [];
  const record = takeover ? await readInstallRecord(resolveHostInstallPaths(environment, "").recordPath, problems) : undefined;
  if (problems.length) return `Nothing changed. ${problems.join("; ")}.`;
  if (onRetiring !== undefined) {
    const orphan = await orphanedKeptRetirement(home, record);
    if (orphan !== undefined) return `Nothing changed. ${orphan}`;
  }
  const state = classifyKeptTakeover(found.kind === "complete" ? found.digest : null, record);
  if (state.kind === "retiring") onRetiring?.();
  if (found.kind === "absent") return state.kind === "conflict" ? state.reason : undefined;
  if (found.kind === "incomplete") return `Nothing changed. ${folder} holds kept model gateways. The copy is incomplete. Run: ${COMMAND} ${KEEP_OPTION}`;
  if (found.kind === "newer") return `Nothing changed. A newer Cairn wrote ${folder}. Update Cairn, then retry.`;
  if (found.kind === "exposed") return `Nothing changed. Make ${folder} private to your account, then retry.`;
  if (found.kind !== "complete" || !validKeptObjects(found.manifest)) return `Nothing changed. ${folder} is damaged. Restore the kept folder, then retry.`;
  if (state.kind === "conflict") return state.reason;
  const reading = await inspectKeptGatewayObjects(found.manifest, platform, docker, environment, folder, undefined, undefined, takeover ? state.kind === "in-progress" && state.marker.phase === "swept" : undefined);
  return reading.kind === "refused" ? `Nothing changed. ${reading.reason}` : { ...found, folder, docker: reading.docker, resuming: state.kind === "in-progress" };
}

type GatewayEvidence = Readonly<{
  resources: (readonly ModelGatewayResourceRecord[] | undefined);
  docker: ModelGatewayDockerAdapter;
  address: string | undefined;
  /** The record entries that name this Docker's gateway; none when only the state folder does. */
  entries: readonly string[];
}>;

/** Every Docker that holds a gateway is asked before anything goes; one that does not answer stops the run. */
export async function unreadableGateways(engines: readonly GatewayEvidence[],
  where: Readonly<{ record: string; receipt: string | undefined; receiptAddress: string | undefined; config: string; environment: NodeJS.ProcessEnv; state: readonly string[] }>,
  command: string): Promise<string[]> {
  let silent: GatewayEvidence | undefined;
  for (const engine of engines) if (silent === undefined && engine.resources !== undefined && !await dockerAvailable(engine.docker)) silent = engine;
  if (silent === undefined) return [];
  const { docker, address, entries } = silent;
  if (address === where.receiptAddress && !configReadable(where.environment)) return [`Nothing removed. ${where.config} can't be read. Fix it, then run: ${command}`];
  // The receipt is checked against the configured Docker alone; a moved gateway's removal names its own images.
  const receipt = where.receipt === undefined || address !== where.receiptAddress ? "" : ` and the "docker" lines from ${where.receipt}`;
  const gone = entries.length === 0 ? `remove ${where.state.join(" and ")}${receipt}` : `remove ${entries.join(" and ")} from ${where.record}${receipt}`;
  return [`Nothing removed. Docker${address === undefined ? "" : ` at ${address}`} did not answer. Start it, then run: ${command}`,
    ...docker.unavailableReason === undefined ? [] : [docker.unavailableReason],
    `If Docker${address === undefined ? "" : ` at ${address}`} is gone for good, ${gone}, and run the uninstall again.`];
}
