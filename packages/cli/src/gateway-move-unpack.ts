/** Unpacks a packed gateway into fresh volumes and files, and takes away again what it made. */
import { createHash, randomUUID } from "node:crypto";
import { once } from "node:events";
import { chmod, lstat, mkdir, readFile, rm } from "node:fs/promises";
import { basename, dirname } from "node:path";
import { PassThrough, type Readable } from "node:stream";
import { writeConfigFileAtomically } from "@cairn/contract/config-writer";
import { findGatewayPin, GOOGLE_LIMITS_ASK_AGAIN_MS, museCooldownUntilSchema, museLimitsFileSchema } from "@cairn/contract/fleet";
import { gatewayPackedManifestSchema } from "@cairn/contract/gateway-move-state";
import { createWindowsConfigWriteOperations, securePrivateDirectory } from "@cairn/host-service";
import { removeThrowaway, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { gatewayMoveFiles, museLimitsPath, type GatewayMoveValues } from "./gateway-move-items.ts";
import { sha256 } from "./gateway-move-pack.ts";
import { gatewayMoveOwnership, moveLabel, planContainers, removeOwnedContainer, type GatewayMovePlannedContainer, type GatewayStagingSource } from "./gateway-move-plan.ts";
import { PrivateEnvironment } from "./gateway-move-source-types.ts";
import { FRAME, frameReader, PackProblem, parseFrame } from "./gateway-move-stream.ts";
import { checkStores, helperArguments, helperOutput, listVolume, readCodexImage, withStays, type HelperJournal } from "./gateway-move-volume.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { buildPlan } from "./model-gateway-install.ts";

/** What an unpack is about to make. The caller saves it, so that it can be taken away after a kill too. */
type MadeFile = Readonly<{ path: string; sha256: string; previous?: string | undefined; previousMoveSha256?: string | undefined }>;
export type UnpackedGateway = Readonly<{
  complete?: true | undefined;
  manifestSha256?: string | undefined;
  probe?: Readonly<{ name: string; sourceId: string }> | undefined;
  volumes: readonly Readonly<{ name: string; containerId: string; helper?: string | undefined }>[];
  /** With what each will hold, so that only that is ever removed. */
  files: readonly MadeFile[];
}>;

export type UnpackGatewayInputs = Readonly<{
  adapter: ModelGatewayDockerAdapter;
  input: Readable;
  source?: GatewayStagingSource;
  approvedImageId?: string | undefined;
  /** As `prepareImages` returned them. */
  images: ReadonlyMap<string, string>;
  stateDirectory: string;
  connectorStateRoot: string;
  platform: NodeJS.Platform;
  /** What `save` got in an earlier move, for what it left and may be removed. */
  leftovers?: UnpackedGateway;
  securePrivateDirectory?: typeof securePrivateDirectory;
  /** Must have made the list durable when it resolves. Nothing is made before. */
  save: (made: UnpackedGateway) => Promise<void>;
  signal: AbortSignal;
  progress?: (step: string) => void;
}>;

type Target = Readonly<{ kind: "claude" | "codex" | "gemini"; image: string; volume: string; containerId: string; helper: string; create: readonly string[] }>;

function targets({ source, images, leftovers }: UnpackGatewayInputs & { source: GatewayStagingSource }): readonly Target[] {
  const planned = planContainers(source, images);
  return source.containers.map((container, index) => ({
    kind: container.kind, volume: container.plan.volume, containerId: container.id,
    helper: leftovers?.volumes.find(item => item.name === container.plan.volume && item.containerId === container.id)?.helper ?? `cairn-move-load-${randomUUID()}`,
    create: planned[index]!.volumeArguments,
    image: "pull" in container.transfer ? container.transfer.pull : images.get(container.imageId) ?? container.imageId,
  }));
}

function destinationSource(manifest: ReturnType<typeof gatewayPackedManifestSchema.parse>, stateDirectory: string, approvedImageId?: string): GatewayStagingSource {
  const kinds = manifest.volumes.map(({ kind }) => kind);
  const layout = buildPlan(stateDirectory, undefined, kinds);
  const launch = manifest.launch;
  const invalid = () => new PackProblem("The packed launch settings do not fit the destination gateway plan.");
  if (layout === undefined || launch?.length !== kinds.length || new Set(kinds).size !== kinds.length ||
      new Set(launch.map(({ id }) => id)).size !== launch.length) throw invalid();
  const ports = new Set<number>();
  return { containers: manifest.volumes.map(({ kind, name }, index) => {
    const plan = { claude: layout.teamClaude, codex: layout.codexLb, gemini: layout.cliproxy }[kind];
    const { pin, id, ports: bindings, environment, command, entrypoint, stopTimeout } = launch[index]!;
    const custom = kind === "codex" && pin === approvedImageId;
    if (!custom && findGatewayPin(kind, pin)?.repoDigest !== pin) throw new PackProblem(`The ${kind} gateway does not use an approved image pin.`);
    if (name !== plan.volume ||
        new Map(environment).size !== environment.length || bindings.length !== plan.ports.length ||
        !plan.ports.every(port => bindings.some(other => other.containerPort === port.containerPort))) throw invalid();
    for (const { hostPort } of bindings) {
      if (ports.has(hostPort)) throw invalid();
      ports.add(hostPort);
    }
    return { kind, plan, id, image: pin, imageId: pin, transfer: custom ? { stream: true } : { pull: pin }, ports: bindings,
      restartPolicy: plan.restartPolicy, environment: new PrivateEnvironment(new Map(environment)),
      ...(command === undefined ? {} : { command }), ...(entrypoint === undefined ? {} : { entrypoint }),
      ...(stopTimeout === undefined ? {} : { stopTimeout }) };
  }) };
}

/** The checksum of a file, or undefined where there is none. */
async function fileSum(path: string): Promise<string | undefined> {
  try { return sha256(await readFile(path)); }
  catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT") return undefined;
    throw new PackProblem(`${basename(path)} cannot be read.`, { cause: code });
  }
}

/** Refuses before the first change unless every place is free or holds what the caller says an earlier move left. */
async function clearTargets(inputs: UnpackGatewayInputs, volumes: readonly Target[], places: readonly string[]): Promise<void> {
  const { adapter, leftovers = { volumes: [], files: [] } } = inputs;
  const oldVolumes: string[] = [], oldFiles: string[] = [];
  for (const { volume, containerId } of volumes) {
    const { kind: owner } = await gatewayMoveOwnership(adapter, "volume", volume, containerId);
    if (owner === "missing") continue;
    const named = leftovers.volumes.some((left) => left.name === volume);
    if (owner === "unread") throw new PackProblem("Docker could not be read.");
    if (!named || owner !== "ours") throw new PackProblem(`Volume ${volume} is already there. Nothing was unpacked.`);
    oldVolumes.push(volume);
  }
  for (const path of places) {
    const sum = await fileSum(path);
    if (sum === undefined) continue;
    if (!leftovers.files.some((left) => left.path === path && left.sha256 === sum)) throw new PackProblem(`${basename(path)} is already there. Nothing was unpacked.`);
    oldFiles.push(path);
  }
  await clearHelpers(adapter, { ...leftovers, probe: undefined });
  for (const path of oldFiles) await rm(path).catch((cause: unknown) => {
    throw new PackProblem(`Could not remove ${basename(path)}.`, { cause });
  });
  for (const volume of oldVolumes) {
    if ((await adapter.run(["volume", "rm", volume], "capture")).exitCode !== 0) throw new PackProblem(`Volume ${volume} could not be removed.`);
  }
}

async function clearHelpers(adapter: ModelGatewayDockerAdapter, leftovers: UnpackedGateway): Promise<void> {
  const stays: GatewayMoveRefusal[] = [];
  if (leftovers.probe !== undefined) await removeOwnedContainer(adapter, leftovers.probe.name, leftovers.probe.sourceId, stays, true);
  for (const { helper, containerId } of leftovers.volumes) {
    if (helper !== undefined) await removeOwnedContainer(adapter, helper, containerId, stays, true);
  }
  if (stays.length > 0) throw withStays("Could not clear the last unpack.", stays);
}
/** Removes what an unpack made: a volume only with this move's label, a file only while it holds what was written. Answers with what stays. */
export async function removeUnpacked(adapter: ModelGatewayDockerAdapter, made: UnpackedGateway): Promise<readonly GatewayMoveRefusal[]> {
  const refusals: GatewayMoveRefusal[] = [];
  const refuse = (message: string) => { refusals.push({ code: "cleanup-failed", message }); };
  if (made.probe !== undefined) await removeOwnedContainer(adapter, made.probe.name, made.probe.sourceId, refusals, true);
  for (const { name, containerId, helper } of made.volumes) {
    if (helper !== undefined) await removeOwnedContainer(adapter, helper, containerId, refusals, true);
    const { kind: owner } = await gatewayMoveOwnership(adapter, "volume", name, containerId);
    // An unread volume may well be ours, so it is named as one that stays.
    if (owner === "unread") refuse(`Could not read volume ${name}.`);
    else if (owner === "ours") await removeThrowaway(adapter, ["volume", "rm", name], `volume ${name}`, refusals);
  }
  for (const { path, sha256: written, previous, previousMoveSha256 } of made.files) {
    try {
      const sum = await fileSum(path);
      if (sum !== undefined && (sum === written || sum === previousMoveSha256)) {
        if (previous === undefined) await rm(path);
        else await writeConfigFileAtomically(path, previous, { replaceExisting: true, flushFolder: true });
      } else if (sum !== undefined && (previous === undefined || sum !== sha256(previous))) refuse(`Not removed, changed since: ${basename(path)}.`);
    } catch (error) { refuse(`Could not remove ${basename(path)} (${(error as NodeJS.ErrnoException).code ?? "unread"}).`); }
  }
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

async function unpackVolume(inputs: UnpackGatewayInputs, read: ReadFrame, { kind, image, volume, create, helper, containerId }: Target, stays: GatewayMoveRefusal[], journal: HelperJournal): Promise<void> {
  const { adapter, signal } = inputs;
  if ((await adapter.run(create, "capture", signal)).exitCode !== 0) throw new PackProblem(`Volume ${volume} could not be made.`);
  signal.throwIfAborted();
  const { kind: owner } = await gatewayMoveOwnership(adapter, "volume", volume, containerId);
  if (owner === "unread") throw new PackProblem(`Could not read volume ${volume}.`);
  if (owner !== "ours") throw new PackProblem(`Volume ${volume} is not owned by this move.`);
  const input = new PassThrough();
  const [verb, ...options] = helperArguments(image, volume, "tar", false, true);
  const loading = adapter.stream!([verb!, "--name", helper, "--label", moveLabel(containerId), ...options, "-C", "/v", "--numeric-owner", "-xpf", "-"], input, signal)
    .then(async ({ output, result }) => { output.resume(); return await result; });
  let end: Awaited<ReturnType<typeof readItem>>;
  const failures: string[] = [];
  let exitCode: number | undefined;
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
    exitCode = await loading.then((result) => result.exitCode, (error: Error) => { failures.push(error.name); return undefined; });
  }
  if (exitCode !== 0 || end.received !== end.sha256) throw damaged(`Volume ${volume}`);
  // busybox tar leaves a link with root as its owner.
  for (const line of end.files ?? []) {
    const [type, , owner, ...name] = line.split("|");
    if (type === "symbolic link") await helperOutput(adapter, [...helperArguments(image, volume, "chown", false), "-h", owner!, `/v/${name.join("|")}`], `A link in volume ${volume} could not be restored.`, signal, stays, journal);
  }
  const list = await listVolume(adapter, image, volume, signal, stays, journal);
  if (JSON.stringify(list.files) !== JSON.stringify(end.files)) throw damaged(`A file in volume ${volume}`);
  await checkStores(adapter, kind, image, volume, signal, stays, journal);
  await helperOutput(adapter, [...helperArguments(image, volume, "sync", false), "-f", "/v"], `Volume ${volume} could not be flushed.`, signal, stays, journal);
}

type CooldownFile = MadeFile & Readonly<{ content: string; replacedSum: string | undefined }>;
type UnpackFile = (MadeFile & { name: string }) | CooldownFile;

async function unpackFile(inputs: UnpackGatewayInputs, read: ReadFrame, file: UnpackFile): Promise<void> {
  const { path, sha256: sum } = file;
  const parts: Buffer[] = [];
  if ("name" in file) await readItem(read, inputs.signal, file.name, (bytes) => { parts.push(bytes); });
  const bytes = "content" in file ? Buffer.from(file.content) : Buffer.concat(parts);
  if (sha256(bytes) !== sum) throw damaged(basename(path));
  const windows = inputs.platform === "win32";
  // On Windows this makes the folder itself: one that `mkdir` made would inherit rights, and then be refused.
  if (windows) await (inputs.securePrivateDirectory ?? securePrivateDirectory)(dirname(path));
  else {
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // The connector refuses its key folder in any other mode, and `mkdir` leaves an existing one as it is.
    await chmod(dirname(path), 0o700);
  }
  if ("replacedSum" in file && await fileSum(path) !== file.replacedSum) throw damaged(basename(path));
  await writeConfigFileAtomically(path, bytes.toString("utf8"), {
    replaceExisting: "replacedSum" in file && file.replacedSum !== undefined, flushFolder: true,
  }, windows ? createWindowsConfigWriteOperations() : undefined);
  if (!windows) await chmod(path, 0o600);
  if (await fileSum(path) !== sum) throw damaged(basename(path));
}

async function movedMuseCooldown(inputs: UnpackGatewayInputs, path: string, sourceUntil: number): Promise<CooldownFile> {
  const current = await lstat(path).then(async info => {
    if (!info.isFile()) throw damaged(path);
    return readFile(path, "utf8");
  }, (error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  const destination = current === undefined ? undefined : museLimitsFileSchema.parse(JSON.parse(current));
  const currentSum = current === undefined ? undefined : sha256(current);
  const leftover = currentSum === undefined ? undefined : inputs.leftovers?.files.find(file =>
    file.path === path && (file.sha256 === currentSum || file.previousMoveSha256 === currentSum));
  const previous = leftover === undefined ? current : leftover.previous;
  const until = Math.max(destination?.until ?? 0, sourceUntil, Date.now() + GOOGLE_LIMITS_ASK_AGAIN_MS);
  const content = JSON.stringify({ version: 1, status: "moved", until });
  return { path, sha256: sha256(content), content, replacedSum: currentSum,
    ...(previous === undefined ? {} : { previous }),
    ...(leftover === undefined || currentSum === undefined ? {} : { previousMoveSha256: currentSum }) };
}

type StagePacked = (plans: readonly GatewayMovePlannedContainer[], made: UnpackedGateway) => Promise<void>;

async function readManifest(inputs: UnpackGatewayInputs, read: ReadFrame) {
  const listed = await read(FRAME.manifest);
  const parsed = gatewayPackedManifestSchema.safeParse(parseFrame<unknown>(listed));
  if (!parsed.success) throw new PackProblem("The gateway manifest is invalid.");
  const manifest = parsed.data;
  const manifestSha256 = sha256(listed.bytes);
  if (inputs.leftovers?.complete && inputs.leftovers.manifestSha256 !== undefined && inputs.leftovers.manifestSha256 !== manifestSha256) {
    throw new PackProblem("The old gateway's settings changed since unpacking. Go back to continue.");
  }
  if (manifest.values.codexGatewayImage !== inputs.approvedImageId || (inputs.approvedImageId !== undefined &&
    !manifest.volumes.some(({ kind }, index) => kind === "codex" && manifest.launch?.[index]?.pin === inputs.approvedImageId))) {
    throw new PackProblem("The packed Codex image differs from the approved image.");
  }
  if (inputs.approvedImageId !== undefined) {
    const found = await inputs.adapter.run(["image", "inspect", "--format", "{{.Id}}", inputs.approvedImageId], "capture", inputs.signal);
    if (found.exitCode !== 0 || found.stdout.trim() !== inputs.approvedImageId) throw new PackProblem("The approved codex-lb image is missing.");
  }
  const source = inputs.source ?? destinationSource(manifest, inputs.stateDirectory, inputs.approvedImageId);
  const volumes = targets({ ...inputs, source });
  if (inputs.leftovers?.manifestSha256 !== undefined &&
      inputs.leftovers.volumes.some(saved => !volumes.some(target => target.volume === saved.name && target.containerId === saved.containerId))) {
    throw new PackProblem("The old gateway's volume ownership changed. Go back to continue.");
  }
  if (JSON.stringify(manifest.volumes) !== JSON.stringify(volumes.map(({ volume, kind }) => ({ name: volume, kind })))) {
    throw new PackProblem("The packed data is not this gateway's.");
  }
  const places = new Map(gatewayMoveFiles(inputs).map((file) => [file.name, file.path]));
  const files = manifest.files.map(({ name, sha256: sum }) => ({ name, path: places.get(name) ?? "", sha256: sum }));
  if (files.some((file) => file.path === "") || new Set(files.map(file => file.name)).size !== files.length) {
    throw new PackProblem("The packed data is not this gateway's.");
  }
  const sourceUntil = museCooldownUntilSchema.optional().safeParse(manifest.values.museCooldownUntil);
  if (!sourceUntil.success) throw new PackProblem("Muse cooldown did not arrive as it was.");
  const sourceDeadline = sourceUntil.data ?? 0;
  return { manifest, source, volumes, places, files, sourceDeadline, manifestSha256 };
}

async function checkArchiveEnd(read: ReadFrame, manifestSha256: string): Promise<void> {
  if ((await read(FRAME.end)).bytes.toString() !== manifestSha256) throw damaged("The list of the packed data");
  await read.finish();
}

function unpackedValues({ claudeCa, codexGatewayImage, museCooldownUntil, codexReader }: ReturnType<typeof gatewayPackedManifestSchema.parse>["values"]): GatewayMoveValues {
  return { codexReader, ...(claudeCa === undefined ? {} : { claudeCa }), ...(codexGatewayImage === undefined ? {} : { codexGatewayImage }),
    ...(museCooldownUntil === undefined ? {} : { museCooldownUntil }) };
}

async function resumeStaging({ adapter, signal }: UnpackGatewayInputs, read: ReadFrame,
  { volumes, files, manifestSha256, manifest }: Awaited<ReturnType<typeof readManifest>>, saved: UnpackedGateway,
  plans: readonly GatewayMovePlannedContainer[], stage: StagePacked) {
  if (saved.manifestSha256 !== manifestSha256) throw damaged("The list of the packed data");
  for (const item of [...volumes.map(({ volume }) => volume), ...files.map(({ name }) => name)]) {
    const end = await readItem(read, signal, item, () => undefined);
    if (end.received !== end.sha256 || files.some(file => file.name === item && file.sha256 !== end.sha256)) throw damaged(item);
  }
  await checkArchiveEnd(read, manifestSha256);
  await clearHelpers(adapter, saved);
  await stage(plans, saved);
  return { made: saved, values: unpackedValues(manifest.values) };
}

export async function unpackGateway(inputs: UnpackGatewayInputs, stage?: StagePacked): Promise<Readonly<{ made: UnpackedGateway; values: GatewayMoveValues }>> {
  const { adapter, signal, progress = () => undefined } = inputs;
  if (adapter.stream === undefined) throw new PackProblem("This Docker connection cannot stream.");
  signal.throwIfAborted();
  const read = frameReader(inputs.input);
  // Ends a wait for bytes that may never come.
  const stop = () => inputs.input.destroy();
  signal.addEventListener("abort", stop, { once: true });
  try {
    const parsed = await readManifest(inputs, read);
    const { manifest, source, volumes, places, files, sourceDeadline, manifestSha256 } = parsed;
    const cooldownPath = volumes.some(volume => volume.kind === "gemini") ? museLimitsPath(inputs) : undefined;
    const plans = planContainers(source, inputs.images);
    if (stage !== undefined && inputs.leftovers?.complete === true) {
      return await resumeStaging(inputs, read, parsed, inputs.leftovers, plans, stage).catch((error: unknown) => {
        if (!signal.aborted) throw error;
        throw new PackProblem("Unpacking was stopped.", { cause: error });
      });
    }
    let made: UnpackedGateway = { ...inputs.leftovers ?? { volumes: [], files: [] },
      ...(stage === undefined ? {} : { manifestSha256 }), complete: undefined };
    if (inputs.leftovers?.complete) await inputs.save(made);
    await clearHelpers(adapter, { volumes: [], files: [], probe: made.probe });
    const probeOwner = made.probe?.sourceId ?? volumes[0]!.containerId;
    const journal: HelperJournal = { sourceId: probeOwner, save: async name => {
      const probe = made.probe ?? { name, sourceId: probeOwner };
      await clearHelpers(adapter, { volumes: [], files: [], probe });
      made = { ...made, probe };
      await inputs.save(made);
      return probe.name;
    } };
    const codex = volumes.find((target) => target.kind === "codex");
    // An older codex-lb must never open a newer store.
    if (codex !== undefined && JSON.stringify(await readCodexImage(adapter, codex.image, signal, journal)) !== JSON.stringify(manifest.codex)) {
      throw new PackProblem("This machine's codex-lb image is not the version that wrote the store. Nothing was unpacked.");
    }
    // Every place, also of a file the stream does not bring: the new gateway would use one that stayed.
    await clearTargets(inputs, volumes, [...places.values()]);
    const earlierCooldown = inputs.leftovers?.files.find(file => file.path === cooldownPath);
    made = { ...made, volumes: volumes.map(({ volume, containerId, helper }) => ({ name: volume, containerId, helper })),
      files: [...files.map(({ path, sha256: sum }) => ({ path, sha256: sum })), ...(earlierCooldown === undefined ? [] : [earlierCooldown])] };
    async function* restoredFiles(): AsyncGenerator<UnpackFile> {
      yield* files;
      // The manifest checksum covers the source cooldown. Only publish the destination cooldown once it is verified.
      await checkArchiveEnd(read, manifestSha256);
      signal.throwIfAborted();
      if (cooldownPath === undefined) return;
      const cooldown = await movedMuseCooldown(inputs, cooldownPath, sourceDeadline);
      const { content, replacedSum, ...journal } = cooldown;
      made = { ...made, files: [...made.files.filter(file => file.path !== cooldownPath), journal] };
      await inputs.save(made);
      signal.throwIfAborted();
      yield { ...journal, content, replacedSum };
    }
    await inputs.save(made);
    const stays: GatewayMoveRefusal[] = [];
    let finalizing = false;
    try {
      for (const target of volumes) {
        progress(`Unpacking ${target.volume}`);
        await unpackVolume(inputs, read, target, stays, journal);
      }
      for await (const file of restoredFiles()) await unpackFile(inputs, read, file).catch((cause: unknown) => {
        if (cause instanceof PackProblem) throw cause;
        throw new PackProblem(`Could not write ${basename(file.path)}.`, { cause });
      });
      signal.throwIfAborted();
      finalizing = true;
      await inputs.save({ ...made, complete: true });
      signal.throwIfAborted();
    } catch (failure) {
      const error = signal.aborted ? new PackProblem("Unpacking was stopped.") : failure;
      if (finalizing) await inputs.save(made);
      stays.push(...await removeUnpacked(adapter, made));
      if (stays.length === 0) throw error;
      // A helper's own failure names what stays already.
      const named = (error as Error).message;
      throw withStays(named, stays.filter((stay) => !named.includes(stay.message)), error);
    }
    const complete = { ...made, complete: true } as const;
    await stage?.(plans, complete);
    return { made: complete, values: unpackedValues(manifest.values) };
  } finally {
    signal.removeEventListener("abort", stop);
    // A source that nobody reads would keep the old machine sending.
    inputs.input.destroy();
  }
}
