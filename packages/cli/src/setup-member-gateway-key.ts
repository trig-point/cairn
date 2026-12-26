import type { ModelBalancerId } from "@cairn/contract/config";
import { gatewayCleanupPaths, parseGatewayCleanupStatus, parseGatewayInstance } from "@cairn/contract/fleet";
import { readAdmissionSnapshot, readProtectedText } from "./admission-files.ts";
import { SetupStepFailed } from "./setup-types.ts";

/**
 * Whether every gateway on the member accepts the member's key, by the last pass of the host's service. Call it after that service
 * has answered: it writes its identity before it answers, so a pass with that identity is its own.
 */
export async function memberGatewayKeyAccepted(statePath: string, nodeId: string, balancers: readonly ModelBalancerId[], platform: NodeJS.Platform): Promise<boolean> {
  const paths = gatewayCleanupPaths(statePath);
  const read = async () => {
    const [registry, instance, pass] = await Promise.all([readAdmissionSnapshot(statePath, { platform }), readProtectedText(paths.instance, { platform }), readProtectedText(paths.status, { platform })]);
    if (registry.kind !== "present") throw new SetupStepFailed("Cannot read the admitted machines.");
    return { generation: registry.snapshot.generation, instance, pass };
  };
  // The service replaces its files about once a minute. A file replaced during the read fails it once.
  const { generation, instance, pass } = await read().catch(read);
  if (instance === undefined || pass === undefined) return false;
  const service = parseGatewayInstance(instance), status = parseGatewayCleanupStatus(pass);
  if (status.pid !== service.pid || status.incarnation !== service.incarnation) return false;
  // Every admission raises the generation, so a pass from before the member was set up again does not count.
  if (status.gatewayNodeId !== nodeId || status.generation < generation) return false;
  const [first = [], ...others] = balancers.map((kind) => {
    const listing = status.result[kind];
    return listing?.available === true ? listing.keys.filter((key) => key.nodeId === nodeId && key.accepted).map((key) => key.fingerprint) : [];
  });
  // During a key change one gateway may still accept only the old key.
  return first.some((fingerprint) => others.every((accepted) => accepted.includes(fingerprint)));
}
