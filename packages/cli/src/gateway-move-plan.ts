import { inspect } from "node:util";
import { CAIRN_CREATED_LABEL } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { createContainerArguments } from "./model-gateway-install.ts";
import { GATEWAY_MOVE_LABEL } from "./model-gateway-record.ts";
import type { GatewayMoveContainer, GatewayMoveSource } from "./gateway-move-source.ts";

/** Marks what this move makes: its value is the ID of the container being moved. */
const moveLabel = (containerId: string) => `${GATEWAY_MOVE_LABEL}=${containerId}`;

export type GatewayMoveOwnership = "ours" | "not-ours" | "unread";

/** Read through `runCleanup`, so it still answers after a stop. A thing that is not there is not ours. */
export async function gatewayMoveOwnership(adapter: ModelGatewayDockerAdapter, kind: "container" | "volume", name: string, containerId: string): Promise<GatewayMoveOwnership> {
  const labels = kind === "container" ? ".Config.Labels" : ".Labels";
  try {
    const result = await (adapter.runCleanup ?? adapter.run)([kind, "inspect", "--format", `{{index ${labels} "${GATEWAY_MOVE_LABEL}"}}`, name], "capture");
    if (result.exitCode === 0) return result.stdout.trim() === containerId ? "ours" : "not-ours";
    return /\bno such (?:container|volume|object)\b/iu.test(result.stderr ?? "") ? "not-ours" : "unread";
  } catch (error) {
    // A call that failed told nothing. Its words can name files, so none are passed on.
    return error instanceof Error ? "unread" : Promise.reject(error);
  }
}

/** Whether this move made the container or volume. Only such a thing is a leftover that may be removed. */
export async function gatewayMoveOwns(adapter: ModelGatewayDockerAdapter, kind: "container" | "volume", name: string, containerId: string): Promise<boolean> {
  return await gatewayMoveOwnership(adapter, kind, name, containerId) === "ours";
}

/** `docker` arguments with environment values. JSON and `inspect` show names only; `entries` is the one way to the values. */
class PrivateArguments {
  readonly #entries: readonly string[];
  constructor(entries: readonly string[]) { this.#entries = entries; }
  entries(): string[] { return [...this.#entries]; }
  toJSON(): string[] {
    return this.#entries.map((argument, index) => this.#entries[index - 1] === "--env" ? `${argument.slice(0, argument.indexOf("="))}=[redacted]` : argument);
  }
  [inspect.custom](): string[] { return this.toJSON(); }
}

export type GatewayMovePlannedContainer = Readonly<{
  name: string;
  /** Makes the container's volume, marked as this move's. */
  volumeArguments: readonly string[];
  /** Makes the container stopped. */
  createArguments: PrivateArguments;
  /** Set once the move is past its point of no return. */
  restartPolicy: string;
}>;

/** `images` maps an old image ID to the one the new machine has; a streamed image can get another ID. */
export function planContainers(source: GatewayMoveSource, images: ReadonlyMap<string, string> = new Map()): GatewayMovePlannedContainer[] {
  return source.containers.map((container) => ({
    name: container.plan.name,
    volumeArguments: ["volume", "create", "--label", CAIRN_CREATED_LABEL, "--label", moveLabel(container.id), container.plan.volume],
    createArguments: new PrivateArguments(createArguments(container, "stream" in container.transfer ? images.get(container.imageId) ?? container.imageId : container.image)),
    restartPolicy: container.restartPolicy,
  }));
}

function createArguments(container: GatewayMoveContainer, image: string): string[] {
  // The installer owns each kind's flags; only what the old container chose differs.
  const [verb, ...rest] = createContainerArguments({
    ...container.plan, image, ports: container.ports, command: container.command ?? [], restartPolicy: "no",
    environment: Object.fromEntries(container.environment.entries()),
    ...(container.entrypoint === undefined ? {} : { entrypoint: container.entrypoint }),
  }, false);
  return ["create", ...(verb === "run" ? rest.slice(1) : rest)].toSpliced(1, 0, "--label", moveLabel(container.id),
    ...(container.stopTimeout === undefined ? [] : ["--stop-timeout", String(container.stopTimeout)]));
}
