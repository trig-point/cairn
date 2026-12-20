import { resolveFleetStatePath, type CairnConfig } from "@cairn/contract/config";
import type { ModelRelaySettings } from "./relay.ts";

export const MODEL_RELAY_STARTUP_FAILURES = ["model-relay-not-configured", "model-relay-port-conflict"] as const;

/** The relay's settings and the revocation document it follows, which is the sidecar's own path. */
export function modelRelayConfig(config: CairnConfig): Readonly<{ settings: ModelRelaySettings; statePath: string }> {
  const relay = config.modelRelay;
  if (relay === undefined) throw new Error("model-relay-not-configured");
  const planePorts = [config.sidecar.port, config.sidecar.fleet?.uplink?.port, config.connector?.uplink?.port];
  if (config.notifications?.kind === "configured") planePorts.push(config.notifications.config.port);
  if (planePorts.includes(relay.port)) throw new Error("model-relay-port-conflict");
  return {
    settings: {
      bindHost: relay.bindHost,
      port: relay.port,
      gatewayNodeId: relay.gatewayNodeId,
      balancers: relay.balancers,
      poolTarget: relay.poolTarget,
      maxPoolSockets: relay.maxPoolSockets,
      maxStreamsPerMachine: relay.maxStreamsPerMachine,
      maxStreams: relay.maxStreams,
      ...(relay.review === undefined ? {} : { review: relay.review }),
    },
    statePath: resolveFleetStatePath(config.sidecar.fleet?.statePath),
  };
}
