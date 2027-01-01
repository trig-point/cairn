import type { GatewayMoveState } from "@cairn/contract/gateway-move-state";
import { inspect } from "node:util";
import { removeThrowaway, type GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import { CAIRN_CREATED_LABEL, GATEWAY_MOVE_LABEL } from "./model-gateway-record.ts";
import type { DockerArgumentPrivacy, ModelGatewayDockerAdapter } from "./model-gateway-runtime.ts";
import { createContainerArguments } from "./model-gateway-install.ts";
import { LOCAL_TOOL_HANG_CEILING_MS } from "./outside-command-limits.ts";
import type { GatewayMoveContainer } from "./gateway-move-source-types.ts";
import { commandRedactor, OutsideCommandFailure } from "./outside-command.ts";

/** Marks what this move makes: its value is the ID of the container being moved. */
export const moveLabel = (containerId: string) => `${GATEWAY_MOVE_LABEL}=${containerId}`;

const CONTAINER_IDENTITY_FORMAT = "|{{.Id}}|{{.State.Status}}|{{.HostConfig.RestartPolicy.Name}}";

type Ownership = { kind: "ours"; id: string; status: string; restart: string } | { kind: "missing" | "not-ours" | "unread" };
export async function gatewayMoveOwnership(adapter: ModelGatewayDockerAdapter, kind: "container" | "volume", name: string, containerId: string): Promise<Ownership> {
  const labels = kind === "container" ? ".Config.Labels" : ".Labels";
  const identity = kind === "container" ? CONTAINER_IDENTITY_FORMAT : "";
  try {
    const run = adapter.runCleanup ?? adapter.run;
    const result = await run.call(adapter, [kind, "inspect", "--format", `{{index ${labels} "${GATEWAY_MOVE_LABEL}"}}${identity}`, name],
      "capture", AbortSignal.timeout(LOCAL_TOOL_HANG_CEILING_MS));
    if (result.exitCode !== 0) return { kind: /\bno such (?:container|volume|object)\b/iu.test(result.stderr ?? "") ? "missing" : "unread" };
    const [label, id = "", status = "", restart = ""] = result.stdout.trim().split("|");
    if (label !== containerId) return { kind: "not-ours" };
    if (kind === "container" && !/^[0-9a-f]{64}$/u.test(id)) return { kind: "unread" };
    return { kind: "ours", id, status, restart };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return { kind: "unread" };
  }
}

/** Whether this move made the container or volume. Only such a thing is a leftover that may be removed. */
export async function gatewayMoveOwns(adapter: ModelGatewayDockerAdapter, kind: "container" | "volume", name: string, containerId: string): Promise<boolean> {
  return (await gatewayMoveOwnership(adapter, kind, name, containerId)).kind === "ours";
}

/** Docker launch arguments are exposed only to the local create call. */
class PrivateArguments {
  readonly #entries: readonly string[];
  readonly privacy: DockerArgumentPrivacy;
  constructor(entries: readonly string[], privacy: DockerArgumentPrivacy) {
    this.#entries = entries;
    this.privacy = privacy;
  }
  entries(): string[] { return [...this.#entries]; }
  toJSON(): string[] { return ["[private Docker arguments]"]; }
  [inspect.custom](): string[] { return this.toJSON(); }
}

export type GatewayMovePlannedContainer = Readonly<{
  name: string;
  sourceId: string;
  volume: string;
  /** Makes the container's volume, marked as this move's. */
  volumeArguments: readonly string[];
  /** Makes the container stopped. */
  createArguments: PrivateArguments;
  /** Set once the move is past its point of no return. */
  restartPolicy: string;
}>;

/** `images` maps an old image ID to the one the new machine has; a streamed image can get another ID. */
export type GatewayStagingSource = Readonly<{ containers: readonly Pick<GatewayMoveContainer, "plan" | "id" | "image" | "imageId" | "transfer"
  | "restartPolicy" | "ports" | "environment" | "command" | "entrypoint" | "stopTimeout" | "kind">[] }>;

export function planContainers(source: GatewayStagingSource, images: ReadonlyMap<string, string> = new Map()): GatewayMovePlannedContainer[] {
  return source.containers.map((container) => ({
    name: container.plan.name,
    sourceId: container.id,
    volume: container.plan.volume,
    volumeArguments: ["volume", "create", "--label", CAIRN_CREATED_LABEL, "--label", moveLabel(container.id), container.plan.volume],
    createArguments: createArguments(container, "stream" in container.transfer ? images.get(container.imageId) ?? container.imageId : container.image),
    restartPolicy: container.restartPolicy,
  }));
}

function createArguments(container: GatewayStagingSource["containers"][number], image: string): PrivateArguments {
  // The installer owns each kind's flags; only what the old container chose differs.
  const [verb, ...rest] = createContainerArguments({
    ...container.plan, image, ports: container.ports, command: container.command ?? [], restartPolicy: "no",
    environment: Object.fromEntries(container.environment.entries()),
    ...(container.entrypoint === undefined ? {} : { entrypoint: container.entrypoint }),
  }, false);
  const args = ["create", ...("stream" in container.transfer ? ["--pull", "never"] : []), ...(verb === "run" ? rest.slice(1) : rest)].toSpliced(1, 0, "--label", moveLabel(container.id),
    ...(container.stopTimeout === undefined ? [] : ["--stop-timeout", String(container.stopTimeout)]));
  const imageIndex = args.length - (container.command?.length ?? 0) - 1;
  return new PrivateArguments(args, dockerArgumentPrivacy(args, imageIndex, container.plan.environment));
}

function dockerArgumentPrivacy(args: readonly string[], imageIndex: number, defaults?: Readonly<Record<string, string>>): DockerArgumentPrivacy {
  const positions: number[] = [], output: number[] = [];
  // The install plan's environment contains no secrets.
  const publicEnvironment = new Set(Object.entries(defaults ?? {}).map(([key, value]) => `${key}=${value}`));
  for (let index = 1; index + 1 < imageIndex; index++) {
    const flag = args[index];
    if (flag === "--entrypoint" || (flag === "--env" && !publicEnvironment.has(args[index + 1]!))) output.push(index + 1);
    if (["--env", "--entrypoint", "--publish", "--stop-timeout"].includes(flag!)) positions.push(index + 1);
  }
  for (let index = imageIndex + 1; index < args.length; index++) {
    positions.push(index);
    output.push(index);
  }
  return { positions, output };
}
type StagedContainer = Readonly<{ name: string; sourceId: string; createdId?: string | undefined }>;
async function requireUnpackedVolumes(adapter: ModelGatewayDockerAdapter, plans: readonly GatewayMovePlannedContainer[], unpacked: NonNullable<GatewayMoveState["unpacked"]>): Promise<void> {
  if (!unpacked.complete) throw new Error("The gateway unpack is incomplete.");
  for (const { volume, sourceId } of plans) {
    const { kind } = await gatewayMoveOwnership(adapter, "volume", volume, sourceId);
    if (kind === "unread") throw new Error(`Could not read volume ${volume}.`);
    if (kind !== "ours" || !unpacked.volumes.some(item => item.name === volume && item.containerId === sourceId)) throw new Error(`Volume ${volume} is not owned by this move.`);
  }
}
export async function stageGatewayContainers(adapter: ModelGatewayDockerAdapter, plans: readonly GatewayMovePlannedContainer[],
  unpacked: NonNullable<GatewayMoveState["unpacked"]>, saved: readonly StagedContainer[], save: (containers: readonly StagedContainer[]) => Promise<void>,
  signal?: AbortSignal): Promise<readonly StagedContainer[]> {
  await requireUnpackedVolumes(adapter, plans, unpacked);
  if (saved.some(entry => !plans.some(plan => plan.name === entry.name && plan.sourceId === entry.sourceId))) {
    throw new Error("The saved gateway container plan changed.");
  }
  const owners = await Promise.all(plans.map(plan => gatewayMoveOwnership(adapter, "container", plan.name, plan.sourceId)));
  for (const [index, plan] of plans.entries()) {
    const existing = saved.find(entry => entry.name === plan.name);
    const owner = owners[index]!.kind;
    if (owner === "missing" && existing?.createdId === undefined || owner === "ours" && existing !== undefined) continue;
    throw new Error(`Could not establish ownership of container ${plan.name}.`);
  }
  let containers = plans.map(({ name, sourceId }) => saved.find(entry => entry.name === name) ?? { name, sourceId });
  await save(containers);
  for (const [index, plan] of plans.entries()) {
    signal?.throwIfAborted();
    const existing = saved.find(entry => entry.name === plan.name);
    const owner = owners[index]!;
    const args = plan.createArguments.entries(), privacy = plan.createArguments.privacy;
    const redact = commandRedactor(args, privacy);
    const created = owner.kind === "ours" ? undefined : await adapter.run(args, "capture", signal, privacy)
      .catch((cause: unknown) => { throw new Error(`Could not create container ${plan.name}.`, {
        cause: cause instanceof OutsideCommandFailure || privacy.output.length === 0 ? cause
          : new Error(redact(cause instanceof Error ? cause.message : String(cause))),
      }); });
    signal?.throwIfAborted();
    if (created !== undefined && created.exitCode !== 0) {
      throw new Error(`Could not create container ${plan.name}: ${redact(created.stderr ?? "").trim() || `Docker exit code ${created.exitCode}`}`);
    }
    if (owner.kind === "ours" && (!(owner.status === "created" || owner.status === "exited") || owner.restart !== "no")) {
      throw new Error(`Container ${plan.name} is not staged stopped with restart disabled.`);
    }
    const createdId = owner.kind === "ours" ? owner.id : created?.stdout.trim() ?? "";
    if (!/^[0-9a-f]{64}$/u.test(createdId) ||
      (existing?.createdId !== undefined && existing.createdId !== createdId)) throw new Error(`Could not establish ownership of container ${plan.name}.`);
    containers = containers.map(entry => entry.name === plan.name ? { ...entry, createdId } : entry);
    await save(containers);
  }
  return containers;
}
export async function removeOwnedContainer(adapter: ModelGatewayDockerAdapter, name: string, ownerId: string, stays: GatewayMoveRefusal[],
  force = false, volumes = false): Promise<void> {
  const owner = await gatewayMoveOwnership(adapter, "container", name, ownerId);
  if (owner.kind === "unread") stays.push({ code: "cleanup-failed", message: `Could not read container ${name}.` });
  if (owner.kind === "ours") await removeThrowaway(adapter, ["rm", ...force ? ["--force"] : [], ...volumes ? ["--volumes"] : [], owner.id], `container ${name}`, stays);
}
