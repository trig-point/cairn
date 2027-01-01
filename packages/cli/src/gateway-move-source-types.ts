import { inspect } from "node:util";
import type { ModelBalancerId } from "@cairn/contract/config";
import type { GatewayMoveRefusal } from "./gateway-move-cleanup.ts";
import type { ContainerPlan } from "./model-gateway-install.ts";

/** Environment values of a container. JSON and `inspect` show the names only; `entries` is the one way to the values. */
export class PrivateEnvironment {
  readonly #entries: ReadonlyMap<string, string>;
  constructor(entries: ReadonlyMap<string, string>) { this.#entries = entries; }
  names(): string[] { return [...this.#entries.keys()]; }
  entries(): (readonly [string, string])[] { return [...this.#entries]; }
  toJSON(): string[] { return this.names(); }
  [inspect.custom](): string[] { return this.names(); }
}

export type GatewayMoveContainer = Readonly<{
  kind: ModelBalancerId;
  plan: ContainerPlan;
  id: string;
  /** What the container was made from: a reference for a pin, an image ID otherwise. */
  image: string;
  imageId: string;
  architecture: string;
  /** `pull` names a registry digest; `stream` is an image that is in no registry. */
  transfer: Readonly<{ pull: string }> | Readonly<{ stream: true }>;
  imageBytes: number;
  volumeBytes: number;
  environment: PrivateEnvironment;
  /** Undefined where the image's own applies. */
  command?: readonly string[];
  entrypoint?: string;
  stopTimeout?: number;
  ports: readonly Readonly<{ hostPort: number; containerPort: number }>[];
  restartPolicy: string;
  createdByCairn: boolean;
}>;

export type GatewayMoveSource = Readonly<{
  engineId: string;
  engineFreeBytes?: number;
  containers: readonly GatewayMoveContainer[];
  refusals: readonly GatewayMoveRefusal[];
}>;
