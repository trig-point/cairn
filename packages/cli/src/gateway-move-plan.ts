import { inspect } from "node:util";
import { removeThrowaway, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { CAIRN_CREATED_LABEL } from "./model-gateway-record.ts";
import type { ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { createContainerArguments } from "./model-gateway-install.ts";
import { GATEWAY_MOVE_LABEL } from "./model-gateway-record.ts";
import type { GatewayMoveContainer, GatewayMoveSource } from "./gateway-move-source.ts";

/** Marks what this move makes: its value is the ID of the container being moved. */
export const moveLabel = (containerId: string) => `${GATEWAY_MOVE_LABEL}=${containerId}`;

export type GatewayMoveOwnership = "ours" | "not-ours" | "missing" | "unread";

/** Read through `runCleanup`, so it still answers after a stop. */
export async function gatewayMoveOwnership(adapter: ModelGatewayDockerAdapter, kind: "container" | "volume", name: string, containerId: string): Promise<GatewayMoveOwnership> {
  const labels = kind === "container" ? ".Config.Labels" : ".Labels";
  try {
    const result = await (adapter.runCleanup ?? adapter.run)([kind, "inspect", "--format", `{{index ${labels} "${GATEWAY_MOVE_LABEL}"}}`, name], "capture");
    if (result.exitCode === 0) return result.stdout.trim() === containerId ? "ours" : "not-ours";
    return /\bno such (?:container|volume|object)\b/iu.test(result.stderr ?? "") ? "missing" : "unread";
  } catch (error) {
    // A call that failed told nothing. Its words can name files, so none are passed on.
    if (!(error instanceof Error)) throw error;
    return "unread";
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
  sourceId: string;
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
    sourceId: container.id,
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

type StagedContainer = Readonly<{ name: string; sourceId: string; createdId?: string | undefined }>;

export async function stageGatewayContainers(adapter: ModelGatewayDockerAdapter, plans: readonly GatewayMovePlannedContainer[],
  saved: readonly StagedContainer[], save: (containers: readonly StagedContainer[]) => Promise<void>): Promise<readonly StagedContainer[]> {
  if (saved.some(entry => !plans.some(plan => plan.name === entry.name && plan.sourceId === entry.sourceId))) {
    throw new Error("The saved gateway container plan changed.");
  }
  const owners = await Promise.all(plans.map(plan => gatewayMoveOwnership(adapter, "container", plan.name, plan.sourceId)));
  for (const [index, plan] of plans.entries()) {
    const existing = saved.find(entry => entry.name === plan.name);
    const owner = owners[index];
    if (owner === "missing" && existing?.createdId === undefined || owner === "ours" && existing !== undefined) continue;
    throw new Error(`Could not establish ownership of container ${plan.name}.`);
  }
  let containers = plans.map(({ name, sourceId }) => saved.find(entry => entry.name === name) ?? { name, sourceId });
  await save(containers);
  for (const [index, plan] of plans.entries()) {
    const existing = saved.find(entry => entry.name === plan.name);
    const result = owners[index] === "ours"
      ? await adapter.run(["container", "inspect", "--format", "{{.Id}}|{{.State.Status}}|{{.HostConfig.RestartPolicy.Name}}", plan.name], "capture")
      : await adapter.run(plan.createArguments.entries(), "capture");
    const [createdId = "", status, restart] = result.stdout.trim().split("|");
    if (owners[index] === "ours" && (!(status === "created" || status === "exited") || restart !== "no")) {
      throw new Error(`Container ${plan.name} is not staged stopped with restart disabled.`);
    }
    if (result.exitCode !== 0 || !/^[0-9a-f]{64}$/u.test(createdId) || (existing?.createdId !== undefined && existing.createdId !== createdId)) {
      throw new Error(`Could not establish ownership of container ${plan.name}.`);
    }
    containers = containers.map(entry => entry.name === plan.name ? { ...entry, createdId } : entry);
    await save(containers);
  }
  return containers;
}

export async function removeOwnedContainer(adapter: ModelGatewayDockerAdapter, name: string, ownerId: string, stays: GatewayMoveRefusal[],
  force = false): Promise<void> {
  const owner = await gatewayMoveOwnership(adapter, "container", name, ownerId);
  if (owner === "unread") stays.push({ code: "cleanup-failed", message: `Could not read container ${name}.` });
  if (owner === "ours") await removeThrowaway(adapter, ["rm", ...force ? ["--force"] : [], name], `container ${name}`, stays);
}
