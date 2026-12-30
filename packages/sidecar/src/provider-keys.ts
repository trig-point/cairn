import type { IncomingMessage, ServerResponse } from "node:http";
import {
  otherProvidersKey, PROVIDER_KEYS_DEADLINE_MILLISECONDS, PROVIDER_KEYS_PATH, providerKeysRequestSchema, SAVE_PROVIDER_KEY,
  type ProviderKeysRequest, type ProviderKeysResult, type ProviderKeysUnavailable,
} from "@cairn/contract";
import type { CairnConfig } from "@cairn/contract/config";
import type { UplinkActionName } from "@cairn/contract/fleet";
import { Deadline, monotonicNowMs } from "@cairn/herdr-client";
import { transportDebugEnabled } from "@cairn/host-service";
import type { AccessAssertionVerifier } from "./access/index.ts";
import type { MachineAuthorityRegistry } from "./connector-uplink/machine-authority.ts";
import type { GatewayPause, GatewayWrite } from "./gateway-pause.ts";
import { createOperatorPostHandler } from "./provider-accounts.ts";

export type ProviderKeysDispatch = (request: ProviderKeysRequest, live: () => boolean) => Promise<ProviderKeysResult | undefined>;

const unavailable = (reason: ProviderKeysUnavailable): ProviderKeysResult => ({ status: "unavailable", reason });

/** A reply that would carry the key, raw or JSON-escaped, is not sent. */
function withoutKey(request: ProviderKeysRequest, result: ProviderKeysResult): ProviderKeysResult {
  if (request.op !== "add") return result;
  const bytes = JSON.stringify(result);
  return [request.key, JSON.stringify(request.key).slice(1, -1)].some((form) => bytes.includes(form)) ? { status: "unconfirmed" } : result;
}

/** Sends a request to the gateway machine's connector and keeps nothing of it; undefined when the operator's session ended before the send. */
export function createProviderKeysDispatch({ relay, authority, uplink, pause, debugEnabled = transportDebugEnabled }: Readonly<{
  relay: CairnConfig["modelRelay"];
  authority: () => MachineAuthorityRegistry;
  uplink: () => Readonly<{ actionCapabilitiesFor(nodeId: string): readonly UplinkActionName[] }> | undefined;
  debugEnabled?: () => boolean;
  pause?: GatewayPause;
}>): ProviderKeysDispatch {
  const send = async (request: ProviderKeysRequest, live: () => boolean, held: GatewayWrite | undefined): Promise<ProviderKeysResult | undefined> => {
    if (relay === undefined || !relay.balancers.includes(request.balancer === "codex" ? "gemini" : request.balancer)) return unavailable("not-configured");
    // With transport debug on, Node prints what this host sends and receives.
    if (debugEnabled()) return unavailable("debug-on");
    const wrong = request.op === "add" ? otherProvidersKey(request.balancer, request.key) : undefined;
    if (wrong !== undefined) return unavailable(wrong);
    const { gatewayNodeId } = relay;
    const capabilities = uplink()?.actionCapabilitiesFor(gatewayNodeId) ?? [];
    // A machine that is away advertises nothing at all.
    if (!capabilities.includes("balancer.providerKeys")) return unavailable(capabilities.length === 0 ? "unreachable" : "unsupported");
    if (!live()) return undefined;
    const outcome = authority().dispatch(
      gatewayNodeId,
      { sessionKey: { nodeId: gatewayNodeId, sessionId: "provider-keys" }, ownerId: "sidecar-provider-keys", epoch: 0 },
      "balancer.providerKeys",
      request,
      { deadline: Deadline.after(PROVIDER_KEYS_DEADLINE_MILLISECONDS, monotonicNowMs), mutation: false, restartOperatorCurrent: live, onSent: () => held?.left() },
    );
    if (outcome.kind === "refused") return unavailable("unreachable");
    const { settlement } = await outcome.settled;
    if (settlement.outcome === "refused" && settlement.cause === "operator-session-required") return undefined;
    if (settlement.outcome === "ok") return withoutKey(request, settlement.result);
    // A key that left this host may be stored, whatever became of the reply.
    return request.op === "list" ? unavailable("read-failed") : { status: "unconfirmed" };
  };
  return async (request, live) => {
    if (pause === undefined) return await send(request, live, undefined);
    if (request.op === "list") return await pause.explain(await send(request, live, undefined));
    const held = await pause.begin("keys", PROVIDER_KEYS_DEADLINE_MILLISECONDS);
    if (held === undefined) return unavailable("moving");
    try { return await send(request, live, held); }
    finally { held.end(); }
  };
}

/** The route, or one that takes no request where this host has no gateway to send to. */
export function providerKeysRoute(config: CairnConfig["sidecar"], served: Readonly<{ dispatch: ProviderKeysDispatch; onDiagnostic: (message: string) => void }> | undefined,
  verifier: AccessAssertionVerifier | undefined): (request: IncomingMessage, response: ServerResponse) => boolean {
  return served === undefined ? () => false : createProviderKeysHandler(config, served.dispatch, verifier, served.onDiagnostic);
}

export function createProviderKeysHandler(
  config: CairnConfig["sidecar"], dispatch: ProviderKeysDispatch, verifier: AccessAssertionVerifier | undefined,
  onDiagnostic: (message: string) => void = () => undefined,
): (request: IncomingMessage, response: ServerResponse) => boolean {
  return createOperatorPostHandler(config, {
    path: PROVIDER_KEYS_PATH, schema: providerKeysRequestSchema, label: "Provider keys", dispatch,
    guardedAction: request => request.op === "add" ? SAVE_PROVIDER_KEY : undefined,
    // The page reads the list every minute, so only a read that failed is logged.
    poll: { op: "list", ended: (result) => result.status === "unavailable" },
  }, verifier, onDiagnostic);
}
