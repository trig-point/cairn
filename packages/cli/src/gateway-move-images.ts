import { randomUUID } from "node:crypto";
import type { Readable } from "node:stream";
import { CLIPROXY_CURL_IMAGE } from "@cairn/host-service/cliproxy-management";
import { CAIRN_CREATED_LABEL } from "./model-gateway-record.ts";
import { removeThrowaway } from "./gateway-move-cleanup.ts";
import { moveClock, type GatewayMoveClock } from "./gateway-move-check.ts";
import { dockerText, refusal, type GatewayMoveContainer, type GatewayMoveRefusal, type GatewayMoveSource } from "./gateway-move-source.ts";
import type { DockerStream, ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";

const TRIAL_CEILING_MILLISECONDS = 60_000;
/** An image names its processor as `amd64`, `docker info` as `x86_64`. */
const DOCKER_INFO_ARCHITECTURES = new Map([["amd64", "x86_64"], ["arm64", "aarch64"]]);

/** The old machine's side of a transfer. */
export function exportImage(adapter: ModelGatewayDockerAdapter, imageId: string, signal?: AbortSignal): Promise<DockerStream> {
  if (adapter.stream === undefined) throw new Error("This Docker connection cannot stream.");
  return adapter.stream(["image", "save", imageId], undefined, signal);
}

/** The new machine's side. Returns the ID the image has here, which can differ from the old one. */
async function importImage(adapter: ModelGatewayDockerAdapter, input: Readable, signal: AbortSignal | undefined, onLoaded: (reference: string) => void): Promise<string> {
  if (adapter.stream === undefined) throw new Error("This Docker connection cannot stream.");
  const loading = await adapter.stream(["image", "load"], input, signal);
  let text = "";
  for await (const chunk of loading.output) text += String(chunk);
  const loaded = /Loaded image(?: ID)?: (\S+)/u.exec(text)?.[1];
  if (loaded === undefined) throw new Error("Docker did not name the loaded image.");
  onLoaded(loaded);
  return dockerText(adapter, ["image", "inspect", "--format", "{{.Id}}", loaded], "read the loaded image");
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

/** Brings every image to the new machine. Run it only after the checks passed. */
export async function prepareImages(inputs: PrepareImagesInputs): Promise<PreparedImages> {
  const { source, adapter, signal, progress = () => undefined } = inputs;
  const refusals: GatewayMoveRefusal[] = [];
  const images = new Map<string, string>();
  for (const container of source.containers) {
    const { transfer, image, plan } = container;
    if (container.kind === "gemini") {
      progress("Pulling the helper image");
      if ((await adapter.run(["pull", CLIPROXY_CURL_IMAGE], "capture", signal)).exitCode !== 0) refusals.push(refusal("image-pull", "The new machine could not pull the helper image."));
    }
    if ("pull" in transfer) {
      progress(`Pulling ${plan.name}'s image`);
      const pulled = await adapter.run(["pull", transfer.pull], "capture", signal);
      // The installer checks a container's image by the reference it was made from.
      // Docker cannot tag a name that holds a digest; the pull already answers to it.
      if (pulled.exitCode !== 0 || !image.includes("@") && (await adapter.run(["tag", transfer.pull, image], "capture")).exitCode !== 0) {
        refusals.push(refusal("image-pull", `The new machine could not pull ${plan.name}'s image.`));
      }
      continue;
    }
    progress(`Sending ${plan.name}'s image`);
    await sendImage(inputs, container, images, refusals);
  }
  return { refusals, images };
}

async function sendImage(inputs: PrepareImagesInputs, container: GatewayMoveContainer, images: Map<string, string>, refusals: GatewayMoveRefusal[]): Promise<void> {
  const { adapter, signal, progress = () => undefined } = inputs;
  const { plan, imageId } = container;
  let before: readonly string[] | undefined;
  let loaded: string | undefined;
  try {
    before = (await dockerText(adapter, ["image", "ls", "--all", "--quiet", "--no-trunc"], "list images")).split("\n");
    loaded = await importImage(adapter, await inputs.readImage(imageId, signal), signal, (reference) => { loaded = reference; });
    progress(`Starting ${plan.name}'s image once`);
    const problem = await tryImage(inputs, container, loaded, refusals);
    if (problem === undefined) {
      images.set(imageId, loaded);
      return;
    }
    refusals.unshift(problem);
  } catch (error) {
    refusals.push(refusal("image-transfer", `${plan.name}'s image did not arrive: ${error instanceof Error ? error.message : String(error)}`));
  }
  if (before === undefined) return;
  // A cut load can leave the image under the ID it had on the old machine.
  const arrived = loaded ?? imageId;
  if (!before.includes(arrived)) await removeThrowaway(adapter, ["image", "rm", arrived], `image ${arrived}`, refusals);
}

/** Starts the image on a throwaway volume without a network and waits until its server listens. */
async function tryImage({ adapter, signal, namePrefix = "cairn-move", clock = moveClock }: PrepareImagesInputs, container: GatewayMoveContainer,
  image: string, refusals: GatewayMoveRefusal[]): Promise<GatewayMoveRefusal | undefined> {
  const name = `${namePrefix}-try-${randomUUID()}`;
  const { plan } = container;
  const listening = `:${container.ports.find((port) => port.hostPort === plan.ports[0]?.hostPort)!.containerPort.toString(16).toUpperCase().padStart(4, "0")} `;
  const cannot = async (): Promise<GatewayMoveRefusal> => {
    const machine = await dockerText(adapter, ["info", "--format", "{{.Architecture}}"], "read the processor type");
    const built = DOCKER_INFO_ARCHITECTURES.get(container.architecture) ?? container.architecture;
    return refusal("image-cannot-run", built === machine ? `${plan.name}'s image did not start on the new machine.`
      : `${plan.name}'s image (${container.architecture}) does not run on the new machine (${machine}). Build it for ${machine}, run it on this gateway, then retry.`);
  };
  try {
    await dockerText(adapter, ["volume", "create", "--label", CAIRN_CREATED_LABEL, name], "make a throwaway volume");
    const started = await adapter.run(["run", "--detach", "--name", name, "--label", CAIRN_CREATED_LABEL, "--network", "none",
      ...container.environment.entries().flatMap(([key, value]) => ["--env", `${key}=${value}`]),
      "--volume", `${name}:${plan.mountPath}`, ...(container.entrypoint === undefined ? [] : ["--entrypoint", container.entrypoint]),
      image, ...(container.command ?? [])], "capture", signal);
    if (started.exitCode !== 0) return await cannot();
    const end = clock.now() + TRIAL_CEILING_MILLISECONDS;
    do {
      signal?.throwIfAborted();
      if (await dockerText(adapter, ["container", "inspect", "--format", "{{.State.Running}}", name], "read the trial container") !== "true") return await cannot();
      const sockets = await adapter.run(["exec", name, "cat", "/proc/net/tcp", "/proc/net/tcp6"], "capture", signal);
      // State 0A is a listening socket.
      if (sockets.stdout.split("\n").some((line) => line.includes(listening) && line.trim().split(/\s+/u)[3] === "0A")) return undefined;
      await clock.wait(500);
    } while (clock.now() < end);
    return await cannot();
  } finally {
    await removeThrowaway(adapter, ["rm", "--force", name], `container ${name}`, refusals);
    await removeThrowaway(adapter, ["volume", "rm", name], `volume ${name}`, refusals);
  }
}
