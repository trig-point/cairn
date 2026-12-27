import { createContainerArguments } from "./model-gateway-install.ts";
import { GATEWAY_MOVE_LABEL } from "./model-gateway-record.ts";
import type { GatewayMoveContainer, GatewayMoveSource } from "./gateway-move-source.ts";

export type GatewayMovePlannedContainer = Readonly<{
  name: string;
  /** For `docker`: makes the container stopped. Holds environment values, so it is never printed. */
  createArguments: readonly string[];
  /** Set once the move is past its point of no return. */
  restartPolicy: string;
}>;

/** `images` maps an old image ID to the one the new machine has; a streamed image can get another ID. */
export function planContainers(source: GatewayMoveSource, images: ReadonlyMap<string, string> = new Map()): GatewayMovePlannedContainer[] {
  return source.containers.map((container) => ({
    name: container.plan.name,
    createArguments: createArguments(container, "stream" in container.transfer ? images.get(container.imageId) ?? container.imageId : container.image),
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
  return ["create", ...(verb === "run" ? rest.slice(1) : rest)].toSpliced(1, 0, "--label", `${GATEWAY_MOVE_LABEL}=${container.id}`,
    ...(container.stopTimeout === undefined ? [] : ["--stop-timeout", String(container.stopTimeout)]));
}
