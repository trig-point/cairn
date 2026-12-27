/** Packs a stopped gateway into one stream. The old machine's data is only read. */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Readable } from "node:stream";
import type { CairnConfigInput, ModelBalancerId } from "@cairn/contract/config";
import { gatewayMoveSourceFiles, type GatewayMoveFileName, type GatewayMoveValues } from "./gateway-move-items.ts";
import type { GatewayMoveContainer } from "./gateway-move-source.ts";
import { dataFrames, FRAME, frame, jsonFrame, PackProblem } from "./gateway-move-stream.ts";
import { checkGatewayCertificate, checkStores, helperArguments, helperOutput, listVolume, readCodexStore, type CodexStore } from "./gateway-move-volume.ts";
import { readStillStopped, type HeldGateway } from "./model-gateway-move-stop.ts";
import type { StopRun } from "./model-gateway-stop.ts";

export type PackedVolume = Readonly<{ name: string; kind: ModelBalancerId }>;
export type PackedManifest = Readonly<{
  volumes: readonly PackedVolume[];
  files: readonly GatewayMoveFileName[];
  values: GatewayMoveValues;
  codex?: CodexStore;
}>;

export type PackGatewayInputs = Readonly<{
  run: StopRun;
  /** The clean list the stop returned. */
  held: readonly HeldGateway[];
  containers: readonly GatewayMoveContainer[];
  stateDirectory: string;
  connectorStateRoot: string;
  connector: CairnConfigInput["connector"];
  claudeCaPath: string;
  signal: AbortSignal;
  progress?: (step: string) => void;
}>;

export const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");

async function needStopped({ run, held, containers, signal }: PackGatewayInputs): Promise<void> {
  const { gone } = await readStillStopped(run, held, "Nothing was packed.");
  if (gone.length > 0) throw new PackProblem(`${gone.join(", ")} is gone. Nothing was packed.`);
  for (const { plan } of containers) {
    if (!held.some((entry) => entry.volume === plan.volume)) throw new PackProblem(`${plan.name} was not stopped. Nothing was packed.`);
    const running = await helperOutput(run.adapter, ["container", "ls", "--quiet", "--filter", `volume=${plan.volume}`, "--filter", "status=running"], "Docker could not be read.", signal);
    if (running.trim() !== "") throw new PackProblem(`A running container uses volume ${plan.volume}. Nothing was packed.`);
  }
}

async function readFiles(inputs: PackGatewayInputs): Promise<readonly Readonly<{ name: GatewayMoveFileName; bytes: Buffer }>[]> {
  const found: Readonly<{ name: GatewayMoveFileName; bytes: Buffer }>[] = [];
  for (const { name, path, required } of gatewayMoveSourceFiles(inputs, inputs.connector)) {
    try { found.push({ name, bytes: await readFile(path) }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new PackProblem(`${path} cannot be read.`);
      if (required) throw new PackProblem(`Your config names ${path}, which is not there.`);
    }
  }
  return found;
}

async function readValues({ containers, connector, claudeCaPath }: PackGatewayInputs): Promise<GatewayMoveValues> {
  const claude = containers.some((container) => container.kind === "claude");
  const claudeCa = claude ? await readFile(claudeCaPath, "utf8").catch(() => { throw new PackProblem("TeamClaude's exported certificate is missing."); }) : undefined;
  const port = connector?.modelGateway?.mode === "gateway" ? connector.modelGateway.codex?.port : undefined;
  const image = connector?.codexGatewayImage;
  return { codexReader: port !== undefined && connector?.providerUsage?.codex?.port === port,
    ...claudeCa === undefined ? {} : { claudeCa }, ...image === undefined ? {} : { codexGatewayImage: image } };
}

/**
 * What can be told up front refuses here, before the first byte. A volume's listing and stores are read as it is packed,
 * and any later failure errors the stream without its end mark.
 */
export async function packGateway(inputs: PackGatewayInputs): Promise<Readable> {
  const { run: { adapter }, containers, signal } = inputs;
  if (adapter.stream === undefined) throw new PackProblem("This Docker connection cannot stream.");
  await needStopped(inputs);
  const files = await readFiles(inputs);
  const values = await readValues(inputs);
  for (const { kind, imageId, plan } of containers) {
    const problem = kind === "claude" ? await checkGatewayCertificate(adapter, imageId, plan.volume, signal) : undefined;
    if (problem !== undefined) throw new PackProblem(problem);
  }
  const codex = containers.find((container) => container.kind === "codex");
  const manifest: PackedManifest = {
    volumes: containers.map(({ kind, plan }) => ({ name: plan.volume, kind })), files: files.map((file) => file.name), values,
    ...codex === undefined ? {} : { codex: await readCodexStore(adapter, codex.imageId, codex.plan.volume, signal) },
  };
  return Readable.from(packed(inputs, manifest, files), { objectMode: false });
}

async function* packed(inputs: PackGatewayInputs, manifest: PackedManifest, files: Awaited<ReturnType<typeof readFiles>>): AsyncGenerator<Buffer> {
  const { run: { adapter }, containers, signal, progress = () => undefined } = inputs;
  yield* jsonFrame(FRAME.manifest, manifest);
  for (const { kind, imageId, plan } of containers) {
    progress(`Packing ${plan.volume}`);
    const list = await listVolume(adapter, imageId, plan.volume, signal);
    for (const socket of list.sockets) progress(`Not sent: socket ${socket} in ${plan.volume}`);
    await checkStores(adapter, kind, imageId, plan.volume, signal);
    yield* jsonFrame(FRAME.item, { volume: plan.volume });
    const { output, result } = await adapter.stream!([...helperArguments(imageId, plan.volume, "tar", true), "-C", "/v", "--numeric-owner", "-cf", "-", "."], undefined, signal);
    const hash = createHash("sha256");
    try {
      for await (const chunk of output) {
        hash.update(chunk as Buffer);
        yield* dataFrames(chunk as Buffer);
      }
    } finally { output.destroy(); }
    if ((await result).exitCode !== 0) throw new PackProblem(`Volume ${plan.volume} could not be packed.`);
    yield* jsonFrame(FRAME.itemEnd, { sha256: hash.digest("hex"), files: list.files });
  }
  for (const { name, bytes } of files) {
    yield* jsonFrame(FRAME.item, { file: name });
    yield* dataFrames(bytes);
    yield* jsonFrame(FRAME.itemEnd, { sha256: sha256(bytes) });
  }
  // A gateway that ran in between may have changed what was already sent.
  await needStopped(inputs);
  yield* frame(FRAME.end, Buffer.alloc(0));
}
