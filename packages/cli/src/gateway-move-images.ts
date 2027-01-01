import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { CLIPROXY_CURL_IMAGE } from "@cairn/host-service/cliproxy-management";
import { finishMuseImageStages, stageMuseHelperImage } from "./cliproxy-install.ts";
import { CAIRN_CREATED_LABEL } from "./model-gateway-record.ts";
import { failedStep, noteStop, refusal, removeThrowaway, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { moveClock, type GatewayMoveClock } from "./gateway-move-check.ts";
import { dockerText, readGatewayEngine } from "./gateway-move-source.ts";
import type { GatewayMoveContainer, GatewayMoveSource } from "./gateway-move-source-types.ts";
import type { DockerStream, ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { gatewayMoveOwnership, moveLabel } from "./gateway-move-plan.ts";
import { clearGatewayMoveState, readGatewayMoveState, saveGatewayMoveState } from "./gateway-move-state.ts";
import type { GatewayMoveStateLocation } from "./gateway-move-state.ts";
import type { ConfigWriteOperations } from "@cairn/contract/config-writer";
import { withGatewayCheckHelpers } from "./gateway-move-check-helpers.ts";
import { CODEX_LB_CONTAINER_PORT } from "./codex-lb-logins.ts";
import { resolveHostInstallPaths } from "@cairn/contract/install-config";
import { buildPlan } from "./model-gateway-install.ts";

const TRIAL_CEILING_MILLISECONDS = 60_000;
/** An image names its processor as `amd64`, `docker info` as `x86_64`. */
const DOCKER_INFO_ARCHITECTURES = new Map([["amd64", "x86_64"], ["arm64", "aarch64"]]);

/** The old machine's side of a transfer. */
export function exportImage(adapter: ModelGatewayDockerAdapter, imageId: string, signal?: AbortSignal): Promise<DockerStream> {
  if (adapter.stream === undefined) throw new Error("This Docker connection cannot stream.");
  return adapter.stream(["image", "save", imageId], undefined, signal);
}

/** The new machine's side. Returns the ID the image has here, which can differ from the old one. */
async function importImage(adapter: ModelGatewayDockerAdapter, input: Readable, signal: AbortSignal | undefined, reportLoaded: (references: string[]) => void | Promise<void>, approvedImageId?: string): Promise<string> {
  if (adapter.stream === undefined) throw new Error("This Docker connection cannot stream.");
  const loading = await adapter.stream(["image", "load"], input, signal);
  let text = "", interrupted: { error: unknown } | undefined;
  // One load can name several references, and a cut one has named some before it fails.
  try { for await (const chunk of loading.output) text += String(chunk); }
  catch (error) { interrupted = { error }; }
  const loaded = [...text.matchAll(/^Loaded image(?: ID)?: ([a-zA-Z0-9][a-zA-Z0-9_.:/@-]*)\r?$/gmu)].map(match => match[1]!);
  try { await reportLoaded(loaded); }
  catch (error) { throw interrupted === undefined ? error : interrupted.error; }
  if (interrupted !== undefined) throw interrupted.error;
  if (loaded[0] === undefined) throw new Error("Docker did not name the loaded image.");
  const readId = (reference: string) => dockerText(adapter, ["image", "inspect", "--format", "{{.Id}}", reference], "read the loaded image", signal);
  if (approvedImageId === undefined) return readId(loaded[0]);
  for (const reference of loaded) {
    if (await readId(reference) !== approvedImageId) throw new Error("The loaded image does not match the planned image ID.");
  }
  return approvedImageId;
}

export type PrepareImagesInputs = Readonly<{
  source: GatewayMoveSource;
  adapter: ModelGatewayDockerAdapter;
  /** The old machine's image as a stream, over whatever way there is between the machines. */
  readImage: (imageId: string, signal?: AbortSignal) => Promise<Readable>;
  signal?: AbortSignal;
  namePrefix?: string;
  clock?: GatewayMoveClock;
  progress?: (step: string) => void;
}>;

export type PreparedImages = Readonly<{
  refusals: readonly GatewayMoveRefusal[];
  /** Old image ID to the ID on the new machine, for streamed images. */
  images: ReadonlyMap<string, string>;
}>;

export async function stagePreOpenCodexImage(environment: NodeJS.ProcessEnv, adapter: ModelGatewayDockerAdapter,
  imageId: string, input: Readable, signal: AbortSignal, clock = moveClock, site?: ImageMoveSite) {
  const refusal = await withGatewayCheckHelpers(environment, adapter, [], async helpers => {
    const name = `cairn-move-try-${randomUUID()}`;
    const saved = site === undefined ? undefined : await readGatewayMoveState(site);
    const engine = site === undefined ? undefined : await readGatewayEngine(adapter, signal);
    if (saved?.triedImage !== undefined && (saved.triedImage.id !== imageId || saved.triedImage.engine !== engine)) {
      throw new Error("The saved Codex image trial belongs to a different image or Docker engine. Go back to clean up.");
    }
    const before = await listed(adapter, signal);
    const trial = { imageId, wasPresent: before.has(imageId) };
    await helpers.saveTrial(name, trial);
    let owned = trial.wasPresent ? [] : [imageId];
    await importImage(adapter, input, signal, async loaded => {
      if (loaded.length === 0) return;
      owned = [...new Set(loaded)].filter(reference => !before.has(reference));
      await helpers.saveTrial(name, { ...trial, loaded: owned });
    }, imageId);
    const architecture = await dockerText(adapter, ["image", "inspect", "--format", "{{.Architecture}}", imageId], "read the image architecture", signal);
    const problem = await tryImage({ adapter, signal, clock }, { name, port: CODEX_LB_CONTAINER_PORT, mountPath: buildPlan(resolveHostInstallPaths(environment, "").cairnState, undefined, ["codex"])!.codexLb.mountPath, architecture },
      imageId, [], "codex-lb", helpers.sourceId);
    signal.throwIfAborted();
    if (problem === undefined) {
      if (site !== undefined && engine !== undefined) await saveGatewayMoveState(site, { ...saved,
        triedImage: { id: imageId, engine, owned: [...new Set([...(saved?.triedImage?.owned ?? []), ...owned])] } });
      helpers.keepTrialImage();
    }
    return problem === undefined ? undefined : "The hand-built codex-lb image does not run on the destination.";
  });
  signal.throwIfAborted();
  return refusal;
}

type ImageMoveSite = GatewayMoveStateLocation & { operations: ConfigWriteOperations };

export async function removeTriedCodexImage(adapter: ModelGatewayDockerAdapter, saved: Awaited<ReturnType<typeof readGatewayMoveState>>): Promise<void> {
  const image = saved?.triedImage;
  if (image === undefined || image.owned.length === 0) return;
  if (await readGatewayEngine(adapter) !== image.engine) throw new Error("Switch back to the Docker engine used for the Codex image trial.");
  const refusals: GatewayMoveRefusal[] = [];
  for (const reference of [...image.owned.filter(reference => reference !== image.id), ...image.owned.filter(reference => reference === image.id)]) {
    const found = await adapter.run(["image", "inspect", "--format", "{{.Id}}", reference], "capture");
    if (found.exitCode !== 0 && /no such image/iu.test(found.stderr ?? "")) continue;
    if (found.exitCode !== 0) throw new Error("Could not check the saved Codex image.");
    if (found.stdout.trim() === image.id) await removeThrowaway(adapter, ["image", "rm", reference], `image ${reference}`, refusals);
  }
  if (refusals.length > 0) throw new Error(refusals.map(({ message }) => message).join(" "));
}

/** Runs under the prepare probe's install lock. */
export async function recoverOldImageTrial(site: GatewayMoveStateLocation, adapter: ModelGatewayDockerAdapter): Promise<string | undefined> {
  let leftover: string | undefined;
  await readGatewayMoveState(site, async saved => {
    try { await removeTriedCodexImage(adapter, saved); }
    catch (error) {
      leftover = saved.triedImage?.id;
      process.stderr.write(`Could not remove trial image ${leftover}: ${error instanceof Error ? error.name : "unknown error"}.\n`);
    }
    await clearGatewayMoveState({ ...site, move: saved });
  });
  return leftover;
}

export async function cancelCodexImageTrial(site: ImageMoveSite, adapter: ModelGatewayDockerAdapter, imageId: string): Promise<void> {
  await withGatewayCheckHelpers(site.environment, adapter, [], async () => {
    const saved = await readGatewayMoveState(site);
    if (saved?.triedImage === undefined) return;
    if (saved.triedImage.id !== imageId) throw new Error("The saved Codex image differs from the cancelled trial.");
    await removeTriedCodexImage(adapter, saved);
    await clearGatewayMoveState(site);
  }, imageId);
}

/** Brings every image to the new machine. Run it only after the checks passed. */
export async function prepareImages(inputs: PrepareImagesInputs): Promise<PreparedImages> {
  const refusals: GatewayMoveRefusal[] = [];
  const images = new Map<string, string>();
  try {
    for (const container of inputs.source.containers) await prepareImage(inputs, container, images, refusals);
  } catch (error) {
    refusals.push(failedStep("Bringing the images", error, inputs.signal));
  } finally {
    if (inputs.source.containers.some(container => container.kind === "gemini")) await finishMuseImageStages();
  }
  noteStop("Bringing the images", inputs.signal, refusals);
  return { refusals, images };
}

async function prepareImage(inputs: PrepareImagesInputs, container: GatewayMoveContainer, images: Map<string, string>, refusals: GatewayMoveRefusal[]): Promise<void> {
  const { adapter, signal, progress = () => undefined } = inputs;
  const { transfer, image, plan } = container;
  const succeeds = async (argumentsList: readonly string[]) => {
    const result = await adapter.run(argumentsList, "capture", signal);
    signal?.throwIfAborted();
    return result.exitCode === 0;
  };
  if (container.kind === "gemini") {
    stageMuseHelperImage(adapter, progress, signal);
    progress("Pulling the helper image");
    if (!await succeeds(["pull", CLIPROXY_CURL_IMAGE])) refusals.push(refusal("image-pull", "The new machine could not pull the helper image."));
  }
  if (!("pull" in transfer)) {
    progress(`Sending ${plan.name}'s image`);
    await sendImage(inputs, container, images, refusals);
    return;
  }
  progress(`Pulling ${plan.name}'s image`);
  const found = await adapter.run(["image", "inspect", "--format", "{{.Id}}", transfer.pull], "capture", signal);
  const absent = found.exitCode !== 0 && /\bNo such image\b/iu.test(found.stderr ?? "");
  const failed = refusal("image-pull", `The new machine could not pull ${plan.name}'s image.`);
  if (!await succeeds(["pull", transfer.pull])) {
    refusals.push(failed);
    return;
  }
  // An image can be pinned to one processor type, and its pull succeeds on any.
  const architecture = await dockerText(adapter, ["image", "inspect", "--format", "{{.Architecture}}", transfer.pull], "read the pulled image", signal);
  const machine = await machineArchitecture(adapter, signal);
  if (builtFor(architecture) !== machine) {
    refusals.push(cannotRun(plan.name, architecture, machine));
    if (absent) await removeThrowaway(adapter, ["image", "rm", transfer.pull], `image ${transfer.pull}`, refusals);
    return;
  }
  // The installer checks a container's image by the reference it was made from.
  // Docker cannot tag a name that holds a digest; the pull already answers to it.
  if (!image.includes("@") && !await succeeds(["tag", transfer.pull, image])) refusals.push(failed);
}

const machineArchitecture = (adapter: ModelGatewayDockerAdapter, signal: AbortSignal | undefined) =>
  dockerText(adapter, ["info", "--format", "{{.Architecture}}"], "read the processor type", signal);

const builtFor = (architecture: string) => DOCKER_INFO_ARCHITECTURES.get(architecture) ?? architecture;

const cannotRun = (name: string, architecture: string, machine: string) => refusal("image-cannot-run",
  `${name}'s image (${architecture}) does not run on the new machine (${machine}). Build it for ${machine}, run it on this gateway, then retry.`);

const listed = async (adapter: ModelGatewayDockerAdapter, signal: AbortSignal | undefined) =>
  new Set((await dockerText(adapter, ["image", "ls", "--all", "--no-trunc", "--format", "{{.ID}} {{.Repository}}:{{.Tag}}"], "list images", signal)).split(/\s+/u));

async function sendImage(inputs: PrepareImagesInputs, container: GatewayMoveContainer, images: Map<string, string>, refusals: GatewayMoveRefusal[]): Promise<void> {
  const { adapter, signal, progress = () => undefined } = inputs;
  const { plan, imageId } = container;
  const before = await listed(adapter, signal);
  const loaded: string[] = [];
  let kept = false;
  let sent: Readable | undefined;
  try {
    sent = await inputs.readImage(imageId, signal);
    const id = await importImage(adapter, sent, signal, references => { loaded.push(...references); });
    progress(`Starting ${plan.name}'s image once`);
    const problem = await tryImage(inputs, { name: `${inputs.namePrefix ?? "cairn-move"}-try-${randomUUID()}`, architecture: container.architecture,
      mountPath: plan.mountPath, port: container.ports.find(port => port.hostPort === plan.ports[0]?.hostPort)!.containerPort }, id, refusals, plan.name);
    if (problem === undefined) {
      images.set(imageId, id);
      kept = true;
    } else refusals.unshift(problem);
  } catch (error) {
    if (signal?.aborted) throw error;
    refusals.push(refusal("image-transfer", `${plan.name}'s image did not arrive: ${error instanceof Error ? error.message : String(error)}`));
  } finally {
    // A source that nobody reads would keep the old machine sending.
    sent?.destroy();
    // A cut load can leave the image under the ID it had on the old machine, without naming it.
    const brought = kept ? [] : [...new Set([...loaded, imageId])].filter((reference) => !before.has(reference));
    for (const reference of brought) await removeThrowaway(adapter, ["image", "rm", reference], `image ${reference}`, refusals);
  }
}

/** Starts the image on a throwaway volume without a network and waits until its server listens. */
async function tryImage({ adapter, signal, clock = moveClock }: Pick<PrepareImagesInputs, "adapter" | "signal" | "clock">,
  { name, architecture, port, mountPath }: { name: string; architecture: string; port: number; mountPath: string },
  image: string, refusals: GatewayMoveRefusal[], gatewayName: string, owner?: string): Promise<GatewayMoveRefusal | undefined> {
  const listening = `:${port.toString(16).toUpperCase().padStart(4, "0")} `;
  const cannot = async (): Promise<GatewayMoveRefusal> => {
    signal?.throwIfAborted();
    const machine = await machineArchitecture(adapter, signal);
    return builtFor(architecture) === machine ? refusal("image-cannot-run", `The ${gatewayName} image did not start on the new machine.`)
      : cannotRun(gatewayName, architecture, machine);
  };
  const label = owner === undefined ? CAIRN_CREATED_LABEL : moveLabel(owner);
  try {
    if (owner !== undefined && builtFor(architecture) !== await machineArchitecture(adapter, signal)) return await cannot();
    signal?.throwIfAborted();
    await dockerText(adapter, ["volume", "create", "--label", label, name], "make a throwaway volume", signal);
    if (owner !== undefined && (await gatewayMoveOwnership(adapter, "volume", name, owner)).kind !== "ours") {
      throw new Error("The Codex trial volume is not owned by this trial.");
    }
    const args = ["run", "--detach", "--name", name, "--label", label, "--network", "none", "--log-driver", "none",
      "--volume", `${name}:${mountPath}`, image];
    const started = await adapter.run(args, "capture", signal);
    if (started.exitCode !== 0) return await cannot();
    const end = clock.now() + TRIAL_CEILING_MILLISECONDS;
    do {
      signal?.throwIfAborted();
      if (await dockerText(adapter, ["container", "inspect", "--format", "{{.State.Running}}", name], "read the trial container", signal) !== "true") return await cannot();
      const sockets = await adapter.run(["exec", name, "cat", "/proc/net/tcp", "/proc/net/tcp6"], "capture", signal);
      // State 0A is a listening socket.
      if (sockets.stdout.split("\n").some((line) => line.includes(listening) && line.trim().split(/\s+/u)[3] === "0A")) return undefined;
      await clock.wait(500);
    } while (clock.now() < end);
    return await cannot();
  } finally {
    if (owner === undefined) {
      await removeThrowaway(adapter, ["rm", "--force", name], `container ${name}`, refusals);
      await removeThrowaway(adapter, ["volume", "rm", name], `volume ${name}`, refusals);
    }
  }
}
