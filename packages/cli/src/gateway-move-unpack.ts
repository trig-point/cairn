/** Unpacks a packed gateway into fresh volumes and files, and takes away again what it made. */
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, readFile, rm } from "node:fs/promises";
import { dirname } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { createWindowsConfigWriteOperations, securePrivateDirectory } from "@cairn/host-service";
import { removeThrowaway, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { gatewayMoveFiles, type GatewayMoveValues } from "./gateway-move-items.ts";
import { sha256, type PackedManifest } from "./gateway-move-pack.ts";
import { gatewayMoveOwns, planContainers } from "./gateway-move-plan.ts";
import type { GatewayMoveSource } from "./gateway-move-source.ts";
import { FRAME, frameReader, PackProblem, parseFrame } from "./gateway-move-stream.ts";
import { checkStores, helperArguments, helperOutput, listVolume, readCodexImage } from "./gateway-move-volume.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

/** What an unpack is about to make. The caller saves it, so that it can be taken away after a kill too. */
export type UnpackedGateway = Readonly<{
  volumes: readonly Readonly<{ name: string; containerId: string }>[];
  files: readonly string[];
}>;

export type UnpackGatewayInputs = Readonly<{
  adapter: ModelGatewayDockerAdapter;
  input: Readable;
  source: GatewayMoveSource;
  /** As `prepareImages` returned them. */
  images: ReadonlyMap<string, string>;
  stateDirectory: string;
  connectorStateRoot: string;
  platform: NodeJS.Platform;
  /** Names of volumes and paths of files that an earlier move left and that may be removed. */
  leftovers?: readonly string[];
  /** Must have made the list durable when it resolves. Nothing is made before. */
  save: (made: UnpackedGateway) => Promise<void>;
  signal: AbortSignal;
  progress?: (step: string) => void;
}>;

type Target = Readonly<{ kind: "claude" | "codex" | "gemini"; image: string; volume: string; containerId: string; create: readonly string[] }>;

function targets({ source, images }: UnpackGatewayInputs): readonly Target[] {
  const planned = planContainers(source, images);
  return source.containers.map((container, index) => ({
    kind: container.kind, volume: container.plan.volume, containerId: container.id, create: planned[index]!.volumeArguments,
    image: "pull" in container.transfer ? container.transfer.pull : images.get(container.imageId) ?? container.imageId,
  }));
}

const exists = (path: string) => lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
  if (error.code === "ENOENT") return false;
  throw new PackProblem(`${path} cannot be read.`);
});

async function volumeThere(adapter: ModelGatewayDockerAdapter, name: string): Promise<boolean> {
  const result = await adapter.run(["volume", "inspect", "--format", "{{.Name}}", name], "capture");
  if (result.exitCode === 0) return true;
  if (/\bno such volume\b/iu.test(result.stderr ?? "")) return false;
  throw new PackProblem("Docker could not be read.");
}

/** Refuses before the first change unless every place is free or is a leftover the caller named. */
async function clearTargets(inputs: UnpackGatewayInputs, volumes: readonly Target[], files: readonly string[]): Promise<void> {
  const { adapter, leftovers = [] } = inputs;
  const oldVolumes: string[] = [], oldFiles: string[] = [];
  for (const { volume, containerId } of volumes) {
    if (!await volumeThere(adapter, volume)) continue;
    if (!leftovers.includes(volume) || !await gatewayMoveOwns(adapter, "volume", volume, containerId)) throw new PackProblem(`Volume ${volume} is already there. Nothing was unpacked.`);
    oldVolumes.push(volume);
  }
  for (const path of files) {
    if (!await exists(path)) continue;
    if (!leftovers.includes(path)) throw new PackProblem(`${path} is already there. Nothing was unpacked.`);
    oldFiles.push(path);
  }
  for (const path of oldFiles) await rm(path);
  for (const volume of oldVolumes) {
    if ((await adapter.run(["volume", "rm", volume], "capture")).exitCode !== 0) throw new PackProblem(`Volume ${volume} could not be removed.`);
  }
}

/** Removes what an unpack made: a volume only with this move's label. Answers with what stays. */
export async function removeUnpacked(adapter: ModelGatewayDockerAdapter, made: UnpackedGateway): Promise<readonly GatewayMoveRefusal[]> {
  const refusals: GatewayMoveRefusal[] = [];
  for (const { name, containerId } of made.volumes) {
    // An unread volume may well be ours, so it is named as one that stays.
    const read = await (adapter.runCleanup ?? adapter.run)(["volume", "inspect", "--format", "{{.Name}}", name], "capture").catch(() => undefined);
    if (read !== undefined && read.exitCode !== 0 && /\bno such volume\b/iu.test(read.stderr ?? "")) continue;
    const owns = read?.exitCode === 0 ? await gatewayMoveOwns(adapter, "volume", name, containerId).catch(() => undefined) : undefined;
    if (owns === undefined) refusals.push({ code: "cleanup-failed", message: `Could not read volume ${name}.` });
    else if (owns) await removeThrowaway(adapter, ["volume", "rm", name], `volume ${name}`, refusals);
  }
  for (const path of made.files) await rm(path, { force: true }).catch(() => refusals.push({ code: "cleanup-failed", message: `Could not remove ${path}.` }));
  return refusals;
}

type ReadFrame = ReturnType<typeof frameReader>;
type ItemEnd = Readonly<{ sha256: string; files?: readonly string[] }>;

const damaged = (what: string) => new PackProblem(`${what} did not arrive as it was.`);

/** Hands each data frame of one item to `take`, and answers with the item's end. */
async function readItem(read: ReadFrame, signal: AbortSignal, expected: string, take: (bytes: Buffer) => Promise<void> | void): Promise<ItemEnd & Readonly<{ received: string }>> {
  const item = parseFrame<Readonly<{ volume?: string; file?: string }>>(await read(FRAME.item));
  if ((item.volume ?? item.file) !== expected) throw damaged(expected);
  const hash = createHash("sha256");
  for (;;) {
    signal.throwIfAborted();
    const next = await read();
    if (next.kind === FRAME.itemEnd) return { ...parseFrame<ItemEnd>(next), received: hash.digest("hex") };
    if (next.kind !== FRAME.data) throw damaged(expected);
    hash.update(next.bytes);
    await take(next.bytes);
  }
}

async function unpackVolume(inputs: UnpackGatewayInputs, read: ReadFrame, { kind, image, volume, create }: Target): Promise<void> {
  const { adapter, signal } = inputs;
  if ((await adapter.run(create, "capture", signal)).exitCode !== 0) throw new PackProblem(`Volume ${volume} could not be made.`);
  const input = new PassThrough();
  // Named, because a stop ends the Docker client and can leave the container holding the volume.
  const helper = `cairn-move-load-${randomUUID()}`;
  const [verb, ...options] = helperArguments(image, volume, "tar", false, true);
  const loading = adapter.stream!([verb!, "--name", helper, ...options, "-C", "/v", "--numeric-owner", "-xpf", "-"], input, signal)
    .then(async ({ output, result }) => { output.resume(); return await result; });
  let end: Awaited<ReturnType<typeof readItem>>;
  try {
    end = await readItem(read, signal, volume, async (bytes) => {
      // A program that ended early takes no more; its exit code says so below.
      if (input.destroyed || input.write(bytes)) return;
      // The two that lose the race are taken off again, or every wait would leave listeners behind.
      const waited = new AbortController();
      await Promise.race([once(input, "drain", waited), once(input, "close", waited), loading]).finally(() => waited.abort());
    });
  } finally {
    // The program holds the volume until it ends, so it ends before anything is refused or removed.
    input.end();
    await loading.catch(() => undefined);
    if (signal.aborted) await removeThrowaway(adapter, ["rm", "--force", helper], `container ${helper}`, []);
  }
  if ((await loading).exitCode !== 0 || end.received !== end.sha256) throw damaged(`Volume ${volume}`);
  // busybox tar leaves a link with root as its owner.
  for (const line of end.files ?? []) {
    const [type, , owner, ...name] = line.split("|");
    if (type === "symbolic link") await helperOutput(adapter, [...helperArguments(image, volume, "chown", false), "-h", owner!, `/v/${name.join("|")}`], `A link in volume ${volume} could not be restored.`, signal);
  }
  const list = await listVolume(adapter, image, volume, signal);
  if (JSON.stringify(list.files) !== JSON.stringify(end.files)) throw damaged(`A file in volume ${volume}`);
  await checkStores(adapter, kind, image, volume, signal);
}

async function unpackFile(inputs: UnpackGatewayInputs, read: ReadFrame, name: string, path: string): Promise<void> {
  const parts: Buffer[] = [];
  const end = await readItem(read, inputs.signal, name, (bytes) => { parts.push(bytes); });
  const bytes = Buffer.concat(parts);
  const windows = inputs.platform === "win32";
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  if (windows) await securePrivateDirectory(dirname(path));
  // The connector refuses its key folder in any other mode, and `mkdir` leaves an existing one as it is.
  else await chmod(dirname(path), 0o700);
  await writeConfigFileAtomically(path, bytes.toString("utf8"), { replaceExisting: false }, windows ? createWindowsConfigWriteOperations() : undefined);
  if (!windows) await chmod(path, 0o600);
  if (sha256(await readFile(path)) !== end.sha256) throw damaged(path);
}

/**
 * Makes the volumes and files of a packed gateway, or nothing: after any failure it removes what it made.
 * The values go to the role change; the CA and the config are written there.
 */
export async function unpackGateway(inputs: UnpackGatewayInputs): Promise<Readonly<{ made: UnpackedGateway; values: GatewayMoveValues }>> {
  const { adapter, signal, progress = () => undefined } = inputs;
  if (adapter.stream === undefined) throw new PackProblem("This Docker connection cannot stream.");
  signal.throwIfAborted();
  const read = frameReader(inputs.input);
  // Ends a wait for bytes that may never come.
  const stop = () => inputs.input.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const manifest = parseFrame<PackedManifest>(await read(FRAME.manifest));
    const volumes = targets(inputs);
    if (JSON.stringify(manifest.volumes) !== JSON.stringify(volumes.map(({ volume, kind }) => ({ name: volume, kind })))) {
      throw new PackProblem("The packed data is not this gateway's.");
    }
    const places = new Map(gatewayMoveFiles(inputs).map((file) => [file.name, file.path]));
    const files = manifest.files.map((name) => ({ name, path: places.get(name) ?? "" }));
    if (files.some((file) => file.path === "")) throw new PackProblem("The packed data is not this gateway's.");
    const codex = volumes.find((target) => target.kind === "codex");
    // An older codex-lb must never open a newer store.
    if (codex !== undefined && JSON.stringify(await readCodexImage(adapter, codex.image, signal)) !== JSON.stringify(manifest.codex)) {
      throw new PackProblem("This machine's codex-lb image is not the version that wrote the store. Nothing was unpacked.");
    }
    // Every place, also of a file the stream does not bring: the new gateway would use one that stayed.
    await clearTargets(inputs, volumes, [...places.values()]);
    const made = { volumes: volumes.map(({ volume, containerId }) => ({ name: volume, containerId })), files: files.map((file) => file.path) };
    await inputs.save(made);
    try {
      for (const target of volumes) {
        progress(`Unpacking ${target.volume}`);
        await unpackVolume(inputs, read, target);
      }
      for (const { name, path } of files) await unpackFile(inputs, read, name, path);
      await read(FRAME.end);
    } catch (failure) {
      const error = signal.aborted ? new PackProblem("Unpacking was stopped.") : failure;
      const stays = await removeUnpacked(adapter, made);
      if (stays.length === 0) throw error;
      throw new PackProblem(`${(error as Error).message} ${stays.map((refusal) => refusal.message).join(" ")}`);
    }
    return { made, values: manifest.values };
  } finally {
    signal.removeEventListener("abort", stop);
    // A source that nobody reads would keep the old machine sending.
    inputs.input.destroy();
  }
}
