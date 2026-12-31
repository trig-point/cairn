import { getProviderUsageSource, MODEL_BALANCER_IDS } from "@cairn/contract/config";
import type { BalancerMachines } from "@cairn/contract";

type Inputs = Readonly<{
  config: Parameters<typeof getProviderUsageSource>[0];
  /** The gateways' machine as the host record names it. */
  recordedMachine: string | null | undefined;
  nameFor: (nodeId: string) => string | undefined;
}>;

/** Which balancers are installed, and the name of the machine each runs on. */
export function balancerMachines({ config, recordedMachine, nameFor }: Inputs): BalancerMachines {
  return Object.fromEntries(MODEL_BALANCER_IDS.flatMap((balancer) => {
    const relay = config.modelRelay;
    // A gateway balancer is installed even while no usage source reads it; after a move the record knows where.
    const nodeId = relay?.balancers.includes(balancer) ? recordedMachine === undefined ? relay.gatewayNodeId : recordedMachine
      : balancer === "gemini" ? undefined : getProviderUsageSource(config, balancer)?.nodeId;
    if (nodeId === null) return [[balancer, {}]];
    if (nodeId === undefined) return [];
    const machine = nameFor(nodeId);
    return [[balancer, machine === undefined ? {} : { machine }]];
  }));
}
