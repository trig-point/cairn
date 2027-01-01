/** Packs a stopped gateway into one stream. The old machine's data is only read. */
import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import type { CairnConfigInput, ModelBalancerId } from "@cairn/contract/config";
import { museLimitsFileSchema } from "@cairn/contract/fleet";
import { gatewayPackedManifestSchema } from "@cairn/contract/gateway-move-state";
import { gatewayMoveSourceFiles, museLimitsPath, type GatewayMoveFileName, type GatewayMoveValues } from "./gateway-move-items.ts";
import type { GatewayMoveContainer } from "./gateway-move-source-types.ts";
import { dataFrames, FRAME, frame, jsonFrame, PackProblem } from "./gateway-move-stream.ts";
import { checkGatewayCertificate, checkStores, helperArguments, helperOutput, listVolume, namedHelperArguments, readCodexStore, type CodexStore, type HelperJournal } from "./gateway-move-volume.ts";
import { readStillStopped, type HeldGateway } from "./model-gateway-move-stop.ts";
import type { StopRun } from "./model-gateway-stop.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

type PackedVolume = Readonly<{ name: string; kind: ModelBalancerId }>;
type PackedFile = Readonly<{ name: GatewayMoveFileName; sha256: string }>;
type PackedManifest = Readonly<{
  volumes: readonly PackedVolume[];
  files: readonly PackedFile[];
  values: GatewayMoveValues;
  codex?: CodexStore;
  launch?: NonNullable<ReturnType<typeof gatewayPackedManifestSchema.parse>["launch"]>;
}>;

export type PackGatewayInputs = Readonly<{
  run: StopRun;
  /** The clean list the stop returned. */
  held: readonly HeldGateway[];
  containers: readonly Omit<GatewayMoveContainer, "volumeBytes">[];
  stateDirectory: string;
  connectorStateRoot: string;
  connector: CairnConfigInput["connector"];
  claudeCaPath: string;
  signal: AbortSignal;
  progress?: (step: string) => void;
  volumeAdapter?: ModelGatewayDockerAdapter;
  journal?: (sourceId: string) => HelperJournal;
  confirmOpen?: () => Promise<unknown>;
  includeLaunch?: true;
  approvedImageId?: string | undefined;
}>;

export const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

export async function confirmGatewayPackStop({ run, held, signal }: Pick<PackGatewayInputs, "run" | "held" | "signal">): Promise<void> {
  signal.throwIfAborted();
  const { gone } = await readStillStopped(run, held, "Nothing was packed.");
  if (gone.length > 0) throw new PackProblem(`${gone.join(", ")} is gone. Nothing was packed.`);
  for (const volume of new Set(held.map(entry => entry.volume))) {
    const running = await helperOutput(run.adapter, ["container", "ls", "--quiet", "--filter", `volume=${volume}`, "--filter", "status=running"], "Docker could not be read.", signal);
    if (running.trim() !== "") throw new PackProblem(`A running container uses volume ${volume}. Nothing was packed.`);
  }
}

async function readFiles(inputs: PackGatewayInputs): Promise<readonly Readonly<{ name: GatewayMoveFileName; bytes: Buffer }>[]> {
  const found: Readonly<{ name: GatewayMoveFileName; bytes: Buffer }>[] = [];
  for (const { name, path, required } of gatewayMoveSourceFiles(inputs, inputs.connector)) {
    try { found.push({ name, bytes: await readFile(path) }); }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT") throw new PackProblem(`The gateway file ${name} cannot be read.`, { cause: code });
      if (required) throw new PackProblem(`Your config names a ${name} file, which is not there.`);
    }
  }
  return found;
}

const fileSums = (files: Awaited<ReturnType<typeof readFiles>>): readonly PackedFile[] => files.map(({ name, bytes }) => ({ name, sha256: sha256(bytes) }));

async function readMuseCooldown(inputs: PackGatewayInputs): Promise<number | undefined> {
  if (!inputs.containers.some(container => container.kind === "gemini")) return undefined;
  const path = museLimitsPath(inputs);
  try {
    const text = await readFile(path, "utf8");
    return museLimitsFileSchema.parse(JSON.parse(text)).until;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw new PackProblem(`Muse cooldown could not be read: ${path}.`, { cause: error instanceof Error ? error.name : "unknown" });
  }
}

async function readValues({ containers, connector, claudeCaPath, approvedImageId }: PackGatewayInputs): Promise<GatewayMoveValues> {
  const claude = containers.some((container) => container.kind === "claude");
  const claudeCa = claude ? await readFile(claudeCaPath, "utf8").catch((error: NodeJS.ErrnoException) => { throw new PackProblem("TeamClaude's exported certificate is missing.", { cause: error.code }); }) : undefined;
  const port = connector?.modelGateway?.mode === "gateway" ? connector.modelGateway.codex?.port : undefined;
  return { codexReader: port !== undefined && connector?.providerUsage?.codex?.port === port,
    ...claudeCa === undefined ? {} : { claudeCa }, ...approvedImageId === undefined ? {} : { codexGatewayImage: approvedImageId } };
}

/**
 * What can be told up front refuses here, before the first byte. A volume's listing and stores are read as it is packed,
 * and any later failure errors the stream without its end mark.
 */
export async function packGateway(inputs: PackGatewayInputs): Promise<Readable> {
  const { volumeAdapter: adapter = inputs.run.adapter, containers, signal, journal } = inputs;
  if (adapter.stream === undefined) throw new PackProblem("This Docker connection cannot stream.");
  for (const { id, plan } of containers) {
    if (!inputs.held.some(entry => entry.id === id && entry.volume === plan.volume)) throw new PackProblem(`${plan.name} was not stopped. Nothing was packed.`);
  }
  const codex = containers.find(container => container.kind === "codex");
  if (inputs.approvedImageId !== undefined && (codex?.imageId !== inputs.approvedImageId || !("stream" in codex.transfer))) {
    throw new PackProblem("codex-lb no longer runs the approved image.");
  }
  await confirmGatewayPackStop(inputs);
  const files = await readFiles(inputs);
  const museCooldownUntil = await readMuseCooldown(inputs);
  const values = { ...await readValues(inputs), ...(museCooldownUntil === undefined ? {} : { museCooldownUntil }) };
  for (const { kind, imageId, id, plan } of containers) {
    const problem = kind === "claude" ? await checkGatewayCertificate(adapter, imageId, plan.volume, signal, journal?.(id)) : undefined;
    if (problem !== undefined) throw new PackProblem(problem);
  }
  const launch = inputs.includeLaunch === true ? containers.map(({ id, plan, imageId, transfer, ports, environment, command, entrypoint, stopTimeout }) => {
    if (!("pull" in transfer) && imageId !== inputs.approvedImageId) throw new PackProblem(`${plan.name} runs a custom image. Packing requires an approved gateway image.`);
    return { id, pin: "pull" in transfer ? transfer.pull : imageId, ports: [...ports], environment: environment.entries().map(([key, value]): [string, string] => [key, value]),
      ...(command === undefined ? {} : { command: [...command] }), ...(entrypoint === undefined ? {} : { entrypoint }),
      ...(stopTimeout === undefined ? {} : { stopTimeout }) };
  }) : undefined;
  const manifest: PackedManifest = {
    volumes: containers.map(({ kind, plan }) => ({ name: plan.volume, kind })), files: fileSums(files), values,
    ...codex === undefined ? {} : { codex: await readCodexStore(adapter, codex.imageId, codex.plan.volume, signal, journal?.(codex.id)) },
    ...launch === undefined ? {} : { launch },
  };
  if (!gatewayPackedManifestSchema.safeParse(manifest).success) throw new PackProblem("The gateway manifest is invalid.");
  return Readable.from(packed(inputs, manifest, files), { objectMode: false, signal });
}

async function* packed(inputs: PackGatewayInputs, manifest: PackedManifest, files: Awaited<ReturnType<typeof readFiles>>): AsyncGenerator<Buffer> {
  const { volumeAdapter: adapter = inputs.run.adapter, containers, signal, journal, progress = () => undefined } = inputs;
  const listed = Buffer.from(JSON.stringify(manifest));
  signal.throwIfAborted();
  yield* frame(FRAME.manifest, listed);
  for (const { kind, imageId, id, plan } of containers) {
    progress(`Packing ${plan.volume}`);
    const helper = journal?.(id);
    const list = await listVolume(adapter, imageId, plan.volume, signal, undefined, helper);
    if (list.sockets.length > 0) progress(`Skipped ${list.sockets.length} sockets in ${plan.volume}.`);
    await checkStores(adapter, kind, imageId, plan.volume, signal, undefined, helper);
    yield* jsonFrame(FRAME.item, { volume: plan.volume });
    const args = [...helperArguments(imageId, plan.volume, "tar", true), "-C", "/v", "--numeric-owner", "-cf", "-", "."];
    const named = helper === undefined ? args : await namedHelperArguments(`cairn-move-helper-${randomUUID()}`, args, helper);
    signal.throwIfAborted();
    const { output, result } = await adapter.stream!(named, undefined, signal);
    const hash = createHash("sha256");
    let cutBy: string | undefined;
    try {
      for await (const chunk of output) {
        signal.throwIfAborted();
        hash.update(chunk as Buffer);
        yield* dataFrames(chunk as Buffer);
      }
    } catch (error) {
      // tar's words can hold file names made of accounts, so only the kind of error goes along.
      cutBy = (error as Error).name;
    } finally {
      output.destroy();
      await result;
    }
    const { exitCode } = await result;
    if (cutBy !== undefined || exitCode !== 0) throw new PackProblem(`Volume ${plan.volume} could not be packed (exit code ${exitCode}).`, { cause: cutBy });
    yield* jsonFrame(FRAME.itemEnd, { sha256: hash.digest("hex"), files: list.files });
  }
  for (const { name, bytes } of files) {
    yield* jsonFrame(FRAME.item, { file: name });
    yield* dataFrames(bytes);
    yield* jsonFrame(FRAME.itemEnd, { sha256: sha256(bytes) });
  }
  // A gateway running in between may have changed what was already sent, and the connector may have changed a file.
  await inputs.confirmOpen?.();
  if (JSON.stringify(fileSums(await readFiles(inputs))) !== JSON.stringify(manifest.files)) throw new PackProblem("A gateway file changed while it was packed.");
  if (await readMuseCooldown(inputs) !== manifest.values.museCooldownUntil) throw new PackProblem("Muse cooldown changed while it was packed.");
  await confirmGatewayPackStop(inputs);
  signal.throwIfAborted();
  yield* frame(FRAME.end, Buffer.from(sha256(listed)));
}
