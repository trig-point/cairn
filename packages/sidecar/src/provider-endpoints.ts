import {
  PROVIDER_ENDPOINTS_PATH, providerEndpointsRequestSchema,
  type ProviderEndpointsRequest, type ProviderEndpointsResult, type ProviderEndpointsUnavailable,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import { createOperatorPostHandler } from "./provider-accounts.ts";

/** Inside the connector's 60 s budget cap. A change here is several Docker calls, and can be tried twice. */
const PROVIDER_ENDPOINTS_DEADLINE_MILLISECONDS = 55_000;

export type ProviderEndpointsDispatch = (request: ProviderEndpointsRequest, live: () => boolean) => Promise<ProviderEndpointsResult | undefined>;

const unavailable = (reason: ProviderEndpointsUnavailable): ProviderEndpointsResult => ({ status: "unavailable", reason });

/** Sends a request to the gateway machine's connector; undefined when the operator's session ended before the send. */
export function createProviderEndpointsDispatch({ relay, authority, uplink }: Readonly<{
  relay: CairnConfig["modelRelay"];
  authority: () => MachineAuthorityRegistry;
  uplink: () => Readonly<{ actionCapabilitiesFor(nodeId: string): readonly UplinkActionName[] }> | undefined;
}>): ProviderEndpointsDispatch {
  return async (request, live) => {
    if (relay === undefined || !relay.balancers.includes("gemini")) return unavailable("not-configured");
    const { gatewayNodeId } = relay;
    const capabilities = uplink()?.actionCapabilitiesFor(gatewayNodeId) ?? [];
    // A machine that is away advertises nothing at all.
    if (!capabilities.includes("balancer.gatewayEndpoints")) return unavailable(capabilities.length === 0 ? "unreachable" : "unsupported");
    if (!live()) return undefined;
    const outcome = authority().dispatch(
      gatewayNodeId,
      { sessionKey: { nodeId: gatewayNodeId, sessionId: "provider-endpoints" }, ownerId: "sidecar-provider-endpoints", epoch: 0 },
      "balancer.gatewayEndpoints",
      request,
      { deadline: Deadline.after(PROVIDER_ENDPOINTS_DEADLINE_MILLISECONDS, monotonicNowMs), mutation: false },
    );
    if (outcome.kind === "refused") return unavailable("unreachable");
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "ok") return settlement.result;
    // A change that left this host may have been made, whatever became of its reply.
    return request.op === "list" ? unavailable("read-failed") : { status: "unconfirmed" };
  };
}

export function createProviderEndpointsHandler(
  config: CairnConfig["sidecar"], dispatch: ProviderEndpointsDispatch, verifier: AccessAssertionVerifier | undefined,
  onDiagnostic: (message: string) => void = () => undefined,
) {
  return createOperatorPostHandler(config, {
    path: PROVIDER_ENDPOINTS_PATH, schema: providerEndpointsRequestSchema, label: "Provider endpoints", dispatch,
  }, verifier, onDiagnostic);
}
